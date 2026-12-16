import {
  getEffectiveDbBoundaryOrdinal,
  getOrderedSheets,
  hasAnyDbDataRows,
  isChronicleSheetName,
  isOutlineSheetName,
} from './table-db-engine.js';
import type {
  StoryTableDatabaseState,
  TableDatabaseConfig,
  TableEntryPlacement,
  TableSheet,
} from './table-db-types.js';
import type { Lorebook, LorebookEntry } from './types.js';

export const SHUJUKU_MAX_SUMMARY_CHARS = 60_000;

const SHUJUKU_SUMMARY_RE = /^总结条目(\d+)$/;
const SHUJUKU_SMALL_SUMMARY_RE = /^小总结条目(\d+)$/;
const SHUJUKU_PERSON_RE = /^重要人物条目(\d+)$/;
const SHUJUKU_OUTLINE_RE = /^TavernDB-ACU-OutlineTable$/;
const SHUJUKU_READABLE_RE = /^TavernDB-ACU-ReadableDataTable$/;
const SHUJUKU_PERSONS_HEADER_RE = /^TavernDB-ACU-PersonsHeader$/;
const SHUJUKU_MEMORY_START_RE = /^TavernDB-ACU-MemoryStart$/;
const SHUJUKU_CUSTOM_EXPORT_RE = /^TavernDB-ACU-CustomExport-(.+)$/;
const SHUJUKU_ROW_TAIL_RE = /-(\d+)$/;
const SHUJUKU_ISOLATION_RE = /^ACU-\[[^\]]+\]-/;
const SHUJUKU_IMPORT_PREFIX = '外部导入-';
const SHUJUKU_SKIP_COMMENTS = new Set([
  'TavernDB-ACU-WrapperStart',
  'TavernDB-ACU-WrapperEnd',
  'TavernDB-ACU-MemoryEnd',
  'TavernDB-ACU-ImportantPersonsIndex',
]);

function mapPlacementToLorebook(placement: TableEntryPlacement): {
  position: 'before_char' | 'after_char' | 'in_chat';
  depth?: number;
  order: number;
} {
  if (placement.position === 'before_char') {
    return { position: 'before_char', order: placement.order };
  }
  if (placement.position === 'after_char') {
    return { position: 'after_char', order: placement.order };
  }
  return {
    position: 'in_chat',
    depth: placement.depth,
    order: placement.order,
  };
}

