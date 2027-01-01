import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveActiveAnalyzerPreset } from '../core/analyzer-config.js';
import { applyAnalyzerOutputToLorebook, assembleAnalyzerTaskPrompt, buildIncrementalRead, countStoryOrdinals,
  createDefaultStoryAnalyzerState, createEmptyChatAnalysisLorebook, resyncAnalyzerStateAfterRollback,
  type StoryAnalyzerState } from '../core/analyzer-engine.js';
import { checkKeywordScan, collectDueTasks, computeCycleLength, listAllEnabledTasks,
  resolveTaskBySpec } from '../core/analyzer-scheduler.js';
import { formatSanitizeSummary, sanitizeAnalyzerOutput } from '../core/analyzer-sanitizer.js';
import { buildPlotPlannerPrompt, LORE_INDEX_MAX_ENTRIES, parsePlotPlanOutput } from '../core/plot-planner.js';
import { appendTableDbLog, applyTableEditCommands, buildTableUpdatePrompt, captureTableFloorSnapshot,
  createStoryTableDatabaseState, MAX_SNAPSHOTS, snapshotTableData, getEffectiveDbBoundaryOrdinal, getOrderedSheets, isChronicleSheetName,
  parseTableEditResponse, planTableDatabaseUpdates, rollbackTableDatabaseStateToOrdinal } from '../core/table-db-engine.js';
import { exportShujukuTemplateObject, parseShujukuTemplateJson } from '../core/table-db-template.js';
import type { PendingPlotPlan, StoryTableDatabaseState, TableReplySnapshot, TableDbRunLogEntry } from '../core/table-db-types.js';
import { buildShujukuSummaryFromDbState, buildTableDbOverviewForPlanner } from '../core/table-db-worldbook.js';
import type { CharacterCard, Lorebook, StoryTurn } from '../core/types.js';
import type { planningContext } from './composer.js';
import type { ExternalTask } from './external-api.js';
import { directorPrompt, goalsActive } from './plot-goals.js';
import { readJson, THREAD_ID, writeJson, type BackgroundJob, type DirectorMode, type Story } from './store.js';

type Database = StoryTableDatabaseState & {
  // Only inactive replies live here. This stays in table-db/<story>.json, never in the story or IPC.
  // An imported template or hand-entered rows before the first fill are the common base.
  beforeReplies?: TableReplySnapshot;
  replySnapshots?: Record<string, TableReplySnapshot & { ordinal: number }>;
  lastJob?: { key: string; result: { appliedOps: number; summary: string } };
  sequences?: Record<string, { row: number; code: number }>;
};
type ArchiveSnapshot = Pick<StoryAnalyzerState, 'baselineOrdinal' | 'bookmarks' | 'triggeredKeys'> & {
  scheduleKey?: string; id: string; taskName: string; outputKey: string; ordinal: number; capturedAt: string; entries: Lorebook['entries'];
};
export type AnalyzerState = StoryAnalyzerState & {
  lastJob?: { key: string; result: { sanitizedCount: number; summary: string } };
  scheduleKey?: string; chatLorebook: Lorebook; lastProcessedOrdinal: number; snapshots: ArchiveSnapshot[];
};

function stateFile(dir: string, kind: 'table-db' | 'analyzer', id: string, create = false) {
  if (typeof id !== 'string' || !THREAD_ID.test(id)) throw Error('故事 ID 无效。');
  const folder = join(dir, kind);
  if (create) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = lstatSync(folder, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw Error('记忆目录无效。');
  if (create) chmodSync(folder, 0o700);
  const file = join(folder, id + '.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('记忆文件必须是独立普通文件。');
  return { file, exists: !!stat };
}

function bounded(value: unknown, kib: number) {
  if (Buffer.byteLength(JSON.stringify(value)) > kib * 1024) throw Error('记忆数据过大，请精简后重试。');
}

export function parseTemplate(json: string) {
  if (typeof json !== 'string' || Buffer.byteLength(json) > 768 * 1024) throw Error('模板无效或过大。');
  // Limit rectangular expansion before the core pads short rows to the header width.
  let raw: unknown = json;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof raw === 'string' && raw.trim()) raw = JSON.parse(raw);
    else if (raw && typeof raw === 'object' && 'template' in raw && !('sheets' in raw)) raw = raw.template;
    else break;
  }
  if (raw && typeof raw === 'object') {
    const sheets = 'sheets' in raw && Array.isArray(raw.sheets) ? raw.sheets : Object.values(raw);
    let cells = 0;
    for (const sheet of sheets) {
      if (!Array.isArray(sheet?.content)) continue;
      const width = sheet.content.find((row: unknown) => Array.isArray(row) && row.length)?.length ?? 0;
      cells += width * sheet.content.length;
      if (cells > 220000 || width > 2048) throw Error('模板表格过大。');
    }
  }
  if (typeof raw === 'string' && raw.trim() || raw && typeof raw === 'object' && 'template' in raw &&
      !('sheets' in raw && Array.isArray(raw.sheets))) throw Error('模板嵌套过深。');
  const template = parseShujukuTemplateJson(raw);
  const ids = new Set<string>();
  for (const sheet of template.sheets) {
    if (!/^sheet_.+/.test(sheet.uid) || ids.has(sheet.uid) || sheet.uid.length > 256 ||
        new Set(sheet.content.slice(1).map(row => row[0])).size !== sheet.content.length - 1)
      throw Error('表格 UID 或行标识无效或重复。');
    ids.add(sheet.uid);
  }
  bounded(template, 640);
  return template;
}

