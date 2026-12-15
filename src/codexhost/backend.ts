import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCharacterCardJson, parseCharacterCardPng } from '../core/card-parser.js';
import { scanLorebooks } from '../core/lorebook-engine.js';
import { applyMvuUpdates } from '../core/mvu-engine.js';
import type { CharacterCard } from '../core/types.js';

export const SETUP = '酒馆专用会话，请仅回复「就绪」，不要调用工具。';
const harnesses = ['claude-code','antigravity','codex'] as const;
type Harness = typeof harnesses[number];
type Reply = {
  threadId?: string; harnessId?: string; turnId?: string; status?: string;
  turn?: { turnId: string; status: string }; result?: { availability: string; text?: string };
  totalTurns?: number; turns?: {messages: {role:string; text:string}[]}[];
  cancelled?: boolean; pendingQuestions?: unknown[]; harnesses?: string[];
  inspection?: {status: string};
};
export type Runner = (args: string[], input?: string, timeoutMs?: number) => Promise<Reply>;
const macCli = '/Applications/codexhost.app/Contents/MacOS/codexhost';
const RPC_BUDGET_MS = 8_000;
const MAX_INITIAL_VIEW_BYTES = 1024 * 1024;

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
type Binding = {thread:string; cursor:string};
type Request = {key:string; harness:Harness; thread:string; input:string; turnId?:string; stopping?:boolean};
type Floor = Request & {text:string; state:Record<string,unknown>};
type Card = Pick<CharacterCard,'name'|'description'|'personality'|'scenario'|'firstMessage'|'embeddedLorebook'>;
type Story = {
  id:string; revision:number; card:Card; player:string; floors:Floor[];
  bindings:Partial<Record<Harness,Binding>>; pending?:Request;
};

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
function compose(story:Story,input:string) {
  if (typeof input !== 'string' || !input.trim()) throw Error('请先输入行动。');
  const {card,player,floors} = story;
  const expand = (s:string) => s.replace(/{{(char|user)}}/gi, (_,name:string)=>name.toLowerCase()==='char'?card.name:player);
  const history = floors.slice(-12).map(f=>player+'：'+f.input+'\n'+card.name+'：'+f.text);
  const scan = scanLorebooks(card.embeddedLorebook ? [card.embeddedLorebook] : [], {
    recentMessages:[card.firstMessage,...history,input], currentTurn:floors.length+1,
    cooldownTurns:0, injectedLorebookTurns:{},
  });
  const lore = [...scan.constantBefore,...scan.constantAfter,...scan.triggered].map(x=>x.entry.content);
  const context = expand([card.name,card.description,card.personality,card.scenario,...lore,card.firstMessage].filter(Boolean).join('\n'));
  const build = () => [
    '互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。',
    '需要更新状态时，在文末追加一个 <update> 标签，内容为 JSON Patch 数组，使用 </update> 闭合。',
    '【人物、世界与开场】',context,'【近期剧情】',...history,
    '【当前状态】',JSON.stringify(floors.at(-1)?.state ?? {}),'【玩家行动】',player+'：'+input,
  ].join('\n');
  let prompt = build();
  while (Buffer.byteLength(prompt)>262144 && history.length) { history.shift(); prompt=build(); }
  if (Buffer.byteLength(prompt)>262144) throw Error('本轮设定和输入超过 256 KiB，请精简。');
  return prompt;
}

function parseFloor(story:Story, pending:Request, text:string): Floor {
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
  const update = applyMvuUpdates(story.floors.at(-1)?.state ?? {},text);
  if (update.appliedCount!==count || update.rejectedPaths.length) throw invalid();
  if (!update.cleanedText.trim()) throw Error('正文为空，未写入。');
  if (Buffer.byteLength(JSON.stringify(update.statData))+Buffer.byteLength(text)>256*1024) throw Error('结果过大，未写入。');
  return {...pending,text:update.cleanedText.trim(),state:update.statData};
}

