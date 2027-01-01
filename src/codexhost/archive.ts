import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { openingDigest } from '../core/st-chat-importer.js';
import { exportPairedHistory, openingTemplate, parsePairedHistory, type PairedHistory } from './paired-history.js';
import { storedGoals, type PlotGoalRecord } from './plot-goals.js';
import { ROLE_SLUG } from './roles.js';
import { activateCandidate, candidatesOf, harnesses, MODEL_OPTION, type Floor, type Story } from './store.js';

// Host's own archive (story.export, version 1) restored as a new playthrough of the same card.
// Every field is checked: an archive is a file from disk, not something this backend wrote just now.

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// JSON.parse makes "__proto__" an own key; copying it by assignment would replace a prototype.
function safeJson(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, child]) => !UNSAFE_KEYS.has(key) && safeJson(child));
}

const plainObject = z.custom<Record<string, unknown>>(
  value => !!value && typeof value === 'object' && !Array.isArray(value) && safeJson(value), '不是普通对象');
const name = z.string().trim().min(1).refine(v => [...v].length <= 64, '超过 64 字');
const option = z.string().regex(MODEL_OPTION);

const candidate = z.object({
  harness: z.enum(harnesses), text: z.string(), state: plainObject,
  memorySummary: z.string().optional(), reasoning: z.string().optional(), imported: z.literal(true).optional(),
  hidden: z.literal(true).optional(),
  matchedLoreCount: z.number().int().min(0).optional(), durationMs: z.number().min(0).optional(),
  model: option.optional(), thinking: option.optional(), writerRole: z.string().regex(ROLE_SLUG).optional(),
  modelVerified: z.literal(true).optional(), requestedModel: option.optional(), requestedThinking: option.optional(),
});

// key, thread and writerThread belonged to the original playthrough's sessions and are not restored.
const floor = candidate.extend({
  input: z.string(), userOnly: z.literal(true).optional(), userState: z.literal(true).optional(), player: name.optional(), turnId: z.string().max(200).optional(),
  startedAt: z.number().finite().optional(),
  candidates: z.array(candidate).min(1).optional(), activeCandidate: z.number().int().min(0).optional(),
});

const chatVariables = z.custom<Record<string, string>>(value => plainObject.safeParse(value).success &&
  Object.values(value as object).every(v => typeof v === 'string') && Object.keys(value as object).length <= 200 &&
  Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024, '聊天变量无效');

// Only non-string JSON values produced by the helper codec may be decoded.
function validMarker(vars: Record<string, string>, key: string) {
  if (!Object.hasOwn(vars, key) || !key || key !== key.trim() || [...key].length > 256 || /[{}\n]|::/.test(key)) return false;
  try {
    const value = JSON.parse(vars[key]);
    return typeof value !== 'string' && safeJson(value) && JSON.stringify(value) === vars[key];
  } catch { return false; }
}

const archive = z.object({
  version: z.literal(1), cardName: z.string().optional(),
  greetingIndex: z.number().int().min(0).optional(), initState: plainObject.optional(),
  chatVariables: chatVariables.optional(), helperJsonKeys: z.array(z.string()).max(200).optional(), floors: z.array(floor),
  // Checked separately: a damaged chapter record or goal ledger must not stop the archive from restoring.
  pairedHistory: z.unknown().optional(), plotGoals: z.unknown().optional(),
}).refine(({ chatVariables = {}, helperJsonKeys = [] }) =>
  new Set(helperJsonKeys).size === helperJsonKeys.length && helperJsonKeys.every(key => validMarker(chatVariables, key)),
  { path: ['helperJsonKeys'] });

export type RestoredArchive = Pick<z.infer<typeof archive>, 'cardName' | 'greetingIndex' | 'initState' | 'chatVariables' | 'helperJsonKeys'> &
  { floors: Floor[]; pairedHistory?: PairedHistory; plotGoals?: PlotGoalRecord[] };

export function parseArchive(json: string): RestoredArchive {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw Error('存档不是有效的 JSON。'); }
  const result = archive.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw Error('存档格式不符' + (issue.path.length ? '（' + issue.path.join('.') + '）' : '') + '，请选择本插件导出的存档。');
  }
  const { floors, pairedHistory: saved, plotGoals, ...rest } = result.data;
  const pairedHistory = parsePairedHistory(saved);
  return { ...rest, ...(pairedHistory && { pairedHistory }), ...storedGoals(plotGoals), floors: floors.map((f, i) => {
    const { candidates, activeCandidate, input, player, turnId, startedAt, ...active } = f;
    const restored: Floor = { key: randomUUID(), thread: '', input, ...active,
      ...(player && { player }), ...(turnId && { turnId }), ...(startedAt !== undefined && { startedAt }) };
    if (f.userState && !f.userOnly) throw Error('独立玩家状态必须属于玩家消息。');
    if (f.userOnly) {
      if (f.text || candidates || activeCandidate !== undefined) throw Error('独立玩家消息不能包含角色回复或候选。');
      return restored;
    }
    if (!candidates) return restored;
    const index = activeCandidate ?? 0;
    if (index >= candidates.length) throw Error(`存档第 ${i + 1} 楼的当前候选不存在。`);
    return activateCandidate(restored, candidates, index);
  }) };
}

