import { randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createDefaultSensitiveWordFilterConfig, resolveSensitiveWordFilterConfig } from '../core/bopomofo-filter.js';
import { createDefaultPromptPaddingConfig, resolvePromptPaddingConfig } from '../core/prompt-padding.js';
import type { CharacterCard, Lorebook, Preset, RegexScript, TavernHelperScript, SensitiveWordFilterConfig, PromptPaddingConfig } from '../core/types.js';
import { extractCardAnalyzerConfig, type NormalizedCardAnalyzerConfig } from '../core/analyzer-config.js';
import { DEFAULT_TABLE_DATABASE_CONFIG, DEFAULT_PLOT_PLANNER_CONFIG, resolveTableDatabaseConfig, resolvePlotPlannerConfig,
  type MemoryLongTermMode, type TableDatabaseConfig, type PlotPlannerConfig, type PendingPlotPlan } from '../core/table-db-types.js';
import { withHelperScriptIds } from '../core/helper-scripts.js';
import { DEFAULT_EXTERNAL_API, normalizeExternalApi, type BackgroundExecutor, type ExternalApiSettings } from './external-api.js';
import { ROLE_SLUG, SUBAGENT_TIERS, type SubagentTier } from './roles.js';
import { IMAGE_ID } from './images.js';
import { helperAccessOf, imageHostsOf, plainVariables, type HelperAccess, type HelperVariableStore } from './helper-host.js';
import { parsePairedHistory, type PairedHistory } from './paired-history.js';
import { DEFAULT_PLOT_GOALS_CONFIG, normalizeGoalsConfig, storedGoals,
  type PlotGoalAttempt, type PlotGoalRecord, type PlotGoalsConfig } from './plot-goals.js';

/** Engines that run as CodexHost threads: they can be bound, direct a story or take delegated work. */
export const THREAD_HARNESSES = ['claude-code', 'antigravity', 'codex'] as const;
export type ThreadHarness = typeof THREAD_HARNESSES[number];
/** v0.11: the Gemini App's Task mode, woken by the director and handing its text back over a local MCP. */
export const GEMINI_APP = 'gemini-app' as const;
/** v0.11.1: the shared OpenAI-compatible external API, called by the backend itself; no director, no thread. */
export const EXTERNAL_API = 'external-api' as const;
/** Every engine a floor can be written by. */
export const harnesses = [...THREAD_HARNESSES, GEMINI_APP, EXTERNAL_API] as const;
export type Harness = typeof harnesses[number];
export const isThreadHarness = (h: unknown): h is ThreadHarness => THREAD_HARNESSES.includes(h as ThreadHarness);
export type DirectorMode = 'thread' | 'subagent';
export const THREAD_ID = /^[a-zA-Z0-9][\w-]{0,127}$/;
export const MODEL_OPTION = /^[a-zA-Z0-9._:~-]{1,96}$/;
export type WriterConfig = { model?: string; thinking?: string };
export type DirectorBinding = WriterConfig & { thread: string; harness: ThreadHarness; createdAt: number };
type WriterMetadata = WriterConfig & { writerRole?: string; writerThread?: string;
  /** model and thinking were read back from the writer's session; requested* is what was asked, where that differs. */
  modelVerified?: true; requestedModel?: string; requestedThinking?: string };
export type Pending = WriterMetadata & {
  /** external: the backend's own call to the external API, kept in memory only. */
  dispatchKind?: 'direct' | 'director' | 'external'; stage?: 'dispatching' | 'writing';
  directorMode?: DirectorMode; outputFile?: string;
  directorThread?: string; directorTurnId?: string; directorHarness?: Harness;
  writerTurnId?: string; writerTaskName?: string; handoffFile?: string;
  mode?: 'append' | 'regenerate';
  key: string; harness: Harness; thread: string; input: string;
  turnId?: string; stopping?: boolean; startedAt?: number; matchedLoreCount?: number;
  blockedReason?: 'approval';
  /** The name the prompt used for this input. A persona can be renamed while the turn runs. */
  player?: string;
};
export type Draft = WriterMetadata & {
  dispatchKind?: Pending['dispatchKind'];
  key: string; mode: 'append' | 'regenerate'; harness: Harness;
  thread: string; turnId: string; input: string;
  rawText: string; proseText: string; reason: string;
  matchedLoreCount?: number; durationMs?: number; player?: string;
};
export type Candidate = WriterMetadata & {
  harness: Harness; text: string; state: Record<string, unknown>;
  memorySummary?: string; matchedLoreCount?: number; durationMs?: number;
  /** Reasoning kept apart from the text, as SillyTavern does. It is shown but never sent in a prompt. */
  reasoning?: string;
  /** Came from an imported chat, so no harness wrote it; harness only keeps the type total. */
  imported?: true;
  /** An illustration of this candidate's text (an image id). */
  image?: string;
  /** Left out of everything writers and planners are told. Each draft of a floor has its own mark. */
  hidden?: true;
};
// player: the name the input was written under. Older floors lack it and fall back to the story's,
// so it is written into them (keepSignatures) before that name changes.
export type Floor = Pick<Pending, 'key' | 'thread' | 'input' | 'turnId' | 'startedAt'> & Candidate & {
  /** A standalone player message. An empty assistant reply is a separate, valid case. */
  userOnly?: true;
  /** Without a snapshot of its own, a player-only floor follows the preceding active reply. */
  userState?: true;
  /** Stable across regenerated floor keys. The active index distinguishes identical drafts. */
  replyGroup?: string;
  candidates?: Candidate[]; activeCandidate?: number; player?: string;
};

