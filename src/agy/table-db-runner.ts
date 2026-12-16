import crypto from 'node:crypto';
import {
  countStoryOrdinals,
  resolveActiveOpeningGreeting,
} from '../core/analyzer-engine.js';
import {
  buildPlotPlannerPrompt,
  parsePlotPlanOutput,
} from '../core/plot-planner.js';
import { TavernStorage } from '../core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import {
  appendTableDbLog,
  applyTableEditCommands,
  buildTableUpdatePrompt,
  captureTableFloorSnapshot,
  createStoryTableDatabaseState,
  getEffectiveDbBoundaryOrdinal,
  getOrderedSheets,
  hasAnyDbDataRows,
  parseTableEditResponse,
  planTableDatabaseUpdates,
  rollbackTableDatabaseStateToOrdinal,
  type TableUpdatePlanGroup,
} from '../core/table-db-engine.js';
import {
  exportShujukuTemplateObject,
  parseShujukuTemplateJson,
  resolveEffectiveTableTemplate,
} from '../core/table-db-template.js';
import {
  buildTableDbOverviewForPlanner,
  buildTableDatabaseLorebook,
} from '../core/table-db-worldbook.js';
import {
  resolvePeriodicAnalyzerConfig,
  resolvePlotPlannerConfig,
  resolveTableDatabaseConfig,
  type CharacterCard,
  type Lorebook,
  type PendingAnalyzerTaskJob,
  type PendingPlotPlan,
  type PeriodicAnalyzerSubagentModel,
  type StoryTableDatabaseState,
  type StoryTurn,
  type TavernConfig,
} from '../core/types.js';
import { proxyChatApi } from './external-api-proxy.js';
import {
  buildSharedExternalApiPayload,
  enqueueStoryWork,
  extractAssistantTextFromProxyBody,
} from './background-api-utils.js';

const DEFAULT_SESSION_ID = 'default';
const JOB_TTL_MS = 1_800_000;
const PLOT_PLAN_TTL_MS = 300_000;

export const TABLE_DB_TRIGGER_PLACEHOLDER = '第 #记忆库 · 执行结构化记忆填表';
const TABLE_DB_TRIGGER_RE = /^第\s*#记忆库\s*·\s*执行结构化记忆填表$/;

export function isTableDbTriggerPlaceholder(text: string): boolean {
  return TABLE_DB_TRIGGER_RE.test(text.trim());
}

/**
 * QRF Plot Planner requires Single-Window Director Mode to run its two-stage
 * pre-generation orchestration without blocking hooks.
 */
export function isPlotPlannerEffectivelyEnabled(config: TavernConfig): boolean {
  const plotCfg = resolvePlotPlannerConfig(config.plotPlanner);
  return plotCfg.enabled && config.directorMode !== false;
}

export function loadOrCreateStoryTableDb(
  storage: TavernStorage,
  storyKey: string,
  cardId: string,
): StoryTableDatabaseState {
  const existing = storage.getStoryTableDatabase(storyKey);
  if (existing && existing.sheets && typeof existing.sheets === 'object') {
    // Deep clone so callers never mutate storage.jsonCache in place!
    const cloned = structuredClone(existing);
    cloned.sheetOrder ||= Object.keys(cloned.sheets);
    cloned.lastProcessedOrdinalBySheet ||= {};
    cloned.lockedRowsBySheet ||= {};
    cloned.floorSnapshots ||= {};
    cloned.logs ||= [];
    return cloned;
  }
  const cfg = resolveTableDatabaseConfig(storage.getConfig().tableDatabase);
  const template = resolveEffectiveTableTemplate(cfg.customTemplateJson);
  return createStoryTableDatabaseState(
    storyKey,
    cardId,
    template,
    cfg.customTemplateName || String(template.mate?.name ?? '默认 8 表记忆模板'),
  );
}

/**
 * Loads TableDB virtual Lorebook ONLY when TableDB is enabled and has actual rows.
 * Strict zero-footprint when disabled (0 disk reads).
 */
export function loadActiveTableDbLorebook(
  storage: TavernStorage,
  storyKey: string,
  options: { recalledCodes?: ReadonlyArray<string> } = {},
): Lorebook | null {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  if (!dbCfg.enabled) return null;
  const state = storage.getStoryTableDatabase(storyKey);
  if (!state || !hasAnyDbDataRows(state)) return null;
  return buildTableDatabaseLorebook(state, dbCfg, options);
}

/**
 * Atomically syncs TableDB snapshots on story rollback / delete / chat import.
 * Strict zero-footprint if no TableDB file exists for this storyKey.
 */
export function syncTableDbAfterRollback(
  storage: TavernStorage,
  storyKey: string,
  remainingTurns: ReadonlyArray<StoryTurn>,
  card: CharacterCard | null,
): void {
  const existing = storage.getStoryTableDatabase(storyKey);
  if (!existing) return;
  const config = storage.getConfig();
  const openingGreeting = card
    ? resolveActiveOpeningGreeting(card, config.activeGreetingIndices?.[storyKey] ?? 0)
    : '';
  const maxValidOrdinal = countStoryOrdinals(remainingTurns, openingGreeting);
  rollbackTableDatabaseStateToOrdinal(existing, maxValidOrdinal);
  storage.saveStoryTableDatabase(storyKey, existing);
}

