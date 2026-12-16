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
import type { SubagentTier } from './roles.js';

export const harnesses = ['claude-code', 'antigravity', 'codex'] as const;
export type Harness = typeof harnesses[number];
export type DirectorMode = 'thread' | 'subagent';
export const THREAD_ID = /^[a-zA-Z0-9][\w-]{0,127}$/;
export const MODEL_OPTION = /^[a-zA-Z0-9._:~-]{1,96}$/;
export type WriterConfig = { model?: string; thinking?: string };
export type DirectorBinding = WriterConfig & { thread: string; harness: Harness; createdAt: number };
type WriterMetadata = WriterConfig & { writerRole?: string; writerThread?: string };
export type Pending = WriterMetadata & {
  dispatchKind?: 'direct' | 'director'; stage?: 'dispatching' | 'writing';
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
};
// player: the name the input was written under. Older floors lack it and fall back to the story's.
export type Floor = Pick<Pending, 'key' | 'thread' | 'input' | 'turnId' | 'startedAt'> & Candidate & {
  candidates?: Candidate[]; activeCandidate?: number; player?: string;
};

export function writerMetadata({ model, thinking, writerRole, writerThread }: WriterMetadata): WriterMetadata {
  return {
    ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }),
    ...(writerRole === undefined ? {} : { writerRole }), ...(writerThread === undefined ? {} : { writerThread }),
  };
}

// Keep single-candidate floors compact on disk, including archives from earlier versions.
export function candidatesOf(floor: Floor): Candidate[] {
  if (floor.candidates?.length) return floor.candidates;
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = floor;
  return [{ harness, text, state, memorySummary, matchedLoreCount, durationMs, ...writerMetadata(floor) }];
}

export function activateCandidate(floor: Floor, candidates: Candidate[], index: number): Floor {
  const { model, thinking, writerRole, writerThread, ...base } = floor;
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = candidates[index];
  return { ...base, candidates, activeCandidate: index, harness, text, state,
    memorySummary, matchedLoreCount, durationMs, ...writerMetadata(candidates[index]) };
}
export type Card = Pick<CharacterCard, 'name' | 'description' | 'personality' | 'scenario' |
  'firstMessage' | 'alternateGreetings' | 'systemPrompt' | 'postHistoryInstructions' |
  'messageExample' | 'embeddedLorebook' | 'regexScripts'> & {
    analyzerConfig?: NormalizedCardAnalyzerConfig;
    tavernHelperScripts?: TavernHelperScript[];
  };

export type HostAnalyzerSettings = { enabled: boolean; activePresetId: string; autoTrigger: boolean };
export type BackgroundJobKind = 'table_fill' | 'qrf_plan' | 'ruby_analyze';
export type BackgroundJob = {
  executor?: BackgroundExecutor;
  key: string; kind: BackgroundJobKind; label: string; stage: 'dispatching' | 'writing';
  directorMode: DirectorMode; harness: Harness; directorThread: string; directorTurnId?: string;
  writerThread?: string; writerTurnId?: string; writerTaskName?: string; handoffFile?: string; outputFile?: string;
  startedAt: number; stopping?: boolean; blockedReason?: 'approval'; targetOrdinal?: number; sheetUids?: string[];
  inputHash?: string; taskId?: number; presetId?: string;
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
  backgroundExecutor: BackgroundExecutor;
  backgroundJob?: BackgroundJob;
  memoryEnabled: boolean; recentFullFloors: number;
  sensitiveFilterConfig: SensitiveWordFilterConfig;
  promptPaddingConfig: PromptPaddingConfig;
  chatVariables: Record<string, string>;
  ejsEnabled: boolean; richDisplayEnabled: boolean; richBridgeEnabled: boolean;
  id: string; revision: number; card: Card; player: string; floors: Floor[];
  bindings: Partial<Record<Harness, { thread: string; cursor: string }>>;
  pending?: Pending;
  draft?: Draft;
  greetingIndex: number; presetId: string | null; lorebookIds: string[];
  embeddedLorebookEnabled: boolean; personaId: string | null;
  authorsNote: string; authorsNoteEnabled: boolean; initState: Record<string, unknown>;
};

