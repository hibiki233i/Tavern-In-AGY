import { createHash } from 'node:crypto';
import { cleanAssistantHistory } from '../core/story-input.js';
import { openingDigest as openingMarker } from '../core/st-chat-importer.js';

// Chapter summaries an imported chat already holds (柏宝书, or upstream's portable record). They are
// reused in place of the floor summaries they cover and never generated or rewritten here.
// The portable format, the stamp and the grouping rules follow upstream's core/paired-history.ts.

export type HistoryLeaf = { id: string; index: number; stamp: string; summary: string };
export type HistoryGroup = { id: string; level: number; childIds: string[]; text: string };
export type PairedHistory = {
  greeting: number; openingDigest: string; openingId?: string; leaves: HistoryLeaf[]; parents: HistoryGroup[];
};
/** Floors are numbered from 1; both ends are included. */
export type HistorySpan = { start: number; end: number; text: string };
type PairedFloor = { input: string; text: string; memorySummary?: string; userOnly?: true; hidden?: true };
type PairedCard = { firstMessage: string; alternateGreetings?: string[] };
type PairedStory = { pairedHistory?: PairedHistory; greetingIndex: number; card: PairedCard; floors: PairedFloor[] };
/** The chat rows behind an import: the header's metadata, the opening line and each floor's messages. */
export type ChatRows = {
  metadata: unknown; opening?: unknown; turns: { users: unknown[]; reply: unknown }[];
};

// Upstream's importer still stops at 256 KB, which a chat of about a thousand floors passes. A larger
// record is only read back by the Host.
const MAX_BOOK = 1_000_000;
const MAX_ITEMS = 4096, MAX_TEXT = 16_000, MAX_ID = 256, MAX_LEVEL = 32;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Fields = Record<string, unknown>;
const record = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= MAX_ID;
const validText = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= MAX_TEXT;
const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const isIndex = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && (v as number) >= min;

export const openingTemplate = (card: PairedCard, index: number) =>
  (index === 0 ? card.firstMessage : card.alternateGreetings?.[index - 1]) ?? '';

/** Content, not identity: switching back to the summarized draft makes its stamp match again. */
export function historyStamp(floor: PairedFloor, index: number) {
  return digest([index, floor.input || '', floor.text, floor.memorySummary?.trim() || '']);
}

// One bad id makes the list ambiguous, so it is dropped whole; other bad rows are only skipped.
function readGroups(rows: unknown, native: boolean): HistoryGroup[] {
  if (!Array.isArray(rows) || rows.length > MAX_ITEMS) return [];
  const result: HistoryGroup[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    const { id, level, childIds, text, imported } = record(row);
    if (!validId(id) || ids.has(id)) return [];
    ids.add(id);
    if ((native && imported) || !validText(text) || !isIndex(level, 1) || level > MAX_LEVEL ||
        !Array.isArray(childIds) || !childIds.length || childIds.length > MAX_ITEMS || !childIds.every(validId)) continue;
    result.push({ id, level, childIds: [...childIds], text: text.trim() });
  }
  return result.sort((a, b) => a.level - b.level);
}

// A fresh record holding only known fields and the leaves some group can reach. A long chat has a leaf
// per floor, and the unused ones would push it past the size limit.
function bounded(greeting: number, opening: string, openingId: unknown, leaves: HistoryLeaf[],
  parents: HistoryGroup[]): PairedHistory | undefined {
  const ids = [...leaves, ...parents].map(node => node.id);
  if (validId(openingId)) ids.push(openingId);
  if (!parents.length || new Set(ids).size !== ids.length ||
      new Set(leaves.map(leaf => leaf.index)).size !== leaves.length) return;
  const used = new Set(parents.flatMap(parent => parent.childIds));
  const book: PairedHistory = { greeting, openingDigest: opening,
    ...(validId(openingId) && used.has(openingId) && { openingId }),
    leaves: leaves.filter(leaf => used.has(leaf.id)), parents };
  if (book.leaves.length && JSON.stringify(book).length <= MAX_BOOK) return book;
}

function readLeaf(value: unknown): HistoryLeaf | undefined {
  const { id, index, stamp, summary } = record(value);
  if (validId(id) && isIndex(index, 1) && isDigest(stamp) && isDigest(summary)) return { id, index, stamp, summary };
}