export function newTableDb(s: Story, json = s.tableDbConfig.customTemplateJson ?? '', name = s.tableDbConfig.customTemplateName) {
  const db: Database = createStoryTableDatabaseState(s.id, s.cardId, parseTemplate(json), name);
  if (tableDbStats(db).totalRows) db.beforeReplies = snapshotTableData(db);
  return db;
}

export function readTableDbState(dir: string, s: Story, warnings: string[] = []): Database {
  const { file, exists } = stateFile(dir, 'table-db', s.id);
  if (!exists) return newTableDb(s);
  return readJson<Database>(file, warnings, () => newTableDb(s), db => db?.storyKey === s.id &&
    Array.isArray(db.sheetOrder) && db.sheetOrder.length > 0 && !!db.sheets && !!db.floorSnapshots &&
    !!db.lastProcessedOrdinalBySheet && !!db.lockedRowsBySheet && Array.isArray(db.logs) &&
    db.sheetOrder.every(uid => db.sheets[uid]?.uid === uid && Array.isArray(db.sheets[uid].content?.[0])));
}

export function writeTableDbState(dir: string, db: Database) {
  db.updatedAt = new Date().toISOString();
  bounded(tableDbWirePayload(db), 704);
  writeJson(stateFile(dir, 'table-db', db.storyKey, true).file, db);
}
export function deleteTableDbState(dir: string, id: string) {
  rmSync(stateFile(dir, 'table-db', id).file, { force: true });
}
export function cloneTableDbState(dir: string, from: Story, to: Story) {
  if (stateFile(dir, 'table-db', from.id).exists)
    writeTableDbState(dir, { ...readTableDbState(dir, from), storyKey: to.id, cardId: to.cardId });
}

function emptyAnalyzer(s: Story): AnalyzerState {
  return { ...createDefaultStoryAnalyzerState(s.id, s.cardId), lastProcessedOrdinal: 0, snapshots: [],
    chatLorebook: createEmptyChatAnalysisLorebook(s.id, s.card.name) };
}
export function readAnalyzerState(dir: string, s: Story, warnings: string[] = []): AnalyzerState {
  const { file, exists } = stateFile(dir, 'analyzer', s.id);
  const empty = emptyAnalyzer(s);
  const state = exists ? readJson<AnalyzerState>(file, warnings, empty, a => a?.storyKey === s.id && Array.isArray(a.chatLorebook?.entries)
    && Array.isArray(a.snapshots) && Array.isArray(a.logs) && Array.isArray(a.triggeredKeys) && !!a.bookmarks) : empty;
  // Bookmarks are scoped to the selected task definitions. A new preset can reuse the same task IDs.
  if (state.scheduleKey && state.scheduleKey !== scheduleKey(s)) {
    delete state.scheduleKey;
    state.baselineOrdinal = 0;
    state.triggeredKeys = [];
    state.bookmarks = {};
  }
  return state;
}
export function writeAnalyzerState(dir: string, state: AnalyzerState) {
  state.updatedAt = new Date().toISOString();
  bounded({ ...state, snapshots: [], lastSnapshot: undefined }, 704);
  writeJson(stateFile(dir, 'analyzer', state.storyKey, true).file, state);
}
export function deleteAnalyzerState(dir: string, id: string) {
  rmSync(stateFile(dir, 'analyzer', id).file, { force: true });
}
export function cloneAnalyzerState(dir: string, from: Story, to: Story) {
  if (!stateFile(dir, 'analyzer', from.id).exists) return;
  const a = readAnalyzerState(dir, from);
  a.chatLorebook.id = 'chat-analysis-' + to.id;
  writeAnalyzerState(dir, { ...a, storyKey: to.id, cardId: to.cardId });
}

export function storyTurns(s: Story): StoryTurn[] {
  return s.floors.map((f, i) => ({ index: i + 1, turnId: f.turnId ?? f.key, userMessage: f.input,
    ...(f.player === undefined ? {} : { userName: f.player }), ...(f.userOnly && { userOnly: true as const }),
    narrative: f.text, memorySummary: f.memorySummary, timestamp: f.startedAt ?? 0, createdAt: new Date(f.startedAt ?? 0).toISOString() }));
}
export function currentStoryOrdinal(s: Story, openingText: string) {
  return countStoryOrdinals(storyTurns(s), openingText);
}
function coreCard(s: Story): CharacterCard {
  return { ...s.card, id: s.cardId, creatorNotes: '', tags: [], importedAt: '',
    embeddedLorebook: s.embeddedLorebookEnabled ? s.card.embeddedLorebook : undefined };
}

