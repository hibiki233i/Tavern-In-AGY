import { createHash } from 'node:crypto';
import { cleanAssistantHistory, withSelectedAction } from '../core/story-input.js';
import { buildPlannerLoreIndex, PLANNER_LORE_MAX_PROMOTIONS } from '../core/plot-planner.js';
import { createTrace, historyBreakdown, loreBreakdown, slotBreakdown, tokenBreakdown, unreachableDepth,
  type Landing, type Place, type Segment, type Trace } from './breakdown.js';
import { renderTag, ordinaryLore, templateInjections, templateBooks, initialVariables, promptEntry } from './prompt-template.js';
import { buildBopomofoFilterHint, filterSensitiveWordsToBopomofo } from '../core/bopomofo-filter.js';
import { buildPromptPaddingBlock } from '../core/prompt-padding.js';
import { scanLorebooks } from '../core/lorebook-engine.js';
import { evaluateMacros, type MacroContext } from '../core/macro-engine.js';
import { applyMvuUpdates, extractInitVarFromLorebooks, extractInitVarFromText,
  findMvuBlocks, mergeInitVarDefaults } from '../core/mvu-engine.js';
import { compilePreset, compareInChatDepthBlocks } from '../core/preset-parser.js';
import { applyRegexScripts, closeDanglingCotTags, foldUnknownCustomTags, resolveRegexScripts,
  sanitizeStaticHtml, splitFloorSegments, stripInitVarBlocks, type FloorSegment } from '../core/regex-engine.js';
import { blankSpans, findProtectedSpans, removeSpans, type TextSpan } from '../core/text-ranges.js';
import type { Lorebook, LorebookEntry, Preset, RegexScript } from '../core/types.js';
import { getEffectiveDbBoundaryOrdinal, hasAnyDbDataRows } from '../core/table-db-engine.js';
import type { PendingPlotPlan, StoryTableDatabaseState } from '../core/table-db-types.js';
import { buildTableDatabaseLorebook } from '../core/table-db-worldbook.js';
import { historySpans, selectSummaries } from './paired-history.js';
import { goalsActive, writerGoals } from './plot-goals.js';
import { characterVariables, floorMessages, floorParts, resources, type Card, type Floor, type Library, type Story } from './store.js';

const PROMPT_LIMIT = 256 * 1024;
export const VIEW_LIMIT = 1536 * 1024;
export const viewError = () => Error('角色卡展开后的快照超过 1.5 MiB，请精简开场内容。');

let renderTemplate: typeof import('./ejs-sandbox.js').renderHostEjsTemplate | undefined;

export async function ensureHostEjsLoaded(): Promise<void> {
  if (renderTemplate) return;
  const mod = await import('./ejs-sandbox.js');
  await mod.initHostEjsSandbox();
  renderTemplate = mod.renderHostEjsTemplate;
}

/** EjsTemplate.evaltemplate() for helper scripts: the same QuickJS sandbox, no host access. */
export async function renderHostEjs(template: string, context: import('./ejs-sandbox.js').HostEjsContext): Promise<string> {
  await ensureHostEjsLoaded();
  return renderTemplate!(template, context);
}

export function isHostEjsLoaded(): boolean {
  return !!renderTemplate;
}

export function hasEjsTemplate(text?: string | null): boolean {
  return typeof text === 'string' && text.includes('<%');
}

export type MemoryContext = {
  tableDbState?: StoryTableDatabaseState | null;
  rubyLorebook?: Lorebook | null;
  plotPlan?: PendingPlotPlan | null;
};

function activeBooks(s: Story, books: Lorebook[], options: MemoryContext) {
  const active = [...selectedBooks(s.card, books, s.embeddedLorebookEnabled)];
  if (s.tableDbConfig.enabled && options.tableDbState) {
    const book = buildTableDatabaseLorebook(options.tableDbState, s.tableDbConfig,
      { recalledCodes: options.plotPlan?.recalledCodes ?? [] });
    if (book) active.push({ ...book, id: '__tavern_tabledb__', name: '结构化表格数据库（TableDB）' });
  }
  if (s.analyzerSettings.enabled && options.rubyLorebook?.entries.some(e => e.enabled))
    active.push({ ...options.rubyLorebook, id: '__tavern_ruby__', name: '周期档案（RUBY）' });
  return active;
}

export function hasEjsInStory(s: Story, library: Library, options: MemoryContext = {}): boolean {
  const { card } = s;
  const { books, preset, persona } = resources(s, library);
  return [card.name, card.description, card.personality, card.scenario, card.systemPrompt,
    card.postHistoryInstructions, card.messageExample, card.firstMessage, ...(card.alternateGreetings ?? []),
    card.depthPrompt?.prompt, persona, s.authorsNote].some(hasEjsTemplate) ||
    !!preset?.prompts.some(p => p.enabled && !p.unused && hasEjsTemplate(p.content)) ||
    activeBooks(s, books, options)
      .some(book => book.entries.some(e => e.enabled && hasEjsTemplate(e.content)));
}

function selectedBooks(card: Card, external: Lorebook[], embedded: boolean) {
  return embedded && card.embeddedLorebook ? [card.embeddedLorebook, ...external] : external;
}

function greeting(card: Card, index: number) {
  return index === 0 ? card.firstMessage : card.alternateGreetings?.[index - 1] ?? '';
}

