import { buildDefaultTableTemplate } from './table-db-defaults.js';
import type {
  TableEntryPlacement,
  TableExtraIndexColumnMode,
  TablePlacementPosition,
  TableSheet,
  TableSheetExportConfig,
  TableSheetSourceData,
  TableSheetUpdateConfig,
  TableTemplateDocument,
} from './table-db-types.js';

function normalizePosition(raw: unknown, fallback: TablePlacementPosition): TablePlacementPosition {
  if (raw === 'before_char' || raw === 'after_char' || raw === 'at_depth_as_system' || raw === 'in_chat') {
    return raw;
  }
  if (raw === 0) return 'before_char';
  if (raw === 1) return 'after_char';
  if (raw === 4) return 'at_depth_as_system';
  return fallback;
}

function normalizePlacement(raw: unknown, fallback: TableEntryPlacement): TableEntryPlacement {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const obj = raw as Record<string, unknown>;
  const depth = Number(obj.depth);
  const order = Number(obj.order);
  return {
    position: normalizePosition(obj.position, fallback.position),
    depth: Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : fallback.depth,
    order: Number.isFinite(order) ? Math.floor(order) : fallback.order,
  };
}

function normalizeSourceData(raw: unknown): TableSheetSourceData {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    note: String(obj.note ?? '').trim(),
    initNode: String(obj.initNode ?? '').trim(),
    insertNode: String(obj.insertNode ?? '').trim(),
    updateNode: String(obj.updateNode ?? '').trim(),
    deleteNode: String(obj.deleteNode ?? '').trim(),
    ...(typeof obj.ddl === 'string' && obj.ddl.trim() ? { ddl: obj.ddl } : {}),
  };
}

function toInt(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function normalizeUpdateConfig(raw: unknown): TableSheetUpdateConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    contextDepth: toInt(obj.contextDepth, -1),
    updateFrequency: toInt(obj.updateFrequency, -1),
    batchSize: toInt(obj.batchSize, -1),
    skipFloors: toInt(obj.skipFloors, -1),
    groupId: toInt(obj.groupId, -1),
    ...(Number.isFinite(Number(obj.sendLatestRows)) ? { sendLatestRows: toInt(obj.sendLatestRows, -1) } : {}),
    ...(Number.isFinite(Number(obj.uiSentinel)) ? { uiSentinel: toInt(obj.uiSentinel, -1) } : {}),
  };
}

function normalizeExportConfig(raw: unknown, sheetName: string, orderIdx: number): TableSheetExportConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const baseOrder = 10000 + orderIdx * 10;
  const defaultEntryPlacement: TableEntryPlacement = {
    position: 'at_depth_as_system',
    depth: 9999,
    order: baseOrder,
  };
  const defaultExtraPlacement: TableEntryPlacement = {
    position: 'at_depth_as_system',
    depth: 9999,
    order: baseOrder + 1,
  };

  const extraIndexColumns = Array.isArray(obj.extraIndexColumns)
    ? obj.extraIndexColumns.map((x) => String(x ?? '').trim()).filter(Boolean)
    : [];

  const extraIndexColumnModes: Record<string, TableExtraIndexColumnMode> = {};
  if (obj.extraIndexColumnModes && typeof obj.extraIndexColumnModes === 'object') {
    for (const [k, v] of Object.entries(obj.extraIndexColumnModes as Record<string, unknown>)) {
      const key = k.trim();
      if (!key) continue;
      extraIndexColumnModes[key] = v === 'index_only' ? 'index_only' : 'both';
    }
  }

  return {
    enabled: Boolean(obj.enabled),
    splitByRow: Boolean(obj.splitByRow),
    entryName: String(obj.entryName ?? '').trim() || sheetName,
    entryType: obj.entryType === 'keyword' || obj.entryType === 'selective' ? 'keyword' : 'constant',
    keywords: Array.isArray(obj.keywords)
      ? obj.keywords.map((k) => String(k ?? '').trim()).filter(Boolean).join(',')
      : String(obj.keywords ?? '').trim(),
    preventRecursion: obj.preventRecursion !== false,
    injectionTemplate: typeof obj.injectionTemplate === 'string' ? obj.injectionTemplate : '',
    extraIndexEnabled: Boolean(obj.extraIndexEnabled),
    extraIndexEntryName: String(obj.extraIndexEntryName ?? '').trim() || `${sheetName}-索引`,
    extraIndexColumns,
    extraIndexColumnModes,
    extraIndexInjectionTemplate:
      typeof obj.extraIndexInjectionTemplate === 'string' ? obj.extraIndexInjectionTemplate : '',
    entryPlacement: normalizePlacement(obj.entryPlacement, defaultEntryPlacement),
    extraIndexPlacement: normalizePlacement(obj.extraIndexPlacement, defaultExtraPlacement),
    ...(obj.fixedEntryPlacement
      ? { fixedEntryPlacement: normalizePlacement(obj.fixedEntryPlacement, defaultEntryPlacement) }
      : {}),
    ...(obj.fixedIndexPlacement
      ? { fixedIndexPlacement: normalizePlacement(obj.fixedIndexPlacement, defaultExtraPlacement) }
      : {}),
  };
}

