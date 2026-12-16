import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { resolveSensitiveWordFilterConfig } from '../core/bopomofo-filter.js';
import { resolvePromptPaddingConfig } from '../core/prompt-padding.js';
import { parseStRegex } from '../core/regex-engine.js';
import type { Lorebook, LorebookEntry, Preset, PresetPromptItem } from '../core/types.js';
import { byId, type Card, type Library, type Story } from './store.js';

const text = (kib: number) => z.string().refine(v => Buffer.byteLength(v) <= kib * 1024, '超过 ' + kib + ' KiB');
const name = z.string().trim().min(1).refine(v => [...v].length <= 120, '超过 120 字');
const role = z.enum(['system', 'user', 'assistant']);
const depth = z.number().int().min(0).max(99);
const order = z.number().int().min(-10000).max(100000);
const strings = z.array(z.string());

function checked<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const reason = issue.code === 'custom' ? issue.message : '无效';
  throw Error(label + (issue.path.length ? ' ' + issue.path.join('.') : '') + reason + '。');
}

const sensitive = z.object({
  enabled: z.boolean(), useBuiltInWords: z.boolean(), injectHint: z.boolean(),
  customWordsText: text(64), excludeWordsText: text(32),
}).partial().strict();
const padding = z.object({
  enabled: z.boolean(), mode: z.enum(['fixed', 'random']), fixedEntryId: z.string(),
  useBuiltInPool: z.boolean(), customCorpusText: text(128), customIgnoreInstruction: text(2),
}).partial().strict();

export function filterConfig(s: Story, patch: unknown) {
  return resolveSensitiveWordFilterConfig({ ...s.sensitiveFilterConfig, ...checked(sensitive, patch, '注音设置') });
}

export function paddingConfig(s: Story, patch: unknown) {
  return resolvePromptPaddingConfig({ ...s.promptPaddingConfig, ...checked(padding, patch, '校准语料设置') });
}

export function previewText(raw: unknown) { return checked(text(64), raw, '试算文本'); }

export function variables(s: Story, op: 'set' | 'delete' | 'clear', key?: string, value?: string) {
  if (op === 'clear') return {};
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k || [...k].length > 128 || ['__proto__', 'constructor', 'prototype'].includes(k))
    throw Error('变量名无效或超过 128 字。');
  const next = { ...s.chatVariables };
  if (op === 'delete') delete next[k];
  else next[k] = checked(text(16), value, '变量值');
  if (Object.keys(next).length > 200 || Buffer.byteLength(JSON.stringify(next)) > 64 * 1024)
    throw Error('变量不能超过 200 个或 64 KiB。');
  return next;
}

const cardFields = z.object({
  name, description: z.string(), personality: z.string(), scenario: z.string(),
  firstMessage: z.string(), alternateGreetings: strings.max(32), systemPrompt: z.string(),
  postHistoryInstructions: z.string(), messageExample: z.string(),
}).partial().strict();

export function cardDetail(card: Card) {
  const { name, description, personality, scenario, firstMessage, alternateGreetings = [],
    systemPrompt, postHistoryInstructions, messageExample } = card;
  return { name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample };
}

export function patchCard(card: Card, patch: unknown): Card {
  return { ...card, ...checked(cardFields, patch, '角色卡字段') };
}

export function bookName(raw: unknown) { return checked(name, raw, '世界书名称'); }

const entryFields = z.object({
  uid: z.string().min(1), comment: z.string(), keys: strings, secondaryKeys: strings,
  selective: z.boolean(), selectiveLogic: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  constant: z.boolean(), content: text(128), enabled: z.boolean(), order, depth, role,
  position: z.enum(['before_char', 'after_char', 'in_chat']), preventRecursion: z.boolean(),
  excludeRecursion: z.boolean(), caseSensitive: z.boolean(),
}).partial().strict();