// Bound repeated substitutions before the core expands a long name into every occurrence.
function guardExpansion(raw: string, values: Record<string, string>) {
  let budget = VIEW_LIMIT;
  const sizes = new Map(Object.entries(values).map(([k, v]) => [k, Buffer.byteLength(v)]));
  for (const token of raw.matchAll(/{{\s*(\w+)\s*}}|<(char|user)>/gi)) {
    budget -= sizes.get((token[1] ?? token[2]).toLowerCase()) ?? 0;
    if (budget < 0) throw viewError();
  }
}

export function resolveInitState(card: Card, externalLorebooks: Lorebook[], embeddedEnabled: boolean,
  greetingIndex: number, userName: string) {
  const books = selectedBooks(card, externalLorebooks, embeddedEnabled);
  const raw = greeting(card, greetingIndex);
  guardExpansion(raw, { char: card.name, charifnotgroup: card.name, user: userName });
  const base = extractInitVarFromLorebooks(books, userName, card.name) ?? {};
  const overrides = extractInitVarFromText(raw, userName, card.name) ?? {};
  const state = mergeInitVarDefaults(base, overrides);
  return /<update(?:variable)?\b/i.test(raw)
    ? applyMvuUpdates(state, raw, { userName, charName: card.name }).statData : state;
}

export function macroContext(s: Story, persona: string, input?: string, turn = s.floors.length): MacroContext {
  const last = s.floors[turn - 1];
  let previous = turn - 1;
  while (s.floors[previous]?.userOnly) previous--;
  const lastCharMessage = s.floors[previous]?.text ?? greeting(s.card, s.greetingIndex);
  return {
    char: s.card.name, user: s.player, persona, scenario: s.card.scenario, vars: {},
    statData: last?.state ?? s.initState, original: s.card.postHistoryInstructions,
    lastUserMessage: input ?? last?.input ?? '', lastCharMessage,
    lastMessage: input ?? (last?.userOnly ? last.input : lastCharMessage), lastMessageId: turn + (input === undefined ? 0 : 1),
  };
}

function openingResult(s: Story, persona: string, books: Lorebook[], character?: Record<string, unknown>) {
  const raw = greeting(s.card, s.greetingIndex);
  let narrative = stripInitVarBlocks(removeSpans(raw, findMvuBlocks(raw)));
  const ejsEvaluated = s.ejsEnabled && hasEjsTemplate(narrative) && isHostEjsLoaded();
  const statData = ejsEvaluated ? structuredClone(s.initState) : s.initState;
  const vars = { ...s.chatVariables };
  if (ejsEvaluated) {
    const lorebooks = selectedBooks(s.card, books, s.embeddedLorebookEnabled);
    narrative = renderTemplate!(narrative, { statData, vars, card: s.card, character, userName: s.player,
      lorebooks, initial: initialVariables(templateBooks(lorebooks)), jsonKeys: s.helperJsonKeys });
    if (Buffer.byteLength(narrative) > VIEW_LIMIT) throw viewError();
  }
  guardExpansion(narrative, { char: s.card.name, charifnotgroup: s.card.name, user: s.player,
    persona, scenario: s.card.scenario, original: s.card.postHistoryInstructions });
  const opening = evaluateMacros(narrative, {
    char: s.card.name, user: s.player, persona, scenario: s.card.scenario,
    statData, vars, original: s.card.postHistoryInstructions,
  }).trim();
  if (Buffer.byteLength(opening) > VIEW_LIMIT) throw viewError();
  return { opening, ejsEvaluated };
}

export function renderOpening(s: Story, persona: string, books: Lorebook[] = [], character?: Record<string, unknown>) {
  return openingResult(s, persona, books, character).opening;
}

const outputRules = [
  '【续写约定】互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。',
  '需要更新状态时，在文末追加 <update>[JSON Patch]</update>，标签内填写有效的 JSON Patch 数组。',
].join('\n');

export function tableTakesOver(s: Story, options: MemoryContext) {
  return s.memoryEnabled && s.memoryLongTermMode === 'table_db_takeover' &&
    s.tableDbConfig.enabled && hasAnyDbDataRows(options.tableDbState);
}

/** Who asks for this turn's floor summary. Both the prompt and the managed writer role follow it. */
export type SummarySource = 'table' | 'preset' | 'builtin' | 'none';

export function summarySource(s: Story, preset: Preset | null, options: MemoryContext): SummarySource {
  if (!s.memoryEnabled) return 'none';
  if (tableTakesOver(s, options)) return 'table';
  // With no preset there is nobody else to ask, so the built-in request stays.
  return s.presetSummary && preset ? 'preset' : 'builtin';
}

// A bound thread still holds earlier turns' requests, so this goes out every turn, as the built-in one does.
const PRESET_SUMMARY_LINE = '小总结只按本轮预设的要求输出一份，沿用预设格式。本轮预设未要求时省略，不沿用此前轮次的摘要规则。';

export type PromptPart = { role: 'system' | 'user' | 'assistant'; content: string };
// Only a traced assembly marks its parts, to add up the estimate by segment.
type TracedPart = PromptPart & { segment?: Segment };
const partRole = (role: unknown): PromptPart['role'] => role === 'user' || role === 'assistant' ? role : 'system';

/** How one older floor reads when only its summary is sent; without one, its first words. */
export function floorSummaryLine(f: Floor, index: number, player: string) {
  const body = f.userOnly ? (f.player ?? player) + '：' + f.input : f.text;
  const summary = cleanAssistantHistory(f.memorySummary ?? '') || [...body.slice(0, 360)].slice(0, 180).join('');
  return `[第 ${index + 1} 楼摘要] ${summary}`;
}

