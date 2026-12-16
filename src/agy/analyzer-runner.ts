import crypto from 'node:crypto';
import {
  extractCardAnalyzerConfig,
  resolveActiveAnalyzerPreset,
  type AnalyzerPresetConfig,
  type AnalyzerTaskConfig,
  type NormalizedCardAnalyzerConfig,
} from '../core/analyzer-config.js';
import {
  applyAnalyzerOutputToLorebook,
  assembleAnalyzerTaskPrompt,
  buildIncrementalRead,
  countStoryOrdinals,
  createDefaultStoryAnalyzerState,
  createEmptyChatAnalysisLorebook,
  resolveActiveOpeningGreeting,
  restoreAnalyzerSnapshot,
  resyncAnalyzerStateAfterRollback,
  type AnalyzerRunLogEntry,
  type StoryAnalyzerState,
} from '../core/analyzer-engine.js';
import {
  checkKeywordScan,
  collectDueTasks,
  computeCycleLength,
  computeCyclePosition,
  listAllEnabledTasks,
  resolveTaskBySpec,
} from '../core/analyzer-scheduler.js';
import { TavernStorage } from '../core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import {
  resolvePeriodicAnalyzerConfig,
  resolveTableDatabaseConfig,
  type CharacterCard,
  type Lorebook,
  type PendingAnalyzerTaskJob,
  type PeriodicAnalyzerConfig,
  type PeriodicAnalyzerSubagentModel,
  type StoryTurn,
} from '../core/types.js';
import {
  buildShujukuSummaryFromDbState,
  buildShujukuSummaryFromLorebooks,
  type ShujukuSummaryPayload,
} from '../core/table-db-worldbook.js';
import { hasAnyDbDataRows } from '../core/table-db-engine.js';
import {
  buildPlotPlanSubagentJobPrompt,
  buildTableDbSubagentJobPrompt,
  commitPlotPlanSubagentResult,
  commitTableDbSubagentResult,
  isPlotPlannerEffectivelyEnabled,
  planTableDbJobsForCommit,
  runExternalApiTableDbGroups,
} from './table-db-runner.js';
import { proxyChatApi } from './external-api-proxy.js';
import {
  buildSharedExternalApiPayload,
  enqueueStoryWork,
  extractAssistantTextFromProxyBody,
} from './background-api-utils.js';

const DEFAULT_SESSION_ID = 'default';
const JOB_TTL_MS = 1_800_000; // 30 minutes so queued batches survive OOC troubleshooting pauses
const MAX_LOGS = 40;
const MAX_TRIGGERED_KEYS = 200;

export const ANALYZER_TRIGGER_PLACEHOLDER = '第 #分析 · 执行后台档案分析';
export const ANALYZER_PROMPT_MARKER = '[STORY_BG_JOB]';
const LEGACY_ANALYZER_PROMPT_MARKER = '[TAVERN_ANALYZER_JOB]';
const ANALYZER_TRIGGER_RE = /^第\s*#分析\s*·\s*执行后台档案分析$/;
const ANALYZER_STOP_CMD_RE = /^(?:请)?(?:停止|取消|清空|中止)(?:全部|当前|待处理)?(?:后台|档案)?分析(?:任务|队列)?[\s。！!.]*$/i;
const ANALYZER_RESUME_CMD_RE = /^(?:请)?(?:重新|继续|再次|立即|手动)?(?:执行|触发|运行|跑|开始|恢复)(?:全部|当前|待处理|剩余)?(?:后台|档案)?分析(?:任务|队列)?[\s。！!.]*$/i;

export function isAnalyzerTriggerPlaceholder(text: string): boolean {
  return ANALYZER_TRIGGER_RE.test(text.trim());
}

export function isAnalyzerStopCommand(text: string): boolean {
  return ANALYZER_STOP_CMD_RE.test(text.trim());
}

export function isAnalyzerResumeCommand(text: string): boolean {
  return ANALYZER_RESUME_CMD_RE.test(text.trim());
}

export function isAnalyzerSubagentPromptText(text: string | undefined): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  if (s.includes(ANALYZER_PROMPT_MARKER) || s.includes(LEGACY_ANALYZER_PROMPT_MARKER)) return true;
  if (s.includes('后台档案分析') && (s.includes('story_update_state') || s.includes('提交结果'))) return true;
  if (s.includes('结构化记忆填表') || s.includes('前置剧情规划')) return true;
  if (s.includes('Background Archive Analyzer') || s.includes('analysisCommit')) return true;
  return false;
}

/**
 * Resolves the effective summary replacement context for RUBY periodic analysis:
 * - 'off': raw incremental prose
 * - 'memory_summary': TavernInAGY per-turn memorySummary
 * - 'table_db': active TableDB (when enabled) -> static TavernDB-ACU-* lorebook entries -> fallback raw
 * - 'auto': follows card's RubyAnalyzer.summaryProvider ('shujuku') or active TableDB with rows, else useMemorySummary
 */
export function resolveRubySummaryInput(params: {
  storage: TavernStorage;
  card: CharacterCard;
  cardConfig: NormalizedCardAnalyzerConfig;
  analyzerCfg: PeriodicAnalyzerConfig;
  storyKey: string;
  externalLorebooks: Lorebook[];
  currentOrdinal: number;
}): {
  useMemorySummary: boolean;
  shujukuSummary: ShujukuSummaryPayload | null;
  effectiveSource: 'off' | 'memory_summary' | 'table_db' | 'static_shujuku';
} {
  const { storage, card, cardConfig, analyzerCfg, storyKey, externalLorebooks, currentOrdinal } = params;
  const source = analyzerCfg.summarySource ?? (analyzerCfg.useMemorySummary ? 'memory_summary' : 'auto');
  if (source === 'off') {
    return { useMemorySummary: false, shujukuSummary: null, effectiveSource: 'off' };
  }
  if (source === 'memory_summary') {
    return { useMemorySummary: true, shujukuSummary: null, effectiveSource: 'memory_summary' };
  }

  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const wantShujuku = source === 'table_db' || cardConfig.summaryProvider === 'shujuku';

  if (dbCfg.enabled) {
    const dbState = storage.getStoryTableDatabase(storyKey);
    if (dbState && hasAnyDbDataRows(dbState) && (wantShujuku || source === 'auto')) {
      const shujukuSummary = buildShujukuSummaryFromDbState(dbState, dbCfg);
      if (shujukuSummary) {
        return { useMemorySummary: false, shujukuSummary, effectiveSource: 'table_db' };
      }
    }
  }

  // Fallback compatibility: if card or active external lorebooks carry static TavernDB-ACU-* entries
  // Use currentOrdinal - 1 so the latest newly committed turn's raw prose is still appended as incremental context!
  if (wantShujuku && currentOrdinal > 1) {
    const staticBooks: Array<Lorebook | null | undefined> = [card.embeddedLorebook, ...externalLorebooks];
    const staticSummary = buildShujukuSummaryFromLorebooks(staticBooks, currentOrdinal - 1);
    if (staticSummary) {
      return { useMemorySummary: false, shujukuSummary: staticSummary, effectiveSource: 'static_shujuku' };
    }
  }

  return {
    useMemorySummary: analyzerCfg.useMemorySummary,
    shujukuSummary: null,
    effectiveSource: analyzerCfg.useMemorySummary ? 'memory_summary' : 'off',
  };
}

