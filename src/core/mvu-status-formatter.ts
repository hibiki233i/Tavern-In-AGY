import { readableMvuData } from './mvu-data.js';

export interface MvuStatusSection {
  title: string;
  lines: string[];
}

export interface MvuFormatOptions {
  userName?: string;
  charName?: string;
  useCodeTicks?: boolean;
  maxDepth?: number;
}

const SHORT_SCALAR_MAX_CHARS = 16;
const DESCRIPTION_KEY_RE =
  /^(?:描述|说明|备注|详情|情况|想法|经历|最近经历|情景描述|description|desc|detail|details|note|notes|thought|summary|text)$/i;

export function formatMvuScalar(value: unknown): string {
  if (value === null || value === undefined) return '无';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '无';
  if (typeof value === 'string') return value.trim() || '（空）';
  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isShortBadgeScalar(key: string, value: unknown): boolean {
  if (DESCRIPTION_KEY_RE.test(key.trim())) return false;
  if (value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= SHORT_SCALAR_MAX_CHARS && !trimmed.includes('\n');
  }
  return false;
}

function isPrimitiveValue(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

function hasAnyContent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) {
    return Object.entries(value).some(([k, v]) => !k.startsWith('$') && k !== '_' && v !== undefined);
  }
  return false;
}

/**
 * Cleans an MVU `statData` object for user-facing display:
 * - Strips `$meta` / `$__META_EXTENSIBLE__$` / `_` internal keys via `readableMvuData`
 * - Deduplicates stale unreplaced `{{user}}` / `{{char}}` template keys when the resolved
 *   `userName` / `charName` sibling already exists, or renames them cleanly when no sibling exists.
 */
export function sanitizeMvuStatDataForDisplay(
  rawStatData: Record<string, unknown> | undefined | null,
  opts: { userName?: string; charName?: string } = {},
): Record<string, unknown> {
  if (!rawStatData || !isPlainObject(rawStatData)) return {};
  const cleaned = readableMvuData(rawStatData);
  const userName = opts.userName?.trim() || '';
  const charName = opts.charName?.trim() || '';

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (!isPlainObject(node)) return node;

    const out: Record<string, unknown> = {};
    const keys = Object.keys(node);
    const hasResolvedUser = Boolean(userName && keys.includes(userName));
    const hasResolvedChar = Boolean(charName && keys.includes(charName));

    for (const [rawKey, rawVal] of Object.entries(node)) {
      if (rawKey.startsWith('$') || rawKey === '_' || rawVal === undefined) continue;

      let key = rawKey;
      if (/^\{\{\s*user\s*\}\}$/i.test(rawKey)) {
        if (hasResolvedUser) continue;
        if (userName) key = userName;
      } else if (/^\{\{\s*char\s*\}\}$/i.test(rawKey)) {
        if (hasResolvedChar) continue;
        if (charName) key = charName;
      }

      if (key in out) continue;
      out[key] = walk(rawVal);
    }
    return out;
  };

  return walk(cleaned) as Record<string, unknown>;
}

interface PairedSuffixRule {
  firstRe: RegExp;
  buildSecondKeys: (base: string) => string[];
}

const PAIRED_SUFFIX_RULES: PairedSuffixRule[] = [
  { firstRe: /^(.+?)[_-]本次$/, buildSecondKeys: (b) => [`${b}_累计`, `${b}-累计`] },
  { firstRe: /^(.+?)[_-]当前$/, buildSecondKeys: (b) => [`${b}_最大`, `${b}-最大`, `${b}_上限`, `${b}-上限`] },
  {
    firstRe: /^(.+?)[_-]current$/i,
    buildSecondKeys: (b) => [`${b}_max`, `${b}_total`, `${b}-max`, `${b}-total`],
  },
];

function wrapBadge(text: string, useCodeTicks: boolean): string {
  if (!useCodeTicks) return text;
  return `\`${text.replace(/`/g, "'")}\``;
}

/**
 * Folds short sibling scalar metrics into a single compact badge strip,
 * automatically pairing `*_本次`/`*_累计`, `*_当前`/`*_最大`, and `*_current`/`*_max` keys.
 */