export function tableDbStats(db?: Database | null) {
  const sheets = db ? getOrderedSheets(db) : [];
  return { sheetCount: sheets.length, totalRows: sheets.reduce((n, t) => n + t.content.length - 1, 0),
    lockedRows: Object.values(db?.lockedRowsBySheet ?? {}).reduce((n, ids) => n + ids.length, 0),
    snapshotCount: Object.keys(db?.floorSnapshots ?? {}).length, boundaryOrdinal: getEffectiveDbBoundaryOrdinal(db),
    updatedAt: db?.updatedAt ?? '', templateName: db?.templateName ?? '' };
}
export function hasTableDbDataToProtect(db: Database) {
  const stats = tableDbStats(db);
  return !!(stats.totalRows || stats.lockedRows || stats.snapshotCount || Object.keys(db.replySnapshots ?? {}).length);
}
// The shared core calls both hosted execution modes 'subagent'. Preserve the actual mode for the reader.
type Executor = DirectorMode | 'external_api';
function logExecutor(executor: Executor) {
  return executor === 'external_api' ? { executor } as const : { executor: 'subagent', directorMode: executor } as const;
}
function wireLogs<T extends { executor: string; directorMode?: DirectorMode }>(logs: T[]) {
  return logs.map(log => ({ ...log, executor: log.executor === 'external_api' ? log.executor : log.directorMode ?? log.executor }));
}

export function tableDbWirePayload(db: Database) {
  const { lastJob, sequences, replySnapshots, beforeReplies, ...state } = db;
  const snapshots = Object.values(db.floorSnapshots).map(({ ordinal, capturedAt, sheets }) => ({
    ordinal, capturedAt, totalRows: Object.values(sheets).reduce((n, rows) => n + rows.length - 1, 0),
  })).sort((a, b) => b.ordinal - a.ordinal);
  return { state: { ...state, logs: wireLogs(db.logs), floorSnapshots: {} }, stats: tableDbStats(db), snapshots };
}
export function exportTemplate(db: Database, includeDataRows = false) {
  return JSON.stringify(exportShujukuTemplateObject(getOrderedSheets(db), { includeDataRows, mate: db.mate }));
}

function getSheet(db: Database, uid: string) {
  if (typeof uid !== 'string' || !Object.hasOwn(db.sheets, uid)) throw Error('表格不存在。');
  return db.sheets[uid];
}

// Keep high water marks even when the highest row is deleted.
function sequence(db: Database, uid: string) {
  const sheet = getSheet(db, uid);
  const col = isChronicleSheetName(sheet.name) ? sheet.content[0].findIndex((h, i) => i > 0 && /编码|索引/.test(h)) : -1;
  const seq = (db.sequences ??= {})[uid] ??= { row: 0, code: 0 };
  for (const row of sheet.content.slice(1)) {
    seq.row = Math.max(seq.row, parseInt(row[0], 10) || 0);
    seq.code = Math.max(seq.code, Number(/^AM(\d+)$/i.exec(row[col])?.[1]) || 0);
  }
  if (!Number.isSafeInteger(seq.row + 1) || !Number.isSafeInteger(seq.code + 1)) throw Error('行编号超出范围。');
  return { seq, col };
}

export type RowEdit = { sheetUid: string; rowId?: string | number; rowIndex?: number; colIndex?: number;
  columnIndex?: number; value?: string; cells?: string[]; values?: string[]; locked?: boolean };
export function editTable(db: Database, op: 'updateCell' | 'deleteRow' | 'addRow' | 'toggleRowLock',
  p: RowEdit, specialIndex: boolean) {
  const uid = p.sheetUid, sheet = getSheet(db, uid), rows = sheet.content;
  const { seq, col } = sequence(db, uid);
  if (op === 'addRow') {
    const values = p.cells ?? p.values ?? [];
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string') || values.length >= rows[0].length)
      throw Error('新增行数据无效。');
    const row = rows[0].map((_, i) => i ? values[i - 1] ?? '' : String(++seq.row));
    if (specialIndex && col > 0) row[col] = 'AM' + String(++seq.code).padStart(4, '0');
    rows.push(row);
    return row[0];
  }
  // The reader passes content coordinates, including the header row and row_id column at zero.
  const index = p.rowId !== undefined ? rows.findIndex((row, i) => i > 0 && row[0] === String(p.rowId)) : p.rowIndex ?? -1;
  if (!Number.isInteger(index) || index < 1 || index >= rows.length) throw Error('数据行不存在。');
  const row = rows[index], locks = new Set(db.lockedRowsBySheet[uid] ?? []);
  if (op === 'toggleRowLock') {
    if (p.locked !== undefined && typeof p.locked !== 'boolean') throw Error('锁定状态无效。');
    if (p.locked ?? !locks.has(row[0])) locks.add(row[0]);
    else locks.delete(row[0]);
    db.lockedRowsBySheet[uid] = [...locks];
  } else if (op === 'deleteRow') {
    if (locks.has(row[0])) throw Error('该行已锁定，请先解锁。');
    rows.splice(index, 1);
  } else {
    const c = p.colIndex ?? p.columnIndex;
    if (c === undefined || !Number.isInteger(c) || c < 1 || c >= row.length || typeof p.value !== 'string')
      throw Error('单元格无效。');
    if (specialIndex && c === col) throw Error('纪要编码已锁定。');
    row[c] = p.value;
  }
  return row[0];
}