export function getFreshAnalyzerQueueInfo(storage: TavernStorage): {
  count: number;
  newestCreatedAt: number;
  oldestCreatedAt: number;
} {
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const now = Date.now();
  const fresh = (shared.pendingAnalyzerQueue ?? []).filter((j) => now - j.createdAt <= JOB_TTL_MS);
  if (fresh.length === 0) {
    return { count: 0, newestCreatedAt: 0, oldestCreatedAt: 0 };
  }
  let newest = 0;
  let oldest = Number.POSITIVE_INFINITY;
  for (const j of fresh) {
    if (j.createdAt > newest) newest = j.createdAt;
    if (j.createdAt < oldest) oldest = j.createdAt;
  }
  return { count: fresh.length, newestCreatedAt: newest, oldestCreatedAt: oldest };
}

export function clearPendingAnalyzerQueue(storage: TavernStorage): number {
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const removed = (shared.pendingAnalyzerQueue ?? []).length + (shared.activeAnalyzerJob ? 1 : 0);
  shared.pendingAnalyzerQueue = undefined;
  shared.activeAnalyzerJob = undefined;
  shared.pendingDirectorInput = undefined;
  shared.pendingDirectorInputAt = undefined;
  if (
    shared.lastUserInputForCommit &&
    (isAnalyzerStopCommand(shared.lastUserInputForCommit) ||
      isAnalyzerTriggerPlaceholder(shared.lastUserInputForCommit) ||
      isAnalyzerResumeCommand(shared.lastUserInputForCommit))
  ) {
    shared.lastUserInputForCommit = undefined;
  }
  storage.saveSession(shared);
  return removed;
}

export function hasActiveAnalyzerJobInFlight(storage: TavernStorage, maxAgeMs = 120_000): boolean {
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const active = shared.activeAnalyzerJob;
  if (!active) return false;
  return Date.now() - active.createdAt <= maxAgeMs;
}

function getActiveExternalLorebooks(storage: TavernStorage): Lorebook[] {
  const config = storage.getConfig();
  return config.activeLorebookIds
    .map((id) => storage.getLorebook(id))
    .filter((b): b is Lorebook => b !== null);
}

function loadOrCreateState(
  storage: TavernStorage,
  storyKey: string,
  cardId: string,
): StoryAnalyzerState {
  const saved = storage.getStoryAnalyzerState(storyKey);
  if (saved && saved.storyKey === storyKey) {
    return {
      ...createDefaultStoryAnalyzerState(storyKey, cardId),
      ...saved,
      bookmarks: { ...(saved.bookmarks ?? {}) },
      triggeredKeys: Array.isArray(saved.triggeredKeys) ? [...saved.triggeredKeys] : [],
      logs: Array.isArray(saved.logs) ? [...saved.logs] : [],
    };
  }
  return createDefaultStoryAnalyzerState(storyKey, cardId);
}

function appendRunLog(state: StoryAnalyzerState, entry: AnalyzerRunLogEntry): void {
  state.logs.unshift(entry);
  if (state.logs.length > MAX_LOGS) {
    state.logs = state.logs.slice(0, MAX_LOGS);
  }
  state.updatedAt = new Date().toISOString();
}

function resolveChatVarsForStory(
  storage: TavernStorage,
  storyKey: string,
): Record<string, unknown> {
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const globalVars = shared.scopedVariables?.global ?? {};
  const chatVars = shared.scopedVariables?.chatByStoryKey?.[storyKey] ?? {};
  return { ...globalVars, ...chatVars };
}

function buildExternalApiPayload(params: {
  analyzerCfg: PeriodicAnalyzerConfig;
  cardConfig: NormalizedCardAnalyzerConfig;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
}): Record<string, unknown> {
  return buildSharedExternalApiPayload({
    analyzerCfg: params.analyzerCfg,
    messages: params.messages,
    cardGen: params.cardConfig.gen,
  });
}

export interface ExternalTaskExecutionResult {
  taskKey: string;
  displayName: string;
  ok: boolean;
  outputKey?: string;
  reason?: string;
  sanitizedSummary?: string;
}

export interface ExternalBatchExecutionResult {
  ok: boolean;
  summary: string;
  completed: number;
  failed: number;
  results: ExternalTaskExecutionResult[];
}

