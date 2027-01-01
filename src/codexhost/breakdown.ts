import type { LorebookScanNote } from '../core/lorebook-engine.js';
import { estimateContextTokens } from '../core/token-estimate.js';
import type { LorebookEntry, PresetPromptItem } from '../core/types.js';
import type { InjectionOutcome } from './prompt-template.js';

// What one assembly did with each floor, lore entry and preset entry. The composer fills a Trace as it
// goes; nothing here renders a template or a macro, so a preview cannot differ from what is sent.

export type Place = NonNullable<LorebookEntry['stPosition']> | LorebookEntry['position'];
export type Segment = 'padding' | 'world' | 'opening' | 'summary' | 'history' | 'depth' | 'note' | 'state'
  | 'supplement' | 'goals' | 'action' | 'rules' | 'template' | 'hint' | 'role';
const SEGMENTS: Segment[] = ['padding', 'world', 'opening', 'summary', 'history', 'depth', 'note', 'state',
  'supplement', 'goals', 'action', 'rules', 'template', 'hint', 'role'];

/** A depth between 0 and 1 is neither before the action nor after it, so nothing would ever insert it. */
export const unreachableDepth = (depth: number) => !(depth <= 0) && !(depth >= 1);

type ScanNote = Omit<LorebookScanNote, 'skipped'> & { skipped?: LorebookScanNote['skipped'] | 'template' };

export type Trace = {
  /** One per history entry before trimming, in floor positions among those that stay; `end` is excluded. */
  told: { start: number; end: number; mode: 'full' | 'summary' | 'chapter' }[];
  /** Floors up to this number are kept by the table. */
  covered: number;
  scanned: ScanNote[];
  /** Entries that rendered to nothing on their own. */
  blank: Set<LorebookEntry>;
  injected: Map<LorebookEntry, InjectionOutcome>;
  fixed: Map<LorebookEntry, 'position' | 'depth'>;
  outletsRead: Set<string>;
  slots: { item: PresetPromptItem; content: string; afterHistory: boolean }[];
};
export const createTrace = (): Trace => ({ told: [], covered: 0, scanned: [], blank: new Set(),
  injected: new Map(), fixed: new Map(), outletsRead: new Set(), slots: [] });

export type HistoryRange = { from: number; to: number; mode: 'full' | 'summary' | 'chapter' | 'omitted';
  reason?: 'window' | 'summaryLimit' | 'table' | 'size' | 'hidden' };
export type LoreRow = { book: string; comment: string; status: 'unplaced' | 'sent' | 'missed'; reason?: string;
  position?: string; depth?: number; outlet?: string; trigger?: string; keyword?: string; fixed?: string };
export type SlotRow = { name: string; identifier: string; marker: boolean; role: string;
  position: 'before' | 'after' | 'depth' | 'history'; depth?: number; tokens: number; text?: string;
  textOmitted?: true; empty?: true; unsent?: 'depth' };
export type Breakdown = {
  tokens: { total: number; parts: { key: Segment; tokens: number }[] };
  history?: { ranges: HistoryRange[]; older?: number };
  lore?: { rows: LoreRow[]; unplaced: number; sent: number; missed: number; disabled: number };
  slots?: SlotRow[];
  moreSlots?: number;
};

const MAX_RANGES = 1000;
const MAX_LORE_ROWS = 200;
const MAX_SLOT_ROWS = 300;
const SLOT_TEXT_BUDGET = 1024 * 1024;

const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit) + '…' : text;

export function tokenBreakdown(texts: [Segment, string][]): Breakdown['tokens'] {
  const sums = new Map<Segment, number>();
  for (const [segment, text] of texts) sums.set(segment, (sums.get(segment) ?? 0) + estimateContextTokens(text));
  const parts = SEGMENTS.flatMap(key => sums.get(key) ? [{ key, tokens: sums.get(key)! }] : []);
  return { total: parts.reduce((sum, part) => sum + part.tokens, 0), parts };
}

export function addSegment(tokens: Breakdown['tokens'], key: Segment, text: string) {
  const count = estimateContextTokens(text);
  if (!count) return;
  tokens.parts.push({ key, tokens: count });
  tokens.total += count;
}

/** `numbers[i]` is the floor number of the i-th floor that stays; `dropped` counts entries trimmed to fit. */
export function historyBreakdown(trace: Trace, total: number, numbers: number[], dropped: number,
  memory: boolean): Breakdown['history'] {
  if (!total) return;
  type Fate = Pick<HistoryRange, 'mode' | 'reason'> & { chapter?: number };
  const floors: Fate[] = Array.from({ length: total }, () => ({ mode: 'omitted', reason: 'hidden' }));
  for (const n of numbers) {
    floors[n - 1] = { mode: 'omitted', reason: n <= trace.covered ? 'table' : memory ? 'summaryLimit' : 'window' };
  }
  trace.told.forEach(({ start, end, mode }, k) => {
    const fate: Fate = k < dropped ? { mode: 'omitted', reason: 'size' }
      : { mode, ...(mode === 'chapter' && { chapter: k }) };
    for (let i = start; i < end; i++) floors[numbers[i] - 1] = fate;
  });
  const ranges: HistoryRange[] = [];
  let previous: Fate | undefined;
  floors.forEach((fate, i) => {
    if (previous && previous.mode === fate.mode && previous.reason === fate.reason && previous.chapter === fate.chapter)
      ranges[ranges.length - 1].to = i + 1;
    else ranges.push({ from: i + 1, to: i + 1, mode: fate.mode, ...(fate.reason && { reason: fate.reason }) });
    previous = fate;
  });
  const cut = ranges.length - MAX_RANGES;
  return cut > 0 ? { ranges: ranges.slice(cut), older: ranges[cut].from - 1 } : { ranges };
}

