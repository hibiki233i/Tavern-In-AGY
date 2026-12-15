import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseCharacterCardJson, parseCharacterCardPng } from '../core/card-parser.js';
import { parseLorebookJson } from '../core/lorebook-engine.js';
import { applyMvuUpdates } from '../core/mvu-engine.js';
import { parsePresetJson } from '../core/preset-parser.js';
import { parseRegexImportJson } from '../core/regex-parser.js';
import { resolveRegexScripts } from '../core/regex-engine.js';
import { composePrompt, macroContext, renderDisplayText, renderOpening, resolveInitState,
  VIEW_LIMIT, viewError } from './composer.js';
import { byId, checkSize, harnesses, readLibrary, readStories, resources, storeCard, storyDefaults, writeJson,
  type Floor, type Harness, type Library, type Pending, type Persona, type Story } from './store.js';

export const SETUP = '酒馆专用会话，请仅回复「就绪」，不要调用工具。';
type Reply = {
  threadId?: string; harnessId?: string; turnId?: string; status?: string;
  turn?: { turnId: string; status: string }; result?: { availability: string; text?: string };
  totalTurns?: number; turns?: {messages: {role:string; text:string}[]}[];
  cancelled?: boolean; pendingQuestions?: unknown[]; harnesses?: string[];
  inspection?: {status?: string; catalog?: unknown; models?: unknown}; catalog?: unknown;
};
export type Runner = (args: string[], input?: string, timeoutMs?: number) => Promise<Reply>;
const macCli = '/Applications/codexhost.app/Contents/MacOS/codexhost';
const RPC_BUDGET_MS = 8_000;

// Host 0.47.1 kills the backend after 10 s. Share one deadline across all CLI calls in an RPC.
function rpcRunner(run: Runner) {
  const deadline = performance.now() + RPC_BUDGET_MS;
  return async (args: string[], input?: string): Promise<Reply> => {
    const remaining = Math.floor(deadline - performance.now());
    const timeout = new Error('CodexHost 操作超时，请检查会话。');
    if (remaining <= 0) throw timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout), remaining);
    });
    try {
      const reply = await Promise.race([run(args, input, remaining), expired]);
      if (performance.now() >= deadline) throw timeout;
      return reply;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function cli(executable = process.env.CODEXHOST_CLI_PATH || (existsSync(macCli) ? macCli : 'codexhost')): Runner {
  return (args, input, timeoutMs = RPC_BUDGET_MS) => new Promise((resolve, reject) => {
    if (timeoutMs <= 0) return reject(new Error('CodexHost 操作超时，请检查会话。'));
    const child = execFile(executable, [...args, '--format', 'json'],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding:'utf8' }, (err, stdout, stderr) => {
        if (err) {
          let code = 'CLI';
          try {
            const name = JSON.parse(stderr).error.code;
            if (/^[A-Z_]{2,48}$/.test(name)) code = name;
          } catch { /* Never expose command arguments or stderr to the page. */ }
          return reject(new Error('CodexHost 连接失败（' + code + '），请检查本机服务和会话。'));
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error('CodexHost 返回了无效数据。')); }
      });
    child.stdin?.on('error', () => reject(new Error('CodexHost 未能接收输入。')));
    child.stdin?.end(input);
  });
}

type Selection = {id:string; revision:number; harness:string; thread:string; input:string};
type Configuration = Pick<Story, 'id' | 'revision'> & Partial<Pick<Story,
  'presetId' | 'lorebookIds' | 'embeddedLorebookEnabled' | 'personaId' | 'player' |
  'authorsNote' | 'authorsNoteEnabled' | 'greetingIndex'>>;
type Import = { json: string; name?: string };
type Ref = { id: string };

function flag(value: boolean) {
  if (typeof value !== 'boolean') throw Error('开关值无效。');
  return value;
}

