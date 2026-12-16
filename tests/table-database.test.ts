import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildIncrementalRead,
  type AnalyzerTaskConfig,
} from '../src/core/analyzer-engine.js';
import { buildMemoryPromptInstruction } from '../src/core/memory-engine.js';
import {
  buildPlotPlannerPrompt,
  parsePlotPlanOutput,
} from '../src/core/plot-planner.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { buildDefaultTableTemplate } from '../src/core/table-db-defaults.js';
import {
  applyTableEditCommands,
  buildTableUpdatePrompt,
  captureTableFloorSnapshot,
  createStoryTableDatabaseState,
  getEffectiveDbBoundaryOrdinal,
  parseTableEditResponse,
  planTableDatabaseUpdates,
  rollbackTableDatabaseStateToOrdinal,
  stripSqlExamplesForNativeMode,
} from '../src/core/table-db-engine.js';
import {
  exportShujukuTemplateObject,
  parseShujukuTemplateJson,
} from '../src/core/table-db-template.js';
import {
  buildShujukuSummaryFromDbState,
  buildTableDatabaseLorebook,
  SHUJUKU_MAX_SUMMARY_CHARS,
} from '../src/core/table-db-worldbook.js';
import {
  resolveTableDatabaseConfig,
  type CharacterCard,
  type StoryTurn,
} from '../src/core/types.js';
import {
  commitSubagentAnalysisResult,
  evaluatePostCommitBackgroundWork,
  popAndBuildNextSubagentJob,
} from '../src/agy/analyzer-runner.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import {
  isPlotPlannerEffectivelyEnabled,
  runExternalApiPlotPlan,
  syncTableDbAfterRollback,
} from '../src/agy/table-db-runner.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-table-db-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticCard(withRuby = true): CharacterCard {
  const embeddedEntries = withRuby
    ? [
        {
          uid: 'p1',
          keys: ['ruby_prompt_summary'],
          secondaryKeys: [],
          selective: false,
          selectiveLogic: 0 as const,
          constant: false,
          content: '请根据剧情素材更新角色近况：\n{{recentMessages}}',
          comment: '分析提示词',
          enabled: false,
          order: 100,
          position: 'after_char' as const,
          role: 'system' as const,
        },
      ]
    : [];

  return {
    id: 'card-alpha',
    name: '林雾',
    description: '海港书店店主。',
    personality: '沉稳细致。',
    scenario: '雨夜的海港书店。',
    firstMessage: '屋檐滴着细雨，林雾把热茶推到柜台边。',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    tags: [],
    embeddedLorebook: {
      id: 'emb-alpha',
      name: 'Alpha Book',
      scanDepth: 4,
      tokenBudget: 2048,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      entries: embeddedEntries,
      importedAt: new Date().toISOString(),
    },
    ...(withRuby
      ? {
          customExtensions: {
            RubyAnalyzer: {
              summaryProvider: 'shujuku',
              presets: [
                {
                  id: 'default',
                  name: '默认方案',
                  referencePool: [],
                  startupTask: { enabled: false },
                  tasks: [
                    {
                      id: 1,
                      displayName: '角色近况档案',
                      enabled: true,
                      cyclePositions: [1, 2, 3, 4],
                      promptKey: 'ruby_prompt_summary',
                      outputKey: 'ruby_out_status',
                      outputComment: '角色近况档案',
                      outputConstant: true,
                    },
                  ],
                },
              ],
            },
          },
        }
      : {}),
    importedAt: new Date().toISOString(),
  };
}

function makeTurn(index: number, userMessage: string, narrative: string, memorySummary?: string): StoryTurn {
  return {
    turnId: `turn-${index}`,
    index,
    userMessage,
    narrative,
    memorySummary,
    createdAt: new Date().toISOString(),
  };
}