export function applyCustomTemplateToTableDb(
  storage: TavernStorage,
  params: {
    templateJson?: string;
    templateName?: string;
    resetToDefault?: boolean;
    applyToCurrentStory?: boolean;
  },
): { ok: boolean; templateName: string; sheetCount: number; error?: string } {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);

  let parsed;
  let nextJson = '';
  let nextName = '默认 8 表记忆模板';

  if (params.resetToDefault) {
    parsed = resolveEffectiveTableTemplate('');
  } else {
    try {
      parsed = parseShujukuTemplateJson(params.templateJson ?? '');
      const exported = exportShujukuTemplateObject(parsed.sheets, {
        includeDataRows: false,
        mate: parsed.mate,
      });
      nextJson = JSON.stringify(exported);
      nextName =
        params.templateName?.trim() ||
        String(parsed.mate?.name ?? '').trim() ||
        `自定义模板 (${parsed.sheets.length} 表)`;
    } catch (err) {
      return {
        ok: false,
        templateName: dbCfg.customTemplateName || '默认 8 表记忆模板',
        sheetCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  storage.saveConfig({
    ...config,
    tableDatabase: {
      ...dbCfg,
      customTemplateJson: nextJson,
      customTemplateName: nextName,
    },
  });

  if (params.applyToCurrentStory !== false && config.activeCardId) {
    const activeSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
    const storyKey = resolveStoryKey(config.activeCardId, activeSlot);
    const fresh = createStoryTableDatabaseState(storyKey, config.activeCardId, parsed, nextName);
    storage.saveStoryTableDatabase(storyKey, fresh);
  }

  return {
    ok: true,
    templateName: nextName,
    sheetCount: parsed.sheets.length,
  };
}

export function exportActiveTableDbTemplateJson(
  storage: TavernStorage,
  includeDataRows = false,
): { json: string; templateName: string } {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  if (config.activeCardId) {
    const activeSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
    const storyKey = resolveStoryKey(config.activeCardId, activeSlot);
    const existing = storage.getStoryTableDatabase(storyKey);
    if (existing) {
      const obj = exportShujukuTemplateObject(getOrderedSheets(existing), {
        includeDataRows,
        mate: existing.mate,
      });
      return {
        json: JSON.stringify(obj, null, 2),
        templateName: existing.templateName,
      };
    }
  }
  const tpl = resolveEffectiveTableTemplate(dbCfg.customTemplateJson);
  const obj = exportShujukuTemplateObject(tpl.sheets, {
    includeDataRows: false,
    mate: tpl.mate,
  });
  return {
    json: JSON.stringify(obj, null, 2),
    templateName: dbCfg.customTemplateName || '默认 8 表记忆模板',
  };
}

export function mutateStoryTableDbRow(
  storage: TavernStorage,
  params: {
    action: 'update_row' | 'add_row' | 'delete_row' | 'toggle_lock' | 'clear_sheet' | 'restore_snapshot';
    sheetUid?: string;
    rowIndex?: number; // 0-based data row index
    cells?: string[];
    rowId?: string;
    ordinal?: number;
  },
): { ok: boolean; message: string } {
  const config = storage.getConfig();
  if (!config.activeCardId) return { ok: false, message: '当前未激活角色卡' };
  const activeSlot = config.activeChatSlots?.[config.activeCardId] || 'default';
  const storyKey = resolveStoryKey(config.activeCardId, activeSlot);
  const state = loadOrCreateStoryTableDb(storage, storyKey, config.activeCardId);

  if (params.action === 'restore_snapshot') {
    const targetOrd = Number(params.ordinal);
    if (!Number.isFinite(targetOrd) || targetOrd < 0) {
      return { ok: false, message: '无效快照楼层' };
    }
    const res = rollbackTableDatabaseStateToOrdinal(state, targetOrd);
    storage.saveStoryTableDatabase(storyKey, state);
    return {
      ok: true,
      message: res.clearedToEmpty
        ? '已重置为空表状态'
        : `已恢复至第 #${res.restoredOrdinal} 楼表格快照`,
    };
  }

  const sheet = params.sheetUid ? state.sheets[params.sheetUid] : undefined;
  if (!sheet) return { ok: false, message: '未找到目标数据表' };

  const colCount = Math.max(2, sheet.content[0]?.length ?? 2);

  if (params.action === 'add_row') {
    let maxId = 0;
    for (let r = 1; r < sheet.content.length; r++) {
      const n = Number.parseInt(String(sheet.content[r]?.[0] ?? ''), 10);
      if (Number.isFinite(n) && n > maxId) maxId = n;
    }
    const newRow = new Array<string>(colCount).fill('');
    newRow[0] = String(maxId + 1);
    if (Array.isArray(params.cells)) {
      for (let i = 0; i < colCount - 1; i++) {
        newRow[i + 1] = String(params.cells[i] ?? '');
      }
    }
    sheet.content.push(newRow);
    state.updatedAt = new Date().toISOString();
    storage.saveStoryTableDatabase(storyKey, state);
    return { ok: true, message: `已向「${sheet.name}」新增 1 行` };
  }

  if (params.action === 'clear_sheet') {
    sheet.content = [sheet.content[0] ? [...sheet.content[0]] : ['row_id', '字段']];
    delete state.lockedRowsBySheet[sheet.uid];
    delete state.lastProcessedOrdinalBySheet[sheet.uid];
    state.updatedAt = new Date().toISOString();
    storage.saveStoryTableDatabase(storyKey, state);
    return { ok: true, message: `已清空「${sheet.name}」数据行` };
  }

  const idx = Number(params.rowIndex);
  if (!Number.isFinite(idx) || idx < 0 || idx + 1 >= sheet.content.length) {
    return { ok: false, message: '目标行索引越界' };
  }
  const dataRow = sheet.content[idx + 1];
  const rowId = String(params.rowId ?? dataRow[0] ?? '');

  if (params.action === 'toggle_lock') {
    const list = new Set(state.lockedRowsBySheet[sheet.uid] ?? []);
    if (list.has(rowId)) {
      list.delete(rowId);
    } else if (rowId) {
      list.add(rowId);
    }
    state.lockedRowsBySheet[sheet.uid] = Array.from(list);
    state.updatedAt = new Date().toISOString();
    storage.saveStoryTableDatabase(storyKey, state);
    return {
      ok: true,
      message: list.has(rowId) ? `已锁定「${sheet.name}」第 ${idx + 1} 行` : `已解锁「${sheet.name}」第 ${idx + 1} 行`,
    };
  }

  if (params.action === 'delete_row') {
    sheet.content.splice(idx + 1, 1);
    if (state.lockedRowsBySheet[sheet.uid]) {
      state.lockedRowsBySheet[sheet.uid] = state.lockedRowsBySheet[sheet.uid].filter((id) => id !== rowId);
    }
    state.updatedAt = new Date().toISOString();
    storage.saveStoryTableDatabase(storyKey, state);
    return { ok: true, message: `已删除「${sheet.name}」第 ${idx + 1} 行` };
  }

  if (params.action === 'update_row' && Array.isArray(params.cells)) {
    for (let i = 0; i < colCount - 1; i++) {
      dataRow[i + 1] = String(params.cells[i] ?? '');
    }
    state.updatedAt = new Date().toISOString();
    storage.saveStoryTableDatabase(storyKey, state);
    return { ok: true, message: `已保存「${sheet.name}」第 ${idx + 1} 行` };
  }

  return { ok: false, message: '不支持的表格操作' };
}

// ---------------------------------------------------------------------------
// External API helper (reuses shared PeriodicAnalyzer externalApi + secrets)
// ---------------------------------------------------------------------------

function resolveSharedExternalEndpoint(
  storage: TavernStorage,
  modelOverride?: string,
): {
  ok: true;
  url: string;
  apiKey: string;
  model: string;
  analyzerCfg: ReturnType<typeof resolvePeriodicAnalyzerConfig>;
} | {
  ok: false;
  reason: string;
} {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const secrets = storage.getAnalyzerSecrets();
  const url = analyzerCfg.externalApi.url;
  const model = (modelOverride || '').trim() || analyzerCfg.externalApi.model;
  if (!url || !model) {
    return { ok: false, reason: '共享外部副模型 API 未配置地址或模型名' };
  }
  return {
    ok: true,
    url,
    apiKey: secrets.externalApiKey || '',
    model,
    analyzerCfg,
  };
}

// ---------------------------------------------------------------------------
// TableDB Execution (External API + Subagent)
// ---------------------------------------------------------------------------

export interface TableDbBatchResult {
  ok: boolean;
  summary: string;
  completedGroups: number;
  failedGroups: number;
  appliedOps: number;
}

export async function runExternalApiTableDbGroups(
  storage: TavernStorage,
  params: {
    card: CharacterCard;
    storyKey: string;
    groups: TableUpdatePlanGroup[];
    forceReplay?: boolean;
    signal?: AbortSignal;
  },
): Promise<TableDbBatchResult> {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const endpoint = resolveSharedExternalEndpoint(storage, dbCfg.externalModelOverride);

  const state = loadOrCreateStoryTableDb(storage, params.storyKey, params.card.id);
  if (!endpoint.ok) {
    for (const g of params.groups) {
      appendTableDbLog(state, {
        at: Date.now(),
        kind: 'table_db',
        label: g.sheetNames.join(' / '),
        ok: false,
        executor: 'external_api',
        reason: endpoint.reason,
      });
    }
    storage.saveStoryTableDatabase(params.storyKey, state);
    return {
      ok: false,
      summary: endpoint.reason,
      completedGroups: 0,
      failedGroups: params.groups.length,
      appliedOps: 0,
    };
  }

  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(params.storyKey);
  const openingGreeting = resolveActiveOpeningGreeting(
    params.card,
    config.activeGreetingIndices?.[params.storyKey] ?? 0,
  );
  const userName = config.userName || 'User';

  let completedGroups = 0;
  let failedGroups = 0;
  let totalAppliedOps = 0;

  for (const group of params.groups) {
    const preState = loadOrCreateStoryTableDb(storage, params.storyKey, params.card.id);
    // Filter out sheets that were already advanced past group.endOrdinal by an earlier serialized run
    const activeKeys = group.sheetKeys.filter((k) => {
      if (!preState.sheets[k]) return false;
      const doneOrd = preState.lastProcessedOrdinalBySheet[k] ?? 0;
      return doneOrd < group.endOrdinal || params.forceReplay === true;
    });
    if (activeKeys.length === 0) continue;

    const effectiveGroup: TableUpdatePlanGroup = {
      ...group,
      sheetKeys: activeKeys,
      sheetNames: activeKeys.map((k) => preState.sheets[k]?.name || k),
    };

    const prompt = buildTableUpdatePrompt({
      state: preState,
      group: effectiveGroup,
      openingGreeting,
      turns,
      charName: params.card.name,
      userName,
      cardSummary: [params.card.description, params.card.scenario].filter(Boolean).join('\n'),
    });

    try {
      const payload = buildSharedExternalApiPayload({
        analyzerCfg: endpoint.analyzerCfg,
        modelOverride: dbCfg.externalModelOverride,
        messages: [
          { role: 'system', content: prompt.systemPrompt },
          { role: 'user', content: prompt.userPrompt },
        ],
      });
      const resp = await proxyChatApi(
        {
          mode: 'generate',
          url: endpoint.url,
          apiKey: endpoint.apiKey,
          payload,
        },
        true,
        params.signal ?? new AbortController().signal,
      );

      // Re-read fresh state from disk AFTER await so concurrent UI row locks/edits/rollbacks are NEVER clobbered!
      const latestState = loadOrCreateStoryTableDb(storage, params.storyKey, params.card.id);
      const httpStatus = resp.structuredContent?.status ?? 500;
      const body = resp.structuredContent?.body as Record<string, unknown> | undefined;
      if (httpStatus < 200 || httpStatus >= 300) {
        const errMsg =
          (body?.error && typeof body.error === 'object'
            ? String((body.error as { message?: string }).message ?? '')
            : '') || `HTTP ${httpStatus}`;
        failedGroups++;
        appendTableDbLog(latestState, {
          at: Date.now(),
          kind: 'table_db',
          label: effectiveGroup.sheetNames.join(' / '),
          ok: false,
          executor: 'external_api',
          floorsRead: prompt.floorsLabel,
          reason: errMsg,
        });
        storage.saveStoryTableDatabase(params.storyKey, latestState);
        continue;
      }

      const rawText = extractAssistantTextFromProxyBody(body);
      const parsed = parseTableEditResponse(rawText);
      if (!parsed.foundBlock) {
        failedGroups++;
        appendTableDbLog(latestState, {
          at: Date.now(),
          kind: 'table_db',
          label: effectiveGroup.sheetNames.join(' / '),
          ok: false,
          executor: 'external_api',
          floorsRead: prompt.floorsLabel,
          reason: parsed.warnings[0] || '未解析到有效 <tableEdit> 块',
        });
        storage.saveStoryTableDatabase(params.storyKey, latestState);
        continue;
      }

      const applied = applyTableEditCommands(latestState, prompt.targetSheetKeys, parsed.commands, {
        specialIndexLockEnabled: dbCfg.specialIndexLockEnabled,
      });

      for (const sheetKey of prompt.targetSheetKeys) {
        const prev = latestState.lastProcessedOrdinalBySheet[sheetKey] ?? 0;
        if (effectiveGroup.endOrdinal > prev) {
          latestState.lastProcessedOrdinalBySheet[sheetKey] = effectiveGroup.endOrdinal;
        }
      }
      captureTableFloorSnapshot(latestState, effectiveGroup.endOrdinal);

      completedGroups++;
      totalAppliedOps += applied.appliedCount;
      appendTableDbLog(latestState, {
        at: Date.now(),
        kind: 'table_db',
        label: effectiveGroup.sheetNames.join(' / '),
        ok: true,
        executor: 'external_api',
        floorsRead: prompt.floorsLabel,
        appliedOps: applied.appliedCount,
        reason: applied.blockedByLockCount > 0 ? `行锁拦截 ${applied.blockedByLockCount} 次` : undefined,
      });
      storage.saveStoryTableDatabase(params.storyKey, latestState);
    } catch (err) {
      failedGroups++;
      const latestState = loadOrCreateStoryTableDb(storage, params.storyKey, params.card.id);
      appendTableDbLog(latestState, {
        at: Date.now(),
        kind: 'table_db',
        label: effectiveGroup.sheetNames.join(' / '),
        ok: false,
        executor: 'external_api',
        floorsRead: prompt.floorsLabel,
        reason: err instanceof Error ? err.message : String(err),
      });
      storage.saveStoryTableDatabase(params.storyKey, latestState);
    }
  }

  return {
    ok: failedGroups === 0 && completedGroups > 0,
    summary: `记忆库填表完成：${completedGroups}/${params.groups.length} 组成功，应用 ${totalAppliedOps} 项变更`,
    completedGroups,
    failedGroups,
    appliedOps: totalAppliedOps,
  };
}

export function buildTableDbSubagentJobPrompt(
  storage: TavernStorage,
  job: PendingAnalyzerTaskJob,
  remainingAfterPop: number,
): string | null {
  if (!job.tableGroup) return null;
  const config = storage.getConfig();
  const card = storage.getCard(job.cardId);
  if (!card) return null;

  const state = loadOrCreateStoryTableDb(storage, job.storyKey, card.id);
  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(job.storyKey);
  const openingGreeting = resolveActiveOpeningGreeting(
    card,
    config.activeGreetingIndices?.[job.storyKey] ?? 0,
  );
  const prompt = buildTableUpdatePrompt({
    state,
    group: job.tableGroup,
    openingGreeting,
    turns,
    charName: card.name,
    userName: config.userName || 'User',
    cardSummary: [card.description, card.scenario].filter(Boolean).join('\n'),
  });

  const commitContract = [
    '[Structured Memory Table Update Delivery Contract]',
    `- jobId: ${job.jobId}`,
    `- tables: ${job.tableGroup.sheetNames.join(', ')}`,
    `- floorsRead: ${prompt.floorsLabel}`,
    `- remainingAfterThis: ${remainingAfterPop}`,
    'Output ONLY the exact `<tableEdit><!-- ... --></tableEdit>` block required above (no prose, no commentary).',
    'Submit it immediately via `call_mcp_tool`:',
    '  ServerName: "tavern-in-agy_tavern-in-agy"',
    '  ToolName: "story_update_state"',
    `  Arguments: { "analysisCommit": { "jobId": "${job.jobId}", "content": "<your complete <tableEdit> block>" } }`,
    'After the tool succeeds, reply with ONLY 1 concise line and `[REMAINING:<remainingCount>]`.',
  ].join('\n');

  return `${prompt.systemPrompt}\n\n---\n\n${prompt.userPrompt}\n\n---\n\n${commitContract}`;
}

export function commitTableDbSubagentResult(
  storage: TavernStorage,
  job: PendingAnalyzerTaskJob,
  content: string,
  remainingCount: number,
): { ok: boolean; displayName: string; remainingCount: number; reason?: string; appliedOps?: number } {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const state = loadOrCreateStoryTableDb(storage, job.storyKey, job.cardId);
  const group = job.tableGroup;

  if (!group) {
    return {
      ok: false,
      displayName: job.displayName,
      remainingCount,
      reason: '缺少表格更新批次元数据',
    };
  }

  const parsed = parseTableEditResponse(content);
  if (!parsed.foundBlock) {
    appendTableDbLog(state, {
      at: Date.now(),
      kind: 'table_db',
      label: job.displayName,
      ok: false,
      executor: 'subagent',
      floorsRead: `#${group.startOrdinal}-#${group.endOrdinal}`,
      reason: parsed.warnings[0] || '未解析到有效 <tableEdit> 块',
    });
    storage.saveStoryTableDatabase(job.storyKey, state);
    return {
      ok: false,
      displayName: job.displayName,
      remainingCount,
      reason: parsed.warnings[0] || '未解析到有效 <tableEdit> 块',
    };
  }

  const applied = applyTableEditCommands(state, group.sheetKeys, parsed.commands, {
    specialIndexLockEnabled: dbCfg.specialIndexLockEnabled,
  });

  for (const sheetKey of group.sheetKeys) {
    const prev = state.lastProcessedOrdinalBySheet[sheetKey] ?? 0;
    if (group.endOrdinal > prev) {
      state.lastProcessedOrdinalBySheet[sheetKey] = group.endOrdinal;
    }
  }
  captureTableFloorSnapshot(state, group.endOrdinal);

  appendTableDbLog(state, {
    at: Date.now(),
    kind: 'table_db',
    label: job.displayName,
    ok: true,
    executor: 'subagent',
    floorsRead:
      group.startOrdinal === group.endOrdinal
        ? `#${group.startOrdinal}`
        : `#${group.startOrdinal}-#${group.endOrdinal}`,
    appliedOps: applied.appliedCount,
    reason: applied.blockedByLockCount > 0 ? `行锁拦截 ${applied.blockedByLockCount} 次` : undefined,
  });
  storage.saveStoryTableDatabase(job.storyKey, state);

  return {
    ok: true,
    displayName: job.displayName,
    remainingCount,
    appliedOps: applied.appliedCount,
  };
}

export function planTableDbJobsForCommit(
  storage: TavernStorage,
  params: {
    card: CharacterCard | null;
    storyKey: string;
    turns: ReadonlyArray<StoryTurn>;
    manual?: boolean;
    targetSheetKeys?: string[];
  },
): {
  enabled: boolean;
  groups: TableUpdatePlanGroup[];
  subagentJobs: PendingAnalyzerTaskJob[];
} {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  if (!dbCfg.enabled && !params.manual) {
    return { enabled: false, groups: [], subagentJobs: [] };
  }
  if (!params.card) {
    return { enabled: dbCfg.enabled, groups: [], subagentJobs: [] };
  }
  // Greeting-stage guard: do not auto-fill when there are 0 real story turns (manual fill still allowed)
  if (!params.manual && params.turns.length === 0) {
    return { enabled: dbCfg.enabled, groups: [], subagentJobs: [] };
  }

  const openingGreeting = resolveActiveOpeningGreeting(
    params.card,
    config.activeGreetingIndices?.[params.storyKey] ?? 0,
  );
  const totalOrdinals = countStoryOrdinals(params.turns, openingGreeting);
  if (totalOrdinals <= 0) {
    return { enabled: dbCfg.enabled, groups: [], subagentJobs: [] };
  }

  const state = loadOrCreateStoryTableDb(storage, params.storyKey, params.card.id);
  const groups = planTableDatabaseUpdates(state, totalOrdinals, dbCfg, {
    manual: params.manual,
    targetSheetKeys: params.targetSheetKeys,
  });
  if (groups.length === 0) {
    return { enabled: dbCfg.enabled, groups: [], subagentJobs: [] };
  }

  const now = Date.now();
  const subagentJobs: PendingAnalyzerTaskJob[] = groups.map((g, idx) => ({
    jobId: `tdb-${now}-${idx}-${crypto.randomBytes(3).toString('hex')}`,
    kind: 'table_db',
    storyKey: params.storyKey,
    cardId: params.card!.id,
    presetId: '',
    taskKey: `table_db_group_${g.groupId}_${idx}`,
    displayName: `记忆库填表（${g.sheetNames.join('、')}）`,
    source: params.manual ? 'manual' : 'auto',
    endOrdinal: g.endOrdinal,
    createdAt: now,
    tableGroup: g,
  }));

  return { enabled: dbCfg.enabled, groups, subagentJobs };
}

export async function runManualTableDbUpdate(
  storage: TavernStorage,
  params: { targetSheetKeys?: string[]; signal?: AbortSignal } = {},
): Promise<{
  ok: boolean;
  mode: 'external_api' | 'subagent';
  summary: string;
  stagedCount?: number;
  subagentModel?: PeriodicAnalyzerSubagentModel;
  triggerPlaceholder?: string;
}> {
  const config = storage.getConfig();
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  if (!card) {
    return { ok: false, mode: analyzerCfg.executor, summary: '当前未激活角色卡' };
  }

  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(storyKey);

  const plan = planTableDbJobsForCommit(storage, {
    card,
    storyKey,
    turns,
    manual: true,
    targetSheetKeys: params.targetSheetKeys,
  });

  if (plan.groups.length === 0) {
    return {
      ok: false,
      mode: analyzerCfg.executor,
      summary: '当前无可填表楼层（请先开始对话或确认表格已启用）',
    };
  }

  if (analyzerCfg.executor === 'external_api') {
    const res = await enqueueStoryWork(storyKey, () =>
      runExternalApiTableDbGroups(storage, {
        card,
        storyKey,
        groups: plan.groups,
        forceReplay: true,
        signal: params.signal,
      }),
    );
    return {
      ok: res.ok,
      mode: 'external_api',
      summary: res.summary,
    };
  }

  // Subagent executor: replace stale table_db jobs for this storyKey (deduplicate) and prepend new ones
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const now = Date.now();
  const existing = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && j.storyKey === storyKey && j.kind !== 'table_db',
  );
  shared.pendingAnalyzerQueue = [...plan.subagentJobs, ...existing];
  shared.activeAnalyzerJob = undefined;
  shared.pendingDirectorInput = undefined;
  shared.pendingDirectorInputAt = undefined;
  storage.saveSession(shared);

  return {
    ok: true,
    mode: 'subagent',
    summary: `已排队 ${plan.subagentJobs.length} 组记忆库填表任务（${analyzerCfg.subagentModel} 档）`,
    stagedCount: plan.subagentJobs.length,
    subagentModel: analyzerCfg.subagentModel,
    triggerPlaceholder: TABLE_DB_TRIGGER_PLACEHOLDER,
  };
}

// ---------------------------------------------------------------------------
// QRF Pre-Generation Plot Planner (External API via MCP + Subagent via Queue)
// ---------------------------------------------------------------------------

function assemblePlotPromptFromStorage(
  storage: TavernStorage,
  params: { storyKey: string; card: CharacterCard; userInput: string },
) {
  const config = storage.getConfig();
  const plotCfg = resolvePlotPlannerConfig(config.plotPlanner);
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const storyLog = new StoryLogStore(storage.rootDir);
  const turns = storyLog.readTurns(params.storyKey);
  const shared = storage.getSession(DEFAULT_SESSION_ID);

  // Strictly respect independent switches: only read TableDB / RUBY if their own switches are ON
  let tableDbOverview = '';
  let hasChronicleCodes = false;
  if (dbCfg.enabled && plotCfg.includeTableDbContext) {
    const dbState = storage.getStoryTableDatabase(params.storyKey);
    const ov = buildTableDbOverviewForPlanner(dbState);
    tableDbOverview = ov.overviewText;
    hasChronicleCodes = ov.hasChronicleCodes;
  }

  const rubyArchiveLorebook = analyzerCfg.enabled
    ? storage.getChatAnalysisLorebook(params.storyKey)
    : null;

  return buildPlotPlannerPrompt({
    config: plotCfg,
    userInput: params.userInput,
    card: params.card,
    userName: config.userName || 'User',
    turns,
    liveState: shared.state,
    tableDbOverview,
    hasChronicleCodes,
    rubyArchiveLorebook,
  });
}

export async function runExternalApiPlotPlan(
  storage: TavernStorage,
  params: { signal?: AbortSignal } = {},
): Promise<{
  ok: boolean;
  summary: string;
  recalledCodes: string[];
}> {
  const config = storage.getConfig();
  if (!isPlotPlannerEffectivelyEnabled(config)) {
    return { ok: true, summary: '剧情规划未开启，直接落笔', recalledCodes: [] };
  }
  const plotCfg = resolvePlotPlannerConfig(config.plotPlanner);
  const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  if (!card) {
    return { ok: false, summary: '未激活角色卡，跳过剧情规划', recalledCodes: [] };
  }

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const userInput = (shared.pendingDirectorInput || shared.stagedSidePaneInput || '').trim();
  if (!userInput) {
    return { ok: true, summary: '无待规划输入，直接落笔', recalledCodes: [] };
  }

  const activeSlot = config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const inputHash = crypto.createHash('sha1').update(userInput).digest('hex').slice(0, 12);

  // Idempotency guard: if a fresh plan for this exact input already exists, reuse it
  if (
    shared.pendingPlotPlan &&
    shared.pendingPlotPlan.inputHash === inputHash &&
    Date.now() - shared.pendingPlotPlan.createdAt <= PLOT_PLAN_TTL_MS
  ) {
    return {
      ok: true,
      summary: `已复用本轮剧情规划（召回 ${shared.pendingPlotPlan.recalledCodes.length} 条纪要）`,
      recalledCodes: shared.pendingPlotPlan.recalledCodes,
    };
  }

  const endpoint = resolveSharedExternalEndpoint(storage, plotCfg.externalModelOverride);
  if (!endpoint.ok) {
    return { ok: false, summary: `剧情规划降级跳过：${endpoint.reason}`, recalledCodes: [] };
  }

  const prompt = assemblePlotPromptFromStorage(storage, { storyKey, card, userInput });
  try {
    const payload = buildSharedExternalApiPayload({
      analyzerCfg: endpoint.analyzerCfg,
      modelOverride: plotCfg.externalModelOverride,
      messages: [
        { role: 'system', content: prompt.systemPrompt },
        { role: 'user', content: prompt.userPrompt },
      ],
    });
    const resp = await proxyChatApi(
      {
        mode: 'generate',
        url: endpoint.url,
        apiKey: endpoint.apiKey,
        payload,
      },
      true,
      params.signal ?? new AbortController().signal,
    );

    const httpStatus = resp.structuredContent?.status ?? 500;
    const body = resp.structuredContent?.body as Record<string, unknown> | undefined;
    if (httpStatus < 200 || httpStatus >= 300) {
      const errMsg =
        (body?.error && typeof body.error === 'object'
          ? String((body.error as { message?: string }).message ?? '')
          : '') || `HTTP ${httpStatus}`;
      return {
        ok: false,
        summary: `剧情规划降级跳过：${errMsg}`,
        recalledCodes: [],
      };
    }

    const rawText = extractAssistantTextFromProxyBody(body);
    const parsed = parsePlotPlanOutput(rawText, plotCfg.enableChronicleRecall);
    if (!parsed.planText) {
      return { ok: false, summary: '剧情规划返回为空，降级直接落笔', recalledCodes: [] };
    }

    const latestShared = storage.getSession(DEFAULT_SESSION_ID);
    latestShared.pendingPlotPlan = {
      inputHash,
      planText: parsed.planText,
      recalledCodes: parsed.recalledCodes,
      createdAt: Date.now(),
      storyKey,
    };
    storage.saveSession(latestShared);

    return {
      ok: true,
      summary: `剧情规划完成（${parsed.planText.length} 字${parsed.recalledCodes.length > 0 ? `，点名召回 ${parsed.recalledCodes.join(', ')}` : ''}）`,
      recalledCodes: parsed.recalledCodes,
    };
  } catch (err) {
    return {
      ok: false,
      summary: `剧情规划异常已降级：${err instanceof Error ? err.message : String(err)}`,
      recalledCodes: [],
    };
  }
}

export function enqueuePlotPlanSubagentJob(
  storage: TavernStorage,
  params: { storyKey: string; cardId: string; userInput: string; inputHash: string },
): PendingAnalyzerTaskJob {
  const now = Date.now();
  const job: PendingAnalyzerTaskJob = {
    jobId: `qrf-${now}-${crypto.randomBytes(3).toString('hex')}`,
    kind: 'plot_plan',
    storyKey: params.storyKey,
    cardId: params.cardId,
    presetId: '',
    taskKey: 'plot_plan',
    displayName: '前置剧情规划 (QRF)',
    source: 'auto',
    endOrdinal: 0,
    createdAt: now,
    plotRequest: {
      userInput: params.userInput,
      inputHash: params.inputHash,
    },
  };

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  // Drop any older stale plot_plan jobs and put this fresh one at the very front
  const kept = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && j.kind !== 'plot_plan',
  );
  shared.pendingAnalyzerQueue = [job, ...kept];
  storage.saveSession(shared);
  return job;
}

