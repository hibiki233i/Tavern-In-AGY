// Host-side rules for the Tavern Helper's write paths. Pure functions: the Studio owns saving.
// A script's request is untrusted input. Every value is rebuilt from known fields and bounded.
import { randomUUID } from 'node:crypto';
import type { LorebookEntry, PresetPromptItem } from '../core/types.js';
import { activateCandidate, candidatesOf, type Candidate, type Floor, type Story } from './store.js';

/** Per-story switches for what the helper may do beyond the reviewed bridge. HTTPS is enabled with the bridge by default. */
export type HelperAccess = {
  /** generate() / generateRaw() start a real model request through the background executor. */
  generate: boolean;
  /** Message, worldbook, preset and story-variable writes apply without a per-call review. */
  directWrite: boolean;
  /** Scripts may rewrite the final prompt of a story turn before it is sent. */
  requestHook: boolean;
  /** Tool calls: tool descriptions go into requests and the model's calls run the registered functions. */
  toolCalls: boolean;
  /** Enabled for existing and new bridged stories without rewriting the stored host lists. */
  openHttps: boolean;
  /** Restricted mode uses the previously saved hosts when network is enabled. */
  network: boolean;
  networkHosts: string[];
  /** The assistant document carries a SillyTavern-shaped skeleton (#chat, .mes, #send_textarea). */
  hostDom: boolean;
  /** Provide a Tavern mount point, template compiler and active story resources at startup. */
  compatibility: boolean;
  /** The assistant keeps running while another page of the studio is open. */
  keepAlive: boolean;
};

export const HELPER_ACCESS_DEFAULT: HelperAccess = Object.freeze({
  generate: false, directWrite: false, requestHook: false, toolCalls: false,
  openHttps: true, network: false, networkHosts: [] as string[], hostDom: false, compatibility: false, keepAlive: false,
}) as HelperAccess;

const HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A host as a CSP source accepts it: a lower-case name, optionally with one leading wildcard label. */
export function networkHost(raw: unknown) {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '') : '';
  if (!HOST.test(text) || text.length > 253) throw Error('联网地址无效：' + String(raw).slice(0, 80));
  return text;
}

// Kept separate from helper permissions so static plates never need a bridge.
export function imageHostsOf(raw: unknown, strict = false): string[] {
  const hosts = new Set<string>();
  if (Array.isArray(raw) && raw.length <= 32) {
    for (const item of raw) {
      try {
        const host = networkHost(item);
        if (!host.startsWith('*.')) { hosts.add(host); continue; }
      } catch { /* Do not echo a pasted signed URL. */ }
      if (strict) throw Error('请只填写图片的 HTTPS 域名，不含通配符、路径或参数。');
    }
  } else if (strict) throw Error('图片域名须为列表，最多 32 个。');
  return [...hosts];
}

export function helperAccessOf(raw: unknown, strict = false): HelperAccess {
  if (raw === undefined || raw === null) return { ...HELPER_ACCESS_DEFAULT, networkHosts: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw Error('助手权限设置无效。');
    return { ...HELPER_ACCESS_DEFAULT, networkHosts: [] };
  }
  const v = raw as Record<string, unknown>;
  const out = { ...HELPER_ACCESS_DEFAULT, networkHosts: [] as string[] };
  for (const key of ['generate', 'directWrite', 'requestHook', 'toolCalls', 'openHttps', 'network', 'hostDom', 'compatibility', 'keepAlive'] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] !== 'boolean') {
      if (strict) throw Error('助手权限设置无效。');
      continue;
    }
    out[key] = v[key] as boolean;
  }
  if (Array.isArray(v.networkHosts)) {
    if (strict && v.networkHosts.length > 32) throw Error('联网地址最多 32 个。');
    const hosts: string[] = [];
    for (const item of v.networkHosts.slice(0, 32)) {
      try { hosts.push(networkHost(item)); }
      catch (error) { if (strict) throw error; }
    }
    out.networkHosts = [...new Set(hosts)];
  } else if (strict && v.networkHosts !== undefined) throw Error('联网地址必须是列表。');
  return out;
}

// ---------- variables

export const VARIABLE_SCOPE_LIMIT = 64 * 1024;
export const VARIABLE_TOTAL_LIMIT = 4 * 1024 * 1024;

