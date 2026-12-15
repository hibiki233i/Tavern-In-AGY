import { scanLorebooks } from '../core/lorebook-engine.js';
import { evaluateMacros, type MacroContext } from '../core/macro-engine.js';
import { applyMvuUpdates, extractInitVarFromLorebooks, extractInitVarFromText,
  findMvuBlocks, mergeInitVarDefaults } from '../core/mvu-engine.js';
import { compilePreset, compareInChatDepthBlocks } from '../core/preset-parser.js';
import { applyRegexScripts, closeDanglingCotTags, resolveRegexScripts } from '../core/regex-engine.js';
import { blankSpans, findProtectedSpans, removeSpans, type TextSpan } from '../core/text-ranges.js';
import type { Lorebook, RegexScript } from '../core/types.js';
import { resources, type Card, type Floor, type Library, type Story } from './store.js';

const PROMPT_LIMIT = 256 * 1024;
export const VIEW_LIMIT = 1024 * 1024;
export const viewError = () => Error('角色卡展开后的快照超过 1 MiB，请精简开场内容。');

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
  const lastCharMessage = last?.text ?? greeting(s.card, s.greetingIndex);
  return {
    char: s.card.name, user: s.player, persona, scenario: s.card.scenario, vars: {},
    statData: last?.state ?? s.initState, original: s.card.postHistoryInstructions,
    lastUserMessage: input ?? last?.input ?? '', lastCharMessage,
    lastMessage: input ?? lastCharMessage, lastMessageId: turn + (input === undefined ? 0 : 1),
  };
}

export function renderOpening(s: Story, persona: string) {
  const raw = greeting(s.card, s.greetingIndex);
  const narrative = removeSpans(raw, findMvuBlocks(raw)).replace(/<initvar>[\s\S]*?<\/initvar>/gi, '');
  guardExpansion(narrative, { char: s.card.name, charifnotgroup: s.card.name, user: s.player,
    persona, scenario: s.card.scenario, original: s.card.postHistoryInstructions });
  return evaluateMacros(narrative, {
    char: s.card.name, user: s.player, persona, scenario: s.card.scenario,
    statData: s.initState, vars: {}, original: s.card.postHistoryInstructions,
  }).trim();
}

const outputRules = [
  '【续写约定】互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。',
  '需要更新状态时，在文末追加 <update>[JSON Patch]</update>，标签内填写有效的 JSON Patch 数组。',
].join('\n');

export function composePrompt(s: Story, input: string, library: Library,
  options: { historyFloors?: Floor[]; baseState?: Record<string, unknown> } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw Error('请先输入行动。');
  const { card, player } = s;
  const floors = options.historyFloors ?? s.floors;
  const { preset, books, persona, globalRegex } = resources(s, library);
  const ctx = macroContext({ ...s, floors }, persona, input);
  if (options.baseState !== undefined) ctx.statData = options.baseState;
  const expand = (raw: string) => evaluateMacros(raw, ctx);
  const scripts = resolveRegexScripts(globalRegex, preset, card);
  const filter = (text: string, placement: number, depth: number) =>
    applyRegexScripts(text, scripts, { placement, depth, target: 'prompt', macroCtx: ctx });
  const recent = floors.slice(-(s.memoryEnabled ? s.recentFullFloors : 16));
  const boundary = floors.length - recent.length;
  const history: string[] = [];
  if (s.memoryEnabled) {
    for (let i = Math.max(0, boundary - 40); i < boundary; i++) {
      const f = floors[i];
      const summary = f.memorySummary || [...f.text.slice(0, 360)].slice(0, 180).join('');
      history.push(`[第 ${i + 1} 楼摘要] ${summary}`);
    }
  }
  recent.forEach((f, i) => history.push(
    player + '：' + f.input + '\n' + card.name + '：' + filter(f.text, 2, recent.length - 1 - i)));
  const action = filter(input, 1, 0);
  const opening = renderOpening(s, persona);
  if (!floors.length) ctx.lastCharMessage = opening;
  const active = selectedBooks(card, books, s.embeddedLorebookEnabled);
  const names = new Map(active.map(b => [b.id, b.name]));
  const scan = scanLorebooks(active.map(b => ({ ...b, recursiveScanning: true })), {
    recentMessages: [opening, ...history, action], currentTurn: floors.length + 1,
    cooldownTurns: 0, injectedLorebookTurns: {},
  });
  const hits = [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered];
  const matchedLore = hits.map(({ bookId, entry }) => ({
    bookName: names.get(bookId)!, comment: entry.comment, position: entry.position,
  }));
  const worldInfo = (position: 'before_char' | 'after_char') => hits
    .filter(x => x.entry.position === position).sort((a, b) => a.entry.order - b.entry.order)
    .map(x => x.entry.content).join('\n');
  const slots = {
    worldInfoBefore: worldInfo('before_char'), charDescription: card.description,
    charPersonality: card.personality, scenario: card.scenario, personaDescription: persona,
    worldInfoAfter: worldInfo('after_char'), dialogueExamples: card.messageExample,
  };
  const compiled = preset ? compilePreset(preset, ctx, slots, { ejsRender: s => s }) : null;
  const settings = compiled?.staticText ?? [
    slots.worldInfoBefore, card.systemPrompt, slots.charDescription, slots.charPersonality,
    slots.scenario, persona, slots.worldInfoAfter, slots.dialogueExamples,
  ].map(expand).filter(Boolean).join('\n');
  const blocks = compiled?.depthBlocks ?? [];
  for (const { entry } of hits) {
    if (entry.position !== 'in_chat') continue;
    blocks.push({ text: expand(entry.content), depth: entry.depth ?? 0, role: entry.role ?? 'system',
      order: entry.order, seq: blocks.length });
  }
  blocks.sort(compareInChatDepthBlocks);
  const head = ['【人物与世界】' + card.name, settings, opening, '【近期剧情】'].filter(Boolean);
  const tail = [
    ...blocks.filter(b => b.depth >= 1).map(b => b.text),
    '【当前状态】', JSON.stringify(ctx.statData),
    s.authorsNoteEnabled && s.authorsNote ? '【作者注释】' + expand(s.authorsNote) : '',
    '【玩家行动】', player + '：' + action,
    ...blocks.filter(b => b.depth <= 0).map(b => b.text),
    compiled?.trailingPostBlocks.join('\n\n') || expand(card.postHistoryInstructions),
    outputRules,
    s.memoryEnabled
      ? '请在正文末尾、<update> 之前或之外，用 <memory_summary>...</memory_summary> 包裹约 150–250 字的客观剧情小总结。'
      : '',
  ].filter(Boolean);

  // Freeze macro/regex output across retries (random macros must only run once).
  for (;;) {
    const prompt = [...head, ...history, ...tail].join('\n');
    const bytes = Buffer.byteLength(prompt);
    if (bytes <= PROMPT_LIMIT) {
      return { prompt, bytes, truncatedFloors: floors.length - history.length,
        matchedLore, presetName: preset?.name ?? null };
    }
    if (!history.length) throw Error('本轮设定和输入超过 256 KiB，请精简。');
    history.shift();
  }
}

export function renderDisplayText(text: string, scripts: RegexScript[], macroCtx: MacroContext) {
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
  const cleaned = applyRegexScripts(body, scripts, { placement: 2, target: 'display', depth: 0, macroCtx });
  return { displayText: cleaned.trim() || body || text, ...(thinking ? { thinking } : {}) };
}