function normalizeSheetContent(rawContent: unknown): string[][] {
  if (!Array.isArray(rawContent) || rawContent.length === 0) {
    return [['row_id', '字段']];
  }
  const rows: string[][] = [];
  for (let i = 0; i < rawContent.length; i++) {
    const row = rawContent[i];
    if (!Array.isArray(row)) continue;
    const cells = row.map((cell, colIdx) => {
      if (i === 0 && colIdx === 0) {
        return cell === null || cell === undefined || String(cell).trim() === '' ? 'row_id' : String(cell);
      }
      if (cell === null || cell === undefined) return '';
      return String(cell);
    });
    if (cells.length === 0) continue;
    if (i === 0 && cells.length === 1) {
      cells.push('内容');
    }
    rows.push(cells);
  }
  if (rows.length === 0) return [['row_id', '字段']];
  const headerLen = rows[0].length;
  // Normalize data rows to match header column length and guarantee non-empty row_id at index 0
  const normalized: string[][] = [rows[0]];
  let nextRowId = 1;
  for (let i = 1; i < rows.length; i++) {
    const r = [...rows[i]];
    while (r.length < headerLen) r.push('');
    if (r.length > headerLen) r.length = headerLen;
    if (!r[0] || !r[0].trim()) {
      r[0] = String(nextRowId);
    }
    const numId = Number.parseInt(r[0], 10);
    if (Number.isFinite(numId) && numId >= nextRowId) {
      nextRowId = numId + 1;
    } else {
      nextRowId += 1;
    }
    normalized.push(r);
  }
  return normalized;
}

/**
 * Parses a community shujuku template JSON (plain object, JSON string, or
 * double-encoded JSON string `"{ ... }"` as produced by shujuku).
 */
export function parseShujukuTemplateJson(raw: unknown): TableTemplateDocument {
  let obj: unknown = raw;

  // Unwrap up to 2 JSON string layers (supports shujuku double-encoded template strings)
  for (let depth = 0; depth < 2; depth++) {
    if (typeof obj === 'string') {
      const trimmed = obj.trim();
      if (!trimmed) {
        return buildDefaultTableTemplate();
      }
      obj = JSON.parse(trimmed);
    } else {
      break;
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('模板 JSON 必须是以 sheet_* 为键的对象');
  }

  const record = obj as Record<string, unknown>;
  // Support wrapper object { template: ... } or { sheets: [...] }
  if (record.template !== undefined && !Array.isArray(record.sheets)) {
    return parseShujukuTemplateJson(record.template);
  }
  if (Array.isArray(record.sheets)) {
    const sheets = (record.sheets as unknown[])
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item, idx) => normalizeSingleSheet(String(item.uid ?? `sheet_${idx}`), item, idx));
    if (sheets.length === 0) {
      throw new Error('模板中未找到任何有效数据表');
    }
    sheets.sort((a, b) => a.orderNo - b.orderNo);
    return {
      sheets,
      mate: record.mate && typeof record.mate === 'object' ? (record.mate as Record<string, unknown>) : undefined,
    };
  }

  const sheetEntries = Object.entries(record).filter(
    ([key, val]) => key.startsWith('sheet_') && val && typeof val === 'object' && !Array.isArray(val),
  );

  if (sheetEntries.length === 0) {
    throw new Error('模板 JSON 中未找到任何 sheet_* 数据表定义');
  }

  const sheets = sheetEntries.map(([key, val], idx) =>
    normalizeSingleSheet(key, val as Record<string, unknown>, idx),
  );
  sheets.sort((a, b) => a.orderNo - b.orderNo);

  return {
    sheets,
    mate: record.mate && typeof record.mate === 'object' ? (record.mate as Record<string, unknown>) : undefined,
  };
}

function normalizeSingleSheet(
  fallbackUid: string,
  raw: Record<string, unknown>,
  idx: number,
): TableSheet {
  const uid = String(raw.uid ?? fallbackUid).trim() || fallbackUid;
  const name = String(raw.name ?? `表格 ${idx + 1}`).trim() || `表格 ${idx + 1}`;
  const orderNo = Number.isFinite(Number(raw.orderNo)) ? Number(raw.orderNo) : idx;
  return {
    uid,
    name,
    orderNo,
    ...(typeof raw.domain === 'string' ? { domain: raw.domain } : {}),
    ...(typeof raw.type === 'string' ? { type: raw.type } : {}),
    enable: raw.enable !== false,
    ...(typeof raw.required === 'boolean' ? { required: raw.required } : {}),
    content: normalizeSheetContent(raw.content),
    sourceData: normalizeSourceData(raw.sourceData),
    updateConfig: normalizeUpdateConfig(raw.updateConfig),
    exportConfig: normalizeExportConfig(raw.exportConfig, name, idx),
  };
}

/**
 * Exports a template/sheet set back into standard shujuku-compatible JSON object
 * (`{ sheet_xxx: {...}, mate: {...} }`), optionally clearing data rows to export schema only.
 */
export function exportShujukuTemplateObject(
  sheets: ReadonlyArray<TableSheet>,
  options: { includeDataRows?: boolean; mate?: Record<string, unknown> } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const sorted = [...sheets].sort((a, b) => a.orderNo - b.orderNo);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i];
    const content = options.includeDataRows
      ? s.content.map((row) => [...row])
      : [s.content[0] ? [...s.content[0]] : ['row_id', '字段']];
    out[s.uid] = {
      uid: s.uid,
      name: s.name,
      orderNo: i,
      ...(s.domain ? { domain: s.domain } : {}),
      ...(s.type ? { type: s.type } : {}),
      enable: s.enable !== false,
      ...(s.required !== undefined ? { required: s.required } : {}),
      sourceData: { ...s.sourceData },
      content,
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
  out.mate = options.mate
    ? { ...options.mate }
    : { type: 'chatSheets', version: 1 };
  return out;
}

export function resolveEffectiveTableTemplate(customTemplateJson?: string): TableTemplateDocument {
  if (customTemplateJson && customTemplateJson.trim()) {
    try {
      return parseShujukuTemplateJson(customTemplateJson);
    } catch {
      return buildDefaultTableTemplate();
    }
  }
  return buildDefaultTableTemplate();
}