/** A copy that is plain JSON, with keys that cannot reach a prototype. */
export function plainVariables(raw: unknown, label = '变量'): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error(label + '必须是普通对象。');
  let text: string;
  try { text = JSON.stringify(raw); }
  catch { throw Error(label + '必须是 JSON 数据。'); }
  if (Buffer.byteLength(text) > VARIABLE_SCOPE_LIMIT) throw Error(label + '超过 64 KiB。');
  const parsed = JSON.parse(text, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
    return value;
  });
  return parsed;
}

const scopeId = (raw: unknown, label: string) => {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.length > 200 || /[\n\r]/.test(text)) throw Error(label + '无效。');
  return text;
};

export type HelperVariableStore = {
  global?: Record<string, unknown>;
  character?: Record<string, Record<string, unknown>>;
  script?: Record<string, Record<string, unknown>>;
  extension?: Record<string, Record<string, unknown>>;
};

/** Library-wide scopes: these never touch a story, so they need no idle story or review. */
export function storeLibraryVariables(store: HelperVariableStore | undefined, scope: string, id: unknown,
  value: unknown, keepEmpty = false): HelperVariableStore {
  const next: HelperVariableStore = { ...store };
  const data = plainVariables(value, '助手变量');
  if (scope === 'global') next.global = data;
  else if (scope === 'character' || scope === 'script' || scope === 'extension') {
    const key = scopeId(id, scope === 'character' ? '角色编号' : scope === 'script' ? '脚本编号' : '扩展编号');
    // These keys name a table's own object machinery, not a group of variables.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw Error('变量分组名无效。');
    const table = { ...next[scope] };
    if (keepEmpty || Object.keys(data).length) table[key] = data;
    else delete table[key];
    if (Object.keys(table).length > 500) throw Error('助手变量分组过多。');
    next[scope] = table;
  } else throw Error('变量作用域无效。');
  if (Buffer.byteLength(JSON.stringify(next)) > VARIABLE_TOTAL_LIMIT) throw Error('助手变量合计超过 4 MiB。');
  return next;
}

export function protectedChat(s: Pick<Story, 'chatVariables' | 'helperJsonKeys'>) {
  const chatVariables = Object.fromEntries(Object.entries(s.chatVariables).filter(([key]) => /^[_$]/.test(key) || key === 'stat_data'));
  const helperJsonKeys = (s.helperJsonKeys ?? []).filter(key => Object.hasOwn(chatVariables, key));
  return { chatVariables, helperJsonKeys };
}

/** The chat scope: strings stay as they are, anything else is kept as JSON and read back as JSON. */
export function chatVariablesFrom(value: Record<string, unknown>, story?: Story) {
  // Only an import into a brand new playthrough can initialize protected keys.
  const { chatVariables, helperJsonKeys: json } = protectedChat(story ?? { chatVariables: {} });
  for (const [key, item] of Object.entries(value)) {
    if ((story && (/^[_$]/.test(key) || key === 'stat_data')) || item === undefined) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (key !== key.trim() || !key || [...key].length > 256 || /[{}\n]|::/.test(key)) throw Error('变量名无效：' + key.slice(0, 40));
    if (typeof item === 'string') chatVariables[key] = item;
    else {
      chatVariables[key] = JSON.stringify(item);
      json.push(key);
    }
  }
  if (Object.keys(chatVariables).length > 200) throw Error('聊天变量不能超过 200 个。');
  if (Buffer.byteLength(JSON.stringify(chatVariables)) > VARIABLE_SCOPE_LIMIT) throw Error('聊天变量超过 64 KiB。');
  return { chatVariables, helperJsonKeys: json.sort() };
}

// ---------- messages

/** Message ids as SillyTavern counts them: 0 is the opening, then each floor's input (if any) and reply. */
export type MessageRef = { id: number; role: 'user' | 'assistant'; floor: number; part: 'opening' | 'u' | 'a'; key: string };