export async function runExternalApiAnalyzerBatch(
  storage: TavernStorage,
  params: {
    card: CharacterCard;
    cardConfig: NormalizedCardAnalyzerConfig;
    preset: AnalyzerPresetConfig;
    storyKey: string;
    tasks: Array<{ taskKey: string; config: AnalyzerTaskConfig }>;
    source: 'auto' | 'manual';
    signal?: AbortSignal;
  },
): Promise<ExternalBatchExecutionResult> {
  return enqueueStoryWork(params.storyKey, async () => {
    const config = storage.getConfig();
    const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
    const secrets = storage.getAnalyzerSecrets();
    const storyLog = new StoryLogStore(storage.rootDir);
    const turns = storyLog.readTurns(params.storyKey);
    const openingGreeting = resolveActiveOpeningGreeting(
      params.card,
      config.activeGreetingIndices?.[params.storyKey] ?? 0,
    );
    const userName = config.userName || 'User';
    const externalLorebooks = getActiveExternalLorebooks(storage);
    const results: ExternalTaskExecutionResult[] = [];

    if (!analyzerCfg.externalApi.url || !analyzerCfg.externalApi.model) {
      const reason = '外部副模型 API 未配置地址或模型名';
      const st = loadOrCreateState(storage, params.storyKey, params.card.id);
      for (const item of params.tasks) {
        appendRunLog(st, {
          at: Date.now(),
          taskKey: item.taskKey,
          displayName: item.config.displayName,
          ok: false,
          executor: 'external_api',
          reason,
        });
        results.push({ taskKey: item.taskKey, displayName: item.config.displayName, ok: false, reason });
      }
      storage.saveStoryAnalyzerState(params.storyKey, st);
      return { ok: false, summary: reason, completed: 0, failed: results.length, results };
    }

    const unlimited = analyzerCfg.unlimitedInputChars || params.cardConfig.unlimitedInputChars;
    const totalOrdinal = countStoryOrdinals(turns, openingGreeting);
    const summaryInput = resolveRubySummaryInput({
      storage,
      card: params.card,
      cardConfig: params.cardConfig,
      analyzerCfg,
      storyKey: params.storyKey,
      externalLorebooks,
      currentOrdinal: totalOrdinal,
    });

    for (const item of params.tasks) {
      const task = item.config;
      const taskKey = item.taskKey;
      const state = loadOrCreateState(storage, params.storyKey, params.card.id);
      let chatLorebook =
        storage.getChatAnalysisLorebook(params.storyKey) ??
        createEmptyChatAnalysisLorebook(params.storyKey, params.card.name);

      try {
        let bookmark = state.bookmarks[taskKey] ?? 0;
        let inc = buildIncrementalRead({
          openingGreeting,
          turns,
          charName: params.cardConfig.charName || params.card.name,
          userName,
          bookmark,
          customTags: params.cardConfig.customContentTags,
          task,
          useMemorySummary: summaryInput.useMemorySummary,
          unlimitedInputChars: unlimited,
          shujukuSummary: summaryInput.shujukuSummary,
        });

        // Manual run resets bookmark if nothing unread so user can re-analyze cleanly
        if ((inc.count === 0 || !inc.rawText) && params.source === 'manual') {
          bookmark = 0;
          inc = buildIncrementalRead({
            openingGreeting,
            turns,
            charName: params.cardConfig.charName || params.card.name,
            userName,
            bookmark: 0,
            customTags: params.cardConfig.customContentTags,
            task,
            useMemorySummary: summaryInput.useMemorySummary,
            unlimitedInputChars: unlimited,
            shujukuSummary: summaryInput.shujukuSummary,
          });
        }

        if (inc.count === 0 || !inc.rawText) {
          const reason = '无可读新楼层';
          appendRunLog(state, {
            at: Date.now(),
            taskKey,
            displayName: task.displayName,
            ok: false,
            executor: 'external_api',
            reason,
          });
          storage.saveStoryAnalyzerState(params.storyKey, state);
          results.push({ taskKey, displayName: task.displayName, ok: false, reason });
          continue;
        }

        const assembled = assembleAnalyzerTaskPrompt({
          card: params.card,
          cardConfig: params.cardConfig,
          preset: params.preset,
          taskKey,
          task,
          chatLorebook,
          externalLorebooks,
          incremental: inc,
          userName,
          respectCardFraming: analyzerCfg.respectCardFraming,
          chatVariables: task.readChatVars ? resolveChatVarsForStory(storage, params.storyKey) : undefined,
        });

        if ('error' in assembled) {
          appendRunLog(state, {
            at: Date.now(),
            taskKey,
            displayName: task.displayName,
            ok: false,
            executor: 'external_api',
            reason: assembled.error,
          });
          storage.saveStoryAnalyzerState(params.storyKey, state);
          results.push({ taskKey, displayName: task.displayName, ok: false, reason: assembled.error });
          continue;
        }

        const payload = buildExternalApiPayload({
          analyzerCfg,
          cardConfig: params.cardConfig,
          messages: assembled.messages,
        });
        const callerSignal = params.signal ?? new AbortController().signal;
        const resp = await proxyChatApi(
          {
            mode: 'generate',
            url: analyzerCfg.externalApi.url,
            apiKey: secrets.externalApiKey,
            payload,
          },
          true,
          callerSignal,
        );
        const status = resp.structuredContent?.status ?? 500;
        const body = resp.structuredContent?.body;
        if (status < 200 || status >= 300) {
          const errMsg =
            (body && typeof body === 'object' && 'error' in body
              ? String((body as { error?: { message?: string } }).error?.message ?? '')
              : '') || `HTTP ${status}`;
          throw new Error(errMsg);
        }

        const reply = extractAssistantTextFromProxyBody(body);
        const applied = applyAnalyzerOutputToLorebook({
          lorebook: chatLorebook,
          state,
          task,
          taskKey,
          rawOutput: reply,
          endOrdinal: inc.endFloor,
          enableSanitizer: analyzerCfg.enableSanitizer,
        });

        if (!applied.ok) {
          throw new Error(applied.reason || '分析输出无效');
        }

        appendRunLog(state, {
          at: Date.now(),
          taskKey,
          displayName: task.displayName,
          ok: true,
          executor: 'external_api',
          outputKey: task.outputKey || undefined,
          floorsRead: `${inc.startFloor}-${inc.endFloor}`,
          sanitizedSummary: applied.sanitizedSummary || undefined,
        });

        storage.saveChatAnalysisLorebook(params.storyKey, chatLorebook);
        storage.saveStoryAnalyzerState(params.storyKey, state);
        results.push({
          taskKey,
          displayName: task.displayName,
          ok: true,
          outputKey: task.outputKey || undefined,
          sanitizedSummary: applied.sanitizedSummary || undefined,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        appendRunLog(state, {
          at: Date.now(),
          taskKey,
          displayName: task.displayName,
          ok: false,
          executor: 'external_api',
          reason,
        });
        storage.saveStoryAnalyzerState(params.storyKey, state);
        results.push({ taskKey, displayName: task.displayName, ok: false, reason });
      }
    }

    const completed = results.filter((r) => r.ok).length;
    const failed = results.length - completed;
    return {
      ok: failed === 0 && completed > 0,
      summary: `${completed}/${results.length} 个分析任务完成${failed > 0 ? `（${failed} 失败）` : ''}`,
      completed,
      failed,
      results,
    };
  });
}

export interface AfterTurnCommitEvaluation {
  queuedCount: number;
  mode: 'disabled' | 'subagent' | 'external_api';
  subagentModel?: PeriodicAnalyzerSubagentModel;
  taskNames?: string[];
}

/**
 * Evaluates scheduled periodic-analyzer tasks immediately after `story_commit_turn` persists a new floor.
 * - In `external_api` mode: launches non-blocking sequential background execution.
 * - In `subagent` mode: stages pending jobs on shared session for `story-director` to dispatch `story-analyzer`.
 */
export function evaluateAnalyzerAfterTurnCommit(
  storage: TavernStorage,
  params: {
    card: CharacterCard | null;
    storyKey: string;
    turns: StoryTurn[];
  },
): AfterTurnCommitEvaluation {
  const { card, storyKey, turns } = params;
  if (!card) return { queuedCount: 0, mode: 'disabled' };

  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  if (!analyzerCfg.enabled) return { queuedCount: 0, mode: 'disabled' };

  const cardConfig = extractCardAnalyzerConfig(card);
  if (!cardConfig) return { queuedCount: 0, mode: 'disabled' };

  const preset = resolveActiveAnalyzerPreset(cardConfig, analyzerCfg.activePresetByCard?.[card.id]);
  const openingGreeting = resolveActiveOpeningGreeting(
    card,
    config.activeGreetingIndices?.[storyKey] ?? 0,
  );
  const currentOrdinal = countStoryOrdinals(turns, openingGreeting);
  if (currentOrdinal <= 0) return { queuedCount: 0, mode: analyzerCfg.executor };

  const state = loadOrCreateState(storage, storyKey, card.id);
  // First-time baseline alignment:
  // On Turn #1 with opening greeting (currentOrdinal=2), baseline=1 -> triggers ordinal 2 (pos 2),
  // matching SillyTavern where chat[0] is the opening greeting.
  // If enabled mid-playthrough (turns.length > 1), anchor baseline at currentOrdinal - 1 so only
  // the newly committed turn is evaluated instead of backfilling old history unexpectedly.
  if (state.baselineOrdinal === 0 && currentOrdinal > 1) {
    state.baselineOrdinal = currentOrdinal - 1;
  }

  const triggeredSet = new Set(state.triggeredKeys);
  const { due } = collectDueTasks({
    preset,
    baselineOrdinal: state.baselineOrdinal,
    currentOrdinal,
    triggeredKeys: triggeredSet,
  });

  state.baselineOrdinal = currentOrdinal;
  for (const d of due) triggeredSet.add(d.idempotencyKey);
  state.triggeredKeys = Array.from(triggeredSet).slice(-MAX_TRIGGERED_KEYS);

  if (due.length === 0) {
    state.updatedAt = new Date().toISOString();
    storage.saveStoryAnalyzerState(storyKey, state);
    return { queuedCount: 0, mode: analyzerCfg.executor };
  }

  // Pre-filter keyword scans & empty reads before queuing/spawning subagents
  // Include resolved shujukuSummary so noWindowLimit lifts the 20-floor cap cleanly when TableDB is active
  const userName = config.userName || 'User';
  const unlimited = analyzerCfg.unlimitedInputChars || cardConfig.unlimitedInputChars;
  const externalLorebooks = getActiveExternalLorebooks(storage);
  const preSummaryInput = resolveRubySummaryInput({
    storage,
    card,
    cardConfig,
    analyzerCfg,
    storyKey,
    externalLorebooks,
    currentOrdinal,
  });
  const executable: Array<{ taskKey: string; config: AnalyzerTaskConfig }> = [];

  for (const item of due) {
    const bookmark = state.bookmarks[item.taskKey] ?? 0;
    const inc = buildIncrementalRead({
      openingGreeting,
      turns,
      charName: cardConfig.charName || card.name,
      userName,
      bookmark,
      customTags: cardConfig.customContentTags,
      task: item.config,
      useMemorySummary: preSummaryInput.useMemorySummary,
      unlimitedInputChars: unlimited,
      shujukuSummary: preSummaryInput.shujukuSummary,
    });
    if (inc.count === 0 || !inc.rawText) continue;
    const kw = checkKeywordScan(item.config, inc.rawText);
    if (!kw.run) continue; // Bookmark deliberately held for rescan next cycle
    executable.push({ taskKey: item.taskKey, config: item.config });
  }

  state.updatedAt = new Date().toISOString();
  storage.saveStoryAnalyzerState(storyKey, state);

  if (executable.length === 0) {
    return { queuedCount: 0, mode: analyzerCfg.executor };
  }

  if (analyzerCfg.executor === 'external_api') {
    void runExternalApiAnalyzerBatch(storage, {
      card,
      cardConfig,
      preset,
      storyKey,
      tasks: executable,
      source: 'auto',
    }).catch((err) => {
      console.error('[TavernAnalyzer] External API batch error:', err);
    });
    return {
      queuedCount: executable.length,
      mode: 'external_api',
      taskNames: executable.map((t) => t.config.displayName),
    };
  }

  // Subagent executor: stage ordered jobs with 5-min TTL on shared session
  const now = Date.now();
  const newJobs: PendingAnalyzerTaskJob[] = executable.map((t) => ({
    jobId: `anl-${now}-${crypto.randomBytes(3).toString('hex')}`,
    storyKey,
    cardId: card.id,
    presetId: preset.id,
    taskKey: t.taskKey,
    displayName: t.config.displayName,
    source: 'auto',
    endOrdinal: currentOrdinal,
    createdAt: now,
  }));

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const existingFresh = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && j.storyKey === storyKey,
  );
  shared.pendingAnalyzerQueue = [...existingFresh, ...newJobs];
  storage.saveSession(shared);

  return {
    queuedCount: shared.pendingAnalyzerQueue.length,
    mode: 'subagent',
    subagentModel: analyzerCfg.subagentModel,
    taskNames: executable.map((t) => t.config.displayName),
  };
}

/**
 * Unified post-commit background orchestrator called by `story_commit_turn`.
 * Strictly enforces TableDB -> RUBY execution order whenever both are due on the same turn:
 * - Both disabled: strict zero-footprint (0 reads, 0 writes, 0 calls).
 * - external_api mode: runs a single sequential non-blocking Promise chain (`TableDB` then `RUBY`)
 *   using `enqueueStoryWork` so RUBY always sees freshly updated DB snapshots.
 * - subagent mode: prepends `table_db` jobs strictly BEFORE `ruby_archive` jobs in `pendingAnalyzerQueue`
 *   (and `ruby_archive` builds its prompt lazily on dequeue so it reads the freshly committed DB!).
 */
export function evaluatePostCommitBackgroundWork(
  storage: TavernStorage,
  params: {
    card: CharacterCard | null;
    storyKey: string;
    turns: StoryTurn[];
  },
): {
  queuedCount: number;
  mode: 'disabled' | 'external_api' | 'subagent';
  subagentModel?: PeriodicAnalyzerSubagentModel;
  tableDbCount: number;
  rubyCount: number;
  taskNames?: string[];
} {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);

  // Strict zero-footprint fast path when both post-commit modules are disabled
  if (!dbCfg.enabled && !analyzerCfg.enabled) {
    return { queuedCount: 0, mode: 'disabled', tableDbCount: 0, rubyCount: 0 };
  }

  const dbPlan = dbCfg.enabled
    ? planTableDbJobsForCommit(storage, {
        card: params.card,
        storyKey: params.storyKey,
        turns: params.turns,
      })
    : { enabled: false, groups: [], subagentJobs: [] };

  if (analyzerCfg.executor === 'external_api') {
    const tableDbCount = dbPlan.groups.length;
    if (tableDbCount > 0 && params.card) {
      // Queue TableDB first on the story's serialized external work chain and re-plan lazily inside
      // enqueueStoryWork so rapid back-to-back turns never double-process overlapping floors!
      const cardRef = params.card;
      void enqueueStoryWork(params.storyKey, async () => {
        const latestStoryLog = new StoryLogStore(storage.rootDir);
        const latestTurns = latestStoryLog.readTurns(params.storyKey);
        const freshPlan = planTableDbJobsForCommit(storage, {
          card: cardRef,
          storyKey: params.storyKey,
          turns: latestTurns,
        });
        if (freshPlan.groups.length === 0) return;
        await runExternalApiTableDbGroups(storage, {
          card: cardRef,
          storyKey: params.storyKey,
          groups: freshPlan.groups,
        });
      }).catch((err) => {
        console.error('[TavernTableDB] External API update error:', err);
      });
    }

    const rubyEval = analyzerCfg.enabled
      ? evaluateAnalyzerAfterTurnCommit(storage, params)
      : { queuedCount: 0, mode: 'disabled' as const, taskNames: [] as string[] };

    const totalCount = tableDbCount + rubyEval.queuedCount;
    return {
      queuedCount: totalCount,
      mode: totalCount > 0 ? 'external_api' : 'disabled',
      tableDbCount,
      rubyCount: rubyEval.queuedCount,
      taskNames: [
        ...dbPlan.groups.map((g) => `记忆库:${g.sheetNames.join('+')}`),
        ...(rubyEval.taskNames ?? []),
      ],
    };
  }

  // Subagent executor: replace any stale undrained table_db jobs for this storyKey (deduplicate!)
  // and prepend newly planned TableDB jobs strictly BEFORE RUBY jobs on the unified queue.
  const now = Date.now();
  if (dbPlan.subagentJobs.length > 0) {
    const shared = storage.getSession(DEFAULT_SESSION_ID);
    const existingFresh = (shared.pendingAnalyzerQueue ?? []).filter(
      (j) => now - j.createdAt <= JOB_TTL_MS && j.storyKey === params.storyKey,
    );
    const plotJobs = existingFresh.filter((j) => j.kind === 'plot_plan');
    const rubyJobs = existingFresh.filter((j) => (j.kind ?? 'ruby_archive') === 'ruby_archive');
    shared.pendingAnalyzerQueue = [...plotJobs, ...dbPlan.subagentJobs, ...rubyJobs];
    storage.saveSession(shared);
  }

  const rubyEval = analyzerCfg.enabled
    ? evaluateAnalyzerAfterTurnCommit(storage, params)
    : { queuedCount: 0, mode: 'disabled' as const, taskNames: [] as string[] };

  const sharedAfter = storage.getSession(DEFAULT_SESSION_ID);
  const totalQueued = (sharedAfter.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && j.storyKey === params.storyKey,
  ).length;

  return {
    queuedCount: totalQueued,
    mode: totalQueued > 0 ? 'subagent' : 'disabled',
    subagentModel: analyzerCfg.subagentModel,
    tableDbCount: dbPlan.subagentJobs.length,
    rubyCount: rubyEval.taskNames?.length ?? 0,
    taskNames: [
      ...dbPlan.subagentJobs.map((j) => j.displayName),
      ...(rubyEval.taskNames ?? []),
    ],
  };
}