describe('TableDB Template, Parser, Locks & Snapshots', () => {
  it('round-trips community shujuku double-encoded template JSON cleanly', () => {
    const rawTemplate = {
      sheet_custom_1: {
        uid: 'sheet_custom_1',
        name: '纪要表',
        orderNo: 0,
        sourceData: {
          note: '记录每轮事件\nSQL示例: INSERT INTO chronicle (summary) VALUES (\'test\');',
          initNode: '首轮新增 AM0001',
          insertNode: '追加行',
          updateNode: '禁止',
          deleteNode: '禁止',
          ddl: 'CREATE TABLE chronicle (row_id INTEGER PRIMARY KEY);',
        },
        content: [['row_id', '时间跨度', '地点', '纪要', '概览', '编码索引']],
        updateConfig: { contextDepth: -1, updateFrequency: 1, batchSize: 3, skipFloors: 0, groupId: 1 },
        exportConfig: {
          enabled: true,
          splitByRow: true,
          entryName: '纪要',
          entryType: 'keyword',
          keywords: '编码索引',
          extraIndexEnabled: true,
          extraIndexEntryName: '纪要索引',
          extraIndexColumns: ['编码索引', '概览'],
          extraIndexColumnModes: { 编码索引: 'both', 概览: 'index_only' },
        },
      },
      mate: { type: 'chatSheets', version: 1, name: '社区测试模板' },
    };

    const doubleEncoded = JSON.stringify(JSON.stringify(rawTemplate));
    const parsed = parseShujukuTemplateJson(doubleEncoded);
    expect(parsed.sheets).toHaveLength(1);
    expect(parsed.sheets[0].uid).toBe('sheet_custom_1');
    expect(parsed.sheets[0].exportConfig.extraIndexColumnModes['概览']).toBe('index_only');

    const exported = exportShujukuTemplateObject(parsed.sheets, { mate: parsed.mate });
    const reparsed = parseShujukuTemplateJson(exported);
    expect(reparsed.sheets[0].name).toBe('纪要表');
    expect(reparsed.sheets[0].sourceData.ddl).toContain('CREATE TABLE chronicle');
  });

  it('strips SQL examples for native mode and salvages truncated/dirty <tableEdit> blocks', () => {
    const noteWithSql = [
      '角色登场时新增 1 行。',
      'SQL示例: INSERT INTO chars (name) VALUES (\'A\');',
      'UPDATE chars SET state = \'ok\'',
      'WHERE row_id = 1;',
      '保持客观。',
    ].join('\n');
    const cleaned = stripSqlExamplesForNativeMode(noteWithSql);
    expect(cleaned).toContain('角色登场时新增 1 行。');
    expect(cleaned).toContain('保持客观。');
    expect(cleaned).not.toMatch(/INSERT INTO|UPDATE chars|SQL示例/i);

    const messyResponse = [
      '<think>这里草稿里提到了 <tableEdit>insertRow(0, {"0":"错误草稿"})</tableEdit></think>',
      '<tableEdit><!--',
      'insertRow(0, {"0": "2026-05-01 20:00", "1": "海港\\|书店", "2": "第一行\n第二行"})',
      'updateRow(1, 0, {0: "林雾", "1": "更新状态",})',
      'insertRow(0, {"0": "被截断的一半',
    ].join('\n');

    const parsed = parseTableEditResponse(messyResponse);
    expect(parsed.foundBlock).toBe(true);
    expect(parsed.salvaged).toBe(true);
    expect(parsed.commands).toHaveLength(2);
    expect(parsed.commands[0]).toMatchObject({
      op: 'insertRow',
      tableIdx: 0,
      values: { '0': '2026-05-01 20:00', '1': '海港|书店', '2': '第一行\n第二行' },
    });
    expect(parsed.commands[1]).toMatchObject({
      op: 'updateRow',
      tableIdx: 1,
      rowIdx: 0,
      values: { '0': '林雾', '1': '更新状态' },
    });
  });

  it('enforces row locks, AM0001 monotonic index sequence, scheduling groups, and floor snapshot rollback', () => {
    const tpl = buildDefaultTableTemplate();
    const state = createStoryTableDatabaseState('card-alpha', 'card-alpha', tpl);
    const charUid = 'sheet_important_chars';
    const chronUid = 'sheet_chronicle';

    // Insert 2 characters + 2 chronicle rows with duplicate AM0001
    const res1 = applyTableEditCommands(
      state,
      [charUid, chronUid],
      [
        { op: 'insertRow', tableIdx: 0, values: { '0': '林雾', '2': '书店店主' } },
        { op: 'insertRow', tableIdx: 0, values: { '0': '陈舟', '2': '水手' } },
        { op: 'insertRow', tableIdx: 1, values: { '0': '20:00', '1': '书店', '2': '雨夜初遇', '3': '初遇', '4': 'AM0001' } },
        { op: 'insertRow', tableIdx: 1, values: { '0': '20:30', '1': '码头', '2': '码头交谈', '3': '交谈', '4': 'AM0001' } },
      ],
      { specialIndexLockEnabled: true },
    );
    expect(res1.appliedCount).toBe(4);
    // AM0001 duplicate auto-fixed to AM0002
    expect(state.sheets[chronUid].content[1][5]).toBe('AM0001');
    expect(state.sheets[chronUid].content[2][5]).toBe('AM0002');

    // Capture snapshot at ordinal 2
    state.lastProcessedOrdinalBySheet[charUid] = 2;
    state.lastProcessedOrdinalBySheet[chronUid] = 2;
    captureTableFloorSnapshot(state, 2);

    // Lock row 1 of important_chars ('林雾')
    const lockedId = state.sheets[charUid].content[1][0];
    state.lockedRowsBySheet[charUid] = [lockedId];

    // Try to overwrite & delete locked row + delete unlocked row 2
    const res2 = applyTableEditCommands(state, [charUid], [
      { op: 'updateRow', tableIdx: 0, rowIdx: 0, values: { '2': '被篡改' } },
      { op: 'deleteRow', tableIdx: 0, rowIdx: 0 },
      { op: 'deleteRow', tableIdx: 0, rowIdx: 1 },
    ]);
    expect(res2.blockedByLockCount).toBe(2);
    expect(res2.appliedCount).toBe(1);
    expect(state.sheets[charUid].content).toHaveLength(2); // header + 林雾
    expect(state.sheets[charUid].content[1][3]).toBe('书店店主');

    // Update config: disable auto-update on one sheet (freq=0) and verify grouping + batchSize
    state.sheets['sheet_inventory'].updateConfig.updateFrequency = 0;
    const groups = planTableDatabaseUpdates(
      state,
      10,
      resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1, updateBatchSize: 3 }),
    );
    expect(groups.some((g) => g.sheetKeys.includes('sheet_inventory'))).toBe(false);
    expect(groups.every((g) => g.endOrdinal - g.startOrdinal + 1 <= 3)).toBe(true);

    // Rollback back to ordinal 2 restores 陈舟!
    const rb = rollbackTableDatabaseStateToOrdinal(state, 2);
    expect(rb.restoredOrdinal).toBe(2);
    expect(state.sheets[charUid].content).toHaveLength(3);
    expect(state.sheets[charUid].content[2][1]).toBe('陈舟');
  });
});

