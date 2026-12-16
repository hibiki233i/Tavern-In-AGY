import { isDirectMain } from './is-direct-main.js';
import { activePersonaSignature } from '../core/user-personas.js';
import { beginTurnHandoff, clearTurnHandoff, formatTurnHandoff, formatWriterDispatch } from '../core/story-turn-handoff.js';
import { publishRuntimeDataDirPointer, TavernStorage } from '../core/storage.js';
import {
  assemblePreInvocation,
  assembleSessionStart,
  hashText,
  splitIntoInjectChunks,
} from '../core/prompt-assembler.js';
import { hasEjsInAssets, initEjsSandbox } from '../core/ejs-engine.js';
import { applyMvuUpdates, computeMvuBlockSignature } from '../core/mvu-engine.js';
import { resolveRegexScripts } from '../core/regex-engine.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import { mergeChatAnalysisLorebooks, resolveActiveOpeningGreeting } from '../core/analyzer-engine.js';
import { resolveMemoryPluginConfig } from '../core/memory-engine.js';
import { getEffectiveDbBoundaryOrdinal } from '../core/table-db-engine.js';
import {
  resolveDirectorSubagentTypes,
  resolvePeriodicAnalyzerConfig,
  resolveTableDatabaseConfig,
  type Lorebook,
} from '../core/types.js';
import {
  enqueuePlotPlanSubagentJob,
  isPlotPlannerEffectivelyEnabled,
  isTableDbTriggerPlaceholder,
  loadActiveTableDbLorebook,
} from './table-db-runner.js';
import {
  ANALYZER_PROMPT_MARKER,
  clearPendingAnalyzerQueue,
  getFreshAnalyzerQueueInfo,
  hasActiveAnalyzerJobInFlight,
  isAnalyzerResumeCommand,
  isAnalyzerStopCommand,
  isAnalyzerSubagentPromptText,
  isAnalyzerTriggerPlaceholder,
  popAndBuildNextSubagentJob,
} from './analyzer-runner.js';
import { extractWaveOptions, readLastUserInputStamp, readRecentTranscriptTexts } from './transcript-reader.js';
import type { HookOutput } from './hook-session-start.js';