export interface PoppedSubagentJobBundle {
  job: PendingAnalyzerTaskJob;
  systemMessage: string;
  remainingAfterPop: number;
}

/**
 * Called by `SessionStart` when a `story-analyzer` subagent boots (no `pendingDirectorInput` active).
 * Pops the next fresh job and builds its prompt on-demand from latest disk state so chained tasks
 * always see the freshly committed output of preceding tasks.
 */
export function popAndBuildNextSubagentJob(
  storage: TavernStorage,
): PoppedSubagentJobBundle | null {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const plotActive = isPlotPlannerEffectivelyEnabled(config);

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const now = Date.now();
  const freshQueue = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS,
  );
  // Zero-footprint fast exit when all 3 engines are OFF AND no explicit manual job was staged
  const hasManualJob = freshQueue.some((j) => j.source === 'manual');
  if (!analyzerCfg.enabled && !dbCfg.enabled && !plotActive && !hasManualJob) {
    return null;
  }
  if (freshQueue.length === 0) {
    if (shared.pendingAnalyzerQueue && shared.pendingAnalyzerQueue.length > 0) {
      shared.pendingAnalyzerQueue = undefined;
      storage.saveSession(shared);
    }
    return null;
  }

  // If a prior subagent job was interrupted/canceled before committing, record an audit log entry
  if (shared.activeAnalyzerJob) {
    const prev = shared.activeAnalyzerJob;
    if ((prev.kind ?? 'ruby_archive') === 'ruby_archive') {
      const prevState = loadOrCreateState(storage, prev.storyKey, prev.cardId);
      appendRunLog(prevState, {
        at: now,
        taskKey: prev.taskKey,
        displayName: prev.displayName,
        ok: false,
        executor: 'subagent',
        reason: '上次分析中断未提交',
      });
      storage.saveStoryAnalyzerState(prev.storyKey, prevState);
    }
    shared.activeAnalyzerJob = undefined;
  }

  const storyLog = new StoryLogStore(storage.rootDir);
  const externalLorebooks = getActiveExternalLorebooks(storage);
  const userName = config.userName || 'User';

  while (freshQueue.length > 0) {
    const job = freshQueue.shift()!;
    const kind = job.kind ?? 'ruby_archive';

    if (kind === 'plot_plan') {
      if (!plotActive) continue;
      const systemMessage = buildPlotPlanSubagentJobPrompt(storage, job, freshQueue.length);
      if (!systemMessage) continue;
      const updatedJob: PendingAnalyzerTaskJob = { ...job, createdAt: now };
      shared.pendingAnalyzerQueue = freshQueue.length > 0 ? freshQueue : undefined;
      shared.activeAnalyzerJob = updatedJob;
      storage.saveSession(shared);
      return { job: updatedJob, systemMessage, remainingAfterPop: freshQueue.length };
    }

    if (kind === 'table_db') {
      if (!dbCfg.enabled && job.source !== 'manual') continue;
      const systemMessage = buildTableDbSubagentJobPrompt(storage, job, freshQueue.length);
      if (!systemMessage) continue;
      const updatedJob: PendingAnalyzerTaskJob = { ...job, createdAt: now };
      shared.pendingAnalyzerQueue = freshQueue.length > 0 ? freshQueue : undefined;
      shared.activeAnalyzerJob = updatedJob;
      storage.saveSession(shared);
      return { job: updatedJob, systemMessage, remainingAfterPop: freshQueue.length };
    }

    if (!analyzerCfg.enabled && job.source !== 'manual') continue;
    const card = storage.getCard(job.cardId);
    const cardConfig = extractCardAnalyzerConfig(card);
    if (!card || !cardConfig) continue;

    const preset = resolveActiveAnalyzerPreset(cardConfig, job.presetId);
    const task =
      job.taskKey === 'startup'
        ? preset.startupTask
        : preset.tasks.find((t) => `task_${t.id}` === job.taskKey);
    if (!task) continue;

    const turns = storyLog.readTurns(job.storyKey);
    const openingGreeting = resolveActiveOpeningGreeting(
      card,
      config.activeGreetingIndices?.[job.storyKey] ?? 0,
    );
    const state = loadOrCreateState(storage, job.storyKey, card.id);
    const chatLorebook = storage.getChatAnalysisLorebook(job.storyKey);
    const unlimited = analyzerCfg.unlimitedInputChars || cardConfig.unlimitedInputChars;
    const totalOrd = countStoryOrdinals(turns, openingGreeting);

    // Lazily read latest TableDB snapshot on dequeue so same-turn TableDB -> RUBY sees fresh rows!
    const summaryInput = resolveRubySummaryInput({
      storage,
      card,
      cardConfig,
      analyzerCfg,
      storyKey: job.storyKey,
      externalLorebooks,
      currentOrdinal: totalOrd,
    });

    let bookmark = state.bookmarks[job.taskKey] ?? 0;
    let inc = buildIncrementalRead({
      openingGreeting,
      turns,
      charName: cardConfig.charName || card.name,
      userName,
      bookmark,
      customTags: cardConfig.customContentTags,
      task,
      useMemorySummary: summaryInput.useMemorySummary,
      unlimitedInputChars: unlimited,
      shujukuSummary: summaryInput.shujukuSummary,
    });
    if ((inc.count === 0 || !inc.rawText) && job.source === 'manual') {
      bookmark = 0;
      inc = buildIncrementalRead({
        openingGreeting,
        turns,
        charName: cardConfig.charName || card.name,
        userName,
        bookmark: 0,
        customTags: cardConfig.customContentTags,
        task,
        useMemorySummary: summaryInput.useMemorySummary,
        unlimitedInputChars: unlimited,
        shujukuSummary: summaryInput.shujukuSummary,
      });
    }
    if (inc.count === 0 || !inc.rawText) continue;

    const assembled = assembleAnalyzerTaskPrompt({
      card,
      cardConfig,
      preset,
      taskKey: job.taskKey,
      task,
      chatLorebook,
      externalLorebooks,
      incremental: inc,
      userName,
      respectCardFraming: analyzerCfg.respectCardFraming,
      chatVariables: task.readChatVars ? resolveChatVarsForStory(storage, job.storyKey) : undefined,
    });
    if ('error' in assembled) {
      appendRunLog(state, {
        at: Date.now(),
        taskKey: job.taskKey,
        displayName: task.displayName,
        ok: false,
        executor: 'subagent',
        reason: assembled.error,
      });
      storage.saveStoryAnalyzerState(job.storyKey, state);
      continue;
    }

    const updatedJob: PendingAnalyzerTaskJob = {
      ...job,
      endOrdinal: inc.endFloor,
      createdAt: now,
    };
    shared.pendingAnalyzerQueue = freshQueue.length > 0 ? freshQueue : undefined;
    shared.activeAnalyzerJob = updatedJob;
    storage.saveSession(shared);

    const commitContract = [
      '[Background Archive Analysis Delivery Contract]',
      `- jobId: ${updatedJob.jobId}`,
      `- taskName: ${task.displayName}`,
      `- floorsRead: ${inc.startFloor}-${inc.endFloor}`,
      `- remainingAfterThis: ${freshQueue.length}`,
      'Generate ONLY the exact structured analysis output required by the task instructions above (no preamble, no prose continuation, no explanations).',
      'Then submit it by calling `call_mcp_tool` with:',
      '  ServerName: "tavern-in-agy_tavern-in-agy"',
      '  ToolName: "story_update_state"',
      `  Arguments: { "analysisCommit": { "jobId": "${updatedJob.jobId}", "content": "<your complete structured output>" } }`,
      'After the tool succeeds, reply with ONLY 1 concise line reporting completion and `[REMAINING:<remainingCount>]`.',
    ].join('\n');

    return {
      job: updatedJob,
      systemMessage: `${assembled.subagentSystemPrompt}\n\n---\n\n${commitContract}`,
      remainingAfterPop: freshQueue.length,
    };
  }

  shared.pendingAnalyzerQueue = undefined;
  storage.saveSession(shared);
  return null;
}