// fillHistory: without the memory plugin, take as many full floors as fit instead of the last 16.
// Only for a writer that starts fresh each turn; a bound thread already holds every earlier prompt.
// byteLimit: room left for this prompt when role instructions share its task file.
// explain: also report what was done with each floor, lore entry and preset entry. Only a preview asks.
type PromptOptions = MemoryContext & { historyFloors?: Floor[]; baseState?: Record<string, unknown>;
  fillHistory?: boolean; byteLimit?: number; explain?: boolean };

const LORE_SCAN_TURNS = 6;

// Both planning and writing resolve choices against the original preceding reply,
// then remove unselected menus from prompt copies only. Keep original indices for depth.
function prepareTurn(s: Story, input: string, library: Library, options: PromptOptions, trace?: Trace) {
  if (typeof input !== 'string' || !input.trim()) throw Error('请先输入行动。');
  const { card, player } = s;
  const source = options.historyFloors ?? s.floors;
  const { preset, books, persona, globalRegex } = resources(s, library);
  const character = characterVariables(s, library);
  const initial = openingResult(s, persona, books, character);
  const opening = cleanAssistantHistory(initial.opening);
  // Hidden floors take no part in anything sent, nor a place in any window. floors[i] is the i-th one
  // that stays and numbers[i] its floor number. Anything counting turns goes by source.length.
  const numbers = source.flatMap((f, i) => f.hidden ? [] : [i + 1]);
  const floors = numbers.map(n => source[n - 1]);
  const window = s.memoryEnabled ? s.recentFullFloors : options.fillHistory ? floors.length : s.historyFloors;
  // Matched against the floors as saved, before the copies below are cleaned.
  const spans = s.memoryEnabled && s.layeredSummary ? visibleSpans(s, source, numbers) : [];
  // A chapter lets the summary limit reach further back than its number of floors.
  const start = spans.length ? 0
    : Math.max(0, floors.length - Math.max(256, window + (s.memoryEnabled ? s.summaryFloors : 0)));
  // A number picks from the reply right before it. With that one hidden it stays as typed, rather
  // than reaching back to an older menu.
  const chosen = (action: string, previous?: Floor) =>
    previous?.hidden ? action : withSelectedAction(action, previous?.text ?? initial.opening);
  for (let i = start; i < floors.length; i++) {
    const f = floors[i];
    const choice = chosen(f.input, source[numbers[i] - 2]);
    const text = cleanAssistantHistory(f.text);
    if (text !== f.text || choice !== f.input) floors[i] = { ...f, input: choice, text };
  }
  input = chosen(input.trim(), source.at(-1));
  // Message macros read the floors that stay; the state and the message count are the story's own.
  const ctx = macroContext({ ...s, floors }, persona, input);
  ctx.statData = source.at(-1)?.state ?? s.initState;
  ctx.lastMessageId = source.length + 1;
  if (!floors.length) ctx.lastCharMessage = opening;
  const active = activeBooks(s, books, options);
  const templates = s.ejsEnabled ? templateBooks(active) : active;
  const defaults = s.ejsEnabled ? initialVariables(templates) : {};
  const takeover = tableTakesOver(s, options);
  const ejsStatData = structuredClone(options.baseState ?? ctx.statData ?? {});
  const ejsVars = { ...s.chatVariables };
  ctx.vars = ejsVars;
  ctx.statData = ejsStatData;
  let ejsEvaluated = initial.ejsEvaluated;
  // Only authored settings go through this path. History and action are data.
  const messages: PromptPart[] = [
    { role: 'assistant', content: opening },
    ...floors.slice(-256).flatMap(floorParts),
    { role: 'user', content: input },
  ];
  const renderEjs = (raw: string) => {
    if (!s.ejsEnabled || !hasEjsTemplate(raw) || !renderTemplate) return raw;
    ejsEvaluated = true;
    return renderTemplate(raw, { statData: ejsStatData, vars: ejsVars, card, character, lorebooks: active, userName: player,
      messages, initial: defaults, jsonKeys: s.helperJsonKeys, presets: preset?.prompts });
  };
  const expand = (raw: string) => evaluateMacros(renderEjs(raw), ctx);
  const scripts = resolveRegexScripts(globalRegex, preset, card);
  // An older floor is rewritten under its own signature, so switching personas leaves its text alone.
  const filter = (text: string, placement: number, depth: number, user = player) =>
    applyRegexScripts(text, scripts, { placement, depth, target: 'prompt',
      macroCtx: user === player ? ctx : { ...ctx, user } });
  const recent = floors.slice(-Math.max(window, LORE_SCAN_TURNS));
  const boundary = Math.max(0, floors.length - window);
  const limit = Math.min(PROMPT_LIMIT, options.byteLimit ?? PROMPT_LIMIT);
  // One entry per floor (a summary line or its messages) or per chapter. Trimming drops whole entries.
  const history: PromptPart[][] = [];
  // A summary entry stands for its floors' messages when in-chat depth is counted.
  const summaryWeights: number[] = [];
  const summaryCounts: number[] = [];
  if (s.memoryEnabled) {
    // The table covers floors by number.
    const covered = takeover ? getEffectiveDbBoundaryOrdinal(options.tableDbState) - Number(!!initial.opening.trim()) : 0;
    if (trace) trace.covered = covered;
    for (const entry of selectSummaries({ spans, from: numbers.filter(n => n <= covered).length, to: boundary,
      maxEntries: s.summaryFloors, number: i => numbers[i],
      line: i => floorSummaryLine(floors[i], numbers[i] - 1, player) })) {
      history.push([{ role: 'system', content: entry.text }]);
      trace?.told.push({ start: entry.start, end: entry.end,
        mode: /^\[第 \d+–\d+ 楼章节总结\]/.test(entry.text) ? 'chapter' : 'summary' });
      summaryWeights.push(floors.slice(entry.start, entry.end).reduce((n, f) => n + floorMessages(f), 0));
      summaryCounts.push(entry.end - entry.start);
    }
  }
  let summaries = history.length;
  // Regex depth counts messages from the end, as SillyTavern does while building a prompt: this
  // turn's action is 0, the last reply 1, the input before it 2. A floor without an input (possible
  // in an imported chat) has no message to count. Each floor keeps the name it was written under,
  // so switching personas never rewrites who said what.
  const recentEntries: PromptPart[][] = [];
  for (let i = recent.length - 1, depth = 0; i >= 0; i--) {
    const f = recent[i];
    const parts: PromptPart[] = [];
    const user = f.player ?? player;
    if (!f.userOnly) parts.push({ role: 'assistant', content: card.name + '：' + filter(f.text, 2, ++depth, user) });
    if (f.input || f.userOnly) parts.unshift({ role: 'user', content: user + '：' + filter(f.input, 1, ++depth, user) });
    recentEntries.unshift(parts);
  }
  if (window) {
    const full = recentEntries.slice(-window);
    history.push(...full);
    for (let i = floors.length - full.length; trace && i < floors.length; i++)
      trace.told.push({ start: i, end: i + 1, mode: 'full' });
  }
  const action = filter(input, 1, 0);
  const names = new Map(active.map(b => [b.id, b.name]));
  // SillyTavern reads no per-book recursion flag (recursive_scanning exists only in its card spec
  // types): recursion and whole-word matching are global settings, both on by default.
  const scan = scanLorebooks(templates.map(b => ({ ...b, recursiveScanning: s.loreRecursion,
    entries: s.ejsEnabled ? b.entries.filter(promptEntry) : b.entries })), {
    recentMessages: [...(floors.length < LORE_SCAN_TURNS ? [opening] : []),
      ...recentEntries.slice(-LORE_SCAN_TURNS).flat().map(p => p.content), action], currentTurn: source.length + 1,
    cooldownTurns: 0, injectedLorebookTurns: {}, matchWholeWords: s.loreWholeWords,
    ...(trace && { onEntry: note => trace.scanned.push(note) }),
  });
  if (trace && s.ejsEnabled) for (const book of templates) for (const entry of book.entries) {
    if (!promptEntry(entry)) trace.scanned.push({ bookId: book.id, entryKey: `${book.id}:${entry.uid}`, entry,
      skipped: entry.enabled ? 'template' : 'disabled' });
  }
  const hits = [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered];
  return { ctx, floors, numbers, total: source.length, opening, action, templates, hits, names, preset, persona, takeover, history,
    summaryWeights, summaryCounts, summaries, limit, renderEjs, expand, evaluated: () => ejsEvaluated };
}

