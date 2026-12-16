import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ChatSlotSummary, MemoryPluginConfig, RegexScript, StoryTurn } from './types.js';
import { applyRegexScripts } from './regex-engine.js';
import { renameWithRetry } from './storage.js';
import { splitMvuNarrative } from './mvu-engine.js';
import {
  buildFallbackSummary,
  extractMemorySummary,
  resolveMemoryPluginConfig,
  splitTurnsByRecentFloors,
  stripMemorySummaryTags,
} from './memory-engine.js';

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

export function storyTurnText(cleanedText: string, displayText?: string) {
  const memory = extractMemorySummary(cleanedText);
  return {
    narrative: memory.strippedText,
    displayNarrative: displayText === undefined || memory.matchedTag !== 'memory_summary'
      ? displayText
      : stripMemorySummaryTags(displayText),
    memorySummary: memory.summary || undefined,
  };
}

export function resolveStoryKey(cardId: string, slotId?: string): string {
  const base = cardId || 'default';
  if (!slotId || slotId === 'default') return base;
  return `${base}__slot_${slotId}`;
}

export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.1 + other / 3.8);
}

export interface ResumeBudgetOptions {
  /** Max estimated context tokens for resumed history (default: 150_000). */
  maxContextTokens?: number;
  /** Hard UTF-8 byte safety ceiling for resumed history (default: 480_000). */
  maxContextBytes?: number;
  /** Optional explicit turn cap; 0 or omitted means unlimited (bounded only by context budget). */
  maxTurns?: number;
  /** Optional memory plugin config; when enabled, only recentFullFloors are sent in full prose and earlier turns are condensed to memorySummary. */
  memoryPlugin?: Partial<MemoryPluginConfig>;
  /** Effective TableDB takeover flag (true only when memoryPlugin.longTermMode === 'table_db_takeover' AND tableDatabase.enabled === true) */
  tableDbTakeoverActive?: boolean;
  /** Highest AI ordinal already consolidated into TableDB (opening greeting = 1 when present) */
  tableDbCoveredOrdinal?: number;
  /** Whether the active story has a non-empty opening greeting (#0 counted as ordinal 1) */
  hasOpeningGreeting?: boolean;
}

// Keep at most one recently-read archive's snapshots; large archives use the uncached path.
const SNAPSHOT_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_CACHE_TTL_MS = 10_000;

export class StoryLogStore {
  private readonly storiesDir: string;
  private snapshotCache?: {
    revision: string;
    snapshots: Map<string, StoryTurn['statData']>;
    timer: ReturnType<typeof setTimeout>;
  };

  constructor(dataDir: string) {
    this.storiesDir = path.join(dataDir, 'stories');
    if (!fs.existsSync(this.storiesDir)) {
      fs.mkdirSync(this.storiesDir, { recursive: true });
    }
  }

  private filePath(storyKey: string): string {
    return path.join(this.storiesDir, `${safeKey(storyKey)}.jsonl`);
  }

  getFileRevision(storyKey: string): { revision: string; exists: boolean; size: number } | null {
    try {
      const stat = fs.statSync(this.filePath(storyKey), { bigint: true });
      return {
        revision: JSON.stringify([storyKey, ...[stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String)]),
        exists: true,
        size: Number(stat.size),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      return { revision: JSON.stringify([storyKey, 'missing']), exists: false, size: 0 };
    }
  }

  /**
   * Lists all playthrough chat slots for a given card (backward-compatible with legacy `<cardId>.jsonl` as `'default'`).
   */
  listSlots(cardId: string, activeSlotId = 'default'): ChatSlotSummary[] {
    const safeCard = safeKey(cardId || 'default');
    const prefix = `${safeCard}__slot_`;
    const files = fs.existsSync(this.storiesDir) ? fs.readdirSync(this.storiesDir) : [];

    const slotIds = new Set<string>(['default']);
    if (activeSlotId) {
      // Only surface the active slot when its file actually exists. Registering it blindly would
      // materialise a stale/typo'd id as an empty, undeletable "ghost" playthrough.
      const activePath = this.filePath(resolveStoryKey(cardId, activeSlotId));
      if (fs.existsSync(activePath)) slotIds.add(activeSlotId);
    }

    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const stem = f.slice(0, -6);
      if (stem === safeCard) {
        slotIds.add('default');
      } else if (stem.startsWith(prefix)) {
        slotIds.add(stem.slice(prefix.length));
      }
    }

    const items: ChatSlotSummary[] = [];
    let extraIndex = 2;
    const orderedIds = Array.from(slotIds).sort((a, b) => {
      if (a === 'default') return -1;
      if (b === 'default') return 1;
      return a.localeCompare(b);
    });

    for (const slotId of orderedIds) {
      const storyKey = resolveStoryKey(cardId, slotId);
      const p = this.filePath(storyKey);
      const turns = this.readTurns(storyKey);
      const stat = fs.existsSync(p) ? fs.statSync(p) : null;
      const updatedAt = turns[turns.length - 1]?.createdAt ?? stat?.mtime.toISOString() ?? '';
      const label =
        slotId === 'default'
          ? `存档 1 · ${turns.length}轮`
          : `存档 ${extraIndex++} · ${turns.length}轮`;
      items.push({
        slotId,
        storyKey,
        label,
        turnCount: turns.length,
        updatedAt,
      });
    }

    return items;
  }