export const floorMessages = (f: Floor) => f.userOnly ? 1 : 1 + Number(!!f.input);

export function floorParts(f: Floor) {
  return [
    ...(f.input || f.userOnly ? [{ role: 'user' as const, content: f.input }] : []),
    ...(f.userOnly ? [] : [{ role: 'assistant' as const, content: f.text }]),
  ];
}

export function writerMetadata({ model, thinking, writerRole, writerThread, modelVerified, requestedModel,
  requestedThinking }: WriterMetadata): WriterMetadata {
  return {
    ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }),
    ...(writerRole === undefined ? {} : { writerRole }), ...(writerThread === undefined ? {} : { writerThread }),
    ...(modelVerified ? { modelVerified } : {}), ...(requestedModel === undefined ? {} : { requestedModel }),
    ...(requestedThinking === undefined ? {} : { requestedThinking }),
  };
}

// Keep single-candidate floors compact on disk, including archives from earlier versions.
function sourceOf({ reasoning, imported, image, hidden }: Candidate): Pick<Candidate, 'reasoning' | 'imported' | 'image' | 'hidden'> {
  return { ...(reasoning === undefined ? {} : { reasoning }), ...(imported ? { imported } : {}),
    ...(image === undefined ? {} : { image }), ...(hidden ? { hidden } : {}) };
}

export function signFloors(floors: Floor[], name: string): Floor[] {
  return floors.map(f => (f.input || f.userOnly) && !f.player ? { ...f, player: name } : f);
}

/** When the story's name changes, what was written under the old one keeps it, in the same save. */
export function keepSignatures(before: Story, next: Story): Story {
  const name = before.player;
  if (!name || next.player === name) return next;
  // A turn or draft from before names were kept on them would commit under the new name.
  return { ...next, floors: signFloors(next.floors, name),
    ...(next.pending && !next.pending.player && { pending: { ...next.pending, player: name } }),
    ...(next.draft && !next.draft.player && { draft: { ...next.draft, player: name } }) };
}

export function candidatesOf(floor: Floor): Candidate[] {
  if (floor.userOnly) return [];
  if (floor.candidates?.length) return floor.candidates;
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = floor;
  return [{ harness, text, state, memorySummary, matchedLoreCount, durationMs, ...sourceOf(floor),
    ...writerMetadata(floor) }];
}

export function activateCandidate(floor: Floor, candidates: Candidate[], index: number): Floor {
  const { model, thinking, writerRole, writerThread, modelVerified, requestedModel, requestedThinking,
    reasoning, imported, image, hidden, ...base } = floor;
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = candidates[index];
  return { ...base, candidates, activeCandidate: index, harness, text, state,
    memorySummary, matchedLoreCount, durationMs, ...sourceOf(candidates[index]), ...writerMetadata(candidates[index]) };
}

/** Marks or clears the shown draft, or a player-only floor. Other drafts keep their own mark. */
export function withHidden(floor: Floor, hidden: boolean): Floor {
  const mark = <T extends { hidden?: true }>({ hidden: _, ...rest }: T) =>
    (hidden ? { ...rest, hidden: true as const } : rest) as T;
  if (floor.userOnly || !floor.candidates?.length) return mark(floor);
  const index = floor.activeCandidate ?? 0;
  return activateCandidate(floor, floor.candidates.map((c, i) => i === index ? mark(c) : c), index);
}
export type Role = 'system' | 'user' | 'assistant';
export type DepthPrompt = { prompt: string; depth: number; role: Role };
export type Card = Pick<CharacterCard, 'name' | 'description' | 'personality' | 'scenario' |
  'firstMessage' | 'alternateGreetings' | 'systemPrompt' | 'postHistoryInstructions' |
  'messageExample' | 'embeddedLorebook' | 'regexScripts' | 'tavernHelperVariables'> & {
    analyzerConfig?: NormalizedCardAnalyzerConfig;
    tavernHelperScripts?: TavernHelperScript[];
    /** The character's note (SillyTavern card extension depth_prompt). */
    depthPrompt?: DepthPrompt;
    /** The character's avatar (an image id): the card PNG itself, an upload or a generated one. */
    avatarImage?: string;
    tags?: string[];
    importedAt?: string;
  };