export function foldShortScalarBadges(
  entries: Array<[string, unknown]>,
  useCodeTicks = true,
): string {
  const byKey = new Map<string, unknown>(entries);
  const consumed = new Set<string>();
  const badges: string[] = [];

  for (const [key, value] of entries) {
    if (consumed.has(key)) continue;
    let paired = false;
    for (const rule of PAIRED_SUFFIX_RULES) {
      const m = rule.firstRe.exec(key);
      if (!m) continue;
      const base = m[1];
      const partnerKey = rule.buildSecondKeys(base).find((cand) => {
        if (consumed.has(cand)) return false;
        if (byKey.has(cand)) return true;
        // Case-insensitive lookup for English suffixes
        const lower = cand.toLowerCase();
        return entries.some(([k]) => !consumed.has(k) && k.toLowerCase() === lower);
      });
      if (partnerKey) {
        const actualPartnerKey =
          byKey.has(partnerKey)
            ? partnerKey
            : entries.find(([k]) => !consumed.has(k) && k.toLowerCase() === partnerKey.toLowerCase())?.[0];
        if (actualPartnerKey) {
          consumed.add(key);
          consumed.add(actualPartnerKey);
          badges.push(
            wrapBadge(
              `${base} ${formatMvuScalar(value)}/${formatMvuScalar(byKey.get(actualPartnerKey))}`,
              useCodeTicks,
            ),
          );
          paired = true;
          break;
        }
      }
    }
    if (!paired) {
      consumed.add(key);
      badges.push(wrapBadge(`${key} ${formatMvuScalar(value)}`, useCodeTicks));
    }
  }

  return badges.join(' · ');
}

function formatObjectCompactLines(
  obj: Record<string, unknown>,
  opts: { depth: number; maxDepth: number; useCodeTicks: boolean },
): string[] {
  const { depth, maxDepth, useCodeTicks } = opts;
  const indent = '  '.repeat(depth);
  const rawEntries = Object.entries(obj).filter(
    ([k, v]) => !k.startsWith('$') && k !== '_' && v !== undefined,
  );
  if (rawEntries.length === 0) return [];

  const shortEntries: Array<[string, unknown]> = [];
  const otherEntries: Array<[string, unknown]> = [];

  for (const [k, v] of rawEntries) {
    if (isShortBadgeScalar(k, v)) {
      shortEntries.push([k, v]);
    } else {
      otherEntries.push([k, v]);
    }
  }

  const lines: string[] = [];

  if (shortEntries.length >= 2) {
    lines.push(`${indent}- ${foldShortScalarBadges(shortEntries, useCodeTicks)}`);
  } else if (shortEntries.length === 1) {
    const [k, v] = shortEntries[0];
    lines.push(`${indent}- **${k}**：${formatMvuScalar(v)}`);
  }

  for (const [key, value] of otherEntries) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      lines.push(`${indent}- **${key}**：${trimmed}`);
      continue;
    }

    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      if (value.every(isPrimitiveValue)) {
        lines.push(`${indent}- **${key}**：${value.map(formatMvuScalar).join('、')}`);
      } else if (depth >= maxDepth) {
        const raw = JSON.stringify(value);
        lines.push(`${indent}- **${key}**：${raw.length > 160 ? `${raw.slice(0, 159)}…` : raw}`);
      } else {
        lines.push(`${indent}- **${key}**`);
        for (const item of value) {
          if (isPlainObject(item)) {
            lines.push(
              ...formatObjectCompactLines(item, { depth: depth + 1, maxDepth, useCodeTicks }),
            );
          } else {
            lines.push(`${indent}  - ${formatMvuScalar(item)}`);
          }
        }
      }
      continue;
    }

    if (isPlainObject(value)) {
      const childEntries = Object.entries(value).filter(
        ([k, v]) => !k.startsWith('$') && k !== '_' && v !== undefined && hasAnyContent(v),
      );
      if (childEntries.length === 0) continue;

      const childShort: Array<[string, unknown]> = [];
      const childOther: Array<[string, unknown]> = [];
      for (const [ck, cv] of childEntries) {
        if (isShortBadgeScalar(ck, cv)) childShort.push([ck, cv]);
        else childOther.push([ck, cv]);
      }

      // Case A: All children are short scalars -> single inline badge line
      if (childOther.length === 0 && childShort.length > 0) {
        lines.push(`${indent}- **${key}**：${foldShortScalarBadges(childShort, useCodeTicks)}`);
        continue;
      }

      // Case B: Short scalar metrics + single string description -> badges + " — description"
      if (
        childShort.length > 0 &&
        childOther.length === 1 &&
        typeof childOther[0][1] === 'string' &&
        childOther[0][1].trim().length > 0
      ) {
        const desc = childOther[0][1].trim();
        lines.push(
          `${indent}- **${key}**：${foldShortScalarBadges(childShort, useCodeTicks)} — ${desc}`,
        );
        continue;
      }

      // Case C: Single string leaf inside wrapper object
      if (
        childShort.length === 0 &&
        childOther.length === 1 &&
        typeof childOther[0][1] === 'string' &&
        childOther[0][1].trim().length > 0
      ) {
        lines.push(`${indent}- **${key}**：${childOther[0][1].trim()}`);
        continue;
      }

      if (depth >= maxDepth) {
        const raw = JSON.stringify(value);
        lines.push(`${indent}- **${key}**：${raw.length > 160 ? `${raw.slice(0, 159)}…` : raw}`);
        continue;
      }

      lines.push(`${indent}- **${key}**`);
      lines.push(
        ...formatObjectCompactLines(value, { depth: depth + 1, maxDepth, useCodeTicks }),
      );
    }
  }

  return lines;
}

function shouldPromoteSubObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const entries = Object.entries(value).filter(
    ([k, v]) => !k.startsWith('$') && k !== '_' && v !== undefined && hasAnyContent(v),
  );
  if (entries.length === 0) return false;
  // Promote if it has nested plain objects (e.g. "性爱统计" / "在场人物") or >= 3 entries with non-trivial text
  const hasNestedObjects = entries.some(([, v]) => isPlainObject(v));
  if (hasNestedObjects) return true;
  if (entries.length >= 4) return true;
  // Promote 3-entry sub-objects when they contain long prose descriptions
  if (entries.length >= 3 && entries.some(([, v]) => typeof v === 'string' && v.trim().length > 24)) {
    return true;
  }
  return false;
}

/**
 * Converts any card's MVU `statData` tree into clean, scannable top-level sections
 * suitable for Discord Status Embed fields, Discord prose mode, or plain-text IM channels.
 */
export function buildMvuStatusSections(
  rawStatData: Record<string, unknown> | undefined | null,
  opts: MvuFormatOptions = {},
): MvuStatusSection[] {
  const sanitized = sanitizeMvuStatDataForDisplay(rawStatData, {
    userName: opts.userName,
    charName: opts.charName,
  });
  const topEntries = Object.entries(sanitized).filter(([, v]) => hasAnyContent(v));
  if (topEntries.length === 0) return [];

  const useCodeTicks = opts.useCodeTicks ?? true;
  const maxDepth = opts.maxDepth ?? 3;
  const sections: MvuStatusSection[] = [];
  const looseRoot: Record<string, unknown> = {};

  for (const [topKey, topVal] of topEntries) {
    if (!isPlainObject(topVal)) {
      looseRoot[topKey] = topVal;
      continue;
    }

    const directObj: Record<string, unknown> = {};
    const promoted: Array<[string, Record<string, unknown>]> = [];

    for (const [k, v] of Object.entries(topVal)) {
      if (k.startsWith('$') || k === '_' || v === undefined || !hasAnyContent(v)) continue;
      if (shouldPromoteSubObject(v)) {
        promoted.push([k, v]);
      } else {
        directObj[k] = v;
      }
    }

    const directLines = formatObjectCompactLines(directObj, {
      depth: 0,
      maxDepth,
      useCodeTicks,
    });
    if (directLines.length > 0) {
      sections.push({ title: topKey, lines: directLines });
    }

    for (const [subKey, subObj] of promoted) {
      const subLines = formatObjectCompactLines(subObj, {
        depth: 0,
        maxDepth,
        useCodeTicks,
      });
      if (subLines.length > 0) {
        sections.push({ title: `${topKey} · ${subKey}`, lines: subLines });
      }
    }
  }

  const looseLines = formatObjectCompactLines(looseRoot, {
    depth: 0,
    maxDepth,
    useCodeTicks,
  });
  if (looseLines.length > 0) {
    sections.unshift({ title: '基础变量', lines: looseLines });
  }

  return sections;
}

/**
 * Renders MVU status sections as Markdown unordered-list blocks for Discord prose mode or plain IMs.
 */
export function formatMvuSectionsAsMarkdown(
  sections: MvuStatusSection[],
  opts: { heading?: string } = {},
): string {
  if (sections.length === 0) return '';
  const blocks = sections.map((sec) => `**▸ ${sec.title}**\n${sec.lines.join('\n')}`);
  const body = blocks.join('\n\n');
  return opts.heading ? `${opts.heading}\n\n${body}` : body;
}
