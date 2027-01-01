import { createHash } from 'node:crypto';
import { extractMemorySummary } from './memory-engine.js';
import type { ImportedSwipe, StoryTurn } from './types.js';

export interface StChatImportOptions {
  /** Opening greetings of the target card (`[firstMessage, ...alternateGreetings]`) for #0 deduplication */
  greetings?: string[];
  /** Name to use only when neither a message nor the file header specifies one. */
  fallbackUserName?: string;
  /** Hard UTF-8 byte cap for raw JSONL input (default: 20 MiB) */
  maxBytes?: number;
  /** Also return every alternative reply (`swipes`) with its own reasoning and stat_data. */
  includeSwipes?: boolean;
  /** Keep the messages 柏宝书 hid from the model after summarizing them; their prose is still the chat. */
  restoreBookHidden?: boolean;
  /** Also return the header metadata and the rows each turn was built from. */
  includeSources?: boolean;
  /** Also return which replies were marked `extra.tavern_hidden_turn`, per swipe. */
  includeHidden?: boolean;
}

export interface ImportedStChatResult {
  turns: StoryTurn[];
  chatVariables?: Record<string, unknown>;
  greetingIndex?: number;
  greetingState?: Record<string, unknown>;
  skippedSystemCount: number;
  skippedInvalidLines: number;
  statDataTurnCount: number;
  characterName?: string;
  userName?: string;
  sources?: { metadata: unknown; opening?: RawStMessage; turns: { users: RawStMessage[]; reply: RawStMessage | null }[] };
}

interface RawStMessage {
  name?: unknown;
  is_user?: unknown;
  is_system?: unknown;
  send_date?: unknown;
  mes?: unknown;
  swipe_id?: unknown;
  swipes?: unknown;
  swipe_info?: unknown;
  variables?: unknown;
  extra?: unknown;
  chat_metadata?: unknown;
  user_name?: unknown;
  character_name?: unknown;
  create_date?: unknown;
}

function readUserName(value: unknown): string | undefined {
  const name = typeof value === 'string' ? value.trim() : '';
  return name || undefined;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizePlainObject(value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Invalid JSON number');
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePlainObject(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[k] = sanitizePlainObject(v);
    }
    return out;
  }
  return value;
}

function normalizeGreetingText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function greetingsMatch(a: string, b: string): boolean {
  const na = normalizeGreetingText(a);
  const nb = normalizeGreetingText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Tolerate minor macro / variable substitutions near the tail while requiring strong prefix match
  const prefixLen = Math.min(80, Math.min(na.length, nb.length));
  return prefixLen >= 24 && na.slice(0, prefixLen) === nb.slice(0, prefixLen);
}

// is_system is how 柏宝书 keeps a summarized message out of the prompt. Its notices carry other flags.
function isBookHidden(msg: RawStMessage) {
  const extra = record(msg.extra);
  return extra?.bbs_hidden === true && !extra.bbs_omit && !extra.bbs_internal_notice &&
    !extra.tavern_hidden_turn && !extra.type;
}

// SillyTavern saves the opening with {{char}} / {{user}} (and the legacy <BOT> / <USER>) already
// replaced, while a card keeps the macros. Compare against both forms.
export function greetingForms(greeting: string, names: { char?: string; user?: string }): string[] {
  const filled = greeting
    .replace(/\{\{char\}\}|<BOT>/gi, () => names.char ?? '{{char}}')
    .replace(/\{\{user\}\}|<USER>/gi, () => names.user ?? '{{user}}');
  return filled === greeting ? [greeting] : [greeting, filled];
}

// A rendered opening can differ completely from its card template (EJS, initvar, macros).
// Bind the marker to both strings so an edited opening remains part of the transcript.
export function openingDigest(template: string, rendered: string) {
  return createHash('sha256').update(JSON.stringify([template, rendered])).digest('hex');
}