/** A record read back from a story or an archive. Anything unexpected drops the record, not the story. */
export function parsePairedHistory(raw: unknown): PairedHistory | undefined {
  const value = record(raw);
  const { greeting, openingDigest, openingId, leaves, parents } = value;
  if (!isIndex(greeting, 0) || !isDigest(openingDigest) || !Array.isArray(leaves) || leaves.length > MAX_ITEMS) return;
  const read = leaves.map(readLeaf);
  if (read.some(leaf => !leaf)) return;
  return bounded(greeting, openingDigest, openingId, read as HistoryLeaf[], readGroups(parents, false));
}

// A floor imported as hidden keeps its chapter: historySpans leaves it out until the floor is restored.
// A mark on a row whose floor did not take it still keeps that row out of the record.
const omitted = (extra: Fields, floorHidden?: boolean) =>
  !!(extra.bbs_omit || extra.bbs_internal_notice || (extra.tavern_hidden_turn && !floorHidden));
const omittedRow = (row: unknown, floorHidden?: boolean) => omitted(record(record(row).extra), floorHidden);

function openingLeafId(extra: Fields, greeting: number) {
  const leaf = record(extra.bbs_leaf);
  if (validId(leaf.id) && validText(leaf.text) && !leaf.seed && !omitted(extra) && (leaf.swipe ?? 0) === greeting)
    return leaf.id;
}

// SillyTavern stores the opening with its name macros filled in. Anything looser than an exact match
// would keep a chapter that describes an opening the card no longer has.
function sameOpening(first: Fields, greeting: number, template: string, forms: string[]) {
  const text = typeof first.mes === 'string' ? first.mes : '';
  const marker = record(record(first.extra).tavern_host_opening);
  if (marker.index === greeting && marker.digest === openingMarker(template, text)) return true;
  const plain = (value: string) => value.replace(/\r\n/g, '\n').trim();
  return (first.swipe_id ?? 0) === greeting && forms.some(form => plain(form) === plain(text));
}

// Leaves from the portable record are matched by position and stamp. One malformed leaf means
// the file was edited by hand, and none of it is trusted.
function portableLeaves(list: unknown[], rows: ChatRows, floors: PairedFloor[]): HistoryLeaf[] | undefined {
  if (list.length > MAX_ITEMS) return;
  const leaves: HistoryLeaf[] = [];
  const seen = new Set<number>();
  for (const item of list) {
    const leaf = readLeaf(item);
    // Checked before hashing, so repeated positions cannot make this quadratic.
    if (!leaf || seen.has(leaf.index)) return;
    seen.add(leaf.index);
    const floor = floors[leaf.index - 1], source = rows.turns[leaf.index - 1];
    if (floor && !floor.userOnly && source?.reply &&
        ![source.reply, ...source.users].some(row => omittedRow(row, floor.hidden)) &&
        leaf.stamp === historyStamp(floor, leaf.index)) leaves.push(leaf);
  }
  return leaves;
}

function nativeLeaves(rows: ChatRows, floors: PairedFloor[]): HistoryLeaf[] | undefined {
  const leaves: HistoryLeaf[] = [];
  for (let i = 0; i < floors.length; i++) {
    const floor = floors[i], source = rows.turns[i];
    if (floor.userOnly || !source?.reply || source.users.some(row => omittedRow(row, floor.hidden))) continue;
    const reply = record(source.reply);
    const extra = record(reply.extra), leaf = record(extra.bbs_leaf);
    const swipe = reply.swipe_id ?? 0;
    // The leaf describes one swipe. An edited mes or another selection is a different reply.
    if (!isIndex(swipe, 0) || (leaf.swipe ?? 0) !== swipe || omitted(extra, floor.hidden) ||
        (Array.isArray(reply.swipes) && reply.swipes[swipe] !== reply.mes) ||
        !validId(leaf.id) || !validText(leaf.text) || leaf.seed ||
        (floor.memorySummary !== undefined && leaf.text.trim() !== floor.memorySummary.trim())) continue;
    leaves.push({ id: leaf.id, index: i + 1, stamp: historyStamp(floor, i + 1), summary: digest(leaf.text.trim()) });
    if (leaves.length > MAX_ITEMS) return;
  }
  return leaves;
}

