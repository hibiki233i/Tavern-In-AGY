export type TablePlacementPosition = 'before_char' | 'after_char' | 'at_depth_as_system' | 'in_chat';

export interface TableEntryPlacement {
  position: TablePlacementPosition;
  depth: number;
  order: number;
}

export interface TableSheetSourceData {
  note: string;
  initNode: string;
  insertNode: string;
  updateNode: string;
  deleteNode: string;
  /** Optional SQL DDL kept purely for community shujuku template round-trip compatibility */
  ddl?: string;
}

export interface TableSheetUpdateConfig {
  /** -1 = inherit global; >0 = context turn depth */
  contextDepth: number;
  /** -1 = inherit global; 0 = manual only (disable auto update); >0 = update every N new AI floors */
  updateFrequency: number;
  /** -1 = inherit global; >0 = max floors processed per batch */
  batchSize: number;
  /** -1 = inherit global; >=0 = skip latest N floors before updating */
  skipFloors: number;
  /** -1 = default group; >=0 = explicit batch group ID */
  groupId: number;
  /** Optional sendLatestRows hint from community templates */
  sendLatestRows?: number;
  /** Optional UI sentinel preserved for template round-trip */
  uiSentinel?: number;
}

export type TableExtraIndexColumnMode = 'both' | 'index_only';

export interface TableSheetExportConfig {
  enabled: boolean;
  splitByRow: boolean;
  entryName: string;
  entryType: 'constant' | 'keyword';
  /** Comma-separated column names (or literal keywords) used as green-light keys */
  keywords: string;
  preventRecursion: boolean;
  /** Supports `$1` placeholder for rendered markdown table or row */
  injectionTemplate: string;
  extraIndexEnabled: boolean;
  extraIndexEntryName: string;
  extraIndexColumns: string[];
  extraIndexColumnModes: Record<string, TableExtraIndexColumnMode>;
  extraIndexInjectionTemplate: string;
  entryPlacement: TableEntryPlacement;
  extraIndexPlacement: TableEntryPlacement;
  fixedEntryPlacement?: TableEntryPlacement;
  fixedIndexPlacement?: TableEntryPlacement;
}

export interface TableSheet {
  uid: string;
  name: string;
  orderNo: number;
  /** Optional template domain/type/enable flags preserved for compatibility */
  domain?: string;
  type?: string;
  enable?: boolean;
  required?: boolean;
  /**
   * 2D string array matching shujuku format:
   * - content[0] = ['row_id', col1Header, col2Header, ...]
   * - content[1..N] = [rowIdStr, val1, val2, ...]
   */
  content: string[][];
  sourceData: TableSheetSourceData;
  updateConfig: TableSheetUpdateConfig;
  exportConfig: TableSheetExportConfig;
}

export interface TableTemplateDocument {
  sheets: TableSheet[];
  mate?: Record<string, unknown>;
}

export interface TableFloorSnapshot {
  /** Absent in snapshots produced before per-reply locks. */
  lockedRowsBySheet?: Record<string, string[]>;
  ordinal: number;
  capturedAt: string;
  sheets: Record<string, string[][]>;
  lastProcessedOrdinalBySheet: Record<string, number>;
}

export type TableReplySnapshot = Pick<TableFloorSnapshot, 'sheets' | 'lastProcessedOrdinalBySheet'> & {
  lockedRowsBySheet: Record<string, string[]>;
};

export interface TableDbRunLogEntry {
  at: number;
  kind: 'table_db' | 'plot_plan';
  label: string;
  ok: boolean;
  executor: 'subagent' | 'external_api';
  reason?: string;
  floorsRead?: string;
  appliedOps?: number;
}

export interface StoryTableDatabaseState {
  storyKey: string;
  cardId: string;
  /** Active template name or id */
  templateName: string;
  /** Ordered sheet keys (`sheet_*`) */
  sheetOrder: string[];
  /** Sheet map keyed by `sheet.uid` */
  sheets: Record<string, TableSheet>;
  /** Preserved template mate block */
  mate?: Record<string, unknown>;
  /** Independent per-sheet processed floor frontier (AI ordinal, opening=#1 when present) */
  lastProcessedOrdinalBySheet: Record<string, number>;
  /** Locked row IDs per sheet UID (protected from AI updateRow/deleteRow) */
  lockedRowsBySheet: Record<string, string[]>;
  /** Per-floor snapshots for atomic rollback/delete/branch sync */
  floorSnapshots: Record<number, TableFloorSnapshot>;
  /** Recent execution logs (capped) */
  logs: TableDbRunLogEntry[];
  updatedAt: string;
}

export type MemoryLongTermMode = 'light_summary' | 'table_db_takeover' | 'hybrid_both';

