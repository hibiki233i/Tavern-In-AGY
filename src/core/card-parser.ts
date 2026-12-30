import crypto from 'node:crypto';
import type { CharacterCard, Lorebook, RegexScript, TavernHelperScript } from './types.js';
import { parseLorebookJson } from './lorebook-engine.js';
import { normalizeScriptButtons } from './helper-scripts.js';
import { parseRegexPlacement } from './tavern-helper-compat.js';

export function extractOriginsFromText(text: string, out: Set<string>): void {
  const matches = text.match(/https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?/g);
  if (!matches) return;
  for (const m of matches) {
    if (m.includes('w3.org') || m.includes('..')) continue;
    try {
      const u = new URL(m);
      if (
        (u.protocol === 'https:' || u.protocol === 'http:') &&
        u.hostname.includes('.') &&
        !/^\.|\.$/.test(u.hostname)
      ) {
        out.add(u.origin);
      }
    } catch {
      // ignore invalid URL
    }
  }
}

function extractExtensionOrigins(extensions: Record<string, unknown>, origins: Set<string>): void {
  const pending: unknown[] = [extensions];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') extractOriginsFromText(value, origins);
    else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
}

export function addCardMediaOrigins(
  lorebook: Lorebook | undefined, extensions: Record<string, unknown> | undefined, origins: Set<string>,
): void {
  for (const entry of lorebook?.entries ?? []) extractOriginsFromText(entry.content, origins);
  if (extensions) extractExtensionOrigins(extensions, origins);
}

export function extractTavernHelperScripts(
  rawHelper: unknown,
  origins?: Set<string>,
  startIndex = 0,
  authoredIds?: Set<number>,
): Array<TavernHelperScript & { id: string }> {
  let rawList: unknown[] = [];
  if (Array.isArray(rawHelper)) {
    // Support tuple-map format: [["scripts", [...]], ["variables", {...}]]
    const scriptsTuple = rawHelper.find(
      (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
    ) as [string, unknown[]] | undefined;
    if (scriptsTuple) {
      rawList = scriptsTuple[1];
    } else if (
      rawHelper.length > 0 &&
      !rawHelper.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string')
    ) {
      // Support direct script-array format used by extensions.TavernHelper_scripts
      rawList = rawHelper;
    }
  } else if (rawHelper && typeof rawHelper === 'object') {
    const obj = rawHelper as Record<string, unknown>;
    if (Array.isArray(obj.scripts)) {
      rawList = obj.scripts;
    }
  }

  const out: Array<TavernHelperScript & { id: string }> = [];
  let nextIdx = startIndex;
  const collectScripts = (list: unknown[], parentEnabled: boolean, depth: number): void => {
    if (depth > 10 || !Array.isArray(list)) return;
    for (const item of list) {
      const idx = nextIdx++;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const payload =
        rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)
          ? (rec.value as Record<string, unknown>)
          : rec;
      const itemEnabled = parentEnabled && rec.enabled !== false && payload.enabled !== false;

      const isFolder =
        rec.type === 'folder' ||
        payload.type === 'folder' ||
        Array.isArray(payload.scripts) ||
        Array.isArray(payload.children);
      if (isFolder) {
        const nested = Array.isArray(payload.scripts)
          ? payload.scripts
          : Array.isArray(payload.children)
            ? payload.children
            : [];
        collectScripts(nested, itemEnabled, depth + 1);
        if (!payload.content) continue;
      }

      const content = String(payload.content ?? '');
      if (!content && !payload.name) continue;
      if (origins) extractOriginsFromText(content, origins);
      const id = [payload.id, rec.id].find((v): v is string => typeof v === 'string' && !!v.trim());
      const rawButton = payload.button as Record<string, unknown> | undefined;
      const rawButtons = Array.isArray(payload.buttons) ? payload.buttons : Array.isArray(rec.buttons) ? rec.buttons : undefined;
      const info = typeof payload.info === 'string' ? payload.info : undefined;
      const dataObj =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : undefined;
      const normalizedButton =
        rawButton && typeof rawButton === 'object' && !Array.isArray(rawButton)
          ? { enabled: rawButton.enabled !== false, buttons: normalizeScriptButtons(rawButton.buttons) }
          : rawButtons
            ? { enabled: true, buttons: normalizeScriptButtons(rawButtons) }
            : undefined;
      if (id) authoredIds?.add(out.length);
      out.push({
        id: id ?? `script-${idx}`,
        name: String(payload.name ?? 'Unnamed Script'),
        content,
        enabled: itemEnabled,
        ...(info !== undefined ? { info } : {}),
        ...(dataObj ? { data: dataObj } : {}),
        ...(normalizedButton ? { button: normalizedButton } : {}),
      });
    }
  };
  collectScripts(rawList, true, 0);
  return out;
}