// SillyTavern writes { prompt, depth, role } with depth 4 and role system by default.
export function depthPromptOf(raw: unknown): DepthPrompt | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { prompt, depth, role } = raw as Record<string, unknown>;
  if (typeof prompt !== 'string' || !prompt.trim()) return undefined;
  return { prompt, depth: Number.isInteger(depth) && (depth as number) >= 0 && (depth as number) <= 999 ? depth as number : 4,
    role: role === 'user' || role === 'assistant' ? role : 'system' };
}

export type HostAnalyzerSettings = { enabled: boolean; activePresetId: string; autoTrigger: boolean };
export type BackgroundJobKind = 'table_fill' | 'qrf_plan' | 'ruby_analyze' | 'image_gen' | 'helper_gen';
export type ImageTarget = { kind: 'card' } | { kind: 'persona'; personaId: string } |
  { kind: 'floor'; floorKey: string; candidate: number };
export type BackgroundJob = {
  executor?: BackgroundExecutor;
  key: string; kind: BackgroundJobKind; label: string; stage: 'dispatching' | 'writing';
  // harness is the worker's; directorHarness is set only when the director runs elsewhere (images).
  directorMode: DirectorMode; harness: Harness; directorHarness?: Harness; directorThread: string; directorTurnId?: string;
  writerThread?: string; writerTurnId?: string; writerTaskName?: string; handoffFile?: string; outputFile?: string;
  startedAt: number; stopping?: boolean; blockedReason?: 'approval'; targetOrdinal?: number; sheetUids?: string[];
  inputHash?: string; loreIndexDigest?: string; taskId?: number; presetId?: string;
  /** A goal-mode plan: the floors it was planned from. */
  goalsPrefix?: string;
  /** An image job: what the picture is for, and the inbox name its agent was told to write. */
  imageTarget?: ImageTarget; imageBase?: string;
  /** A Tavern Helper generate() call: the script's own request id, echoed back with the result. */
  helperRequest?: string;
  /** Only the digest is visible to other readers. Older jobs have no claim. */
  helperClaimHash?: string;
};

