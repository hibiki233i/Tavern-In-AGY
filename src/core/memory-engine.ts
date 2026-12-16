import type { MemoryPluginConfig, StoryTurn } from './types.js';
import {
  blankSpans,
  findNestedTagSpans,
  findProtectedSpans,
  removeSpans,
  type TextSpan,
} from './text-ranges.js';

export const DEFAULT_MEMORY_PLUGIN_CONFIG: MemoryPluginConfig = {
  enabled: false,
  recentFullFloors: 10,
  summaryLengthHint: 200,
  customPrompt: '',
  summaryDisplayMode: 'fold',
  longTermMode: 'light_summary',
};

export function resolveMemoryPluginConfig(
  raw?: Partial<MemoryPluginConfig> | null,
): MemoryPluginConfig {
  const recentRaw = Number(raw?.recentFullFloors);
  const recentFullFloors = Number.isFinite(recentRaw)
    ? Math.max(1, Math.min(200, Math.floor(recentRaw)))
    : DEFAULT_MEMORY_PLUGIN_CONFIG.recentFullFloors;

  const lengthRaw = Number(raw?.summaryLengthHint);
  const summaryLengthHint = Number.isFinite(lengthRaw)
    ? Math.max(50, Math.min(800, Math.floor(lengthRaw)))
    : DEFAULT_MEMORY_PLUGIN_CONFIG.summaryLengthHint;

  const longTermMode =
    raw?.longTermMode === 'table_db_takeover' || raw?.longTermMode === 'hybrid_both'
      ? raw.longTermMode
      : 'light_summary';

  return {
    enabled: Boolean(raw?.enabled),
    recentFullFloors,
    summaryLengthHint,
    customPrompt: typeof raw?.customPrompt === 'string' ? raw.customPrompt : '',
    summaryDisplayMode: raw?.summaryDisplayMode === 'hide' ? 'hide' : 'fold',
    longTermMode,
  };
}

/**
 * Builds the concise prompt contract instructing the model to append a ~200-char
 * per-turn summary inside `<memory_summary>...</memory_summary>`.
 * When `longTermMode === 'table_db_takeover'` and `tableDbEnabled` is true,
 * skips injecting the contract to save main-model tokens & attention.
 */
export function buildMemoryPromptInstruction(
  raw?: Partial<MemoryPluginConfig> | null,
  options?: { tableDbEnabled?: boolean },
): string {
  const cfg = resolveMemoryPluginConfig(raw);
  if (!cfg.enabled) return '';
  if (cfg.longTermMode === 'table_db_takeover' && options?.tableDbEnabled === true) {
    return '';
  }

  const custom = (cfg.customPrompt ?? '').trim();
  if (custom) {
    return `[Memory Summary Contract]\n${custom.replace(/\{\{length\}\}/gi, String(cfg.summaryLengthHint))}`;
  }

  return [
    '[Memory Summary Contract]',
    `在 story_commit_turn 的 narrative 参数正文末尾，附带一段约 ${cfg.summaryLengthHint} 字的客观剧情小总结，放在 <memory_summary>...</memory_summary> 标签内即可，方便侧边栏自动收纳。`,
    '说明：记录本轮已发生的客观事实（时间/地点变化、出场人物、核心行动与对话结论、重要伏笔或关系变动），保持简洁。',
  ].join('\n');
}

const MEMORY_SUMMARY_RE = /<memory_summary\b[^>]*>((?:(?!<memory_summary\b)[\s\S])*?)<\/memory_summary>/gi;
const COMPAT_SUMMARY_RES: Array<{ tag: string; re: RegExp }> = [
  { tag: 'wave_summary', re: /<wave_summary\b[^>]*>((?:(?!<wave_summary\b)[\s\S])*?)<\/wave_summary>/gi },
  { tag: 'summary', re: /<summary\b[^>]*>((?:(?!<summary\b)[\s\S])*?)<\/summary>/gi },
];

function buildSafeSummaryView(text: string): string {
  const spans = findProtectedSpans(text, {
    cotBlocks: true,
    fencedCode: true,
    inlineCode: true,
  });
  return blankSpans(text, spans);
}

export interface ExtractedMemorySummary {
  summary: string;
  /** Narrative with `<memory_summary>` removed only when `stripOwnTag` is true; compat tags are never stripped */
  strippedText: string;
  matchedTag: string | null;
}

/**
 * Extracts a turn's concise summary from `<memory_summary>` (preferred) or compatible
 * preset tags (`<wave_summary>`, `<summary>`), ignoring literal tag mentions in CoT or code spans
 * and ignoring HTML `<details><summary>...</summary></details>` at any nesting depth.
 */
