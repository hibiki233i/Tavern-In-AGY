import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readUserPersonas } from './user-personas.js';
import {
  createDefaultConfig,
  createDefaultState,
  type CharacterCard,
  type ImBridgeRuntimeState,
  type ImBridgeSecrets,
  type Lorebook,
  type PendingForkContext,
  type PeriodicAnalyzerSecrets,
  type Preset,
  type RegexScript,
  type SessionRuntime,
  type SessionSnapshot,
  type TavernConfig,
  type TavernHelperScript,
} from './types.js';
import type { StoryAnalyzerState } from './analyzer-engine.js';
import type { StoryTableDatabaseState } from './table-db-types.js';

const RUNTIME_DATA_DIR_POINTER = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'tavern-in-agy',
  '.runtime-data-dir',
);

export function resolveDataDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.TAVERN_DATA_DIR) return path.resolve(process.env.TAVERN_DATA_DIR);
  if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA);
  if (!process.env.VITEST && fs.existsSync(RUNTIME_DATA_DIR_POINTER)) {
    try {
      const pointed = fs.readFileSync(RUNTIME_DATA_DIR_POINTER, 'utf8').trim();
      if (pointed && fs.existsSync(pointed)) {
        return path.resolve(pointed);
      }
    } catch {
      // ignore pointer read errors
    }
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'tavern-in-agy', 'data');
}

/**
 * Publishes the active plugin data directory path so detached plugin sidecars
 * (which do not always inherit PLUGIN_DATA) resolve the exact same store as MCP & hooks.
 */