export interface CommitSubagentAnalysisResult {
  ok: boolean;
  jobKind?: 'ruby_archive' | 'table_db' | 'plot_plan';
  displayName?: string;
  outputKey?: string;
  sanitizedSummary?: string;
  remainingCount: number;
  reason?: string;
}

/**
 * Persists a `story-analyzer` subagent's structured analysis output submitted via `story_update_state`.
 */
export function commitSubagentAnalysisResult(
  storage: TavernStorage,
  params: { jobId: string; content: string },
): CommitSubagentAnalysisResult {
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const remainingCount = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => Date.now() - j.createdAt <= JOB_TTL_MS,
  ).length;

  const job = shared.activeAnalyzerJob;
  if (!job || (params.jobId && job.jobId !== params.jobId)) {
    return {
      ok: false,
      remainingCount,
      reason: `未找到匹配的分析任务 (${params.jobId || 'empty'})`,
    };
  }

  const jobKind = job.kind ?? 'ruby_archive';
  if (jobKind === 'plot_plan') {
    const res = commitPlotPlanSubagentResult(storage, job, params.content, remainingCount);
    const latestShared = storage.getSession(DEFAULT_SESSION_ID);
    latestShared.activeAnalyzerJob = undefined;
    storage.saveSession(latestShared);
    return {
      ok: res.ok,
      jobKind: 'plot_plan',
      displayName: res.displayName,
      remainingCount: res.remainingCount,
      sanitizedSummary:
        res.recalledCodes.length > 0 ? `点名召回 ${res.recalledCodes.join(', ')}` : undefined,
      reason: res.reason,
    };
  }

  if (jobKind === 'table_db') {
    const res = commitTableDbSubagentResult(storage, job, params.content, remainingCount);
    shared.activeAnalyzerJob = undefined;
    storage.saveSession(shared);
    return {
      ok: res.ok,
      jobKind: 'table_db',
      displayName: res.displayName,
      remainingCount: res.remainingCount,
      sanitizedSummary:
        typeof res.appliedOps === 'number' ? `已应用 ${res.appliedOps} 项变更` : undefined,
      reason: res.reason,
    };
  }

  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const card = storage.getCard(job.cardId);
  const cardConfig = extractCardAnalyzerConfig(card);
  if (!card || !cardConfig) {
    shared.activeAnalyzerJob = undefined;
    storage.saveSession(shared);
    return { ok: false, remainingCount, reason: '角色卡或其分析配置不存在' };
  }

  const preset = resolveActiveAnalyzerPreset(cardConfig, job.presetId);
  const task =
    job.taskKey === 'startup'
      ? preset.startupTask
      : preset.tasks.find((t) => `task_${t.id}` === job.taskKey);
  if (!task) {
    shared.activeAnalyzerJob = undefined;
    storage.saveSession(shared);
    return { ok: false, remainingCount, reason: `任务不存在：${job.taskKey}` };
  }

  const state = loadOrCreateState(storage, job.storyKey, card.id);
  const chatLorebook =
    storage.getChatAnalysisLorebook(job.storyKey) ??
    createEmptyChatAnalysisLorebook(job.storyKey, card.name);

  const applied = applyAnalyzerOutputToLorebook({
    lorebook: chatLorebook,
    state,
    task,
    taskKey: job.taskKey,
    rawOutput: params.content,
    endOrdinal: job.endOrdinal,
    enableSanitizer: analyzerCfg.enableSanitizer,
  });

  if (!applied.ok) {
    appendRunLog(state, {
      at: Date.now(),
      taskKey: job.taskKey,
      displayName: task.displayName,
      ok: false,
      executor: 'subagent',
      reason: applied.reason,
    });
    storage.saveStoryAnalyzerState(job.storyKey, state);
    shared.activeAnalyzerJob = undefined;
    storage.saveSession(shared);
    return {
      ok: false,
      displayName: task.displayName,
      remainingCount,
      reason: applied.reason,
    };
  }

  appendRunLog(state, {
    at: Date.now(),
    taskKey: job.taskKey,
    displayName: task.displayName,
    ok: true,
    executor: 'subagent',
    outputKey: task.outputKey || undefined,
    floorsRead: `<= ${job.endOrdinal}`,
    sanitizedSummary: applied.sanitizedSummary || undefined,
  });

  storage.saveChatAnalysisLorebook(job.storyKey, chatLorebook);
  storage.saveStoryAnalyzerState(job.storyKey, state);
  shared.activeAnalyzerJob = undefined;
  storage.saveSession(shared);

  return {
    ok: true,
    displayName: task.displayName,
    outputKey: task.outputKey || undefined,
    sanitizedSummary: applied.sanitizedSummary || undefined,
    remainingCount,
  };
}