export type Story = {
  dispatchMode: 'director' | 'direct'; writerRole: string;
  directorMode: DirectorMode; subagentTier: SubagentTier;
  writerModels: Partial<Record<Harness, WriterConfig>>;
  cardId: string; playthroughName: string; preferredHarness: Harness | null;
  memoryLongTermMode: MemoryLongTermMode;
  tableDbConfig: TableDatabaseConfig;
  plotPlannerConfig: PlotPlannerConfig;
  analyzerSettings: HostAnalyzerSettings;
  customAnalyzerConfig?: NormalizedCardAnalyzerConfig;
  pendingPlotPlan?: PendingPlotPlan;
  /** QRF goal mode: its settings, the ledger, and the floors a plan was last asked for. */
  plotGoalsConfig: PlotGoalsConfig;
  plotGoals?: PlotGoalRecord[];
  plotGoalsAttempt?: PlotGoalAttempt;
  backgroundExecutor: BackgroundExecutor;
  backgroundJob?: BackgroundJob;
  memoryEnabled: boolean; recentFullFloors: number;
  sensitiveFilterConfig: SensitiveWordFilterConfig;
  promptPaddingConfig: PromptPaddingConfig;
  chatVariables: Record<string, string>;
  ejsEnabled: boolean; richDisplayEnabled: boolean; richBridgeEnabled: boolean;
  imageHosts?: string[];
  /** What the Tavern Helper may do beyond the reviewed bridge. Absent means every switch is off. */
  helperAccess?: HelperAccess;
  /** Chat variables a helper stored as JSON (objects, numbers, booleans) rather than text. */
  helperJsonKeys?: string[];
  /** Message-scope helper variables, by message: 'opening', or a floor key with ':u' or ':a'. */
  helperMessageVars?: Record<string, Record<string, unknown>>;
  /** The library worldbook a helper made or bound as this chat's own (SillyTavern's chat lorebook). */
  helperChatLorebookId?: string;
  id: string; revision: number; card: Card; player: string; floors: Floor[];
  bindings: Partial<Record<ThreadHarness, { thread: string; cursor: string }>>;
  pending?: Pending;
  draft?: Draft;
  greetingIndex: number; presetId: string | null; lorebookIds: string[];
  embeddedLorebookEnabled: boolean; personaId: string | null;
  authorsNote: string; authorsNoteEnabled: boolean; initState: Record<string, unknown>;
  /** null keeps the note beside this turn's action; a number injects it at that depth like SillyTavern. */
  authorsNoteDepth: number | null; authorsNoteRole: Role;
  /** Insert the note every this many turns; 0 never inserts it. */
  authorsNoteInterval: number;
  /** Recent floors sent in full when the memory summary is off (SillyTavern's context depth). */
  historyFloors: number;
  /** With memory on, at most this many older floors go in as summaries; 0 sends none. */
  summaryFloors: number;
  /** About how many characters each floor's memory summary should run. */
  summaryLength: number;
  /** Extra requirements for the memory summary, added after the built-in contract. */
  summaryPrompt: string;
  /** Ask for the memory summary only as the selected preset does, instead of the built-in contract. */
  presetSummary: boolean;
  /** Tell older floors through the chapter summaries an imported chat brought, where they still match. */
  layeredSummary: boolean;
  pairedHistory?: PairedHistory;
  /** World info: let triggered entries trigger others, and match keys as whole words. */
  loreRecursion: boolean; loreWholeWords: boolean;
  /** Custom tags no regex consumed: folded, shown as written, or removed from the reader. */
  unknownTagMode: UnknownTagMode;
};

export type UnknownTagMode = 'fold' | 'keep' | 'hide';
export const UNKNOWN_TAG_MODES: readonly UnknownTagMode[] = ['fold', 'keep', 'hide'];
export const CONTEXT_LIMITS = {
  historyFloors: [1, 100], summaryFloors: [0, 200], summaryLength: [50, 1000],
} as const;
export const SUMMARY_PROMPT_BYTES = 4 * 1024;
const clampInt = (value: unknown, [min, max]: readonly [number, number], fallback: number) =>
  Number.isInteger(value) ? Math.max(min, Math.min(max, value as number)) : fallback;

export type Persona = { id: string; name: string; description: string; avatar?: string };
export const IMAGE_HARNESSES = ['antigravity', 'codex'] as const;
/** Image agents: a light model on a harness with a built-in image tool, plus a house style. */
export type ImageSettings = { harness: typeof IMAGE_HARNESSES[number]; model?: string; thinking?: string; style: string };
export const IMAGE_DEFAULTS = {
  antigravity: { model: 'gemini-4-carbon', thinking: 'low' }, codex: { model: 'gpt-6-luna' },
} as const;
export function normalizeImageSettings(raw: unknown): ImageSettings {
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const harness = IMAGE_HARNESSES.includes(v.harness as ImageSettings['harness'])
    ? v.harness as ImageSettings['harness'] : 'antigravity';
  const option = (x: unknown) => typeof x === 'string' && MODEL_OPTION.test(x) ? x : undefined;
  const style = typeof v.style === 'string' ? [...v.style.trim()].slice(0, 300).join('') : '';
  const model = option(v.model), thinking = option(v.thinking);
  return { harness, ...(model && { model }), ...(thinking && { thinking }), style };
}
export type Library = {
  favoriteCardIds?: string[];
  imageGen: ImageSettings;
  externalApi: ExternalApiSettings;
  helperScripts: (TavernHelperScript & { id: string })[];
  /** Helper variables that outlive one story: global, per character card, per script and per extension. */
  helperVariables?: HelperVariableStore;
  director?: DirectorBinding;
  presets: Preset[];
  lorebooks: Lorebook[];
  /** Worldbooks active in every story (SillyTavern's global world info). */
  globalLorebookIds?: string[];
  personas: Persona[];
  activePersonaId: string;
  /** cardId → the persona a new blank or imported playthrough of that card starts with. */
  cardPersonas?: Record<string, string>;
  regexScripts: (RegexScript & { id: string })[];
  // v0.9.2: what a new story starts with, and the models used where a story has chosen none.
  newStoryDefaults: NewStoryDefaults;
  writerDefaults: Partial<Record<ThreadHarness, WriterConfig>>;
  directorDefault?: WriterConfig & { harness: ThreadHarness };
  // v0.9.3: the model background jobs (planning, tables, archive analysis) run on, per director harness.
  backgroundModels: Partial<Record<ThreadHarness, WriterConfig>>;
  /** The native subagent tier for background jobs when the director runs on Antigravity. */
  backgroundTier?: SubagentTier;
  /** Dispatch writers with --watch false, so the director is not woken again when one finishes. */
  skipWriterNotice?: true;
};