/** The record to store with a freshly imported playthrough, if the file holds one that checks out. */
export function importPairedHistory(rows: ChatRows, floors: PairedFloor[], greeting: number, template: string,
  openingForms: string[]): PairedHistory | undefined {
  const metadata = record(rows.metadata), first = record(rows.opening);
  const portable = record(metadata.tavern_paired_history);
  const own = portable.version === 1 && portable.greeting === greeting && Array.isArray(portable.leaves);
  const parents = readGroups(own ? portable.parents : record(metadata.baibai_book).summaries, !own);
  if (!parents.length || !sameOpening(first, greeting, template, openingForms)) return;
  const leaves = own ? portableLeaves(portable.leaves as unknown[], rows, floors) : nativeLeaves(rows, floors);
  if (!leaves) return;
  const openingId = own ? portable.openingId : openingLeafId(record(first.extra), greeting);
  return bounded(greeting, digest(template), openingId, leaves, parents);
}

type Range = { start: number; end: number; level: number };

// Groups must be complete and contiguous against the floors as they read now.
function resolve(book: PairedHistory, floors: PairedFloor[]) {
  const none = { spans: [] as HistorySpan[], emitted: [] as HistoryGroup[], ranges: new Map<string, Range>() };
  const ranges = new Map<string, Range>();
  const { openingId } = book;
  // The opening sits before floor 1.
  if (openingId && ![...book.leaves, ...book.parents].some(node => node.id === openingId))
    ranges.set(openingId, { start: 0, end: 0, level: 0 });
  for (const leaf of book.leaves) {
    const floor = floors[leaf.index - 1];
    if (floor && !floor.userOnly && leaf.stamp === historyStamp(floor, leaf.index))
      ranges.set(leaf.id, { start: leaf.index, end: leaf.index, level: 0 });
  }
  const spans: HistorySpan[] = [], emitted: HistoryGroup[] = [];
  const claimed = new Set<string>(), texts = new Set<string>();
  for (const parent of book.parents) {
    const children: Range[] = [];
    for (const id of parent.childIds) {
      // One item cannot belong to two groups, nor count twice in one.
      if (claimed.has(id)) return none;
      claimed.add(id);
      const child = ranges.get(id);
      if (child) children.push(child);
    }
    children.sort((a, b) => a.start - b.start);
    if (!children.length || children.length !== parent.childIds.length ||
        Math.max(...children.map(c => c.level)) + 1 !== parent.level ||
        children.some((c, i) => i > 0 && children[i - 1].end + 1 !== c.start)) continue;
    const start = children[0].start, end = children[children.length - 1].end;
    ranges.set(parent.id, { start, end, level: parent.level });
    // The opening alone, or with only floor 1, saves nothing.
    if (!end || (!start && end === 1)) continue;
    if (texts.has(parent.text)) return none;
    texts.add(parent.text);
    emitted.push(parent);
    spans.push({ start: Math.max(1, start), end, text: parent.text });
  }
  return { spans, emitted, ranges };
}

// The record belongs to one opening. Another greeting or a replaced card makes it inert, not deleted.
const applies = (s: PairedStory, book: PairedHistory) =>
  book.greeting === s.greetingIndex && book.openingDigest === digest(openingTemplate(s.card, s.greetingIndex));

/** The chapters that can stand in for these floors. One that tells of a hidden floor cannot. */
export function historySpans(s: PairedStory, floors: PairedFloor[] = s.floors): HistorySpan[] {
  const book = s.pairedHistory;
  if (!book || !applies(s, book)) return [];
  // hiddenBefore[n] counts the hidden floors among the first n.
  const hiddenBefore = [0];
  for (const floor of floors) hiddenBefore.push(hiddenBefore[hiddenBefore.length - 1] + Number(!!floor.hidden));
  return resolve(book, floors).spans.filter(span => hiddenBefore[span.end] === hiddenBefore[span.start - 1]);
}

/** Whether a chat file brought chapter summaries at all, so the reader can say when none were taken. */
export function carriesChapters(metadata: unknown) {
  const { baibai_book, tavern_paired_history } = record(metadata);
  const filled = (rows: unknown) => Array.isArray(rows) && rows.length > 0;
  return filled(record(baibai_book).summaries) || filled(record(tavern_paired_history).parents);
}