function resolveOpeningGreetingIndex(
  msg: RawStMessage,
  greetings?: string[],
  names: { char?: string; user?: string } = {},
): number | undefined {
  if (!greetings || greetings.length === 0) return undefined;
  const mes = typeof msg.mes === 'string' ? msg.mes : '';
  const marker = record(record(msg.extra)?.tavern_host_opening);
  if (marker) {
    const i = marker.index;
    return typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < greetings.length &&
      marker.digest === openingDigest(greetings[i], mes) ? i : undefined;
  }
  const swipeId = typeof msg.swipe_id === 'number' && Number.isInteger(msg.swipe_id) ? msg.swipe_id : undefined;
  const matches = (i: number) => greetingForms(greetings[i], names).some((form) => greetingsMatch(mes, form));

  if (swipeId !== undefined && swipeId >= 0 && swipeId < greetings.length && matches(swipeId)) {
    return swipeId;
  }
  for (let i = 0; i < greetings.length; i += 1) {
    if (matches(i)) {
      return i;
    }
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function activeIndex(msg: RawStMessage): number {
  const swipes = Array.isArray(msg.swipes) ? msg.swipes : [];
  if (typeof msg.swipe_id === 'number' && Number.isInteger(msg.swipe_id) && msg.swipe_id >= 0) {
    return swipes.length && msg.swipe_id >= swipes.length ? -1 : msg.swipe_id;
  }
  if (swipes.length < 2) return 0;
  // Some exports omit the id. Only infer it when the saved text identifies a unique slot.
  if (msg.swipe_id === undefined) {
    const i = swipes.indexOf(msg.mes);
    if (i >= 0 && swipes.lastIndexOf(msg.mes) === i) return i;
  }
  return -1;
}

function firstText(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && !!v.trim());
}

// Only use the selected slot. An explicit empty state clears the previous one.
function readState(msg: RawStMessage, index: number, extra?: Record<string, unknown>, slot?: Record<string, unknown>) {
  const variables = Array.isArray(msg.variables) ? record(msg.variables[index]) : undefined;
  const stat = record(variables?.stat_data) ?? record(record(extra?.variables)?.stat_data)
    ?? record(record(slot?.variables)?.stat_data);
  return stat ? sanitizePlainObject(stat) as Record<string, unknown> : undefined;
}

// An edited mes and its message-level metadata take precedence over the old selected swipe.
function readReply(msg: RawStMessage, text: string, index: number, active: boolean, keepHidden?: boolean): ImportedSwipe {
  const extra = active ? record(msg.extra) : undefined;
  const slot = Array.isArray(msg.swipe_info) ? record(record(msg.swipe_info[index])?.extra) : undefined;
  const statData = readState(msg, index, extra, slot);
  const extracted = extractMemorySummary(text);
  const tagged = extracted.matchedTag === 'memory_summary';
  const memorySummary = firstText(tagged && extracted.summary, extra?.memory_summary, extra?.tavern_memory_summary,
    slot?.memory_summary, slot?.tavern_memory_summary, extracted.summary);
  const thought = firstText(extra?.reasoning, slot?.reasoning);
  const hidden = keepHidden && (active ? extra : slot)?.tavern_hidden_turn === true;
  return {
    ...(hidden && { hidden: true as const }),
    narrative: tagged ? extracted.strippedText : text,
    ...(memorySummary && { memorySummary }), ...(thought && { thought }),
    ...(statData && { statData }),
  };
}

function extractSwipes(msg: RawStMessage, current: number, active: ImportedSwipe, keepHidden?: boolean):
  Pick<StoryTurn, 'swipes' | 'swipeIndex'> {
  const raw = Array.isArray(msg.swipes) ? msg.swipes : [];
  if (raw.length < 2 || current < 0 || current >= raw.length) return {};
  const swipes: ImportedSwipe[] = [];
  let swipeIndex = 0;
  raw.forEach((text, i) => {
    if (i === current) {
      swipeIndex = swipes.length;
      swipes.push(active);
    } else if (typeof text === 'string') {
      const reply = readReply(msg, text, i, false, keepHidden);
      // Drop interrupted placeholders, but keep saved empty replies with their own data.
      if (text.trim() || reply.memorySummary || reply.thought || reply.statData) swipes.push(reply);
    }
  });
  return swipes.length > 1 ? { swipes, swipeIndex } : {};
}

function parseIsoTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  return new Date(fallbackMs).toISOString();
}

function isMetadataHeaderLine(obj: RawStMessage): boolean {
  if (typeof obj.mes === 'string') return false;
  return (
    'chat_metadata' in obj ||
    'user_name' in obj ||
    'character_name' in obj ||
    'create_date' in obj
  );
}

/**
 * Parses a SillyTavern `.jsonl` chat export into TavernInAGY `StoryTurn[]`,
 * deduplicating the opening greeting (#0) when it matches the active card's greetings
 * and preserving per-floor MVU `stat_data` snapshots and native reasoning blocks.
 */
