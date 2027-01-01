import {
  cleanAnalyzerBodyText,
  countStoryOrdinals,
  extractAnalyzerBodyContent,
} from './analyzer-engine.js';
import type { StoryTurn } from './types.js';
import type {
  StoryTableDatabaseState,
  TableDatabaseConfig,
  TableDbRunLogEntry,
  TableFloorSnapshot,
  TableSheet,
  TableTemplateDocument,
} from './table-db-types.js';

const MAX_DB_LOGS = 50;
export const MAX_SNAPSHOTS = 120;

export function isChronicleSheetName(name: string): boolean {
  const n = String(name || '').trim();
  return n === '纪要表' || n === '总结表' || n === '纪要';
}

export function isOutlineSheetName(name: string): boolean {
  const n = String(name || '').trim();
  return n === '总体大纲' || n === '剧情大纲';
}

export function cloneSheetContent(content: ReadonlyArray<ReadonlyArray<string>>): string[][] {
  return content.map((row) => row.map((c) => String(c ?? '')));
}

export function createStoryTableDatabaseState(
  storyKey: string,
  cardId: string,
  template: TableTemplateDocument,
  templateName?: string,
): StoryTableDatabaseState {
  const sorted = [...template.sheets].sort((a, b) => a.orderNo - b.orderNo);
  const sheets: Record<string, TableSheet> = {};
  const sheetOrder: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    sheetOrder.push(s.uid);
    sheets[s.uid] = {
      ...s,
      orderNo: i,
      content: cloneSheetContent(s.content),
      sourceData: { ...s.sourceData },
      updateConfig: { ...s.updateConfig },
      exportConfig: {
        ...s.exportConfig,
        extraIndexColumns: [...s.exportConfig.extraIndexColumns],
        extraIndexColumnModes: { ...s.exportConfig.extraIndexColumnModes },
        entryPlacement: { ...s.exportConfig.entryPlacement },
        extraIndexPlacement: { ...s.exportConfig.extraIndexPlacement },
      },
    };
  }
  return {
    storyKey,
    cardId,
    templateName: templateName?.trim() || String(template.mate?.name ?? '默认 8 表记忆模板'),
    sheetOrder,
    sheets,
    mate: template.mate ? { ...template.mate } : undefined,
    lastProcessedOrdinalBySheet: {},
    lockedRowsBySheet: {},
    floorSnapshots: {},
    logs: [],
    updatedAt: new Date().toISOString(),
  };
}

export function getOrderedSheets(state: StoryTableDatabaseState): TableSheet[] {
  const out: TableSheet[] = [];
  const seen = new Set<string>();
  for (const uid of state.sheetOrder) {
    const s = state.sheets[uid];
    if (s) {
      out.push(s);
      seen.add(uid);
    }
  }
  for (const [uid, s] of Object.entries(state.sheets)) {
    if (!seen.has(uid) && s) out.push(s);
  }
  return out;
}

/**
 * Computes the effective processed AI floor ordinal of the database for
 * sliding-window takeover and RUBY summaryProvider boundary replacement.
 * Prioritizes chronicle/summary sheet frontier when > 0, else max frontier across all sheets.
 */
export function getEffectiveDbBoundaryOrdinal(state: StoryTableDatabaseState | null | undefined): number {
  if (!state) return 0;
  let chronicleMax = 0;
  let overallMax = 0;
  for (const sheet of getOrderedSheets(state)) {
    const ord = Number(state.lastProcessedOrdinalBySheet[sheet.uid] ?? 0);
    if (!Number.isFinite(ord) || ord <= 0) continue;
    if (ord > overallMax) overallMax = ord;
    if (isChronicleSheetName(sheet.name) && ord > chronicleMax) {
      chronicleMax = ord;
    }
  }
  return chronicleMax > 0 ? chronicleMax : overallMax;
}