export function buildPlotPlanSubagentJobPrompt(
  storage: TavernStorage,
  job: PendingAnalyzerTaskJob,
  remainingAfterPop: number,
): string | null {
  if (!job.plotRequest) return null;
  const card = storage.getCard(job.cardId);
  if (!card) return null;
  const prompt = assemblePlotPromptFromStorage(storage, {
    storyKey: job.storyKey,
    card,
    userInput: job.plotRequest.userInput,
  });

  const commitContract = [
    '[Pre-Generation Plot Plan Delivery Contract]',
    `- jobId: ${job.jobId}`,
    `- remainingAfterThis: ${remainingAfterPop}`,
    'Output ONLY the `<plot>...</plot>` guidance block (and optional `<recall>AM000x</recall>` when needed). Do NOT write story prose.',
    'Submit it immediately via `call_mcp_tool`:',
    '  ServerName: "tavern-in-agy_tavern-in-agy"',
    '  ToolName: "story_update_state"',
    `  Arguments: { "analysisCommit": { "jobId": "${job.jobId}", "content": "<your <plot> and optional <recall> output>" } }`,
    'After the tool succeeds, reply with ONLY 1 concise line and `[PLOT_READY]`.',
  ].join('\n');

  return `${prompt.systemPrompt}\n\n---\n\n${prompt.userPrompt}\n\n---\n\n${commitContract}`;
}