export function extractTavernHelperVariables(
  rawHelper: unknown,
): Record<string, unknown> | undefined {
  let rawVars: unknown;
  if (Array.isArray(rawHelper)) {
    const varsTuple = rawHelper.find(
      (entry) => Array.isArray(entry) && entry[0] === 'variables' && entry[1] && typeof entry[1] === 'object' && !Array.isArray(entry[1]),
    ) as [string, Record<string, unknown>] | undefined;
    if (varsTuple) rawVars = varsTuple[1];
  } else if (rawHelper && typeof rawHelper === 'object') {
    const obj = rawHelper as Record<string, unknown>;
    if (obj.variables && typeof obj.variables === 'object' && !Array.isArray(obj.variables)) {
      rawVars = obj.variables;
    }
  }
  if (!rawVars || typeof rawVars !== 'object' || Array.isArray(rawVars)) return undefined;
  const entries = Object.entries(rawVars as Record<string, unknown>).filter(
    ([k]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function extractExtensionTavernHelperScripts(
  ext: Record<string, unknown> | undefined,
  origins?: Set<string>,
): TavernHelperScript[] {
  if (!ext || typeof ext !== 'object') return [];
  // Aliases often mirror the same scripts. Within a single list keep distinct scripts
  // even if the author reused an id; Host resolves those collisions on import.
  const result: TavernHelperScript[] = [];
  const seenBodies = new Set<string>();
  const seenIds = new Set<string>();
  for (const key of ['tavern_helper', 'TavernHelper', 'TavernHelper_scripts', 'tavern_helper_scripts']) {
    const authored = new Set<number>();
    const group = extractTavernHelperScripts(ext[key], origins, result.length, authored);
    const signatures = group.map(script => JSON.stringify([script.name, script.content]));
    group.forEach((script, index) => {
      if (authored.has(index) && seenIds.has(script.id)) return;
      if (!seenBodies.has(signatures[index])) result.push(script);
    });
    for (const index of authored) seenIds.add(group[index].id);
    for (const signature of signatures) seenBodies.add(signature);
  }
  return result;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function slugifyId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 6);
  return `${base || 'card'}-${hash}`;
}

/**
 * Extracts SillyTavern Chara Card V2 (`chara`) or V3 (`ccv3`) metadata from PNG tEXt chunks.
 */
export function parseCharacterCardPng(buffer: Buffer, fallbackName = 'Unnamed Character'): CharacterCard {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG file: missing PNG signature');
  }

  const textChunks = new Map<string, string>();
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length) {
      break;
    }

    if (type === 'tEXt') {
      const chunkData = buffer.subarray(dataStart, dataEnd);
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx !== -1) {
        const keyword = chunkData.toString('latin1', 0, nullIdx).toLowerCase();
        const text = chunkData.toString('latin1', nullIdx + 1);
        textChunks.set(keyword, text);
      }
    }

    if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip CRC
  }

  const base64Payload = textChunks.get('ccv3') ?? textChunks.get('chara');
  if (!base64Payload) {
    throw new Error('PNG does not contain SillyTavern character metadata (ccv3 or chara tEXt chunk)');
  }

  const jsonStr = Buffer.from(base64Payload, 'base64').toString('utf8');
  const parsed = JSON.parse(jsonStr);
  const avatarDataUrl = `data:image/png;base64,${buffer.toString('base64')}`;

  return parseCharacterCardJson(parsed, { avatarDataUrl, fallbackName });
}