export interface TableDatabaseConfig {
  /** Master enable switch (false = strict zero-footprint: 0 reads, 0 writes, 0 injections, 0 calls) */
  enabled: boolean;
  /** Global default update frequency (update every N new AI floors, default 1) */
  autoUpdateFrequency: number;
  /** Global default context depth (number of recent floors included as context, default 3) */
  autoUpdateThreshold: number;
  /** Global default floors per fill batch when catching up (default 3) */
  updateBatchSize: number;
  /** Global default floors to skip from the very latest message (default 0) */
  skipUpdateFloors: number;
  /** Number of latest chronicle rows kept as constant blue-light entries (default 3; 0 disables) */
  recentChronicleBlueLightCount: number;
  /** Enforce chronicle AM0001 monotonic index code sequence (default true) */
  specialIndexLockEnabled: boolean;
  /** Optional model ID override when using shared external_api executor */
  externalModelOverride?: string;
  /** Worldbook token budget for DB-projected virtual lorebook (default 16384 so high-order DB entries never starve card lore) */
  worldbookTokenBudget: number;
  /** Stored custom template JSON string (imported shujuku template); empty = built-in 8 default sheets */
  customTemplateJson?: string;
  /** Display name of active template */
  customTemplateName?: string;
}

export interface PlotPlannerConfig {
  /** Master enable switch for QRF pre-generation plot planning (requires directorMode; false = strict zero-footprint) */
  enabled: boolean;
  /** Recent story turns fed to the plot planner (default 6) */
  contextTurns: number;
  /** Include active TableDB summary + chronicle index when TableDB is enabled (default true) */
  includeTableDbContext: boolean;
  /** Automatically promote AM000x chronicle rows mentioned by the planner to temporary blue-light (default true) */
  enableChronicleRecall: boolean;
  /** Custom system/director prompt override (empty = clean-room default plot planning prompt) */
  customPrompt: string;
  /** Optional model ID override when using shared external_api executor */
  externalModelOverride?: string;
}

export interface PendingPlotPlan {
  inputHash: string;
  loreIndexDigest?: string;
  promotedLoreCodes?: string[];
  planText: string;
  recalledCodes: string[];
  createdAt: number;
  storyKey: string;
}

export const DEFAULT_TABLE_DATABASE_CONFIG: TableDatabaseConfig = {
  enabled: false,
  autoUpdateFrequency: 1,
  autoUpdateThreshold: 3,
  updateBatchSize: 3,
  skipUpdateFloors: 0,
  recentChronicleBlueLightCount: 3,
  specialIndexLockEnabled: true,
  externalModelOverride: '',
  worldbookTokenBudget: 16384,
  customTemplateJson: '',
  customTemplateName: '',
};

export const DEFAULT_PLOT_PLANNER_CONFIG: PlotPlannerConfig = {
  enabled: false,
  contextTurns: 6,
  includeTableDbContext: true,
  enableChronicleRecall: true,
  customPrompt: '',
  externalModelOverride: '',
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function resolveTableDatabaseConfig(
  raw?: Partial<TableDatabaseConfig> | null,
): TableDatabaseConfig {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: Boolean(r.enabled),
    autoUpdateFrequency: clampInt(r.autoUpdateFrequency, DEFAULT_TABLE_DATABASE_CONFIG.autoUpdateFrequency, 1, 50),
    autoUpdateThreshold: clampInt(r.autoUpdateThreshold, DEFAULT_TABLE_DATABASE_CONFIG.autoUpdateThreshold, 1, 50),
    updateBatchSize: clampInt(r.updateBatchSize, DEFAULT_TABLE_DATABASE_CONFIG.updateBatchSize, 1, 20),
    skipUpdateFloors: clampInt(r.skipUpdateFloors, DEFAULT_TABLE_DATABASE_CONFIG.skipUpdateFloors, 0, 20),
    recentChronicleBlueLightCount: clampInt(
      r.recentChronicleBlueLightCount,
      DEFAULT_TABLE_DATABASE_CONFIG.recentChronicleBlueLightCount,
      0,
      30,
    ),
    specialIndexLockEnabled: r.specialIndexLockEnabled !== false,
    externalModelOverride: typeof r.externalModelOverride === 'string' ? r.externalModelOverride.trim() : '',
    worldbookTokenBudget: clampInt(
      r.worldbookTokenBudget,
      DEFAULT_TABLE_DATABASE_CONFIG.worldbookTokenBudget,
      2048,
      65536,
    ),
    customTemplateJson: typeof r.customTemplateJson === 'string' ? r.customTemplateJson : '',
    customTemplateName: typeof r.customTemplateName === 'string' ? r.customTemplateName.trim() : '',
  };
}

export function resolvePlotPlannerConfig(
  raw?: Partial<PlotPlannerConfig> | null,
): PlotPlannerConfig {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: Boolean(r.enabled),
    contextTurns: clampInt(r.contextTurns, DEFAULT_PLOT_PLANNER_CONFIG.contextTurns, 1, 30),
    includeTableDbContext: r.includeTableDbContext !== false,
    enableChronicleRecall: r.enableChronicleRecall !== false,
    customPrompt: typeof r.customPrompt === 'string' ? r.customPrompt : '',
    externalModelOverride: typeof r.externalModelOverride === 'string' ? r.externalModelOverride.trim() : '',
  };
}