  createSlot(cardId: string): { slotId: string; storyKey: string } {
    const slotId = `${Date.now()}`;
    const storyKey = resolveStoryKey(cardId, slotId);
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, '', 'utf8');
    }
    return { slotId, storyKey };
  }

  deleteSlot(storyKey: string): void {
    const p = this.filePath(storyKey);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  }

  readTurns(storyKey: string): StoryTurn[] {
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) return [];
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
    const turns: StoryTurn[] = [];
    for (const line of lines) {
      try {
        turns.push(JSON.parse(line) as StoryTurn);
      } catch {
        // Skip corrupted line defensively
      }
    }
    return turns;
  }

  readSnapshots(storyKey: string, turnIds: string[]): Map<string, StoryTurn['statData']> {
    const stamp = this.getFileRevision(storyKey);
    if (this.snapshotCache && this.snapshotCache.revision !== stamp?.revision) {
      clearTimeout(this.snapshotCache.timer);
      this.snapshotCache = undefined;
    }
    if (!this.snapshotCache) {
      const wanted = new Set(turnIds);
      const snapshots = new Map<string, StoryTurn['statData']>();
      const cacheable = stamp?.exists && stamp.size <= SNAPSHOT_CACHE_MAX_FILE_BYTES;
      for (const turn of this.readTurns(storyKey)) {
        if (cacheable || wanted.has(turn.turnId)) snapshots.set(turn.turnId, turn.statData);
      }
      // Do not publish a cache for a file that changed during the synchronous read.
      if (cacheable && this.getFileRevision(storyKey)?.revision === stamp.revision) {
        const timer = setTimeout(() => { this.snapshotCache = undefined; }, SNAPSHOT_CACHE_TTL_MS);
        timer.unref();
        this.snapshotCache = { revision: stamp.revision, snapshots, timer };
      } else {
        return new Map(turnIds.map(id => [id, snapshots.get(id)]));
      }
    }
    const snapshots = this.snapshotCache.snapshots;
    return new Map(turnIds.map(id => [id, snapshots.get(id)]));
  }

  appendTurn(
    storyKey: string,
    input: Omit<StoryTurn, 'turnId' | 'index' | 'createdAt'>,
  ): StoryTurn {
    const existing = this.readTurns(storyKey);
    const turn: StoryTurn = {
      ...input,
      turnId: `turn-${Date.now()}-${existing.length + 1}`,
      index: existing.length + 1,
      createdAt: new Date().toISOString(),
    };
    const p = this.filePath(storyKey);
    let prefix = '';
    if (fs.existsSync(p)) {
      const stat = fs.statSync(p);
      if (stat.size > 0) {
        const fd = fs.openSync(p, 'r');
        try {
          const buf = Buffer.alloc(1);
          fs.readSync(fd, buf, 0, 1, stat.size - 1);
          if (buf[0] !== 0x0a) prefix = '\n';
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    fs.appendFileSync(p, prefix + JSON.stringify(turn) + '\n', 'utf8');
    return turn;
  }

  /** Verify the version of the active floor before applying an iframe's queued write. */
  checkLatestSnapshot(storyKey: string, expectedTurnId: string | null, next?: Record<string, unknown>): boolean {
    const file = this.filePath(storyKey);
    if (!fs.existsSync(file)) return expectedTurnId === null;
    const bytes = fs.readFileSync(file);
    let end = bytes.length;
    // Preserve everything outside the final JSON object, including corrupt older lines,
    // CRLFs, and any trailing whitespace. Only the final record needs parsing.
    while (end && [0x0a, 0x0d, 0x20, 0x09].includes(bytes[end - 1])) end--;
    if (!end) return expectedTurnId === null;
    const start = bytes.lastIndexOf(0x0a, end - 1) + 1;
    let latest: StoryTurn;
    try {
      latest = JSON.parse(bytes.toString('utf8', start, end));
    } catch {
      return false;
    }
    if (typeof latest?.turnId !== 'string' || latest.turnId !== expectedTurnId) return false;
    if (next !== undefined && (!isDeepStrictEqual(latest.statData, next) || !latest.statDataReplaced)) {
      const updated = Buffer.from(JSON.stringify({ ...latest, statData: next, statDataReplaced: true }));
      this.replaceLogFile(file, Buffer.concat([bytes.subarray(0, start), updated, bytes.subarray(end)]));
    }
    return true;
  }

  editTurn(storyKey: string, turnId: string, narrative: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const { cleanedText, displayText } = splitMvuNarrative(narrative);
      const text = storyTurnText(displayText === undefined ? narrative : cleanedText, displayText);
      target.narrative = text.narrative;
      target.displayNarrative = text.displayNarrative;
      if (text.memorySummary) target.memorySummary = text.memorySummary;
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  editTurnUserMessage(storyKey: string, turnId: string, userMessage: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const cleaned = userMessage.trim();
      if (cleaned) {
        target.userMessage = cleaned;
      } else {
        delete target.userMessage;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  editTurnSummary(storyKey: string, turnId: string, memorySummary: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const cleaned = memorySummary.trim();
      if (cleaned) {
        target.memorySummary = cleaned;
      } else {
        delete target.memorySummary;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  /**
   * Counts non-empty JSONL turn lines by scanning raw UTF-8 bytes directly without JSON.parse.
   */
  countTurns(storyKey: string): number {
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) return 0;
    try {
      const buf = fs.readFileSync(p);
      let count = 0;
      let hasNonWhitespace = false;
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b === 0x0a) {
          if (hasNonWhitespace) count += 1;
          hasNonWhitespace = false;
        } else if (b !== 0x0d && b !== 0x20 && b !== 0x09) {
          hasNonWhitespace = true;
        }
      }
      if (hasNonWhitespace) count += 1;
      return count;
    } catch {
      return 0;
    }
  }

  /**
   * Rolls back the JSONL story log:
   * - inclusive=true: keeps turns up to and including `turnId` (drops everything after)
   * - inclusive=false: deletes `turnId` and everything after (for re-rolling that turn)
   */
  rollbackToTurn(storyKey: string, turnId: string, inclusive: boolean): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const idx = turns.findIndex((t) => t.turnId === turnId);
    if (idx === -1) return turns;
    const kept = inclusive ? turns.slice(0, idx + 1) : turns.slice(0, idx);
    const reindexed = kept.map((t, i) => ({ ...t, index: i + 1 }));
    this.rewrite(storyKey, reindexed);
    return reindexed;
  }

  formatForForkResume(
    turns: StoryTurn[],
    charName: string,
    userName: string,
    budgetOrMaxTurns: number | ResumeBudgetOptions = {},
    regexScripts: RegexScript[] = [],
  ): string {
    if (turns.length === 0) return '';
    const opts: ResumeBudgetOptions =
      typeof budgetOrMaxTurns === 'number'
        ? { maxTurns: budgetOrMaxTurns }
        : budgetOrMaxTurns;
    const maxContextTokens = opts.maxContextTokens ?? 150_000;
    const maxContextBytes = opts.maxContextBytes ?? 480_000;
    const candidateTurns =
      opts.maxTurns && opts.maxTurns > 0 ? turns.slice(-opts.maxTurns) : turns;

    const memCfg = resolveMemoryPluginConfig(opts.memoryPlugin);
    const resumeMacroCtx = (turn: StoryTurn) => ({
      char: charName,
      user: turn.userName || userName,
      persona: '',
      scenario: '',
      vars: {} as Record<string, string>,
    });

    // Memory plugin mode: older floors are compressed to per-turn summaries, latest N floors stay in full prose.
    if (memCfg.enabled) {
      const split = splitTurnsByRecentFloors(candidateTurns, memCfg.recentFullFloors);

      // 1. Build full-prose blocks for the latest N floors first (highest priority in token budget)
      const fullBlocks: string[] = [];
      let usedTokens = 0;
      let usedBytes = 0;
      let msgDepth = 0;

      for (let i = split.fullEntries.length - 1; i >= 0; i--) {
        const { turn: t, includeUserFull } = split.fullEntries[i];
        const aiDepth = msgDepth;
        if (!t.userOnly) msgDepth++;
        const userDepth = t.userMessage && includeUserFull ? msgDepth++ : aiDepth + 1;
        const parts: string[] = [];
        if (t.userMessage && includeUserFull) {
          const userText =
            regexScripts.length > 0
              ? applyRegexScripts(t.userMessage, regexScripts, {
                  placement: 1,
                  target: 'prompt',
                  depth: userDepth,
                  macroCtx: resumeMacroCtx(t),
                })
              : t.userMessage;
          parts.push(`\n### Turn ${t.index} (${t.userName || userName})\n${userText}`);
        }
        if (!t.userOnly) {
          const strippedNarrative = stripMemorySummaryTags(t.narrative);
          const aiText =
            regexScripts.length > 0
              ? applyRegexScripts(strippedNarrative, regexScripts, {
                  placement: 2,
                  target: 'prompt',
                  depth: aiDepth,
                  macroCtx: resumeMacroCtx(t),
                })
              : strippedNarrative;
          parts.push(`\n### Turn ${t.index} (${charName})\n${aiText}`);
        }

        const block = parts.join('\n');
        const blockTokens = estimateContextTokens(block);
        const blockBytes = Buffer.byteLength(block, 'utf8');

        if (
          fullBlocks.length > 0 &&
          (usedTokens + blockTokens > maxContextTokens || usedBytes + blockBytes > maxContextBytes)
        ) {
          break;
        }
        fullBlocks.push(block);
        usedTokens += blockTokens;
        usedBytes += blockBytes;
      }
      fullBlocks.reverse();

      // 2. Build compact summary lines for all earlier turns (newest-first budget check, emitted chronologically)
      // Also preserve boundary turn's userMessage when recentFullFloors is odd (includeUserFull === false)
      const boundaryEntry = split.fullEntries[0];
      const boundaryUserLine =
        boundaryEntry && !boundaryEntry.includeUserFull && boundaryEntry.turn.userMessage?.trim()
          ? `- [Turn #${boundaryEntry.turn.index} · ${boundaryEntry.turn.userName || userName}] ${boundaryEntry.turn.userMessage.trim()}`
          : '';

      const summaryLines: string[] = [];
      let consolidatedByDbCount = 0;
      const dbTakeover =
        Boolean(opts.tableDbTakeoverActive) &&
        Number.isFinite(opts.tableDbCoveredOrdinal) &&
        (opts.tableDbCoveredOrdinal ?? 0) > 0;
      const dbBoundary = dbTakeover ? Math.floor(opts.tableDbCoveredOrdinal!) : 0;
      const openingOffset = opts.hasOpeningGreeting ? 1 : 0;

      if (boundaryUserLine) {
        const bTokens = estimateContextTokens(boundaryUserLine);
        const bBytes = Buffer.byteLength(boundaryUserLine, 'utf8');
        if (usedTokens + bTokens <= maxContextTokens && usedBytes + bBytes <= maxContextBytes) {
          summaryLines.push(boundaryUserLine);
          usedTokens += bTokens;
          usedBytes += bBytes;
        }
      }
      for (let i = split.summarizedTurns.length - 1; i >= 0; i--) {
        const t = split.summarizedTurns[i];
        const turnOrd = t.index + openingOffset;
        // Skip older turns already consolidated into TableDB (zero duplicate token bloat);
        // unrecorded gap turns above dbBoundary still fall through cleanly!
        if (dbTakeover && turnOrd <= dbBoundary) {
          consolidatedByDbCount += 1;
          continue;
        }
        const text =
          (t.memorySummary && t.memorySummary.trim()) ||
          extractMemorySummary(t.narrative).summary ||
          buildFallbackSummary(t, Math.max(160, memCfg.summaryLengthHint));
        const line = `- [Turn #${t.index}${t.userOnly ? ` · ${t.userName || userName}` : ''}] ${text}`;
        const lineTokens = estimateContextTokens(line);
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (usedTokens + lineTokens > maxContextTokens || usedBytes + lineBytes > maxContextBytes) {
          break;
        }
        summaryLines.push(line);
        usedTokens += lineTokens;
        usedBytes += lineBytes;
      }
      summaryLines.reverse();

      const sections: string[] = [];
      if (consolidatedByDbCount > 0 && summaryLines.length === 0) {
        sections.push(
          `[Earlier Story Memory · ${consolidatedByDbCount} Earlier Turns Consolidated into Structured Memory Database]`,
        );
      } else if (summaryLines.length > 0) {
        const condensedCount = split.summarizedTurns.length - consolidatedByDbCount;
        const dbPrefix =
          consolidatedByDbCount > 0
            ? `[Earlier Story Memory · ${consolidatedByDbCount} Turns in Structured Memory Database + ${condensedCount} Unrecorded Gap Turns]\n`
            : '';
        const header =
          dbPrefix
            ? dbPrefix.trimEnd()
            : condensedCount > 0
              ? `[Earlier Story Memory · Turns #${split.summarizedTurns[0]?.index ?? 1}–#${split.summarizedTurns[split.summarizedTurns.length - 1]?.index ?? condensedCount} (${condensedCount} Turns Condensed)]`
              : '[Earlier Story Memory · Boundary User Input]';
        sections.push([header, ...summaryLines].join('\n'));
      }
      if (fullBlocks.length > 0) {
        sections.push(
          [
            `[Recent Story History · Latest ${split.fullFloorCount} Floors in Full Prose]`,
            'Continue seamlessly from the exact story state below:',
            ...fullBlocks,
          ].join('\n'),
        );
      }
      return sections.join('\n\n');
    }

    // Standard full-history mode (memory plugin disabled): walk backward from the latest turn within 150k budget.
    const selectedBlocks: string[] = [];
    let usedTokens = 0;
    let usedBytes = 0;
    let msgDepth = 0;

    for (let i = candidateTurns.length - 1; i >= 0; i--) {
      const t = candidateTurns[i];
      const aiDepth = msgDepth;
      if (!t.userOnly) msgDepth++;
      const userDepth = t.userMessage ? msgDepth++ : aiDepth + 1;
      const parts: string[] = [];
      if (t.userMessage) {
        const userText =
          regexScripts.length > 0
            ? applyRegexScripts(t.userMessage, regexScripts, {
                placement: 1,
                target: 'prompt',
                depth: userDepth,
                macroCtx: resumeMacroCtx(t),
              })
            : t.userMessage;
        parts.push(`\n### Turn ${t.index} (${t.userName || userName})\n${userText}`);
      }
      if (!t.userOnly) {
        const aiText =
          regexScripts.length > 0
            ? applyRegexScripts(t.narrative, regexScripts, {
                placement: 2,
                target: 'prompt',
                depth: aiDepth,
                macroCtx: resumeMacroCtx(t),
              })
            : t.narrative;
        parts.push(`\n### Turn ${t.index} (${charName})\n${aiText}`);
      }

      const block = parts.join('\n');
      const blockTokens = estimateContextTokens(block);
      const blockBytes = Buffer.byteLength(block, 'utf8');

      if (
        selectedBlocks.length > 0 &&
        (usedTokens + blockTokens > maxContextTokens || usedBytes + blockBytes > maxContextBytes)
      ) {
        break;
      }
      selectedBlocks.push(block);
      usedTokens += blockTokens;
      usedBytes += blockBytes;
    }

    if (selectedBlocks.length === 0) return '';
    selectedBlocks.reverse();
    const header = [
      `[Resumed Story Branch · Last ${selectedBlocks.length} Turns]`,
      'Continue seamlessly from the exact edited/rolled-back story state below:',
    ];
    return [...header, ...selectedBlocks].join('\n');
  }

  replaceTurns(storyKey: string, turns: StoryTurn[]): StoryTurn[] {
    const normalized = turns.map((t, i) => ({ ...t, index: i + 1 }));
    this.rewrite(storyKey, normalized);
    return normalized;
  }

  private rewrite(storyKey: string, turns: StoryTurn[]): void {
    const body = turns.map((t) => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : '');
    this.replaceLogFile(this.filePath(storyKey), body);
  }

  private replaceLogFile(p: string, body: string | Buffer): void {
    const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    const tmp = `${p}.${nonce}.tmp`;
    fs.writeFileSync(tmp, body);
    renameWithRetry(tmp, p);
  }
}