/** Built-in background model where the director's own model is not used. Other harnesses reuse the director's. */
export const BACKGROUND_DEFAULTS: Partial<Record<ThreadHarness, WriterConfig>> = {
  antigravity: { model: 'gemini-4-carbon', thinking: 'low' },
};
export const BACKGROUND_TIER_DEFAULT: SubagentTier = 'flash';
export function normalizeBackgroundTier(raw: unknown): SubagentTier | undefined {
  return SUBAGENT_TIERS.includes(raw as SubagentTier) ? raw as SubagentTier : undefined;
}

// The per-story settings that can also be set once for every new story.
export const STORY_DEFAULT_KEYS = [
  'dispatchMode', 'writerRole', 'memoryEnabled', 'recentFullFloors', 'historyFloors', 'summaryFloors',
  'summaryLength', 'summaryPrompt', 'presetSummary', 'layeredSummary', 'loreRecursion', 'loreWholeWords', 'unknownTagMode', 'richDisplayEnabled',
  'ejsEnabled', 'authorsNoteDepth', 'authorsNoteRole', 'authorsNoteInterval',
] as const;
export type StoryDefaultKey = typeof STORY_DEFAULT_KEYS[number];
export type NewStoryDefaults = Partial<Pick<Story, StoryDefaultKey>>;

const intIn = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const isBool = (v: unknown) => typeof v === 'boolean';
const STORY_DEFAULT_CHECKS: Record<StoryDefaultKey, (v: unknown) => boolean> = {
  dispatchMode: v => v === 'director' || v === 'direct',
  writerRole: v => typeof v === 'string' && ROLE_SLUG.test(v),
  memoryEnabled: isBool,
  recentFullFloors: v => intIn(v, 1, 50),
  historyFloors: v => intIn(v, ...CONTEXT_LIMITS.historyFloors),
  summaryFloors: v => intIn(v, ...CONTEXT_LIMITS.summaryFloors),
  summaryLength: v => intIn(v, ...CONTEXT_LIMITS.summaryLength),
  summaryPrompt: v => typeof v === 'string' && Buffer.byteLength(v) <= SUMMARY_PROMPT_BYTES,
  presetSummary: isBool,
  layeredSummary: isBool,
  loreRecursion: isBool,
  loreWholeWords: isBool,
  unknownTagMode: v => UNKNOWN_TAG_MODES.includes(v as UnknownTagMode),
  richDisplayEnabled: isBool,
  ejsEnabled: isBool,
  authorsNoteDepth: v => v === null || intIn(v, 0, 99),
  authorsNoteRole: v => v === 'system' || v === 'user' || v === 'assistant',
  authorsNoteInterval: v => intIn(v, 0, 99),
};

// Keeps only known keys with valid values, so a hand-edited archive can't slip anything else into a new story.
export function normalizeStoryDefaults(raw: unknown): NewStoryDefaults {
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: Record<string, unknown> = {};
  for (const key of STORY_DEFAULT_KEYS) if (key in v && STORY_DEFAULT_CHECKS[key](v[key])) out[key] = v[key];
  return out as NewStoryDefaults;
}

const modelConfig = (raw: unknown): WriterConfig | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { model, thinking } = raw as Record<string, unknown>;
  const ok = (x: unknown) => typeof x === 'string' && MODEL_OPTION.test(x);
  return { ...(ok(model) && { model: model as string }), ...(ok(thinking) && { thinking: thinking as string }) };
};

export function normalizeWriterDefaults(raw: unknown): Partial<Record<ThreadHarness, WriterConfig>> {
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: Partial<Record<ThreadHarness, WriterConfig>> = {};
  for (const h of THREAD_HARNESSES) {
    const config = modelConfig(v[h]);
    if (config && (config.model || config.thinking)) out[h] = config;
  }
  return out;
}

export function normalizeDirectorDefault(raw: unknown): Library['directorDefault'] {
  const config = modelConfig(raw);
  const harness = (raw as Record<string, unknown> | undefined)?.harness;
  return config && isThreadHarness(harness) ? { harness, ...config } : undefined;
}