export async function runManualAnalyzerTasks(
  storage: TavernStorage,
  params: {
    taskSpec?: string;
    runAll?: boolean;
    signal?: AbortSignal;
  },
): Promise<{
  ok: boolean;
  mode: 'external_api' | 'subagent';
  summary: string;
  stagedCount?: number;
  subagentModel?: PeriodicAnalyzerSubagentModel;
  triggerPlaceholder?: string;
  results?: ExternalTaskExecutionResult[];
}> {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  const cardConfig = extractCardAnalyzerConfig(card);
  if (!card || !cardConfig) {
    return {
      ok: false,
      mode: analyzerCfg.executor,
      summary: '当前激活角色卡未内嵌周期分析配置',
    };
  }

  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const preset = resolveActiveAnalyzerPreset(cardConfig, analyzerCfg.activePresetByCard?.[card.id]);

  let selected: Array<{ taskKey: string; config: AnalyzerTaskConfig }> = [];
  if (params.runAll || !params.taskSpec?.trim()) {
    selected = listAllEnabledTasks(preset);
  } else {
    const specs = params.taskSpec
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sp of specs) {
      const hit = resolveTaskBySpec(preset, sp);
      if (hit) selected.push(hit);
    }
  }

  if (selected.length === 0) {
    return {
      ok: false,
      mode: analyzerCfg.executor,
      summary: '未找到可执行的分析任务',
    };
  }

  if (analyzerCfg.executor === 'external_api') {
    const res = await runExternalApiAnalyzerBatch(storage, {
      card,
      cardConfig,
      preset,
      storyKey,
      tasks: selected,
      source: 'manual',
      signal: params.signal,
    });
    return {
      ok: res.ok,
      mode: 'external_api',
      summary: res.summary,
      results: res.results,
    };
  }

  // Subagent mode: stage jobs and return lightweight trigger placeholder for chat dispatch
  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(storyKey);
  const openingGreeting = resolveActiveOpeningGreeting(
    card,
    config.activeGreetingIndices?.[storyKey] ?? 0,
  );
  const currentOrdinal = countStoryOrdinals(turns, openingGreeting);
  const now = Date.now();
  const jobs: PendingAnalyzerTaskJob[] = selected.map((item) => ({
    jobId: `anl-${now}-${crypto.randomBytes(3).toString('hex')}`,
    storyKey,
    cardId: card.id,
    presetId: preset.id,
    taskKey: item.taskKey,
    displayName: item.config.displayName,
    source: 'manual',
    endOrdinal: currentOrdinal,
    createdAt: now,
  }));

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  // Preserve any queued table_db or plot_plan jobs instead of wiping them when starting a manual RUBY batch
  const keptNonRuby = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && (j.kind ?? 'ruby_archive') !== 'ruby_archive',
  );
  shared.pendingAnalyzerQueue = [...keptNonRuby, ...jobs];
  // Clear any prior uncommitted active job & stale RP writer input when starting a fresh manual batch
  shared.activeAnalyzerJob = undefined;
  shared.pendingDirectorInput = undefined;
  shared.pendingDirectorInputAt = undefined;
  shared.stagedSidePaneInput = undefined;
  shared.stagedSidePaneInputAt = undefined;
  shared.pendingDirectorScriptPrompts = undefined;
  storage.saveSession(shared);

  return {
    ok: true,
    mode: 'subagent',
    stagedCount: jobs.length,
    subagentModel: analyzerCfg.subagentModel,
    triggerPlaceholder: ANALYZER_TRIGGER_PLACEHOLDER,
    summary: `已排队 ${jobs.length} 个子智能体分析任务（${analyzerCfg.subagentModel} 档），发送触发消息即可执行`,
  };
}

