import type { AnalyzerPresetConfig, AnalyzerTaskConfig } from './analyzer-config.js';

export interface ScheduledAnalyzerTask {
  taskKey: string; // 'startup' | `task_${id}`
  config: AnalyzerTaskConfig;
  displayName: string;
  triggeredPosition: number;
  sourceOrdinal: number;
  idempotencyKey: string;
  source: 'auto' | 'manual';
}

export function taskPositions(task: AnalyzerTaskConfig | null | undefined): number[] {
  if (!task || !task.enabled || task.manualOnly) return [];
  return task.cyclePositions.filter((n) => Number.isFinite(n) && n > 0);
}

export function startupPositions(startupTask: AnalyzerTaskConfig | null | undefined): number[] {
  if (!startupTask || !startupTask.enabled) return [];
  return startupTask.cyclePositions.length > 0 ? startupTask.cyclePositions : [1];
}

export function computeCycleLength(
  startupTask: AnalyzerTaskConfig | null | undefined,
  tasks: AnalyzerTaskConfig[],
): number {
  let max = 0;
  for (const pos of startupPositions(startupTask)) {
    if (pos > max) max = pos;
  }
  for (const task of tasks) {
    for (const pos of taskPositions(task)) {
      if (pos > max) max = pos;
    }
  }
  return max;
}

/**
 * 1-based cyclic position matching SillyTavern RUBY formula:
 * `((aiOrdinal - 1) % cycleLength) + 1`.
 */
export function computeCyclePosition(aiOrdinal: number, cycleLen: number): number {
  if (cycleLen <= 0 || aiOrdinal <= 0) return 0;
  return ((aiOrdinal - 1) % cycleLen) + 1;
}

export function collectTasksAtPosition(
  startupTask: AnalyzerTaskConfig | null | undefined,
  tasks: AnalyzerTaskConfig[],
  position: number,
  sourceOrdinal: number,
  cycleLen: number,
): ScheduledAnalyzerTask[] {
  const result: ScheduledAnalyzerTask[] = [];
  if (position <= 0 || cycleLen <= 0) return result;
  const cycleRound = Math.ceil(sourceOrdinal / cycleLen);

  if (startupTask?.enabled && startupPositions(startupTask).includes(position)) {
    result.push({
      taskKey: 'startup',
      config: startupTask,
      displayName: startupTask.displayName || '开局分析',
      triggeredPosition: position,
      sourceOrdinal,
      idempotencyKey: `${cycleRound}_${position}_startup`,
      source: 'auto',
    });
  }

  for (const task of tasks) {
    if (!task.enabled || task.manualOnly) continue;
    if (taskPositions(task).includes(position)) {
      const taskKey = `task_${task.id}`;
      result.push({
        taskKey,
        config: task,
        displayName: task.displayName || `任务#${task.id}`,
        triggeredPosition: position,
        sourceOrdinal,
        idempotencyKey: `${cycleRound}_${position}_${taskKey}`,
        source: 'auto',
      });
    }
  }

  return result;
}

/**
 * Collects all due tasks across missed/new ordinals `(baselineOrdinal + 1 .. currentOrdinal)`
 * while honoring idempotency keys so re-evaluating the same ordinal never double-fires.
 */
export function collectDueTasks(params: {
  preset: AnalyzerPresetConfig;
  baselineOrdinal: number;
  currentOrdinal: number;
  triggeredKeys: ReadonlySet<string>;
}): { cycleLength: number; due: ScheduledAnalyzerTask[] } {
  const { preset, baselineOrdinal, currentOrdinal, triggeredKeys } = params;
  const cycleLen = computeCycleLength(preset.startupTask, preset.tasks);
  if (cycleLen <= 0 || currentOrdinal <= baselineOrdinal) {
    return { cycleLength: cycleLen, due: [] };
  }

  const from = Math.max(1, baselineOrdinal + 1);
  const due: ScheduledAnalyzerTask[] = [];
  const seen = new Set<string>(triggeredKeys);

  for (let ord = from; ord <= currentOrdinal; ord++) {
    const pos = computeCyclePosition(ord, cycleLen);
    const atPos = collectTasksAtPosition(preset.startupTask, preset.tasks, pos, ord, cycleLen);
    for (const item of atPos) {
      if (seen.has(item.idempotencyKey)) continue;
      seen.add(item.idempotencyKey);
      due.push(item);
    }
  }

  return { cycleLength: cycleLen, due };
}

export interface KeywordScanVerdict {
  run: boolean;
  keywords: string[];
  matched: string[];
}

/**
 * Case-insensitive keyword scan executed on raw incremental text
 * before summary replacement, tag filtering, or character truncation.
 */
export function checkKeywordScan(
  task: AnalyzerTaskConfig,
  rawScanText: string,
): KeywordScanVerdict {
  if (!task.keywordScanEnabled) {
    return { run: true, keywords: [], matched: [] };
  }
  const keywords = task.keywordScanKeywords.map((k) => k.trim()).filter(Boolean);
  if (keywords.length === 0) {
    return { run: true, keywords: [], matched: [] };
  }
  const haystack = rawScanText.toLowerCase();
  const matched = keywords.filter((kw) => haystack.includes(kw.toLowerCase()));
  return { run: matched.length > 0, keywords, matched };
}

export function resolveTaskBySpec(
  preset: AnalyzerPresetConfig,
  spec: string,
): { taskKey: string; config: AnalyzerTaskConfig } | null {
  const s = spec.trim();
  if (!s) return null;
  if (s === 'startup' || s === '0' || (preset.startupTask.displayName && s === preset.startupTask.displayName)) {
    return { taskKey: 'startup', config: preset.startupTask };
  }
  if (/^\d+$/.test(s)) {
    const num = Number.parseInt(s, 10);
    const found = preset.tasks.find((t) => t.id === num);
    return found ? { taskKey: `task_${found.id}`, config: found } : null;
  }
  const exact =
    preset.tasks.find((t) => t.displayName === s) ??
    preset.tasks.find((t) => t.promptKey === s) ??
    preset.tasks.find((t) => t.outputKey === s) ??
    preset.tasks.find((t) => t.keywordScanKeywords.includes(s)) ??
    preset.tasks.find((t) => t.displayName.includes(s));
  return exact ? { taskKey: `task_${exact.id}`, config: exact } : null;
}

export function listAllEnabledTasks(
  preset: AnalyzerPresetConfig,
): Array<{ taskKey: string; config: AnalyzerTaskConfig }> {
  const list: Array<{ taskKey: string; config: AnalyzerTaskConfig }> = [];
  if (preset.startupTask.enabled) {
    list.push({ taskKey: 'startup', config: preset.startupTask });
  }
  for (const t of preset.tasks) {
    if (t.enabled) list.push({ taskKey: `task_${t.id}`, config: t });
  }
  return list;
}