export function messageRefs(s: Pick<Story, 'floors'>): MessageRef[] {
  const refs: MessageRef[] = [{ id: 0, role: 'assistant', floor: 0, part: 'opening', key: 'opening' }];
  let id = 1;
  s.floors.forEach((f, i) => {
    if (f.input || f.userOnly) refs.push({ id: id++, role: 'user', floor: i + 1, part: 'u', key: f.key + ':u' });
    if (!f.userOnly) refs.push({ id: id++, role: 'assistant', floor: i + 1, part: 'a', key: f.key + ':a' });
  });
  return refs;
}

export type MessageOp =
  | { op: 'set'; id: number; message?: string; name?: string; swipes?: string[]; swipeId?: number }
  | { op: 'create'; before?: number | null; messages: { role: string; message: string; name?: string }[] }
  | { op: 'rotate'; begin: number; middle: number; end: number }
  | { op: 'delete'; ids: number[] };

type Row = { role: 'user' | 'assistant'; text: string; name?: string; from?: number; part?: 'u' | 'a' };

const TEXT_LIMIT = 200 * 1024;
const INPUT_LIMIT = 64 * 1024;
const text = (value: unknown, limit: number, label: string) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > limit)
    throw Error(`${label}不能为空或超过 ${limit / 1024} KiB。`);
  return value.trim();
};
const speaker = (value: unknown) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw Error('名字无效。');
  const name = [...value.trim()].slice(0, 64).join('');
  return name || undefined;
};

export type MessageEdit = { floors: Floor[]; unchanged: number; greetingIndex?: number };

// Every draft of a floor is sent with the same action.
const hideDrafts = (floor: Floor): Floor => ({ ...floor, hidden: true,
  ...(floor.candidates && { candidates: floor.candidates.map(c => ({ ...c, hidden: true as const })) }) });

/**
 * Applies one message operation to the floors. A floor is one input and one reply, so a structural
 * change is re-grouped: a reply takes the input just before it, and the original floor is kept as
 * it was wherever its input and reply still sit together. Imported standalone player messages
 * stay separate. Newly inserted actions still require a reply.
 */