export function captureManualEdit(db: Database, ordinal: number, hasFloors: boolean) {
  if (hasFloors || db.floorSnapshots[ordinal]) captureTableFloorSnapshot(db, ordinal);
  else db.beforeReplies = snapshotTableData(db);
}

function hasLaterData(db: Database, ordinal: number) {
  return Object.keys(db.floorSnapshots).some(k => Number(k) > ordinal) ||
    Object.values(db.lastProcessedOrdinalBySheet).some(n => n > ordinal);
}

export function tableForPrefix(db: Database, ordinal: number) {
  if (hasLaterData(db, ordinal)) rollbackTable(db, ordinal, true);
}

export function rollbackTable(db: Database, ordinal: number, prefix = false) {
  const result = rollbackTableDatabaseStateToOrdinal(db, ordinal);
  const locks = db.floorSnapshots[result.restoredOrdinal]?.lockedRowsBySheet;
  if (locks) db.lockedRowsBySheet = { ...locks };
  if (result.clearedToEmpty && db.beforeReplies) {
    if (prefix) {
      for (const [uid, rows] of Object.entries(db.beforeReplies.sheets)) db.sheets[uid].content = rows;
      db.lockedRowsBySheet = { ...db.beforeReplies.lockedRowsBySheet };
    } else delete db.beforeReplies;
  }
  for (const [uid, ids] of Object.entries(db.lockedRowsBySheet)) {
    const rows = new Set(db.sheets[uid].content.slice(1).map(r => r[0]));
    db.lockedRowsBySheet[uid] = ids.filter(id => rows.has(id));
  }
  return result;
}

function chatTask({ systemPrompt, userPrompt }: { systemPrompt: string; userPrompt: string }, modelOverride?: string) {
  const messages: ExternalTask['messages'] = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];
  return { prompt: systemPrompt + '\n\n' + userPrompt, messages, modelOverride };
}

export function buildTableFillTask(s: Story, db: Database, openingText: string,
  options: { mode?: 'due' | 'full'; sheetUid?: string } = {}) {
  if (!s.tableDbConfig.enabled) return null;
  if (options.sheetUid !== undefined) getSheet(db, options.sheetUid);
  const turns = storyTurns(s), total = countStoryOrdinals(turns, openingText);
  const full = options.mode === 'full';
  const groups = planTableDatabaseUpdates(db, total, s.tableDbConfig, {
    manual: full, targetSheetKeys: options.sheetUid ? [options.sheetUid] : undefined });
  if (!groups.length) return null;
  // A response has a single table index space and a single committed frontier.
  const group = full ? { ...groups[0], startOrdinal: 1, endOrdinal: total,
    sheetKeys: [...new Set(groups.flatMap(g => g.sheetKeys))] } : groups[0];
  const bundle = buildTableUpdatePrompt({ state: db, group, openingGreeting: openingText, turns,
    charName: s.card.name, userName: s.player, cardSummary: s.card.description, turnUserNames: true });
  return { ...chatTask(bundle, s.tableDbConfig.externalModelOverride),
    targetOrdinal: group.endOrdinal, sheetUids: bundle.targetSheetKeys };
}