export function rollbackAnalyzerOutput(
  storage: TavernStorage,
): { ok: boolean; outputKey?: string; reason?: string } {
  const config = storage.getConfig();
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  if (!card) return { ok: false, reason: '未激活角色卡' };
  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const lorebook = storage.getChatAnalysisLorebook(storyKey);
  const state = storage.getStoryAnalyzerState(storyKey);
  if (!lorebook || !state) return { ok: false, reason: '当前存档暂无动态档案记录' };

  const res = restoreAnalyzerSnapshot(lorebook, state);
  if (res.ok) {
    storage.saveChatAnalysisLorebook(storyKey, lorebook);
    storage.saveStoryAnalyzerState(storyKey, state);
  }
  return res;
}

export function syncAnalyzerOnHistoryMutation(
  storage: TavernStorage,
  card: CharacterCard | null,
  storyKey: string,
  newTurns: StoryTurn[],
): void {
  if (!card) return;
  const state = storage.getStoryAnalyzerState(storyKey);
  if (!state) return;
  const config = storage.getConfig();
  const cardConfig = extractCardAnalyzerConfig(card);
  const openingGreeting = resolveActiveOpeningGreeting(
    card,
    config.activeGreetingIndices?.[storyKey] ?? 0,
  );
  const newOrd = countStoryOrdinals(newTurns, openingGreeting);
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const preset = cardConfig
    ? resolveActiveAnalyzerPreset(cardConfig, analyzerCfg.activePresetByCard?.[card.id])
    : null;
  const cycleLen = preset ? computeCycleLength(preset.startupTask, preset.tasks) : 1;

  if (resyncAnalyzerStateAfterRollback(state, newOrd, cycleLen)) {
    storage.saveStoryAnalyzerState(storyKey, state);
  }
}