// An index code is local to the exact enabled entries shown to this planner. Rebuilding
// the digest prevents reordering, editing or unbinding a shared book from retargeting it.
function plannerLore(turn: ReturnType<typeof prepareTurn>) {
  const books = turn.templates.filter(b => b.id !== '__tavern_tabledb__' && b.id !== '__tavern_ruby__')
    .map(b => ({ ...b, entries: b.entries.filter(ordinaryLore) }));
  const index = buildPlannerLoreIndex(books);
  const hash = createHash('sha256').update(JSON.stringify([turn.action, turn.total]));
  for (const [id, item] of index.entries) hash.update(JSON.stringify([id, item.bookId, item.entry]));
  return { ...index, digest: hash.digest('hex') };
}

// Chapter spans renumbered to positions among the floors that stay. None of them covers a hidden floor.
function visibleSpans(s: Story, source: Floor[], numbers: number[]) {
  const position = new Map(numbers.map((n, i) => [n, i + 1]));
  return historySpans(s, source).map(({ start, end, text }) =>
    ({ start: position.get(start)!, end: position.get(end)!, text }));
}

// What happened before the planner's recent window, for goals that have to look further than this turn.
function earlierStory(s: Story, floors: Floor[], numbers: number[]) {
  const spans = s.layeredSummary ? visibleSpans(s, s.floors, numbers) : [];
  return selectSummaries({ spans, from: 0, to: floors.length - s.plotPlannerConfig.contextTurns, protect: 0,
    maxChars: 12_000, number: i => numbers[i],
    line: i => floorSummaryLine({ ...floors[i], text: cleanAssistantHistory(floors[i].text) }, numbers[i] - 1, s.player) })
    .map(entry => entry.text).join('\n');
}

export function planningContext(s: Story, input: string, library: Library, options: MemoryContext) {
  const turn = prepareTurn(s, input, library, options);
  const index = plannerLore(turn);
  const codes = new Map([...index.entries].map(([id, item]) => [item.entry, id]));
  // Matches beyond the title index cap still contribute their entire bodies.
  const blocks: string[] = [];
  let bytes = 0;
  for (const { bookId, entry } of turn.hits) {
    if (bookId === '__tavern_tabledb__' || bookId === '__tavern_ruby__' || !ordinaryLore(entry)) continue;
    const id = codes.get(entry);
    const block = `### ${id ? id + ' ' : ''}${entry.comment.trim() || '未命名词条'}\n${turn.expand(entry.content)}`;
    bytes += Buffer.byteLength(block) + (blocks.length ? 2 : 0);
    if (bytes > PROMPT_LIMIT) throw Error('QRF 命中世界书超过 256 KiB，请精简设定或停用部分词条。');
    blocks.push(block);
  }
  const matchedLoreText = blocks.join('\n\n');
  return { floors: turn.floors, numbers: turn.numbers, opening: turn.opening, input: turn.action, matchedLoreText,
    loreIndexText: index.indexText, loreIndexDigest: index.digest,
    ...(goalsActive(s) && { earlierText: earlierStory(s, turn.floors, turn.numbers) }) };
}

