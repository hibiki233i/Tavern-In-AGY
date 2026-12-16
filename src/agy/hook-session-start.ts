import { isDirectMain } from './is-direct-main.js';
import { activePersonaSignature, readTurnPersona } from '../core/user-personas.js';
import { formatTurnHandoff, formatWriterDispatch } from '../core/story-turn-handoff.js';
import { TavernStorage } from '../core/storage.js';
import { assembleSessionStart, splitIntoInjectChunks } from '../core/prompt-assembler.js';
import { hasEjsInAssets, initEjsSandbox } from '../core/ejs-engine.js';
import { resolveRegexScripts } from '../core/regex-engine.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import {
  mergeChatAnalysisLorebooks,
  resolveActiveOpeningGreeting,
} from '../core/analyzer-engine.js';
import { resolveMemoryPluginConfig } from '../core/memory-engine.js';
import { getEffectiveDbBoundaryOrdinal } from '../core/table-db-engine.js';
import {
  getFreshAnalyzerQueueInfo,
  isAnalyzerSubagentPromptText,
  popAndBuildNextSubagentJob,
} from './analyzer-runner.js';
import {
  consumePendingPlotPlan,
  isPlotPlannerEffectivelyEnabled,
  loadActiveTableDbLorebook,
} from './table-db-runner.js';
import { readRecentTranscriptTexts } from './transcript-reader.js';
import {
  resolvePeriodicAnalyzerConfig,
  resolveTableDatabaseConfig,
  type Lorebook,
  type ScriptInjectedPrompt,
} from '../core/types.js';

export interface SessionStartInput {
  conversationId?: string;
  rootConversationId?: string;
  lastUserInput?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  modelName?: string;
}

export interface HookOutput {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function handleSessionStart(
  payload: SessionStartInput,
  storage = new TavernStorage(),
): HookOutput {
  let config = storage.getConfig();

  if (!config.enabled || !config.activeCardId) {
    return {};
  }

  const card = storage.getCard(config.activeCardId);
  if (!card) {
    return {};
  }

  const preset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
  const lorebooks: Lorebook[] = config.activeLorebookIds
    .map((id) => storage.getLorebook(id))
    .filter((b): b is Lorebook => b !== null);

  const convId = payload.conversationId || 'default';
  const session = storage.getSession(convId);
  // Sync latest live state & MVU statData written by MCP server ('default' shared store)
  let pendingDirectorInput = '';
  let turnId: string | undefined;
  let hostBoundWriter = false;
  let scriptInjectedPrompts: ScriptInjectedPrompt[] | undefined;
  const shared = convId === 'default' ? session : storage.getSession('default');
  if (convId !== 'default') {
    session.state = { ...session.state, ...shared.state };
    session.statData = { ...(shared.statData ?? {}) };
  }

  // In Director Mode, only the freshly spawned story-writer subagent unlocks when PreInvocation
  // (after verifying rpModeActive) has promoted pendingDirectorInput within the last 5 minutes.
  // Unrelated windows or subagents never unlock from stagedSidePaneInput alone.
  const hasFreshDirectorInput =
    Boolean(shared.pendingDirectorInput) &&
    Date.now() - (shared.pendingDirectorInputAt ?? 0) <= 300_000;
  const pendingForkPeek = storage.peekPendingFork();
  const hasMatchingPendingFork = Boolean(pendingForkPeek && pendingForkPeek.cardId === card.id);

  // Detect story-analyzer subagent boot BEFORE story-writer routing so stale pendingDirectorInput
  // from earlier OOC chat messages (or QRF pre-planning staged input) can never hijack a booting
  // story-analyzer subagent. When all 3 optional engines are disabled, skip ALL queue checks cleanly.
  const analyzerEnabled = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer).enabled;
  const tableDbEnabled = resolveTableDatabaseConfig(config.tableDatabase).enabled;
  const plotPlannerActive = isPlotPlannerEffectivelyEnabled(config);
  const anyBackgroundJobEnabled = analyzerEnabled || tableDbEnabled || plotPlannerActive;
  const analyzerQueueInfo =
    !session.rpModeActive && !hasMatchingPendingFork
      ? getFreshAnalyzerQueueInfo(storage)
      : { count: 0, newestCreatedAt: 0, oldestCreatedAt: 0 };

  const analyzerRootId = payload.rootConversationId;
  const analyzerOriginId = shared.directorOriginConversationId;
  const analyzerRootMismatch = Boolean(
    analyzerRootId && analyzerOriginId && (analyzerRootId !== analyzerOriginId || convId === analyzerRootId),
  );

