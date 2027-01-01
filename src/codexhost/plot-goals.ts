import { createHash } from 'node:crypto';
import { extractPromotedLoreCodes, extractRecalledChronicleCodes, parsePlotPlanOutput,
  type ParsedPlotPlanOutput } from '../core/plot-planner.js';
import { stripThinkingBlocks } from '../core/table-db-engine.js';
import { openingTemplate } from './paired-history.js';

// QRF's optional goal mode: long, mid and short term goals kept across turns. Planning runs only when
// they are due, and the turns in between are written straight from the ledger.

export type PlotGoalsConfig = { enabled: boolean; minInterval: number; stallFloors: number };
export type PlotGoalSet = { long: string; mid: string; short: string; next: string };
/**
 * `floor` is how many floors existed when the goals were set and `prefix` what they said, so switching a
 * draft, rolling back or editing makes a record lapse or return by itself. `next` is the floor count the
 * following plan is due at.
 */
export type PlotGoalRecord = {
  floor: number; prefix: string; goals: PlotGoalSet; shortSince: number; next: number;
  source: 'plan' | 'user'; at: number;
};
export type PlotGoalAttempt = { floor: number; prefix: string };

type GoalFloor = { input: string; text: string; userOnly?: true };
type GoalStory = {
  plotPlannerConfig: { enabled: boolean }; plotGoalsConfig: PlotGoalsConfig;
  plotGoals?: PlotGoalRecord[]; plotGoalsAttempt?: PlotGoalAttempt;
  greetingIndex: number; card: { firstMessage: string; alternateGreetings?: string[] }; floors: GoalFloor[];
};

export const DEFAULT_PLOT_GOALS_CONFIG: PlotGoalsConfig = { enabled: false, minInterval: 5, stallFloors: 20 };
const MAX_INTERVAL = 60, MAX_STALL = 200, MAX_RECORDS = 8, MAX_FIELD = 500;
const GOAL_KEYS = ['long', 'mid', 'short', 'next'] as const;
const GOAL_LABELS: Record<keyof PlotGoalSet, string> = { long: '长期目标', mid: '中期目标', short: '短期目标', next: '下一步' };

type Fields = Record<string, unknown>;
const record = (v: unknown): Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const within = (v: unknown, min: number, max: number, fallback: number) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? v as number : fallback;
// Cut by code points. The slice first keeps a huge model reply from being spread into an array.
const clip = (text: string) => [...text.trim().slice(0, MAX_FIELD * 2)].slice(0, MAX_FIELD).join('').trim();
const goalSet = (value: Fields) => Object.fromEntries(GOAL_KEYS.map(key =>
  [key, typeof value[key] === 'string' ? clip(value[key] as string) : ''])) as PlotGoalSet;
const hasGoals = (goals: PlotGoalSet) => GOAL_KEYS.some(key => goals[key]);

export const goalsActive = (s: Pick<GoalStory, 'plotPlannerConfig' | 'plotGoalsConfig'>) =>
  s.plotPlannerConfig.enabled && s.plotGoalsConfig.enabled;

export function normalizeGoalsConfig(raw: unknown): PlotGoalsConfig {
  const value = record(raw);
  return { enabled: value.enabled === true,
    minInterval: within(value.minInterval, 1, MAX_INTERVAL, DEFAULT_PLOT_GOALS_CONFIG.minInterval),
    stallFloors: within(value.stallFloors, 0, MAX_STALL, DEFAULT_PLOT_GOALS_CONFIG.stallFloors) };
}

/** A partial update. Anything normalizing would change is refused rather than clamped. */
export function patchGoalsConfig(current: PlotGoalsConfig, patch: unknown): PlotGoalsConfig {
  const invalid = () => Error(`跨轮目标设置无效：最小刷新间隔 1–${MAX_INTERVAL} 楼，停滞提醒 0–${MAX_STALL} 楼。`);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid();
  const next = normalizeGoalsConfig({ ...current, ...patch });
  for (const [key, value] of Object.entries(patch))
    if (!Object.hasOwn(current, key) || next[key as keyof PlotGoalsConfig] !== value) throw invalid();
  return next;
}