export function archiveJson(s: Story, extra: { opening: string; floors: unknown[] }) {
  const keys = [...new Set(s.helperJsonKeys)].filter(key => validMarker(s.chatVariables, key)).sort();
  return JSON.stringify({
    ...(keys.length && { helperJsonKeys: keys }),
    // The whole record, stale chapters included: the archive keeps every draft they may match again.
    ...(s.pairedHistory && { pairedHistory: s.pairedHistory }),
    ...(s.plotGoals && { plotGoals: s.plotGoals }),
    version: 1, exportedAt: new Date().toISOString(), cardName: s.card.name,
    playthroughName: s.playthroughName, player: s.player, opening: extra.opening,
    greetingIndex: s.greetingIndex, initState: s.initState, chatVariables: s.chatVariables,
    state: s.floors.at(-1)?.state ?? s.initState, floors: extra.floors,
  });
}

// A SillyTavern chat file: a metadata header, then one line per message. Each reply carries every
// candidate as a swipe, with per-swipe reasoning in swipe_info and MVU data in variables, which is how
// SillyTavern and MVU store them. Floor summaries ride in extra, which SillyTavern keeps untouched.
export function stChatJsonl(s: Story, opening: string) {
  const time = (ms?: number) => new Date(ms !== undefined && Number.isFinite(ms) ? ms : Date.now()).toISOString();
  // Upstream's key for a floor kept out of the context.
  const mark = (c: { hidden?: true }) => c.hidden && { tavern_hidden_turn: true };
  const extra = (c: { reasoning?: string; memorySummary?: string; hidden?: true }) => ({
    ...mark(c), ...(c.reasoning && { reasoning: c.reasoning }), ...(c.memorySummary && {
      memory_summary: c.memorySummary, tavern_memory_summary: c.memorySummary,
    }) });
  // Decode marked keys only. Strings that look like JSON must stay strings.
  const variables: Record<string, unknown> = { ...s.chatVariables };
  for (const key of s.helperJsonKeys ?? []) {
    if (validMarker(s.chatVariables, key)) variables[key] = JSON.parse(s.chatVariables[key]);
  }
  const history = exportPairedHistory(s);
  const lines: object[] = [{
    user_name: s.player, character_name: s.card.name, create_date: time(s.floors[0]?.startedAt),
    chat_metadata: { variables, ...(history && { tavern_paired_history: history }) },
  }];
  // Upstream checks the opening of a chapter record against the card's own greetings, so those are written
  // as upstream writes them. Not with EJS among them: SillyTavern fills in name macros itself, but would
  // show EJS as written. The Host knows its rendered opening by the marker either way.
  const greetings = [s.card.firstMessage, ...(s.card.alternateGreetings ?? [])];
  const asCard = !!history && !greetings.some(text => text.includes('<%'));
  if (asCard || opening.trim()) {
    const template = openingTemplate(s.card, s.greetingIndex);
    const mes = asCard ? template : opening;
    const swipes = asCard ? greetings : [opening];
    const marker = { index: s.greetingIndex, digest: openingDigest(template, mes) };
    lines.push({ name: s.card.name, is_user: false, is_system: false, send_date: time(s.floors[0]?.startedAt),
      mes, extra: { tavern_host_opening: marker }, swipe_id: asCard ? s.greetingIndex : 0, swipes,
      variables: swipes.map(() => ({ stat_data: s.initState })) });
  }
  for (const f of s.floors) {
    const at = time(f.startedAt);
    if (f.input || f.userOnly) lines.push({ name: f.player ?? s.player, is_user: true, is_system: false,
      send_date: at, mes: f.input, ...(f.userState && { variables: [{ stat_data: f.state }] }),
      extra: f.userOnly ? { tavern_user_only: true, ...mark(f) } : {} });
    if (f.userOnly) continue;
    const candidates = candidatesOf(f);
    lines.push({ name: s.card.name, is_user: false, is_system: false, send_date: at, mes: f.text, extra: extra(f),
      swipe_id: f.activeCandidate ?? 0, swipes: candidates.map(c => c.text),
      swipe_info: candidates.map(c => ({ send_date: at, extra: extra(c) })),
      variables: candidates.map(c => ({ stat_data: c.state })) });
  }
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n';
}
