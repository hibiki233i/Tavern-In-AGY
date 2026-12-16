import {
  createDefaultImOutputFormat,
  type ImOutputFormatConfig,
  type StoryTurn,
} from './types.js';
import { closeDanglingCotTags } from './regex-engine.js';
import { buildMvuStatusSections, formatMvuSectionsAsMarkdown } from './mvu-status-formatter.js';

export interface FormatImTurnInput {
  turn: Pick<
    StoryTurn,
    'index' | 'userMessage' | 'narrative' | 'displayNarrative' | 'thought' | 'memorySummary' | 'statsSnapshot' | 'statData' | 'options'
  >;
  charName?: string;
  userName?: string;
  format?: Partial<ImOutputFormatConfig>;
}

export interface FormattedImTurnOutput {
  text: string;
  chunks: string[];
  thinkingExtracted: string[];
}

export interface ExtractedTurnOption {
  label: string;
  category: string;
  text: string;
}

const THINKING_TAG_RE = /<(think|thinking|thought|cot|reasoning|wave_plan|plan|planning|scratchpad|inner_thought)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const UPDATE_BLOCK_RE = /<update(?:variable)?>[\s\S]*?<\/update(?:variable)?>/gi;
const MEMORY_SUMMARY_RE = /<(?:memory_summary|wave_summary)\b[^>]*>[\s\S]*?<\/(?:memory_summary|wave_summary)>/gi;
const OPTION_BLOCK_RE = /<(wave_options|options?|choices?|actions?|branches?|suggestions?)\b[^>]*>([\s\S]*?)<\/\1>/gi;
const FULL_HTML_DOC_RE = /<!doctype\s+html[\s\S]*?<\/html>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const STYLE_OR_SCRIPT_RE = /<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DETAILS_BLOCK_RE = /<details\b[^>]*>[\s\S]*?<\/details>/gi;
const PLACEHOLDER_RE = /<StatusPlaceHolderImpl\s*\/?>/gi;
const PROSE_WRAPPER_OPEN_CLOSE_RE = /<\/?(?:content|story|narrative|maintext|prose|text|body|response)\b[^>]*>/gi;
const KNOWN_META_BLOCK_RE = /<(wave_[a-z0-9_]+|options?|choices?|actions?|branches?|suggestions?|status|statusbar|state|summary|system_note|ooc|disclaimer|analysis|jsonpatch|weather|physiology|scene_info|meta)\b[^>]*>[\s\S]*?<\/\1>/gi;

function normalizeWhitespace(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractTurnOptions(
  turn: Pick<StoryTurn, 'options' | 'narrative' | 'displayNarrative'>,
): ExtractedTurnOption[] {
  if (Array.isArray(turn.options) && turn.options.length > 0) {
    return turn.options
      .map((o, idx) => ({
        label: (o.label || o.category || `选项 ${idx + 1}`).trim(),
        category: (o.category || o.label || '行动').trim(),
        text: (o.text || '').trim(),
      }))
      .filter((o) => o.text.length > 0);
  }

  const raw = (turn.displayNarrative ?? turn.narrative ?? '').trim();
  if (!raw) return [];

  OPTION_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let lastBlockBody = '';
  while ((match = OPTION_BLOCK_RE.exec(raw)) !== null) {
    if (match[2]?.trim()) lastBlockBody = match[2].trim();
  }
  if (!lastBlockBody) return [];

  const lines = lastBlockBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed: ExtractedTurnOption[] = [];
  for (const line of lines) {
    // Strip leading bullets or list markers
    const cleaned = line.replace(/^[-*•]\s+/, '').trim();
    // Pattern 1: "1. **稳步推进**：结账离开..." or "1、稳步推进: 结账离开..." or "[稳步推进] 结账离开..."
    const labeled = /^(?:(\d+)[.、)）]\s*)?(?:\*\*([^：:*]{1,24})\*\*|\[([^\]]{1,24})\]|【([^】]{1,24})】|([^：:*]{1,16}))\s*[：:]\s*(.+)$/.exec(
      cleaned,
    );
    if (labeled) {
      const cat = (labeled[2] || labeled[3] || labeled[4] || labeled[5] || '').trim();
      const text = labeled[6].trim();
      if (text) {
        parsed.push({
          label: cat || `选项 ${parsed.length + 1}`,
          category: cat || '行动',
          text,
        });
        continue;
      }
    }
    // Pattern 2: "1. 结账离开..."
    const numbered = /^(\d+)[.、)）]\s+(.+)$/.exec(cleaned);
    if (numbered && numbered[2].trim()) {
      parsed.push({
        label: `选项 ${parsed.length + 1}`,
        category: '行动',
        text: numbered[2].trim(),
      });
    }
  }
  return parsed;
}