export function hasAnyDbDataRows(state: StoryTableDatabaseState | null | undefined): boolean {
  if (!state) return false;
  for (const sheet of getOrderedSheets(state)) {
    if (sheet.content.length > 1) {
      for (let r = 1; r < sheet.content.length; r++) {
        const row = sheet.content[r];
        if (row && row.slice(1).some((cell) => String(cell ?? '').trim().length > 0)) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface TableUpdatePlanGroup {
  groupId: number;
  sheetKeys: string[];
  sheetNames: string[];
  startOrdinal: number;
  endOrdinal: number;
  batchSize: number;
  contextDepth: number;
}

/**
 * Schedules due sheets using shujuku-compatible per-sheet frontiers:
 * - `-1` inherits global config
 * - `updateFrequency === 0` disables automatic updates (manual only)
 * - Groups due sheets by `(groupId, startOrdinal, endOrdinal, batchSize)` into batched LLM calls
 */
export function planTableDatabaseUpdates(
  state: StoryTableDatabaseState,
  totalOrdinals: number,
  cfg: TableDatabaseConfig,
  options: { manual?: boolean; targetSheetKeys?: string[] } = {},
): TableUpdatePlanGroup[] {
  if (totalOrdinals <= 0) return [];
  const sheets = getOrderedSheets(state);
  const filterSet =
    options.targetSheetKeys && options.targetSheetKeys.length > 0
      ? new Set(options.targetSheetKeys)
      : null;

  interface SheetDueItem {
    sheetKey: string;
    sheetName: string;
    groupId: number;
    startOrdinal: number;
    endOrdinal: number;
    batchSize: number;
    contextDepth: number;
  }

  const dueItems: SheetDueItem[] = [];

  for (const sheet of sheets) {
    if (sheet.enable === false) continue;
    if (filterSet && !filterSet.has(sheet.uid)) continue;

    const uc = sheet.updateConfig;
    const freq = uc.updateFrequency === -1 ? cfg.autoUpdateFrequency : uc.updateFrequency;
    const skip = Math.max(0, uc.skipFloors === -1 ? cfg.skipUpdateFloors : uc.skipFloors);
    const batch = Math.max(1, uc.batchSize === -1 ? cfg.updateBatchSize : uc.batchSize);
    const depth = Math.max(1, uc.contextDepth <= 0 ? cfg.autoUpdateThreshold : uc.contextDepth);
    const groupId = Number.isFinite(uc.groupId) ? Math.trunc(uc.groupId) : -1;

    if (!options.manual && freq <= 0) continue;

    const eligibleEnd = totalOrdinals - (options.manual ? 0 : skip);
    if (eligibleEnd <= 0) continue;

    const lastProcessed = Math.max(0, Number(state.lastProcessedOrdinalBySheet[sheet.uid] ?? 0));
    let startOrdinal = lastProcessed + 1;
    if (startOrdinal > eligibleEnd) {
      if (options.manual) {
        // Manual fill on already-processed state re-reads the latest window
        startOrdinal = Math.max(1, eligibleEnd - Math.min(batch, depth) + 1);
      } else {
        continue;
      }
    }

    const unrecordedCount = eligibleEnd - startOrdinal + 1;
    if (!options.manual && unrecordedCount < freq) continue;

    // Slice into consecutive batches of size `batchSize` when catching up over many floors (capped at 10 batches per pass)
    const MAX_BATCHES_PER_SHEET = 10;
    let cursor = startOrdinal;
    let batchCount = 0;
    while (cursor <= eligibleEnd && batchCount < MAX_BATCHES_PER_SHEET) {
      const batchEnd = Math.min(eligibleEnd, cursor + batch - 1);
      dueItems.push({
        sheetKey: sheet.uid,
        sheetName: sheet.name,
        groupId,
        startOrdinal: cursor,
        endOrdinal: batchEnd,
        batchSize: batch,
        contextDepth: depth,
      });
      cursor = batchEnd + 1;
      batchCount += 1;
    }
  }

  if (dueItems.length === 0) return [];

  const grouped = new Map<string, TableUpdatePlanGroup>();
  for (const item of dueItems) {
    const key = `${item.groupId}|${item.startOrdinal}|${item.endOrdinal}|${item.batchSize}`;
    let g = grouped.get(key);
    if (!g) {
      g = {
        groupId: item.groupId,
        sheetKeys: [],
        sheetNames: [],
        startOrdinal: item.startOrdinal,
        endOrdinal: item.endOrdinal,
        batchSize: item.batchSize,
        contextDepth: item.contextDepth,
      };
      grouped.set(key, g);
    }
    g.sheetKeys.push(item.sheetKey);
    g.sheetNames.push(item.sheetName);
    if (item.contextDepth > g.contextDepth) g.contextDepth = item.contextDepth;
  }

  return Array.from(grouped.values()).sort((a, b) => a.startOrdinal - b.startOrdinal || a.groupId - b.groupId);
}

/**
 * Strips SQL examples (`SQL示例: ...`, `INSERT INTO ...`, `UPDATE ...`, `DELETE FROM ...`)
 * from community shujuku 2.x sheet notes/nodes so native JSON/DSL mode never confuses the model.
 */
export function stripSqlExamplesForNativeMode(text: string | undefined): string {
  if (!text || !text.trim()) return '';
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const kept: string[] = [];
  let skippingSqlContinuation = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      skippingSqlContinuation = false;
      if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    if (/^【[^】]*SQL示例[^】]*】$/i.test(trimmed)) {
      skippingSqlContinuation = false;
      continue;
    }
    const isSqlStart =
      /^(?:(?:新增|更新|删除|初始化)?SQL\s*示例(?:\s*[（(][^）)]*[）)])?\s*[:：]|(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|REPLACE\s+INTO|UPDATE\s+[A-Za-z_]\w*|DELETE\s+FROM)\b)/i.test(
        trimmed,
      );
    if (isSqlStart) {
      skippingSqlContinuation = !trimmed.endsWith(';');
      continue;
    }
    if (skippingSqlContinuation && /^(?:VALUES|SET|WHERE|AND|OR|ON)\b/i.test(trimmed)) {
      if (trimmed.endsWith(';')) skippingSqlContinuation = false;
      continue;
    }
    skippingSqlContinuation = false;
    kept.push(line);
  }

  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
  return kept.join('\n').trim();
}

function escapeCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '\\n');
}