// Anything else would match no slot and drop the entry without a word.
const PLACES = new Set<string>(['before_char', 'after_char', 'in_chat', 'an_top', 'an_bottom', 'em_top',
  'em_bottom', 'outlet']);
function misplaced(entry: LorebookEntry) {
  const where = entry.stPosition ?? entry.position;
  if (!PLACES.has(where)) return 'position';
  if (where === 'in_chat' && unreachableDepth(entry.depth ?? 0)) return 'depth';
}
const place = (entry: LorebookEntry): Place => misplaced(entry) ? 'after_char' : entry.stPosition ?? entry.position;

export function composePrompt(s: Story, input: string, library: Library, options: PromptOptions = {}) {
  const { card, player } = s;
  const trace = options.explain ? createTrace() : undefined;
  const turn = prepareTurn(s, input, library, options, trace);
  const { ctx, floors, total, opening, action, hits, names, preset, persona, history,
    summaryWeights, summaryCounts, limit, renderEjs, expand } = turn;
  let { summaries } = turn;
  const summary = summarySource(s, preset, options);
  const plan = options.plotPlan;
  const promoted: typeof hits = [];
  if (plan?.loreIndexDigest && plan.promotedLoreCodes?.length) {
    const index = plannerLore(turn);
    if (index.digest === plan.loreIndexDigest) {
      const seen = new Set(hits.map(hit => hit.entryKey));
      for (const code of plan.promotedLoreCodes) {
        const item = index.entries.get(code);
        if (!item || seen.has(item.entryKey)) continue;
        seen.add(item.entryKey);
        promoted.push(item);
        if (promoted.length >= PLANNER_LORE_MAX_PROMOTIONS) break;
      }
    }
  }
  for (const { entry } of trace ? [...hits, ...promoted] : []) {
    const wrong = misplaced(entry);
    if (wrong) trace!.fixed.set(entry, wrong);
  }
  const matchedLore = hits.map(({ bookId, entry }) => ({
    bookName: names.get(bookId)!, comment: entry.comment, position: place(entry),
  }));
  // Explicit QRF requests are temporary context, independent of preset World Info
  // slots and outlets. Normal matches keep their original locations and are not repeated.
  for (const { bookId, entry } of promoted)
    matchedLore.push({ bookName: names.get(bookId)!, comment: entry.comment, position: 'in_chat' });
  const injections = s.ejsEnabled ? templateInjections(hits.map(x => x.entry), expand,
    trace && ((entry, outcome) => trace.injected.set(entry, outcome))) : null;
  /** Renders one entry, noting when nothing came of it. */
  const expandEntry = (entry: LorebookEntry) => {
    const text = expand(entry.content);
    if (!text.trim()) trace?.blank.add(entry);
    return text;
  };
  const placed = (where: Place) => hits.filter(x => (!injections || injections.ordinary.has(x.entry)) && place(x.entry) === where)
    .sort((a, b) => a.entry.order - b.entry.order).map(x => x.entry);
  const worldInfo = (where: Place) => placed(where).map(entry => entry.content).join('\n');
  // Position 7: each named outlet is read back where a prompt writes {{outlet::name}}.
  // No prototype: an outlet may be named like one of its members.
  const outlets: Record<string, string[]> = Object.create(null);
  for (const entry of placed('outlet')) if (entry.outletName) (outlets[entry.outletName] ??= []).push(expandEntry(entry));
  ctx.outlets = Object.fromEntries(Object.entries(outlets).map(([name, parts]) => [name, parts.join('\n')]));
  // A getter tells which outlets some prompt really read.
  if (trace) for (const [name, text] of Object.entries(ctx.outlets)) Object.defineProperty(ctx.outlets, name,
    { get: () => (trace.outletsRead.add(name), text), enumerable: true });
  const slots = {
    worldInfoBefore: worldInfo('before_char'), charDescription: card.description,
    charPersonality: card.personality, scenario: card.scenario, personaDescription: persona,
    worldInfoAfter: worldInfo('after_char'),
    dialogueExamples: [worldInfo('em_top'), card.messageExample, worldInfo('em_bottom')].filter(Boolean).join('\n'),
  };
  const compiled = preset ? compilePreset(preset, ctx, slots, { ejsRender: renderEjs,
    ...(trace && { onSlot: (_id, content, item, afterHistory) => trace.slots.push({ item, content, afterHistory }) }),
  }) : null;
  const plain = compiled ? null : [
    slots.worldInfoBefore, card.systemPrompt, slots.charDescription, slots.charPersonality,
    slots.scenario, persona, slots.worldInfoAfter, slots.dialogueExamples,
  ].map(expand);
  const settings = compiled?.staticText ?? plain!.filter(Boolean).join('\n');
  const blocks = compiled?.depthBlocks ?? [];
  const inject = (text: string, depth: number, role: LorebookEntry['role'] = 'system', order = 100) => {
    if (text.trim()) blocks.push({ text, depth, role: role ?? 'system', order, seq: blocks.length });
  };
  for (const entry of placed('in_chat')) inject(expandEntry(entry), entry.depth ?? 0, entry.role, entry.order);
  // The character's note (card extension depth_prompt), injected like SillyTavern's.
  if (card.depthPrompt) inject(expand(card.depthPrompt.prompt), card.depthPrompt.depth, card.depthPrompt.role);
  // The author's note joins the World Info entries placed around it (positions 2 and 3), every
  // `interval` turns. With no depth set it keeps Host's own place, beside this turn's action.
  const interval = s.authorsNoteInterval;
  const noteDue = interval > 0 && (total + 1) % interval === 0;
  const noted = noteDue ? [expand(worldInfo('an_top')), s.authorsNoteEnabled ? expand(s.authorsNote) : '',
    expand(worldInfo('an_bottom'))] : null;
  const note = noted?.filter(text => text.trim()).join('\n') ?? '';
  const noteText = note ? '【作者注释】' + note : '';
  if (s.authorsNoteDepth !== null) inject(noteText, s.authorsNoteDepth, s.authorsNoteRole);
  const noteBlock = s.authorsNoteDepth !== null && noteText.trim() ? blocks.at(-1) : undefined;
  const blockSegment = (block: object): Segment => block === noteBlock ? 'note' : 'depth';
  blocks.sort(compareInChatDepthBlocks);
  const padding = s.promptPaddingConfig.enabled ? buildPromptPaddingBlock(s.promptPaddingConfig).block : '';
  const marked = (segment: Segment) => trace && { segment };
  const opened = ([
    ...(injections?.before ?? []).map(content => ['template', content]),
    ['padding', padding], ['world', '【人物与世界】' + card.name], ['world', settings], ['opening', opening],
    ['history', '【近期剧情】'],
  ] as [Segment, string][]).filter(([, content]) => content);
  const head = opened.map(([, content]) => content);
  const sys = (content: string, segment: Segment = 'rules'): TracedPart =>
    ({ role: 'system', content, ...marked(segment) });
  const tailParts: TracedPart[] = [
    sys('【当前状态】', 'state'), sys(JSON.stringify(ctx.statData), 'state'),
    sys(s.authorsNoteDepth === null ? noteText : '', 'note'),
    ...(promoted.length ? [sys('【本轮补充世界书（QRF）】\n' +
      promoted.map(({ entry }) => expandEntry(entry)).join('\n'), 'supplement')] : []),
    // Chosen by the floors being continued, so a redraft reads the goals as they stood before it.
    sys(goalsActive(s) ? writerGoals(s, options.historyFloors ?? s.floors) : '', 'goals'),
    sys(options.plotPlan?.planText.trim() ? '【本轮剧情细纲（QRF）】\n' + options.plotPlan.planText.trim() : '', 'goals'),
    sys('【玩家行动】', 'action'), { role: 'user', content: player + '：' + action, ...marked('action') },
    ...blocks.filter(b => b.depth <= 0).map(b => ({ role: partRole(b.role), content: b.text, ...marked(blockSegment(b)) })),
    sys(compiled?.trailingPostBlocks.join('\n\n') || expand(card.postHistoryInstructions)),
    sys(outputRules),
    sys(summary === 'table' ? '本轮由表格维护长期记忆，请省略楼层摘要。' : ''),
    sys(summary === 'builtin' ? summaryInstruction(s) : summary === 'preset' ? PRESET_SUMMARY_LINE : ''),
  ];
  if (injections) tailParts.push(...injections.finish().map(content => sys(content, 'template')));
  const tail = tailParts.map(part => part.content).filter(Boolean);
  // A block at depth d sits before the d-th message from the end, counting this turn's action as the
  // first, as SillyTavern inserts in-chat prompts: depth 1 directly before the action section, deeper
  // ones between earlier messages, and any deeper than the history at its very top (TableDB's 9999).
  // Deepest first; an inserted block weighs nothing, and a shallower one never lands above it.
  const deep = blocks.filter(b => b.depth >= 1);
  type Unit = { text: string; weight: number; role: PromptPart['role']; segment?: Segment };
  const depthUnits = () => {
    const units: Unit[] = history.flatMap((entry, i) => entry.map(({ content, role }) =>
      ({ text: content, weight: i < summaries ? summaryWeights[i] : 1, role,
        ...marked(i < summaries ? 'summary' : 'history') })));
    let floor = 0;
    for (const block of deep) {
      let at = units.length;
      for (let left = block.depth - 1; left > 0 && at > floor;) left -= units[--at].weight;
      units.splice(at, 0, { text: block.text, weight: 0, role: partRole(block.role), ...marked(blockSegment(block)) });
      floor = at + 1;
    }
    return units;
  };
  const withDepthBlocks = () => depthUnits().map(unit => unit.text);
  // The same prompt as role-tagged parts, before the sensitive filter: joined with newlines it is
  // exactly that text. A Tavern Helper request hook edits these, and the Host joins them again.
  const promptParts = (): TracedPart[] => [
    ...opened.map(([segment, content]) => ({ role: 'system' as const, content, ...marked(segment) })),
    ...depthUnits().map(({ text, role, segment }) => ({ role, content: text, ...(segment && { segment }) })),
    ...tailParts.filter(part => part.content),
  ];
  const told = history.length;

  // Made from what the assembly below settled on; nothing is rendered again.
  const explain = (trace: Trace, parts: TracedPart[], hint: string) => {
    const asSent = (text: string) => s.sensitiveFilterConfig.enabled
      ? filterSensitiveWordsToBopomofo(text, s.sensitiveFilterConfig).text : text;
    const texts = parts.map((part): [Segment, string] => [part.segment ?? 'template', asSent(part.content)]);
    if (hint) texts.push(['hint', hint]);
    const slotContent = (name: string) => compiled
      ? trace.slots.find(slot => slot.item.marker && slot.item.identifier === name)?.content
      : plain![name === 'worldInfoBefore' ? 0 : name === 'worldInfoAfter' ? 6 : 7];
    const at: Landing = { names, place, ordinary: injections?.ordinary,
      promoted: new Set(promoted.map(hit => hit.entry)), slot: slotContent,
      ...(noted && { note: { an_top: noted[0], an_bottom: noted[2] } }) };
    const ranges = historyBreakdown(trace, total, turn.numbers, told - history.length, s.memoryEnabled);
    const lore = loreBreakdown(trace, at);
    return { tokens: tokenBreakdown(texts), ...(ranges && { history: ranges }), ...(lore && { lore }),
      ...(preset && slotBreakdown(trace, asSent)) };
  };

  // Drop the oldest floors that cannot fit before the exact loop below, which rebuilds the whole
  // prompt per floor: with a filled history that would be quadratic.
  let size = Buffer.byteLength([...head, ...withDepthBlocks(), ...tail].join('\n'));
  while (size > limit && history.length > 1) {
    size -= Buffer.byteLength(history.shift()!.map(p => p.content).join('\n')) + 1;
    if (summaries) {
      summaries--;
      summaryWeights.shift();
      summaryCounts.shift();
    }
  }
  // Freeze macro/regex output across retries (random macros must only run once).
  for (;;) {
    const parts = injections ? injections.apply(promptParts()) : promptParts();
    let prompt = parts.map(p => p.content).join('\n');
    let filteredHitCount = 0;
    let hint = '';
    if (s.sensitiveFilterConfig.enabled) {
      const filtered = filterSensitiveWordsToBopomofo(prompt, s.sensitiveFilterConfig);
      prompt = filtered.text;
      filteredHitCount = filtered.hitCount;
      if (filteredHitCount && s.sensitiveFilterConfig.injectHint) {
        hint = buildBopomofoFilterHint(s.sensitiveFilterConfig);
        prompt += '\n' + hint;
      }
    }
    const bytes = Buffer.byteLength(prompt);
    if (bytes <= limit) {
      const kept = history.length - summaries + summaryCounts.reduce((n, count) => n + count, 0);
      // Only floors that could have gone in count as truncated; hidden ones are reported apart.
      return { prompt, parts: trace ? parts.map(({ role, content }) => ({ role, content })) : parts, bytes,
        truncatedFloors: floors.length - kept, hiddenFloors: total - floors.length,
        matchedLore, presetName: preset?.name ?? null, ejsEvaluated: turn.evaluated(), filteredHitCount, paddingApplied: !!padding,
        summarySource: summary, ...(trace && { breakdown: explain(trace, parts, hint) }) };
    }
    if (!history.length && matchedLore.length)
      throw Error('本轮设定、命中世界书、输入与角色指令合计超过 256 KiB，请精简设定或停用部分词条。');
    if (!history.length) throw Error(limit < PROMPT_LIMIT
      ? '角色指令与本轮任务合计超过 256 KiB，请精简。' : '本轮设定和输入超过 256 KiB，请精简。');
    history.shift();
    if (summaries) {
      summaries--;
      summaryWeights.shift();
      summaryCounts.shift();
    }
  }
}