export function extractThinkingBlocks(rawText: string): { thinking: string[]; stripped: string } {
  // Strip <UpdateVariable> before extracting thinking so internal MVU <Analysis> never pollutes story CoT
  const withoutMvu = rawText.replace(UPDATE_BLOCK_RE, '');
  const closed = closeDanglingCotTags(withoutMvu);
  const thinking: string[] = [];
  const stripped = closed.replace(THINKING_TAG_RE, (_full, _tag, inner: string) => {
    const cleaned = normalizeWhitespace(inner);
    if (cleaned) thinking.push(cleaned);
    return '';
  });
  return { thinking, stripped: normalizeWhitespace(stripped) };
}

export function stripHtmlWidgetsFromText(rawText: string): string {
  let out = rawText
    .replace(FULL_HTML_DOC_RE, '')
    .replace(HTML_COMMENT_RE, '')
    .replace(STYLE_OR_SCRIPT_RE, '')
    .replace(DETAILS_BLOCK_RE, '')
    .replace(PLACEHOLDER_RE, '')
    .replace(UPDATE_BLOCK_RE, '')
    .replace(MEMORY_SUMMARY_RE, '');

  // Convert structural HTML breaks into newlines before stripping remaining HTML markup
  out = out
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<(?:p|div|span|a|img|table|thead|tbody|tr|td|th|ul|ol|li|h[1-6]|blockquote|section|article|header|footer|aside|main|nav|button|input|label|form|svg|path|iframe|hr|strong|em|b|i|u|code|pre|font|center|small|big|sub|sup)\b[^>]*\/?>/gi, '')
    .replace(/<\/(?:span|a|table|thead|tbody|td|th|ul|ol|section|article|header|footer|aside|main|nav|button|label|form|svg|path|iframe|strong|em|b|i|u|code|pre|font|center|small|big|sub|sup)>/gi, '');

  return normalizeWhitespace(out);
}

export function stripCustomXmlTags(rawText: string): string {
  let out = rawText
    .replace(HTML_COMMENT_RE, '')
    .replace(PROSE_WRAPPER_OPEN_CLOSE_RE, '')
    .replace(KNOWN_META_BLOCK_RE, '')
    .replace(UPDATE_BLOCK_RE, '')
    .replace(MEMORY_SUMMARY_RE, '')
    .replace(PLACEHOLDER_RE, '');

  // Strip remaining balanced custom XML blocks that look like metadata tags (e.g. <foo_bar>...</foo_bar>)
  out = out.replace(/<([a-zA-Z][a-zA-Z0-9_:-]{1,40})\b[^>]*\/>/g, '');
  out = out.replace(/<\/?[a-zA-Z][a-zA-Z0-9_:-]{1,40}(?:\s+[^>]*)?>/g, '');

  return normalizeWhitespace(out);
}

function slicePrefixByUtf8Bytes(text: string, maxBytes: number): number {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text.length;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, lo);
}

export function splitImMessageChunks(
  text: string,
  maxChunkChars = 3800,
  maxUtf8Bytes?: number,
): string[] {
  const limit = Math.max(500, Math.min(4096, Math.round(maxChunkChars || 3800)));
  const byteLimit =
    typeof maxUtf8Bytes === 'number' && Number.isFinite(maxUtf8Bytes)
      ? Math.max(1024, Math.round(maxUtf8Bytes))
      : undefined;
  const cleaned = text.trim();
  if (!cleaned) return [];
  const fitsSingle =
    cleaned.length <= limit &&
    (byteLimit === undefined || Buffer.byteLength(cleaned, 'utf8') <= byteLimit);
  if (fitsSingle) return [cleaned];

  const bodyCharLimit = limit;
  const bodyByteLimit = byteLimit;
  const rawChunks: string[] = [];
  let remaining = cleaned;

  while (
    remaining.length > bodyCharLimit ||
    (bodyByteLimit !== undefined && Buffer.byteLength(remaining, 'utf8') > bodyByteLimit)
  ) {
    const effectiveLimit =
      bodyByteLimit !== undefined
        ? Math.min(bodyCharLimit, slicePrefixByUtf8Bytes(remaining, bodyByteLimit))
        : bodyCharLimit;

    let splitAt = remaining.lastIndexOf('\n\n', effectiveLimit);
    if (splitAt < Math.floor(effectiveLimit * 0.4)) {
      splitAt = remaining.lastIndexOf('\n', effectiveLimit);
    }
    if (splitAt < Math.floor(effectiveLimit * 0.4)) {
      splitAt = Math.max(
        remaining.lastIndexOf('。', effectiveLimit),
        remaining.lastIndexOf('！', effectiveLimit),
        remaining.lastIndexOf('？', effectiveLimit),
        remaining.lastIndexOf('. ', effectiveLimit),
      );
      if (splitAt > 0) splitAt += 1;
    }
    if (splitAt < Math.floor(effectiveLimit * 0.25)) {
      splitAt = effectiveLimit;
    }

    const piece = remaining.slice(0, splitAt).trim();
    if (piece) rawChunks.push(piece);
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) rawChunks.push(remaining);
  return rawChunks;
}