export function applyTableFillOutput(db: Database, rawText: string, targetOrdinal: number, sheetUids: string[],
  executor: Executor, specialIndexLockEnabled = true) {
  const parsed = parseTableEditResponse(rawText);
  if (!parsed.foundBlock || (!parsed.commands.length && (parsed.warnings.length ||
      !/<tableEdit>\s*(?:<!--\s*-->)?\s*<\/tableEdit>/i.test(rawText)))) throw Error('未取得有效的表格编辑指令。');
  if (parsed.commands.some(cmd => cmd.tableIdx >= sheetUids.length)) throw Error('编辑指令引用了未派发的表格。');
  const sequences = sheetUids.map(uid => ({ ...sequence(db, uid), existing: new Set(db.sheets[uid].content) }));
  // The core normalizes every existing chronicle row when index enforcement is on.
  // Preserve imported and locked rows exactly and assign codes only to new rows below.
  const result = applyTableEditCommands(db, sheetUids, parsed.commands, { specialIndexLockEnabled: false });
  sheetUids.forEach((uid, i) => {
    const { seq, col, existing } = sequences[i];
    for (const row of db.sheets[uid].content) {
      if (existing.has(row)) continue;
      row[0] = String(++seq.row);
      if (specialIndexLockEnabled && col > 0) row[col] = 'AM' + String(++seq.code).padStart(4, '0');
    }
    db.lastProcessedOrdinalBySheet[uid] = targetOrdinal;
  });
  const snapshot = snapshotTableData(db);
  // Sheets can be filled on different schedules. A catch-up batch must not freeze another
  // sheet's future rows into an earlier floor, even if its progress would be clamped later.
  if (hasLaterData(db, targetOrdinal)) {
    const prior = Object.values(db.floorSnapshots).filter(s => s.ordinal <= targetOrdinal)
      .sort((a, b) => b.ordinal - a.ordinal)[0] ?? db.beforeReplies;
    for (const uid of db.sheetOrder) {
      if (sheetUids.includes(uid)) continue;
      snapshot.sheets[uid] = prior?.sheets[uid] ?? [snapshot.sheets[uid][0]];
      snapshot.lockedRowsBySheet[uid] = prior?.lockedRowsBySheet?.[uid] ?? [];
      const progress = prior?.lastProcessedOrdinalBySheet[uid];
      if (progress === undefined) delete snapshot.lastProcessedOrdinalBySheet[uid];
      else snapshot.lastProcessedOrdinalBySheet[uid] = progress;
    }
  }
  captureTableFloorSnapshot(db, targetOrdinal, snapshot);
  const log: TableDbRunLogEntry = {
    at: Date.now(), kind: 'table_db', label: '填表', ...logExecutor(executor), ok: true,
    floorsRead: '#' + targetOrdinal, appliedOps: result.appliedCount };
  appendTableDbLog(db, log);
  return { appliedOps: result.appliedCount, summary: `已应用 ${result.appliedCount} 项编辑，锁定拦截 ${result.blockedByLockCount} 项。` };
}

// Same digest as core/prompt-assembler, without loading the desktop EJS runtime.
export function hashText(text: string) {
  return createHash('sha1').update(text).digest('hex').slice(0, 12);
}
export function buildQrfTask(s: Story, input: string, db: Database | null, rubyLorebook: Lorebook | null,
  context: ReturnType<typeof planningContext>) {
  const config = s.plotPlannerConfig;
  const overview = s.tableDbConfig.enabled && config.includeTableDbContext ? buildTableDbOverviewForPlanner(db) : null;
  // Hidden floors are left out, so the rest keep their own numbers.
  const turns = storyTurns({ ...s, floors: context.floors }).map((turn, i) => ({ ...turn, index: context.numbers[i] }));
  if (context.opening) turns.unshift({ turnId: 'opening', index: 0, narrative: context.opening, createdAt: '' });
  const director = goalsActive(s) ? directorPrompt(s, { earlier: context.earlierText,
    recall: !!overview?.hasChronicleCodes && config.enableChronicleRecall }) : undefined;
  const bundle = buildPlotPlannerPrompt({ config, userInput: context.input.trim(), card: coreCard(s), turns,
    userName: s.player, tableDbOverview: overview?.overviewText, hasChronicleCodes: overview?.hasChronicleCodes,
    rubyArchiveLorebook: rubyLorebook, loreIndexText: context.loreIndexText, matchedLoreText: context.matchedLoreText,
    ...(director && { director }) });
  return { ...chatTask(bundle, config.externalModelOverride), inputHash: hashText(input.trim()) };
}
export function finishQrfOutput(s: Story, rawText: string, inputHash: string, loreIndexDigest?: string,
  parsed = parsePlotPlanOutput(rawText, s.plotPlannerConfig.enableChronicleRecall)): PendingPlotPlan {
  const { planText, recalledCodes, promotedLoreCodes } = parsed;
  if (!planText) throw Error('剧情细纲为空。');
  // Never persist untrusted lore text, only bounded references to the dispatch-time index.
  const codes = promotedLoreCodes.filter(code => /^L\d{3}$/.test(code) && code !== 'L000' && Number(code.slice(1)) <= LORE_INDEX_MAX_ENTRIES);
  const plan = { planText, recalledCodes, inputHash, storyKey: s.id, createdAt: Date.now(),
    ...(loreIndexDigest && codes.length && { loreIndexDigest, promotedLoreCodes: codes }) };
  bounded(plan, 64);
  return plan;
}