export function entryDetail(e: LorebookEntry) {
  const { uid, comment, keys, secondaryKeys, selective, selectiveLogic, constant, content, enabled, order,
    position, depth = 0, role = 'system', preventRecursion = false, excludeRecursion = false, caseSensitive = false } = e;
  return { uid, comment, keys, secondaryKeys, selective, selectiveLogic, constant, content, enabled, order,
    position, depth, role, preventRecursion, excludeRecursion, caseSensitive };
}

export type EntryChange = { entry: unknown } | { uid: string; enabled: boolean } | { uid: string };
export function editBook(book: Lorebook, op: 'save' | 'delete' | 'toggle', p: EntryChange): Lorebook {
  const patch = op === 'save' ? checked(entryFields, 'entry' in p ? p.entry : null, '世界书词条') : null;
  const uid = patch ? patch.uid : checked(z.string().min(1), 'uid' in p ? p.uid : null, '词条编号');
  const old = book.entries.find(e => e.uid === uid);
  if (uid !== undefined && !old) throw Error('世界书词条不存在。');
  if (op === 'delete') return { ...book, entries: book.entries.filter(e => e !== old) };
  const base: LorebookEntry = old ?? {
    uid: randomUUID().slice(0, 12), keys: [], secondaryKeys: [], selective: false, selectiveLogic: 0,
    constant: false, content: '', comment: '', enabled: true, order: 100, position: 'after_char',
  };
  const next = patch ? { ...base, ...patch } :
    { ...base, enabled: checked(z.boolean(), 'enabled' in p ? p.enabled : null, '开关值') };
  return { ...book, entries: old ? book.entries.map(e => e === old ? next : e) : [...book.entries, next] };
}

const promptFields = z.object({
  identifier: z.string().min(1).optional(), name: z.string(), role, content: text(128), enabled: z.boolean().optional(),
  injectionPosition: z.union([z.literal(0), z.literal(1)]).optional(),
  injectionDepth: z.number().int().optional(), injectionOrder: z.number().int().optional(),
});

export function editPrompt(preset: Preset, raw: unknown, remove: boolean): Preset {
  const { prompts } = preset;
  if (remove) {
    const { identifier } = checked(z.object({ identifier: z.string().min(1) }), raw, '预设条目');
    const old = prompts.find(p => p.identifier === identifier);
    if (!old) throw Error('预设条目不存在。');
    if (old.marker) throw Error('不能删除结构占位条目。');
    return { ...preset, prompts: prompts.filter(p => p !== old) };
  }
  const patch = checked(promptFields, raw, '预设条目');
  const old = prompts.find(p => p.identifier === patch.identifier);
  if (patch.identifier !== undefined && !old) throw Error('预设条目不存在。');
  const next: PresetPromptItem = old ? {
    ...old, ...patch, unused: patch.enabled ? false : old.unused,
    isSectionHeader: old.isSectionHeader && !patch.content.trim(),
  } : {
    identifier: 'custom-' + randomUUID().slice(0, 8), marker: false, isSectionHeader: false, unused: false,
    enabled: true, injectionPosition: 0, injectionDepth: 4, injectionOrder: 100, ...patch,
  };
  return { ...preset, prompts: old ? prompts.map(p => p === old ? next : p) : [...prompts, next] };
}

const regexFields = z.object({
  id: z.string().min(1).optional(), scriptName: name, findRegex: text(8), replaceString: text(32),
  disabled: z.boolean().optional(), placement: z.array(z.number().int()).optional(),
  minDepth: z.number().int().nullable().optional(), maxDepth: z.number().int().nullable().optional(),
  markdownOnly: z.boolean().optional(), promptOnly: z.boolean().optional(),
  substituteRegex: z.number().int().min(0).max(2).optional(), trimStrings: strings.optional(),
});

export function editRegex(rules: Library['regexScripts'], raw: unknown) {
  const patch = checked(regexFields, raw, '正则规则');
  const old = patch.id === undefined ? undefined : byId(rules, patch.id, '正则');
  const pattern = patch.findRegex.trim();
  const literal = /^\/([\s\S]*)\/([a-z]*)$/i.exec(pattern);
  if (!parseStRegex(pattern) || (literal && (!literal[1] || /[^gimsuyd]/.test(literal[2]))))
    throw Error('正则表达式或标志无效，请检查语法。');
  const rule = { disabled: false, placement: [2], ...old, ...patch, id: old?.id ?? randomUUID() };
  // Preserve the wildcard semantics of [] on legacy rules when the placement hasn't changed.
  if (patch.placement !== undefined && (!old || old.placement.length || patch.placement.length))
    rule.strictPlacement = !patch.placement.length;
  return rule;
}