export interface PreInvocationInput {
  conversationId?: string;
  lastUserInput?: string;
  transcriptPath?: string;
  invocationNum?: number;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const SIDE_PANE_PLACEHOLDER_RE = /^第\s*#\d+\s*楼\s*·\s*开始演绎(?: \[([0-9a-f-]{36})\])?$/;

function isSidePanePlaceholder(text: string): boolean {
  return SIDE_PANE_PLACEHOLDER_RE.test(text.trim());
}

export function handlePreInvocation(
  payload: PreInvocationInput,
  storage = new TavernStorage(),
): HookOutput {
  const config = storage.getConfig();

  const lastUserInput = (payload.lastUserInput ?? '').trim();
  if (!lastUserInput) {
    return {};
  }

  const convId = payload.conversationId || 'default';

  // `/rp` / `/rp off` per-conversation binding: activates RP ONLY for this conversation window
  // (even before a card is selected), leaving all other normal AGY chats 100% untouched.
  const rpCmdMatch = /^\/rp(?:\s+(.*))?$/i.exec(lastUserInput);
  if (rpCmdMatch) {
    const arg = (rpCmdMatch[1] ?? '').trim().toLowerCase();
    const session = storage.getSession(convId);
    if (arg === 'off' || arg === 'stop' || arg === 'exit' || arg === 'close') {
      session.rpModeActive = false;
      storage.saveSession(session);
      const sharedOnUnbind = convId === 'default' ? session : storage.getSession('default');
      if (sharedOnUnbind.activeRpConversationId === convId || convId === 'default') {
        if (sharedOnUnbind.activeRpConversationId === convId) sharedOnUnbind.activeRpConversationId = undefined;
        clearTurnHandoff(sharedOnUnbind);
        storage.saveSession(sharedOnUnbind);
      }
    } else {
      session.rpModeActive = true;
      storage.saveSession(session);
      // Clear any orphaned side-pane staged input left behind from an unbound window
      // and publish activeRpConversationId so the external IM sidecar can target this RP window.
      const sharedOnBind = convId === 'default' ? session : storage.getSession('default');
      let dirtyShared = false;
      if (convId !== 'default' && sharedOnBind.activeRpConversationId !== convId) {
        sharedOnBind.activeRpConversationId = convId;
        dirtyShared = true;
      }
      if (
        sharedOnBind.stagedSidePaneInput ||
        sharedOnBind.stagedSidePaneInputAt ||
        sharedOnBind.stagedScriptPrompts ||
        sharedOnBind.stagedScriptPromptsAt
      ) {
        sharedOnBind.stagedSidePaneInput = undefined;
        sharedOnBind.stagedSidePaneInputAt = undefined;
        sharedOnBind.stagedSubmissionId = undefined;
        sharedOnBind.stagedScriptPrompts = undefined;
        sharedOnBind.stagedScriptPromptsAt = undefined;
        dirtyShared = true;
      }
      if (dirtyShared) {
        storage.saveSession(sharedOnBind);
      }
      if (!config.enabled) {
        storage.saveConfig({ enabled: true });
      }
    }
    return {};
  }

  // Skip other slash commands (e.g. /compact, /plan) so invoking a skill or command never triggers RP injection
  if (/^\/[a-z0-9_-]+(?:\s|$)/i.test(lastUserInput)) {
    return {};
  }

  if (!config.enabled || !config.activeCardId) {
    return {};
  }

  const card = storage.getCard(config.activeCardId);
  if (!card) {
    return {};
  }

  const session = storage.getSession(convId);
  const shared = convId === 'default' ? session : storage.getSession('default');

  // Sync latest live state & MVU statData written by MCP server ('default' shared store)
  if (convId !== 'default') {
    session.state = { ...session.state, ...shared.state };
    session.statData = { ...(shared.statData ?? {}) };
    // The commit signature lives on the shared store: without it a non-default conversation would
    // lose the "already applied" marker and re-apply the last turn's MVU blocks.
    if (shared.lastCommittedMvuSignature) {
      session.lastCommittedMvuSignature = shared.lastCommittedMvuSignature;
    }
  }

  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const analyzerEnabled = analyzerCfg.enabled;
  const tableDbEnabled = resolveTableDatabaseConfig(config.tableDatabase).enabled;
  const plotPlannerActive = isPlotPlannerEffectivelyEnabled(config);
  const anyBackgroundJobEnabled = analyzerEnabled || tableDbEnabled || plotPlannerActive;

  // In Director Mode, story-writer / story-analyzer subagent sessions are unlocked by SessionStart.
  // Never inject [Story Director] prompts into the subagent itself or overwrite shared dispatch fields.
  if (session.isAnalyzerSubagent) {
    return {};
  }
  // Self-rescue for story-analyzer subagent: active whenever any background engine is enabled OR a manual job is queued.
  if (
    (anyBackgroundJobEnabled || getFreshAnalyzerQueueInfo(storage).count > 0) &&
    !session.rpModeActive &&
    isAnalyzerSubagentPromptText(lastUserInput)
  ) {
    const rescued = popAndBuildNextSubagentJob(storage);
    session.isAnalyzerSubagent = true;
    session.isWriterSubagent = true;
    storage.saveSession(session);
    if (rescued) {
      const chunks = splitIntoInjectChunks(rescued.systemMessage, 20480);
      if (chunks.length > 0) {
        return {
          injectSteps: chunks.map((chunk) => ({
            systemMessage: { systemMessage: chunk },
          })),
        };
      }
    }
    return {};
  }
  if (config.directorMode && session.isWriterSubagent) {
    return {};
  }

  // Per-conversation isolation: only conversations explicitly bound via `/rp` (or a freshly forked branch / stateless turn) run RP hooks.
  // Normal AGY coding/Q&A windows remain 100% untouched even while the global switch is enabled.
  const pendingForkPeek = storage.peekPendingFork();
  if (!session.rpModeActive && pendingForkPeek && pendingForkPeek.cardId === card.id) {
    session.rpModeActive = true;
    storage.saveSession(session);
  }
  if (!session.rpModeActive && (config.directorMode || !config.statelessPerTurn)) {
    // Discard orphaned side-pane staged input if triggered from an unbound window so it can never hijack a later turn
    if (
      isSidePanePlaceholder(lastUserInput) &&
      (shared.stagedSidePaneInput || shared.stagedSidePaneInputAt || shared.stagedScriptPrompts || shared.stagedScriptPromptsAt)
    ) {
      shared.stagedSidePaneInput = undefined;
      shared.stagedSidePaneInputAt = undefined;
      shared.stagedSubmissionId = undefined;
      shared.stagedScriptPrompts = undefined;
      shared.stagedScriptPromptsAt = undefined;
      storage.saveSession(shared);
    }
    return {};
  }

  // Deduplicate multiple model invocations ONLY within the SAME user turn (explicit invocationNum > 1),
  // so sending the same short message (e.g. "继续") across consecutive turns never drops pendingDirectorInput.
  const placeholder = SIDE_PANE_PLACEHOLDER_RE.exec(lastUserInput);
  const submissionId = placeholder?.[1];
  const hasFreshStagedInput = Boolean(placeholder && shared.stagedSidePaneInput &&
    shared.stagedSubmissionId === submissionId && Date.now() - (shared.stagedSidePaneInputAt ?? 0) <= 300_000);
  // A late or canceled sidebar wakeup must never pick up a newer staged message.
  if (submissionId && (!config.directorMode || !hasFreshStagedInput)) return {};
  const inputHash = hashText(lastUserInput);
  if (
    session.lastUserInputHash === inputHash &&
    typeof payload.invocationNum === 'number' &&
    payload.invocationNum > 1
  ) {
    return {};
  }

  // Director Mode: main window acts as a lightweight dispatcher (story-director) and spawns a fresh
  // story-writer subagent per turn. Never inject RP prose/lore into the main window; cache the user input
  // with a 5-min TTL so the spawned story-writer subagent's SessionStart unlocks and injects full context.
  if (config.directorMode) {
    const currentUserStepStamp = readLastUserInputStamp(payload.transcriptPath);
    const isFromSidePanePlaceholder = Boolean(placeholder);

    // 1. Exact same-turn deduplication via transcript USER_INPUT step stamp:
    // suppresses ALL follow-up PreInvocation calls within the same user turn
    // (after invoke_subagent, on subagent wakeup, and after manage_subagents kill)
    // without ever touching staged/pending writer input.
    if (currentUserStepStamp && session.lastDispatchedUserStep === currentUserStepStamp) {
      if (shared.directorTurnState === 'committed') {
        shared.directorTurnState = 'idle';
        storage.saveSession(shared);
      }
      return {};
    }

    // 2. Exact same-stage deduplication: if this exact side-pane staged input was already dispatched
    // (e.g. Call 2 after invoke_subagent returns, BEFORE writer SessionStart consumes it), return {} immediately!
    if (
      hasFreshStagedInput &&
      shared.stagedSidePaneInputAt !== undefined &&
      session.lastDispatchedStagedAt === shared.stagedSidePaneInputAt
    ) {
      return {};
    }

    // 3. Fallback same-turn deduplication when transcriptPath is absent:
    // - While directorTurnState === 'dispatched' with same inputHash (even if SessionStart has NOT yet
    //   consumed pendingDirectorInput!), return {} immediately so follow-up tool calls NEVER overwrite
    //   staged input or inject duplicate router prompts.
    // - On reactive wakeup after commit or post-commit kill-tool return (within 30s and no fresh stage),
    //   return {} cleanly.
    const sameInputAsLast = session.lastUserInputHash === inputHash;
    if (sameInputAsLast && !hasFreshStagedInput) {
      if (shared.directorTurnState === 'dispatched' &&
          Date.now() - (shared.lastTurnPersona?.startedAt ?? shared.pendingDirectorInputAt ?? 0) <= 300_000) {
        return {};
      }
      if (shared.directorTurnState === 'committed') {
        shared.directorTurnState = 'idle';
        storage.saveSession(shared);
        return {};
      }
      if (
        shared.directorCommittedAt &&
        Date.now() - shared.directorCommittedAt <= 30_000
      ) {
        return {};
      }
    }

    // Manual trigger placeholders must NEVER fall through to story-writer as literal story prose
    // even when auto switches are OFF!
    const isManualBgPlaceholder =
      isAnalyzerTriggerPlaceholder(lastUserInput) || isTableDbTriggerPlaceholder(lastUserInput);
    const freshBgQueue = anyBackgroundJobEnabled || isManualBgPlaceholder
      ? getFreshAnalyzerQueueInfo(storage)
      : { count: 0, newestCreatedAt: 0, oldestCreatedAt: 0 };

    if (anyBackgroundJobEnabled || isManualBgPlaceholder) {
      // OOC stop/cancel analysis command: clear queued jobs without treating it as RP input
      if (anyBackgroundJobEnabled && isAnalyzerStopCommand(lastUserInput)) {
        const cleared = clearPendingAnalyzerQueue(storage);
        session.lastUserInputHash = inputHash;
        session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
        storage.saveSession(session);
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  `[Story Director · OOC] The user asked to stop background archive analysis / table tasks. Cleared ${cleared} pending job(s). Do NOT dispatch story-writer or story-analyzer; reply concisely confirming the queue has been cleared.`,
              },
            },
          ],
        };
      }

      // Direct manual trigger or OOC resume command for background analyzer / TableDB subagent
      if (
        isManualBgPlaceholder ||
        (freshBgQueue.count > 0 && isAnalyzerResumeCommand(lastUserInput))
      ) {
        // Guard: if a story-analyzer subagent is ALREADY actively running this turn (e.g. PreInvocation
        // fired on invocationNum=1 right after invoke_subagent returned), do NOT inject a second router
        // prompt that could trick the director into killing the in-flight subagent!
        if (hasActiveAnalyzerJobInFlight(storage)) {
          return {};
        }
        if (freshBgQueue.count <= 0) {
          return {};
        }
        // Clear any stale writer input so story-analyzer is never hijacked
        shared.pendingDirectorInput = undefined;
        shared.pendingDirectorInputAt = undefined;
        storage.saveSession(shared);

        const analyzerModel = analyzerCfg.subagentModel;
        const { analyzerType } = resolveDirectorSubagentTypes(config.directorSubagentType);
        session.lastUserInputHash = inputHash;
        session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
        storage.saveSession(session);
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  `[Story Director · Analysis Router] There are ${freshBgQueue.count} queued background archive analysis task(s). Do NOT dispatch story-writer. Dispatch \`${analyzerType}\` via invoke_subagent(TypeName="${analyzerType}", Role="Story Background Analyzer", Model="${analyzerModel}", Prompt="${ANALYZER_PROMPT_MARKER} 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。"), wait for completion, kill the subagent, repeat while [REMAINING:N] > 0 (max 6 tasks), then reply with a concise 1-line summary.`,
              },
            },
          ],
        };
      }
    }

    // OOC panel-open request inside an active RP window -> open reader directly without dispatching a writer
    if (
      /^(?:帮我|请)?(?:打开|呼出|显示|重开|开启).*(?:侧边栏|面板|阅读器)|^open\s+(?:the\s+)?(?:side[- ]?pane|panel|reader)\b/i.test(
        lastUserInput,
      )
    ) {
      session.lastUserInputHash = inputHash;
      session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
      storage.saveSession(session);
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                '[Story Director · OOC] The user is asking to open the side-pane story reader. Call call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_open_panel", Arguments={}) directly. Do NOT dispatch a writer subagent.',
            },
          },
        ],
      };
    }

    // Direct channel: if side-pane staged the real input, NEVER delete or overwrite it here—
    // SessionStart is the sole consumer of stagedSidePaneInput/pendingDirectorInput, and
    // story_commit_turn is the sole consumer of lastUserInputForCommit.
    if (hasFreshStagedInput) {
      const staged = shared.stagedSidePaneInput!;
      shared.pendingDirectorInput = staged;
      shared.pendingDirectorInputAt = shared.stagedSidePaneInputAt ?? Date.now();
      const hasFreshScriptPrompts =
        Array.isArray(shared.stagedScriptPrompts) &&
        shared.stagedScriptPrompts.length > 0 &&
        Date.now() - (shared.stagedScriptPromptsAt ?? 0) <= 300_000;
      shared.pendingDirectorScriptPrompts = hasFreshScriptPrompts ? shared.stagedScriptPrompts : undefined;
    } else if (isFromSidePanePlaceholder) {
      // P0-3 guard: an orphaned/expired side-pane placeholder must NEVER be treated as literal story input
      return {};
    } else {
      // User typed a real message directly in the main chatbox: never let stale stagedSidePaneInput hijack it
      if (shared.stagedSidePaneInput || shared.stagedSidePaneInputAt || shared.stagedScriptPrompts || shared.stagedScriptPromptsAt) {
        shared.stagedSidePaneInput = undefined;
        shared.stagedSidePaneInputAt = undefined;
        shared.stagedSubmissionId = undefined;
        shared.stagedScriptPrompts = undefined;
        shared.stagedScriptPromptsAt = undefined;
      }
      shared.pendingDirectorInput = lastUserInput;
      shared.pendingDirectorInputAt = Date.now();
      shared.pendingDirectorScriptPrompts = undefined;
      shared.lastTurnSource = 'chat';
      shared.lastTurnImTarget = undefined;
    }

    if (convId !== 'default') {
      shared.activeRpConversationId = convId;
    }
    const turnId = beginTurnHandoff(shared, config, resolveStoryKey(card.id, config.activeChatSlots?.[card.id]), shared.pendingDirectorInput);
    shared.directorOriginConversationId = convId;
    shared.activeSubmissionId = hasFreshStagedInput ? submissionId : undefined;
    shared.directorTurnState = 'dispatched';
    shared.directorCommittedAt = undefined;
    session.lastUserInputHash = inputHash;
    session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
    session.lastDispatchedStagedAt = hasFreshStagedInput ? shared.stagedSidePaneInputAt : undefined;
    storage.saveSession(shared);
    if (convId !== 'default') {
      storage.saveSession(session);
    }
    const { writerType, analyzerType } = resolveDirectorSubagentTypes(config.directorSubagentType);
    const postCommitAnalysisNote =
      (analyzerEnabled || tableDbEnabled) && analyzerCfg.executor === 'subagent'
        ? ` If the writer reply includes [PENDING_ANALYSIS:<count> model=<tier>...] (optional type=<agent>), dispatch \`${analyzerType}\` (or the specified type) via invoke_subagent(TypeName="${analyzerType}", Role="Story Background Analyzer", Model="<tier>", Prompt="${ANALYZER_PROMPT_MARKER} 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。"), wait for completion, kill it, repeat while [REMAINING:N] > 0 (max 6 tasks), then strip the tag and reply with only the 1-line floor index.`
        : '';
    if (plotPlannerActive && shared.pendingDirectorInput) {
      const activeSlotForPlot = config.activeChatSlots?.[card.id] || 'default';
      const storyKeyForPlot = resolveStoryKey(card.id, activeSlotForPlot);
      if (analyzerCfg.executor === 'external_api') {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  `[Story Director · Two-Stage Plot + Turn Router] Step 1: Run pre-generation plot planning via call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_get_state", Arguments={"runPlotPlan": true}). Step 2: Immediately delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer", Prompt=${JSON.stringify(formatWriterDispatch(turnId))}), wait for completion, clean up the subagent, and reply with only the 1-line floor index.`,
              },
            },
          ],
        };
      }
      enqueuePlotPlanSubagentJob(storage, {
        storyKey: storyKeyForPlot,
        cardId: card.id,
        userInput: shared.pendingDirectorInput,
        inputHash: hashText(shared.pendingDirectorInput),
      });
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                `[Story Director · Two-Stage Plot + Turn Router] Step 1: Dispatch \`${analyzerType}\` via invoke_subagent(TypeName="${analyzerType}", Role="Story Plot Planner", Model="${analyzerCfg.subagentModel}", Prompt="${ANALYZER_PROMPT_MARKER} 执行前置剧情规划并通过 story_update_state 提交结果。"), wait for completion, and immediately kill that subagent. Step 2: Immediately delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer", Prompt=${JSON.stringify(formatWriterDispatch(turnId))}), wait for completion, clean up the subagent, and reply with only the 1-line floor index.${postCommitAnalysisNote}`,
            },
          },
        ],
      };
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[Story Director · Turn Router] Delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer", Prompt=${JSON.stringify(formatWriterDispatch(turnId))}), wait for completion, clean up the subagent, and reply with only the 1-line floor index.${postCommitAnalysisNote}`,
          },
        },
      ],
    };
  }

  // Non-director same-turn deduplication via transcript USER_INPUT step stamp
  // prevents a 2nd PreInvocation injection right after story_commit_turn returns within the same user turn.
  const nonDirectorUserStep = readLastUserInputStamp(payload.transcriptPath);
  if (nonDirectorUserStep && session.lastDispatchedUserStep === nonDirectorUserStep) {
    return {};
  }

  const preset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
  const lorebooks: Lorebook[] = config.activeLorebookIds
    .map((id) => storage.getLorebook(id))
    .filter((b): b is Lorebook => b !== null);

  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const chatAnalysisLorebook = analyzerEnabled
    ? storage.getChatAnalysisLorebook(storyKey)
    : null;
  const tableDbLorebook = tableDbEnabled
    ? loadActiveTableDbLorebook(storage, storyKey)
    : null;
  const mergedBooks = chatAnalysisLorebook
    ? mergeChatAnalysisLorebooks(card.embeddedLorebook, lorebooks, chatAnalysisLorebook)
    : { embeddedLorebook: card.embeddedLorebook, lorebooks };
  const effectivePreLorebooks = tableDbLorebook
    ? [...mergedBooks.lorebooks, tableDbLorebook]
    : mergedBooks.lorebooks;
  const effectiveCard =
    mergedBooks.embeddedLorebook !== card.embeddedLorebook
      ? { ...card, embeddedLorebook: mergedBooks.embeddedLorebook }
      : card;

  const scopeSwitched = session.sessionStartCardId !== card.id ||
    (session.sessionStartStoryKey !== undefined && session.sessionStartStoryKey !== storyKey) ||
    session.sessionStartContextEpoch !== shared.storyContextEpoch;
  // Host transcript belongs to the conversation, not the selected save.
  // On a save change ignore its tail and rebuild from the selected JSONL instead.
  const loadedTurns = scopeSwitched ? new StoryLogStore(storage.rootDir).readTurns(storyKey) : undefined;
  if (loadedTurns) {
    session.recentMessages = loadedTurns.slice(-10).flatMap(t => [t.userMessage, t.narrative].filter((x): x is string => Boolean(x)));
    session.injectedLorebookTurns = {};
    session.lastStateInjectedHash = '';
    session.lastFallbackMvuSignature = undefined;
  }
  // Defensively merge transcript texts with local recentMessages cache
  const transcriptTexts = loadedTurns ? [] : readRecentTranscriptTexts(payload.transcriptPath, 30);
  const latestOptions = extractWaveOptions(transcriptTexts);
  if (latestOptions.length > 0) {
    session.latestOptions = latestOptions;
  }

  // Fallback ONLY: apply `<update>` blocks that `story_commit_turn` has not already applied.
  // `story_commit_turn` is the primary delivery channel and remembers the signature of what it
  // applied; re-applying here would double-count non-idempotent ops (`_.add` / `_.insert`) each turn.
  //
  // Three scope guards, because the transcript is conversation-scoped and keeps the PREVIOUS
  // playthrough's assistant text after switching card OR chat slot:
  //   1. `scopeSwitched` — never apply a tail that belongs to the card we just left.
  //   2. `tailFromOtherScope` — covers the turn after the switch (e.g. user sends twice before the
  //      model replies): the last COMMITTED payload names its card#slot, so a mismatch proves the
  //      tail is still the old playthrough's text.
  //   3. Signatures are scoped by card#slot, so an identical `<update>` payload from another
  //      playthrough (common with template MVU cards) is not mistaken for "already applied".
  const streamScope = `${card.id}#${activeSlot}`;
  const committedSig = session.lastCommittedMvuSignature ?? '';
  const sigSep = committedSig.indexOf('|');
  const committedScope = sigSep > 0 ? committedSig.slice(0, sigSep) : '';
  const committedHash = sigSep > 0 ? committedSig.slice(sigSep + 1) : '';
  const lastText = transcriptTexts[transcriptTexts.length - 1];
  const lastMvuSig = lastText ? computeMvuBlockSignature(lastText) : '';
  const lastMvuKey = lastMvuSig ? `${streamScope}|${lastMvuSig}` : '';
  // Only suppress a cross-scope tail when it still carries the exact payload committed under that
  // other scope; once a fresh distinct `<update>` appears in the new playthrough, clear the stale
  // marker so non-director fallback never gets locked out permanently.
  const tailFromOtherScope =
    Boolean(committedScope) &&
    committedScope !== streamScope &&
    Boolean(committedHash) &&
    lastMvuSig === committedHash;
  let clearedStaleCommittedSig = false;
  if (!scopeSwitched && !tailFromOtherScope && lastText && lastMvuKey) {
    if (committedScope && committedScope !== streamScope) {
      session.lastCommittedMvuSignature = undefined;
      clearedStaleCommittedSig = true;
    }
    const alreadyApplied =
      lastMvuKey === session.lastCommittedMvuSignature ||
      lastMvuKey === session.lastFallbackMvuSignature;
    if (!alreadyApplied) {
      const mvuRes = applyMvuUpdates(session.statData, lastText);
      if (mvuRes.appliedCount > 0) {
        session.statData = mvuRes.statData;
        session.lastFallbackMvuSignature = lastMvuKey;
      }
    }
  }

  const nextRecent = [...session.recentMessages, lastUserInput].slice(-20);
  const scanMessages = transcriptTexts.length > 0
    ? [...transcriptTexts.slice(-10), lastUserInput]
    : nextRecent;

  // Fallback: if SessionStart was missed (e.g. user selected card/preset after opening the window,
  // or switched cards mid-session), inject the full SessionStart bundle right before L2/L3!
  const personaSignature = activePersonaSignature(config);
  const currentPresetId = preset?.id ?? '';
  let sessionStartPrefix = '';
  if (
    scopeSwitched ||
    session.sessionStartPresetId !== currentPresetId ||
    session.sessionStartPersonaSignature !== personaSignature
  ) {
    let resumedStoryBlock = '';
    const storyLog = new StoryLogStore(storage.rootDir);
    const activeRegexScripts = resolveRegexScripts(storage.getGlobalRegexScripts(), preset, card);
    // Peek before consuming: a fork staged for a DIFFERENT card must stay on disk so switching back
    // to that card can still resume it. Consuming unconditionally silently destroyed the payload.
    const pendingForkNow = storage.peekPendingFork();
    const pendingFork =
      pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
    const preMemCfg = resolveMemoryPluginConfig(config.memoryPlugin);
    const preDbState = tableDbEnabled ? storage.getStoryTableDatabase(storyKey) : null;
    const preTakeoverActive = Boolean(
      preMemCfg.enabled &&
        preMemCfg.longTermMode === 'table_db_takeover' &&
        tableDbEnabled &&
        tableDbLorebook,
    );
    const preDbCoveredOrdinal = preTakeoverActive
      ? getEffectiveDbBoundaryOrdinal(preDbState)
      : 0;
    const preHasOpening = Boolean(
      resolveActiveOpeningGreeting(card, config.activeGreetingIndices?.[storyKey] ?? 0),
    );

    if (pendingFork) {
      session.state = { ...session.state, ...pendingFork.state };
      if (pendingFork.statData) {
        session.statData = { ...pendingFork.statData };
      }
      resumedStoryBlock = storyLog.formatForForkResume(
        pendingFork.turns,
        card.name,
        config.legacyUserName || config.userName || 'User',
        {
          maxContextTokens: 150_000,
          memoryPlugin: config.memoryPlugin,
          tableDbTakeoverActive: preTakeoverActive,
          tableDbCoveredOrdinal: preDbCoveredOrdinal,
          hasOpeningGreeting: preHasOpening,
        },
        activeRegexScripts,
      );
    } else {
      const existingTurns = loadedTurns ?? storyLog.readTurns(storyKey);
      if (existingTurns.length > 0) {
        resumedStoryBlock = storyLog.formatForForkResume(
          existingTurns,
          card.name,
          config.legacyUserName || config.userName || 'User',
          {
            maxContextTokens: 150_000,
            memoryPlugin: config.memoryPlugin,
            tableDbTakeoverActive: preTakeoverActive,
            tableDbCoveredOrdinal: preDbCoveredOrdinal,
            hasOpeningGreeting: preHasOpening,
          },
          activeRegexScripts,
        );
      }
    }

    const startBundle = assembleSessionStart({
      config,
      card: effectiveCard,
      preset,
      lorebooks: effectivePreLorebooks,
      session,
      resumedStoryBlock,
      // Scan with the same buffer PreInvocation is about to use, so this fallback bundle honors
      // keyword-triggered entries and their SillyTavern slots instead of injecting constants only.
      recentTurnTexts: scanMessages,
      tableDbEnabled: tableDbEnabled && Boolean(tableDbLorebook),
    });
    session.variables = startBundle.variables;
    session.statData = startBundle.statData;
    session.sessionStartCardId = card.id;
    session.sessionStartPresetId = currentPresetId;
    session.sessionStartPersonaSignature = personaSignature;
    if (config.enablePostHistoryInjection) {
      session.lastPostHistoryTurn = session.turnCount + 1;
    }
    // Record what this bundle injected so the PreInvocation scan right below honors the cooldown
    // instead of appending the same entries again as `[Triggered World Info]`.
    for (const key of startBundle.triggeredLorebookKeys) {
      session.injectedLorebookTurns[key] = session.turnCount + 1;
    }
    sessionStartPrefix = startBundle.systemMessage;
  }

  const hasFreshNonDirectorScriptPrompts =
    Array.isArray(shared.stagedScriptPrompts) &&
    shared.stagedScriptPrompts.length > 0 &&
    Date.now() - (shared.stagedScriptPromptsAt ?? 0) <= 300_000;
  const scriptInjectedPrompts = hasFreshNonDirectorScriptPrompts ? shared.stagedScriptPrompts : undefined;

  const bundle = assemblePreInvocation({
    config,
    card: effectiveCard,
    preset,
    lorebooks: effectivePreLorebooks,
    session,
    recentMessages: scanMessages,
    scriptInjectedPrompts,
    tableDbEnabled: tableDbEnabled && Boolean(tableDbLorebook),
  });

  session.sessionStartStoryKey = storyKey;
  session.sessionStartContextEpoch = shared.storyContextEpoch;
  session.turnCount += 1;
  session.lastUserInputHash = inputHash;
  session.lastDispatchedUserStep = nonDirectorUserStep ?? undefined;
  session.recentMessages = nextRecent;
  session.variables = bundle.variables;
  for (const key of bundle.triggeredLorebookKeys) {
    session.injectedLorebookTurns[key] = session.turnCount;
  }
  if (bundle.injectedPostHistory) {
    session.lastPostHistoryTurn = session.turnCount;
  }
  if (bundle.injectedState) {
    session.lastStateInjectedHash = bundle.stateHash;
  }

  storage.saveSession(session);
  const sharedForCommit = storage.getSession('default');
  const turnId = beginTurnHandoff(sharedForCommit, config, storyKey, lastUserInput);
  sharedForCommit.activeSubmissionId = undefined;
  if (sharedForCommit.stagedScriptPrompts || sharedForCommit.stagedScriptPromptsAt) {
    sharedForCommit.stagedScriptPrompts = undefined;
    sharedForCommit.stagedScriptPromptsAt = undefined;
  }
  if (clearedStaleCommittedSig && sharedForCommit.lastCommittedMvuSignature === committedSig) {
    sharedForCommit.lastCommittedMvuSignature = undefined;
  }
  storage.saveSession(sharedForCommit);

  const scopeNote = scopeSwitched
    ? '[Active Playthrough] Continue only from the selected save below. Ignore story details from any older save earlier in this host conversation.'
    : '';
  const combinedMessage = [scopeNote, sessionStartPrefix, bundle.systemMessage, formatTurnHandoff(turnId)]
    .filter((s) => s && s.trim().length > 0)
    .join('\n\n---\n\n');

  const chunks = splitIntoInjectChunks(combinedMessage, 20480);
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
  const config = storage.getConfig();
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
  const payload: PreInvocationInput = raw ? JSON.parse(raw) : {};
  const storage = new TavernStorage();
  publishRuntimeDataDirPointer(storage.rootDir);
  await warmupEjsIfNeeded(storage);
  const result = handlePreInvocation(payload, storage);
  process.stdout.write(JSON.stringify(result));
}

if (isDirectMain(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({}));
  });
}