export function formatSheetForPrompt(
  sheet: TableSheet,
  tableIndex: number,
  lockedRowIds: ReadonlySet<string>,
): string {
  const headers = sheet.content[0]?.slice(1) ?? [];
  const dataRows = sheet.content.slice(1);
  const lines: string[] = [];
  lines.push(`### [${tableIndex}] ${sheet.name} (${sheet.uid})`);

  const note = stripSqlExamplesForNativeMode(sheet.sourceData.note);
  const initNode = stripSqlExamplesForNativeMode(sheet.sourceData.initNode);
  const insertNode = stripSqlExamplesForNativeMode(sheet.sourceData.insertNode);
  const updateNode = stripSqlExamplesForNativeMode(sheet.sourceData.updateNode);
  const deleteNode = stripSqlExamplesForNativeMode(sheet.sourceData.deleteNode);

  if (note) lines.push(`说明: ${note}`);
  if (dataRows.length === 0 && initNode) lines.push(`初始化规则: ${initNode}`);
  if (insertNode) lines.push(`新增规则: ${insertNode}`);
  if (updateNode) lines.push(`更新规则: ${updateNode}`);
  if (deleteNode) lines.push(`删除规则: ${deleteNode}`);

  const colSpecs = headers.map((h, idx) => `"${idx}": "${h}"`).join(', ');
  lines.push(`列索引映射 (0基): { ${colSpecs} }`);

  if (dataRows.length === 0) {
    lines.push('当前数据: (空表)');
  } else {
    // Respect sendLatestRows (and default to latest 10 rows for chronicle/summary sheets so 100+ turn logs never bloat prompts)
    const configuredLatest =
      typeof sheet.updateConfig.sendLatestRows === 'number' && sheet.updateConfig.sendLatestRows > 0
        ? Math.floor(sheet.updateConfig.sendLatestRows)
        : isChronicleSheetName(sheet.name)
          ? 10
          : 0;
    const startRowIdx =
      configuredLatest > 0 && dataRows.length > configuredLatest
        ? dataRows.length - configuredLatest
        : 0;

    if (startRowIdx > 0) {
      const codeCol = headers.findIndex((h) => /编码|索引/.test(h));
      let lastCodeNote = '';
      if (codeCol >= 0) {
        for (let r = dataRows.length - 1; r >= 0; r--) {
          const code = String(dataRows[r]?.[codeCol + 1] ?? '').trim();
          if (code) {
            lastCodeNote = `，当前最大编码为 ${code}`;
            break;
          }
        }
      }
      lines.push(`（已省略较早的 ${startRowIdx} 条历史行${lastCodeNote}，以下仅展示最近 ${dataRows.length - startRowIdx} 行，rowIdx 为原始 0 基行号）`);
    }

    lines.push(`| rowIdx | ${headers.join(' | ')} |`);
    lines.push(`|---|${headers.map(() => '---').join('|')}|`);
    for (let r = startRowIdx; r < dataRows.length; r++) {
      const row = dataRows[r];
      const rowId = String(row[0] ?? r + 1);
      const lockMark = lockedRowIds.has(rowId) ? ' [LOCKED]' : '';
      const cells = headers.map((_, cIdx) => escapeCell(row[cIdx + 1] ?? ''));
      lines.push(`| ${r}${lockMark} | ${cells.join(' | ')} |`);
    }
  }

  return lines.join('\n');
}

export function formatStoryFloorRangeText(params: {
  openingGreeting: string;
  turns: ReadonlyArray<StoryTurn>;
  startOrdinal: number;
  endOrdinal: number;
  charName: string;
  userName: string;
  /** Label each player line with the name its turn was written under, where the turn has one. */
  turnUserNames?: boolean;
}): string {
  const { openingGreeting, turns, startOrdinal, endOrdinal, charName, userName, turnUserNames } = params;
  const hasOpening = Boolean(openingGreeting && openingGreeting.trim().length > 0);
  const totalOrd = countStoryOrdinals(turns, openingGreeting);
  const clampedStart = Math.max(1, startOrdinal);
  const clampedEnd = Math.min(totalOrd, endOrdinal);
  if (clampedStart > clampedEnd) return '';

  const blocks: string[] = [];
  for (let ord = clampedStart; ord <= clampedEnd; ord++) {
    if (hasOpening && ord === 1) {
      const cleaned = cleanAnalyzerBodyText(extractAnalyzerBodyContent(openingGreeting));
      if (cleaned) blocks.push(`【第 ${ord} 楼 · ${charName || '角色'}】\n${cleaned}`);
      continue;
    }
    const turnIdx = hasOpening ? ord - 2 : ord - 1;
    const turn = turns[turnIdx];
    if (!turn) continue;
    const parts: string[] = [];
    if (turn.userMessage?.trim()) {
      const u = cleanAnalyzerBodyText(turn.userMessage);
      if (u) parts.push(`【${(turnUserNames && turn.userName) || userName || 'User'}】${u}`);
    }
    const ai = cleanAnalyzerBodyText(extractAnalyzerBodyContent(turn.narrative || ''));
    if (ai) parts.push(`【${charName || '角色'}】${ai}`);
    if (parts.length > 0) {
      blocks.push(`--- 第 ${ord} 楼 ---\n${parts.join('\n\n')}`);
    }
  }
  return blocks.join('\n\n');
}