export function applyMessageOp(s: Pick<Story, 'floors' | 'initState' | 'preferredHarness' | 'greetingIndex'>,
  op: MessageOp, greetingCount: number, narrate: (raw: string) => Pick<Candidate, 'text' | 'memorySummary'>): MessageEdit {
  const refs = messageRefs(s);
  const byId = new Map(refs.map(r => [r.id, r]));
  const ref = (id: unknown) => {
    const hit = Number.isInteger(id) ? byId.get(id as number) : undefined;
    if (!hit) throw Error('消息不存在：' + String(id));
    return hit;
  };
  if (op.op === 'set') {
    const r = ref(op.id);
    if (r.part === 'opening') {
      if (op.message !== undefined || op.swipes !== undefined) throw Error('开场白请在角色卡里修改，只能切换版本。');
      if (op.swipeId === undefined) return { floors: s.floors, unchanged: s.floors.length };
      if (s.floors.length) throw Error('已有楼层后不能切换开场白。');
      if (!Number.isInteger(op.swipeId) || op.swipeId < 0 || op.swipeId >= greetingCount) throw Error('开场白版本不存在。');
      return { floors: s.floors, unchanged: 0, greetingIndex: op.swipeId };
    }
    const i = r.floor - 1, floor = s.floors[i];
    let next: Floor = floor;
    if (r.part === 'u') {
      if (op.swipes !== undefined || op.swipeId !== undefined) throw Error('玩家消息没有候选。');
      const name = speaker(op.name);
      next = { ...floor, ...(op.message !== undefined && { input: text(op.message, INPUT_LIMIT, '玩家消息') }),
        ...(name && { player: name }) };
    } else {
      let candidates = candidatesOf(floor).slice();
      let index = floor.activeCandidate ?? 0;
      if (op.swipes !== undefined) {
        if (!Array.isArray(op.swipes) || !op.swipes.length || op.swipes.length > 32) throw Error('候选必须是 1 到 32 段正文。');
        const old = candidates;
        candidates = op.swipes.map((raw, n) => {
          const body = narrate(text(raw, TEXT_LIMIT, '候选正文'));
          const same = old.find(c => c.text === body.text);
          // New text in an existing place is an edit of that draft, so it stays hidden; an added one is not.
          return same ?? { harness: floor.harness, imported: true, text: body.text, state: old[Math.min(n, old.length - 1)].state,
            ...(body.memorySummary && { memorySummary: body.memorySummary }),
            ...(old[n]?.hidden && { hidden: true as const }) };
        });
        index = Math.min(index, candidates.length - 1);
      }
      if (op.swipeId !== undefined) {
        if (!Number.isInteger(op.swipeId) || op.swipeId < 0 || op.swipeId >= candidates.length) throw Error('候选序号不存在。');
        if (op.swipeId === index && op.swipes === undefined && op.message === undefined)
          return { floors: s.floors, unchanged: s.floors.length };
        index = op.swipeId;
      }
      if (op.message !== undefined) {
        const body = narrate(text(op.message, TEXT_LIMIT, '正文'));
        candidates[index] = { ...candidates[index], text: body.text, memorySummary: body.memorySummary };
      }
      next = activateCandidate(floor, candidates, index);
    }
    if (next === floor) return { floors: s.floors, unchanged: s.floors.length };
    const floors = s.floors.slice();
    floors[i] = next;
    return { floors, unchanged: i };
  }
  // A structural change: flatten, edit, re-group.
  const rows: Row[] = [];
  s.floors.forEach((f, i) => {
    if (f.input || f.userOnly) rows.push({ role: 'user', text: f.input, from: i, part: 'u', name: f.player });
    if (!f.userOnly) rows.push({ role: 'assistant', text: f.text, from: i, part: 'a' });
  });
  const at = (id: number) => id - 1; // message id n is row n-1
  if (op.op === 'create') {
    if (!Array.isArray(op.messages) || !op.messages.length || op.messages.length > 64) throw Error('一次最多新增 64 条消息。');
    const added: Row[] = op.messages.map(m => {
      if (m?.role !== 'user' && m?.role !== 'assistant') throw Error('只能新增玩家或角色消息。');
      return { role: m.role, text: m.role === 'user' ? text(m.message, INPUT_LIMIT, '玩家消息')
        : narrate(text(m.message, TEXT_LIMIT, '正文')).text, name: speaker(m.name) };
    });
    let index = rows.length;
    if (op.before !== undefined && op.before !== null) {
      if (op.before === 0) throw Error('不能在开场白之前插入消息。');
      index = at(ref(op.before).id);
    }
    rows.splice(index, 0, ...added);
  } else if (op.op === 'rotate') {
    const { begin, middle, end } = op;
    if (![begin, middle, end].every(Number.isSafeInteger) ||
        !(1 <= begin && begin < middle && middle < end && end <= refs.length)) throw Error('楼层范围无效。');
    // Rotate references only. Re-group once below, rejecting any change of input ownership.
    const segment = rows.slice(at(middle), at(end)).concat(rows.slice(at(begin), at(middle)));
    segment.forEach((row, i) => { rows[at(begin) + i] = row; });
  } else if (op.op === 'delete') {
    if (!Array.isArray(op.ids) || !op.ids.length) throw Error('请指定要删除的消息。');
    const drop = new Set(op.ids.map(id => {
      if (id === 0) throw Error('不能删除开场白。');
      return at(ref(id).id);
    }));
    for (const index of [...drop].sort((a, b) => b - a)) rows.splice(index, 1);
  } else throw Error('消息操作无效。');
  const floors: Floor[] = [];
  let input: Row | undefined;
  for (const row of rows) {
    if (row.role === 'user') {
      if (input) throw Error('两条玩家消息之间需要一条角色回复。');
      const original = row.from === undefined ? undefined : s.floors[row.from];
      if (original?.userOnly) floors.push(original);
      else input = row;
      continue;
    }
    const source = row.from === undefined ? undefined : s.floors[row.from];
    const sameInput = input ? input.from === row.from && input.part === 'u' : !source?.input;
    if (op.op === 'rotate' && !sameInput) throw Error('只能移动完整楼层，不能拆开行动和回复。');
    // A hidden floor's action stays out of the context wherever it is regrouped.
    const carried = !sameInput && input?.from !== undefined && s.floors[input.from].hidden === true;
    if (source && sameInput) floors.push(source);
    else if (source) {
      const joined: Floor = { ...source, input: input?.text ?? '' };
      // The signature goes with the action, not with the reply it now sits above.
      if (input?.name) joined.player = input.name;
      else if (input) delete joined.player;
      floors.push(carried ? hideDrafts(joined) : joined);
    } else {
      const prev = floors.at(-1);
      floors.push({
        key: randomUUID(), thread: '', input: input?.text ?? '', startedAt: Date.now(), ...(carried && { hidden: true as const }),
        ...(input?.name && { player: input.name }),
        harness: prev?.harness ?? s.preferredHarness ?? 'claude-code', imported: true, text: row.text,
        state: structuredClone(prev?.state ?? s.initState ?? {}),
      });
    }
    input = undefined;
  }
  if (input) throw Error('最后一条不能是玩家消息：在 CodexHost 里，一楼由一句行动和一段回复组成。');
  let unchanged = 0;
  while (unchanged < floors.length && unchanged < s.floors.length && floors[unchanged] === s.floors[unchanged]) unchanged++;
  return { floors, unchanged };
}

