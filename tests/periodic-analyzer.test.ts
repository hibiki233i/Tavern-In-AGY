import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractCardAnalyzerConfig,
  normalizeAnalyzerConfigData,
  resolveActiveAnalyzerPreset,
} from '../src/core/analyzer-config.js';
import {
  applyAnalyzerOutputToLorebook,
  assembleAnalyzerTaskPrompt,
  buildIncrementalRead,
  countStoryOrdinals,
  createDefaultStoryAnalyzerState,
  createEmptyChatAnalysisLorebook,
  mergeChatAnalysisLorebooks,
  restoreAnalyzerSnapshot,
  resyncAnalyzerStateAfterRollback,
} from '../src/core/analyzer-engine.js';
import {
  FALLBACK_CONSTRAINT_GUIDELINE,
  sanitizeAnalyzerOutput,
} from '../src/core/analyzer-sanitizer.js';
import {
  checkKeywordScan,
  collectDueTasks,
  computeCycleLength,
  computeCyclePosition,
} from '../src/core/analyzer-scheduler.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import type { CharacterCard, Lorebook, StoryTurn } from '../src/core/types.js';
import {
  ANALYZER_TRIGGER_PLACEHOLDER,
  buildAnalyzerStatusSnapshot,
  commitSubagentAnalysisResult,
  evaluateAnalyzerAfterTurnCommit,
  fetchAnalyzerExternalModels,
  rollbackAnalyzerOutput,
  runManualAnalyzerTasks,
  syncAnalyzerOnHistoryMutation,
} from '../src/agy/analyzer-runner.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];

function createTempStorage(): TavernStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-analyzer-test-'));
  tempDirs.push(dir);
  return new TavernStorage(dir);
}