export function effectiveAnalyzerConfig(s: Story) {
  if (s.customAnalyzerConfig) return { config: s.customAnalyzerConfig, source: 'imported' as const };
  if (s.card.analyzerConfig) return { config: s.card.analyzerConfig, source: 'card' as const };
  return { config: null, source: 'none' as const };
}
function activePreset(s: Story) {
  const { config } = effectiveAnalyzerConfig(s);
  return config && resolveActiveAnalyzerPreset(config, s.analyzerSettings.activePresetId);
}
function scheduleKey(s: Story) {
  return hashText(JSON.stringify(activePreset(s)));
}
export function analyzerSummary(s: Story, state?: AnalyzerState | null) {
  const { config, source } = effectiveAnalyzerConfig(s);
  const preset = activePreset(s);
  const entries = state?.chatLorebook.entries ?? [];
  return { source, hasConfig: !!config, activePresetId: preset?.id ?? '', activePresetName: preset?.name ?? '',
    presetCount: config?.presets.length ?? 0, taskCount: preset ? listAllEnabledTasks(preset).length : 0,
    presets: (config?.presets ?? []).slice(0, 32).map(({ id, name }) => ({ id, name: name.slice(0, 128) })),
    archiveEntryCount: entries.length, entryCount: entries.length, enabledCount: entries.filter(e => e.enabled).length,
    snapshotCount: state?.snapshots.length ?? 0, lastProcessedOrdinal: state?.lastProcessedOrdinal ?? 0,
    updatedAt: state?.updatedAt ?? '' };
}
export function analyzerWirePayload(s: Story, state: AnalyzerState) {
  const { config, source } = effectiveAnalyzerConfig(s);
  const summary = analyzerSummary(s, state);
  const snapshots = state.snapshots.map(({ id, taskName, outputKey, ordinal, capturedAt, entries }) =>
    ({ id, taskName, outputKey, floorOrdinal: ordinal, createdAt: capturedAt, entryCount: entries.length })).reverse();
  return { config, source, summary, state: {
    activePresetId: summary.activePresetId, lastProcessedOrdinal: state.lastProcessedOrdinal,
    entries: state.chatLorebook.entries, logs: wireLogs(state.logs), bookmarks: state.bookmarks, snapshots,
  } };
}

function dueRuby(s: Story, state: AnalyzerState, total: number) {
  const preset = activePreset(s);
  if (!preset) return [];
  // Match the upstream first-run baseline. Enabling halfway through an archive only tests the latest position.
  const baselineOrdinal = state.baselineOrdinal || (state.scheduleKey ? 0 : Math.max(0, total - 1));
  return collectDueTasks({ preset, baselineOrdinal, currentOrdinal: total,
    triggeredKeys: new Set(state.triggeredKeys) }).due.filter(item => item.sourceOrdinal > (state.bookmarks[item.taskKey] ?? 0));
}

export function rubyTask(s: Story, taskId: number, presetId: string) {
  const preset = activePreset(s);
  const task = preset && resolveTaskBySpec(preset, String(taskId));
  if (!task?.config.enabled || preset?.id !== presetId) throw Error('分析任务不存在或已禁用。');
  return task;
}

function* rubyCandidates(s: Story, state: AnalyzerState, db: Database | null, openingText: string,
  options: { taskId?: number; force?: boolean } = {}) {
  const { config } = effectiveAnalyzerConfig(s);
  const preset = activePreset(s);
  if (!s.analyzerSettings.enabled || !config || !preset) return;
  const turns = storyTurns(s), total = countStoryOrdinals(turns, openingText);
  const manual = options.taskId !== undefined || options.force;
  const selected = !manual ? null : options.taskId === undefined ? listAllEnabledTasks(preset)[0] : rubyTask(s, options.taskId, preset.id);
  const candidates = manual ? (selected ? [selected] : []) : dueRuby(s, state, total);
  if (!candidates.length) return;
  const shujukuSummary = config.summaryProvider === 'shujuku' && s.tableDbConfig.enabled
    ? buildShujukuSummaryFromDbState(db, s.tableDbConfig) : null;
  // One analysis consumes all unread floors, even when a task missed several cycles.
  const seen = new Set<string>();
  for (const { taskKey, config: task } of candidates) {
    if (seen.has(taskKey)) continue;
    seen.add(taskKey);
    const bookmark = state.bookmarks[taskKey] ?? 0;
    const incremental = buildIncrementalRead({ openingGreeting: openingText, turns,
      charName: config.charName || s.card.name, userName: s.player, bookmark: manual && bookmark >= total ? 0 : bookmark,
      customTags: config.customContentTags, task, useMemorySummary: !shujukuSummary && s.memoryEnabled,
      unlimitedInputChars: config.unlimitedInputChars, shujukuSummary, turnUserNames: true });
    if (!manual && (!incremental.rawText || !checkKeywordScan(task, incremental.rawText).run)) continue;
    yield { taskKey, task, incremental, total, config, preset };
  }
}