function readRecord(value: unknown): PlotGoalRecord | undefined {
  const { floor, prefix, goals, shortSince, next, source, at } = record(value);
  if (!isCount(floor) || !isDigest(prefix) || !isCount(shortSince) || !isCount(next) ||
      (source !== 'plan' && source !== 'user') || !Number.isFinite(at) ||
      !GOAL_KEYS.every(key => typeof record(goals)[key] === 'string')) return;
  return { floor, prefix, goals: goalSet(record(goals)), shortSince, next, source, at: at as number };
}

// Returns no key at all for a missing or damaged ledger: it is dropped, the story still opens.
export function storedGoals(goals: unknown, attempt?: unknown): Pick<GoalStory, 'plotGoals' | 'plotGoalsAttempt'> {
  const records = Array.isArray(goals) && goals.length && goals.length <= MAX_RECORDS ? goals.map(readRecord) : [];
  const { floor, prefix } = record(attempt);
  return {
    ...(records.length && records.every(Boolean) && { plotGoals: records as PlotGoalRecord[] }),
    ...(isCount(floor) && isDigest(prefix) && { plotGoalsAttempt: { floor, prefix } }),
  };
}

// Content only, so an exported and restored story still matches. One pass serves every wanted prefix.
function fingerprints(s: GoalStory, floors: GoalFloor[], wanted: Set<number>) {
  const hash = createHash('sha256').update(JSON.stringify([s.greetingIndex, openingTemplate(s.card, s.greetingIndex)]));
  const result = new Map<number, string>();
  const take = (count: number) => { if (wanted.has(count)) result.set(count, hash.copy().digest('hex')); };
  take(0);
  for (let i = 0; i < floors.length; i++) {
    const { input = '', text = '', userOnly } = floors[i];
    // Lengths keep the field boundaries unambiguous without escaping every floor's text.
    hash.update(`${input.length}:${text.length}:${userOnly ? 1 : 0};`).update(input).update(text);
    take(i + 1);
  }
  return result;
}