/** A prompt rewritten by a request hook: the parts joined again, then the story's own sensitive filter. */
export function promptFromParts(s: Story, parts: PromptPart[], byteLimit = PROMPT_LIMIT) {
  let prompt = parts.map(part => part.content).join('\n');
  let filteredHitCount = 0;
  if (s.sensitiveFilterConfig.enabled) {
    const filtered = filterSensitiveWordsToBopomofo(prompt, s.sensitiveFilterConfig);
    prompt = filtered.text;
    filteredHitCount = filtered.hitCount;
    if (filteredHitCount && s.sensitiveFilterConfig.injectHint) prompt += '\n' + buildBopomofoFilterHint(s.sensitiveFilterConfig);
  }
  const bytes = Buffer.byteLength(prompt);
  if (!prompt.trim()) throw Error('脚本改写后的请求为空。');
  if (bytes > Math.min(PROMPT_LIMIT, byteLimit)) throw Error('脚本改写后的请求超过 256 KiB，请精简。');
  return { prompt, bytes, filteredHitCount };
}

function boundedSegments(segments: FloorSegment[]): FloorSegment[] {
  if (segments.length > 16) {
    const tail = segments.splice(15).map(seg => seg.kind === 'text' ? seg.content : seg.html);
    segments.push({ kind: 'text', content: tail.join('\n') });
  }
  return segments.map(seg => {
    if (seg.kind === 'text') return seg;
    if (Buffer.byteLength(seg.html) > 1024 * 1024) return { kind: 'text', content: seg.html };
    if (seg.kind === 'html') return { kind: 'html', html: sanitizeStaticHtml(seg.html) };
    // Omit undefined title: CodexHost 0.47.1 rejects own keys with undefined values over IPC.
    return seg.title ? { kind: 'widget', html: seg.html, title: seg.title } : { kind: 'widget', html: seg.html };
  });
}