export type Persona = { id: string; name: string; description: string };
export type Library = {
  externalApi: ExternalApiSettings;
  helperScripts: (TavernHelperScript & { id: string })[];
  director?: DirectorBinding;
  presets: Preset[];
  lorebooks: Lorebook[];
  personas: Persona[];
  activePersonaId: string;
  regexScripts: (RegexScript & { id: string })[];
};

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
    externalApi: { ...DEFAULT_EXTERNAL_API }, helperScripts: [],
    presets: [], lorebooks: [], regexScripts: [],
    personas: [{ id: 'default', name: '旅人', description: '' }], activePersonaId: 'default',
  }, data => !!data && Array.isArray(data.personas) && data.personas.length > 0 &&
    data.personas.every(p => typeof p?.id === 'string' && typeof p.name === 'string' && typeof p.description === 'string') &&
    [data.presets, data.lorebooks, data.regexScripts].every(list => list === undefined || Array.isArray(list)));
  library.presets ??= [];
  library.lorebooks ??= [];
  library.regexScripts ??= [];
  library.helperScripts = withHelperScriptIds(Array.isArray(library.helperScripts) ? library.helperScripts : []);
  try { library.externalApi = normalizeExternalApi(DEFAULT_EXTERNAL_API, library.externalApi ?? {}); }
  catch {
    library.externalApi = { ...DEFAULT_EXTERNAL_API };
    warnings.push('外部 API 设置无效，已恢复为关闭状态。');
  }
  const d = library.director;
  if (!d || typeof d.thread !== 'string' || !THREAD_ID.test(d.thread) || !harnesses.includes(d.harness) ||
      !Number.isFinite(d.createdAt) || d.createdAt < 0 ||
      [d.model, d.thinking].some(v => v !== undefined && (typeof v !== 'string' || !MODEL_OPTION.test(v)))) {
    delete library.director;
  }
  if (!library.personas.some(p => p.id === library.activePersonaId)) library.activePersonaId = library.personas[0].id;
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
    analyzerSettings: { enabled: false, activePresetId: '', autoTrigger: true },
    sensitiveFilterConfig: createDefaultSensitiveWordFilterConfig(),
    promptPaddingConfig: createDefaultPromptPaddingConfig(),
    chatVariables: {} as Record<string, string>,
    ejsEnabled: true, richDisplayEnabled: false, richBridgeEnabled: false, backgroundExecutor: 'director' as const,
    greetingIndex: 0, presetId: null, lorebookIds: [], embeddedLorebookEnabled: true,
    personaId: null, authorsNote: '', authorsNoteEnabled: false, initState: {},
  };
}

export function readStories(file: string, warnings: string[] = []): Story[] {
  const stories = readJson<Story[]>(file, warnings, [], Array.isArray);
  return stories.map(s => ({
    ...storyDefaults(), ...s, cardId: s.cardId || s.id,
    backgroundExecutor: s.backgroundExecutor === 'external_api' ? 'external_api' : 'director',
    richDisplayEnabled: s.richDisplayEnabled === true, richBridgeEnabled: s.richBridgeEnabled === true,
    sensitiveFilterConfig: resolveSensitiveWordFilterConfig(s.sensitiveFilterConfig),
    promptPaddingConfig: resolvePromptPaddingConfig(s.promptPaddingConfig),
    chatVariables: s.chatVariables ?? {},
    tableDbConfig: resolveTableDatabaseConfig(s.tableDbConfig),
    plotPlannerConfig: resolvePlotPlannerConfig(s.plotPlannerConfig),
    analyzerSettings: { ...storyDefaults().analyzerSettings, ...s.analyzerSettings },
    recentFullFloors: Number.isInteger(s.recentFullFloors)
      ? Math.max(1, Math.min(50, s.recentFullFloors)) : 10,
    card: { ...s.card,
      ...(s.card.tavernHelperScripts?.length && { tavernHelperScripts: withHelperScriptIds(s.card.tavernHelperScripts) }),
      systemPrompt: s.card.systemPrompt ?? '',
      postHistoryInstructions: s.card.postHistoryInstructions ?? '', messageExample: s.card.messageExample ?? '' },
  }));
}

export function checkSize(item: Card | Preset | Lorebook, label: string) {
  if (Buffer.byteLength(JSON.stringify(item)) > 512 * 1024) throw Error(label + '超过 512 KiB。');
}

export function storeCard(parsed: CharacterCard): Card {
  const { name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts } = parsed;
  if (!name || !(description || firstMessage || personality || scenario || alternateGreetings?.length))
    throw Error('角色卡缺少人物或开场信息。');
  const analyzerConfig = extractCardAnalyzerConfig(parsed);
  const scripts = withHelperScriptIds(parsed.tavernHelperScripts ?? []);
  if (scripts.reduce((sum, script) => sum + Buffer.byteLength(script.content), 0) > 256 * 1024)
    throw Error('卡片助手脚本超过 256 KiB。');
  const card = { ...(scripts.length && { tavernHelperScripts: scripts }), ...(analyzerConfig && { analyzerConfig }), name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts };
  checkSize(card, '卡片文本');
  return card;
}

export function byId<T extends { id: string }>(items: T[], id: string, label: string): T {
  const item = items.find(x => x.id === id);
  if (!item) throw Error(label + '不存在。');
  return item;
}

export function resources(s: Story, library: Library) {
  return {
    preset: s.presetId === null ? null : byId(library.presets, s.presetId, '预设'),
    books: s.lorebookIds.map(id => byId(library.lorebooks, id, '世界书')),
    persona: s.personaId === null ? '' : byId(library.personas, s.personaId, '人设').description,
    globalRegex: library.regexScripts,
  };
}