export interface TableUpdatePromptBundle {
  systemPrompt: string;
  userPrompt: string;
  targetSheetKeys: string[];
  floorsLabel: string;
}

export function buildTableUpdatePrompt(params: {
  state: StoryTableDatabaseState;
  group: TableUpdatePlanGroup;
  openingGreeting: string;
  turns: ReadonlyArray<StoryTurn>;
  charName: string;
  userName: string;
  cardSummary?: string;
  turnUserNames?: boolean;
}): TableUpdatePromptBundle {
  const { state, group, openingGreeting, turns, charName, userName, cardSummary, turnUserNames } = params;
  const targetSheets = group.sheetKeys
    .map((k) => state.sheets[k])
    .filter((s): s is TableSheet => Boolean(s));

  const tableBlocks = targetSheets.map((sheet, idx) => {
    const locked = new Set(state.lockedRowsBySheet[sheet.uid] ?? []);
    return formatSheetForPrompt(sheet, idx, locked);
  });

  const contextStart = Math.max(1, group.startOrdinal - Math.max(0, group.contextDepth - 1));
  const priorContext =
    contextStart < group.startOrdinal
      ? formatStoryFloorRangeText({
          openingGreeting,
          turns,
          startOrdinal: contextStart,
          endOrdinal: group.startOrdinal - 1,
          charName,
          userName,
          turnUserNames,
        })
      : '';

  const newFloorText = formatStoryFloorRangeText({
    openingGreeting,
    turns,
    startOrdinal: group.startOrdinal,
    endOrdinal: group.endOrdinal,
    charName,
    userName,
    turnUserNames,
  });

  const systemPrompt = [
    '你是结构化剧情记忆数据库整理助手。你的唯一职责是根据最新剧情增量，输出精确的表格编辑指令以更新下方数据表。',
    '严格遵循以下输出协议：',
    '1. 仅输出一个 `<tableEdit><!-- ... --></tableEdit>` 块，不要输出任何剧情续写、闲聊或多余解释。',
    '2. 每条指令独占一行，只允许使用以下三种原生指令：',
    '   - `insertRow(tableIdx, {"0": "值0", "1": "值1", ...})` — 新增行（tableIdx 为下方表格编号 [0..N]，键为 0 基列号字符串）',
    '   - `updateRow(tableIdx, rowIdx, {"0": "新值", ...})` — 更新指定行（rowIdx 为表内 0 基行号，可只传发生变化的列）',
    '   - `deleteRow(tableIdx, rowIdx)` — 删除指定行（严禁删除标有 [LOCKED] 或规则禁止删除的行）',
    '3. 严格依据正文明确发生的事实填写，不得捏造未发生情节；若某张表本轮无变化则不要为该表生成任何指令；若所有表均无变化，输出空的 `<tableEdit><!-- --></tableEdit>`。',
    '4. 标注 `[LOCKED]` 的行绝对禁止 `updateRow` 或 `deleteRow`。',
    '5. 字符串内换行请使用 `\\n`，避免非法反斜杠转义，确保对象为合法 JSON。',
  ].join('\n');

  const userParts: string[] = [];
  if (cardSummary?.trim()) {
    userParts.push(`【角色与世界基础设定】\n${cardSummary.trim().slice(0, 1500)}`);
  }
  userParts.push(`【当前待维护数据表（共 ${targetSheets.length} 张）】\n${tableBlocks.join('\n\n')}`);
  if (priorContext) {
    userParts.push(`【前情参考（已入库，仅作上下文衔接，勿重复记入）】\n${priorContext}`);
  }
  userParts.push(
    `【本轮待入库新增剧情（第 ${group.startOrdinal} 楼至第 ${group.endOrdinal} 楼）】\n${newFloorText || '(无新增文本)'}`,
  );
  userParts.push('请现在输出 `<tableEdit><!-- ... --></tableEdit>` 指令块：');

  return {
    systemPrompt,
    userPrompt: userParts.join('\n\n'),
    targetSheetKeys: targetSheets.map((s) => s.uid),
    floorsLabel:
      group.startOrdinal === group.endOrdinal
        ? `#${group.startOrdinal}`
        : `#${group.startOrdinal}-#${group.endOrdinal}`,
  };
}