  if (
    (anyBackgroundJobEnabled || analyzerQueueInfo.count > 0) &&
    !session.rpModeActive &&
    !hasMatchingPendingFork &&
    !analyzerRootMismatch &&
    analyzerQueueInfo.count > 0
  ) {
    const recentBootTexts = payload.transcriptPath
      ? readRecentTranscriptTexts(payload.transcriptPath, 6)
      : [];
    const explicitAnalyzerBoot =
      isAnalyzerSubagentPromptText(payload.lastUserInput) ||
      recentBootTexts.some((t) => isAnalyzerSubagentPromptText(t));
    // Never hijack an explicit story-writer boot even if a queued backlog job happens to have a newer timestamp!
    const isWriterBootText = (t?: string) =>
      Boolean(
        t &&
          (t.startsWith('[Tavern RP dispatch:') || t.includes('story_commit_turn')) &&
          !isAnalyzerSubagentPromptText(t),
      );
    const explicitWriterBoot =
      !explicitAnalyzerBoot &&
      (isWriterBootText(payload.lastUserInput) || recentBootTexts.some((t) => isWriterBootText(t)));
    const analyzerQueueIsNewerOrSole =
      !explicitWriterBoot &&
      (!hasFreshDirectorInput ||
        explicitAnalyzerBoot ||
        analyzerQueueInfo.newestCreatedAt >= (shared.pendingDirectorInputAt ?? 0));

    if (analyzerQueueIsNewerOrSole) {
      const analyzerJob = popAndBuildNextSubagentJob(storage);
      if (analyzerJob) {
        session.isAnalyzerSubagent = true;
        session.isWriterSubagent = true;
        storage.saveSession(session);
        const analyzerChunks = splitIntoInjectChunks(analyzerJob.systemMessage, 20480);
        if (analyzerChunks.length > 0) {
          return {
            injectSteps: analyzerChunks.map((chunk) => ({
              systemMessage: { systemMessage: chunk },
            })),
          };
        }
      }
    }
  }

  if (config.directorMode) {
    if (!hasFreshDirectorInput) {
      if (shared.pendingDirectorInput || shared.pendingDirectorScriptPrompts) {
        if (shared.pendingDirectorInput && shared.pendingDirectorInput === shared.lastUserInputForCommit) {
          shared.lastUserInputForCommit = undefined;
          shared.lastTurnPersona = undefined;
        }
        shared.pendingDirectorInput = undefined;
        shared.pendingDirectorInputAt = undefined;
        shared.pendingDirectorScriptPrompts = undefined;
        storage.saveSession(shared);
      }
      // If the user just clicked "Fork Branch" into a new conversation, bind this window to RP mode
      // so the first message in the forked window dispatches normally.
      if (hasMatchingPendingFork && !session.rpModeActive) {
        session.rpModeActive = true;
        storage.saveSession(session);
      }
      return {};
    }
    const rootId = payload.rootConversationId;
    const originId = shared.directorOriginConversationId;
    const id = shared.lastIssuedCommitId;
    const hasMarker = payload.lastUserInput?.startsWith('[Tavern RP dispatch: ');
    // Real modern host metadata must match this dispatch's root and distinguish the child.
    // A marked call from an earlier round is rejected, never retagged with the current ID.
    if (rootId && originId && (rootId !== originId || convId === rootId)) return {};
    if (hasMarker && (!id || payload.lastUserInput?.trim() !== formatWriterDispatch(id))) return {};
    if (session.isWriterSubagent) return {};
    pendingDirectorInput = shared.pendingDirectorInput!;
    const dispatchedPersona = pendingDirectorInput === shared.lastUserInputForCommit
      ? readTurnPersona(shared, resolveStoryKey(card.id, config.activeChatSlots?.[card.id])) : undefined;
    if (dispatchedPersona) {
      turnId = shared.lastIssuedCommitId;
      if (turnId && rootId && rootId === originId && convId !== rootId && hasMarker) {
        session.writerTurnBinding = { turnId, rootConversationId: rootId };
        hostBoundWriter = true;
      }
      config = { ...config, userName: dispatchedPersona.userName, userPersona: dispatchedPersona.userPersona };
    }
    scriptInjectedPrompts = shared.pendingDirectorScriptPrompts;
    shared.pendingDirectorInput = undefined;
    shared.pendingDirectorInputAt = undefined;
    shared.stagedSidePaneInput = undefined;
    shared.stagedSidePaneInputAt = undefined;
    shared.stagedSubmissionId = undefined;
    shared.pendingDirectorScriptPrompts = undefined;
    shared.stagedScriptPrompts = undefined;
    shared.stagedScriptPromptsAt = undefined;
    storage.saveSession(shared);
    session.isWriterSubagent = true;
  } else {
    const hasFreshStagedPrompts =
      Array.isArray(shared.stagedScriptPrompts) &&
      shared.stagedScriptPrompts.length > 0 &&
      Date.now() - (shared.stagedScriptPromptsAt ?? 0) <= 300_000;
    if (config.statelessPerTurn && hasFreshStagedPrompts) {
      scriptInjectedPrompts = shared.stagedScriptPrompts;
    }
    if (
      shared.pendingDirectorInput ||
      shared.stagedSidePaneInput ||
      shared.pendingDirectorScriptPrompts ||
      (config.statelessPerTurn && (shared.stagedScriptPrompts || shared.stagedScriptPromptsAt))
    ) {
      shared.pendingDirectorInput = undefined;
      shared.pendingDirectorInputAt = undefined;
      shared.stagedSidePaneInput = undefined;
      shared.stagedSidePaneInputAt = undefined;
      shared.stagedSubmissionId = undefined;
      shared.pendingDirectorScriptPrompts = undefined;
      if (config.statelessPerTurn) {
        shared.stagedScriptPrompts = undefined;
        shared.stagedScriptPromptsAt = undefined;
      }
      storage.saveSession(shared);
    }
    // Non-director isolation: only inject into conversations bound via `/rp`, stateless per-turn mode,
    // or a freshly forked story branch; normal coding windows stay 100% untouched.
    if (hasMatchingPendingFork && !session.rpModeActive) {
      session.rpModeActive = true;
    }
    if (!session.rpModeActive && !config.statelessPerTurn) {
      return {};
    }
  }

