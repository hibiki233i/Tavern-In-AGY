import type { CharacterCard } from './types.js';

export interface AnalyzerReferenceItem {
  entryKey: string;
  varName: string;
  label: string;
}

export interface AnalyzerTaskConfig {
  id: number;
  enabled: boolean;
  manualOnly: boolean;
  displayName: string;
  cyclePositions: number[];
  promptKey: string;
  outputKey: string;
  extraKeys: string;
  outputVarName: string;
  enableJailbreak: boolean;
  outputConstant: boolean;
  outputDisable: boolean;
  selective: boolean;
  selectiveKeysEnabled: boolean;
  selectiveKeys: string[];
  noRecursion: boolean;
  position: number;
  depth: number;
  order: number;
  useReferences: string[];
  useOutputs: string[];
  keywordScanEnabled: boolean;
  keywordScanKeywords: string[];
  readTagMode: '' | 'include' | 'exclude';
  readTagList: string[];
  readChatVars: boolean;
}

export interface AnalyzerPresetConfig {
  id: string;
  name: string;
  description: string;
  referencePool: AnalyzerReferenceItem[];
  startupTask: AnalyzerTaskConfig;
  tasks: AnalyzerTaskConfig[];
}

export interface AnalyzerFramingItem {
  id: string;
  enabled: boolean;
  position: 'beforeUser' | 'afterUser' | 'tail';
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AnalyzerGenParams {
  enabled?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  max_tokens?: number;
  reasoning_effort?: 'low' | 'medium' | 'high';
}

export interface NormalizedCardAnalyzerConfig {
  charName: string;
  customContentTags: string[];
  summaryProvider: '' | 'littlewhitebox' | 'shujuku' | 'yuzuki' | 'baibaibook';
  unlimitedInputChars: boolean;
  presets: AnalyzerPresetConfig[];
  activePresetId: string;
  framingItems: AnalyzerFramingItem[];
  gen: AnalyzerGenParams;
}

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((x) => String(x ?? '').trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    return val
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function asPositiveIntArray(val: unknown): number[] {
  if (!Array.isArray(val)) return [];
  const out: number[] = [];
  for (const item of val) {
    const n = Math.floor(Number(item));
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

export function sanitizeAnalyzerGenParams(raw: unknown): AnalyzerGenParams {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: AnalyzerGenParams = {};
  const clampNum = (key: keyof AnalyzerGenParams, min: number, max: number, exclusiveMin = false) => {
    const n = Number(src[key]);
    if (!Number.isFinite(n)) return;
    if (n < min || n > max) return;
    if (exclusiveMin && n <= min) return;
    (out as Record<string, unknown>)[key] = n;
  };
  clampNum('temperature', 0, 2);
  clampNum('top_p', 0, 1, true);
  clampNum('top_k', 1, 1000);
  clampNum('presence_penalty', -2, 2);
  clampNum('frequency_penalty', -2, 2);
  const mt = Number(src.max_tokens);
  if (Number.isFinite(mt) && mt >= 1) out.max_tokens = Math.round(mt);
  const re = String(src.reasoning_effort ?? '');
  if (re === 'low' || re === 'medium' || re === 'high') out.reasoning_effort = re;
  if (src.enabled === true) out.enabled = true;
  return out;
}

function normalizeTask(raw: unknown, fallbackId: number, isStartup = false): AnalyzerTaskConfig {
  const t = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const idNum = Number(t.id);
  const id = Number.isFinite(idNum) && idNum >= 0 ? Math.floor(idNum) : fallbackId;

  let cyclePositions = asPositiveIntArray(t.cyclePositions);
  if (cyclePositions.length === 0) {
    if (isStartup) {
      cyclePositions = asPositiveIntArray(t.triggerFloors);
      if (cyclePositions.length === 0) cyclePositions = [1, 2];
    } else {
      const single = Math.floor(Number(t.cyclePosition ?? t.triggerFloor ?? 0));
      if (Number.isFinite(single) && single > 0) cyclePositions = [single];
    }
  }

  const rawPos = Number(t.position);
  const position = Number.isFinite(rawPos) ? rawPos : isStartup ? 0 : 0;
  const rawDepth = Number(t.depth);
  const depth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 4;
  const rawOrder = Number(t.order);
  const order = Number.isFinite(rawOrder) ? rawOrder : 100;
  const readTagMode =
    t.readTagMode === 'include' || t.readTagMode === 'exclude' ? t.readTagMode : '';

  return {
    id,
    enabled: Boolean(t.enabled),
    manualOnly: Boolean(t.manualOnly),
    displayName: String(t.displayName ?? '').trim() || (isStartup ? '开局分析' : `任务#${id}`),
    cyclePositions,
    promptKey: String(t.promptKey ?? '').trim(),
    outputKey: String(t.outputKey ?? '').trim(),
    extraKeys: typeof t.extraKeys === 'string'
      ? t.extraKeys.trim()
      : asStringArray(t.extraKeys).join(', '),
    outputVarName:
      String(t.outputVarName ?? '').trim() || (isStartup ? 'startupOutput' : `task_${id}_Output`),
    enableJailbreak: t.enableJailbreak !== false,
    outputConstant: Boolean(t.outputConstant),
    outputDisable: Boolean(t.outputDisable),
    selective: Boolean(t.selective),
    // Parity: only emit secondary filter keys when explicitly enabled on the task.
    selectiveKeysEnabled: Boolean(t.selectiveKeysEnabled),
    selectiveKeys: asStringArray(t.selectiveKeys),
    noRecursion: Boolean(t.noRecursion),
    position,
    depth,
    order,
    useReferences: asStringArray(t.useReferences),
    useOutputs: asStringArray(t.useOutputs),
    keywordScanEnabled: Boolean(t.keywordScanEnabled),
    keywordScanKeywords: asStringArray(t.keywordScanKeywords),
    readTagMode,
    readTagList: asStringArray(t.readTagList),
    readChatVars: Boolean(t.readChatVars),
  };
}

function normalizeReferencePool(raw: unknown): AnalyzerReferenceItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AnalyzerReferenceItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const entryKey = String(r.entryKey ?? '').trim();
    const varName = String(r.varName ?? '').trim();
    if (!entryKey || !varName || seen.has(varName)) continue;
    seen.add(varName);
    out.push({
      entryKey,
      varName,
      label: String(r.label ?? '').trim() || entryKey,
    });
  }
  return out;
}

function normalizePreset(raw: unknown, idx: number): AnalyzerPresetConfig {
  const p = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const tasksRaw = Array.isArray(p.tasks) ? p.tasks : [];
  const tasks = tasksRaw.map((item, i) => normalizeTask(item, i + 1, false));
  const startupTask = normalizeTask(p.startupTask, 0, true);
  return {
    id: String(p.id ?? '').trim() || (idx === 0 ? 'default' : `preset_${idx + 1}`),
    name: String(p.name ?? '').trim() || (idx === 0 ? '默认方案' : `方案 ${idx + 1}`),
    description: String(p.description ?? '').trim(),
    referencePool: normalizeReferencePool(p.referencePool),
    startupTask,
    tasks,
  };
}

function normalizeFramingItems(rawJailbreak: unknown): AnalyzerFramingItem[] {
  if (!rawJailbreak || typeof rawJailbreak !== 'object') return [];
  const obj = rawJailbreak as Record<string, unknown>;
  if (!Array.isArray(obj.items)) return [];
  const out: AnalyzerFramingItem[] = [];
  for (let i = 0; i < obj.items.length; i++) {
    const item = obj.items[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const content = String(rec.content ?? '');
    if (!content.trim()) continue;
    const pos =
      rec.position === 'afterUser' || rec.position === 'tail' ? rec.position : 'beforeUser';
    const role =
      rec.role === 'user' || rec.role === 'assistant' ? rec.role : 'system';
    out.push({
      id: String(rec.id ?? `framing_${i}`),
      enabled: rec.enabled !== false,
      position: pos,
      role,
      content,
    });
  }
  return out;
}

/**
 * Clean-room normalizer supporting v1 (top-level tasks), v2 (triggerFloor presets),
 * and v3 (cyclePositions presets) card-embedded analyzer configurations.
 */
export function normalizeAnalyzerConfigData(raw: unknown): NormalizedCardAnalyzerConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;

  let presets: AnalyzerPresetConfig[];
  if (Array.isArray(data.presets) && data.presets.length > 0) {
    presets = data.presets.map((p, idx) => normalizePreset(p, idx));
  } else if (Array.isArray(data.tasks) || data.startupTask || Array.isArray(data.referencePool)) {
    // Legacy v1 single-preset layout
    presets = [
      normalizePreset(
        {
          id: 'default',
          name: '默认方案',
          referencePool: data.referencePool,
          startupTask: data.startupTask,
          tasks: data.tasks,
        },
        0,
      ),
    ];
  } else {
    return null;
  }

  const hasAnyTask = presets.some(
    (p) => p.startupTask.enabled || p.tasks.some((t) => t.enabled || t.promptKey),
  );
  if (!hasAnyTask) return null;

  const requestedActive = String(data.activePresetId ?? '').trim();
  const activePresetId = presets.some((p) => p.id === requestedActive)
    ? requestedActive
    : presets[0].id;

  const rawProvider = String(data.summaryProvider ?? '').trim();
  const summaryProvider =
    rawProvider === 'littlewhitebox' ||
    rawProvider === 'shujuku' ||
    rawProvider === 'yuzuki' ||
    rawProvider === 'baibaibook'
      ? rawProvider
      : '';

  return {
    charName: String(data.charName ?? '').trim(),
    customContentTags: asStringArray(data.customContentTags),
    summaryProvider,
    unlimitedInputChars: data.unlimitedInputChars === true,
    presets,
    activePresetId,
    framingItems: normalizeFramingItems(data.jailbreak),
    gen: sanitizeAnalyzerGenParams(data.gen),
  };
}

/**
 * Extracts normalized periodic-analyzer config from a CharacterCard's customExtensions.
 */
export function extractCardAnalyzerConfig(
  card: CharacterCard | null | undefined,
): NormalizedCardAnalyzerConfig | null {
  if (!card?.customExtensions || typeof card.customExtensions !== 'object') return null;
  const raw =
    card.customExtensions.RubyAnalyzer ??
    card.customExtensions.rubyAnalyzer ??
    card.customExtensions.periodicAnalyzer;
  return normalizeAnalyzerConfigData(raw);
}

export function resolveActiveAnalyzerPreset(
  cfg: NormalizedCardAnalyzerConfig,
  overridePresetId?: string,
): AnalyzerPresetConfig {
  const wanted = (overridePresetId || '').trim();
  if (wanted) {
    const found = cfg.presets.find((p) => p.id === wanted || p.name === wanted);
    if (found) return found;
  }
  return cfg.presets.find((p) => p.id === cfg.activePresetId) ?? cfg.presets[0];
}