// ---------- worldbooks

const LOGIC = { and_any: 0, not_all: 1, not_any: 2, and_all: 3 } as const;
const ST_POSITIONS = ['an_top', 'an_bottom', 'em_top', 'em_bottom', 'outlet'] as const;
const strings = (v: unknown) => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()).map(x => String(x).slice(0, 500)).slice(0, 200) : [];
const int = (v: unknown, d: number, lo = -1e9, hi = 1e9) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? v as number : d;

/** A Tavern Helper worldbook entry (strategy/position objects) or a legacy lorebook entry, as stored here. */
export function loreEntryFrom(raw: unknown, old?: LorebookEntry): LorebookEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('世界书条目无效。');
  const v = raw as Record<string, any>;
  const strategy = v.strategy && typeof v.strategy === 'object' ? v.strategy : null;
  const position = v.position && typeof v.position === 'object' ? v.position : null;
  const content = typeof v.content === 'string' ? v.content : old?.content ?? '';
  if (Buffer.byteLength(content) > 128 * 1024) throw Error('世界书条目超过 128 KiB。');
  const keys = strategy ? strings(strategy.keys) : v.keys !== undefined ? strings(v.keys) : old?.keys ?? [];
  const secondary = strategy?.keys_secondary ? strings(strategy.keys_secondary.keys)
    : v.secondary_keys !== undefined ? strings(v.secondary_keys) : v.secondaryKeys !== undefined ? strings(v.secondaryKeys) : old?.secondaryKeys ?? [];
  const logicName = strategy?.keys_secondary?.logic;
  const selectiveLogic = (typeof logicName === 'string' && Object.hasOwn(LOGIC, logicName) ? LOGIC[logicName as keyof typeof LOGIC]
    : int(v.selectiveLogic, old?.selectiveLogic ?? 0, 0, 3)) as LorebookEntry['selectiveLogic'];
  const constant = strategy ? strategy.type === 'constant' : typeof v.constant === 'boolean' ? v.constant : old?.constant ?? false;
  const type = position ? position.type : typeof v.position === 'string' ? v.position : old?.stPosition ?? old?.position ?? 'before_char';
  const main = type === 'before_character_definition' || type === 'before_char' ? 'before_char'
    : type === 'at_depth' || type === 'in_chat' ? 'in_chat' : 'after_char';
  const named: Record<string, LorebookEntry['stPosition']> = { before_author_note: 'an_top', after_author_note: 'an_bottom',
    before_example_messages: 'em_top', after_example_messages: 'em_bottom' };
  const stPosition = ST_POSITIONS.find(p => p === type) ?? (typeof type === 'string' && Object.hasOwn(named, type) ? named[type] : undefined);
  const role = position?.role ?? v.role ?? old?.role;
  const enabled = typeof v.enabled === 'boolean' ? v.enabled : typeof v.disable === 'boolean' ? !v.disable : old?.enabled ?? true;
  const comment = typeof v.name === 'string' ? v.name : typeof v.comment === 'string' ? v.comment : old?.comment ?? '';
  return {
    ...(old?.nativeFields && { nativeFields: old.nativeFields }), ...(old?.nativeKey && { nativeKey: old.nativeKey }),
    uid: old?.uid ?? (v.uid !== undefined ? String(v.uid).slice(0, 64) : randomUUID()),
    keys, secondaryKeys: secondary, selective: secondary.length > 0 || (typeof v.selective === 'boolean' ? v.selective : old?.selective ?? false),
    selectiveLogic, constant, content, comment: comment.slice(0, 500), enabled,
    order: int(position?.order ?? v.order, old?.order ?? 100),
    position: main as LorebookEntry['position'], ...(stPosition && { stPosition }),
    ...(typeof (position?.outlet_name ?? v.outletName) === 'string' && { outletName: String(position?.outlet_name ?? v.outletName).slice(0, 120) }),
    ...(main === 'in_chat' && { depth: int(position?.depth ?? v.depth, old?.depth ?? 4, 0, 9999) }),
    ...(role === 'system' || role === 'user' || role === 'assistant' ? { role } : {}),
    ...(strategy && Number.isInteger(strategy.scan_depth) && { scanDepth: int(strategy.scan_depth, 2, 0, 1000) }),
  };
}