  const activeSlotForAnalysis = config.activeChatSlots?.[card.id] || 'default';
  const storyKeyForAnalysis = resolveStoryKey(card.id, activeSlotForAnalysis);
  const pendingPlotPlan = plotPlannerActive
    ? consumePendingPlotPlan(storage, storyKeyForAnalysis)
    : null;
  const tableDbState = tableDbEnabled
    ? storage.getStoryTableDatabase(storyKeyForAnalysis)
    : null;
  const tableDbLorebook = tableDbEnabled
    ? loadActiveTableDbLorebook(storage, storyKeyForAnalysis, {
        recalledCodes: pendingPlotPlan?.recalledCodes,
      })
    : null;
  const memCfg = resolveMemoryPluginConfig(config.memoryPlugin);
  const tableDbTakeoverActive = Boolean(
    memCfg.enabled &&
      memCfg.longTermMode === 'table_db_takeover' &&
      tableDbEnabled &&
      tableDbLorebook,
  );
  const tableDbCoveredOrdinal = tableDbTakeoverActive
    ? getEffectiveDbBoundaryOrdinal(tableDbState)
    : 0;
  const hasOpeningGreeting = Boolean(
    resolveActiveOpeningGreeting(card, config.activeGreetingIndices?.[storyKeyForAnalysis] ?? 0),
  );