function makeSyntheticRubyCard(): CharacterCard {
  const embeddedLorebook: Lorebook = {
    id: 'embedded-campus',
    name: 'Campus Book',
    scanDepth: 4,
    tokenBudget: 4096,
    recursiveScanning: false,
    maxRecursionSteps: 0,
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: '1',
        keys: ['校园_世界观'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: true,
        content: '海滨国际学院秋季学期背景。',
        comment: '世界观',
        enabled: true,
        order: 10,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '2',
        keys: ['林浅_档案'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: true,
        content: '林浅是美术社指导老师，平时严格守时。',
        comment: '林浅档案',
        enabled: true,
        order: 20,
        position: 'after_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '3',
        keys: ['林浅_动态状态'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: true,
        content: '静态初始状态（应被动态档案遮蔽）',
        comment: '初始静态状态',
        enabled: true,
        order: 90,
        position: 'in_chat',
        depth: 4,
        role: 'system',
        excludeRecursion: true,
        preventRecursion: true,
        delayUntilRecursion: false,
      },
      {
        uid: '10',
        keys: ['开局基线_提示词'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content:
          '任务：记录{{user}}开局基线。\n世界：{{worldRef}}\n正文：\n{{recentMessages}}\n输出YAML。',
        comment: '[RUBY提示词] 开局基线',
        enabled: false,
        order: 200,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '11',
        keys: ['林浅_状态_提示词'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content:
          '约束：{{constraintLibrary}}\n开局：{{startupOutput}}\n档案：{{linProfile}}\n上次：{{task_1_Output}}\n正文：\n{{recentMessages}}',
        comment: '[RUBY提示词] 林浅动态',
        enabled: false,
        order: 201,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '12',
        keys: ['社团账本_提示词'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content:
          '开局：{{startupOutput}}\n林浅最新：{{task_1_Output}}\n上次账本：{{task_2_Output}}\n正文：\n{{recentMessages}}',
        comment: '[RUBY提示词] 社团账本',
        enabled: false,
        order: 202,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '13',
        keys: ['周宁_动态_提示词'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content: '开局：{{startupOutput}}\n正文：\n{{recentMessages}}',
        comment: '[RUBY提示词] 周宁动态',
        enabled: false,
        order: 203,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
      {
        uid: '14',
        keys: ['约束库'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content: '<CARD_CONSTRAINT>卡片自定义反八股约束规范</CARD_CONSTRAINT>',
        comment: '[RUBY参考] 约束库',
        enabled: false,
        order: 210,
        position: 'before_char',
        role: 'system',
        excludeRecursion: false,
        preventRecursion: false,
        delayUntilRecursion: false,
      },
    ],
  };

  return {
    id: 'card-campus-ruby',
    name: '画室物语',
    description: '海滨画室日常互动故事。',
    personality: '克制细腻',
    scenario: '秋季写生周',
    firstMessage: '【开局阶段：日常初始】傍晚画室里弥漫着松节油的气味，林浅正在整理画架。',
    alternateGreetings: ['【开局阶段：熟悉搭档】画室的窗户半开，林浅把钥匙递给了{{user}}。'],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    tags: [],
    embeddedLorebook,
    customExtensions: {
      RubyAnalyzer: {
        charName: '画室物语',
        presets: [
          {
            id: 'default',
            name: '8轮错峰方案',
            description: '开局1-2，配角6，主角7，账本8',
            referencePool: [
              { entryKey: '校园_世界观', varName: 'worldRef', label: '世界观' },
              { entryKey: '林浅_档案', varName: 'linProfile', label: '林浅档案' },
            ],
            startupTask: {
              enabled: true,
              displayName: '开局基线',
              triggerFloors: [1, 2],
              cyclePositions: [1, 2],
              promptKey: '开局基线_提示词',
              outputKey: '校园_开局基线',
              extraKeys: '',
              outputVarName: 'startupOutput',
              enableJailbreak: true,
              outputConstant: true,
              outputDisable: 0,
              selective: false,
              selectiveKeys: [],
              noRecursion: true,
              position: 1,
              depth: 4,
              order: 95,
              useReferences: ['worldRef'],
              useOutputs: [],
              keywordScanEnabled: false,
              keywordScanKeywords: [],
            },
            tasks: [
              {
                id: 1,
                enabled: true,
                displayName: '林浅动态状态',
                cyclePositions: [7],
                promptKey: '林浅_状态_提示词',
                outputKey: '林浅_动态状态',
                extraKeys: '林浅,林老师',
                outputVarName: 'task_1_Output',
                enableJailbreak: true,
                outputConstant: true,
                outputDisable: 0,
                selective: false,
                selectiveKeys: [],
                noRecursion: true,
                position: 4,
                depth: 4,
                order: 100,
                useReferences: ['constraintLibrary', 'linProfile'],
                useOutputs: ['startupOutput', 'task_1_Output'],
                keywordScanEnabled: false,
                keywordScanKeywords: [],
              },
              {
                id: 2,
                enabled: true,
                displayName: '社团账本',
                cyclePositions: [8],
                promptKey: '社团账本_提示词',
                outputKey: '社团_进阶账本',
                extraKeys: '画室,社团',
                outputVarName: 'task_2_Output',
                enableJailbreak: true,
                outputConstant: true,
                outputDisable: 0,
                selective: false,
                selectiveKeys: [],
                noRecursion: true,
                position: 4,
                depth: 4,
                order: 101,
                useReferences: [],
                useOutputs: ['startupOutput', 'task_1_Output', 'task_2_Output'],
                keywordScanEnabled: false,
                keywordScanKeywords: [],
              },
              {
                id: 3,
                enabled: true,
                displayName: '周宁动态',
                cyclePositions: [6],
                promptKey: '周宁_动态_提示词',
                outputKey: '周宁_动态',
                extraKeys: '周宁,宁姐',
                outputVarName: 'task_3_Output',
                enableJailbreak: true,
                outputConstant: false,
                outputDisable: 0,
                selective: true,
                // Note: selectiveKeysEnabled intentionally omitted (matches real RUBY v3 cards!)
                selectiveKeys: ['周宁', '宁姐'],
                noRecursion: true,
                position: 1,
                depth: 4,
                order: 110,
                useReferences: [],
                useOutputs: ['startupOutput'],
                keywordScanEnabled: true,
                keywordScanKeywords: ['周宁', '宁姐'],
              },
            ],
          },
        ],
        activePresetId: 'default',
        jailbreak: {
          items: [
            {
              id: 'sys_1',
              enabled: true,
              position: 'beforeUser',
              role: 'system',
              content: '正在执行后台状态更新（{{taskType}}），严格基于增量正文更新。',
            },
            {
              id: 'tail_1',
              enabled: true,
              position: 'tail',
              role: 'user',
              content: '请直接输出 YAML 代码块，不要输出开场白。',
            },
          ],
        },
      },
    },
    importedAt: new Date().toISOString(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Periodic Analyzer (clean-room RUBY v1/v2/v3 parity)', () => {
  it('normalizes v1, v2, and v3 configs and enforces selectiveKeysEnabled gating', () => {
    const card = makeSyntheticRubyCard();
    const cfg = extractCardAnalyzerConfig(card);
    expect(cfg).not.toBeNull();
    const preset = resolveActiveAnalyzerPreset(cfg!);
    expect(preset.name).toBe('8轮错峰方案');
    expect(computeCycleLength(preset.startupTask, preset.tasks)).toBe(8);
    expect(preset.tasks[2].selective).toBe(true);
    expect(preset.tasks[2].selectiveKeysEnabled).toBe(false);

    // v1 legacy layout (no presets array)
    const v1 = normalizeAnalyzerConfigData({
      tasks: [{ id: 1, enabled: true, triggerFloor: 5, promptKey: 'p1', outputKey: 'o1' }],
      referencePool: [{ entryKey: 'r1', varName: 'ref1' }],
    });
    expect(v1).not.toBeNull();
    expect(v1!.presets[0].tasks[0].cyclePositions).toEqual([5]);
  });

  it('aligns opening greeting (#0) as ordinal 1 so Turn #1 triggers startupTask [1,2] and reads greeting', () => {
    const card = makeSyntheticRubyCard();
    const cfg = extractCardAnalyzerConfig(card)!;
    const preset = resolveActiveAnalyzerPreset(cfg);
    const turns: StoryTurn[] = [
      {
        turnId: 't1',
        index: 1,
        userMessage: '我帮老师把画板搬到窗边。',
        narrative: '林浅点点头，把颜料盒放到了桌上。',
        createdAt: new Date().toISOString(),
      },
    ];
    const totalOrd = countStoryOrdinals(turns, card.firstMessage);
    expect(totalOrd).toBe(2);
    expect(computeCyclePosition(2, 8)).toBe(2);

    const { due } = collectDueTasks({
      preset,
      baselineOrdinal: 1,
      currentOrdinal: 2,
      triggeredKeys: new Set(),
    });
    expect(due.map((d) => d.taskKey)).toEqual(['startup']);

    const inc = buildIncrementalRead({
      openingGreeting: card.firstMessage,
      turns,
      charName: card.name,
      userName: '小明',
      bookmark: 0,
      customTags: [],
      task: preset.startupTask,
      useMemorySummary: false,
      unlimitedInputChars: false,
    });
    expect(inc.startFloor).toBe(1);
    expect(inc.endFloor).toBe(2);
    expect(inc.count).toBe(2);
    expect(inc.rawText).toContain('【开局阶段：日常初始】');
    expect(inc.rawText).toContain('【小明】我帮老师把画板搬到窗边。');
    expect(inc.rawText).toContain('林浅点点头');
  });

  it('assembles prompts with card constraintLibrary override, （未设定） sentinel, and card framing rules', () => {
    const card = makeSyntheticRubyCard();
    const cfg = extractCardAnalyzerConfig(card)!;
    const preset = resolveActiveAnalyzerPreset(cfg);
    const task1 = preset.tasks[0];
    const inc = buildIncrementalRead({
      openingGreeting: card.firstMessage,
      turns: [],
      charName: card.name,
      userName: '小明',
      bookmark: 0,
      customTags: [],
      task: task1,
      useMemorySummary: false,
      unlimitedInputChars: false,
    });

    const assembled = assembleAnalyzerTaskPrompt({
      card,
      cardConfig: cfg,
      preset,
      taskKey: 'task_1',
      task: task1,
      chatLorebook: null,
      externalLorebooks: [],
      incremental: inc,
      userName: '小明',
      respectCardFraming: true,
    });
    expect('error' in assembled).toBe(false);
    if ('error' in assembled) return;

    // Card's own 约束库 entry overrides builtin fallback
    expect(assembled.messages[0].role).toBe('system');
    expect(assembled.messages[0].content).toContain('林浅动态状态');
    expect(assembled.messages[1].content).toContain('<CARD_CONSTRAINT>卡片自定义反八股约束规范</CARD_CONSTRAINT>');
    expect(assembled.messages[1].content).not.toContain(FALLBACK_CONSTRAINT_GUIDELINE);
    // Missing prior output (startupOutput) resolves to RUBY's exact （未设定） sentinel;
    // existing static charBook entry with same outputKey is read as initial baseline before first overwrite
    expect(assembled.messages[1].content).toContain('开局：（未设定）');
    expect(assembled.messages[1].content).toContain('上次：静态初始状态（应被动态档案遮蔽）');
    expect(assembled.messages[2].role).toBe('user');
    expect(assembled.messages[2].content).toContain('直接输出 YAML 代码块');

    // When card lacks 约束库, clean-room fallback guideline is injected
    const cardWithoutConstraint: CharacterCard = {
      ...card,
      embeddedLorebook: {
        ...card.embeddedLorebook!,
        entries: card.embeddedLorebook!.entries.filter((e) => !e.keys.includes('约束库')),
      },
    };
    const fallbackRes = assembleAnalyzerTaskPrompt({
      card: cardWithoutConstraint,
      cardConfig: cfg,
      preset,
      taskKey: 'task_1',
      task: task1,
      chatLorebook: null,
      externalLorebooks: [],
      incremental: inc,
      userName: '小明',
      respectCardFraming: false,
    });
    expect('error' in fallbackRes).toBe(false);
    if (!('error' in fallbackRes)) {
      expect(fallbackRes.messages[1].content).toContain('[分析写作约束基线]');
    }
  });

  it('sanitizes clichés idempotently without breaking YAML indentation', () => {
    const raw = [
      '状态:',
      '  评价: 她似乎非常紧张，不是权谋手段，而是市井直觉，在情感天平上加了一枚砝码。',
      '  神态: 嘴角微微上扬，眼底闪过一丝波动。',
    ].join('\n');
    const first = sanitizeAnalyzerOutput(raw);
    expect(first.removed.length).toBeGreaterThan(0);
    expect(first.text).not.toContain('似乎');
    expect(first.text).not.toContain('非常');
    expect(first.text).not.toContain('天平');
    expect(first.text).not.toContain('砝码');
    expect(first.text).not.toContain('嘴角微微上扬');
    expect(first.text).toContain('市井直觉');
    expect(first.text).toContain('  评价:');
    // Idempotent check
    const second = sanitizeAnalyzerOutput(first.text);
    expect(second.text).toBe(first.text);
    expect(second.removed).toHaveLength(0);
  });

  it('writes dynamic lorebook with selectiveKeysEnabled parity, shadows embedded entry, and supports snapshot rollback', () => {
    const card = makeSyntheticRubyCard();
    const cfg = extractCardAnalyzerConfig(card)!;
    const preset = resolveActiveAnalyzerPreset(cfg);
    const chatBook = createEmptyChatAnalysisLorebook('card-campus-ruby', card.name);
    const state = createDefaultStoryAnalyzerState('card-campus-ruby', card.id);

    // Task 3 has selective=true but selectiveKeysEnabled=false -> secondaryKeys must be []
    const res3 = applyAnalyzerOutputToLorebook({
      lorebook: chatBook,
      state,
      task: preset.tasks[2],
      taskKey: 'task_3',
      rawOutput: '周宁: 路过画室门口打了个招呼。',
      endOrdinal: 6,
      enableSanitizer: true,
    });
    expect(res3.ok).toBe(true);
    expect(chatBook.entries[0].keys).toEqual(['周宁_动态', '周宁', '宁姐']);
    expect(chatBook.entries[0].secondaryKeys).toEqual([]);
    expect(chatBook.entries[0].position).toBe('after_char');

    // Task 1 writes 林浅_动态状态 (position 4 / depth 4 / constant) and shadows static embedded entry
    applyAnalyzerOutputToLorebook({
      lorebook: chatBook,
      state,
      task: preset.tasks[0],
      taskKey: 'task_1',
      rawOutput: '第一版林浅动态',
      endOrdinal: 7,
      enableSanitizer: true,
    });
    const merged = mergeChatAnalysisLorebooks(card.embeddedLorebook, [], chatBook);
    const shadowedStatic = merged.embeddedLorebook!.entries.find((e) => e.keys.includes('林浅_动态状态'));
    expect(shadowedStatic?.enabled).toBe(false);
    // Original card object must stay unmutated for other playthroughs
    const origStatic = card.embeddedLorebook!.entries.find((e) => e.keys.includes('林浅_动态状态'));
    expect(origStatic?.enabled).toBe(true);

    // Overwrite captures snapshot; restore reverts content
    applyAnalyzerOutputToLorebook({
      lorebook: chatBook,
      state,
      task: preset.tasks[0],
      taskKey: 'task_1',
      rawOutput: '第二版错误输出',
      endOrdinal: 15,
      enableSanitizer: true,
    });
    expect(state.lastSnapshot?.content).toBe('第一版林浅动态');
    const restored = restoreAnalyzerSnapshot(chatBook, state);
    expect(restored.ok).toBe(true);
    const linEntry = chatBook.entries.find((e) => e.keys.includes('林浅_动态状态'));
    expect(linEntry?.content).toBe('第一版林浅动态');

    // Rollback resync clamps bookmarks and baseline
    expect(resyncAnalyzerStateAfterRollback(state, 5, 8)).toBe(true);
    expect(state.bookmarks.task_1).toBe(5);
  });

  it('executes full subagent director -> story-analyzer -> story_update_state -> next SessionStart loop', () => {
    const storage = createTempStorage();
    const card = makeSyntheticRubyCard();
    storage.saveCard(card);
    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: card.id,
      userName: '小明',
      periodicAnalyzer: {
        enabled: true,
        executor: 'subagent',
        subagentModel: 'flash',
        externalApi: { url: '', model: '' },
        enableSanitizer: true,
        respectCardFraming: true,
        useMemorySummary: false,
        unlimitedInputChars: false,
      },
    });

    const storyKey = resolveStoryKey(card.id, 'default');
    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(storyKey, {
      userMessage: '老师晚上好，我来帮忙收画具。',
      narrative: '林浅笑着点点头，递给我一盒炭笔。',
    });

    // 1. After Turn #1 commit, startupTask (pos 2) is staged for flash subagent
    const evalRes = evaluateAnalyzerAfterTurnCommit(storage, {
      card,
      storyKey,
      turns: storyLog.readTurns(storyKey),
    });
    expect(evalRes.mode).toBe('subagent');
    expect(evalRes.queuedCount).toBe(1);
    expect(evalRes.subagentModel).toBe('flash');

    // 2. story-analyzer boots -> SessionStart pops the job and injects task prompt + jobId
    const analyzerStart = handleSessionStart({ conversationId: 'subagent-analyzer-1' }, storage);
    expect(analyzerStart.injectSteps?.length).toBeGreaterThan(0);
    const injectedText = analyzerStart.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
    expect(injectedText).toContain('【开局阶段：日常初始】');
    expect(injectedText).toContain('story_update_state');
    const jobIdMatch = /jobId:\s*(anl-\S+)/.exec(injectedText);
    expect(jobIdMatch?.[1]).toBeTruthy();

    // 3. PreInvocation ignores story-analyzer subagent session
    const preOnAnalyzer = handlePreInvocation(
      { conversationId: 'subagent-analyzer-1', lastUserInput: '继续' },
      storage,
    );
    expect(preOnAnalyzer).toEqual({});

    // 4. story-analyzer commits result via commitSubagentAnalysisResult
    const committed = commitSubagentAnalysisResult(storage, {
      jobId: jobIdMatch![1],
      content: '<baseline>\n阶段: 日常初始\n玩家身份: 高三学生\n</baseline>',
    });
    expect(committed.ok).toBe(true);
    expect(committed.outputKey).toBe('校园_开局基线');
    expect(committed.remainingCount).toBe(0);

    // 5. Next story-writer turn automatically receives 校园_开局基线 in its SessionStart context!
    const shared = storage.getSession('default');
    shared.pendingDirectorInput = '问林浅明天几点写生';
    shared.pendingDirectorInputAt = Date.now();
    storage.saveSession(shared);

    const writerStart = handleSessionStart({ conversationId: 'subagent-writer-2' }, storage);
    const writerText = (writerStart.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(writerText).toContain('阶段: 日常初始');
    expect(writerText).toContain('玩家身份: 高三学生');

    // 6. Keyword scan skip holds bookmark until keyword appears at floor 6 (5 turns + opening = ordinal 6)
    for (let i = 2; i <= 5; i++) {
      storyLog.appendTurn(storyKey, {
        userMessage: `日常第${i}轮`,
        narrative: `画室里只有林浅和炭笔声（第${i}轮）。`,
      });
    }
    const evalFloor6NoKw = evaluateAnalyzerAfterTurnCommit(storage, {
      card,
      storyKey,
      turns: storyLog.readTurns(storyKey),
    });
    // Task 3 (周宁) is at pos 6, but 周宁 never appeared -> skipped!
    expect(evalFloor6NoKw.queuedCount).toBe(0);
    expect(storage.getStoryAnalyzerState(storyKey)?.bookmarks?.task_3).toBeUndefined();

    // Manual trigger placeholder routes directly to story-analyzer without story-writer
    const mainSession = storage.getSession('main-rp-win');
    mainSession.rpModeActive = true;
    storage.saveSession(mainSession);
    void runManualAnalyzerTasks(storage, { taskSpec: '1' });
    const preManual = handlePreInvocation(
      { conversationId: 'main-rp-win', lastUserInput: ANALYZER_TRIGGER_PLACEHOLDER },
      storage,
    );
    const routerMsg = preManual.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    expect(routerMsg).toContain('Story Director · Analysis Router');
    expect(routerMsg).toContain('Model="flash"');
    expect(routerMsg).toContain('Do NOT dispatch story-writer');

    // Rollback sync clamps state
    syncAnalyzerOnHistoryMutation(storage, card, storyKey, storyLog.readTurns(storyKey).slice(0, 1));
    expect(storage.getStoryAnalyzerState(storyKey)?.baselineOrdinal).toBe(2);
  });

  it('executes sequential chained tasks via external OpenAI-compatible auxiliary API and isolates secrets', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'aux-flash-v1' }, { id: 'aux-pro-v1' }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        receivedBodies.push(body);
        const userMsg = String(
          ((body.messages as Array<{ role: string; content: string }>) ?? []).find((m) => m.role === 'user')
            ?.content ?? '',
        );
        const reply = userMsg.includes('林浅是美术社指导老师')
          ? '林浅状态:\n  心情: 似乎非常放松，整理画笔中。'
          : userMsg.includes('林浅最新')
            ? `社团账本:\n  同步确认: 已读取林浅最新(${userMsg.includes('整理画笔中') ? 'OK' : 'MISS'})`
            : '开局: 日常初始';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const storage = createTempStorage();
      const card = makeSyntheticRubyCard();
      storage.saveCard(card);
      storage.saveAnalyzerSecrets({ externalApiKey: 'sk-secret-test-key' });
      storage.saveConfig({
        enabled: true,
        activeCardId: card.id,
        userName: '小明',
        periodicAnalyzer: {
          enabled: true,
          executor: 'external_api',
          subagentModel: 'flash',
          externalApi: {
            url: `http://127.0.0.1:${port}/v1`,
            model: 'aux-flash-v1',
            temperature: 0.3,
          },
          enableSanitizer: true,
          respectCardFraming: true,
          useMemorySummary: false,
          unlimitedInputChars: false,
        },
      });

      const storyKey = resolveStoryKey(card.id, 'default');
      const storyLog = new StoryLogStore(storage.rootDir);
      storyLog.appendTurn(storyKey, {
        userMessage: '整理画室',
        narrative: '林浅收好了画笔，准备关灯。',
      });

      // Fetch models endpoint works and status snapshot never leaks raw secret
      const modelsRes = await fetchAnalyzerExternalModels(storage, {});
      expect(modelsRes.ok).toBe(true);
      expect(modelsRes.models).toEqual(['aux-flash-v1', 'aux-pro-v1']);

      const statusBefore = buildAnalyzerStatusSnapshot(storage);
      expect(statusBefore.hasExternalApiKey).toBe(true);
      expect(JSON.stringify(statusBefore)).not.toContain('sk-secret-test-key');

      // Run chained tasks 1 then 2 manually -> task 2 must see task 1's freshly written output!
      const runRes = await runManualAnalyzerTasks(storage, { taskSpec: '1,2' });
      expect(runRes.ok).toBe(true);
      expect(runRes.mode).toBe('external_api');
      expect(receivedBodies).toHaveLength(2);

      const chatBook = storage.getChatAnalysisLorebook(storyKey)!;
      const linEntry = chatBook.entries.find((e) => e.keys.includes('林浅_动态状态'));
      const clubEntry = chatBook.entries.find((e) => e.keys.includes('社团_进阶账本'));
      expect(linEntry?.content).toContain('整理画笔中');
      // Mechanical sanitizer stripped 似乎 & 非常 from task 1 output
      expect(linEntry?.content).not.toContain('似乎');
      expect(linEntry?.content).not.toContain('非常');
      // Task 2 received task 1's fresh output in the same batch!
      expect(clubEntry?.content).toContain('已读取林浅最新(OK)');

      // Rollback restores after a second run overwrites task 1
      await runManualAnalyzerTasks(storage, { taskSpec: '1' });
      const rb = rollbackAnalyzerOutput(storage);
      expect(rb.ok).toBe(true);
      expect(rb.outputKey).toBe('林浅_动态状态');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('prevents stale pendingDirectorInput from hijacking story-analyzer and handles OOC stop/resume commands', async () => {
    const storage = createTempStorage();
    const card = makeSyntheticRubyCard();
    storage.saveCard(card);
    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: card.id,
      userName: '小明',
      periodicAnalyzer: {
        enabled: true,
        executor: 'subagent',
        subagentModel: 'flash',
        externalApi: { url: '', model: '' },
        enableSanitizer: true,
        respectCardFraming: true,
        useMemorySummary: false,
        unlimitedInputChars: false,
      },
    });
    const storyKey = resolveStoryKey(card.id, 'default');
    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(storyKey, {
      userMessage: '整理画架',
      narrative: '林浅把素描本递了过来。',
    });

    // Stage manual job, then simulate a stale OOC pendingDirectorInput left behind from main chat
    await runManualAnalyzerTasks(storage, { taskSpec: 'startup' });
    const shared = storage.getSession('default');
    shared.pendingDirectorInput = '停止分析任务';
    shared.pendingDirectorInputAt = Date.now() + 1000;
    storage.saveSession(shared);

    // 1. SessionStart with explicit analyzer boot marker MUST route to story-analyzer (never story-writer!)
    const startRes = handleSessionStart(
      {
        conversationId: 'subagent-analyzer-hijack-guard',
        lastUserInput: '[TAVERN_ANALYZER_JOB] 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。',
      },
      storage,
    );
    const startText = (startRes.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(startText).toContain('[Background Archive Analysis Delivery Contract]');
    expect(startText).not.toContain('停止分析任务');

    // 2. PreInvocation self-rescue inside story-analyzer when SessionStart didn't inject
    await runManualAnalyzerTasks(storage, { taskSpec: '1' });
    const rescueRes = handlePreInvocation(
      {
        conversationId: 'subagent-analyzer-rescue',
        lastUserInput: '[TAVERN_ANALYZER_JOB] 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。',
      },
      storage,
    );
    const rescueText = (rescueRes.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(rescueText).toContain('[Background Archive Analysis Delivery Contract]');
    expect(rescueText).toContain('林浅动态状态');

    // 3. Main RP window OOC "重新执行分析" clears stale pendingDirectorInput and routes to Analysis Router
    await runManualAnalyzerTasks(storage, { taskSpec: 'startup' });
    const mainSession = storage.getSession('main-rp-ooc');
    mainSession.rpModeActive = true;
    storage.saveSession(mainSession);
    const resumePre = handlePreInvocation(
      { conversationId: 'main-rp-ooc', lastUserInput: '重新执行分析' },
      storage,
    );
    expect(resumePre.injectSteps?.[0]?.systemMessage.systemMessage).toContain('Story Director · Analysis Router');
    expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

    // 4. Main RP window OOC "停止分析任务" clears queue without writing pendingDirectorInput
    const stopPre = handlePreInvocation(
      { conversationId: 'main-rp-ooc', lastUserInput: '停止分析任务' },
      storage,
    );
    expect(stopPre.injectSteps?.[0]?.systemMessage.systemMessage).toContain('stop background archive analysis');
    expect(storage.getSession('default').pendingAnalyzerQueue).toBeUndefined();
    expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();
  });

  it('guarantees zero analyzer calls, zero queue pops, and zero dynamic lorebook injection when disabled', async () => {
    const storage = createTempStorage();
    const card = makeSyntheticRubyCard();
    storage.saveCard(card);
    const storyKey = resolveStoryKey(card.id, 'default');
    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(storyKey, {
      userMessage: '整理画室',
      narrative: '林浅收起画笔。',
    });

    // Seed pre-existing dynamic archive entry & queued job while enabled
    const chatBook = createEmptyChatAnalysisLorebook(storyKey, card.name);
    const seedState = createDefaultStoryAnalyzerState(storyKey, card.id);
    applyAnalyzerOutputToLorebook({
      lorebook: chatBook,
      state: seedState,
      task: extractCardAnalyzerConfig(card)!.presets[0].tasks[0],
      taskKey: 'task_1',
      rawOutput: 'DYNAMIC_ARCHIVE_SHOULD_NOT_INJECT_WHEN_DISABLED',
      endOrdinal: 2,
      enableSanitizer: false,
    });
    storage.saveChatAnalysisLorebook(storyKey, chatBook);

    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: card.id,
      userName: '小明',
      periodicAnalyzer: {
        enabled: false,
        executor: 'subagent',
        subagentModel: 'flash',
        externalApi: { url: '', model: '' },
        enableSanitizer: true,
        respectCardFraming: true,
        useMemorySummary: false,
        unlimitedInputChars: false,
      },
    });
    // Even if a stale queue somehow exists on disk, disabled mode must ignore it completely
    const shared = storage.getSession('default');
    shared.pendingAnalyzerQueue = [
      {
        jobId: 'anl-stale-disabled',
        storyKey,
        cardId: card.id,
        presetId: 'default',
        taskKey: 'startup',
        displayName: '开局基线',
        source: 'auto',
        endOrdinal: 2,
        createdAt: Date.now(),
      },
    ];
    storage.saveSession(shared);

    // 1. Turn commit evaluation does nothing and writes no analyzer-state file
    const evalRes = evaluateAnalyzerAfterTurnCommit(storage, {
      card,
      storyKey,
      turns: storyLog.readTurns(storyKey),
    });
    expect(evalRes).toEqual({ queuedCount: 0, mode: 'disabled' });
    expect(storage.getStoryAnalyzerState(storyKey)).toBeNull();

    // 2. New subagent SessionStart returns {} (never pops queue)
    expect(handleSessionStart({ conversationId: 'disabled-check-sub' }, storage)).toEqual({});
    expect(storage.getSession('default').activeAnalyzerJob).toBeUndefined();

    // 3. PreInvocation does not self-rescue or intercept analyzer prompts
    expect(
      handlePreInvocation(
        {
          conversationId: 'disabled-check-pre',
          lastUserInput: '[TAVERN_ANALYZER_JOB] 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。',
        },
        storage,
      ),
    ).toEqual({});

    // 4. story-writer SessionStart does NOT inject dynamic archive or shadow static embedded entry
    const sharedForWriter = storage.getSession('default');
    sharedForWriter.pendingDirectorInput = '问候林浅';
    sharedForWriter.pendingDirectorInputAt = Date.now();
    storage.saveSession(sharedForWriter);
    const writerStart = handleSessionStart({ conversationId: 'disabled-writer-check' }, storage);
    const writerText = (writerStart.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(writerText).not.toContain('DYNAMIC_ARCHIVE_SHOULD_NOT_INJECT_WHEN_DISABLED');
    expect(writerText).toContain('静态初始状态（应被动态档案遮蔽）');
  });

  it('guards in-flight activeAnalyzerJob against duplicate router prompts and logs interrupted jobs', async () => {
    const storage = createTempStorage();
    const card = makeSyntheticRubyCard();
    storage.saveCard(card);
    storage.saveConfig({
      enabled: true,
      directorMode: true,
      activeCardId: card.id,
      userName: '小明',
      periodicAnalyzer: {
        enabled: true,
        executor: 'subagent',
        subagentModel: 'flash',
        externalApi: { url: '', model: '' },
        enableSanitizer: true,
        respectCardFraming: true,
        useMemorySummary: false,
        unlimitedInputChars: false,
      },
    });
    const storyKey = resolveStoryKey(card.id, 'default');
    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(storyKey, {
      userMessage: '整理画架',
      narrative: '林浅把素描本递了过来。',
    });

    await runManualAnalyzerTasks(storage, { taskSpec: 'startup,1' });
    // First subagent pops startup -> activeAnalyzerJob is now in flight
    const firstBoot = handleSessionStart({ conversationId: 'inflight-sub-1' }, storage);
    expect(firstBoot.injectSteps?.length).toBeGreaterThan(0);

    // While startup is still active, PreInvocation on main RP window must NOT re-inject router prompt
    const mainWin = storage.getSession('inflight-main');
    mainWin.rpModeActive = true;
    storage.saveSession(mainWin);
    const dupPre = handlePreInvocation(
      { conversationId: 'inflight-main', lastUserInput: ANALYZER_TRIGGER_PLACEHOLDER },
      storage,
    );
    expect(dupPre).toEqual({});

    // If first subagent is interrupted without committing and a second subagent pops task_1,
    // an audit log entry must be recorded for the interrupted startup job
    const secondBoot = handleSessionStart({ conversationId: 'inflight-sub-2' }, storage);
    expect(secondBoot.injectSteps?.length).toBeGreaterThan(0);
    const state = storage.getStoryAnalyzerState(storyKey);
    expect(state?.logs.some((l) => l.taskKey === 'startup' && !l.ok && l.reason === '上次分析中断未提交')).toBe(true);
  });

  it('checkKeywordScan matches case-insensitively on raw incremental text', () => {
    const card = makeSyntheticRubyCard();
    const task3 = extractCardAnalyzerConfig(card)!.presets[0].tasks[2];
    expect(checkKeywordScan(task3, '今天只有林浅在画室').run).toBe(false);
    const hit = checkKeywordScan(task3, '走廊里听见宁姐喊了一声');
    expect(hit.run).toBe(true);
    expect(hit.matched).toEqual(['宁姐']);
  });
});