export function parseSillyTavernChatJsonl(
  rawText: string,
  options: StChatImportOptions = {},
): ImportedStChatResult {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!rawText || !rawText.trim()) {
    throw new Error('Chat history file is empty.');
  }
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength > maxBytes) {
    throw new Error(`Chat history file exceeds size limit (${Math.round(maxBytes / (1024 * 1024))} MiB).`);
  }

  const rawLines = rawText.split(/\r?\n/);
  const parsedObjects: RawStMessage[] = [];
  let skippedInvalidLines = 0;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedObjects.push(obj as RawStMessage);
      } else {
        skippedInvalidLines += 1;
      }
    } catch {
      skippedInvalidLines += 1;
    }
  }

  if (parsedObjects.length === 0) {
    throw new Error('No valid JSONL records found. Please select a SillyTavern .jsonl chat export.');
  }

  let cursor = 0;
  let characterName: string | undefined;
  let userName: string | undefined;
  let chatVariables: Record<string, unknown> | undefined;
  let metadata: unknown;

  if (isMetadataHeaderLine(parsedObjects[0])) {
    const meta = parsedObjects[0];
    if (typeof meta.character_name === 'string' && meta.character_name && meta.character_name !== 'unused') {
      characterName = meta.character_name;
    }
    const headerName = readUserName(meta.user_name);
    userName = headerName === 'unused' ? undefined : headerName;
    metadata = meta.chat_metadata;
    const vars = record(record(meta.chat_metadata)?.variables);
    if (vars) chatVariables = sanitizePlainObject(vars) as Record<string, unknown>;
    cursor = 1;
  }

  const messages: RawStMessage[] = [];
  let skippedSystemCount = 0;
  for (let i = cursor; i < parsedObjects.length; i += 1) {
    const item = parsedObjects[i];
    if (typeof item.mes !== 'string') {
      skippedInvalidLines += 1;
      continue;
    }
    if (item.is_system === true && !(options.restoreBookHidden && isBookHidden(item))) {
      skippedSystemCount += 1;
      continue;
    }
    messages.push(item);
  }

  if (messages.length === 0) {
    throw new Error('No chat messages found in this SillyTavern JSONL file.');
  }

  let greetingIndex: number | undefined;
  let greetingState: Record<string, unknown> | undefined;
  let msgStart = 0;
  if (messages[0].is_user !== true) {
    const matchedGreeting = resolveOpeningGreetingIndex(messages[0], options.greetings, {
      char: characterName ?? readUserName(messages[0].name),
      user: userName ?? readUserName(options.fallbackUserName),
    });
    if (matchedGreeting !== undefined) {
      greetingIndex = matchedGreeting;
      if (record(messages[0].extra)?.tavern_host_opening) greetingState = readState(messages[0], 0);
      msgStart = 1;
    }
  }

  const turns: StoryTurn[] = [];
  let statDataTurnCount = 0;
  let turnIndex = 1;
  const fallbackBaseMs = Date.now();
  let pendingUserParts: string[] = [];
  let pendingUserDate: unknown;
  let pendingUserName: string | undefined;
  let pendingUserState: Record<string, unknown> | undefined;
  let pendingUserRows: RawStMessage[] = [];
  const sources: ImportedStChatResult['sources'] = options.includeSources
    ? { metadata, ...(msgStart && { opening: messages[0] }), turns: [] } : undefined;
  const defaultUserName = userName ?? readUserName(options.fallbackUserName);

  const commitTurn = (userMessage: string | undefined, aiMsg: RawStMessage | null) => {
    const rawNarrative = aiMsg && typeof aiMsg.mes === 'string' ? aiMsg.mes : '';
    const selected = aiMsg ? activeIndex(aiMsg) : -1;
    // A player-only floor has no reply to carry the mark, so its own rows do.
    const reply = aiMsg ? readReply(aiMsg, rawNarrative, selected, true, options.includeHidden)
      : { narrative: '', ...(pendingUserState && { statData: pendingUserState }),
        ...(options.includeHidden && pendingUserRows.some(row => record(row.extra)?.tavern_hidden_turn === true)
          && { hidden: true as const }) };
    const createdAt = parseIsoTimestamp(
      aiMsg?.send_date ?? pendingUserDate,
      fallbackBaseMs + turnIndex,
    );
    const ts = new Date(createdAt).getTime();

    const turn: StoryTurn = {
      turnId: `turn-${ts}-${turnIndex}`,
      index: turnIndex,
      ...(userMessage !== undefined ? { userMessage } : {}),
      ...(pendingUserName ? { userName: pendingUserName } : {}),
      ...(aiMsg === null ? { userOnly: true } : {}),
      ...reply,
      createdAt,
    };

    if (turn.statData) statDataTurnCount += 1;
    if (aiMsg && options.includeSwipes)
      Object.assign(turn, extractSwipes(aiMsg, selected, reply, options.includeHidden));

    turns.push(turn);
    turnIndex += 1;
  };

  const flushTurn = (aiMsg: RawStMessage | null) => {
    sources?.turns.push({ users: pendingUserRows, reply: aiMsg });
    commitTurn(pendingUserParts.length > 0 ? pendingUserParts.join('\n\n') : undefined, aiMsg);
    pendingUserRows = [];
    pendingUserParts = [];
    pendingUserDate = undefined;
    pendingUserName = undefined;
    pendingUserState = undefined;
  };

  for (let i = msgStart; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.is_user === true) {
      const name = readUserName(msg.name) ?? defaultUserName;
      const standalone = record(msg.extra)?.tavern_user_only === true;
      if (pendingUserParts.length > 0 && (standalone || pendingUserName !== name)) flushTurn(null);
      pendingUserName = name;
      pendingUserState = readState(msg, 0, record(msg.extra)) ?? pendingUserState;
      pendingUserParts.push(typeof msg.mes === 'string' ? msg.mes : '');
      pendingUserRows.push(msg);
      if (pendingUserDate === undefined) {
        pendingUserDate = msg.send_date;
      }
      if (standalone) flushTurn(null);
    } else {
      flushTurn(msg);
    }
  }

  if (pendingUserParts.length > 0) flushTurn(null);

  return {
    turns,
    ...(chatVariables && { chatVariables }),
    ...(greetingState && { greetingState }),
    greetingIndex,
    skippedSystemCount,
    skippedInvalidLines,
    statDataTurnCount,
    characterName,
    userName,
    ...(sources && { sources }),
  };
}