// ---------- presets

const PROMPT_ROLES = ['system', 'user', 'assistant'] as const;

/** A Tavern Helper preset prompt ({ id, position: { type, depth, order } }) or a stored one. */
export function presetPromptFrom(raw: unknown, old?: PresetPromptItem): PresetPromptItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('预设条目无效。');
  const v = raw as Record<string, any>;
  const identifier = String(v.id ?? v.identifier ?? old?.identifier ?? randomUUID()).slice(0, 120);
  const content = typeof v.content === 'string' ? v.content : old?.content ?? '';
  if (Buffer.byteLength(content) > 128 * 1024) throw Error('预设条目超过 128 KiB。');
  const position = v.position && typeof v.position === 'object' ? v.position : null;
  const inChat = position ? position.type === 'in_chat' : v.injectionPosition === 1 ? true : old?.injectionPosition === 1;
  const extra = v.extra && typeof v.extra === 'object' && !Array.isArray(v.extra) ? plainVariables(v.extra, '预设附加数据') : old?.extra;
  return {
    identifier, name: String(v.name ?? old?.name ?? identifier).slice(0, 200),
    role: PROMPT_ROLES.includes(v.role) ? v.role : old?.role ?? 'system', content,
    enabled: typeof v.enabled === 'boolean' ? v.enabled : old?.enabled ?? true,
    marker: typeof v.marker === 'boolean' ? v.marker : old?.marker ?? false,
    injectionPosition: inChat ? 1 : 0,
    injectionDepth: int(position?.depth ?? v.injectionDepth, old?.injectionDepth ?? 4, 0, 9999),
    injectionOrder: int(position?.order ?? v.injectionOrder, old?.injectionOrder ?? 100),
    isSectionHeader: typeof v.isSectionHeader === 'boolean' ? v.isSectionHeader : old?.isSectionHeader ?? false,
    ...(old?.forbidOverrides !== undefined && { forbidOverrides: old.forbidOverrides }),
    ...(v.unused === true && { unused: true }),
    ...(extra && { extra }),
  };
}

// ---------- generation

export type ChatPart = { role: 'system' | 'user' | 'assistant'; content: string };
export const GENERATE_LIMIT = 256 * 1024;

export function chatParts(raw: unknown, limit = GENERATE_LIMIT): ChatPart[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 2000) throw Error('请求消息必须是 1 到 2000 条。');
  const parts = raw.map(item => {
    const role = (item as ChatPart)?.role, content = (item as ChatPart)?.content;
    if (!PROMPT_ROLES.includes(role) || typeof content !== 'string') throw Error('请求消息格式无效。');
    return { role, content };
  });
  if (Buffer.byteLength(JSON.stringify(parts)) > limit) throw Error('请求超过 ' + limit / 1024 + ' KiB。');
  return parts;
}

const ROLE_NAME = { system: '系统', user: '用户', assistant: '助手' } as const;

/** One text for an agent worker: the messages in order, then what to answer with. */
export function generationTask(parts: ChatPart[]) {
  return ['以下是一段对话请求，请作为回复方写出下一条助手消息。', '只输出这条消息的正文，不要解释、不要加标题，也不要修改任何文件。', '',
    ...parts.map(p => `【${ROLE_NAME[p.role]}】\n${p.content}`)].join('\n');
}