export function commitPlotPlanSubagentResult(
  storage: TavernStorage,
  job: PendingAnalyzerTaskJob,
  content: string,
  remainingCount: number,
): { ok: boolean; displayName: string; remainingCount: number; recalledCodes: string[]; reason?: string } {
  const config = storage.getConfig();
  const plotCfg = resolvePlotPlannerConfig(config.plotPlanner);
  const parsed = parsePlotPlanOutput(content, plotCfg.enableChronicleRecall);
  if (!parsed.planText) {
    return {
      ok: false,
      displayName: job.displayName,
      remainingCount,
      recalledCodes: [],
      reason: '剧情规划输出为空',
    };
  }

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  shared.pendingPlotPlan = {
    inputHash: job.plotRequest?.inputHash || '',
    planText: parsed.planText,
    recalledCodes: parsed.recalledCodes,
    createdAt: Date.now(),
    storyKey: job.storyKey,
  };
  storage.saveSession(shared);

  return {
    ok: true,
    displayName: job.displayName,
    remainingCount,
    recalledCodes: parsed.recalledCodes,
  };
}

export function consumePendingPlotPlan(
  storage: TavernStorage,
  storyKey: string,
): PendingPlotPlan | null {
  const config = storage.getConfig();
  if (!isPlotPlannerEffectivelyEnabled(config)) return null;
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const plan = shared.pendingPlotPlan;
  if (!plan) return null;
  shared.pendingPlotPlan = undefined;
  storage.saveSession(shared);

  if (Date.now() - plan.createdAt > PLOT_PLAN_TTL_MS) return null;
  if (plan.storyKey && plan.storyKey !== storyKey) return null;
  return plan;
}