// ---------------------------------------------------------------------------
// Clean-room <tableEdit> response parser (strip CoT, sanitize JSON, salvage truncated blocks)
// ---------------------------------------------------------------------------

export type TableEditCommand =
  | { op: 'insertRow'; tableIdx: number; values: Record<string, string> }
  | { op: 'updateRow'; tableIdx: number; rowIdx: number; values: Record<string, string> }
  | { op: 'deleteRow'; tableIdx: number; rowIdx: number };

const VALID_JSON_SIMPLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const HEX4_RE = /^[0-9a-fA-F]{4}$/;

export function stripThinkingBlocks(raw: string): string {
  if (!raw) return '';
  let s = String(raw);
  for (const tag of ['think', 'thinking', 'thought', 'cot']) {
    const re = new RegExp(`<\\s*${tag}\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*${tag}\\s*>`, 'gi');
    s = s.replace(re, '');
    // Also strip unclosed trailing thinking block if no closing tag or structured output tag follows
    const openRe = new RegExp(`<\\s*${tag}\\b[^>]*>[\\s\\S]*$`, 'i');
    const openPos = s.search(openRe);
    if (openPos >= 0 && !/<\s*(?:tableEdit|plot|recall)\b/i.test(s.slice(openPos))) {
      s = s.replace(openRe, '');
    }
  }
  return s.trim();
}

