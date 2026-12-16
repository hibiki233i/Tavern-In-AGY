import { createHash } from 'node:crypto';
import { parseLorebookJson } from './lorebook-engine.js';
import type { Lorebook, LorebookEntry } from './types.js';

export type WorldInfoDocument = Record<string, unknown> & { entries: Record<string, Record<string, unknown>> };

export function worldInfoEntryKey(entry: LorebookEntry): string {
  return entry.nativeKey ?? entry.uid;
}

function nativeEntry(entry: LorebookEntry): Record<string, unknown> {
  const original = entry.nativeFields ?? {};
  const uid = /^(0|[1-9]\d*)$/.test(entry.uid) && Number.isSafeInteger(Number(entry.uid)) ? Number(entry.uid) : entry.uid;
  const stPosition = { an_top: 2, an_bottom: 3, em_top: 5, em_bottom: 6, outlet: 7 } as const;
  const position = entry.stPosition ? stPosition[entry.stPosition]
    : entry.position === 'before_char' ? 0 : entry.position === 'in_chat' ? 4 : 1;
  const originalPosition = typeof original.position === 'number' ? original.position : undefined;
  return {
    ...original,
    uid: original.uid ?? uid, key: entry.keys, keysecondary: entry.secondaryKeys,
    comment: entry.comment, content: entry.content, disable: !entry.enabled,
    constant: entry.constant, selective: entry.selective, selectiveLogic: entry.selectiveLogic,
    // A position past SillyTavern's 0–7 (from a later version) survives the round trip unchanged.
    order: entry.order, position: position === 1 && originalPosition !== undefined && originalPosition > 7 ? originalPosition : position,
    depth: entry.depth, role: entry.role === 'user' ? 1 : entry.role === 'assistant' ? 2 : 0,
    caseSensitive: entry.caseSensitive, matchWholeWords: entry.matchWholeWords,
    excludeRecursion: entry.excludeRecursion, preventRecursion: entry.preventRecursion,
    delayUntilRecursion: entry.delayUntilRecursion, scanDepth: entry.scanDepth,
    ...(entry.outletName !== undefined && { outletName: entry.outletName }),
  };
}

export function nativeWorldInfo(book: Lorebook): WorldInfoDocument {
  return {
    ...(book.nativeFields ?? { name: book.name, description: book.description, scan_depth: book.scanDepth,
      token_budget: book.tokenBudget, recursive_scanning: book.recursiveScanning, max_recursion_steps: book.maxRecursionSteps }),
    entries: Object.fromEntries(book.entries.map(entry => [worldInfoEntryKey(entry), nativeEntry(entry)])),
  };
}

export function nativeWorldInfoEntry(entry: LorebookEntry): WorldInfoDocument {
  return { entries: { [worldInfoEntryKey(entry)]: nativeEntry(entry) } };
}

export function worldInfoRevision(json: string): string {
  return createHash('sha256').update(json).digest('hex');
}

export function applyNativeWorldInfo(book: Lorebook, data: WorldInfoDocument) {
  if (!data?.entries || Array.isArray(data.entries) || typeof data.entries !== 'object'
    || Object.values(data.entries).some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('世界书 entries 必须是按 UID 索引的条目对象');
  }
  const parsed = parseLorebookJson(data, book.name, book.id);
  if (new Set(parsed.entries.map(entry => entry.uid)).size !== parsed.entries.length) throw new Error('世界书含重复 UID');
  return { ...book, ...parsed, name: book.name, importedAt: book.importedAt };
}

export function applyNativeWorldInfoEntry(book: Lorebook, current: LorebookEntry, data: WorldInfoDocument): LorebookEntry {
  const key = worldInfoEntryKey(current);
  const entries = data?.entries;
  if (!entries || Array.isArray(entries) || typeof entries !== 'object'
    || Object.keys(data).length !== 1 || Object.keys(entries).length !== 1 || !Object.hasOwn(entries, key)) {
    throw new Error('只能保存选中的一条内嵌世界书条目');
  }
  const draft = entries[key];
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('世界书条目格式无效');
  const original = nativeEntry(current);
  if (['uid', 'id'].some(field => Object.hasOwn(draft, field) && draft[field] !== original[field])) {
    throw new Error('不能更改内嵌世界书条目的 UID 或 ID');
  }
  const document = { entries: { [key]: { ...original, ...draft } } };
  const [parsed] = parseLorebookJson(document, book.name, book.id).entries;
  if (parsed.uid !== current.uid) throw new Error('不能更改内嵌世界书条目的 UID 或 ID');
  return { ...current, ...parsed, nativeKey: current.nativeKey };
}