export function parseCharacterCardJson(
  raw: unknown,
  opts?: { avatarDataUrl?: string; fallbackName?: string; id?: string },
): CharacterCard {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Character card JSON must be an object');
  }

  const obj = raw as Record<string, unknown>;
  // V2 / V3 wrap core fields inside `data`
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;

  const name = String(data.name ?? obj.name ?? opts?.fallbackName ?? 'Unnamed Character').trim();
  const avatar = data.avatar ?? obj.avatar;

  let embeddedLorebook: Lorebook | undefined;
  if (data.character_book && typeof data.character_book === 'object') {
    embeddedLorebook = parseLorebookJson(data.character_book, `${name} - Character Book`);
  }

  const tagsRaw = data.tags;
  const tags = Array.isArray(tagsRaw) ? tagsRaw.map((t) => String(t)) : [];

  // Generic extraction of card extensions: regex_scripts, tavern_helper.scripts, custom extensions, and image origins
  const ext = (data.extensions && typeof data.extensions === 'object'
    ? data.extensions
    : {}) as Record<string, unknown>;

  const origins = new Set<string>();
  const regexScripts: RegexScript[] = [];
  if (Array.isArray(ext.regex_scripts)) {
    for (const rs of ext.regex_scripts as Array<unknown>) {
      if (!rs || typeof rs !== 'object' || Array.isArray(rs)) continue;
      const rx = rs as Record<string, unknown>;
      const replaceString = String(rx.replaceString ?? '');
      extractOriginsFromText(replaceString, origins);
      regexScripts.push({
        id: typeof rx.id === 'string' ? rx.id : undefined,
        scriptName: String(rx.scriptName ?? 'Unnamed Regex'),
        findRegex: String(rx.findRegex ?? ''),
        replaceString,
        disabled: Boolean(rx.disabled),
        placement: parseRegexPlacement(rx.placement),
        trimStrings: Array.isArray(rx.trimStrings) ? rx.trimStrings.map(String) : undefined,
        markdownOnly: Boolean(rx.markdownOnly),
        promptOnly: Boolean(rx.promptOnly),
        runOnEdit: rx.runOnEdit !== undefined ? Boolean(rx.runOnEdit) : undefined,
        minDepth: typeof rx.minDepth === 'number' ? rx.minDepth : null,
        maxDepth: typeof rx.maxDepth === 'number' ? rx.maxDepth : null,
        substituteRegex: typeof rx.substituteRegex === 'number' ? rx.substituteRegex : 0,
      });
    }
  }

  const tavernHelperScripts = extractExtensionTavernHelperScripts(ext, origins);
  const tavernHelperVariables =
    extractTavernHelperVariables(ext.tavern_helper) ??
    extractTavernHelperVariables(ext.TavernHelper);

  // Preserve arbitrary non-standard extension payloads (e.g. dch_portraits, dch_maps) generically
  const customExtensions = Object.fromEntries(
    Object.entries(ext).filter(
      ([key]) =>
        key !== 'regex_scripts' &&
        key !== 'tavern_helper' &&
        key !== 'TavernHelper' &&
        key !== 'TavernHelper_scripts' &&
        key !== 'tavern_helper_scripts',
    ),
  );

  const firstMessage = String(data.first_mes ?? data.firstMessage ?? '');
  const rawAlts = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = Array.isArray(rawAlts)
    ? rawAlts.map((g) => String(g ?? '')).filter((g) => g.length > 0)
    : [];

  extractOriginsFromText(firstMessage, origins);
  addCardMediaOrigins(embeddedLorebook, customExtensions, origins);
  for (const g of alternateGreetings) {
    extractOriginsFromText(g, origins);
  }

  return {
    id: opts?.id ?? slugifyId(name),
    name,
    creator: String(data.creator ?? obj.creator ?? '').trim() || undefined,
    characterVersion: String(data.character_version ?? obj.character_version ?? '').trim() || undefined,
    description: String(data.description ?? ''),
    personality: String(data.personality ?? ''),
    scenario: String(data.scenario ?? ''),
    firstMessage,
    alternateGreetings: alternateGreetings.length > 0 ? alternateGreetings : undefined,
    messageExample: String(data.mes_example ?? data.messageExample ?? ''),
    systemPrompt: String(data.system_prompt ?? data.systemPrompt ?? ''),
    postHistoryInstructions: String(data.post_history_instructions ?? data.postHistoryInstructions ?? ''),
    creatorNotes: String(data.creator_notes ?? data.creatorNotes ?? ''),
    tags,
    avatar: typeof avatar === 'string' ? avatar : undefined,
    avatarDataUrl: opts?.avatarDataUrl,
    embeddedLorebook,
    regexScripts: regexScripts.length > 0 ? regexScripts : undefined,
    tavernHelperScripts: tavernHelperScripts.length > 0 ? tavernHelperScripts : undefined,
    tavernHelperVariables,
    customExtensions: Object.keys(customExtensions).length > 0 ? customExtensions : undefined,
    resourceOrigins: origins.size > 0 ? Array.from(origins) : undefined,
    importedAt: new Date().toISOString(),
  };
}