describe('Worldbook Projection, Unified Memory Takeover & RUBY Shujuku Bridge', () => {
  it('projects TavernDB-ACU-* entries with blue-light index, recent chronicle blue-light, QRF AM recall promotion, and 60k RUBY cap', () => {
    const tpl = buildDefaultTableTemplate();
    const state = createStoryTableDatabaseState('card-alpha', 'card-alpha', tpl);
    const dbCfg = resolveTableDatabaseConfig({
      enabled: true,
      recentChronicleBlueLightCount: 1,
      worldbookTokenBudget: 16384,
    });

    applyTableEditCommands(state, ['sheet_global_state', 'sheet_important_chars', 'sheet_chronicle'], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '雨夜', '1': '海港书店' } },
      { op: 'insertRow', tableIdx: 1, values: { '0': '林雾', '2': '书店店主', '3': '深灰毛衣' } },
      { op: 'insertRow', tableIdx: 2, values: { '0': '20:00', '1': '书店', '2': '第一段完整纪要内容', '3': '书店初遇', '4': 'AM0001' } },
      { op: 'insertRow', tableIdx: 2, values: { '0': '20:30', '1': '码头', '2': '第二段完整纪要内容', '3': '码头秘谈', '4': 'AM0002' } },
      { op: 'insertRow', tableIdx: 2, values: { '0': '21:00', '1': '灯塔', '2': '第三段完整纪要内容', '3': '灯塔线索', '4': 'AM0003' } },
    ]);
    state.lastProcessedOrdinalBySheet['sheet_chronicle'] = 4;

    // Without recall: AM0001 & AM0002 are green-light, AM0003 (latest 1) is blue-light
    const lb1 = buildTableDatabaseLorebook(state, dbCfg)!;
    expect(lb1.tokenBudget).toBe(16384);
    expect(lb1.entries.some((e) => e.comment === 'TavernDB-ACU-ReadableDataTable' && e.constant)).toBe(true);
    expect(lb1.entries.some((e) => e.comment === 'TavernDB-ACU-CustomExport-纪要索引' && e.constant)).toBe(true);
    expect(lb1.entries.some((e) => e.comment === 'TavernDB-ACU-CustomExport-重要人物表-索引' && e.constant)).toBe(true);
    const row1 = lb1.entries.find((e) => e.comment === 'TavernDB-ACU-CustomExport-纪要-1')!;
    const row3 = lb1.entries.find((e) => e.comment === 'TavernDB-ACU-CustomExport-纪要-3')!;
    expect(row1.constant).toBe(false);
    expect(row1.keys).toContain('AM0001');
    expect(row3.constant).toBe(true);

    // With QRF recall ['AM0001']: AM0001 is temporarily promoted to blue-light!
    const lbRecalled = buildTableDatabaseLorebook(state, dbCfg, { recalledCodes: ['AM0001'] })!;
    expect(lbRecalled.entries.find((e) => e.comment === 'TavernDB-ACU-CustomExport-纪要-1')!.constant).toBe(true);

    // RUBY summary bridge: boundary replacement lifts 20-floor window & keeps post-boundary raw prose
    const shujukuSummary = buildShujukuSummaryFromDbState(state, dbCfg)!;
    expect(shujukuSummary.boundaryOrdinal).toBe(4);
    expect(shujukuSummary.text).toContain('第一段完整纪要内容');
    expect(shujukuSummary.text.length).toBeLessThanOrEqual(SHUJUKU_MAX_SUMMARY_CHARS);

    const turns = Array.from({ length: 5 }, (_, i) =>
      makeTurn(i + 1, `行动${i + 1}`, `第${i + 1}轮正文内容`),
    );
    const dummyTask: AnalyzerTaskConfig = {
      id: 1,
      displayName: '测试任务',
      enabled: true,
      manualOnly: false,
      cyclePositions: [1],
      promptKey: 'p',
      outputKey: 'o',
      outputComment: 'o',
      outputConstant: true,
      outputPosition: 'after_char',
      outputDepth: 4,
      outputOrder: 100,
      useReferences: [],
      useOutputs: [],
      keywordScanEnabled: false,
      keywordScanWords: [],
      readTagMode: '',
      readTagList: [],
      readChatVars: false,
      selectiveKeysEnabled: false,
      selectiveKeys: [],
      jailbreakEnabled: false,
    };

    const inc = buildIncrementalRead({
      openingGreeting: '开场白',
      turns,
      charName: '林雾',
      userName: 'User',
      bookmark: 0,
      customTags: [],
      task: dummyTask,
      useMemorySummary: false,
      unlimitedInputChars: false,
      shujukuSummary,
    });
    expect(inc.summaryApplied).toBe(true);
    expect(inc.text).toContain('结构化数据库剧情总结（第1至4楼已总结内容的浓缩替代');
    expect(inc.text).toContain('本次正文（增量，第5楼至第6楼，共2楼）');
    expect(inc.rawText).toContain('第1轮正文内容'); // unmodified raw text for keyword scan
  });

  it('skips DB-covered turns in sliding-window takeover while preserving unrecorded gap turns and falling back safely when DB is OFF', () => {
    // Contract suppressed only when takeover active AND TableDB enabled
    expect(
      buildMemoryPromptInstruction(
        { enabled: true, longTermMode: 'table_db_takeover' },
        { tableDbEnabled: true },
      ),
    ).toBe('');
    expect(
      buildMemoryPromptInstruction(
        { enabled: true, longTermMode: 'table_db_takeover' },
        { tableDbEnabled: false },
      ),
    ).toContain('[Memory Summary Contract]');

    const dir = createTempDir();
    const store = new StoryLogStore(dir);
    const turns = [
      makeTurn(1, 'U1', 'A1', '第一轮小总结'),
      makeTurn(2, 'U2', 'A2', '第二轮小总结'),
      makeTurn(3, 'U3', 'A3', '第三轮小总结'),
      makeTurn(4, 'U4', 'A4', '第四轮小总结'),
      makeTurn(5, 'U5', 'A5', '第五轮小总结'),
    ];

    // Window keeps latest 2 floors (Turn #5). DB covered up to ordinal 3 (Opening=1, Turn#1=2, Turn#2=3).
    // Turn#1 & Turn#2 are skipped (consolidated in DB), Turn#3 & Turn#4 gap turns are preserved!
    const resumed = store.formatForForkResume(turns, '林雾', 'User', {
      memoryPlugin: { enabled: true, recentFullFloors: 2, longTermMode: 'table_db_takeover' },
      tableDbTakeoverActive: true,
      tableDbCoveredOrdinal: 3,
      hasOpeningGreeting: true,
    });
    expect(resumed).not.toContain('第一轮小总结');
    expect(resumed).not.toContain('第二轮小总结');
    expect(resumed).toContain('第三轮小总结');
    expect(resumed).toContain('第四轮小总结');
    expect(resumed).toContain('A5');
  });
});