// The memory summary contract. Its tag is how the summary is read back, so a custom
// requirement is added after it and never replaces it.
export function summaryInstruction(s: Pick<Story, 'summaryLength' | 'summaryPrompt'>) {
  const n = s.summaryLength;
  const range = `${Math.max(20, n - 50)}–${n + 50}`;
  const extra = s.summaryPrompt.trim();
  return `请在正文末尾、<update> 之前或之外，用 <memory_summary>...</memory_summary> 包裹约 ${range} 字的客观剧情小总结。`
    + (extra ? '\n摘要的额外要求：' + extra : '');
}

// Display decorations are isolated from saved replies and the next request.
export function displayTemplates(s: Story, books: Lorebook[], persona: string, character: Record<string, unknown>) {
  if (!s.ejsEnabled) return;
  const active = selectedBooks(s.card, books, s.embeddedLorebookEnabled);
  const templates = templateBooks(active);
  const candidates = templates.map(b => ({ ...b,
    entries: b.entries.filter(e => e.enabled && renderTag.test(e.comment.trim())),
  })).filter(b => b.entries.length);
  if (!candidates.length) return;
  const initial = initialVariables(templates);
  let current = 0;
  const ids = s.floors.map(f => current += floorMessages(f));
  return (index: number) => {
    const floor = s.floors[index];
    const matched = scanLorebooks(candidates, {
      recentMessages: [floor.input, floor.text], currentTurn: index + 1, cooldownTurns: 0,
      injectedLorebookTurns: {}, matchWholeWords: s.loreWholeWords,
    });
    const entries = [...matched.constantBefore, ...matched.constantAfter, ...matched.triggered]
      .map(m => m.entry).sort((a, b) => a.order - b.order);
    if (!entries.length) return floor.text;
    const userName = floor.player ?? s.player;
    const ctx = { ...macroContext(s, persona, undefined, index + 1), user: userName };
    const vars = { ...s.chatVariables };
    const statData = structuredClone(floor.state);
    const render = (e: LorebookEntry) => {
      const text = renderTemplate && hasEjsTemplate(e.content) ? renderTemplate(e.content, {
        card: s.card, character, vars, statData, initial, userName, lorebooks: active, jsonKeys: s.helperJsonKeys,
        messages: [{ role: 'user', content: floor.input }, { role: 'assistant', content: floor.text }],
        extra: { message_id: ids[index], message: floor.text },
      }) : e.content;
      return evaluateMacros(text, { ...ctx, vars, statData });
    };
    return [...entries.filter(e => /^\[RENDER:BEFORE\]/i.test(e.comment.trim())).map(render), floor.text,
      ...entries.filter(e => /^\[RENDER:AFTER\]/i.test(e.comment.trim())).map(render)].filter(Boolean).join('\n');
  };
}