function buildStatsLine(turn: FormatImTurnInput['turn']): string {
  const s = turn.statsSnapshot;
  if (!s) return '';
  const items: string[] = [];
  if (s.timeOfDay?.trim()) items.push(`时辰：${s.timeOfDay.trim()}`);
  if (s.location?.trim()) items.push(`地点：${s.location.trim()}`);
  if (s.mood?.trim()) items.push(`情绪：${s.mood.trim()}`);
  if (s.outfit?.trim()) items.push(`衣着：${s.outfit.trim()}`);
  if (typeof s.affection === 'number' && Number.isFinite(s.affection)) {
    items.push(`好感：${s.affection}`);
  }
  return items.length > 0 ? `【状态】${items.join(' · ')}` : '';
}

function buildOptionsBlock(turn: FormatImTurnInput['turn']): string {
  const options = extractTurnOptions(turn);
  if (options.length === 0) return '';
  const lines = options
    .map((o, idx) => `${idx + 1}. ${o.label ? `[${o.label}] ` : ''}${o.text}`)
    .filter(Boolean);
  return lines.length > 0 ? `【可选行动】\n${lines.join('\n')}` : '';
}

export function formatImTurnOutput(input: FormatImTurnInput): FormattedImTurnOutput {
  const defaults = createDefaultImOutputFormat();
  const fmt: ImOutputFormatConfig = { ...defaults, ...(input.format ?? {}) };
  const { turn, charName } = input;

  // Source text: raw prefers displayNarrative (preserves original MVU/tags), clean uses narrative
  const rawSource = (turn.displayNarrative ?? turn.narrative ?? '').trim();
  const narrativeSource = (turn.narrative ?? turn.displayNarrative ?? '').trim();

  const { thinking: extractedThinking, stripped: withoutThinking } = extractThinkingBlocks(
    fmt.mode === 'raw' ? rawSource : narrativeSource,
  );
  const allThinking = [
    ...(turn.thought?.trim() ? [turn.thought.trim()] : []),
    ...extractedThinking,
  ].filter(Boolean);

  const sections: string[] = [];

  if (fmt.includeHeader) {
    const who = charName?.trim() || '角色';
    sections.push(`✦ ${who} · 第 #${turn.index} 楼`);
  }

  if (fmt.mode === 'raw') {
    const rawBody = normalizeWhitespace(rawSource);
    if (fmt.includeThinking && turn.thought?.trim() && !rawSource.includes(turn.thought.trim())) {
      sections.push(`【思考过程】\n${turn.thought.trim()}`);
    }
    if (rawBody) {
      sections.push(rawBody);
    }
  } else if (fmt.mode === 'summary') {
    const summary = turn.memorySummary?.trim();
    if (summary) {
      sections.push(summary);
    } else {
      let fallback = withoutThinking;
      if (fmt.stripHtmlWidgets) fallback = stripHtmlWidgetsFromText(fallback);
      if (fmt.stripCustomTags) fallback = stripCustomXmlTags(fallback);
      sections.push(fallback.length > 400 ? `${fallback.slice(0, 400).trim()}…` : fallback);
    }
  } else {
    // 'clean' mode
    if (fmt.includeThinking && allThinking.length > 0) {
      sections.push(`【思考过程】\n${allThinking.join('\n\n')}`);
    }
    let cleanBody = withoutThinking;
    if (fmt.stripHtmlWidgets) {
      cleanBody = stripHtmlWidgetsFromText(cleanBody);
    }
    if (fmt.stripCustomTags) {
      cleanBody = stripCustomXmlTags(cleanBody);
    }
    // Guard against over-stripping if a card wrapped the entire prose in unusual HTML
    if (!cleanBody && withoutThinking) {
      cleanBody = normalizeWhitespace(withoutThinking.replace(UPDATE_BLOCK_RE, ''));
    }
    if (cleanBody) {
      sections.push(cleanBody);
    }
  }

  if (fmt.includeStats) {
    const mvuSections =
      fmt.statsDetail !== 'basic'
        ? buildMvuStatusSections(turn.statData, {
            userName: input.userName,
            charName,
            useCodeTicks: false,
          })
        : [];
    if (mvuSections.length > 0) {
      sections.push(formatMvuSectionsAsMarkdown(mvuSections, { heading: '【实时状态】' }));
    } else {
      const statsLine = buildStatsLine(turn);
      if (statsLine) sections.push(statsLine);
    }
  }

  if (fmt.includeOptions) {
    const optBlock = buildOptionsBlock(turn);
    if (optBlock) sections.push(optBlock);
  }

  if (fmt.includeSummary && fmt.mode !== 'summary' && turn.memorySummary?.trim()) {
    sections.push(`【本轮摘要】${turn.memorySummary.trim()}`);
  }

  const text = normalizeWhitespace(sections.filter(Boolean).join('\n\n'));
  const chunks = splitImMessageChunks(text, fmt.maxChunkChars);
  return { text, chunks, thinkingExtracted: allThinking };
}
