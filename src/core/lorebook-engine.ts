import crypto from 'node:crypto';
import type { Lorebook, LorebookEntry } from './types.js';

function slugifyId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 6);
  return `${base || 'lorebook'}-${hash}`;
}

function toStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function mapPosition(pos: unknown): 'before_char' | 'after_char' | 'in_chat' {
  if (pos === 0 || pos === 'before_char') return 'before_char';
  if (pos === 4 || pos === 'in_chat') return 'in_chat';
  return 'after_char';
}

const ST_POSITIONS: Record<number, NonNullable<LorebookEntry['stPosition']>> =
  { 2: 'an_top', 3: 'an_bottom', 5: 'em_top', 6: 'em_bottom', 7: 'outlet' };

function mapStPosition(pos: unknown): LorebookEntry['stPosition'] {
  if (typeof pos === 'number') return ST_POSITIONS[pos];
  return typeof pos === 'string' && (Object.values(ST_POSITIONS) as string[]).includes(pos)
    ? pos as LorebookEntry['stPosition'] : undefined;
}

function mapRole(role: unknown): 'system' | 'user' | 'assistant' {
  if (role === 1 || role === 'user') return 'user';
  if (role === 2 || role === 'assistant') return 'assistant';
  return 'system';
}

function pickOptionalBool(...values: unknown[]): boolean | undefined {
  for (const v of values) {
    if (typeof v === 'boolean') return v;
  }
  return undefined;
}

function pickPositiveNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

/**
 * Parses both standalone SillyTavern World Info JSON (`entries` object or array)
 * and Character Card V2/V3 `character_book`.
 */