// A replacement may contain captures from an imported chat. Never give these panels
// scripts or the helper bridge, even if the story grants those to assistant widgets.
export function renderPlayerInput(input: string, scripts: RegexScript[], macroCtx: MacroContext,
  depth: number, richDisplay: boolean): { inputDisplayText?: string; inputSegments?: FloorSegment[]; rich?: boolean } {
  const result = applyRegexScripts(input, scripts, { placement: 1, target: 'display', depth, macroCtx });
  if (result === input || !result.trim()) return {};
  const segments = splitFloorSegments(result);
  if (segments.every(seg => seg.kind === 'text')) return { inputDisplayText: result };
  if (!richDisplay) return { rich: true };
  return { rich: true, inputSegments: boundedSegments(segments.map(seg =>
    seg.kind === 'widget' ? { kind: 'html', html: seg.html } : seg)) };
}

export function renderDisplayText(text: string, scripts: RegexScript[], macroCtx: MacroContext,
  options: { depth?: number; richDisplay?: boolean; supplyStatusPlaceholder?: boolean;
    unknownTagMode?: 'fold' | 'keep' | 'hide' } = {}) {
  const source = closeDanglingCotTags(text);
  const scannable = blankSpans(source, findProtectedSpans(source, { inlineCode: true, fencedCode: true }));
  const tags = /<(\/?)(think|thought|thinking|reasoning|cot|scratchpad|think_nya)(?:\s[^>]*)?>/gi;
  const stack: string[] = [];
  const spans: TextSpan[] = [];
  const thoughts: string[] = [];
  let start = 0;
  for (const token of scannable.matchAll(tags)) {
    const name = token[2].toLowerCase();
    if (!token[1]) {
      if (token[0].endsWith('/>')) continue;
      if (!stack.length) start = token.index;
      stack.push(name);
    } else if (stack.at(-1) === name) {
      stack.pop();
      if (stack.length) continue;
      const end = token.index + token[0].length;
      spans.push({ start, end });
      thoughts.push(source.slice(start, end).replace(/<\/?[a-z][^>]*>/gi, '').trim());
    }
  }
  const body = removeSpans(source, spans).trim();
  const thinking = thoughts.filter(Boolean).join('\n\n');
  const cleaned = applyRegexScripts(body, scripts, { placement: 2, target: 'display', depth: options.depth ?? 0,
    macroCtx, supplyMissingStatusPlaceholder: options.supplyStatusPlaceholder ?? true });
  const segments = splitFloorSegments(foldUnknownCustomTags(cleaned, options.unknownTagMode ?? 'fold', false));
  // A bare portrait has no enclosing div to mark it as a rich segment.
  for (const [index, seg] of segments.entries()) {
    if (seg.kind === 'text' && /^<img\s+[^<>]*>$/i.test(seg.content.trim()))
      segments[index] = { kind: 'html', html: seg.content.trim() }; // sanitized by boundedSegments
  }
  const rich = segments.some(seg => seg.kind !== 'text');
  return { displayText: cleaned.trim() || body || text, ...(thinking ? { thinking } : {}),
    ...(rich ? { hasRichBlocks: true as const } : {}),
    ...(rich && options.richDisplay === true ? { displaySegments: boundedSegments(segments) } : {}) };
}