// A card id is data from a file, so the table is only ever read by own keys and rebuilt from entries.
export function keptBindings(raw: unknown, keep: (cardId: string, personaId: string) => boolean): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).filter(([card, persona]) => typeof persona === 'string' && keep(card, persona));
  return entries.length ? Object.fromEntries(entries) as Record<string, string> : undefined;
}
export function boundPersona(data: Library, cardId: string): Persona | undefined {
  const map = data.cardPersonas;
  return map && Object.hasOwn(map, cardId) ? data.personas.find(p => p.id === map[cardId]) : undefined;
}
export function withBinding(map: Library['cardPersonas'], cardId: string, personaId: string | null) {
  const others = Object.entries(map ?? {}).filter(([card]) => card !== cardId);
  const entries = personaId === null ? others : [...others, [cardId, personaId]];
  return entries.length ? Object.fromEntries(entries) as Record<string, string> : undefined;
}

export function writeJson(file: string, data: unknown) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readJson<T extends object>(file: string, warnings: string[], fallback: T | (() => T), valid: (value: T) => boolean): T {
  if (existsSync(file)) {
    // A filesystem read error is not evidence of corruption.
    const raw = readFileSync(file, 'utf8');
    try {
      const value = JSON.parse(raw);
      if (valid(value)) return value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const backup = file.replace(/\.json$/, '') + '.corrupt-' + Date.now() + '-' + randomUUID().slice(0, 8) + '.json';
    chmodSync(file, 0o600);
    try {
      renameSync(file, backup);
    } catch {
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      chmodSync(backup, 0o600);
    }
    warnings.push(`检测到 ${basename(file)} 损坏，已自动备份为 ${basename(backup)} 并恢复空白启动。`);
  }
  const initial = typeof fallback === 'function' ? fallback() : fallback;
  writeJson(file, initial);
  return initial;
}

export function readLibrary(file: string, warnings: string[] = []): Library {
  const library = readJson<Library>(file, warnings, {
    externalApi: { ...DEFAULT_EXTERNAL_API }, helperScripts: [], imageGen: normalizeImageSettings(undefined),
    newStoryDefaults: {}, writerDefaults: {}, backgroundModels: {},
    presets: [], lorebooks: [], regexScripts: [],
    personas: [{ id: 'default', name: '旅人', description: '' }], activePersonaId: 'default',
  }, data => !!data && Array.isArray(data.personas) && data.personas.length > 0 &&
    data.personas.every(p => typeof p?.id === 'string' && typeof p.name === 'string' && typeof p.description === 'string') &&
    [data.presets, data.lorebooks, data.regexScripts].every(list => list === undefined || Array.isArray(list)));
  library.presets ??= [];
  library.lorebooks ??= [];
  library.regexScripts ??= [];
  library.favoriteCardIds = Array.isArray(library.favoriteCardIds)
    ? [...new Set(library.favoriteCardIds.filter(id => typeof id === 'string'))] : [];
  library.helperScripts = withHelperScriptIds(Array.isArray(library.helperScripts) ? library.helperScripts : []);
  library.imageGen = normalizeImageSettings(library.imageGen);
  library.newStoryDefaults = normalizeStoryDefaults(library.newStoryDefaults);
  library.writerDefaults = normalizeWriterDefaults(library.writerDefaults);
  library.directorDefault = normalizeDirectorDefault(library.directorDefault);
  if (!library.directorDefault) delete library.directorDefault;
  library.backgroundModels = normalizeWriterDefaults(library.backgroundModels);
  library.backgroundTier = normalizeBackgroundTier(library.backgroundTier);
  if (!library.backgroundTier) delete library.backgroundTier;
  if (library.skipWriterNotice !== true) delete library.skipWriterNotice;
  for (const persona of library.personas) if (persona.avatar !== undefined && !IMAGE_ID.test(persona.avatar)) delete persona.avatar;
  try { library.externalApi = normalizeExternalApi(DEFAULT_EXTERNAL_API, library.externalApi ?? {}); }
  catch {
    library.externalApi = { ...DEFAULT_EXTERNAL_API };
    warnings.push('外部 API 设置无效，已恢复为关闭状态。');
  }
  const d = library.director;
  if (!d || typeof d.thread !== 'string' || !THREAD_ID.test(d.thread) || !isThreadHarness(d.harness) ||
      !Number.isFinite(d.createdAt) || d.createdAt < 0 ||
      [d.model, d.thinking].some(v => v !== undefined && (typeof v !== 'string' || !MODEL_OPTION.test(v)))) {
    delete library.director;
  }
  if (!library.personas.some(p => p.id === library.activePersonaId)) library.activePersonaId = library.personas[0].id;
  const personaIds = new Set(library.personas.map(p => p.id));
  library.cardPersonas = keptBindings(library.cardPersonas, (_, persona) => personaIds.has(persona));
  if (!library.cardPersonas) delete library.cardPersonas;
  return library;
}

export function storyDefaults() {
  return {
    dispatchMode: 'director' as const, writerRole: 'story-writer', writerModels: {},
    directorMode: 'thread' as const, subagentTier: 'inherit' as const,
    playthroughName: '周目 1', preferredHarness: null, memoryEnabled: false, recentFullFloors: 10,
    memoryLongTermMode: 'light_summary' as const,
    tableDbConfig: { ...DEFAULT_TABLE_DATABASE_CONFIG },
    plotPlannerConfig: { ...DEFAULT_PLOT_PLANNER_CONFIG },
    plotGoalsConfig: { ...DEFAULT_PLOT_GOALS_CONFIG },
    analyzerSettings: { enabled: false, activePresetId: '', autoTrigger: true },
    sensitiveFilterConfig: createDefaultSensitiveWordFilterConfig(),
    promptPaddingConfig: createDefaultPromptPaddingConfig(),
    chatVariables: {} as Record<string, string>,
    ejsEnabled: true, richDisplayEnabled: false, richBridgeEnabled: false, backgroundExecutor: 'director' as const,
    greetingIndex: 0, presetId: null, lorebookIds: [], embeddedLorebookEnabled: true,
    personaId: null, authorsNote: '', authorsNoteEnabled: false, initState: {},
    authorsNoteDepth: null as number | null, authorsNoteRole: 'system' as Role, authorsNoteInterval: 1,
    historyFloors: 16, summaryFloors: 40, summaryLength: 200, summaryPrompt: '', presetSummary: false,
    layeredSummary: false,
    loreRecursion: true, loreWholeWords: true, unknownTagMode: 'fold' as UnknownTagMode,
  };
}

// Returns no key at all for a missing or damaged record.
function storedHistory(raw: unknown) {
  const pairedHistory = parsePairedHistory(raw);
  return pairedHistory ? { pairedHistory } : {};
}

export function readStories(file: string, warnings: string[] = []): Story[] {
  const stories = readJson<Story[]>(file, warnings, [], Array.isArray);
  return stories.map(({ pairedHistory, plotGoals, plotGoalsAttempt, ...s }) => ({
    ...storyDefaults(), ...s, cardId: s.cardId || s.id,
    ...storedHistory(pairedHistory),
    ...storedGoals(plotGoals, plotGoalsAttempt),
    plotGoalsConfig: normalizeGoalsConfig(s.plotGoalsConfig),
    backgroundExecutor: s.backgroundExecutor === 'external_api' ? 'external_api' : 'director',
    richDisplayEnabled: s.richDisplayEnabled === true, richBridgeEnabled: s.richBridgeEnabled === true,
    imageHosts: imageHostsOf(s.imageHosts),
    ...(s.helperAccess !== undefined && { helperAccess: helperAccessOf(s.helperAccess) }),
    sensitiveFilterConfig: resolveSensitiveWordFilterConfig(s.sensitiveFilterConfig),
    promptPaddingConfig: resolvePromptPaddingConfig(s.promptPaddingConfig),
    chatVariables: s.chatVariables ?? {},
    tableDbConfig: resolveTableDatabaseConfig(s.tableDbConfig),
    plotPlannerConfig: resolvePlotPlannerConfig(s.plotPlannerConfig),
    analyzerSettings: { ...storyDefaults().analyzerSettings, ...s.analyzerSettings },
    recentFullFloors: Number.isInteger(s.recentFullFloors)
      ? Math.max(1, Math.min(50, s.recentFullFloors)) : 10,
    historyFloors: clampInt(s.historyFloors, CONTEXT_LIMITS.historyFloors, 16),
    summaryFloors: clampInt(s.summaryFloors, CONTEXT_LIMITS.summaryFloors, 40),
    summaryLength: clampInt(s.summaryLength, CONTEXT_LIMITS.summaryLength, 200),
    summaryPrompt: typeof s.summaryPrompt === 'string' ? s.summaryPrompt : '',
    presetSummary: s.presetSummary === true,
    layeredSummary: s.layeredSummary === true,
    loreRecursion: s.loreRecursion !== false, loreWholeWords: s.loreWholeWords !== false,
    unknownTagMode: UNKNOWN_TAG_MODES.includes(s.unknownTagMode) ? s.unknownTagMode : 'fold',
    card: { ...s.card,
      ...(s.card.tavernHelperScripts?.length && { tavernHelperScripts: withHelperScriptIds(s.card.tavernHelperScripts) }),
      systemPrompt: s.card.systemPrompt ?? '',
      postHistoryInstructions: s.card.postHistoryInstructions ?? '', messageExample: s.card.messageExample ?? '' },
  }));
}

const SMALL_RECORD_LIMIT = 512 * 1024;
const LARGE_RECORD_LIMIT = 8 * 1024 * 1024;

export function checkSize(item: Card | Preset | Lorebook, label: string) {
  // The preset editor receives prompts only. Bound the stored record (including
  // regex, helper scripts and extension metadata) separately from that payload.
  if ('prompts' in item) {
    if (Buffer.byteLength(JSON.stringify(item)) > LARGE_RECORD_LIMIT) throw Error('预设解析后超过 8 MiB。');
    const { id, name, prompts } = item;
    if (Buffer.byteLength(JSON.stringify({ id, name, prompts })) > SMALL_RECORD_LIMIT)
      throw Error('预设提示词超过 512 KiB。');
    return;
  }
  // The card editor receives text fields only; embedded lorebooks and regexes can be much larger.
  if ('firstMessage' in item) {
    if (Buffer.byteLength(JSON.stringify(item)) > LARGE_RECORD_LIMIT) throw Error('卡片解析后超过 8 MiB。');
    const { name, description, personality, scenario, firstMessage, alternateGreetings = [],
      systemPrompt, postHistoryInstructions, messageExample } = item;
    if (Buffer.byteLength(JSON.stringify({ name, description, personality, scenario, firstMessage,
      alternateGreetings, systemPrompt, postHistoryInstructions, messageExample })) > SMALL_RECORD_LIMIT)
      throw Error('卡片核心文本超过 512 KiB。');
    return;
  }
  // Lorebook reads stream in chunks when the response approaches the Host IPC limit.
  if ('entries' in item) {
    if (Buffer.byteLength(JSON.stringify(item)) > LARGE_RECORD_LIMIT) throw Error(label + '超过 8 MiB。');
    return;
  }
  if (Buffer.byteLength(JSON.stringify(item)) > SMALL_RECORD_LIMIT) throw Error(label + '超过 512 KiB。');
}

export function storeCard(parsed: CharacterCard): Card {
  const { name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts } = parsed;
  const depthPrompt = depthPromptOf(parsed.customExtensions?.depth_prompt);
  if (!name || !(description || firstMessage || personality || scenario || alternateGreetings?.length))
    throw Error('角色卡缺少人物或开场信息。');
  const analyzerConfig = extractCardAnalyzerConfig(parsed);
  const scripts = withHelperScriptIds(parsed.tavernHelperScripts ?? []);
  if (scripts.reduce((sum, script) => sum + Buffer.byteLength(script.content), 0) > 2 * 1024 * 1024)
    throw Error('卡片助手脚本超过 2 MiB。');
  const card = { ...(scripts.length && { tavernHelperScripts: scripts }), ...(analyzerConfig && { analyzerConfig }),
    ...(parsed.tavernHelperVariables && { tavernHelperVariables: plainVariables(parsed.tavernHelperVariables, '卡片默认变量') }),
    tags: parsed.tags, importedAt: parsed.importedAt,
    ...(depthPrompt && { depthPrompt }), name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts };
  checkSize(card, '卡片文本');
  return card;
}

export function byId<T extends { id: string }>(items: T[], id: string, label: string): T {
  const item = items.find(x => x.id === id);
  if (!item) throw Error(label + '不存在。');
  return item;
}

// Character writes replace this scope (including an explicit clear). Only a missing scope inherits the card.
export function characterVariables(s: Story, library: Library) {
  return library.helperVariables?.character?.[s.cardId] ?? s.card.tavernHelperVariables ?? {};
}

export function resources(s: Story, library: Library) {
  return {
    preset: s.presetId === null ? null : byId(library.presets, s.presetId, '预设'),
    books: [...s.lorebookIds.map(id => byId(library.lorebooks, id, '世界书')),
      // Global worldbooks join every story; one deleted elsewhere is skipped, not an error.
      ...(library.globalLorebookIds ?? []).filter(id => !s.lorebookIds.includes(id))
        .flatMap(id => library.lorebooks.filter(b => b.id === id))],
    persona: s.personaId === null ? '' : byId(library.personas, s.personaId, '人设').description,
    globalRegex: library.regexScripts,
  };
}
