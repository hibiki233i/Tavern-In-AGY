import {
  type AnalyzerPresetConfig,
  type AnalyzerTaskConfig,
  type NormalizedCardAnalyzerConfig,
} from './analyzer-config.js';
import {
  FALLBACK_CONSTRAINT_GUIDELINE,
  formatSanitizeSummary,
  sanitizeAnalyzerOutput,
} from './analyzer-sanitizer.js';
import { evaluateMacros } from './macro-engine.js';
import type { ShujukuSummaryPayload } from './table-db-worldbook.js';
import type {
  CharacterCard,
  Lorebook,
  LorebookEntry,
  PeriodicAnalyzerExecutor,
  StoryTurn,
} from './types.js';

export const ANALYZER_MAX_READ_FLOORS = 20;
export const ANALYZER_MAX_INPUT_CHARS = 200_000;

export interface AnalyzerOutputSnapshot {
  outputKey: string;
  taskName: string;
  content: string;
  at: number;
}

export interface AnalyzerRunLogEntry {
  at: number;
  taskKey: string;
  displayName: string;
  ok: boolean;
  executor: PeriodicAnalyzerExecutor;
  outputKey?: string;
  reason?: string;
  floorsRead?: string;
  sanitizedSummary?: string;
}

export interface StoryAnalyzerState {
  storyKey: string;
  cardId: string;
  baselineOrdinal: number;
  bookmarks: Record<string, number>;
  triggeredKeys: string[];
  lastSnapshot?: AnalyzerOutputSnapshot;
  logs: AnalyzerRunLogEntry[];
  updatedAt: string;
}

export function createDefaultStoryAnalyzerState(
  storyKey: string,
  cardId: string,
): StoryAnalyzerState {
  return {
    storyKey,
    cardId,
    baselineOrdinal: 0,
    bookmarks: {},
    triggeredKeys: [],
    logs: [],
    updatedAt: new Date().toISOString(),
  };
}

export function createEmptyChatAnalysisLorebook(
  storyKey: string,
  cardName: string,
): Lorebook {
  return {
    id: `chat-analysis-${storyKey}`,
    name: `${cardName || '角色'}·动态档案`,
    description: '由周期性后台档案分析自动维护的当前存档专属世界书',
    scanDepth: 4,
    tokenBudget: 8192,
    recursiveScanning: false,
    maxRecursionSteps: 0,
    entries: [],
    importedAt: new Date().toISOString(),
  };
}

/**
 * Resolves the active opening greeting text for a card + storyKey.
 */
export function resolveActiveOpeningGreeting(
  card: CharacterCard,
  greetingIndex = 0,
): string {
  const all = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  if (all.length === 0) return '';
  const clamped = Math.max(0, Math.min(all.length - 1, Math.floor(greetingIndex || 0)));
  return String(all[clamped] ?? card.firstMessage ?? '').trim();
}

/**
 * Matches SillyTavern ordinal counting:
 * - Opening greeting (`#0`) counts as ordinal 1 when present.
 * - Committed story turns (`#1..#N`) count as ordinals `2..N+1` (or `1..N` if no opening greeting).
 */