export type Landing = {
  names: Map<string, string>;
  place: (entry: LorebookEntry) => Place;
  /** Entries without a template directive; absent when templates are off. */
  ordinary?: Set<LorebookEntry>;
  promoted: Set<LorebookEntry>;
  /** What a slot rendered to, or undefined when the prompt has no such slot. */
  slot: (name: 'worldInfoBefore' | 'worldInfoAfter' | 'dialogueExamples') => string | undefined;
  /** The rendered author's note entries, or undefined on a turn without the note. */
  note?: { an_top: string; an_bottom: string };
};

type Outcome = Pick<LoreRow, 'status' | 'reason' | 'position'>;

function landing(trace: Trace, at: Landing, entry: LorebookEntry): Outcome {
  const missed = (reason: string): Outcome => ({ status: 'missed', reason });
  const unplaced = (reason: string): Outcome => ({ status: 'unplaced', reason });
  if (at.promoted.has(entry))
    return trace.blank.has(entry) ? missed('emptyRender') : { status: 'sent', position: 'supplement' };
  if (at.ordinary && !at.ordinary.has(entry)) {
    const outcome = trace.injected.get(entry) ?? 'noTarget';
    return outcome === 'sent' ? { status: 'sent', position: 'template' }
      : outcome === 'noTarget' ? unplaced(outcome) : missed(outcome);
  }
  const where = at.place(entry);
  const sent: Outcome = { status: 'sent', position: where };
  if (where === 'outlet') {
    if (!entry.outletName) return unplaced('outletNoName');
    if (!trace.outletsRead.has(entry.outletName)) return unplaced('outletUnused');
  } else if (where === 'an_top' || where === 'an_bottom') {
    if (!at.note) return unplaced('noteNotDue');
    if (!at.note[where].trim()) return missed('emptyRender');
  } else if (where !== 'in_chat') {
    const text = at.slot(where === 'before_char' ? 'worldInfoBefore' : where === 'after_char' ? 'worldInfoAfter'
      : 'dialogueExamples');
    if (text === undefined) return unplaced('noSlot');
    if (!text) return missed('emptyRender');
  }
  return trace.blank.has(entry) ? missed('emptyRender') : sent;
}

export function loreBreakdown(trace: Trace, at: Landing): Breakdown['lore'] {
  if (!trace.scanned.length) return;
  const groups = { unplaced: [] as LoreRow[], sent: [] as LoreRow[], missed: [] as LoreRow[] };
  let disabled = 0;
  for (const { bookId, entry, via, keyword, skipped } of trace.scanned) {
    // A plan can bring in an entry the scan passed over.
    const promoted = at.promoted.has(entry);
    if (skipped === 'disabled') {
      disabled++;
      continue;
    }
    const outcome: Outcome = skipped && !promoted ? { status: 'missed', reason: skipped } : landing(trace, at, entry);
    const where = at.place(entry);
    const fixed = trace.fixed.get(entry);
    groups[outcome.status].push({
      book: clip(String(at.names.get(bookId) ?? ''), 120), comment: clip(String(entry.comment), 120), ...outcome,
      ...(outcome.position === 'in_chat' && { depth: Number(entry.depth ?? 0) }),
      ...(where === 'outlet' && entry.outletName && { outlet: clip(String(entry.outletName), 120) }),
      ...(promoted ? { trigger: 'promoted' } : via && { trigger: via }),
      ...(!promoted && keyword && { keyword: clip(keyword, 80) }),
      ...(fixed && { fixed }),
    });
  }
  return { rows: [...groups.unplaced, ...groups.sent, ...groups.missed].slice(0, MAX_LORE_ROWS),
    unplaced: groups.unplaced.length, sent: groups.sent.length, missed: groups.missed.length, disabled };
}

export function slotBreakdown(trace: Trace, asSent: (text: string) => string): Pick<Breakdown, 'slots' | 'moreSlots'> {
  let budget = SLOT_TEXT_BUDGET;
  const slots = trace.slots.slice(0, MAX_SLOT_ROWS).map(({ item, content: rendered, afterHistory }): SlotRow => {
    const content = asSent(rendered);
    const position = item.marker && item.identifier === 'chatHistory' ? 'history'
      : !item.marker && item.injectionPosition === 1 ? 'depth' : afterHistory ? 'after' : 'before';
    const row: SlotRow = { name: clip(String(item.name), 120), identifier: clip(String(item.identifier), 120),
      marker: !!item.marker, role: item.role, position, tokens: estimateContextTokens(content),
      ...(position === 'depth' && { depth: item.injectionDepth }) };
    if (position === 'history') return row;
    if (!content) return { ...row, empty: true };
    if (position === 'depth' && unreachableDepth(item.injectionDepth)) row.unsent = 'depth';
    const bytes = Buffer.byteLength(content);
    if (bytes > budget) return { ...row, textOmitted: true };
    budget -= bytes;
    return { ...row, text: content };
  });
  const more = trace.slots.length - slots.length;
  return { slots, ...(more > 0 && { moreSlots: more }) };
}

/** Numbers stay; the slot texts go. */
export function withoutSlotTexts(breakdown: Breakdown): Breakdown {
  return { ...breakdown, ...(breakdown.slots && { slots: breakdown.slots.map(({ text, ...row }): SlotRow =>
    text === undefined ? row : { ...row, textOmitted: true }) }) };
}