export async function fetchAnalyzerExternalModels(
  storage: TavernStorage,
  params: { url?: string; apiKey?: string; signal?: AbortSignal },
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const secrets = storage.getAnalyzerSecrets();
  const url = (params.url ?? analyzerCfg.externalApi.url).trim();
  const apiKey = (params.apiKey !== undefined ? params.apiKey : secrets.externalApiKey) ?? '';
  if (!url) return { ok: false, models: [], error: '请先填写外部模型 API 地址' };

  const resp = await proxyChatApi(
    { mode: 'models_get', url, apiKey },
    true,
    params.signal ?? new AbortController().signal,
  );
  const status = resp.structuredContent?.status ?? 500;
  const body = resp.structuredContent?.body as Record<string, unknown> | undefined;
  if (status < 200 || status >= 300) {
    const errMsg =
      (body?.error && typeof body.error === 'object'
        ? String((body.error as { message?: string }).message ?? '')
        : '') || `HTTP ${status}`;
    return { ok: false, models: [], error: errMsg };
  }
  const list = Array.isArray(body?.data) ? body.data : [];
  const models = list
    .map((m) => (m && typeof m === 'object' ? String((m as Record<string, unknown>).id ?? '').trim() : ''))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  return { ok: true, models };
}

export interface AnalyzerStatusSnapshot {
  config: PeriodicAnalyzerConfig;
  hasExternalApiKey: boolean;
  hasCardConfig: boolean;
  tableDbEnabled: boolean;
  cardSummaryProvider: string;
  storyKey: string;
  activePresetId: string;
  presets: Array<{ id: string; name: string; description: string; taskCount: number }>;
  cycleLength: number;
  currentOrdinal: number;
  currentPosition: number;
  pendingQueueCount: number;
  tasks: Array<{
    taskKey: string;
    id: number;
    displayName: string;
    enabled: boolean;
    manualOnly: boolean;
    cyclePositions: number[];
    outputKey: string;
    outputConstant: boolean;
    keywordScanEnabled: boolean;
    bookmark: number;
  }>;
  entries: Array<{
    uid: string;
    comment: string;
    keys: string[];
    constant: boolean;
    enabled: boolean;
    position: string;
    depth?: number;
    order: number;
    content: string;
  }>;
  lastSnapshot?: { outputKey: string; taskName: string; at: number };
  logs: AnalyzerRunLogEntry[];
}

export function buildAnalyzerStatusSnapshot(
  storage: TavernStorage,
): AnalyzerStatusSnapshot {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const tableDbEnabled = resolveTableDatabaseConfig(config.tableDatabase).enabled;
  const secrets = storage.getAnalyzerSecrets();
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  const cardConfig = extractCardAnalyzerConfig(card);
  const activeSlot = card ? config.activeChatSlots?.[card.id] || 'default' : 'default';
  const storyKey = card ? resolveStoryKey(card.id, activeSlot) : 'default';

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const now = Date.now();
  const pendingQueueCount = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) =>
      now - j.createdAt <= JOB_TTL_MS &&
      j.storyKey === storyKey &&
      (j.kind ?? 'ruby_archive') === 'ruby_archive',
  ).length;

  const chatLorebook = card ? storage.getChatAnalysisLorebook(storyKey) : null;
  const state = card ? storage.getStoryAnalyzerState(storyKey) : null;

  const entries = (chatLorebook?.entries ?? []).map((e) => ({
    uid: e.uid,
    comment: e.comment,
    keys: e.keys,
    constant: e.constant,
    enabled: e.enabled,
    position: e.position,
    depth: e.depth,
    order: e.order,
    content: e.content,
  }));

  if (!card || !cardConfig) {
    return {
      config: analyzerCfg,
      hasExternalApiKey: Boolean(secrets.externalApiKey),
      hasCardConfig: false,
      tableDbEnabled,
      cardSummaryProvider: '',
      storyKey,
      activePresetId: '',
      presets: [],
      cycleLength: 0,
      currentOrdinal: 0,
      currentPosition: 0,
      pendingQueueCount,
      tasks: [],
      entries,
      lastSnapshot: state?.lastSnapshot
        ? {
            outputKey: state.lastSnapshot.outputKey,
            taskName: state.lastSnapshot.taskName,
            at: state.lastSnapshot.at,
          }
        : undefined,
      logs: state?.logs ?? [],
    };
  }

  const preset = resolveActiveAnalyzerPreset(cardConfig, analyzerCfg.activePresetByCard?.[card.id]);
  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(storyKey);
  const openingGreeting = resolveActiveOpeningGreeting(
    card,
    config.activeGreetingIndices?.[storyKey] ?? 0,
  );
  const currentOrdinal = countStoryOrdinals(turns, openingGreeting);
  const cycleLength = computeCycleLength(preset.startupTask, preset.tasks);
  const currentPosition = computeCyclePosition(currentOrdinal, cycleLength);

  const taskRows: AnalyzerStatusSnapshot['tasks'] = [];
  if (preset.startupTask.enabled || preset.startupTask.promptKey) {
    taskRows.push({
      taskKey: 'startup',
      id: 0,
      displayName: preset.startupTask.displayName,
      enabled: preset.startupTask.enabled,
      manualOnly: preset.startupTask.manualOnly,
      cyclePositions: preset.startupTask.cyclePositions,
      outputKey: preset.startupTask.outputKey,
      outputConstant: preset.startupTask.outputConstant,
      keywordScanEnabled: preset.startupTask.keywordScanEnabled,
      bookmark: state?.bookmarks?.startup ?? 0,
    });
  }
  for (const t of preset.tasks) {
    const taskKey = `task_${t.id}`;
    taskRows.push({
      taskKey,
      id: t.id,
      displayName: t.displayName,
      enabled: t.enabled,
      manualOnly: t.manualOnly,
      cyclePositions: t.cyclePositions,
      outputKey: t.outputKey,
      outputConstant: t.outputConstant,
      keywordScanEnabled: t.keywordScanEnabled,
      bookmark: state?.bookmarks?.[taskKey] ?? 0,
    });
  }

  return {
    config: analyzerCfg,
    hasExternalApiKey: Boolean(secrets.externalApiKey),
    hasCardConfig: true,
    tableDbEnabled,
    cardSummaryProvider: cardConfig.summaryProvider || '',
    storyKey,
    activePresetId: preset.id,
    presets: cardConfig.presets.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      taskCount: (p.startupTask.enabled ? 1 : 0) + p.tasks.filter((t) => t.enabled).length,
    })),
    cycleLength,
    currentOrdinal,
    currentPosition,
    pendingQueueCount,
    tasks: taskRows,
    entries,
    lastSnapshot: state?.lastSnapshot
      ? {
          outputKey: state.lastSnapshot.outputKey,
          taskName: state.lastSnapshot.taskName,
          at: state.lastSnapshot.at,
        }
      : undefined,
    logs: state?.logs ?? [],
  };
}