export function sanitizeJsonStringEscapes(jsonText: string): string {
  if (!jsonText) return jsonText;
  let out = '';
  let inString = false;
  for (let i = 0; i < jsonText.length; i++) {
    const ch = jsonText[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= jsonText.length) continue;
      const next = jsonText[i + 1];
      if (VALID_JSON_SIMPLE_ESCAPES.has(next)) {
        out += '\\' + next;
        i += 1;
        continue;
      }
      if (next === 'u' && i + 5 < jsonText.length && HEX4_RE.test(jsonText.slice(i + 2, i + 6))) {
        out += jsonText.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Strip illegal backslash and keep literal char
      out += next;
      i += 1;
      continue;
    }
    // Escape bare control characters inside JSON strings
    const code = ch.charCodeAt(0);
    if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < 0x20) {
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Fixes unquoted numeric JSON keys (`{0: "a"}` -> `{"0": "a"}`) and trailing commas
 * BEFORE `}` strictly OUTSIDE double-quoted string literals so prose containing `, 1:` or `, }`
 * is never corrupted.
 */
function repairJsonSyntaxOutsideStrings(jsonText: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < jsonText.length) {
    const ch = jsonText[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    // Handle `{` and `,` outside strings: strip trailing comma before `}` OR quote unquoted numeric keys
    if (ch === '{' || ch === ',') {
      if (ch === ',') {
        let j = i + 1;
        while (j < jsonText.length && /\s/.test(jsonText[j])) j++;
        if (jsonText[j] === '}') {
          i += 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      let ws = '';
      while (i < jsonText.length && /\s/.test(jsonText[i])) {
        ws += jsonText[i];
        i += 1;
      }
      const keyStart = i;
      while (i < jsonText.length && /\d/.test(jsonText[i])) i += 1;
      if (i > keyStart) {
        let afterWs = '';
        let k = i;
        while (k < jsonText.length && /\s/.test(jsonText[k])) {
          afterWs += jsonText[k];
          k += 1;
        }
        if (jsonText[k] === ':') {
          out += `${ws}"${jsonText.slice(keyStart, i)}"${afterWs}:`;
          i = k + 1;
          continue;
        }
        out += ws + jsonText.slice(keyStart, i);
        continue;
      }
      out += ws;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseLooseRowObject(rawObj: string): Record<string, string> | null {
  let candidate = rawObj.trim();
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null;

  const tryParse = (s: string): Record<string, string> | null => {
    try {
      const parsed = JSON.parse(s);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        out[String(k).trim()] = v === null || v === undefined ? '' : String(v);
      }
      return out;
    } catch {
      return null;
    }
  };

  let res = tryParse(candidate);
  if (res) return res;

  // Sanitize illegal escapes & bare newlines inside strings, then repair syntax strictly outside strings
  candidate = sanitizeJsonStringEscapes(candidate);
  candidate = repairJsonSyntaxOutsideStrings(candidate);
  res = tryParse(candidate);
  if (res) return res;

  // Fallback: single-quoted keys/values when no double quotes present
  if (!candidate.includes('"') && candidate.includes("'")) {
    const converted = candidate.replace(/'/g, '"');
    res = tryParse(converted);
    if (res) return res;
  }

  return null;
}

function stripLineCommentsOutsideStrings(text: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    out += ch;
  }
  return out;
}

function extractTableEditInner(rawText: string): { found: boolean; inner: string; salvaged: boolean } {
  const cleaned = stripThinkingBlocks(rawText);
  if (!cleaned) return { found: false, inner: '', salvaged: false };

  // Prefer the last complete <tableEdit>...</tableEdit> block
  const fullRe = /<\s*tableEdit(?:\s[^>]*)?>([\s\S]*?)<\/\s*tableEdit\s*>/gi;
  let lastFull: string | null = null;
  for (const m of cleaned.matchAll(fullRe)) {
    lastFull = m[1] ?? '';
  }
  if (lastFull !== null) {
    const inner = lastFull
      .replace(/^\s*<!--/, '')
      .replace(/-->\s*$/, '')
      .trim();
    return { found: true, inner, salvaged: false };
  }

  // Salvage the LAST truncated/unclosed <tableEdit> block (ignore earlier draft tags)
  const openRe = /<\s*tableEdit(?:\s[^>]*)?>/gi;
  let lastOpenEnd = -1;
  for (const m of cleaned.matchAll(openRe)) {
    if (m.index !== undefined) lastOpenEnd = m.index + m[0].length;
  }
  if (lastOpenEnd >= 0) {
    const afterOpen = cleaned
      .slice(lastOpenEnd)
      .replace(/^\s*<!--/, '')
      .replace(/-->\s*$/, '')
      .trim();
    return { found: true, inner: afterOpen, salvaged: true };
  }

  // Fallback: raw DSL commands without wrapper tags
  if (/(?:insertRow|updateRow|deleteRow)\s*\(/.test(cleaned)) {
    return { found: true, inner: cleaned, salvaged: true };
  }

  return { found: false, inner: '', salvaged: false };
}

/**
 * Scans balanced `insertRow(...)`, `updateRow(...)`, `deleteRow(...)` calls
 * safely across multi-line JSON arguments and truncated tails.
 */
export function parseTableEditResponse(rawText: string): {
  foundBlock: boolean;
  salvaged: boolean;
  commands: TableEditCommand[];
  warnings: string[];
} {
  const extracted = extractTableEditInner(rawText);
  if (!extracted.found) {
    return { foundBlock: false, salvaged: false, commands: [], warnings: ['未识别到 <tableEdit> 编辑块'] };
  }

  const text = stripLineCommentsOutsideStrings(extracted.inner);
  const commands: TableEditCommand[] = [];
  const warnings: string[] = [];
  const cmdRe = /\b(insertRow|updateRow|deleteRow)\s*\(/g;

  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(text)) !== null) {
    const op = m[1] as 'insertRow' | 'updateRow' | 'deleteRow';
    const argsStart = cmdRe.lastIndex;

    // Walk balanced parentheses respecting string literals
    let depth = 1;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    let endIdx = -1;

    for (let i = argsStart; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }

    if (endIdx < 0) {
      warnings.push(`截断指令已跳过: ${op}(...)`);
      break;
    }

    const argsStr = text.slice(argsStart, endIdx).trim();
    cmdRe.lastIndex = endIdx + 1;

    if (op === 'deleteRow') {
      const dm = /^(\d+)\s*,\s*(\d+)$/.exec(argsStr);
      if (!dm) {
        warnings.push(`deleteRow 参数无效: ${argsStr.slice(0, 60)}`);
        continue;
      }
      commands.push({
        op: 'deleteRow',
        tableIdx: Number.parseInt(dm[1], 10),
        rowIdx: Number.parseInt(dm[2], 10),
      });
    } else if (op === 'insertRow') {
      const im = /^(\d+)\s*,\s*([\s\S]+)$/.exec(argsStr);
      if (!im) {
        warnings.push(`insertRow 参数无效: ${argsStr.slice(0, 60)}`);
        continue;
      }
      const obj = parseLooseRowObject(im[2]);
      if (!obj) {
        warnings.push(`insertRow JSON 解析失败: ${im[2].slice(0, 80)}`);
        continue;
      }
      commands.push({
        op: 'insertRow',
        tableIdx: Number.parseInt(im[1], 10),
        values: obj,
      });
    } else if (op === 'updateRow') {
      const um = /^(\d+)\s*,\s*(\d+)\s*,\s*([\s\S]+)$/.exec(argsStr);
      if (!um) {
        warnings.push(`updateRow 参数无效: ${argsStr.slice(0, 60)}`);
        continue;
      }
      const obj = parseLooseRowObject(um[3]);
      if (!obj) {
        warnings.push(`updateRow JSON 解析失败: ${um[3].slice(0, 80)}`);
        continue;
      }
      commands.push({
        op: 'updateRow',
        tableIdx: Number.parseInt(um[1], 10),
        rowIdx: Number.parseInt(um[2], 10),
        values: obj,
      });
    }
  }

  return {
    foundBlock: true,
    salvaged: extracted.salvaged,
    commands,
    warnings,
  };
}

function allocateNextNumericRowId(sheet: TableSheet): string {
  let maxId = 0;
  for (let r = 1; r < sheet.content.length; r++) {
    const id = Number.parseInt(String(sheet.content[r]?.[0] ?? ''), 10);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  return String(maxId + 1);
}

function enforceChronicleIndexSequence(sheet: TableSheet): void {
  if (!isChronicleSheetName(sheet.name)) return;
  const headers = sheet.content[0] ?? [];
  const codeCol = headers.findIndex((h, i) => i > 0 && /编码|索引/.test(String(h)));
  if (codeCol <= 0) return;

  let nextNum = 1;
  const seen = new Set<string>();
  for (let r = 1; r < sheet.content.length; r++) {
    const row = sheet.content[r];
    if (!row) continue;
    const raw = String(row[codeCol] ?? '').trim();
    const m = /^AM(\d+)$/i.exec(raw);
    const parsedNum = m ? Number.parseInt(m[1], 10) : 0;
    const canonical = parsedNum > 0 ? `AM${String(parsedNum).padStart(4, '0')}` : '';
    // Require strictly positive, unique, and monotonically non-decreasing sequence (reject AM0000 and AM0005 -> AM0003)
    if (parsedNum >= nextNum && canonical && !seen.has(canonical)) {
      row[codeCol] = canonical;
      seen.add(canonical);
      nextNum = parsedNum + 1;
    } else {
      while (seen.has(`AM${String(nextNum).padStart(4, '0')}`)) nextNum++;
      const assigned = `AM${String(nextNum).padStart(4, '0')}`;
      row[codeCol] = assigned;
      seen.add(assigned);
      nextNum++;
    }
  }
}

export interface ApplyTableEditsResult {
  appliedCount: number;
  blockedByLockCount: number;
  warnings: string[];
}

export function applyTableEditCommands(
  state: StoryTableDatabaseState,
  targetSheetKeys: ReadonlyArray<string>,
  commands: ReadonlyArray<TableEditCommand>,
  options: { specialIndexLockEnabled?: boolean } = {},
): ApplyTableEditsResult {
  let appliedCount = 0;
  let blockedByLockCount = 0;
  const warnings: string[] = [];

  // Process deleteRow in descending rowIdx per table AND deduplicate identical (tableIdx, rowIdx) deletes
  const nonDeletes = commands.filter((c) => c.op !== 'deleteRow');
  const seenDeletes = new Set<string>();
  const deletes = commands
    .filter((c): c is Extract<TableEditCommand, { op: 'deleteRow' }> => {
      if (c.op !== 'deleteRow') return false;
      const key = `${c.tableIdx}:${c.rowIdx}`;
      if (seenDeletes.has(key)) return false;
      seenDeletes.add(key);
      return true;
    })
    .sort((a, b) => b.rowIdx - a.rowIdx);

  const ordered = [...nonDeletes, ...deletes];

  for (const cmd of ordered) {
    const sheetKey = targetSheetKeys[cmd.tableIdx];
    const sheet = sheetKey ? state.sheets[sheetKey] : undefined;
    if (!sheet) {
      warnings.push(`无效表编号 tableIdx=${cmd.tableIdx}`);
      continue;
    }

    const colCount = Math.max(2, sheet.content[0]?.length ?? 2);
    const lockedSet = new Set(state.lockedRowsBySheet[sheet.uid] ?? []);

    if (cmd.op === 'insertRow') {
      const rowId = allocateNextNumericRowId(sheet);
      const newRow: string[] = new Array(colCount).fill('');
      newRow[0] = rowId;
      for (let c = 0; c < colCount - 1; c++) {
        const headerName = sheet.content[0]?.[c + 1] ?? '';
        const val = cmd.values[String(c)] ?? (headerName ? cmd.values[headerName] : undefined);
        if (val !== undefined) newRow[c + 1] = String(val);
      }
      // Skip completely empty rows
      if (newRow.slice(1).some((v) => v.trim().length > 0)) {
        sheet.content.push(newRow);
        appliedCount++;
      }
      continue;
    }

    // Chronicle / summary sheets are append-only for AI edits (matching shujuku table-edit-parser immutability)
    if (isChronicleSheetName(sheet.name)) {
      blockedByLockCount++;
      warnings.push(`纪要/总结表「${sheet.name}」为只追加表，拦截 AI ${cmd.op}`);
      continue;
    }

    const dataRowIdx = cmd.rowIdx + 1; // content[0] is header
    const existingRow = sheet.content[dataRowIdx];
    if (!existingRow) {
      warnings.push(`表「${sheet.name}」不存在 rowIdx=${cmd.rowIdx}`);
      continue;
    }

    const existingRowId = String(existingRow[0] ?? '');
    if (lockedSet.has(existingRowId)) {
      blockedByLockCount++;
      warnings.push(`表「${sheet.name}」第 ${cmd.rowIdx} 行已锁定，拦截 ${cmd.op}`);
      continue;
    }

    if (cmd.op === 'updateRow') {
      let changed = false;
      for (let c = 0; c < colCount - 1; c++) {
        const headerName = sheet.content[0]?.[c + 1] ?? '';
        const val = cmd.values[String(c)] ?? (headerName ? cmd.values[headerName] : undefined);
        if (val !== undefined) {
          existingRow[c + 1] = String(val);
          changed = true;
        }
      }
      if (changed) appliedCount++;
    } else if (cmd.op === 'deleteRow') {
      sheet.content.splice(dataRowIdx, 1);
      appliedCount++;
    }
  }

  if (options.specialIndexLockEnabled !== false) {
    for (const key of targetSheetKeys) {
      const sheet = state.sheets[key];
      if (sheet) enforceChronicleIndexSequence(sheet);
    }
  }

  state.updatedAt = new Date().toISOString();
  return { appliedCount, blockedByLockCount, warnings };
}

export function snapshotTableData(state: StoryTableDatabaseState) {
  const sheets: Record<string, string[][]> = {};
  for (const [uid, sheet] of Object.entries(state.sheets)) sheets[uid] = cloneSheetContent(sheet.content);
  return { sheets, lastProcessedOrdinalBySheet: { ...state.lastProcessedOrdinalBySheet },
    lockedRowsBySheet: Object.fromEntries(Object.entries(state.lockedRowsBySheet).map(([uid, ids]) => [uid, [...ids]])) };
}

export function captureTableFloorSnapshot(
  state: StoryTableDatabaseState,
  ordinal: number,
  data = snapshotTableData(state),
): void {
  if (!Number.isFinite(ordinal) || ordinal <= 0) return;
  const snap: TableFloorSnapshot = {
    ordinal, capturedAt: new Date().toISOString(),
    sheets: data.sheets, lastProcessedOrdinalBySheet: data.lastProcessedOrdinalBySheet, lockedRowsBySheet: data.lockedRowsBySheet,
  };
  state.floorSnapshots[ordinal] = snap;

  // Prune the oldest snapshots beyond the cap.
  const keys = Object.keys(state.floorSnapshots)
    .map((k) => Number(k))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  while (keys.length > MAX_SNAPSHOTS) {
    const drop = keys.shift();
    if (drop !== undefined) delete state.floorSnapshots[drop];
  }
  state.updatedAt = new Date().toISOString();
}

/**
 * Atomically syncs TableDB state when story turns are rolled back, deleted, or replaced.
 * Restores the latest snapshot `<= maxValidOrdinal`, or cleanly resets all sheets to header-only.
 */
export function rollbackTableDatabaseStateToOrdinal(
  state: StoryTableDatabaseState,
  maxValidOrdinal: number,
): { restoredOrdinal: number; clearedToEmpty: boolean } {
  const validOrdinals = Object.keys(state.floorSnapshots)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n) && n <= maxValidOrdinal)
    .sort((a, b) => a - b);

  // Drop all snapshots strictly after maxValidOrdinal
  for (const k of Object.keys(state.floorSnapshots)) {
    const n = Number(k);
    if (!Number.isFinite(n) || n > maxValidOrdinal) {
      delete state.floorSnapshots[n];
    }
  }

  if (validOrdinals.length === 0) {
    // No snapshot at or before maxValidOrdinal -> clean header-only reset
    for (const sheet of Object.values(state.sheets)) {
      sheet.content = [sheet.content[0] ? [...sheet.content[0]] : ['row_id', '字段']];
    }
    state.lastProcessedOrdinalBySheet = {};
    state.updatedAt = new Date().toISOString();
    return { restoredOrdinal: 0, clearedToEmpty: true };
  }

  const latestOrd = validOrdinals[validOrdinals.length - 1];
  const snap = state.floorSnapshots[latestOrd];
  for (const [uid, sheet] of Object.entries(state.sheets)) {
    if (snap.sheets[uid]) {
      sheet.content = cloneSheetContent(snap.sheets[uid]);
    } else {
      sheet.content = [sheet.content[0] ? [...sheet.content[0]] : ['row_id', '字段']];
    }
  }
  state.lastProcessedOrdinalBySheet = {};
  for (const [uid, ord] of Object.entries(snap.lastProcessedOrdinalBySheet)) {
    state.lastProcessedOrdinalBySheet[uid] = Math.min(ord, maxValidOrdinal);
  }
  state.updatedAt = new Date().toISOString();
  return { restoredOrdinal: latestOrd, clearedToEmpty: false };
}

export function appendTableDbLog(
  state: StoryTableDatabaseState,
  entry: TableDbRunLogEntry,
): void {
  state.logs.unshift(entry);
  if (state.logs.length > MAX_DB_LOGS) {
    state.logs.length = MAX_DB_LOGS;
  }
  state.updatedAt = new Date().toISOString();
}