export function extractMemorySummary(text: string): ExtractedMemorySummary {
  if (!text) return { summary: '', strippedText: '', matchedTag: null };

  const scannable = buildSafeSummaryView(text);

  let lastOwnMatch = '';
  const ownSpans: TextSpan[] = [];
  for (const m of scannable.matchAll(MEMORY_SUMMARY_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    ownSpans.push({ start, end });
    const openEnd = scannable.indexOf('>', start) + 1;
    const closeStart = end - '</memory_summary>'.length;
    const inner = text.slice(openEnd, closeStart).trim();
    if (inner) lastOwnMatch = inner;
  }
  if (lastOwnMatch) {
    const strippedText = removeSpans(text, ownSpans).replace(/\n{3,}/g, '\n\n').trim();
    return { summary: lastOwnMatch, strippedText, matchedTag: 'memory_summary' };
  }

  // Blank out arbitrarily nested <details>...</details> blocks via depth counter
  const detailSpans = findNestedTagSpans(scannable, 'details');
  const withoutDetails = blankSpans(scannable, detailSpans);

  for (const { tag, re } of COMPAT_SUMMARY_RES) {
    const scanTarget = tag === 'summary' ? withoutDetails : scannable;
    const closeLen = `</${tag}>`.length;
    let lastCompat = '';
    for (const m of scanTarget.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const openEnd = scanTarget.indexOf('>', start) + 1;
      const closeStart = end - closeLen;
      const inner = text.slice(openEnd, closeStart).trim();
      if (inner) lastCompat = inner;
    }
    if (lastCompat) {
      return { summary: lastCompat, strippedText: text, matchedTag: tag };
    }
  }

  return { summary: '', strippedText: text, matchedTag: null };
}

/**
 * Removes `<memory_summary>...</memory_summary>` from a narrative before feeding it
 * as full prose in the recent window so the model does not read duplicated summaries.
 */
export function stripMemorySummaryTags(text: string): string {
  if (!text) return '';
  const scannable = buildSafeSummaryView(text);
  const spans: TextSpan[] = [];
  for (const m of scannable.matchAll(MEMORY_SUMMARY_RE)) {
    const start = m.index ?? 0;
    spans.push({ start, end: start + m[0].length });
  }
  if (spans.length === 0) return text;
  return removeSpans(text, spans).replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Generates a lightweight fallback excerpt for legacy turns created before the
 * memory plugin was enabled (when `turn.memorySummary` is absent).
 */
export function buildFallbackSummary(turn: StoryTurn, maxChars = 220): string {
  const clean = (s: string) =>
    s
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(
        /<(think|thinking|think_nya|report_nya|thought|cot|update|updatevariable|memory_summary)(~?)\b[^>]*>[\s\S]*?<\/\1~?>/gi,
        '',
      )
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const userPart = turn.userMessage ? clean(turn.userMessage) : '';
  const aiPart = clean(turn.narrative || '');

  const userSnippet = userPart ? `行动：${userPart.slice(0, 60)}${userPart.length > 60 ? '…' : ''}；` : '';
  const remain = Math.max(40, maxChars - userSnippet.length);
  const aiSnippet = aiPart.length > remain ? `${aiPart.slice(0, remain)}…` : aiPart;
  return `${userSnippet}${aiSnippet}`.trim() || '(本楼暂无摘要)';
}

export interface FloorWindowSplit<T = StoryTurn> {
  /** Older turns whose full prose is replaced by concise summaries */
  summarizedTurns: T[];
  /** Recent turns kept in full prose (boundary turn may keep AI prose only when recentFullFloors is odd) */
  fullEntries: Array<{ turn: T; includeUserFull: boolean }>;
  totalFloors: number;
  fullFloorCount: number;
  summarizedFloorCount: number;
}

export function countStoryFloors(turns: ReadonlyArray<{ userMessage?: string; userOnly?: true }>): number {
  return turns.reduce((count, turn) => count + (turn.userMessage ? 1 : 0) + (turn.userOnly ? 0 : 1), 0);
}

/**
 * Splits story turns by exact floor count (each userMessage = 1 floor, each narrative = 1 floor).
 * For example, `recentFullFloors = 10` keeps the latest 5 complete turns (5 user + 5 assistant floors);
 * `recentFullFloors = 7` keeps the latest 3 complete turns (6 floors) + the 4th-from-last assistant floor (1 floor).
 */
export function splitTurnsByRecentFloors<T extends { userMessage?: string; userOnly?: true }>(
  turns: T[],
  recentFullFloors: number,
): FloorWindowSplit<T> {
  const limit = Math.max(1, Math.floor(recentFullFloors));
  const totalFloors = countStoryFloors(turns);

  let remaining = limit;
  const fullEntriesRev: Array<{ turn: T; includeUserFull: boolean }> = [];
  const summarizedRev: T[] = [];
  let fullFloorCount = 0;

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (remaining <= 0) {
      summarizedRev.push(turn);
      continue;
    }

    // A player-only imported record has no assistant floor to count.
    if (!turn.userOnly) {
      remaining -= 1;
      fullFloorCount += 1;
    }

    let includeUserFull = false;
    if (turn.userMessage) {
      if (remaining > 0) {
        includeUserFull = true;
        remaining -= 1;
        fullFloorCount += 1;
      }
    }
    fullEntriesRev.push({ turn, includeUserFull });
  }

  return {
    summarizedTurns: summarizedRev.reverse(),
    fullEntries: fullEntriesRev.reverse(),
    totalFloors,
    fullFloorCount,
    summarizedFloorCount: Math.max(0, totalFloors - fullFloorCount),
  };
}