const MiB = 1024 * 1024;
export const CHAT_LIMIT = 6 * MiB;
const uploadLimits = {
  card_png: 12 * MiB, chat_jsonl: CHAT_LIMIT, card_json: 2 * MiB, lorebook: 2 * MiB,
  preset: 2 * MiB, regex: 2 * MiB, tabledb_template: 2 * MiB, ruby_config: 2 * MiB,
};
type Begin = { kind: keyof typeof uploadLimits; totalBytes: number; name?: string };
type Upload = Begin & {
  buffer: Buffer; nextIndex: number; receivedBytes: number; expires: number; timer: NodeJS.Timeout;
};
const lifetime = 5 * 60 * 1000;

export class Uploads {
  private sessions = new Map<string, Upload>();

  private release(id: string) {
    const session = this.sessions.get(id);
    if (session) clearTimeout(session.timer);
    this.sessions.delete(id);
  }

  private session(id: string) {
    const session = this.sessions.get(id);
    if (!session || session.expires <= Date.now()) {
      this.release(id);
      throw Error('上传会话不存在或已过期。');
    }
    return session;
  }

  begin({ kind, totalBytes, name }: Begin) {
    if (typeof kind !== 'string' || !Object.hasOwn(uploadLimits, kind)) throw Error('上传类型无效。');
    if (!Number.isInteger(totalBytes) || totalBytes < 1 || totalBytes > uploadLimits[kind])
      throw Error('文件大小无效或超过 ' + uploadLimits[kind] / MiB + ' MiB。');
    if (name !== undefined && typeof name !== 'string') throw Error('文件名无效。');
    for (const [id, session] of this.sessions) if (session.expires <= Date.now()) this.release(id);
    if (this.sessions.size >= 4) throw Error('最多同时上传 4 个文件。');
    const uploadId = randomUUID();
    // A single bounded allocation also limits overhead for very small chunks.
    this.sessions.set(uploadId, { kind, totalBytes, name, buffer: Buffer.alloc(totalBytes),
      receivedBytes: 0, nextIndex: 0, expires: Date.now() + lifetime,
      timer: setTimeout(() => this.release(uploadId), lifetime).unref() });
    return { uploadId, chunkBytes: 512 * 1024 };
  }

  chunk({ uploadId, index, data }: { uploadId: string; index: number; data: string }) {
    const s = this.session(uploadId);
    if (index !== s.nextIndex) throw Error('请按顺序上传分片。');
    if (typeof data !== 'string' || !data || Buffer.byteLength(data) > MiB)
      throw Error('分片不能为空或超过 1 MiB。');
    const binary = s.kind === 'card_png';
    const bytes = Buffer.from(data, binary ? 'base64' : 'utf8');
    if (binary && bytes.toString('base64') !== data) throw Error('PNG 分片的 Base64 编码无效。');
    if (s.receivedBytes + bytes.length > s.totalBytes) throw Error('累计分片超过声明的文件大小。');
    bytes.copy(s.buffer, s.receivedBytes);
    s.receivedBytes += bytes.length;
    s.nextIndex++;
    return { uploadId, index, receivedBytes: s.receivedBytes };
  }

  take(uploadId: string) {
    const s = this.session(uploadId);
    try {
      if (s.receivedBytes !== s.totalBytes) throw Error('文件尚未上传完整。');
      return { kind: s.kind, name: s.name, data: s.buffer.toString(s.kind === 'card_png' ? 'base64' : 'utf8') };
    } finally {
      this.release(uploadId);
    }
  }

  abort({ uploadId }: { uploadId: string }) {
    this.release(uploadId);
    return { aborted: true };
  }
}