const normalizeGoal = (text: string) => text.toLowerCase()
  .replace(/[\s\u3000.,，。;；:：!！?？、'"“”‘’()（）[\]【】<>《》\-—_·~～]+/g, '');

/** Where the ledger stands for these floors: the newest record that still matches them, and what is due. */
export function goalState(s: GoalStory, floors: GoalFloor[] = s.floors) {
  const count = floors.length;
  const usable = (s.plotGoals ?? []).filter(item => item.floor <= count);
  const prints = fingerprints(s, floors, new Set([count, ...usable.map(item => item.floor)]));
  const prefix = prints.get(count)!;
  const current = [...usable].reverse().find(item => prints.get(item.floor) === item.prefix);
  const age = current?.goals.short ? count - current.shortSince : 0;
  const { stallFloors } = s.plotGoalsConfig;
  return { floor: count, prefix, record: current, age,
    stalled: stallFloors > 0 && !!current?.goals.short && age >= stallFloors,
    due: s.plotGoalsAttempt?.prefix !== prefix && (!current || count >= current.next) };
}

// Each poll builds a view. A saved story is replaced rather than edited, so the object itself is the key.
const infos = new WeakMap<GoalStory, ReturnType<typeof readInfo>>();

function readInfo(s: GoalStory) {
  const config = s.plotGoalsConfig;
  if (!goalsActive(s)) return { config, due: false, stalled: false, age: 0 };
  const { record: current, due, stalled, age } = goalState(s);
  return { config, due, stalled, age, ...(current && hasGoals(current.goals) && {
    current: { ...current.goals, floor: current.floor, refreshAt: current.next, source: current.source } }) };
}

/** For the reader: no history and no fingerprints. */
export function plotGoalsInfo(s: GoalStory) {
  let info = infos.get(s);
  if (!info) infos.set(s, info = readInfo(s));
  return info;
}

/**
 * The ledger with a record for the present floors added. A record for the same floors could never be
 * chosen again, so it makes way, and the slots keep the history a rollback can still reach.
 */
function withGoals(s: GoalStory, { floor, prefix, record: previous }: ReturnType<typeof goalState>,
  goals: PlotGoalSet, source: 'plan' | 'user', next: number): PlotGoalRecord[] {
  const repeated = !!goals.short && !!previous && normalizeGoal(goals.short) === normalizeGoal(previous.goals.short);
  const added = { floor, prefix, goals, shortSince: repeated ? previous.shortSince : floor, next, source, at: Date.now() };
  return [...(s.plotGoals ?? []).filter(item => item.prefix !== prefix), added].slice(-MAX_RECORDS);
}

/** A finished plan. Fields the model left out keep what the ledger already had. */
export function plannedGoals(s: GoalStory, state: ReturnType<typeof goalState>, goals: Partial<PlotGoalSet>,
  nextRefresh?: number) {
  const { floor, record: previous } = state;
  const { minInterval } = s.plotGoalsConfig;
  const gap = Math.max(minInterval, Math.min(MAX_INTERVAL, nextRefresh ?? minInterval));
  return withGoals(s, state, goalSet({ ...previous?.goals, ...goals }), 'plan', floor + gap);
}

/** The reader's own edit keeps a plan that is still ahead. Clearing leaves an empty record that is due. */
export function editedGoals(s: GoalStory, input: unknown) {
  const raw = record(input);
  if (!GOAL_KEYS.every(key => typeof raw[key] === 'string')) throw Error('剧情目标无效。');
  const goals = goalSet(raw);
  const state = goalState(s), { floor, record: previous } = state;
  const next = !hasGoals(goals) ? floor
    : previous && hasGoals(previous.goals) && previous.next > floor ? previous.next : floor + s.plotGoalsConfig.minInterval;
  return withGoals(s, state, goals, 'user', next);
}

const goalLines = (goals: PlotGoalSet) => GOAL_KEYS.filter(key => goals[key]).map(key => `${GOAL_LABELS[key]}: ${goals[key]}`);

/** What the writer is told each turn, chosen by the floors it continues from. */
export function writerGoals(s: GoalStory, floors: GoalFloor[]) {
  const goals = goalState(s, floors).record?.goals;
  return goals && hasGoals(goals) ? ['【剧情目标】', ...goalLines(goals),
    '（以上只作方向，随剧情逐步推进；正文里不要提及这些目标，也不要替玩家做决定。）'].join('\n') : '';
}

/** What goal mode adds to the planner's task. A custom prompt stays the system message. */
export function directorPrompt(s: GoalStory & { plotPlannerConfig: { customPrompt: string } },
  { recall, earlier }: { recall: boolean; earlier?: string }) {
  const { minInterval, stallFloors } = s.plotGoalsConfig;
  const { record: current, stalled, age } = goalState(s);
  const format = [
    '输出规范（只输出一个 `<director>...</director>` 块；块内每项一行「键: 值」，每项不超过 500 字，块外不要写解释）：',
    '阶段: 继续中期 | 切换中期 | 收束长期（三选一）',
    '长期目标: 本卷或最终要达成的局面（未到收束阶段保持稳定，不轻易改）',
    '中期目标: 当前阶段（通常 3–10 楼）要达成的目标',
    '短期目标: 接下来 1–3 楼要达成的具体目标',
    '下一步: 本轮之后谁做什么、局面怎么变（具体到人和动作）',
    '本轮推进: 写手本轮正文要实现的推进（1–2 句，局面层面的变化）',
    '伏笔: 埋 <新伏笔> / 收 <已有伏笔>（无则留空）',
    '禁则: 本轮不能发生的 1–2 条（如提前兑现长期目标、违背设定）',
    `下次刷新: K（可选；${minInterval}–${MAX_INTERVAL} 的整数，表示再写 K 楼后重新规划）`,
    '规则: 不替玩家做决定，不代写玩家的行动和台词；目标要顺着玩家的选择调整。出现【停滞提醒】时改写短期目标，不要原样重复。',
    ...(recall ? ['如需回溯纪要里的某段完整历史，可在块外附 `<recall>AM0001, AM0003</recall>`（1–4 个编码）。'] : []),
  ].join('\n');
  const closing = '请输出本轮 `<director>...</director>` 块（及必要时的 `<recall>...</recall>`）：';
  return {
    systemPrompt: '你是互动小说的剧情导演（QRF 跨轮目标模式）。你在正文写手落笔之前运行，不写正文。' +
      '职责是维护一份跨轮的剧情目标账本，并给出本轮指令，让剧情持续朝目标推进。\n' + format,
    sections: [
      ['【当前目标账本】', ...(current && hasGoals(current.goals) ? goalLines(current.goals)
        : ['（尚未建立：请先立下长期、中期和短期目标。）'])].join('\n'),
      ...(stalled ? [`【停滞提醒】\n短期目标「${current!.goals.short}」已经 ${age} 楼没有改写（提醒阈值 ${stallFloors} 楼）。` +
        '本轮请把它推进为更具体的下一步，或收束后换一个新的短期目标，不要原样重复。'] : []),
      ...(earlier ? ['【较早剧情】\n' + earlier] : []),
    ],
    closing: s.plotPlannerConfig.customPrompt.trim()
      ? `请按下面的格式输出，格式要求以这里为准。\n${format}\n\n${closing}` : closing,
  };
}

// Tags are matched without crossing another `<`, and paired in one pass: a reply full of unfinished
// tags must not cost quadratic time inside the Host's request deadline.
const DIRECTOR_TAG_RE = /<\s*(?:(\/)\s*)?director\b[^<>]*>/gi;

// The last block, since a format example or a rehearsed one comes before the answer. A reply cut off
// before its closing tag still counts.
function directorBlock(text: string) {
  let open = -1, block: string | undefined;
  for (const tag of text.matchAll(DIRECTOR_TAG_RE)) {
    if (!tag[1]) {
      if (open < 0) open = tag.index + tag[0].length;
    } else if (open >= 0) {
      block = text.slice(open, tag.index);
      open = -1;
    }
  }
  return block ?? (open >= 0 ? text.slice(open) : undefined);
}
const FIELD_RE = /^[\s\-*•#>]*(?:【\s*)?(长期目标|中期目标|短期目标|下一步行动|下一步|本轮推进|下次刷新间隔|下次间隔|下次刷新|阶段|长期|中期|短期|推进|指令|伏笔|禁则)(?:\s*】\s*[:：]?|\s*[:：])(.*)$/;
const FIELD_NAMES: Record<string, string> = {
  长期: '长期目标', 中期: '中期目标', 短期: '短期目标', 下一步行动: '下一步', 推进: '本轮推进', 指令: '本轮推进',
  下次刷新间隔: '下次刷新', 下次间隔: '下次刷新',
};

// One "key: value" per line; other lines continue the field above them.
function readFields(block: string) {
  const fields = new Map<string, string[]>();
  let open: string[] | undefined;
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.replace(/\*\*/g, '').trim();
    const match = FIELD_RE.exec(line);
    if (match) {
      const key = FIELD_NAMES[match[1]] ?? match[1];
      open = fields.get(key);
      if (!open) fields.set(key, open = []);
      open.push(match[2].trim());
    } else if (line) open?.push(line);
  }
  return (key: string) => clip((fields.get(key) ?? []).filter(Boolean).join('\n'));
}

export type ParsedDirectorOutput = ParsedPlotPlanOutput & { goals?: Partial<PlotGoalSet>; nextRefresh?: number };

/**
 * The goal ledger and this turn's directive from a `<director>` block. Without one the reply is read as an
 * ordinary plan (`<plot>` or bare text) and the ledger stays as it is.
 */
export function parseDirectorOutput(raw: string, enableRecall: boolean): ParsedDirectorOutput {
  const cleaned = stripThinkingBlocks(raw);
  const block = directorBlock(cleaned);
  if (block === undefined) return parsePlotPlanOutput(raw, enableRecall);
  const body = block.replace(/<\s*(recall|lore)\b[^<>]*>[^<]*<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(?:recall|lore)\b[^<>]*>[^\n<]*/gi, '')
    .replace(/<\s*(?:\/\s*)?(?:director|plot|recall|lore)\b[^<>]*>/gi, '');
  const field = readFields(body);
  const goals = Object.fromEntries(GOAL_KEYS.map(key => [key, field(GOAL_LABELS[key])]).filter(([, text]) => text));
  const directive = (pairs: [string, string][]) => pairs.filter(([, text]) => text)
    .map(([label, text]) => `【${label}】${text}`).join('\n');
  const named = (label: string): [string, string] => [label, field(label)];
  const recognised = ['阶段', ...Object.values(GOAL_LABELS), '本轮推进', '伏笔', '禁则', '下次刷新'].some(key => field(key));
  const refresh = /\d+/.exec(field('下次刷新'))?.[0];
  return {
    planText: directive(['本轮推进', '伏笔', '禁则'].map(named)) || directive(['短期目标', '下一步'].map(named)) ||
      (recognised ? '' : body.trim()),
    recalledCodes: enableRecall ? extractRecalledChronicleCodes(cleaned) : [],
    promotedLoreCodes: extractPromotedLoreCodes(cleaned),
    ...(Object.keys(goals).length && { goals }),
    ...(refresh && { nextRefresh: Number(refresh) }),
  };
}