  // Always auto-resume existing story turns for the active card (or pending fork if staged)
  let resumedStoryBlock = '';
  const recentTurnTexts: string[] = [];
  const storyLog = new StoryLogStore(storage.rootDir);
  const activeRegexScripts = resolveRegexScripts(storage.getGlobalRegexScripts(), preset, card);
  // Peek before consuming: a fork staged for a DIFFERENT card must stay on disk so switching back
  // to that card can still resume it. Consuming unconditionally silently destroyed the payload.
  const pendingForkNow = storage.peekPendingFork();
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  if (pendingFork) {
    session.state = { ...session.state, ...pendingFork.state };
    if (pendingFork.statData) {
      session.statData = { ...pendingFork.statData };
    }
    for (const t of pendingFork.turns.slice(-6)) {
      if (t.userMessage) recentTurnTexts.push(t.userMessage);
      if (t.narrative) recentTurnTexts.push(t.narrative);
    }
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.legacyUserName || config.userName || 'User',
      {
        maxContextTokens: 150_000,
        memoryPlugin: config.memoryPlugin,
        tableDbTakeoverActive,
        tableDbCoveredOrdinal,
        hasOpeningGreeting,
      },
      activeRegexScripts,
    );
  } else {
    const existingTurns = storyLog.readTurns(storyKeyForAnalysis);
    if (existingTurns.length > 0) {
      for (const t of existingTurns.slice(-6)) {
        if (t.userMessage) recentTurnTexts.push(t.userMessage);
        if (t.narrative) recentTurnTexts.push(t.narrative);
      }
      resumedStoryBlock = storyLog.formatForForkResume(
        existingTurns,
        card.name,
        config.legacyUserName || config.userName || 'User',
        {
          maxContextTokens: 150_000,
          memoryPlugin: config.memoryPlugin,
          tableDbTakeoverActive,
          tableDbCoveredOrdinal,
          hasOpeningGreeting,
        },
        activeRegexScripts,
      );
    }
  }
  if (pendingDirectorInput) {
    recentTurnTexts.push(pendingDirectorInput);
  }

  const chatAnalysisLorebook = analyzerEnabled
    ? storage.getChatAnalysisLorebook(storyKeyForAnalysis)
    : null;
  const mergedBooks = chatAnalysisLorebook
    ? mergeChatAnalysisLorebooks(card.embeddedLorebook, lorebooks, chatAnalysisLorebook)
    : { embeddedLorebook: card.embeddedLorebook, lorebooks };
  const effectiveLorebooks = tableDbLorebook
    ? [...mergedBooks.lorebooks, tableDbLorebook]
    : mergedBooks.lorebooks;
  const effectiveCard =
    mergedBooks.embeddedLorebook !== card.embeddedLorebook
      ? { ...card, embeddedLorebook: mergedBooks.embeddedLorebook }
      : card;

  const bundle = assembleSessionStart({
    config,
    card: effectiveCard,
    preset,
    lorebooks: effectiveLorebooks,
    session,
    resumedStoryBlock,
    recentTurnTexts,
    currentUserInput: pendingDirectorInput || undefined,
    scriptInjectedPrompts,
    plotPlanText: pendingPlotPlan?.planText,
    tableDbEnabled: tableDbEnabled && Boolean(tableDbLorebook),
  });

  session.variables = bundle.variables;
  session.statData = bundle.statData;
  session.sessionStartCardId = card.id;
  session.sessionStartStoryKey = resolveStoryKey(card.id, config.activeChatSlots?.[card.id]);
  session.sessionStartContextEpoch = shared.storyContextEpoch;
  session.sessionStartPresetId = preset?.id ?? '';
  session.sessionStartPersonaSignature = activePersonaSignature(config);
  if (config.enablePostHistoryInjection) {
    session.lastPostHistoryTurn = session.turnCount + 1;
  }
  // Record injected lorebook entries so the next PreInvocation honors the cooldown instead of
  // re-injecting the same keyword-triggered entries it already received from this bundle.
  for (const key of bundle.triggeredLorebookKeys) {
    session.injectedLorebookTurns[key] = session.turnCount + 1;
  }
  storage.saveSession(session);
  // Sync newly initialized MVU statData (e.g. from external active lorebook [initvar]) back to shared 'default' store
  // so story_commit_turn on turn #1 never wipes statData back to {}.
  if (
    convId !== 'default' &&
    Object.keys(shared.statData ?? {}).length === 0 &&
    Object.keys(bundle.statData ?? {}).length > 0
  ) {
    const latestShared = storage.getSession('default');
    if (Object.keys(latestShared.statData ?? {}).length === 0) {
      latestShared.statData = { ...bundle.statData };
      storage.saveSession(latestShared);
    }
  }

  const handoff = turnId
    ? hostBoundWriter
      ? `The host normally attaches this turn ID. Omit it on the first tool call. Only if the hook was unavailable and this exact turn is still active, use its fixed fallback: ${turnId}. Do not retry a stale reply.`
      : formatTurnHandoff(turnId)
    : '';
  const systemMessage = [bundle.systemMessage, handoff].filter(Boolean).join('\n\n');
  const chunks = splitIntoInjectChunks(systemMessage, 20480);
  if (chunks.length === 0) {
    return {};
  }

  return {
    injectSteps: chunks.map((chunk) => ({
      systemMessage: {
        systemMessage: chunk,
      },
    })),
  };
}

async function warmupEjsIfNeeded(storage: TavernStorage): Promise<void> {
  let config = storage.getConfig();
  if (!config.enabled || !config.activeCardId) return;
  const card = storage.getCard(config.activeCardId);
  if (!card) return;
  const preset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
  const lorebooks: Lorebook[] = config.activeLorebookIds
    .map((id) => storage.getLorebook(id))
    .filter((b): b is Lorebook => b !== null);
  if (hasEjsInAssets(card, preset, lorebooks)) {
    await initEjsSandbox();
  }
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  const payload: SessionStartInput = raw ? JSON.parse(raw) : {};
  const storage = new TavernStorage();
  await warmupEjsIfNeeded(storage);
  const result = handleSessionStart(payload, storage);
  process.stdout.write(JSON.stringify(result));
}

if (isDirectMain(import.meta.url)) {
  main().catch(() => {
    // Never crash the agent loop on hook error; fail open cleanly
    process.stdout.write(JSON.stringify({}));
  });
}