export function countStoryOrdinals(turns: ReadonlyArray<StoryTurn>, openingGreeting: string): number {
  const hasOpening = Boolean(openingGreeting && openingGreeting.trim().length > 0);
  return turns.length + (hasOpening ? 1 : 0);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractAnalyzerBodyContent(raw: string, customTags: string[] = []): string {
  const text = String(raw || '');
  if (!text) return '';
  const contentTags = ['game', ...customTags, 'content', 'maintext', 'text', 'body', 'message'];
  for (const tag of contentTags) {
    const t = tag.trim();
    if (!t) continue;
    const re = new RegExp(`<${escapeRegExp(t)}(?=[\\s>])[^>]*>([\\s\\S]*?)<\\/${escapeRegExp(t)}\\s*>`, 'i');
    const m = text.match(re);
    if (m?.[1]) return m[1].trim();
  }
  return text;
}

export function cleanAnalyzerBodyText(raw: string): string {
  let s = String(raw || '');
  if (!s) return '';
  const stripTags = [
    'statusblock',
    'options',
    'other',
    'thinking',
    'think',
    'thought',
    'cot',
    'update',
    'updatevariable',
    'memory_summary',
  ];
  for (const tag of stripTags) {
    const re = new RegExp(`<\\s*${tag}\\b[\\s\\S]*?<\\s*\\/\\s*${tag}\\s*>`, 'ig');
    s = s.replace(re, '');
  }
  s = s.replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

export function applyTaskTagFilter(text: string, task: AnalyzerTaskConfig): string {
  if (!text || !task.readTagMode || task.readTagList.length === 0) return text;
  const tags = task.readTagList.map((t) => t.trim()).filter(Boolean);
  if (tags.length === 0) return text;

  if (task.readTagMode === 'exclude') {
    let out = text;
    for (const tag of tags) {
      const re = new RegExp(`<\\s*${escapeRegExp(tag)}\\b[\\s\\S]*?<\\s*\\/\\s*${escapeRegExp(tag)}\\s*>`, 'ig');
      out = out.replace(re, '');
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
  }

  // include: unwrap only listed tag blocks
  const blocks: string[] = [];
  for (const tag of tags) {
    const re = new RegExp(`<\\s*${escapeRegExp(tag)}\\b[^>]*>([\\s\\S]*?)<\\s*\\/\\s*${escapeRegExp(tag)}\\s*>`, 'ig');
    for (const m of text.matchAll(re)) {
      const inner = (m[1] || '').trim();
      if (inner) blocks.push(inner);
    }
  }
  return blocks.length > 0 ? blocks.join('\n\n') : text;
}

export interface IncrementalReadResult {
  /** Unmodified incremental text for keyword scanning (before summary replacement / truncation) */
  rawText: string;
  /** Prepared body text after optional memorySummary replacement, tag filtering, and char cap */
  text: string;
  startFloor: number;
  endFloor: number;
  count: number;
  truncatedChars: number;
  summaryApplied: boolean;
}

export function buildIncrementalRead(params: {
  openingGreeting: string;
  turns: ReadonlyArray<StoryTurn>;
  charName: string;
  userName: string;
  bookmark: number;
  customTags: string[];
  task: AnalyzerTaskConfig;
  useMemorySummary: boolean;
  unlimitedInputChars: boolean;
  /** Optional shujuku / TableDB condensed summary + processed boundary ordinal (RUBY parity) */
  shujukuSummary?: ShujukuSummaryPayload | null;
  /** Label each player line with the name its turn was written under, where the turn has one. */
  turnUserNames?: boolean;
}): IncrementalReadResult {
  const {
    openingGreeting,
    turns,
    charName,
    userName,
    bookmark,
    customTags,
    task,
    useMemorySummary,
    unlimitedInputChars,
    shujukuSummary,
    turnUserNames,
  } = params;

  const hasOpening = Boolean(openingGreeting && openingGreeting.trim().length > 0);
  const totalOrd = countStoryOrdinals(turns, openingGreeting);
  if (totalOrd <= 0) {
    return {
      rawText: '',
      text: '',
      startFloor: 0,
      endFloor: 0,
      count: 0,
      truncatedChars: 0,
      summaryApplied: false,
    };
  }

  const endOrd = totalOrd;
  const hasProviderSummary = Boolean(shujukuSummary && shujukuSummary.boundaryOrdinal > 0 && shujukuSummary.text.trim());
  const noWindowLimit = useMemorySummary || hasProviderSummary;
  const startFloor =
    noWindowLimit && bookmark > 0
      ? bookmark + 1
      : Math.max(bookmark > 0 ? bookmark + 1 : 1, endOrd - ANALYZER_MAX_READ_FLOORS + 1);

  if (startFloor > endOrd) {
    return {
      rawText: '',
      text: '',
      startFloor,
      endFloor: endOrd,
      count: 0,
      truncatedChars: 0,
      summaryApplied: false,
    };
  }

  const rawLines: string[] = [];
  const summaryLines: string[] = [];
  const unsummarizedLines: string[] = [];
  const afterShujukuBoundaryLines: string[] = [];
  let summaryApplied = false;

  const userLabel = userName || 'User';
  const charLabel = charName || '角色';

  const formatRawFloor = (ord: number): { lines: string[]; summary?: string } => {
    if (hasOpening && ord === 1) {
      const cleaned = cleanAnalyzerBodyText(extractAnalyzerBodyContent(openingGreeting, customTags));
      return { lines: cleaned ? [`【${charLabel}】${cleaned}`] : [] };
    }
    const turnIdx = hasOpening ? ord - 2 : ord - 1;
    const turn = turns[turnIdx];
    if (!turn) return { lines: [] };
    const out: string[] = [];
    if (turn.userMessage && turn.userMessage.trim()) {
      const u = cleanAnalyzerBodyText(turn.userMessage);
      if (u) out.push(`【${(turnUserNames && turn.userName) || userLabel}】${u}`);
    }
    const ai = cleanAnalyzerBodyText(extractAnalyzerBodyContent(turn.narrative || '', customTags));
    if (ai) out.push(`【${charLabel}】${ai}`);
    return { lines: out, summary: turn.memorySummary?.trim() || undefined };
  };

  const shujukuActive = Boolean(
    hasProviderSummary && shujukuSummary && shujukuSummary.boundaryOrdinal >= startFloor,
  );
  const shujukuBoundary = shujukuActive && shujukuSummary ? shujukuSummary.boundaryOrdinal : 0;

  for (let ord = startFloor; ord <= endOrd; ord++) {
    const floor = formatRawFloor(ord);
    rawLines.push(...floor.lines);

    if (shujukuActive) {
      if (ord > shujukuBoundary) {
        afterShujukuBoundaryLines.push(...floor.lines);
      }
      continue;
    }

    // When useMemorySummary is enabled, replace older floors (except the latest 2) that have memorySummary
    if (useMemorySummary && ord < endOrd - 1 && floor.summary) {
      summaryLines.push(`- 第${ord}楼：${floor.summary}`);
      summaryApplied = true;
    } else {
      unsummarizedLines.push(...floor.lines);
    }
  }

  const rawText = rawLines.join('\n\n');
  let bodyText = rawText;

  if (shujukuActive && shujukuSummary) {
    summaryApplied = true;
    const summarizedUpTo = Math.min(shujukuBoundary, endOrd);
    const parts: string[] = [
      `【${shujukuSummary.label}（第${startFloor}至${summarizedUpTo}楼已总结内容的浓缩替代，作为分析素材）】\n${shujukuSummary.text}`,
    ];
    if (shujukuBoundary < endOrd && afterShujukuBoundaryLines.length > 0) {
      const rawCount = endOrd - shujukuBoundary;
      parts.push(
        `【本次正文（增量，第${shujukuBoundary + 1}楼至第${endOrd}楼，共${rawCount}楼）】\n${afterShujukuBoundaryLines.join('\n\n')}`,
      );
    }
    bodyText = parts.join('\n\n');
  } else if (summaryApplied) {
    const parts: string[] = [];
    if (summaryLines.length > 0) {
      parts.push(`【剧情摘要替代（已浓缩楼层，作为分析素材）】\n${summaryLines.join('\n')}`);
    }
    if (unsummarizedLines.length > 0) {
      parts.push(`【本次正文（近期未浓缩增量）】\n${unsummarizedLines.join('\n\n')}`);
    }
    bodyText = parts.join('\n\n');
  }

  bodyText = applyTaskTagFilter(bodyText, task);

  let truncatedChars = 0;
  if (!unlimitedInputChars && bodyText.length > ANALYZER_MAX_INPUT_CHARS) {
    truncatedChars = bodyText.length - ANALYZER_MAX_INPUT_CHARS;
    bodyText = bodyText.slice(0, ANALYZER_MAX_INPUT_CHARS);
  }

  return {
    rawText,
    text: bodyText,
    startFloor,
    endFloor: endOrd,
    count: endOrd - startFloor + 1,
    truncatedChars,
    summaryApplied,
  };
}

function expandEntryKeys(entry: LorebookEntry): string[] {
  const keys: string[] = [];
  for (const raw of entry.keys ?? []) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    keys.push(s);
    if (s.includes(',')) {
      for (const part of s.split(',')) {
        const p = part.trim();
        if (p) keys.push(p);
      }
    }
  }
  return keys;
}

/**
 * Exact-key lookup across a prioritized list of lorebooks (including disabled entries,
 * because card analyzer prompt & reference entries are intentionally disabled for normal chat).
 */
export function findLorebookEntryByKey(
  books: ReadonlyArray<Lorebook | null | undefined>,
  exactKey: string,
): { book: Lorebook; entry: LorebookEntry } | null {
  const target = exactKey.trim();
  if (!target) return null;
  for (const book of books) {
    if (!book?.entries) continue;
    for (const entry of book.entries) {
      if (expandEntryKeys(entry).includes(target)) {
        return { book, entry };
      }
    }
  }
  return null;
}

export interface AssembledAnalyzerMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AssembledAnalyzerPrompt {
  taskKey: string;
  displayName: string;
  outputKey: string;
  messages: AssembledAnalyzerMessage[];
  /** Unified single-block prompt for subagent SessionStart injection */
  subagentSystemPrompt: string;
  startFloor: number;
  endFloor: number;
  floorsCount: number;
}

function substituteBasicMacros(
  text: string,
  charName: string,
  userName: string,
  extraVars: Record<string, string> = {},
): string {
  return evaluateMacros(text, {
    char: charName,
    user: userName,
    vars: extraVars,
  });
}

/**
 * Builds the exact analysis prompt and message list for one scheduled/manual task,
 * resolving references, prior outputs (`useOutputs`), constraint library, and card framing rules.
 */
export function assembleAnalyzerTaskPrompt(params: {
  card: CharacterCard;
  cardConfig: NormalizedCardAnalyzerConfig;
  preset: AnalyzerPresetConfig;
  taskKey: string;
  task: AnalyzerTaskConfig;
  chatLorebook: Lorebook | null;
  externalLorebooks: Lorebook[];
  incremental: IncrementalReadResult;
  userName: string;
  respectCardFraming: boolean;
  chatVariables?: Record<string, unknown>;
}): AssembledAnalyzerPrompt | { error: string } {
  const {
    card,
    cardConfig,
    preset,
    taskKey,
    task,
    chatLorebook,
    externalLorebooks,
    incremental,
    userName,
    respectCardFraming,
    chatVariables,
  } = params;

  const charName = cardConfig.charName || card.name || '角色';
  const charPriorityBooks: Array<Lorebook | null | undefined> = [
    card.embeddedLorebook,
    ...externalLorebooks,
    chatLorebook,
  ];
  const chatPriorityBooks: Array<Lorebook | null | undefined> = [
    chatLorebook,
    card.embeddedLorebook,
    ...externalLorebooks,
  ];

  if (!task.promptKey) {
    return { error: `任务「${task.displayName}」未配置提示词条目 (promptKey)` };
  }
  const promptHit = findLorebookEntryByKey(charPriorityBooks, task.promptKey);
  if (!promptHit || !promptHit.entry.content.trim()) {
    return { error: `未找到提示词条目：${task.promptKey}` };
  }

  let promptTemplate = substituteBasicMacros(promptHit.entry.content.trim(), charName, userName);

  // Load referencePool values (chat book preferred, then embedded/external)
  const referenceValues: Record<string, string> = {};
  for (const ref of preset.referencePool) {
    const hit = findLorebookEntryByKey(chatPriorityBooks, ref.entryKey);
    referenceValues[ref.varName] = hit
      ? substituteBasicMacros(hit.entry.content.trim(), charName, userName)
      : '';
  }

  // Built-in `constraintLibrary`: card/chat lorebook entry named `约束库` always takes precedence
  if (referenceValues.constraintLibrary === undefined) {
    const cardConstraint = findLorebookEntryByKey(chatPriorityBooks, '约束库');
    referenceValues.constraintLibrary = cardConstraint
      ? substituteBasicMacros(cardConstraint.entry.content.trim(), charName, userName)
      : FALLBACK_CONSTRAINT_GUIDELINE;
  }

  // Load previous outputs (including self-reference and chained upstream task outputs)
  const outputValues: Record<string, string> = {};
  if (preset.startupTask.outputKey) {
    const hit = findLorebookEntryByKey(chatPriorityBooks, preset.startupTask.outputKey);
    outputValues[preset.startupTask.outputVarName || 'startupOutput'] = hit
      ? substituteBasicMacros(hit.entry.content.trim(), charName, userName)
      : '';
  }
  for (const t of preset.tasks) {
    if (!t.outputKey) continue;
    const varName = t.outputVarName || `task_${t.id}_Output`;
    const hit = findLorebookEntryByKey(chatPriorityBooks, t.outputKey);
    outputValues[varName] = hit
      ? substituteBasicMacros(hit.entry.content.trim(), charName, userName)
      : '';
  }

  const variables: Record<string, string> = {
    CHAR_NAME: charName,
    recentMessages: incremental.text,
  };
  for (const varName of task.useReferences) {
    if (referenceValues[varName] !== undefined) {
      variables[varName] = referenceValues[varName];
    }
  }
  for (const varName of task.useOutputs) {
    if (outputValues[varName] !== undefined) {
      variables[varName] = outputValues[varName];
    }
  }

  const hasRecentPlaceholder = promptTemplate.includes('{{recentMessages}}');
  const bodySections: string[] = [];
  const fallbackRefSections: string[] = [];

  if (!hasRecentPlaceholder && incremental.text) {
    const truncNote = incremental.truncatedChars
      ? `\n\n（注意：本次正文超过字符上限，末尾约 ${incremental.truncatedChars} 字符已截断，仅以上保留部分为有效分析素材）`
      : '';
    if (incremental.summaryApplied) {
      bodySections.push(
        `${incremental.text}${truncNote}\n\n（硬性约束：分析输出必须取材于上方摘要与正文的实际剧情；后文任务指令中的示范仅说明格式与颗粒度，禁止将示例内容当作结果输出）`,
      );
    } else {
      bodySections.push(
        `【本次正文（增量，第${incremental.startFloor}楼至第${incremental.endFloor}楼，共${incremental.count}楼${incremental.truncatedChars ? '，已截断' : ''}）】\n${incremental.text}${truncNote}\n\n（硬性约束：分析输出必须取材于上方正文的实际剧情；后文任务指令中的示范仅说明格式与颗粒度，禁止将示例内容当作结果输出）`,
      );
    }
  }

  // Only prepend references/outputs that are not already embedded via explicit `{{varName}}` placeholders
  for (const varName of task.useReferences) {
    if (promptTemplate.includes(`{{${varName}}}`)) continue;
    const content = variables[varName];
    if (content && content !== '（未设定）') {
      const refDef = preset.referencePool.find((r) => r.varName === varName);
      const label =
        refDef?.label || refDef?.entryKey || (varName === 'constraintLibrary' ? '约束库' : varName);
      fallbackRefSections.push(`【${label}】\n${content}`);
    }
  }
  for (const varName of task.useOutputs) {
    if (promptTemplate.includes(`{{${varName}}}`)) continue;
    const content = variables[varName];
    if (content && content !== '（未设定）') {
      let label = varName;
      if (varName === 'startupOutput') {
        label = preset.startupTask.displayName || '开局分析结果';
      } else {
        const m = /^task_(\d+)_Output$/.exec(varName);
        if (m) {
          const def = preset.tasks.find((t) => t.id === Number.parseInt(m[1], 10));
          label = def?.displayName || `任务#${m[1]}结果`;
        }
      }
      fallbackRefSections.push(`【${label}】\n${content}`);
    }
  }

  let varsSection = '';
  if (task.readChatVars && chatVariables && Object.keys(chatVariables).length > 0) {
    const lines = Object.entries(chatVariables).map(([k, v]) => {
      const text = v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
      return `${k}: ${text}`;
    });
    if (lines.length > 0) {
      varsSection = `【最新变量（当前聊天变量值，供分析取材）】\n${lines.join('\n')}`;
    }
  }

  const assembledParts: string[] = [];
  if (bodySections.length > 0) assembledParts.push(bodySections.join('\n\n'));
  if (fallbackRefSections.length > 0) {
    assembledParts.push(`【历史分析参考（需根据上方正文更新，勿照搬）】\n${fallbackRefSections.join('\n\n')}`);
  }
  if (varsSection) assembledParts.push(varsSection);
  if (assembledParts.length > 0) {
    promptTemplate = `${assembledParts.join('\n\n')}\n\n[任务指令]\n${promptTemplate}`;
  }

  // Exact placeholder replacement with RUBY's `（未设定）` sentinel for missing outputs
  for (const [key, value] of Object.entries(variables)) {
    const placeholder = `{{${key}}}`;
    if (promptTemplate.includes(placeholder)) {
      promptTemplate = promptTemplate.split(placeholder).join(value || '（未设定）');
    }
  }
  // Resolve any {{user}}/{{char}} macros that came from opening greetings or story turns inside {{recentMessages}}
  promptTemplate = substituteBasicMacros(promptTemplate, charName, userName);

  const renderFraming = (content: string): string =>
    substituteBasicMacros(
      content
        .replace(/\{\{taskType\}\}/g, task.displayName)
        .replace(/\{\{TASK_TYPE\}\}/g, task.displayName),
      charName,
      userName,
    );

  const messages: AssembledAnalyzerMessage[] = [];
  const activeCardFraming =
    task.enableJailbreak && respectCardFraming
      ? cardConfig.framingItems.filter((item) => item.enabled && item.content.trim())
      : [];

  if (activeCardFraming.length > 0) {
    for (const item of activeCardFraming.filter((i) => i.position === 'beforeUser')) {
      messages.push({ role: item.role, content: renderFraming(item.content) });
    }
    messages.push({ role: 'user', content: promptTemplate });
    for (const item of activeCardFraming.filter((i) => i.position === 'afterUser')) {
      messages.push({ role: item.role, content: renderFraming(item.content) });
    }
    for (const item of activeCardFraming.filter((i) => i.position === 'tail')) {
      messages.push({ role: item.role, content: renderFraming(item.content) });
    }
  } else {
    messages.push({
      role: 'system',
      content: [
        `你正在执行《${charName}》互动小说角色卡的后台结构化档案分析任务（${task.displayName}）。`,
        '你的职责是严格基于增量正文与参考档案提取并更新结构化状态记录：',
        '- 仅依据实际剧情更新，无新进展则保守维持上次状态，不编造未发生情节；',
        '- 严格遵循任务指令要求的格式（如 XML 标签或 YAML 结构），直接输出分析结果，不要续写剧情、不要输出开场白或思考过程。',
      ].join('\n'),
    });
    messages.push({ role: 'user', content: promptTemplate });
  }

  const subagentParts = messages
    .map((m) => (m.role === 'system' ? `[System Rule]\n${m.content}` : m.content))
    .filter((s) => s.trim());

  return {
    taskKey,
    displayName: task.displayName,
    outputKey: task.outputKey,
    messages,
    subagentSystemPrompt: subagentParts.join('\n\n---\n\n'),
    startFloor: incremental.startFloor,
    endFloor: incremental.endFloor,
    floorsCount: incremental.count,
  };
}

function mapNumericPosition(pos: number): 'before_char' | 'after_char' | 'in_chat' {
  if (pos === 0) return 'before_char';
  if (pos === 4) return 'in_chat';
  return 'after_char';
}

export interface ApplyAnalyzerOutputResult {
  ok: boolean;
  reason?: string;
  sanitizedSummary: string;
  cleanedContent: string;
  createdEntry: boolean;
}

/**
 * Post-processes (optional clean-room mechanical sanitizer) and writes an analyzer task output
 * into the per-playthrough dynamic lorebook while capturing a 1-slot pre-overwrite rollback snapshot.
 */
export function applyAnalyzerOutputToLorebook(params: {
  lorebook: Lorebook;
  state: StoryAnalyzerState;
  task: AnalyzerTaskConfig;
  taskKey: string;
  rawOutput: string;
  endOrdinal: number;
  enableSanitizer: boolean;
}): ApplyAnalyzerOutputResult {
  const { lorebook, state, task, taskKey, rawOutput, endOrdinal, enableSanitizer } = params;

  const sanitized = enableSanitizer
    ? sanitizeAnalyzerOutput(rawOutput)
    : { text: String(rawOutput ?? ''), removed: [] };
  const cleanedContent = sanitized.text.trim();
  const sanitizedSummary = formatSanitizeSummary(sanitized.removed);

  if (cleanedContent.length < 2) {
    return {
      ok: false,
      reason: '分析输出内容为空或过短',
      sanitizedSummary,
      cleanedContent,
      createdEntry: false,
    };
  }

  const outputKey = task.outputKey.trim();
  let createdEntry = false;

  if (outputKey) {
    const extraKeys = task.extraKeys
      .split(/[,，]/)
      .map((k) => k.trim())
      .filter(Boolean);
    const allKeys = Array.from(new Set([outputKey, ...extraKeys]));
    const secondaryKeys =
      task.selective && task.selectiveKeysEnabled && task.selectiveKeys.length > 0
        ? task.selectiveKeys.map((k) => k.trim()).filter(Boolean)
        : [];
    const position = mapNumericPosition(task.position);

    const existingIdx = lorebook.entries.findIndex((e) => expandEntryKeys(e).includes(outputKey));
    if (existingIdx >= 0) {
      const prev = lorebook.entries[existingIdx];
      if (prev.content.trim()) {
        state.lastSnapshot = {
          outputKey,
          taskName: task.displayName || outputKey,
          content: prev.content,
          at: Date.now(),
        };
      }
      lorebook.entries[existingIdx] = {
        ...prev,
        keys: allKeys,
        secondaryKeys,
        selective: Boolean(task.selective),
        selectiveLogic: 0,
        constant: Boolean(task.outputConstant),
        content: cleanedContent,
        comment: task.displayName || prev.comment || outputKey,
        enabled: !task.outputDisable,
        order: task.order ?? prev.order ?? 100,
        position,
        depth: position === 'in_chat' ? (task.depth ?? 4) : undefined,
        excludeRecursion: Boolean(task.noRecursion),
        preventRecursion: Boolean(task.noRecursion),
      };
    } else {
      createdEntry = true;
      const nextUid = String(
        lorebook.entries.reduce((max, e) => {
          const n = Number.parseInt(e.uid, 10);
          return Number.isFinite(n) && n >= max ? n + 1 : max;
        }, 1),
      );
      const entry: LorebookEntry = {
        uid: nextUid,
        keys: allKeys,
        secondaryKeys,
        selective: Boolean(task.selective),
        selectiveLogic: 0,
        constant: Boolean(task.outputConstant),
        content: cleanedContent,
        comment: task.displayName || outputKey,
        enabled: !task.outputDisable,
        order: task.order ?? 100,
        position,
        depth: position === 'in_chat' ? (task.depth ?? 4) : undefined,
        role: 'system',
        excludeRecursion: Boolean(task.noRecursion),
        preventRecursion: Boolean(task.noRecursion),
        delayUntilRecursion: false,
      };
      lorebook.entries.push(entry);
    }
  }

  if (endOrdinal > 0) {
    state.bookmarks[taskKey] = endOrdinal;
  }
  state.updatedAt = new Date().toISOString();

  return {
    ok: true,
    sanitizedSummary,
    cleanedContent,
    createdEntry,
  };
}

/**
 * Restores the single-slot pre-overwrite snapshot into the per-playthrough dynamic lorebook.
 */
export function restoreAnalyzerSnapshot(
  lorebook: Lorebook,
  state: StoryAnalyzerState,
): { ok: boolean; outputKey?: string; reason?: string } {
  const snap = state.lastSnapshot;
  if (!snap || !snap.outputKey) {
    return { ok: false, reason: '当前存档没有可回滚的分析快照' };
  }
  const idx = lorebook.entries.findIndex((e) => expandEntryKeys(e).includes(snap.outputKey));
  if (idx < 0) {
    return { ok: false, reason: `未在动态档案中找到条目：${snap.outputKey}` };
  }
  lorebook.entries[idx] = {
    ...lorebook.entries[idx],
    content: snap.content,
  };
  state.lastSnapshot = undefined;
  state.updatedAt = new Date().toISOString();
  return { ok: true, outputKey: snap.outputKey };
}

/**
 * Merges a per-playthrough dynamic analysis lorebook with card embedded + external lorebooks.
 * Any enabled entry in the dynamic lorebook shadows matching primary-key entries in
 * `card.embeddedLorebook` (non-mutating), matching RUBY's `disableCharEntry` behavior
 * while keeping multiple playthroughs completely isolated.
 */
export function mergeChatAnalysisLorebooks(
  embeddedLorebook: Lorebook | undefined,
  externalLorebooks: Lorebook[],
  chatLorebook: Lorebook | null | undefined,
): { embeddedLorebook: Lorebook | undefined; lorebooks: Lorebook[] } {
  if (!chatLorebook || chatLorebook.entries.length === 0) {
    return { embeddedLorebook, lorebooks: externalLorebooks };
  }

  const shadowedPrimaryKeys = new Set<string>();
  for (const entry of chatLorebook.entries) {
    if (!entry.enabled || !entry.content.trim()) continue;
    const primary = entry.keys?.[0]?.trim();
    if (primary) shadowedPrimaryKeys.add(primary);
  }

  let effectiveEmbedded = embeddedLorebook;
  if (embeddedLorebook && shadowedPrimaryKeys.size > 0) {
    let anyShadowed = false;
    const mapped = embeddedLorebook.entries.map((entry) => {
      if (!entry.enabled) return entry;
      const keys = expandEntryKeys(entry);
      if (keys.some((k) => shadowedPrimaryKeys.has(k))) {
        anyShadowed = true;
        return { ...entry, enabled: false };
      }
      return entry;
    });
    if (anyShadowed) {
      effectiveEmbedded = { ...embeddedLorebook, entries: mapped };
    }
  }

  return {
    embeddedLorebook: effectiveEmbedded,
    lorebooks: [...externalLorebooks, chatLorebook],
  };
}

/**
 * Resyncs analyzer bookmarks, baselineOrdinal, and idempotency keys after turns are deleted or rolled back.
 */
export function resyncAnalyzerStateAfterRollback(
  state: StoryAnalyzerState,
  newTotalOrdinals: number,
  cycleLength: number,
): boolean {
  let dirty = false;
  if (state.baselineOrdinal > newTotalOrdinals) {
    state.baselineOrdinal = newTotalOrdinals;
    dirty = true;
  }
  for (const [key, bm] of Object.entries(state.bookmarks)) {
    if (bm > newTotalOrdinals) {
      state.bookmarks[key] = Math.max(0, newTotalOrdinals);
      dirty = true;
    }
  }
  if (dirty && state.triggeredKeys.length > 0) {
    const len = cycleLength > 0 ? cycleLength : 1;
    const minKeepRound = Math.ceil((newTotalOrdinals + 1) / len);
    const filtered = state.triggeredKeys.filter((k) => {
      const round = Number.parseInt(k.split('_')[0] ?? '', 10);
      return Number.isFinite(round) && round < minKeepRound;
    });
    if (filtered.length !== state.triggeredKeys.length) {
      state.triggeredKeys = filtered;
    }
  }
  if (dirty) {
    state.updatedAt = new Date().toISOString();
  }
  return dirty;
}