export class Studio {
  private readonly file: string;
  private stories: Story[];
  private readonly activeStops = new Set<string>();
  constructor(dir:string, private run: Runner = cli()) {
    mkdirSync(dir,{recursive:true});
    this.file=join(dir,'stories-v1.json');
    this.stories=existsSync(this.file) ? JSON.parse(readFileSync(this.file,'utf8')) : [];
    if (!Array.isArray(this.stories)) throw Error('存档无法读取。');
  }
  private save(story:Story) {
    const next = [story,...this.stories.filter(s=>s.id!==story.id)];
    const tmp = this.file+'.tmp';
    writeFileSync(tmp,JSON.stringify(next),{mode:0o600});
    renameSync(tmp,this.file);
    this.stories=next;
    return story;
  }
  list() {
    return this.stories.map(s=>({id:s.id,name:s.card.name,count:s.floors.length}));
  }
  async available() {
    const run = rpcRunner(this.run);
    const results = await Promise.allSettled(harnesses.map(h => run(['harness', 'inspect', h])));
    return harnesses.filter((h, index) => {
      const result = results[index];
      return result.status === 'fulfilled' && result.value.inspection?.status === 'ready' &&
        (!result.value.harnessId || result.value.harnessId === h);
    });
  }
  create({json,png,player}:{json?:string;png?:string;player?:string}) {
    if (!json && !png) throw Error('请选择角色卡。');
    const card = png ? parseCharacterCardPng(Buffer.from(png,'base64')) : parseCharacterCardJson(JSON.parse(json!));
    const {name,description,personality,scenario,firstMessage,embeddedLorebook} = card;
    if (!name || !(description || firstMessage || personality || scenario)) throw Error('角色卡缺少人物或开场信息。');
    const minimal = {name,description,personality,scenario,firstMessage,embeddedLorebook};
    if (Buffer.byteLength(JSON.stringify(minimal))>512*1024) throw Error('卡片文本超过 512 KiB。');
    const story: Story = {id:randomUUID(),revision:0,card:minimal,player:player?.trim().slice(0,64)||'旅人',floors:[],bindings:{}};
    if (Buffer.byteLength(JSON.stringify(view(story))) > MAX_INITIAL_VIEW_BYTES)
      throw Error('角色卡展开后的快照超过 1 MiB，请精简开场内容。');
    return this.save(story);
  }
  get(p:{id:string}) {
    const s=this.stories.find(x=>x.id===p.id);
    if (!s) throw Error('存档不存在。');
    return s;
  }
  private idle(p:Selection) {
    const s=this.get(p);
    if (s.pending || s.revision!==p.revision) throw Error('存档正在生成或已更新，请刷新。');
    return s;
  }
  preview(p:Selection) { return compose(this.idle(p),p.input); }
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
    const prompt=compose(s,p.input);
    const current=await run(['thread','read',binding.thread]);
    check(current,h,binding.thread);
    if (this.get(p)!==s || current.status!=='completed' || current.turn?.turnId!==binding.cursor)
      throw Error('存档或线程已变更，请刷新或更换专用会话。');
    const pending:Request={key:randomUUID(),harness:h,thread:binding.thread,input:p.input};
    // Persist before dispatch. If the CLI times out, never replay an ambiguous send.
    const reserved=this.save({...s,pending});
    const ack=await run(['thread','send',binding.thread,'--message-file','-','--watch','false'],prompt);
    check(ack,h,binding.thread);
    if (this.get(p)!==reserved || !ack.turnId || ack.turnId===binding.cursor || ack.status!=='running')
      throw Error('发送状态不明，请检查写作线程。');
    return this.save({...s,pending:{...pending,turnId:ack.turnId}});
  }
  private async readPending(req: Request, run: Runner) {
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
    if (this.get(p) !== s) return this.get(p);
    if (reply.pendingQuestions?.length) throw Error('请在写作线程处理待确认事项。');
    if (reply.status==='running') return s;
    if (reply.status!=='completed' || reply.turn?.status!=='completed' ||
        reply.result?.availability!=='available' || !reply.result.text?.trim()) throw Error('未取得成功的最终正文，未写入。');
    const floor=parseFloor(s,req,reply.result.text);
    return this.save({...s,pending:undefined,revision:s.revision+1,floors:[...s.floors,floor],
      bindings:{...s.bindings,[req.harness]:{thread:req.thread,cursor:req.turnId}}});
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
      if (this.get(p) !== stopping) return this.get(p);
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
function view(s:Story) {
  // Bound expansion before allocating a potentially much larger string for a repeated name.
  let remaining = MAX_INITIAL_VIEW_BYTES;
  const nameBytes = Buffer.byteLength(s.card.name);
  const playerBytes = Buffer.byteLength(s.player);
  const opening = s.card.firstMessage.replace(/{{(char|user)}}/gi, (_, token: string) => {
    const isChar = token.toLowerCase() === 'char';
    remaining -= isChar ? nameBytes : playerBytes;
    if (remaining < 0) throw Error('角色卡展开后的快照超过 1 MiB，请精简开场内容。');
    return isChar ? s.card.name : s.player;
  });
  const floors=[];
  let budget=640*1024;
  for (let i=s.floors.length-1;i>=0;i--) {
    const {text,input,harness}=s.floors[i];
    budget-=Buffer.byteLength(JSON.stringify({text,input}));
    if (budget<0 && floors.length) break;
    floors.unshift({text,input,harness,index:i+1});
  }
  return {id:s.id,name:s.card.name,opening,
    player:s.player,revision:s.revision,bindings:s.bindings,pending:s.pending??null,
    floors,state:s.floors.at(-1)?.state??{}};
}

export function activate(ctx:Context) {
  const studio=new Studio(ctx.dataDir);
  ctx.handle('library',()=>({stories:studio.list(),setup:SETUP}));
  ctx.handle('available',()=>studio.available());
  ctx.handle('preview',p=>studio.preview(p as Selection));
  ctx.handle('create',p=>view(studio.create(p as Parameters<Studio['create']>[0])));
  for (const action of ['get','bind','start','sync','stop','discard','undo'] as const) {
    ctx.handle(action, async p=>{
      const params=p as Selection & {key:string};
      if (action==='stop' && !params.key) throw Error('缺少回合标识。');
      return view(await studio[action](params));
    });
  }
}