describe('All 8 (TableDB, QRF, RUBY) Combinations, Ordering & Zero-Footprint Audit', () => {
  it('(OFF, OFF, OFF) maintains strict zero-footprint across hooks and post-commit', () => {
    const dir = createTempDir();
    const storage = new TavernStorage(dir);
    const card = createSyntheticCard(true);
    storage.saveCard(card);
    storage.saveConfig({
      activeCardId: card.id,
      directorMode: true,
      tableDatabase: resolveTableDatabaseConfig({ enabled: false }),
      plotPlanner: { enabled: false, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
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

    const evalRes = evaluatePostCommitBackgroundWork(storage, {
      card,
      storyKey: card.id,
      turns: [makeTurn(1, '你好', '你好呀')],
    });
    expect(evalRes.mode).toBe('disabled');
    expect(evalRes.queuedCount).toBe(0);
    expect(fs.existsSync(path.join(dir, 'table-db'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'analyzer-state'))).toBe(false);
    expect(popAndBuildNextSubagentJob(storage)).toBeNull();

    const conv = storage.getSession('conv-zero');
    conv.rpModeActive = true;
    storage.saveSession(conv);
    const pre = handlePreInvocation(
      { conversationId: 'conv-zero', lastUserInput: '走向柜台' },
      storage,
    );
    expect(pre.injectSteps?.[0]?.systemMessage.systemMessage).toContain('[Story Director · Turn Router]');
    expect(pre.injectSteps?.[0]?.systemMessage.systemMessage).not.toContain('Two-Stage Plot');
  });

  it('(OFF, ON, OFF) runs QRF independently in directorMode and auto-disables when directorMode is OFF', () => {
    const dir = createTempDir();
    const storage = new TavernStorage(dir);
    const card = createSyntheticCard(false);
    storage.saveCard(card);
    storage.saveConfig({
      activeCardId: card.id,
      directorMode: false,
      tableDatabase: resolveTableDatabaseConfig({ enabled: false }),
      plotPlanner: { enabled: true, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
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

    // Linkage Rule #1: directorMode OFF -> QRF automatically inactive
    expect(isPlotPlannerEffectivelyEnabled(storage.getConfig())).toBe(false);

    // Enable directorMode -> QRF runs independently via subagent even with TableDB OFF and RUBY OFF
    storage.saveConfig({ directorMode: true });
    expect(isPlotPlannerEffectivelyEnabled(storage.getConfig())).toBe(true);

    const conv = storage.getSession('conv-qrf-solo');
    conv.rpModeActive = true;
    storage.saveSession(conv);

    const pre = handlePreInvocation(
      { conversationId: 'conv-qrf-solo', lastUserInput: '推门走进雨夜书店' },
      storage,
    );
    const routerMsg = pre.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    expect(routerMsg).toContain('[Story Director · Two-Stage Plot + Turn Router]');
    expect(routerMsg).toContain('Story Plot Planner');

    // Step 1: story-analyzer boots and receives plot_plan job WITHOUT consuming pendingDirectorInput
    const plotBoot = handleSessionStart(
      { conversationId: 'sub-plot-1', lastUserInput: '[TAVERN_ANALYZER_JOB] 执行前置剧情规划' },
      storage,
    );
    const plotSys = plotBoot.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
    expect(plotSys).toContain('[Pre-Generation Plot Plan Delivery Contract]');
    const jobIdMatch = plotSys.match(/- jobId:\s*(\S+)/);
    expect(jobIdMatch?.[1]).toBeTruthy();

    const commitPlot = commitSubagentAnalysisResult(storage, {
      jobId: jobIdMatch![1],
      content: '<plot>先写雨声与门铃响起，林雾抬头注视来客。</plot>',
    });
    expect(commitPlot.ok).toBe(true);

    // Step 2: story-writer boots and receives [Director Plot Guidance] + original user input!
    const writerBoot = handleSessionStart({ conversationId: 'sub-writer-1' }, storage);
    const writerSys = writerBoot.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
    expect(writerSys).toContain('[Director Plot Guidance]');
    expect(writerSys).toContain('先写雨声与门铃响起');
    expect(writerSys).toContain('推门走进雨夜书店');
  });

  it('(ON, OFF, ON) enforces strict TableDB -> RUBY ordering in subagent mode with lazy RUBY dequeue seeing freshly written DB', () => {
    const dir = createTempDir();
    const storage = new TavernStorage(dir);
    const card = createSyntheticCard(true);
    storage.saveCard(card);
    storage.saveConfig({
      activeCardId: card.id,
      directorMode: true,
      tableDatabase: resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1 }),
      plotPlanner: { enabled: false, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
      periodicAnalyzer: {
        enabled: true,
        executor: 'subagent',
        subagentModel: 'flash',
        externalApi: { url: '', model: '' },
        enableSanitizer: true,
        respectCardFraming: true,
        useMemorySummary: false,
        summarySource: 'table_db',
        unlimitedInputChars: false,
      },
    });

    const storyLog = new StoryLogStore(dir);
    const turn1 = storyLog.appendTurn(card.id, {
      userMessage: '我买了一把铜钥匙',
      narrative: '林雾把刻着编号的旧铜钥匙递给你。',
    });

    const evalRes = evaluatePostCommitBackgroundWork(storage, {
      card,
      storyKey: card.id,
      turns: [turn1],
    });
    expect(evalRes.mode).toBe('subagent');
    expect(evalRes.tableDbCount).toBeGreaterThanOrEqual(1);
    expect(evalRes.rubyCount).toBe(1);

    // 1st pop MUST be table_db BEFORE ruby_archive!
    const job1 = popAndBuildNextSubagentJob(storage)!;
    expect(job1.job.kind).toBe('table_db');
    const chronIdx = job1.job.tableGroup!.sheetKeys.indexOf('sheet_chronicle');
    const commitDb = commitSubagentAnalysisResult(storage, {
      jobId: job1.job.jobId,
      content: `<tableEdit><!--\ninsertRow(${chronIdx}, {"0": "21:00", "1": "书店", "2": "获取了神秘的刻号旧铜钥匙", "3": "获得铜钥匙", "4": "AM0001"})\n--></tableEdit>`,
    });
    expect(commitDb.ok).toBe(true);
    expect(commitDb.remainingCount).toBe(1);

    // 2nd pop is ruby_archive — lazily built AFTER TableDB committed, so it MUST contain the fresh DB row!
    const job2 = popAndBuildNextSubagentJob(storage)!;
    expect(job2.job.kind ?? 'ruby_archive').toBe('ruby_archive');
    expect(job2.systemMessage).toContain('获取了神秘的刻号旧铜钥匙');
    expect(job2.systemMessage).toContain('结构化数据库剧情总结');

    // Rollback story to 0 turns -> TableDB also atomically rolls back to empty
    syncTableDbAfterRollback(storage, card.id, [], card);
    expect(getEffectiveDbBoundaryOrdinal(storage.getStoryTableDatabase(card.id))).toBe(0);
  });

  it('(ON, ON, ON) executes external_api QRF -> TableDB -> RUBY in strict sequence via local HTTP mock', async () => {
    const dir = createTempDir();
    const calls: Array<{ role: string; system: string; user: string }> = [];

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role: string; content: string }> };
        const sys = parsed.messages?.find((m) => m.role === 'system')?.content ?? '';
        const usr = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';
        calls.push({ role: 'req', system: sys, user: usr });

        let content = '';
        if (sys.includes('前置剧情规划')) {
          content = '<plot>引导探索灯塔地下室，重提旧铜钥匙线索。</plot>\n<recall>AM0001</recall>';
        } else if (sys.includes('<tableEdit>')) {
          const chronMatch = usr.match(/### \[(\d+)\] 纪要表/);
          if (chronMatch) {
            content = `<tableEdit><!--\ninsertRow(${chronMatch[1]}, {"0": "22:00", "1": "灯塔", "2": "打开灯塔暗门", "3": "发现暗门", "4": "AM0002"})\n--></tableEdit>`;
          } else {
            content = '<tableEdit><!--\ninsertRow(0, {"0": "22:00", "1": "灯塔"})\n--></tableEdit>';
          }
        } else {
          content = '<status>林雾已随主角抵达灯塔并发现暗门。</status>';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const storage = new TavernStorage(dir);
      const card = createSyntheticCard(true);
      storage.saveCard(card);
      storage.saveConfig({
        activeCardId: card.id,
        directorMode: true,
        tableDatabase: resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1, recentChronicleBlueLightCount: 1 }),
        plotPlanner: { enabled: true, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
        periodicAnalyzer: {
          enabled: true,
          executor: 'external_api',
          subagentModel: 'flash',
          externalApi: { url: `http://127.0.0.1:${port}/v1`, model: 'mock-model' },
          enableSanitizer: false,
          respectCardFraming: false,
          useMemorySummary: false,
          summarySource: 'table_db',
          unlimitedInputChars: false,
        },
      });
      storage.saveAnalyzerSecrets({ externalApiKey: 'test-key' });

      // Seed existing AM0001 in TableDB so QRF sees chronicle index & recalls AM0001
      const initDb = createStoryTableDatabaseState(card.id, card.id, buildDefaultTableTemplate());
      applyTableEditCommands(initDb, ['sheet_chronicle'], [
        { op: 'insertRow', tableIdx: 0, values: { '0': '20:00', '1': '书店', '2': '旧铜钥匙秘密细节', '3': '旧铜钥匙', '4': 'AM0001' } },
      ]);
      initDb.lastProcessedOrdinalBySheet['sheet_chronicle'] = 1;
      storage.saveStoryTableDatabase(card.id, initDb);

      // Stage user input and run QRF via external_api (MCP story_get_state({ runPlotPlan: true }) path)
      const shared = storage.getSession('default');
      shared.pendingDirectorInput = '我拿着铜钥匙走向灯塔';
      shared.pendingDirectorInputAt = Date.now();
      storage.saveSession(shared);

      const plotRes = await runExternalApiPlotPlan(storage);
      expect(plotRes.ok).toBe(true);
      expect(plotRes.recalledCodes).toEqual(['AM0001']);

      // Writer SessionStart consumes plot plan AND promotes AM0001 to blue-light!
      const writerBoot = handleSessionStart({ conversationId: 'writer-full' }, storage);
      const writerText = writerBoot.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? '';
      expect(writerText).toContain('[Director Plot Guidance]');
      expect(writerText).toContain('重提旧铜钥匙线索');
      expect(writerText).toContain('旧铜钥匙秘密细节');

      // Commit turn -> non-blocking serialized TableDB -> RUBY external chain
      const storyLog = new StoryLogStore(dir);
      const t1 = storyLog.appendTurn(card.id, {
        userMessage: '我拿着铜钥匙走向灯塔',
        narrative: '我们在灯塔底层打开了暗门。',
      });
      const evalRes = evaluatePostCommitBackgroundWork(storage, {
        card,
        storyKey: card.id,
        turns: [t1],
      });
      expect(evalRes.mode).toBe('external_api');
      expect(evalRes.tableDbCount).toBeGreaterThanOrEqual(1);
      expect(evalRes.rubyCount).toBe(1);

      // Wait briefly for the serialized background HTTP chain to finish
      await new Promise((r) => setTimeout(r, 250));
      // 1) QRF, 2) TableDB group A (uninitialized sheets 1..2), 3) TableDB group B (chronicle 2..2), 4) RUBY
      expect(calls.length).toBe(4);
      expect(calls[0].system).toContain('前置剧情规划');
      expect(calls[1].system).toContain('<tableEdit>');
      expect(calls[2].system).toContain('<tableEdit>');
      expect(calls[3].user).toContain('打开灯塔暗门'); // RUBY ran LAST and saw freshly written TableDB row!
      const rubyBook = storage.getChatAnalysisLorebook(card.id);
      expect(rubyBook?.entries.some((e) => e.content.includes('发现暗门'))).toBe(true);
    } finally {
      server.close();
    }
  });

  it('verifies remaining combinations: (ON, OFF, OFF), (OFF, OFF, ON), (ON, ON, OFF), and (OFF, ON, ON)', () => {
    const combos: Array<{ name: string; db: boolean; qrf: boolean; ruby: boolean }> = [
      { name: '(ON, OFF, OFF)', db: true, qrf: false, ruby: false },
      { name: '(OFF, OFF, ON)', db: false, qrf: false, ruby: true },
      { name: '(ON, ON, OFF)', db: true, qrf: true, ruby: false },
      { name: '(OFF, ON, ON)', db: false, qrf: true, ruby: true },
    ];

    for (const c of combos) {
      const dir = createTempDir();
      const storage = new TavernStorage(dir);
      const card = createSyntheticCard(true);
      storage.saveCard(card);
      storage.saveConfig({
        activeCardId: card.id,
        directorMode: true,
        tableDatabase: resolveTableDatabaseConfig({ enabled: c.db, autoUpdateFrequency: 1 }),
        plotPlanner: { enabled: c.qrf, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
        periodicAnalyzer: {
          enabled: c.ruby,
          executor: 'subagent',
          subagentModel: 'flash',
          externalApi: { url: '', model: '' },
          enableSanitizer: true,
          respectCardFraming: true,
          useMemorySummary: false,
          summarySource: 'table_db',
          unlimitedInputChars: false,
        },
      });

      const conv = storage.getSession(`conv-${c.name}`);
      conv.rpModeActive = true;
      storage.saveSession(conv);
      const pre = handlePreInvocation({ conversationId: `conv-${c.name}`, lastUserInput: '继续探索' }, storage);
      const router = pre.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
      if (c.qrf) {
        expect(router).toContain('Two-Stage Plot');
      } else {
        expect(router).not.toContain('Two-Stage Plot');
      }

      const storyLog = new StoryLogStore(dir);
      const t1 = storyLog.appendTurn(card.id, { userMessage: '继续探索', narrative: '灯塔里传来脚步声。' });
      const post = evaluatePostCommitBackgroundWork(storage, { card, storyKey: card.id, turns: [t1] });
      expect(post.tableDbCount > 0).toBe(c.db);
      expect(post.rubyCount > 0).toBe(c.ruby);
      if (!c.db) {
        expect(fs.existsSync(path.join(dir, 'table-db'))).toBe(false);
      }
      if (!c.ruby) {
        expect(fs.existsSync(path.join(dir, 'analyzer-state'))).toBe(false);
      }
    }
  });
});

describe('Plot Planner Output Parsing', () => {
  it('extracts <plot> and <recall> codes cleanly while stripping thinking blocks', () => {
    const parsed = parsePlotPlanOutput(
      '<thinking>考虑 AM9999</thinking><plot>推进海港对峙戏份。</plot><recall>am0001, AM0003</recall>',
      true,
    );
    expect(parsed.planText).toBe('推进海港对峙戏份。');
    expect(parsed.recalledCodes).toEqual(['AM0001', 'AM0003']);

    const prompt = buildPlotPlannerPrompt({
      config: { enabled: true, contextTurns: 4, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
      userInput: '继续调查',
      card: createSyntheticCard(false),
      userName: 'User',
      turns: [makeTurn(1, 'hi', 'hello')],
      tableDbOverview: '【纪要索引】\n- AM0001: 初遇',
      hasChronicleCodes: true,
    });
    expect(prompt.systemPrompt).toContain('<recall>');
    expect(prompt.userPrompt).toContain('AM0001');
  });

  it('covers code-review regression fixes: multi-batch catch-up, chronicle immutability, safe JSON/comment parsing, $1 escaping, budget isolation, and writer anti-hijack', () => {
    const tpl = buildDefaultTableTemplate();
    const state = createStoryTableDatabaseState('card-reg', 'card-reg', tpl);
    const chronUid = 'sheet_chronicle';
    const charUid = 'sheet_important_chars';

    // 1. Multi-batch catch-up slices all 9 floors into 3 batches of 3
    const batches = planTableDatabaseUpdates(
      state,
      9,
      resolveTableDatabaseConfig({ enabled: true, autoUpdateFrequency: 1, updateBatchSize: 3 }),
      { targetSheetKeys: [chronUid] },
    );
    expect(batches).toHaveLength(3);
    expect(batches.map((b) => [b.startOrdinal, b.endOrdinal])).toEqual([
      [1, 3],
      [4, 6],
      [7, 9],
    ]);

    // 2. Parser: ignore // commented commands, preserve `, 1:` and `, }` inside prose strings, pick LAST unclosed <tableEdit>
    const trickyOutput = [
      '<tableEdit>insertRow(0, {"0": "草稿被丢弃"})',
      '<tableEdit><!--',
      '// insertRow(0, {"0": "注释行绝不执行"})',
      'insertRow(0, {0: "20:00", 1: "街角", 2: "他说：比例 2, 1: 很好, } 结束", 3: "含特殊字符 $& $$", 4: "AM0005",})',
      'insertRow(0, {"0": "21:00", "1": "海港", "2": "倒退编号测试", "3": "倒退", "4": "AM0003"})',
      'insertRow(0, {"0": "22:00", "1": "灯塔", "2": "零号测试", "3": "零号", "4": "AM0000"})',
    ].join('\n');
    const parsed = parseTableEditResponse(trickyOutput);
    expect(parsed.commands).toHaveLength(3);
    expect(parsed.commands[0]).toMatchObject({
      op: 'insertRow',
      values: { '2': '他说：比例 2, 1: 很好, } 结束', '3': '含特殊字符 $& $$' },
    });

    // 3. Apply edits: monotonic AM sequence (AM0005 -> AM0006 -> AM0007) + chronicle immutability blocks AI update/delete
    applyTableEditCommands(state, [chronUid, charUid], parsed.commands, { specialIndexLockEnabled: true });
    expect(state.sheets[chronUid].content[1][5]).toBe('AM0005');
    expect(state.sheets[chronUid].content[2][5]).toBe('AM0006');
    expect(state.sheets[chronUid].content[3][5]).toBe('AM0007');

    const immutRes = applyTableEditCommands(state, [chronUid], [
      { op: 'updateRow', tableIdx: 0, rowIdx: 0, values: { '2': '试图篡改历史' } },
      { op: 'deleteRow', tableIdx: 0, rowIdx: 0 },
    ]);
    expect(immutRes.blockedByLockCount).toBe(2);
    expect(immutRes.appliedCount).toBe(0);
    expect(state.sheets[chronUid].content).toHaveLength(4);

    // 4. Duplicate deleteRow(0, 0) only deletes row 0 once, leaving row 1 intact!
    applyTableEditCommands(state, [charUid], [
      { op: 'insertRow', tableIdx: 0, values: { '0': '角色甲' } },
      { op: 'insertRow', tableIdx: 0, values: { '0': '角色乙' } },
    ]);
    const dupDel = applyTableEditCommands(state, [charUid], [
      { op: 'deleteRow', tableIdx: 0, rowIdx: 0 },
      { op: 'deleteRow', tableIdx: 0, rowIdx: 0 },
    ]);
    expect(dupDel.appliedCount).toBe(1);
    expect(state.sheets[charUid].content).toHaveLength(2);
    expect(state.sheets[charUid].content[1][1]).toBe('角色乙');

    // 5. $1 template replacement preserves literal `$&` / `$$` without expansion
    const dbCfg = resolveTableDatabaseConfig({ enabled: true, recentChronicleBlueLightCount: 1 });
    const lb = buildTableDatabaseLorebook(state, dbCfg)!;
    const idxEntry = lb.entries.find((e) => e.comment === 'TavernDB-ACU-CustomExport-纪要索引')!;
    expect(idxEntry.content).toContain('含特殊字符 $& $$');

    // 6. Manual TableDB placeholder does NOT leak into story-writer when all 3 engines are OFF
    const dir = createTempDir();
    const storage = new TavernStorage(dir);
    const card = createSyntheticCard(false);
    storage.saveCard(card);
    storage.saveConfig({
      activeCardId: card.id,
      directorMode: true,
      tableDatabase: resolveTableDatabaseConfig({ enabled: false }),
      plotPlanner: { enabled: false, contextTurns: 6, includeTableDbContext: true, enableChronicleRecall: true, customPrompt: '' },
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
    const conv = storage.getSession('conv-manual-off');
    conv.rpModeActive = true;
    storage.saveSession(conv);
    const preManual = handlePreInvocation(
      { conversationId: 'conv-manual-off', lastUserInput: '第 #记忆库 · 执行结构化记忆填表' },
      storage,
    );
    expect(preManual.injectSteps).toBeUndefined();
    expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();
  });
});