function playerName(value: string) {
  const name = value.trim();
  if (!name || [...name].length > 64) throw Error('称呼不能为空或超过 64 字。');
  return name;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function modelsFor(reply: Reply) {
  const catalog = reply.inspection?.catalog ?? reply.catalog;
  const rows = record(catalog).models ?? reply.inspection?.models ?? catalog;
  if (!Array.isArray(rows)) return [];
  const string = (v: unknown) => typeof v === 'string' ? v.trim() : '';
  return rows.flatMap(row => {
    const m = record(row);
    const id = string(record(m.ref).id) || string(m.id) || string(m.modelId) || string(m.ref) || string(row);
    if (!id) return [];
    const label = string(m.label) || string(m.resolvedModelLabel) || string(m.name) || id;
    const options = m.supportedThinkingOptionIds ?? m.thinkingOptions ?? m.supportedThinkingOptions;
    const thinkingOptions = Array.isArray(options)
      ? options.map(o => string(o) || string(record(o).id)).filter(Boolean) : [];
    return [{ id, label, thinkingOptions }];
  });
}

function target(h: string): Harness {
  const match = harnesses.find(item=>item===h);
  if (!match) throw Error('不支持此后端。');
  return match;
}
function localThreadId(raw: string): string {
  const ref = raw.trim();
  const id = ref.startsWith('thread://')
    ? /^thread:\/\/([^/?#]+)(?:\?hostId=local)?$/.exec(ref)?.[1]
    : ref.replace(/^codex:\/\/threads\//, '');
  if (!id || !/^[a-zA-Z0-9][\w-]{0,127}$/.test(id)) throw Error('请输入本机线程 ID 或链接。');
  return id;
}
function check(reply:Reply, harness:Harness, thread:string) {
  if (reply.harnessId !== harness || reply.threadId !== thread) throw Error('线程或后端不匹配。');
}
function parseFloor(story:Story, pending:Pending, text:string): Floor {
  const invalid = () => Error('状态更新格式有误，未写入。可在原线程检查结果或放弃本轮。');
  const blocks = [...text.matchAll(/<update>([\s\S]*?)<\/update>/gi)];
  if ((text.match(/<\/?update(?:variable)?\b/gi)?.length ?? 0) !== blocks.length*2 || blocks.length>1) throw invalid();
  let count = 0;
  if (blocks.length) {
    let ops;
    try { ops = JSON.parse(blocks[0][1]); } catch { throw invalid(); }
    if (!Array.isArray(ops) || ops.some(op=>!op || !['add','replace','remove'].includes(op.op) ||
      typeof op.path!=='string' || !op.path.startsWith('/') || /__proto__|constructor|prototype/.test(op.path) ||
      (op.op !== 'remove' && !Object.hasOwn(op,'value')))) throw invalid();
    count=ops.length;
  }
  const update = applyMvuUpdates(story.floors.at(-1)?.state ?? story.initState,text);
  if (update.appliedCount!==count || update.rejectedPaths.length) throw invalid();
  if (!update.cleanedText.trim()) throw Error('正文为空，未写入。');
  if (Buffer.byteLength(JSON.stringify(update.statData))+Buffer.byteLength(text)>256*1024) throw Error('结果过大，未写入。');
  return {...pending,text:update.cleanedText.trim(),state:update.statData,
    ...(pending.startedAt !== undefined ? {durationMs:Math.max(0, Date.now() - pending.startedAt)} : {})};
}

type Preset = Library['presets'][number];
type Lorebook = Library['lorebooks'][number];

function presetSummary({ id, name, prompts }: Preset) {
  return { id, name, promptCount: prompts.length, enabledCount: prompts.filter(p => p.enabled && !p.unused).length };
}

function presetDetail({ id, name, prompts }: Preset) {
  return { id, name, prompts: prompts.map(p => ({
    identifier: p.identifier, name: p.name, role: p.role, enabled: p.enabled && !p.unused,
    marker: p.marker, injectionPosition: p.injectionPosition, injectionDepth: p.injectionDepth,
    isSectionHeader: p.isSectionHeader,
  })) };
}

function lorebookSummary({ id, name, entries }: Lorebook) {
  return { id, name, entryCount: entries.length };
}

function lorebookDetail({ id, name, entries }: Lorebook) {
  return { id, name, entries: entries.map(({ uid, comment, keys, enabled, constant, position, depth, order }) =>
    ({ uid, comment, keys, enabled, constant, position, depth: depth ?? 0, order })) };
}

export class Studio {
  private readonly file: string;
  private stories: Story[];
  private readonly libraryFile: string;
  private data: Library;
  private readonly activeStops = new Set<string>();
  constructor(dir:string, private run: Runner = cli()) {
    mkdirSync(dir,{recursive:true});
    this.file=join(dir,'stories-v1.json');
    this.libraryFile = join(dir, 'library-v1.json');
    this.stories = readStories(this.file);
    this.data = readLibrary(this.libraryFile);
  }
  private save(story: Story) {
    const next = [story, ...this.stories.filter(s => s.id !== story.id)];
    writeJson(this.file, next);
    this.stories = next;
    return story;
  }
  list() {
    return this.stories.map(s => ({ id: s.id, name: s.card.name, count: s.floors.length, presetId: s.presetId }));
  }
  presetList() { return { presets: this.data.presets.map(presetSummary) }; }
  lorebookList() { return { lorebooks: this.data.lorebooks.map(lorebookSummary) }; }
  personaList() {
    const { personas, activePersonaId } = this.data;
    return { personas, activePersonaId };
  }
  regexList() {
    return { regexScripts: this.data.regexScripts.map(({ id, scriptName, disabled, placement, markdownOnly, promptOnly }) =>
      ({ id, scriptName, disabled, placement, markdownOnly: !!markdownOnly, promptOnly: !!promptOnly })) };
  }
  library() {
    return {
      stories: this.list(), setup: SETUP, ...this.presetList(), ...this.lorebookList(),
      ...this.personaList(), ...this.regexList(),
    };
  }
  private updateLibrary(changes: Partial<Library>, revise?: (s: Story) => Story) {
    const data = { ...this.data, ...changes };
    if (revise) {
      const stories = this.stories.map(s => {
        const next = revise(s);
        if (next === s) return s;
        const revised = { ...next, revision: s.revision + 1 };
        // A dispatched turn already has a baseline. Do not reinitialize it or
        // include its pending input and archive in the initial snapshot guard.
        if (s.pending || s.floors.length) {
          if (s.personaId !== null && next.personaId === s.personaId && changes.personas)
            this.checkInitialView(revised, data);
          return revised;
        }
        return this.prepare(revised, data);
      });
      // Remove references first so an interrupted deletion cannot leave a dangling ID.
      if (stories.some((s, i) => s !== this.stories[i])) {
        writeJson(this.file, stories);
        this.stories = stories;
      }
    }
    writeJson(this.libraryFile, data);
    this.data = data;
  }
  importPreset({ json, name }: Import) {
    const raw = JSON.parse(json);
    const preset = parsePresetJson(raw, {
      id: randomUUID(), name: name?.trim() || (typeof raw?.name === 'string' && raw.name.trim()) || undefined,
    });
    checkSize(preset, '预设');
    this.updateLibrary({ presets: [...this.data.presets, preset] });
    return preset;
  }
  getPreset({ id }: Ref) { return byId(this.data.presets, id, '预设'); }
  togglePrompt({ id, identifier, enabled }: Ref & { identifier: string; enabled: boolean }) {
    const preset = this.getPreset({ id });
    if (!preset.prompts.some(p => p.identifier === identifier)) throw Error('预设条目不存在。');
    const prompts = preset.prompts.map(p => p.identifier !== identifier ? p :
      { ...p, enabled: flag(enabled), unused: enabled ? false : p.unused });
    const next = { ...preset, prompts };
    checkSize(next, '预设');
    this.updateLibrary({ presets: this.data.presets.map(p => p === preset ? next : p) });
    return next;
  }
  deletePreset({ id }: Ref) {
    const preset = this.getPreset({ id });
    this.updateLibrary({ presets: this.data.presets.filter(p => p !== preset) },
      s => s.presetId === id ? { ...s, presetId: null } : s);
    return { id };
  }
  importLorebook({ json, name }: Import) {
    const book = parseLorebookJson(JSON.parse(json), name?.trim() || undefined, randomUUID());
    if (name?.trim()) book.name = name.trim();
    checkSize(book, '世界书');
    this.updateLibrary({ lorebooks: [...this.data.lorebooks, book] });
    return book;
  }
  getLorebook({ id }: Ref) { return byId(this.data.lorebooks, id, '世界书'); }
  toggleEntry({ id, uid, enabled }: Ref & { uid: string | number; enabled: boolean }) {
    const book = this.getLorebook({ id });
    const entry = book.entries.find(e => e.uid === String(uid));
    if (!entry) throw Error('世界书词条不存在。');
    const entries = book.entries.map(e => e === entry ? { ...e, enabled: flag(enabled) } : e);
    const next = { ...book, entries };
    checkSize(next, '世界书');
    this.updateLibrary({ lorebooks: this.data.lorebooks.map(b => b === book ? next : b) });
    return next;
  }
  deleteLorebook({ id }: Ref) {
    const book = this.getLorebook({ id });
    this.updateLibrary({ lorebooks: this.data.lorebooks.filter(b => b !== book) },
      s => s.lorebookIds.includes(id) ? { ...s, lorebookIds: s.lorebookIds.filter(x => x !== id) } : s);
    return { id };
  }
  savePersona({ id, name, description }: Omit<Persona, 'id'> & { id?: string }) {
    const old = id === undefined ? undefined : byId(this.data.personas, id, '人设');
    if (typeof description !== 'string' || Buffer.byteLength(description) > 8 * 1024)
      throw Error('人设描述不能超过 8 KiB。');
    const persona = { id: old?.id ?? randomUUID(), name: playerName(name), description };
    const personas = old ? this.data.personas.map(p => p === old ? persona : p) : [...this.data.personas, persona];
    this.updateLibrary({ personas }, s => old && s.personaId === old.id
      ? { ...s, player: s.player === old.name ? persona.name : s.player } : s);
    return persona;
  }
  activatePersona({ id }: Ref) {
    const persona = byId(this.data.personas, id, '人设');
    this.updateLibrary({ activePersonaId: id });
    return persona;
  }
  deletePersona({ id }: Ref) {
    if (id === this.data.activePersonaId) throw Error('不能删除当前默认人设。');
    const persona = byId(this.data.personas, id, '人设');
    this.updateLibrary({ personas: this.data.personas.filter(p => p !== persona) },
      s => s.personaId === id ? { ...s, personaId: null } : s);
    return { id };
  }
  importRegex({ json }: Import) {
    const limit = 512 * 1024;
    if (Buffer.byteLength(json) > limit) throw Error('单次导入的正则超过 512 KiB。');
    const ids = new Set(this.data.regexScripts.map(r => r.id));
    const imported = parseRegexImportJson(JSON.parse(json)).map(r => {
      const id = r.id?.trim() && !ids.has(r.id) ? r.id : randomUUID();
      ids.add(id);
      return { ...r, id };
    });
    const regexScripts = [...this.data.regexScripts, ...imported];
    if (Buffer.byteLength(JSON.stringify(regexScripts)) > limit) throw Error('正则库累计超过 512 KiB。');
    this.updateLibrary({ regexScripts });
    return imported;
  }
  toggleRegex({ id, disabled }: Ref & { disabled: boolean }) {
    const rule = byId(this.data.regexScripts, id, '正则');
    const next = { ...rule, disabled: flag(disabled) };
    this.updateLibrary({ regexScripts: this.data.regexScripts.map(r => r === rule ? next : r) });
    return next;
  }
  deleteRegex({ id }: Ref) {
    const rule = byId(this.data.regexScripts, id, '正则');
    this.updateLibrary({ regexScripts: this.data.regexScripts.filter(r => r !== rule) });
    return { id };
  }
  async catalog() {
    const run = rpcRunner(this.run);
    const results = await Promise.allSettled(harnesses.map(h => run(['harness', 'inspect', h])));
    return { harnesses: harnesses.map((id, i) => {
      const result = results[i];
      const reply = result.status === 'fulfilled' ? result.value : undefined;
      if (!reply || (reply.harnessId && reply.harnessId !== id)) return { id, ready: false, models: [] };
      return { id, ready: reply.inspection?.status === 'ready', models: modelsFor(reply) };
    }) };
  }
  async available() {
    return (await this.catalog()).harnesses.filter(h => h.ready).map(h => h.id);
  }
  private checkInitialView(s: Story, data: Library) {
    const initial = view({ ...s, pending: undefined, floors: [] }, data);
    if (Buffer.byteLength(JSON.stringify(initial)) > VIEW_LIMIT) throw viewError();
  }
  private prepare(s: Story, data = this.data) {
    const { books } = resources(s, data);
    if (!s.floors.length) {
      s.initState = resolveInitState(s.card, books, s.embeddedLorebookEnabled, s.greetingIndex, s.player);
    }
    this.checkInitialView(s, data);
    return s;
  }
  create({json,png,player,personaId}:{json?:string;png?:string;player?:string;personaId?:string}) {
    if (!json && !png) throw Error('请选择角色卡。');
    const card = storeCard(png ? parseCharacterCardPng(Buffer.from(png,'base64')) : parseCharacterCardJson(JSON.parse(json!)));
    const persona = this.data.personas.find(p => p.id === personaId);
    const name = persona?.name || [...(player?.trim() ?? '')].slice(0, 64).join('') ||
      byId(this.data.personas, this.data.activePersonaId, '默认人设').name;
    return this.save(this.prepare({
      ...storyDefaults(), id: randomUUID(), revision: 0, card, player: name,
      personaId: persona?.id ?? null, floors: [], bindings: {},
    }));
  }
  view(s: Story) { return view(s, this.data); }
  configure(p: Configuration) {
    const s = this.idle(p);
    const next = { ...s, revision: s.revision + 1 };
    if (p.presetId !== undefined) next.presetId = p.presetId;
    if (p.lorebookIds !== undefined) {
      if (!Array.isArray(p.lorebookIds)) throw Error('世界书列表无效。');
      next.lorebookIds = [...new Set(p.lorebookIds)];
    }
    if (p.embeddedLorebookEnabled !== undefined) next.embeddedLorebookEnabled = flag(p.embeddedLorebookEnabled);
    if (p.personaId !== undefined) {
      next.personaId = p.personaId;
      if (p.personaId !== null) next.player = byId(this.data.personas, p.personaId, '人设').name;
    }
    if (p.player !== undefined) next.player = playerName(p.player);
    if (p.authorsNote !== undefined) {
      if (typeof p.authorsNote !== 'string' || Buffer.byteLength(p.authorsNote) > 16 * 1024)
        throw Error('作者注释不能超过 16 KiB。');
      next.authorsNote = p.authorsNote;
    }
    if (p.authorsNoteEnabled !== undefined) next.authorsNoteEnabled = flag(p.authorsNoteEnabled);
    if (p.greetingIndex !== undefined) {
      if (s.floors.length) throw Error('已有楼层，不能切换开场白。');
      if (!Number.isInteger(p.greetingIndex) || p.greetingIndex < 0 ||
          p.greetingIndex > (s.card.alternateGreetings?.length ?? 0)) throw Error('开场白序号无效。');
      next.greetingIndex = p.greetingIndex;
    }
    return this.save(this.prepare(next));
  }
  get(p:{id:string}) {
    const s=this.stories.find(x=>x.id===p.id);
    if (!s) throw Error('存档不存在。');
    return s;
  }
  private idle(p:Pick<Story, 'id' | 'revision'>) {
    const s=this.get(p);
    if (s.pending || s.revision!==p.revision) throw Error('存档正在生成或已更新，请刷新。');
    return s;
  }
  preview(p:Selection) { return this.previewDetail(p).prompt; }
  previewDetail(p:Selection) { return composePrompt(this.idle(p), p.input, this.data); }
  async bind(p:Selection) {
    const run = rpcRunner(this.run);
    const s=this.idle(p), h=target(p.harness);
    const thread = localThreadId(p.thread);
    const reply=await run(['thread','read',thread,'--view','messages','--from','1','--to','1']);
    check(reply,h,thread);
    const users = reply.turns?.[0]?.messages.filter(m => m.role === 'user');
    if (reply.totalTurns!==1 || reply.status!=='completed' || !reply.turn?.turnId ||
      users?.length !== 1 || users[0].text !== SETUP) throw Error('请使用仅含指定启动语的全新专用会话。');
    if (this.get(p)!==s || this.stories.some(x=>x.id!==s.id && Object.values(x.bindings).some(b=>b.thread===thread)))
      throw Error('存档已变更或此线程已绑定其他存档。');
    return this.save({...s,bindings:{...s.bindings,[h]:{thread,cursor:reply.turn.turnId}}});
  }
  async start(p:Selection) {
    const run = rpcRunner(this.run);
    const s=this.idle(p), h=target(p.harness), binding=s.bindings[h];
    if (!binding || binding.thread!==localThreadId(p.thread)) throw Error('请先绑定专用会话。');
    const {prompt,matchedLore}=composePrompt(s,p.input,this.data);
    const current=await run(['thread','read',binding.thread]);
    check(current,h,binding.thread);
    if (this.get(p)!==s || current.status!=='completed' || current.turn?.turnId!==binding.cursor)
      throw Error('存档或线程已变更，请刷新或更换专用会话。');
    const pending:Pending={key:randomUUID(),harness:h,thread:binding.thread,input:p.input,
      startedAt:Date.now(),matchedLoreCount:matchedLore.length};
    // Persist before dispatch. If the CLI times out, never replay an ambiguous send.
    this.save({...s,pending});
    const ack=await run(['thread','send',binding.thread,'--message-file','-','--watch','false'],prompt);
    check(ack,h,binding.thread);
    const reserved = this.get(p);
    if (reserved.pending!==pending || !ack.turnId || ack.turnId===binding.cursor || ack.status!=='running')
      throw Error('发送状态不明，请检查写作线程。');
    return this.save({...reserved,pending:{...pending,turnId:ack.turnId}});
  }
  private async readPending(req: Pending, run: Runner) {
    const reply=await run(['thread','read',req.thread]);
    check(reply,req.harness,req.thread);
    if (reply.turn?.turnId!==req.turnId) throw Error('线程已切换回合，拒绝写入或取消。');
    return reply;
  }
  async sync(p:{id:string}) {
    const run = rpcRunner(this.run);
    const s = this.get(p), req = s.pending;
    if (!req) return s;
    if (!req.turnId) throw Error('未收到发送回执，请先检查原线程，必要时放弃本轮。');
    if (req.stopping) {
      if (this.activeStops.has(req.key)) return s;
      throw Error('停止结果未确认，请重试停止或放弃本轮。');
    }
    const reply = await this.readPending(req, run);
    // Reference cleanup keeps the pending object. Stop, discard and commit replace it.
    const current = this.get(p);
    if (current.pending !== req) return current;
    if (reply.pendingQuestions?.length) throw Error('请在写作线程处理待确认事项。');
    if (reply.status==='running') return current;
    if (reply.status!=='completed' || reply.turn?.status!=='completed' ||
        reply.result?.availability!=='available' || !reply.result.text?.trim()) throw Error('未取得成功的最终正文，未写入。');
    const floor=parseFloor(current,req,reply.result.text);
    return this.save({...current,pending:undefined,revision:current.revision+1,floors:[...current.floors,floor],
      bindings:{...current.bindings,[req.harness]:{thread:req.thread,cursor:req.turnId}}});
  }
  async stop(p:{id:string;key?:string}) {
    const run = rpcRunner(this.run);
    const s = this.get(p), req = s.pending;
    if (!req) return s;
    if (p.key && p.key!==req.key) throw Error('回合已更新。');
    if (!req.turnId) throw Error('未收到发送回执，请先检查原线程，必要时放弃本轮。');
    if (this.activeStops.has(req.key)) throw Error('正在停止本轮。');
    // Fence in-flight polls before the first await. An uncertain cancellation stays fenced on restart.
    const stopping = this.save({...s, pending:{...req, stopping:true}});
    this.activeStops.add(req.key);
    try {
      const reply = await this.readPending(req, run);
      if (this.get(p).pending !== stopping.pending) return this.get(p);
      if (reply.status === 'running') {
        // Host 0.47.1 cancels by thread only. Check the active turn before dispatch and verify the receipt.
        if (reply.turn?.status !== 'running') throw Error('未确认活动回合，请查看原线程。');
        const ack = await run(['thread', 'cancel', req.thread]);
        check(ack, req.harness, req.thread);
        if (!ack.cancelled || ack.turnId !== req.turnId) throw Error('未确认停止，请查看原线程。');
      }
      return this.discard({id:p.id,key:req.key});
    } finally {
      this.activeStops.delete(req.key);
    }
  }
  discard(p:{id:string;key:string}) {
    const s=this.get(p);
    if (!s.pending || s.pending.key!==p.key) throw Error('回合已更新。');
    const bindings={...s.bindings};
    delete bindings[s.pending.harness];
    return this.save({...s,bindings,pending:undefined});
  }
  undo(p:Selection) {
    const s=this.idle(p);
    if (!s.floors.length) throw Error('无可回滚的楼层。');
    return this.save({...s,revision:s.revision+1,floors:s.floors.slice(0,-1),bindings:{}});
  }
}

interface Context {
  dataDir: string;
  handle(method:string,handler:(params:unknown)=>unknown):void;
}

// Keep the card, previous MVU snapshots and long archives out of the 2 MiB Host IPC channel.
function view(s: Story, data: Library) {
  const { preset, persona, globalRegex } = resources(s, data);
  const scripts = resolveRegexScripts(globalRegex, preset, s.card);
  const opening = renderOpening(s, persona);
  const floors = [];
  let budget = 640 * 1024;
  for (let i = s.floors.length - 1; i >= 0; i--) {
    const { text, input, harness, matchedLoreCount, durationMs } = s.floors[i];
    const display = renderDisplayText(text, scripts, macroContext(s, persona, undefined, i + 1));
    budget -= Buffer.byteLength(JSON.stringify({ text, ...display, input }));
    if (budget < 0 && floors.length) break;
    floors.unshift({ text, input, harness, index: i + 1, ...display,
      ...(matchedLoreCount === undefined ? {} : { matchedLoreCount }),
      ...(durationMs === undefined ? {} : { durationMs }) });
  }
  const { card } = s;
  const embedded = card.embeddedLorebook;
  return {
    id: s.id, name: card.name, opening, player: s.player, revision: s.revision,
    bindings: s.bindings, pending: s.pending ?? null, floors, state: s.floors.at(-1)?.state ?? s.initState,
    totalFloors: s.floors.length, personaId: s.personaId, personaDescription: persona,
    greetingIndex: s.greetingIndex, greetingCount: 1 + (card.alternateGreetings?.length ?? 0),
    presetId: s.presetId, lorebookIds: s.lorebookIds, authorsNote: s.authorsNote,
    authorsNoteEnabled: s.authorsNoteEnabled,
    embeddedLorebook: embedded ? {
      name: embedded.name, entryCount: embedded.entries.length, enabled: s.embeddedLorebookEnabled,
    } : null,
    cardMeta: {
      hasSystemPrompt: !!card.systemPrompt, hasPostHistory: !!card.postHistoryInstructions,
      regexCount: card.regexScripts?.length ?? 0,
    },
  };
}

export function activate(ctx: Context) {
  const studio = new Studio(ctx.dataDir);
  function register<T, R>(method: string, fn: (p: T) => R, project?: (value: R) => unknown) {
    ctx.handle(method, p => {
      const value = fn.call(studio, p as T);
      return project ? project(value) : value;
    });
  }
  register('library', studio.library);
  register('available', studio.available);
  register('catalog', studio.catalog);
  register('preview', studio.preview);
  register('previewDetail', studio.previewDetail);
  register('preset.import', studio.importPreset, p => ({ preset: presetSummary(p), ...studio.presetList() }));
  register('preset.get', studio.getPreset, presetDetail);
  register('preset.togglePrompt', studio.togglePrompt, presetDetail);
  register('preset.delete', studio.deletePreset, () => studio.presetList());
  register('lorebook.import', studio.importLorebook, b => ({ lorebook: lorebookSummary(b), ...studio.lorebookList() }));
  register('lorebook.get', studio.getLorebook, lorebookDetail);
  register('lorebook.toggleEntry', studio.toggleEntry, lorebookDetail);
  register('lorebook.delete', studio.deleteLorebook, () => studio.lorebookList());
  register('persona.save', studio.savePersona, persona => ({ persona, ...studio.personaList() }));
  register('persona.activate', studio.activatePersona, () => studio.personaList());
  register('persona.delete', studio.deletePersona, () => studio.personaList());
  register('regex.import', studio.importRegex, rules => ({ added: rules.length, ...studio.regexList() }));
  register('regex.toggle', studio.toggleRegex, () => studio.regexList());
  register('regex.delete', studio.deleteRegex, () => studio.regexList());
  register('create', studio.create, s => studio.view(s));
  register('story.configure', studio.configure, s => studio.view(s));
  for (const action of ['get','bind','start','sync','stop','discard','undo'] as const) {
    ctx.handle(action, async p=>{
      const params=p as Selection & {key:string};
      if (action==='stop' && !params.key) throw Error('缺少回合标识。');
      return studio.view(await studio[action](params));
    });
  }
}