// Hashing every referenced floor takes about 10 ms on a 2000-floor chat, and each poll builds a view.
// A saved story is replaced rather than edited, so the object itself is the key.
const counts = new WeakMap<PairedStory, { chapters: number; usable: number }>();

/** Counts only: chapter text and ids never go to the reader. */
export function pairedHistoryInfo(s: PairedStory) {
  if (!s.pairedHistory) return;
  let info = counts.get(s);
  if (!info) counts.set(s, info = { chapters: s.pairedHistory.parents.length, usable: historySpans(s).length });
  return info;
}

/** The portable record for a SillyTavern export: only groups that still match, and what they refer to. */
export function exportPairedHistory(s: PairedStory) {
  const book = s.pairedHistory;
  if (!book || !applies(s, book)) return;
  const { emitted, ranges } = resolve(book, s.floors);
  if (!emitted.length) return;
  const groups = new Map(book.parents.map(parent => [parent.id, parent]));
  const used = new Set<string>(), keep = new Set<string>();
  const queue = emitted.map(parent => parent.id);
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    used.add(id);
    const parent = groups.get(id);
    if (!parent || !ranges.has(id) || keep.has(id)) continue;
    keep.add(id);
    queue.push(...parent.childIds);
  }
  return { version: 1, greeting: book.greeting,
    ...(book.openingId && used.has(book.openingId) && { openingId: book.openingId }),
    leaves: book.leaves.filter(leaf => used.has(leaf.id)).map(({ id, index, stamp, summary }) => ({ id, index, stamp, summary })),
    parents: book.parents.filter(parent => keep.has(parent.id)) };
}

/** Floors by position, counted from 0; `end` is excluded. */
export type SummaryEntry = { start: number; end: number; text: string };

/**
 * Chooses how the floors in [from, to) are told, from the newest back: one chapter where it is complete
 * and shorter than its floor lines, otherwise floor by floor. The newest `protect` floors before `to`
 * always stay floor by floor. A chapter counts as one entry.
 */
export function selectSummaries({ spans, from, to, line, protect = 8, maxEntries = Infinity, maxChars = Infinity,
  number = (index: number) => index + 1 }: {
  spans: HistorySpan[]; from: number; to: number; line: (index: number) => string;
  protect?: number; maxEntries?: number; maxChars?: number;
  /** The floor number at a position, when the positions skip hidden floors. */
  number?: (index: number) => number;
}): SummaryEntry[] {
  const endings = new Map<number, HistorySpan[]>();
  for (const span of spans) {
    if (span.end > to - protect) continue;
    const list = endings.get(span.end);
    if (list) list.push(span); else endings.set(span.end, [span]);
  }
  for (const list of endings.values()) list.sort((a, b) => a.start - b.start);
  const lines = new Map<number, string>();
  const floorLine = (i: number) => {
    let text = lines.get(i);
    if (text === undefined) lines.set(i, text = line(i));
    return text;
  };
  const entries: SummaryEntry[] = [];
  // Characters of the entries joined by newlines.
  let used = -1;
  const fits = (text: string) => used + text.length + 1 <= maxChars;
  const take = (start: number, end: number, text: string) => {
    entries.push({ start, end, text });
    used += text.length + 1;
  };
  floors: for (let i = to - 1; i >= from && entries.length < maxEntries; i--) {
    for (const span of endings.get(i + 1) ?? []) {
      const start = span.start - 1;
      const body = cleanAssistantHistory(span.text);
      if (start < from || !body) continue;
      const text = `[第 ${number(start)}–${number(span.end - 1)} 楼章节总结] ${body}`;
      if (!fits(text)) continue;
      const originals = Array.from({ length: span.end - start }, (_, n) => floorLine(start + n));
      if (Buffer.byteLength(text) >= Buffer.byteLength(originals.join('\n'))) continue;
      take(start, span.end, text);
      i = start;
      continue floors;
    }
    const text = floorLine(i);
    if (!fits(text)) break;
    take(i, i + 1, text);
  }
  return entries.reverse();
}