export function getTableDatabaseStatusSnapshot(
  storage: TavernStorage,
  options: { skipDiskIfDisabled?: boolean } = {},
) {
  const config = storage.getConfig();
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  const plotCfg = resolvePlotPlannerConfig(config.plotPlanner);
  const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
  const secrets = storage.getAnalyzerSecrets();
  const activeCard = config.activeCardId ? storage.getCard(config.activeCardId) : null;
  const activeSlot = activeCard ? config.activeChatSlots?.[activeCard.id] || 'default' : 'default';
  const storyKey = activeCard ? resolveStoryKey(activeCard.id, activeSlot) : '';
  const skipDisk = Boolean(options.skipDiskIfDisabled && !dbCfg.enabled);
  const state =
    !skipDisk && storyKey && activeCard
      ? (storage.getStoryTableDatabase(storyKey) ??
        createStoryTableDatabaseState(
          storyKey,
          activeCard.id,
          resolveEffectiveTableTemplate(dbCfg.customTemplateJson),
          dbCfg.customTemplateName || undefined,
        ))
      : null;

  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const now = Date.now();
  const pendingTableDbJobs = (shared.pendingAnalyzerQueue ?? []).filter(
    (j) => now - j.createdAt <= JOB_TTL_MS && j.kind === 'table_db' && (!storyKey || j.storyKey === storyKey),
  ).length;

  const snapshotOrdinals = state
    ? Object.keys(state.floorSnapshots)
        .map((k) => Number(k))
        .filter(Number.isFinite)
        .sort((a, b) => b - a)
    : [];

  return {
    config: dbCfg,
    plotPlanner: plotCfg,
    plotPlannerEffectivelyActive: isPlotPlannerEffectivelyEnabled(config),
    directorMode: config.directorMode !== false,
    sharedExecutor: analyzerCfg.executor,
    sharedSubagentModel: analyzerCfg.subagentModel,
    sharedExternalApi: analyzerCfg.externalApi,
    hasExternalApiKey: Boolean(secrets.externalApiKey),
    storyKey,
    templateName: state?.templateName || dbCfg.customTemplateName || '默认 8 表记忆模板',
    effectiveBoundaryOrdinal: getEffectiveDbBoundaryOrdinal(state),
    hasDataRows: hasAnyDbDataRows(state),
    sheets: state ? getOrderedSheets(state) : [],
    lastProcessedOrdinalBySheet: state?.lastProcessedOrdinalBySheet ?? {},
    lockedRowsBySheet: state?.lockedRowsBySheet ?? {},
    snapshotOrdinals,
    logs: state?.logs ?? [],
    pendingTableDbJobs,
  };
}