export function parseLorebookJson(
  raw: unknown,
  fallbackName = 'Imported Lorebook',
  id?: string,
): Lorebook {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Lorebook JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const rawEntries = obj.entries;

  const entryList: [string, Record<string, unknown>][] = Array.isArray(rawEntries)
    ? rawEntries.map((row, index) => [String(row.uid ?? row.id ?? index), row])
    : rawEntries && typeof rawEntries === 'object'
      ? Object.entries(rawEntries as Record<string, Record<string, unknown>>)
      : [];

  const entries: LorebookEntry[] = entryList.map(([nativeKey, e], idx) => {
    const { content: _content, ...nativeFields } = e;
    const ext = (e.extensions && typeof e.extensions === 'object'
      ? e.extensions
      : {}) as Record<string, unknown>;
    const uid = String(e.uid ?? e.id ?? nativeKey ?? idx);
    const disabled = 'disable' in e ? Boolean(e.disable) : 'enabled' in e ? !Boolean(e.enabled) : false;
    const logicRaw = Number(
      e.selectiveLogic ?? e.selective_logic ?? ext.selectiveLogic ?? ext.selective_logic ?? 0,
    );
    const selectiveLogic: 0 | 1 | 2 | 3 =
      logicRaw === 1 || logicRaw === 2 || logicRaw === 3 ? logicRaw : 0;

    // ST V2/V3 character_book stores numeric position/depth/recursion flags inside `entry.extensions`
    const rawPos = Array.isArray(rawEntries) ? ext.position ?? e.position : e.position ?? ext.position;
    const stPosition = mapStPosition(rawPos);
    const rawOutlet = e.outletName ?? ext.outlet_name ?? ext.outletName;
    const outletName = typeof rawOutlet === 'string' ? rawOutlet.trim() : '';
    const depth =
      typeof e.depth === 'number'
        ? e.depth
        : typeof ext.depth === 'number'
          ? ext.depth
          : undefined;
    const rawRole = Array.isArray(rawEntries) ? ext.role ?? e.role : e.role ?? ext.role;

    return {
      uid,
      nativeFields,
      nativeKey,
      keys: toStringArray(e.key ?? e.keys),
      secondaryKeys: toStringArray(e.keysecondary ?? e.secondary_keys),
      selective: Boolean(e.selective),
      selectiveLogic,
      constant: Boolean(e.constant),
      content: String(e.content ?? ''),
      comment: String(e.comment ?? e.name ?? `Entry ${uid}`),
      enabled: !disabled,
      order: Number(e.order ?? e.insertion_order ?? 100),
      position: mapPosition(rawPos),
      ...(stPosition ? { stPosition } : {}),
      ...(stPosition === 'outlet' && outletName ? { outletName } : {}),
      depth,
      role: mapRole(rawRole),
      caseSensitive: pickOptionalBool(
        e.caseSensitive,
        e.case_sensitive,
        ext.case_sensitive,
        ext.caseSensitive,
      ),
      matchWholeWords: pickOptionalBool(
        e.matchWholeWords,
        e.match_whole_words,
        ext.match_whole_words,
        ext.matchWholeWords,
      ),
      excludeRecursion: Boolean(
        e.excludeRecursion ?? e.exclude_recursion ?? ext.exclude_recursion ?? ext.excludeRecursion,
      ),
      preventRecursion: Boolean(
        e.preventRecursion ?? e.prevent_recursion ?? ext.prevent_recursion ?? ext.preventRecursion,
      ),
      delayUntilRecursion: Boolean(
        e.delayUntilRecursion ??
          e.delay_until_recursion ??
          ext.delay_until_recursion ??
          ext.delayUntilRecursion,
      ),
      scanDepth: pickPositiveNumber(e.scanDepth, e.scan_depth, ext.scan_depth, ext.scanDepth),
    };
  });

  const name = String(obj.name ?? fallbackName).trim() || fallbackName;

  const { entries: _entries, ...nativeFields } = obj;
  return {
    id: id ?? slugifyId(name),
    nativeFields,
    name,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    scanDepth: Number(obj.scan_depth ?? obj.scanDepth ?? 4),
    tokenBudget: Number(obj.token_budget ?? obj.tokenBudget ?? 2048),
    recursiveScanning: Boolean(obj.recursive_scanning ?? obj.recursiveScanning ?? true),
    maxRecursionSteps: Number(obj.max_recursion_steps ?? 3),
    entries,
    importedAt: new Date().toISOString(),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Mirrors SillyTavern's `matchKeys`: a /regex/ key overrides every option. With whole words on, a key
 * that contains whitespace is still a substring match, and a single word needs a non-word character
 * (or an edge) on both sides. CJK characters count as non-word here, so Chinese keys still match inside
 * Chinese prose, exactly as they do in SillyTavern.
 */
function matchesKeyword(haystack: string, keyword: string, caseSensitive: boolean, wholeWords = false): boolean {
  if (!keyword) return false;
  // Regex syntax: /pattern/flags
  if (keyword.startsWith('/') && keyword.lastIndexOf('/') > 0) {
    const lastSlash = keyword.lastIndexOf('/');
    const pattern = keyword.slice(1, lastSlash);
    const flags = keyword.slice(lastSlash + 1) || (caseSensitive ? '' : 'i');
    try {
      const re = new RegExp(pattern, flags);
      return re.test(haystack);
    } catch {
      return false;
    }
  }
  const text = caseSensitive ? haystack : haystack.toLowerCase();
  const key = caseSensitive ? keyword : keyword.toLowerCase();
  if (!wholeWords || key.split(/\s+/).length > 1) return text.includes(key);
  return new RegExp(`(?:^|\\W)(${escapeRegExp(key)})(?:$|\\W)`).test(text);
}

function matchesEntry(haystack: string, entry: LorebookEntry, defaultWholeWords: boolean): boolean {
  if (!entry.enabled || !entry.content.trim() || entry.keys.length === 0) return false;
  const cs = Boolean(entry.caseSensitive);
  const ww = entry.matchWholeWords ?? defaultWholeWords;
  const primaryHit = entry.keys.some((k) => matchesKeyword(haystack, k, cs, ww));
  if (!primaryHit) return false;

  if (!entry.selective || entry.secondaryKeys.length === 0) {
    return true;
  }

  const hits = entry.secondaryKeys.map((k) => matchesKeyword(haystack, k, cs, ww));
  switch (entry.selectiveLogic) {
    case 0: // AND_ANY
      return hits.some(Boolean);
    case 1: // NOT_ALL
      return !hits.every(Boolean);
    case 2: // NOT_ANY
      return !hits.some(Boolean);
    case 3: // AND_ALL
      return hits.every(Boolean);
    default:
      return true;
  }
}

export interface LorebookScanOptions {
  recentMessages: string[];
  currentTurn: number;
  cooldownTurns: number;
  injectedLorebookTurns: Record<string, number>;
  /** An explicit limit opts into trimming ordinary matches. TableDB has its own budget. */
  tokenBudgetOverride?: number;
  /**
   * Whole-word matching for entries that leave `matchWholeWords` unset, like SillyTavern's global
   * `world_info_match_whole_words` (on in its default settings). Defaults to off.
   */
  matchWholeWords?: boolean;
  /** Diagnostics for a preview: told once about every entry after the scan, which it does not change. */
  onEntry?: (note: LorebookScanNote) => void;
}

export interface TriggeredLorebookEntry {
  bookId: string;
  entryKey: string;
  entry: LorebookEntry;
}

/** How an entry was triggered (`via`), or why it was not (`skipped`). */
export type LorebookScanNote = TriggeredLorebookEntry & {
  via?: 'constant' | 'keyword' | 'recursion';
  keyword?: string;
  skipped?: 'disabled' | 'empty' | 'noKeys' | 'keys' | 'secondary' | 'wholeWords' | 'delayed' | 'duplicate'
    | 'budget' | 'cooldown';
};

// `haystack` is the most this entry was ever matched against.
function missReason(entry: LorebookEntry, haystack: string, defaultWholeWords: boolean): LorebookScanNote['skipped'] {
  if (!entry.keys.length) return 'noKeys';
  // It matches, so all it lacked was a recursion round.
  if (entry.delayUntilRecursion && matchesEntry(haystack, entry, defaultWholeWords)) return 'delayed';
  const wholeWords = entry.matchWholeWords ?? defaultWholeWords;
  if (wholeWords && matchesEntry(haystack, { ...entry, matchWholeWords: false }, false) &&
      !matchesEntry(haystack, entry, defaultWholeWords)) return 'wholeWords';
  return entry.keys.some((k) => matchesKeyword(haystack, k, Boolean(entry.caseSensitive), wholeWords))
    ? 'secondary' : 'keys';
}

export interface LorebookScanResult {
  constantBefore: TriggeredLorebookEntry[];
  constantAfter: TriggeredLorebookEntry[];
  triggered: TriggeredLorebookEntry[];
  skippedByCooldown: string[];
  estimatedTokens: number;
}

function estimateTokens(text: string): number {
  // Blended heuristic for CJK + English (~2.5 chars/token conservative)
  return Math.ceil(text.length / 2.5);
}

/**
 * SillyTavern-compatible World Info scanner with Antigravity cooldown deduplication.
 */
export function scanLorebooks(
  lorebooks: Lorebook[],
  options: LorebookScanOptions,
): LorebookScanResult {
  const constantBefore: TriggeredLorebookEntry[] = [];
  const constantAfter: TriggeredLorebookEntry[] = [];
  const candidates: TriggeredLorebookEntry[] = [];
  const candidateKeys = new Set<string>();
  const skippedByCooldown: string[] = [];

  const maxScanDepth = Math.max(1, ...lorebooks.map((b) => b.scanDepth || 4));
  const baseScanBuffer = options.recentMessages.slice(-maxScanDepth).join('\n');
  let recursionBuffer = '';
  let scannedRecursion = '';
  const found = options.onEntry && new Map<LorebookEntry, Pick<LorebookScanNote, 'via' | 'keyword' | 'skipped'>>();

  // Collect constants first
  for (const book of lorebooks) {
    for (const entry of book.entries) {
      if (!entry.enabled || !entry.content.trim()) continue;
      if (entry.constant) {
        const item: TriggeredLorebookEntry = {
          bookId: book.id,
          entryKey: `${book.id}:${entry.uid}`,
          entry,
        };
        found?.set(entry, { via: 'constant' });
        if (entry.position === 'before_char') {
          constantBefore.push(item);
        } else {
          constantAfter.push(item);
        }
      }
    }
  }

  // Iterative scan + recursive expansion
  const maxSteps = Math.max(1, ...lorebooks.map((b) => (b.recursiveScanning ? b.maxRecursionSteps || 3 : 1)));

  for (let step = 0; step < maxSteps; step++) {
    let addedInStep = false;
    let recursionAdditions = '';
    if (step > 0) scannedRecursion = recursionBuffer;

    for (const book of lorebooks) {
      if (step > 0 && !book.recursiveScanning) continue;

      for (const entry of book.entries) {
        if (!entry.enabled || entry.constant || !entry.content.trim()) continue;
        if (step === 0 && entry.delayUntilRecursion) continue;
        if (step > 0 && entry.excludeRecursion) continue;

        const entryKey = `${book.id}:${entry.uid}`;
        if (candidateKeys.has(entryKey)) continue;

        const entryBaseBuffer =
          entry.scanDepth && entry.scanDepth > 0
            ? options.recentMessages.slice(-entry.scanDepth).join('\n')
            : baseScanBuffer;
        const haystack = step === 0 ? entryBaseBuffer : entryBaseBuffer + recursionBuffer;

        if (matchesEntry(haystack, entry, options.matchWholeWords ?? false)) {
          candidateKeys.add(entryKey);
          candidates.push({ bookId: book.id, entryKey, entry });
          found?.set(entry, { via: step ? 'recursion' : 'keyword', keyword: entry.keys.find((k) => matchesKeyword(
            haystack, k, Boolean(entry.caseSensitive), entry.matchWholeWords ?? options.matchWholeWords ?? false)) });
          addedInStep = true;
          if (!entry.preventRecursion) {
            recursionAdditions += '\n' + entry.content;
          }
        }
      }
    }

    if (!addedInStep || !recursionAdditions) break;
    recursionBuffer += recursionAdditions;
  }

  // Sort by ST order descending (higher order = higher priority)
  candidates.sort((a, b) => b.entry.order - a.entry.order);

  // 普通书保留导入的 token_budget 供导出，默认完整注入所有命中项。
  const isTable = (id: string) => id === '__tavern_tabledb__' || id.startsWith('table-db-');
  const tableDbBooks = lorebooks.filter(b => isTable(b.id));
  const tableDbBudget =
    options.tokenBudgetOverride ??
    Math.max(2048, ...tableDbBooks.map((b) => b.tokenBudget || 16384));

  const triggered: TriggeredLorebookEntry[] = [];
  let usedStandardTokens = 0;
  let usedTableDbTokens = 0;

  for (const item of candidates) {
    const lastTurn = options.injectedLorebookTurns[item.entryKey];
    if (
      lastTurn !== undefined &&
      options.cooldownTurns > 0 &&
      options.currentTurn - lastTurn < options.cooldownTurns
    ) {
      skippedByCooldown.push(item.entryKey);
      found?.set(item.entry, { skipped: 'cooldown' });
      continue;
    }

    const cost = estimateTokens(item.entry.content);
    const table = isTable(item.bookId);
    if (table ? usedTableDbTokens > 0 && usedTableDbTokens + cost > tableDbBudget
      : options.tokenBudgetOverride !== undefined && usedStandardTokens > 0 &&
        usedStandardTokens + cost > options.tokenBudgetOverride) {
      found?.set(item.entry, { skipped: 'budget' });
      continue;
    }
    if (table) usedTableDbTokens += cost;
    else usedStandardTokens += cost;
    triggered.push(item);
  }

  if (found) {
    for (const book of lorebooks) {
      for (const entry of book.entries) {
        const entryKey = `${book.id}:${entry.uid}`;
        let outcome = found.get(entry);
        if (!outcome) {
          const recent = entry.scanDepth && entry.scanDepth > 0
            ? options.recentMessages.slice(-entry.scanDepth).join('\n') : baseScanBuffer;
          const skipped = !entry.enabled ? 'disabled' : !entry.content.trim() ? 'empty'
            : candidateKeys.has(entryKey) ? 'duplicate'
              : missReason(entry, book.recursiveScanning && !entry.excludeRecursion ? recent + scannedRecursion : recent,
                options.matchWholeWords ?? false);
          outcome = { skipped };
        }
        options.onEntry!({ bookId: book.id, entryKey, entry, ...outcome });
      }
    }
  }

  return {
    constantBefore,
    constantAfter,
    triggered,
    skippedByCooldown,
    estimatedTokens: usedStandardTokens + usedTableDbTokens,
  };
}