export function buildRubyTask(s: Story, state: AnalyzerState, db: Database | null, openingText: string,
  books: Lorebook[], options: { taskId?: number; force?: boolean } = {}) {
  for (const { taskKey, task, incremental, total, config, preset } of rubyCandidates(s, state, db, openingText, options)) {
    if (!task.outputKey) throw Error('分析任务缺少输出键。');
    const bundle = assembleAnalyzerTaskPrompt({ card: coreCard(s), cardConfig: config, preset, taskKey, task,
      chatLorebook: state.chatLorebook, externalLorebooks: books, incremental, userName: s.player,
      respectCardFraming: true, chatVariables: s.floors.at(-1)?.state ?? s.initState });
    if ('error' in bundle) throw Error(bundle.error);
    return { prompt: bundle.subagentSystemPrompt, messages: bundle.messages, cardGen: config.gen,
      taskId: taskKey === 'startup' ? 0 : task.id,
      presetId: preset.id, label: task.displayName, targetOrdinal: total };
  }
  return null;
}

export function applyRubyOutput(s: Story, state: AnalyzerState, task: ReturnType<typeof rubyTask>,
  rawText: string, floorOrdinal: number, executor: Executor = s.directorMode) {
  const clean = sanitizeAnalyzerOutput(rawText);
  const due = dueRuby(s, state, floorOrdinal);
  const result = applyAnalyzerOutputToLorebook({ lorebook: state.chatLorebook, state, task: task.config,
    taskKey: task.taskKey, rawOutput: clean.text, endOrdinal: floorOrdinal, enableSanitizer: false });
  if (!result.ok) throw Error(result.reason || '分析结果不可用。');
  // Do not skip a sibling task scheduled at the same position.
  const remaining = due.find(item => item.taskKey !== task.taskKey);
  state.baselineOrdinal = Math.max(state.baselineOrdinal, remaining ? remaining.sourceOrdinal - 1 : floorOrdinal);
  state.triggeredKeys = due.filter(item => item.taskKey === task.taskKey && item.sourceOrdinal > state.baselineOrdinal)
    .map(item => item.idempotencyKey);
  state.lastProcessedOrdinal = Math.max(state.lastProcessedOrdinal, floorOrdinal);
  state.scheduleKey = scheduleKey(s);
  state.snapshots.push({ scheduleKey: state.scheduleKey, id: randomUUID(), taskName: task.config.displayName, outputKey: task.config.outputKey,
    ordinal: state.lastProcessedOrdinal, capturedAt: state.updatedAt,
    entries: structuredClone(state.chatLorebook.entries), baselineOrdinal: state.baselineOrdinal,
    bookmarks: { ...state.bookmarks }, triggeredKeys: [...state.triggeredKeys] });
  if (state.snapshots.length > 32) state.snapshots.shift();
  const log: StoryAnalyzerState['logs'][number] = {
    at: Date.now(), taskKey: task.taskKey, displayName: task.config.displayName, ...logExecutor(executor),
    ok: true, outputKey: task.config.outputKey, floorsRead: '#' + floorOrdinal,
    sanitizedSummary: formatSanitizeSummary(clean.removed) };
  state.logs.unshift(log);
  state.logs.length = Math.min(state.logs.length, 40);
  return { sanitizedCount: clean.removed.reduce((n, hit) => n + hit.count, 0), summary: '已更新档案「' + task.config.outputKey + '」。' };
}

export function logExternalFailure(dir: string, s: Story, job: BackgroundJob, reason: string) {
  const failure = { at: Date.now(), executor: 'external_api', ok: false, reason } as const;
  if (job.kind === 'table_fill') {
    const db = readTableDbState(dir, s);
    appendTableDbLog(db, { ...failure, kind: 'table_db', label: job.label });
    writeTableDbState(dir, db);
  } else if (job.kind === 'ruby_analyze') {
    const state = readAnalyzerState(dir, s);
    const task = rubyTask(s, job.taskId!, job.presetId!);
    state.logs.unshift({ ...failure, taskKey: task.taskKey, displayName: job.label, outputKey: task.config.outputKey });
    state.logs.length = Math.min(state.logs.length, 40);
    writeAnalyzerState(dir, state);
  }
}

export function rollbackAnalyzer(s: Story, state: AnalyzerState, ordinal?: number, index?: number) {
  if (index !== undefined) {
    if (!Number.isInteger(index) || !state.snapshots[index]) throw Error('档案快照不存在。');
    state.snapshots.length = index + 1;
  } else if (ordinal === undefined) {
    const latest = state.snapshots.at(-1);
    if (!latest) throw Error('当前没有档案快照。');
    if (JSON.stringify(latest.entries) === JSON.stringify(state.chatLorebook.entries)) state.snapshots.pop();
  } else {
    state.snapshots = state.snapshots.filter(snap => snap.ordinal <= ordinal);
  }
  const snap = state.snapshots.at(-1);
  state.chatLorebook.entries = structuredClone(snap?.entries ?? []);
  state.scheduleKey = snap?.scheduleKey;
  state.bookmarks = { ...snap?.bookmarks };
  state.triggeredKeys = [...(snap?.triggeredKeys ?? [])];
  state.baselineOrdinal = snap?.baselineOrdinal ?? 0;
  state.lastProcessedOrdinal = snap?.ordinal ?? 0;
  delete state.lastSnapshot;
  const preset = activePreset(s);
  resyncAnalyzerStateAfterRollback(state, ordinal ?? state.lastProcessedOrdinal,
    preset ? computeCycleLength(preset.startupTask, preset.tasks) : 0);
}