function splitKeywords(raw: string): string[] {
  return String(raw || '')
    .split(/[,，;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderMarkdownTable(headers: string[], rows: string[][]): string {
  if (headers.length === 0) return '';
  const lines: string[] = [];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`|${headers.map(() => '---').join('|')}|`);
  for (const row of rows) {
    const cells = headers.map((_, idx) => String(row[idx] ?? '').replace(/\r?\n/g, ' '));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function parseWrapperTemplate(templateStr: string): { before: string; after: string } | null {
  if (!templateStr) return null;
  const idx = templateStr.indexOf('$1');
  if (idx < 0) return null;
  const before = templateStr.slice(0, idx).trim();
  const after = templateStr.slice(idx + 2).trim();
  if (!before && !after) return null;
  return { before, after };
}

function applyTemplate(
  templateStr: string,
  body: string,
  fallbackTitle: string | null,
): string {
  if (templateStr && templateStr.includes('$1')) {
    return templateStr.replace('$1', () => body);
  }
  if (fallbackTitle) {
    return `# ${fallbackTitle}\n\n${body}`;
  }
  return body;
}

function resolveRowKeywords(
  sheet: TableSheet,
  visibleHeaders: string[],
  rowValues: string[],
): string[] {
  const configured = splitKeywords(sheet.exportConfig.keywords);
  const keys = new Set<string>();

  for (const token of configured) {
    const colIdx = visibleHeaders.indexOf(token);
    if (colIdx >= 0) {
      const cell = String(rowValues[colIdx] ?? '').trim();
      for (const piece of splitKeywords(cell)) {
        if (piece) keys.add(piece);
      }
    } else if (token) {
      keys.add(token);
    }
  }

  // Fallback: if keywords empty on a keyword-triggered split row, use first column value
  if (keys.size === 0 && rowValues[0]?.trim()) {
    keys.add(rowValues[0].trim());
  }
  return Array.from(keys);
}

function makeEntry(params: {
  uid: string;
  comment: string;
  content: string;
  constant: boolean;
  keys?: string[];
  preventRecursion?: boolean;
  placement: TableEntryPlacement;
}): LorebookEntry {
  const mapped = mapPlacementToLorebook(params.placement);
  return {
    uid: params.uid,
    comment: params.comment,
    content: params.content,
    constant: params.constant,
    keys: params.constant ? [] : (params.keys ?? []),
    secondaryKeys: [],
    selective: false,
    selectiveLogic: 0,
    enabled: true,
    order: mapped.order,
    position: mapped.position,
    depth: mapped.depth,
    role: 'system',
    preventRecursion: params.preventRecursion !== false,
    excludeRecursion: false,
    delayUntilRecursion: false,
  };
}

/**
 * Projects a StoryTableDatabaseState into a shujuku-compatible virtual Lorebook
 * using exact `TavernDB-ACU-*` comment naming so both:
 * 1) `story-writer` receives blue-light core tables, blue-light extra indexes,
 *    recent chronicle blue-light rows, QRF-recalled blue-light rows, and green-light split rows;
 * 2) RUBY `summaryProvider = 'shujuku'` reads the exact same canonical entries.
 */
export function buildTableDatabaseLorebook(
  state: StoryTableDatabaseState,
  cfg: TableDatabaseConfig,
  options: { recalledCodes?: ReadonlyArray<string> } = {},
): Lorebook | null {
  if (!hasAnyDbDataRows(state)) return null;

  const recalledSet = new Set(
    (options.recalledCodes ?? []).map((c) => String(c || '').trim().toUpperCase()).filter(Boolean),
  );
  const entries: LorebookEntry[] = [];
  const readableTableSections: string[] = [];
  let uidCounter = 1;
  let nextCustomOrderCursor = 10000;
  const nextUid = (tag: string) => `tdb-${tag}-${uidCounter++}`;

  for (const sheet of getOrderedSheets(state)) {
    if (sheet.enable === false) continue;
    const rawHeaders = sheet.content[0]?.slice(1) ?? [];
    const rawDataRows = sheet.content
      .slice(1)
      .map((r) => r.slice(1))
      .filter((r) => r.some((cell) => String(cell ?? '').trim().length > 0));

    if (rawHeaders.length === 0 || rawDataRows.length === 0) continue;

    // Hide hybrid recall-tag columns if imported from a 2.x hybrid template
    const visibleColIndices: number[] = [];
    for (let i = 0; i < rawHeaders.length; i++) {
      const h = rawHeaders[i].trim().toLowerCase();
      if (isChronicleSheetName(sheet.name) && (h === '召回标签' || h === '召回锚点' || h === 'recall_tags')) {
        continue;
      }
      visibleColIndices.push(i);
    }

    const headers = visibleColIndices.map((i) => rawHeaders[i]);
    const rows = rawDataRows.map((r) => visibleColIndices.map((i) => String(r[i] ?? '')));
    const ec = sheet.exportConfig;

    // Non-custom-exported outline table -> TavernDB-ACU-OutlineTable
    if (!ec.enabled && isOutlineSheetName(sheet.name)) {
      const md = `# ${sheet.name}\n\n${renderMarkdownTable(headers, rows)}`;
      entries.push(
        makeEntry({
          uid: nextUid('outline'),
          comment: 'TavernDB-ACU-OutlineTable',
          content: `<剧情大纲编码索引>\n\n${md}\n\n</剧情大纲编码索引>`,
          constant: true,
          placement: ec.entryPlacement,
        }),
      );
      continue;
    }

    // Non-custom-exported standard sheets -> aggregated into TavernDB-ACU-ReadableDataTable
    if (!ec.enabled) {
      readableTableSections.push(`## ${sheet.name}\n${renderMarkdownTable(headers, rows)}`);
      continue;
    }

    // Compute extra index projection (index_only vs both)
    const extraCols = ec.extraIndexEnabled
      ? ec.extraIndexColumns.filter((col) => headers.includes(col))
      : [];
    const extraColIndices = extraCols.map((c) => headers.indexOf(c));
    const indexOnlySet = new Set(
      extraCols.filter((c) => ec.extraIndexColumnModes[c] === 'index_only'),
    );

    const mainColIndices = headers
      .map((_, i) => i)
      .filter((i) => !indexOnlySet.has(headers[i]));
    const mainHeaders = mainColIndices.length > 0 ? mainColIndices.map((i) => headers[i]) : headers;
    const mainRows =
      mainColIndices.length > 0
        ? rows.map((r) => mainColIndices.map((i) => r[i]))
        : rows;

    const entryName = ec.entryName || sheet.name;
    const isChronicle = isChronicleSheetName(sheet.name);

    // 1. Extra index blue-light entry (e.g. TavernDB-ACU-CustomExport-纪要索引 / 重要人物表-索引)
    if (ec.extraIndexEnabled && extraColIndices.length > 0) {
      const idxRows = rows.map((r) => extraColIndices.map((i) => r[i]));
      const idxMd = renderMarkdownTable(extraCols, idxRows);
      const idxContent = applyTemplate(
        ec.extraIndexInjectionTemplate,
        idxMd,
        ec.extraIndexEntryName || `${entryName}-索引`,
      );
      entries.push(
        makeEntry({
          uid: nextUid('extra'),
          comment: `TavernDB-ACU-CustomExport-${ec.extraIndexEntryName || `${entryName}-索引`}`,
          content: idxContent,
          constant: true,
          preventRecursion: true,
          placement: ec.extraIndexPlacement,
        }),
      );
    }

    // 2. Main export: whole-sheet vs split-by-row
    if (!ec.splitByRow) {
      const md = renderMarkdownTable(mainHeaders, mainRows);
      const content = applyTemplate(ec.injectionTemplate, md, entryName);
      const isConstant = ec.entryType === 'constant';
      const keys = isConstant ? [] : splitKeywords(ec.keywords);
      // Shujuku parity: keyword whole-sheet export with empty keys must be skipped, not silently turned constant
      if (!isConstant && keys.length === 0) {
        continue;
      }
      const assignedOrder = Math.max(ec.entryPlacement.order, nextCustomOrderCursor);
      nextCustomOrderCursor = assignedOrder + 10;
      entries.push(
        makeEntry({
          uid: nextUid('whole'),
          comment: `TavernDB-ACU-CustomExport-${entryName}`,
          content,
          constant: isConstant,
          keys,
          preventRecursion: ec.preventRecursion,
          placement: { ...ec.entryPlacement, order: assignedOrder },
        }),
      );
      continue;
    }

    // Split-by-row export matching shujuku TavernDB-ACU-CustomExport-{entryName}-{...}
    // Allocate a strictly non-overlapping contiguous order block so large tables never interleave with adjacent sheets
    const wrapper = parseWrapperTemplate(ec.injectionTemplate);
    let cursorOrder = Math.max(ec.entryPlacement.order, nextCustomOrderCursor);

    if (wrapper?.before) {
      entries.push(
        makeEntry({
          uid: nextUid('wrap-before'),
          comment: `TavernDB-ACU-CustomExport-${entryName}-包裹-上`,
          content: wrapper.before,
          constant: true,
          preventRecursion: true,
          placement: { ...ec.entryPlacement, order: cursorOrder++ },
        }),
      );
    }

    // Header row entry (useful both for model column clarity & RUBY shujuku header extraction)
    const headerTableLine = `| ${mainHeaders.join(' | ')} |\n|${mainHeaders.map(() => '---').join('|')}|`;
    entries.push(
      makeEntry({
        uid: nextUid('header'),
        comment: `TavernDB-ACU-CustomExport-${entryName}-表头`,
        content: headerTableLine,
        constant: true,
        preventRecursion: true,
        placement: { ...ec.entryPlacement, order: cursorOrder++ },
      }),
    );

    const recentBlueCutoff =
      isChronicle && cfg.recentChronicleBlueLightCount > 0
        ? Math.max(0, rows.length - cfg.recentChronicleBlueLightCount)
        : rows.length;

    for (let r = 0; r < rows.length; r++) {
      const fullRow = rows[r];
      const mainRow = mainRows[r];
      const rowKeys = resolveRowKeywords(sheet, headers, fullRow);

      // Promote to blue-light if:
      // - entryType === 'constant'
      // - OR chronicle row is within the recent blue-light window
      // - OR any key / code in this row was explicitly recalled by QRF Plot Planner
      const isRecalled =
        recalledSet.size > 0 &&
        (rowKeys.some((k) => recalledSet.has(k.toUpperCase())) ||
          fullRow.some((cell) => recalledSet.has(cell.trim().toUpperCase())));
      const isRecentChronicleBlue = isChronicle && r >= recentBlueCutoff;
      const constant = ec.entryType === 'constant' || isRecentChronicleBlue || isRecalled;

      const rowLine = `| ${mainRow.map((c) => c.replace(/\r?\n/g, ' ')).join(' | ')} |`;
      entries.push(
        makeEntry({
          uid: nextUid(`row-${r + 1}`),
          comment: `TavernDB-ACU-CustomExport-${entryName}-${r + 1}`,
          content: rowLine,
          constant,
          keys: constant ? [] : rowKeys,
          preventRecursion: ec.preventRecursion,
          placement: { ...ec.entryPlacement, order: cursorOrder++ },
        }),
      );
    }

    if (wrapper?.after) {
      entries.push(
        makeEntry({
          uid: nextUid('wrap-after'),
          comment: `TavernDB-ACU-CustomExport-${entryName}-包裹-下`,
          content: wrapper.after,
          constant: true,
          preventRecursion: true,
          placement: { ...ec.entryPlacement, order: cursorOrder++ },
        }),
      );
    }
    nextCustomOrderCursor = cursorOrder + 10;
  }

  if (readableTableSections.length > 0) {
    entries.push(
      makeEntry({
        uid: nextUid('readable'),
        comment: 'TavernDB-ACU-ReadableDataTable',
        content: `<当前结构化记忆表>\n\n${readableTableSections.join('\n\n')}\n\n</当前结构化记忆表>`,
        constant: true,
        preventRecursion: true,
        placement: { position: 'at_depth_as_system', depth: 9998, order: 9990 },
      }),
    );
  }

  if (entries.length === 0) return null;

  return {
    id: `table-db-${state.storyKey}`,
    name: '结构化记忆数据库',
    description: '由结构化记忆数据库自动投影的蓝/绿灯世界书视图',
    scanDepth: 6,
    tokenBudget: cfg.worldbookTokenBudget,
    recursiveScanning: false,
    maxRecursionSteps: 0,
    entries,
    importedAt: state.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// RUBY-parity shujuku summary renderer (exact 60k char pool pruning + comment matching)
// ---------------------------------------------------------------------------

function extractMarkdownHeaderLine(content: string): string {
  const lines = String(content || '').split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].trim();
    if (/^\|.+\|$/.test(line) && /^\|[\s:|-]+$/.test(lines[i + 1].trim())) {
      return line;
    }
  }
  return '';
}

export interface ShujukuSummaryPayload {
  boundaryOrdinal: number;
  text: string;
  label: string;
}

/**
 * Extracts a RUBY-compatible condensed summary from any list of Lorebooks containing
 * `TavernDB-ACU-*` / `总结条目N` / `重要人物条目N` entries, matching RUBY `reader.js`
 * (including 60,000-char oldest-row pruning from the largest row pool).
 */
export function buildShujukuSummaryFromLorebooks(
  books: ReadonlyArray<Lorebook | null | undefined>,
  boundaryOrdinal: number,
): ShujukuSummaryPayload | null {
  if (boundaryOrdinal <= 0) return null;

  interface IndexedRow {
    idx: number;
    content: string;
  }

  const summaryRows: IndexedRow[] = [];
  const smallSummaryRows: IndexedRow[] = [];
  const personRows: IndexedRow[] = [];
  const exportGroups = new Map<
    string,
    { header: string; wrapperHeader: string; rows: IndexedRow[]; wholes: string[] }
  >();
  let outline = '';
  let readableData = '';
  let personsHeader = '';
  let memoryStart = '';

  for (const book of books) {
    if (!book?.entries) continue;
    for (const e of book.entries) {
      const comment = String(e.comment ?? '').trim();
      if (!comment) continue;
      if (SHUJUKU_ISOLATION_RE.test(comment) || comment.startsWith(SHUJUKU_IMPORT_PREFIX)) continue;

      let m = comment.match(SHUJUKU_SUMMARY_RE);
      if (m) {
        const c = String(e.content ?? '').trim();
        if (c) summaryRows.push({ idx: Number.parseInt(m[1], 10), content: c });
        continue;
      }
      m = comment.match(SHUJUKU_SMALL_SUMMARY_RE);
      if (m) {
        const c = String(e.content ?? '').trim();
        if (c) smallSummaryRows.push({ idx: Number.parseInt(m[1], 10), content: c });
        continue;
      }
      m = comment.match(SHUJUKU_PERSON_RE);
      if (m) {
        const c = String(e.content ?? '').trim();
        if (c) personRows.push({ idx: Number.parseInt(m[1], 10), content: c });
        continue;
      }
      if (SHUJUKU_OUTLINE_RE.test(comment)) {
        outline = String(e.content ?? '').trim();
        continue;
      }
      if (SHUJUKU_READABLE_RE.test(comment)) {
        readableData = String(e.content ?? '').trim();
        continue;
      }
      if (SHUJUKU_PERSONS_HEADER_RE.test(comment)) {
        personsHeader = String(e.content ?? '').trim();
        continue;
      }
      if (SHUJUKU_MEMORY_START_RE.test(comment)) {
        memoryStart = String(e.content ?? '').trim();
        continue;
      }
      if (SHUJUKU_SKIP_COMMENTS.has(comment)) continue;

      m = comment.match(SHUJUKU_CUSTOM_EXPORT_RE);
      if (m) {
        const rest = m[1];
        let base = rest;
        let kind: 'whole' | 'header' | 'wrapperBefore' | 'row' = 'whole';
        let idx = 0;

        if (rest.endsWith('-表头')) {
          base = rest.slice(0, -3);
          kind = 'header';
        } else if (rest.endsWith('-包裹-上')) {
          base = rest.slice(0, -5);
          kind = 'wrapperBefore';
        } else if (rest.endsWith('-包裹-下')) {
          continue;
        } else {
          const rm = rest.match(SHUJUKU_ROW_TAIL_RE);
          if (rm) {
            base = rest.slice(0, -rm[0].length);
            kind = 'row';
            idx = Number.parseInt(rm[1], 10);
          }
        }

        let group = exportGroups.get(base);
        if (!group) {
          group = { header: '', wrapperHeader: '', rows: [], wholes: [] };
          exportGroups.set(base, group);
        }
        const content = String(e.content ?? '').trim();
        if (kind === 'header') group.header ||= content;
        else if (kind === 'wrapperBefore') group.wrapperHeader ||= content;
        else if (kind === 'row') {
          if (content) group.rows.push({ idx, content });
        } else if (content) {
          group.wholes.push(content);
        }
      }
    }
  }

  const activeSummaryRows = summaryRows.length > 0 ? summaryRows : smallSummaryRows;
  if (
    activeSummaryRows.length === 0 &&
    personRows.length === 0 &&
    exportGroups.size === 0 &&
    !outline &&
    !readableData
  ) {
    return null;
  }

  const byIdx = (a: IndexedRow, b: IndexedRow) => a.idx - b.idx;
  activeSummaryRows.sort(byIdx);
  personRows.sort(byIdx);
  for (const group of exportGroups.values()) group.rows.sort(byIdx);

  const assemble = (): string[] => {
    const sections: string[] = [];
    const push = (title: string, lines: string[]) => {
      const body = lines.filter(Boolean).join('\n').trim();
      if (body) sections.push(`【${title}】\n${body}`);
    };
    if (outline) push('结构化数据库·剧情大纲', [outline]);
    if (activeSummaryRows.length > 0) {
      push('结构化数据库·总结表', [
        extractMarkdownHeaderLine(memoryStart),
        ...activeSummaryRows.map((r) => r.content),
      ]);
    }
    if (personRows.length > 0) {
      push('结构化数据库·重要人物', [
        extractMarkdownHeaderLine(personsHeader),
        ...personRows.map((r) => r.content),
      ]);
    }
    for (const [name, group] of exportGroups) {
      if (group.rows.length > 0) {
        const header =
          extractMarkdownHeaderLine(group.header) || extractMarkdownHeaderLine(group.wrapperHeader);
        push(`结构化数据库·${name}`, [header, ...group.rows.map((r) => r.content)]);
      }
      for (const w of group.wholes) {
        push(`结构化数据库·${name}`, [w]);
      }
    }
    if (readableData) push('结构化数据库·当前数据表', [readableData]);
    return sections;
  };

  const pools = [
    activeSummaryRows,
    ...Array.from(exportGroups.values()).map((g) => g.rows),
    personRows,
  ].filter((p) => p.length > 0);

  const poolChars = (pool: IndexedRow[]) =>
    pool.reduce((s, r) => s + r.content.length + 1, 0);

  let sections = assemble();
  let total = sections.reduce((s, sec) => s + sec.length + 2, 0);

  while (total > SHUJUKU_MAX_SUMMARY_CHARS) {
    let best: IndexedRow[] | null = null;
    let bestLen = 0;
    for (const pool of pools) {
      if (pool.length === 0) continue;
      const len = poolChars(pool);
      if (len > bestLen) {
        bestLen = len;
        best = pool;
      }
    }
    if (!best) break;
    const excess = total - SHUJUKU_MAX_SUMMARY_CHARS;
    const avg = Math.max(1, Math.ceil(bestLen / best.length));
    best.splice(0, Math.min(best.length, Math.max(1, Math.ceil(excess / avg))));
    sections = assemble();
    total = sections.reduce((s, sec) => s + sec.length + 2, 0);
  }

  if (sections.length === 0) return null;
  return {
    boundaryOrdinal,
    text: sections.join('\n\n'),
    label: '结构化数据库剧情总结',
  };
}

export function buildShujukuSummaryFromDbState(
  state: StoryTableDatabaseState | null | undefined,
  cfg: TableDatabaseConfig,
): ShujukuSummaryPayload | null {
  if (!state) return null;
  const boundary = getEffectiveDbBoundaryOrdinal(state);
  if (boundary <= 0) return null;
  const virtualBook = buildTableDatabaseLorebook(state, cfg);
  if (!virtualBook) return null;
  return buildShujukuSummaryFromLorebooks([virtualBook], boundary);
}

/**
 * Builds a concise context digest (current state tables + chronicle index) for QRF Plot Planner.
 */
export function buildTableDbOverviewForPlanner(
  state: StoryTableDatabaseState | null | undefined,
): { overviewText: string; hasChronicleCodes: boolean } {
  if (!state || !hasAnyDbDataRows(state)) {
    return { overviewText: '', hasChronicleCodes: false };
  }

  const sections: string[] = [];
  let hasChronicleCodes = false;

  for (const sheet of getOrderedSheets(state)) {
    if (sheet.enable === false) continue;
    const headers = sheet.content[0]?.slice(1) ?? [];
    const dataRows = sheet.content
      .slice(1)
      .map((r) => r.slice(1))
      .filter((r) => r.some((c) => c.trim().length > 0));
    if (headers.length === 0 || dataRows.length === 0) continue;

    if (isChronicleSheetName(sheet.name)) {
      // Compact index view (code + time + summary) so planner can pick AM000x to recall
      const codeIdx = headers.findIndex((h) => /编码|索引/.test(h));
      const timeIdx = headers.findIndex((h) => /时间/.test(h));
      const sumIdx = headers.findIndex((h) => /概览|摘要|事件/.test(h));
      const lines = dataRows.map((r, i) => {
        const code = codeIdx >= 0 ? r[codeIdx] : '';
        if (/^AM\d{4}$/i.test(code.trim())) hasChronicleCodes = true;
        const time = timeIdx >= 0 ? r[timeIdx] : '';
        const sum = sumIdx >= 0 ? r[sumIdx] : r.join(' | ').slice(0, 80);
        return `- ${code || `#${i + 1}`}${time ? ` (${time})` : ''}: ${sum}`;
      });
      sections.push(`【纪要索引（如需回溯某段完整历史，请在 <recall> 中列出对应 AM 编码）】\n${lines.join('\n')}`);
      continue;
    }

    // For other tables, include compact markdown (capped per table)
    const md = renderMarkdownTable(headers, dataRows.slice(-20));
    sections.push(`【${sheet.name}】\n${md}`);
  }

  return {
    overviewText: sections.join('\n\n').slice(0, 12_000),
    hasChronicleCodes,
  };
}