export function publishRuntimeDataDirPointer(dataDir: string): void {
  if (process.env.VITEST) return;
  if (!process.env.TAVERN_DATA_DIR && !process.env.PLUGIN_DATA) return;
  try {
    ensureDir(path.dirname(RUNTIME_DATA_DIR_POINTER));
    const resolved = path.resolve(dataDir);
    if (fs.existsSync(RUNTIME_DATA_DIR_POINTER)) {
      const existing = fs.readFileSync(RUNTIME_DATA_DIR_POINTER, 'utf8').trim();
      if (existing === resolved) return;
    }
    const tmp = `${RUNTIME_DATA_DIR_POINTER}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, resolved + '\n', 'utf8');
    renameWithRetry(tmp, RUNTIME_DATA_DIR_POINTER);
  } catch {
    // non-fatal best-effort hint for sidecar discovery
  }
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin for environments without SharedArrayBuffer
    }
  }
}

/**
 * Windows-safe atomic rename with brief retry backoff on transient EPERM/EACCES/EBUSY
 * caused by concurrent MCP/hook processes or antivirus/indexer locks, plus guaranteed `.tmp` cleanup.
 */
export function renameWithRetry(tmpPath: string, filePath: string, maxAttempts = 6): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        sleepSync(12 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup failure
  }
  throw lastErr;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameWithRetry(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < 3 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || err instanceof SyntaxError)) {
        sleepSync(10 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

export class TavernStorage {
  readonly rootDir: string;
  private readonly jsonCache = new Map<string, { mtimeMs: number; size: number; data: unknown }>();

  constructor(dataDir?: string) {
    this.rootDir = resolveDataDir(dataDir);
    ensureDir(this.rootDir);
  }

  private subPath(...parts: string[]): string {
    return path.join(this.rootDir, ...parts);
  }

  /**
   * Stat-validated in-memory JSON cache: avoids re-reading & re-parsing large card/preset
   * JSON files on every UI poll while automatically invalidating whenever mtimeMs or size changes.
   */
  private readJsonCached<T>(filePath: string): T | null {
    try {
      const st = fs.statSync(filePath);
      const hit = this.jsonCache.get(filePath);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        return hit.data as T;
      }
      const parsed = readJsonSafe<T>(filePath);
      if (parsed !== null) {
        this.jsonCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
      } else {
        this.jsonCache.delete(filePath);
      }
      return parsed;
    } catch {
      this.jsonCache.delete(filePath);
      return null;
    }
  }

  private invalidateCache(filePath: string): void {
    this.jsonCache.delete(filePath);
  }

  // --- Config ---
  getConfig(): TavernConfig {
    const saved = readJsonSafe<Partial<TavernConfig>>(this.subPath('config.json'));
    return { ...createDefaultConfig(), ...(saved ?? {}) };
  }

  saveConfig(patch: Partial<TavernConfig>): TavernConfig {
    const merged = { ...this.getConfig(), ...patch };
    if (merged.userPersonas && !patch.userPersonas && (patch.userName !== undefined || patch.userPersona !== undefined)) {
      // A legacy caller updated only the scalar projection; keep its selected profile in sync.
      merged.userPersonas = readUserPersonas(merged);
    }
    writeJsonAtomic(this.subPath('config.json'), merged);
    return merged;
  }

  // --- Global Regex Scripts ---
  getGlobalRegexScripts(): RegexScript[] {
    const scripts = this.readJsonCached<RegexScript[]>(this.subPath('global-regex.json'));
    return Array.isArray(scripts) ? [...scripts] : [];
  }

  saveGlobalRegexScripts(scripts: RegexScript[]): void {
    const filePath = this.subPath('global-regex.json');
    try {
      writeJsonAtomic(filePath, scripts);
    } finally {
      this.invalidateCache(filePath);
    }
  }

  // --- Global TavernHelper Scripts ---
  getGlobalHelperScripts(): TavernHelperScript[] {
    const scripts = this.readJsonCached<TavernHelperScript[]>(this.subPath('global-helper-scripts.json'));
    return Array.isArray(scripts) ? [...scripts] : [];
  }

  saveGlobalHelperScripts(scripts: TavernHelperScript[]): void {
    const filePath = this.subPath('global-helper-scripts.json');
    try {
      writeJsonAtomic(filePath, scripts);
    } finally {
      this.invalidateCache(filePath);
    }
  }

  // --- Character Cards ---
  listCards(): CharacterCard[] {
    return this.listCollection<CharacterCard>('cards');
  }

  getCard(id: string): CharacterCard | null {
    return this.readJsonCached<CharacterCard>(this.subPath('cards', `${safeId(id)}.json`));
  }

  saveCard(card: CharacterCard): CharacterCard {
    const p = this.subPath('cards', `${safeId(card.id)}.json`);
    try {
      writeJsonAtomic(p, card);
    } finally {
      this.invalidateCache(p);
    }
    return card;
  }

  deleteCard(id: string): boolean {
    const p = this.subPath('cards', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
    const cfg = this.getConfig();
    if (cfg.activeCardId === id) {
      this.saveConfig({ activeCardId: null });
    }
    return true;
  }

  // --- Presets ---
  listPresets(): Preset[] {
    return this.listCollection<Preset>('presets');
  }

  getPreset(id: string): Preset | null {
    return this.readJsonCached<Preset>(this.subPath('presets', `${safeId(id)}.json`));
  }

  savePreset(preset: Preset): Preset {
    const p = this.subPath('presets', `${safeId(preset.id)}.json`);
    try {
      writeJsonAtomic(p, preset);
    } finally {
      this.invalidateCache(p);
    }
    return preset;
  }

  deletePreset(id: string): boolean {
    const p = this.subPath('presets', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
    const cfg = this.getConfig();
    if (cfg.activePresetId === id) {
      this.saveConfig({ activePresetId: null });
    }
    return true;
  }

  // --- Lorebooks ---
  listLorebooks(): Lorebook[] {
    return this.listCollection<Lorebook>('lorebooks');
  }

  getLorebook(id: string): Lorebook | null {
    return this.readJsonCached<Lorebook>(this.subPath('lorebooks', `${safeId(id)}.json`));
  }

  saveLorebook(book: Lorebook): Lorebook {
    const p = this.subPath('lorebooks', `${safeId(book.id)}.json`);
    try {
      writeJsonAtomic(p, book);
    } finally {
      this.invalidateCache(p);
    }
    return book;
  }

  deleteLorebook(id: string): boolean {
    const p = this.subPath('lorebooks', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
    const cfg = this.getConfig();
    if (cfg.activeLorebookIds.includes(id)) {
      this.saveConfig({
        activeLorebookIds: cfg.activeLorebookIds.filter((x) => x !== id),
      });
    }
    return true;
  }

  // --- Session Runtime ---
  getSession(conversationId: string): SessionRuntime {
    const p = this.subPath('sessions', `${safeId(conversationId)}.json`);
    const existing = readJsonSafe<SessionRuntime>(p);
    if (existing) {
      return {
        ...existing,
        statData: existing.statData ?? {},
        state: { ...createDefaultState(), ...(existing.state ?? {}) },
      };
    }
    return {
      conversationId,
      turnCount: 0,
      lastUserInputHash: '',
      injectedLorebookTurns: {},
      lastStateInjectedHash: '',
      lastPostHistoryTurn: 0,
      recentMessages: [],
      variables: {},
      statData: {},
      state: createDefaultState(),
      latestOptions: [],
    };
  }

  saveSession(session: SessionRuntime): SessionRuntime {
    writeJsonAtomic(
      this.subPath('sessions', `${safeId(session.conversationId)}.json`),
      session,
    );
    return session;
  }

  // --- Snapshots ---
  listSnapshots(): SessionSnapshot[] {
    return this.listCollection<SessionSnapshot>('snapshots');
  }

  saveSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
    writeJsonAtomic(this.subPath('snapshots', `${safeId(snapshot.id)}.json`), snapshot);
    return snapshot;
  }

  // --- Pending Branch Fork (consumed once on next SessionStart) ---
  setPendingFork(fork: PendingForkContext): void {
    writeJsonAtomic(this.subPath('pending-fork.json'), fork);
  }

  peekPendingFork(): PendingForkContext | null {
    return readJsonSafe<PendingForkContext>(this.subPath('pending-fork.json'));
  }

  consumePendingFork(): PendingForkContext | null {
    const p = this.subPath('pending-fork.json');
    const data = readJsonSafe<PendingForkContext>(p);
    if (data && fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    return data;
  }

  // --- External IM Secrets (isolated from config.json & UI bootstrap payloads) ---
  getImSecrets(): ImBridgeSecrets {
    const saved = readJsonSafe<ImBridgeSecrets>(this.subPath('im-secrets.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  saveImSecrets(patch: Partial<ImBridgeSecrets>): ImBridgeSecrets {
    const current = this.getImSecrets();
    const merged: ImBridgeSecrets = { ...current };
    if ('telegramBotToken' in patch) {
      const v = (patch.telegramBotToken ?? '').trim();
      if (v) merged.telegramBotToken = v;
      else delete merged.telegramBotToken;
    }
    if ('feishuAppSecret' in patch) {
      const v = (patch.feishuAppSecret ?? '').trim();
      if (v) merged.feishuAppSecret = v;
      else delete merged.feishuAppSecret;
    }
    if ('discordBotToken' in patch) {
      const v = (patch.discordBotToken ?? '').trim();
      if (v) merged.discordBotToken = v;
      else delete merged.discordBotToken;
    }
    if ('matrixAccessToken' in patch) {
      const v = (patch.matrixAccessToken ?? '').trim();
      if (v) merged.matrixAccessToken = v;
      else delete merged.matrixAccessToken;
    }
    const target = this.subPath('im-secrets.json');
    writeJsonAtomic(target, merged);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // chmod is best-effort on Windows
    }
    return merged;
  }

  // --- External IM Runtime State (heartbeats, dedupe, queue, delivery receipts) ---
  getImRuntime(): ImBridgeRuntimeState {
    const saved = readJsonSafe<ImBridgeRuntimeState>(this.subPath('im-runtime.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  updateImRuntime(
    updater: (current: ImBridgeRuntimeState) => ImBridgeRuntimeState,
  ): ImBridgeRuntimeState {
    const next = updater(this.getImRuntime());
    writeJsonAtomic(this.subPath('im-runtime.json'), next);
    return next;
  }

  // --- Periodic Analyzer Secrets (isolated from config.json & UI bootstrap payloads) ---
  getAnalyzerSecrets(): PeriodicAnalyzerSecrets {
    const saved = readJsonSafe<PeriodicAnalyzerSecrets>(this.subPath('analyzer-secrets.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  saveAnalyzerSecrets(patch: Partial<PeriodicAnalyzerSecrets>): PeriodicAnalyzerSecrets {
    const current = this.getAnalyzerSecrets();
    const merged: PeriodicAnalyzerSecrets = { ...current };
    if ('externalApiKey' in patch) {
      const v = (patch.externalApiKey ?? '').trim();
      if (v) merged.externalApiKey = v;
      else delete merged.externalApiKey;
    }
    const target = this.subPath('analyzer-secrets.json');
    writeJsonAtomic(target, merged);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // chmod is best-effort on Windows
    }
    return merged;
  }

  // --- Per-Playthrough Dynamic Analysis Lorebook (`chat-lorebooks/<storyKey>.json`) ---
  getChatAnalysisLorebook(storyKey: string): Lorebook | null {
    return this.readJsonCached<Lorebook>(this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`));
  }

  saveChatAnalysisLorebook(storyKey: string, lorebook: Lorebook): Lorebook {
    const p = this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, lorebook);
    } finally {
      this.invalidateCache(p);
    }
    return lorebook;
  }

  deleteChatAnalysisLorebook(storyKey: string): void {
    const p = this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  // --- Per-Playthrough Analyzer Bookmarks, Snapshots & Logs (`analyzer-state/<storyKey>.json`) ---
  getStoryAnalyzerState(storyKey: string): StoryAnalyzerState | null {
    return this.readJsonCached<StoryAnalyzerState>(
      this.subPath('analyzer-state', `${safeId(storyKey)}.json`),
    );
  }

  saveStoryAnalyzerState(storyKey: string, state: StoryAnalyzerState): StoryAnalyzerState {
    const p = this.subPath('analyzer-state', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, state);
    } finally {
      this.invalidateCache(p);
    }
    return state;
  }

  deleteStoryAnalyzerState(storyKey: string): void {
    const p = this.subPath('analyzer-state', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  // --- Per-Playthrough Structured Memory Database (`table-db/<storyKey>.json`) ---
  getStoryTableDatabase(storyKey: string): StoryTableDatabaseState | null {
    return this.readJsonCached<StoryTableDatabaseState>(
      this.subPath('table-db', `${safeId(storyKey)}.json`),
    );
  }

  saveStoryTableDatabase(
    storyKey: string,
    state: StoryTableDatabaseState,
  ): StoryTableDatabaseState {
    const p = this.subPath('table-db', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, state);
    } finally {
      this.invalidateCache(p);
    }
    return state;
  }

  deleteStoryTableDatabase(storyKey: string): void {
    const p = this.subPath('table-db', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  private listCollection<T>(folder: string): T[] {
    const dir = this.subPath(folder);
    if (!fs.existsSync(dir)) return [];
    const results: T[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const item = this.readJsonCached<T>(path.join(dir, file));
      if (item) results.push(item);
    }
    return results;
  }
}