type ReplyChange = { before: Story; after: Story };

// The database file namespaces by story, so a branch can inherit matching snapshots without
// referring back to its parent. Never use a timestamp or a provider's turn id as identity.
function replyKey(s: Story, index: number) {
  const hash = createHash('sha256').update(JSON.stringify([s.cardId, index]));
  for (let i = 0; i <= index; i++) {
    const f = s.floors[i];
    hash.update(JSON.stringify([f.replyGroup ?? f.key, f.activeCandidate ?? 0, f.input, f.text]));
  }
  return hash.digest('hex');
}

export function dropReplySnapshots(db: Database, after: number) {
  if (!db.replySnapshots) return;
  for (const [key, snap] of Object.entries(db.replySnapshots)) {
    if (snap.ordinal > after) delete db.replySnapshots[key];
  }
  if (!Object.keys(db.replySnapshots).length) delete db.replySnapshots;
}

function switchReply(db: Database, change: ReplyChange, index: number, ordinal: number) {
  const outgoing = replyKey(change.before, index), incoming = replyKey(change.after, index);
  const saved = db.replySnapshots?.[incoming];
  const history = db.floorSnapshots[ordinal];
  const beyond = hasLaterData(db, ordinal);
  // Earlier replies must use the rows and locks from that point, never those of a later floor.
  if (history || (!beyond && Object.values(db.lastProcessedOrdinalBySheet).some(n => n === ordinal))) {
    const data = beyond && history ? history : snapshotTableData(db);
    (db.replySnapshots ??= {})[outgoing] = { ordinal, sheets: data.sheets,
      lastProcessedOrdinalBySheet: data.lastProcessedOrdinalBySheet,
      lockedRowsBySheet: data.lockedRowsBySheet ?? db.lockedRowsBySheet };
  }
  // Trim the future first: otherwise the core's snapshot cap may evict the restored floor.
  tableForPrefix(db, ordinal - 1);
  if (saved && saved.ordinal === ordinal) {
    captureTableFloorSnapshot(db, ordinal, saved);
    rollbackTable(db, ordinal, true);
    delete db.replySnapshots![incoming];
  }
  const keys = Object.keys(db.replySnapshots ?? {});
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SNAPSHOTS))) delete db.replySnapshots![key];
}

export function syncAddonsAfterFloorChange(dir: string, s: Story, openingText: string, commit?: () => void,
  change?: ReplyChange) {
  // Restore earlier files if a later atomic rename fails. Snapshot bodies are immutable during rollback.
  const restore: Array<() => void> = [];
  try {
    const total = currentStoryOrdinal(s, openingText);
    if (stateFile(dir, 'table-db', s.id).exists) {
      const db = readTableDbState(dir, s);
      const swap = !!change;
      if (swap || Object.values(db.replySnapshots ?? {}).some(snap => snap.ordinal > total) ||
          hasLaterData(db, total)) {
        const previous = { ...db, sheets: structuredClone(db.sheets), lockedRowsBySheet: { ...db.lockedRowsBySheet },
          replySnapshots: { ...db.replySnapshots }, floorSnapshots: { ...db.floorSnapshots } };
        dropReplySnapshots(db, swap ? total + 1 : total);
        if (swap) switchReply(db, change, s.floors.length, total + 1);
        else tableForPrefix(db, total);
        writeTableDbState(dir, db);
        restore.push(() => writeTableDbState(dir, previous));
      }
    }
    if (stateFile(dir, 'analyzer', s.id).exists) {
      const state = readAnalyzerState(dir, s);
      if (state.lastProcessedOrdinal > total) {
        const previous = { ...state, chatLorebook: { ...state.chatLorebook } };
        rollbackAnalyzer(s, state, total);
        writeAnalyzerState(dir, state);
        restore.push(() => writeAnalyzerState(dir, previous));
      }
    }
    commit?.();
  } catch (error) {
    for (const undo of restore.reverse()) undo();
    throw error;
  }
}

export function computeDueBackground(s: Story, db: Database | null, state: AnalyzerState | null, openingText: string) {
  const table = s.tableDbConfig.enabled && db;
  const ruby = s.analyzerSettings.enabled && s.analyzerSettings.autoTrigger && state;
  const groups = table ? planTableDatabaseUpdates(table, currentStoryOrdinal(s, openingText), s.tableDbConfig) : [];
  const due: string[] = [];
  if (ruby) {
    for (const { task } of rubyCandidates(s, ruby, db, openingText)) due.push(task.displayName.slice(0, 100));
  }
  return { tableDbDue: !!groups.length, tableDbGroupCount: groups.length, rubyDueCount: due.length,
    rubyDueNames: due.slice(0, 20) };
}
