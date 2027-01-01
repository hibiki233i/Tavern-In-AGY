import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, SETUP, Studio, type Runner } from '../src/codexhost/backend.js';
import { composePrompt } from '../src/codexhost/composer.js';
import { selectSummaries } from '../src/codexhost/paired-history.js';
import { parseSillyTavernChatJsonl } from '../src/core/st-chat-importer.js';

const dirs: string[] = [];
beforeEach(() => {
  const host = mkdtempSync(join(tmpdir(), 'tavern-test-host-'));
  dirs.push(host);
  vi.stubEnv('CODEXHOST_DATA_DIR', host);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPENING = '渡船靠在旧码头。';
const card = { data: { name: '青禾', description: '渡口守夜人', first_mes: OPENING,
  alternate_greetings: ['雨夜，{{user}}敲响了{{char}}的门。'] } };

const two = (n: number) => String(n).padStart(2, '0');
const leafText = (n: number) => `〔叶${two(n)}〕船夫记下了这一程的见闻与各人的打算。`;
const leaf = (n: number) => ({ id: 'l' + n, text: leafText(n), swipe: 0 });
const playerRow = (n: number): Record<string, any> => ({ is_user: true, mes: `〔行${two(n)}〕` });
const replyRow = (n: number): Record<string, any> =>
  ({ mes: `〔文${two(n)}〕`, extra: { bbs_leaf: leaf(n), tavern_memory_summary: leafText(n) } });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const group = (id: string, from: number, to: number, text: string) =>
  ({ id, level: 1, childIds: range(from, to).map(n => 'l' + n), text });
const ONE = '〔章一〕众人渡河。', TWO = '〔章二〕夜泊芦苇荡。', THREE = '〔章三〕抵达渡口集市。', ROOT = '〔总章〕渡河并夜泊。';
const groups = () => [group('p1', 1, 4, ONE), group('p2', 5, 8, TWO), group('p3', 9, 12, THREE)];
const rootGroup = () => ({ id: 'root', level: 2, childIds: ['p1', 'p2'], text: ROOT });

type Chat = { count?: number; summaries?: unknown; opening?: Record<string, unknown>;
  rows?: Record<string, any>[]; metadata?: Record<string, unknown> };
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n');
const floorRows = (count: number) => range(1, count).flatMap(n => [playerRow(n), replyRow(n)]);
const chat = ({ count = 20, summaries = groups(), opening = { mes: OPENING }, rows = floorRows(count), metadata }: Chat = {}) =>
  lines([{ user_name: '旅人', chat_metadata: metadata ?? { baibai_book: { summaries } } }, opening, ...rows]);

function host(data: object = card) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-paired-'));
  dirs.push(dir);
  const sent: string[] = [];
  const replies = new Map<string, any>();
  const run: Runner = async (args, input) => {
    const [, action, id] = args;
    const base = { threadId: id, harnessId: 'claude-code' };
    if (action === 'send') {
      sent.push(input!);
      const turnId = 't' + sent.length;
      replies.set(id, { status: 'running', turn: { turnId, status: 'running' } });
      return { ...base, status: 'running', turnId };
    }
    return { ...base, ...(replies.get(id) ?? { status: 'completed', turn: { turnId: 'init', status: 'completed' },
      totalTurns: 1, turns: [{ messages: [{ role: 'user', text: SETUP }] }] }) };
  };
  const studio = new Studio(dir, run);
  const finish = (thread: string, text: string) => replies.set(thread, { status: 'completed',
    turn: { turnId: replies.get(thread).turn.turnId, status: 'completed' }, result: { availability: 'available', text } });
  const base = studio.create({ json: JSON.stringify(data), player: '旅人' });
  return { dir, studio, sent, finish, base, run };
}

const MEMORY = { memoryEnabled: true, recentFullFloors: 2, layeredSummary: true };
function imported(jsonl = chat(), settings: object = {}, data: object = card) {
  const f = host(data);
  const result = f.studio.importChat({ id: f.base.id, revision: 0, jsonl });
  const id = result.story.id;
  f.studio.configure({ id, revision: f.studio.get({ id }).revision, ...MEMORY, ...settings });
  return { ...f, id, result };
}
type Imported = ReturnType<typeof imported>;

const rev = (studio: Studio, id: string) => ({ id, revision: studio.get({ id }).revision });
const prompt = (studio: Studio, id: string, input = '查看船票') =>
  studio.preview({ ...rev(studio, id), input, harness: 'claude-code' });
const detail = (studio: Studio, id: string, input = '查看船票') =>
  studio.previewDetail({ ...rev(studio, id), input, harness: 'claude-code' });
/** The history section only: what stands between the opening and the current state. */
const history = (text: string) => text.split('【近期剧情】\n')[1].split('\n【当前状态】')[0];
const count = (text: string, part: string) => text.split(part).length - 1;
const chapter = (from: number, to: number, text: string) => `[第 ${from}–${to} 楼章节总结] ${text}`;
const floorLine = (n: number, text = leafText(n)) => `[第 ${n} 楼摘要] ${text}`;
const prose = (n: number) => `旅人：〔行${two(n)}〕\n青禾：〔文${two(n)}〕`;
const expected = (parts: string[], from = 19, to = 20) => [...parts, ...range(from, to).map(prose)].join('\n');
const perFloor = (from: number, to: number) => range(from, to).map(n => floorLine(n));

/** Every floor must reach the writer exactly once: as its own summary, inside one chapter, or in full. */
function representedOnce(text: string, chapters: [number, number, string][], total = 20, window = 2) {
  for (let n = 1; n <= total; n++) {
    const inChapter = chapters.filter(([from, to]) => n >= from && n <= to).length;
    const full = n > total - window;
    expect([n, count(text, `〔叶${two(n)}〕`)]).toEqual([n, inChapter || full ? 0 : 1]);
    expect([n, count(text, `〔文${two(n)}〕`)]).toEqual([n, full ? 1 : 0]);
  }
  for (const [, , body] of chapters) expect(count(text, body)).toBe(1);
}

function exported(studio: Studio, id: string, format: 'archive' | 'jsonl') {
  const begun = studio.exportBegin({ id, format });
  return Buffer.concat(range(0, begun.chunkCount - 1).map(index =>
    Buffer.from(studio.downloads.chunk({ downloadId: begun.downloadId, index }).data, 'base64'))).toString();
}
const saved = (f: { dir: string }, id: string) =>
  JSON.parse(readFileSync(join(f.dir, 'stories-v1.json'), 'utf8')).find((s: { id: string }) => s.id === id);

// --- The prompt without this feature. These two pass against the code before it. ---

it('keeps the history word for word when the switch is off', () => {
  const f = imported(chat(), { layeredSummary: false });
  expect(history(prompt(f.studio, f.id))).toBe(expected(perFloor(1, 18)));
});

it('keeps the prompt word for word when the imported chat carries no chapter summaries', () => {
  const f = imported(chat({ metadata: {} }));
  const on = prompt(f.studio, f.id);
  expect(history(on)).toBe(expected(perFloor(1, 18)));
  f.studio.configure({ ...rev(f.studio, f.id), layeredSummary: false });
  expect(prompt(f.studio, f.id)).toBe(on);
  expect(f.studio.get({ id: f.id }).pairedHistory).toBeUndefined();
  expect('pairedHistoryInfo' in f.studio.view(f.studio.get({ id: f.id }))).toBe(false);
});

it('has no effect while the memory summary is off', () => {
  const f = imported(chat(), { memoryEnabled: false });
  const on = prompt(f.studio, f.id);
  expect(on).not.toContain('章节总结');
  f.studio.configure({ ...rev(f.studio, f.id), layeredSummary: false });
  expect(prompt(f.studio, f.id)).toBe(on);
});

// --- Selection. ---

it('injects each imported floor exactly once, keeping the newest eight summaries per floor', () => {
  const f = imported();
  const text = prompt(f.studio, f.id);
  expect(history(text)).toBe(expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]));
  representedOnce(text, [[1, 4, ONE], [5, 8, TWO]]);
  // The third chapter reaches into the protected eight.
  expect(text).not.toContain(THREE);
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 3, usable: 3 });
});

it('takes a chapter that ends on the protected boundary and never one inside the full-text window', () => {
  const summaries = [group('p1', 1, 4, ONE), group('p2', 5, 10, TWO), group('p3', 11, 20, THREE)];
  const f = imported(chat({ summaries }));
  expect(history(prompt(f.studio, f.id)))
    .toBe(expected([chapter(1, 4, ONE), chapter(5, 10, TWO), ...perFloor(11, 18)]));
  f.studio.configure({ ...rev(f.studio, f.id), recentFullFloors: 3 });
  const text = prompt(f.studio, f.id);
  // Floor 18 is now sent in full, so the chapter ending on floor 10 crosses the protected summaries.
  expect(history(text)).toBe(expected([chapter(1, 4, ONE), ...perFloor(5, 17)], 18, 20));
});

it('prefers the longest chapter on an ending, then a smaller one, then the floors themselves', () => {
  const f = imported(chat({ summaries: [...groups(), rootGroup()] }));
  const text = prompt(f.studio, f.id);
  expect(history(text)).toBe(expected([chapter(1, 8, ROOT), ...perFloor(9, 18)]));
  representedOnce(text, [[1, 8, ROOT]]);
  // A higher summary that is not shorter than its floors gives way to its children.
  const long = { ...rootGroup(), text: '〔总章〕' + '长'.repeat(400) };
  const g = imported(chat({ summaries: [...groups(), long] }));
  expect(history(prompt(g.studio, g.id)))
    .toBe(expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]));
  // The same for a leaf-level chapter, which then falls back to one line per floor.
  const h = imported(chat({ summaries: [group('p1', 1, 4, '长'.repeat(400)), group('p2', 5, 8, TWO)] }));
  expect(history(prompt(h.studio, h.id)))
    .toBe(expected([...perFloor(1, 4), chapter(5, 8, TWO), ...perFloor(9, 18)]));
});

it('compares a chapter with its floor lines in UTF-8 bytes and needs it to be shorter', () => {
  const size = Buffer.byteLength(perFloor(1, 4).join('\n')) - Buffer.byteLength(chapter(1, 4, ''));
  const body = (bytes: number) => 'a'.repeat(bytes);
  const equal = imported(chat({ summaries: [group('p1', 1, 4, body(size))] }));
  expect(history(prompt(equal.studio, equal.id))).toBe(expected(perFloor(1, 18)));
  const shorter = imported(chat({ summaries: [group('p1', 1, 4, body(size - 1))] }));
  expect(history(prompt(shorter.studio, shorter.id)))
    .toBe(expected([chapter(1, 4, body(size - 1)), ...perFloor(5, 18)]));
});

it('counts a chapter as one summary entry and reports the floors actually left out', () => {
  const f = imported();
  const at = (summaryFloors: number) => {
    f.studio.configure({ ...rev(f.studio, f.id), summaryFloors });
    const result = detail(f.studio, f.id);
    return [history(result.prompt), result.truncatedFloors] as const;
  };
  expect(at(5)).toEqual([expected(perFloor(14, 18)), 13]);
  expect(at(10)).toEqual([expected(perFloor(9, 18)), 8]);
  expect(at(11)).toEqual([expected([chapter(5, 8, TWO), ...perFloor(9, 18)]), 4]);
  expect(at(12)).toEqual([expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]), 0]);
  expect(at(0)).toEqual([range(19, 20).map(prose).join('\n'), 18]);
});

it('cleans the older floors a chapter lets the summary limit reach', () => {
  // Floor 20 lies further back than the window prepareTurn cleans by default (256 floors).
  const rows = floorRows(300);
  rows[39] = { mes: '〔文20〕<options>〔菜单〕</options>' };
  const f = imported(chat({ rows, summaries: [group('p1', 30, 290, ONE)] }), { summaryFloors: 30 });
  const result = detail(f.studio, f.id);
  expect(history(result.prompt)).toBe(expected([...perFloor(9, 19), floorLine(20, '〔文20〕'), ...perFloor(21, 29),
    chapter(30, 290, ONE), ...perFloor(291, 298)], 299, 300));
  expect(result.truncatedFloors).toBe(8);
});

it('drops a whole chapter when the byte limit trims the oldest entry', () => {
  const f = imported();
  const full = detail(f.studio, f.id);
  const data = (f.studio as unknown as { data: Parameters<typeof composePrompt>[2] }).data;
  const trimmed = composePrompt(f.studio.get({ id: f.id }), '查看船票', data, { byteLimit: full.bytes - 1 });
  expect(history(trimmed.prompt)).toBe(expected([chapter(5, 8, TWO), ...perFloor(9, 18)]));
  expect(trimmed.truncatedFloors).toBe(4);
});

it('keeps in-chat depth where it was when a chapter replaces its floors', () => {
  // 2 full floors are 4 messages; floors 9–18 weigh 20; each chapter weighs the 8 messages it covers.
  const f = imported(chat(), { authorsNote: '〔注〕', authorsNoteEnabled: true, authorsNoteDepth: 33 });
  const note = '【作者注释】〔注〕';
  expect(history(prompt(f.studio, f.id))).toBe(expected(
    [chapter(1, 4, ONE), note, chapter(5, 8, TWO), ...perFloor(9, 18)]));
  f.studio.configure({ ...rev(f.studio, f.id), layeredSummary: false });
  expect(history(prompt(f.studio, f.id))).toBe(expected(
    [...perFloor(1, 4), note, ...perFloor(5, 18)]));
  // A depth that would fall inside a chapter lands before it, never further towards the end.
  f.studio.configure({ ...rev(f.studio, f.id), layeredSummary: true, authorsNoteDepth: 27 });
  expect(history(prompt(f.studio, f.id))).toBe(expected(
    [chapter(1, 4, ONE), note, chapter(5, 8, TWO), ...perFloor(9, 18)]));
});

it('uses only chapters that lie wholly after the floors the table already covers', async () => {
  const f = imported(chat({ summaries: [...groups(), rootGroup()] }),
    { memoryLongTermMode: 'table_db_takeover', tableDbConfig: { enabled: true } });
  const { applyTableFillOutput, readTableDbState, writeTableDbState } =
    await import('../src/codexhost/memory-addons.js');
  const fill = (ordinal: number) => {
    const db = readTableDbState(f.dir, f.studio.get({ id: f.id }));
    applyTableFillOutput(db, '<tableEdit><!--\ninsertRow(0, {"0":"雨天"})\n--></tableEdit>',
      ordinal, ['sheet_global_state'], 'thread');
    writeTableDbState(f.dir, db);
  };
  const floors = () => { const text = history(prompt(f.studio, f.id)); return text.slice(text.indexOf('[第 ')); };
  // Ordinal 1 is the opening, so ordinal 5 covers floors 1–4: the level-2 summary straddles it.
  fill(5);
  expect(floors()).toBe(expected([chapter(5, 8, TWO), ...perFloor(9, 18)]));
  fill(7);
  expect(floors()).toBe(expected(perFloor(7, 18)));
});

it('treats the opening as the first child of the first chapter', () => {
  const summaries = groups();
  summaries[0].childIds.unshift('intro');
  const opening = { mes: OPENING, extra: { bbs_leaf: { id: 'intro', text: '开场：渡船靠岸。' } } };
  const f = imported(chat({ summaries, opening }));
  expect(history(prompt(f.studio, f.id)))
    .toBe(expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]));
  expect(saved(f, f.id).pairedHistory.openingId).toBe('intro');
  // Without the opening's own leaf that chapter has a missing child.
  const g = imported(chat({ summaries }));
  expect(history(prompt(g.studio, g.id))).toBe(expected([...perFloor(1, 4), chapter(5, 8, TWO), ...perFloor(9, 18)]));
});

it('restores floors 柏宝书 hid and still refuses notices, omitted rows and standalone player messages', () => {
  const rows = floorRows(20).map((row, i) => i >= 16 ? row
    : { ...row, is_system: true, extra: { ...row.extra, bbs_hidden: true } });
  const opening = { mes: OPENING, is_system: true, extra: { bbs_hidden: true } };
  const f = imported(chat({ rows, opening }));
  expect(f.result.importedFloors).toBe(20);
  expect(f.result.skippedLines).toBe(0);
  expect(f.studio.get({ id: f.id }).floors[0]).toMatchObject({ input: '〔行01〕', text: '〔文01〕' });
  expect(history(prompt(f.studio, f.id)))
    .toBe(expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]));

  const withFloor2 = (extra: object) => {
    const changed = floorRows(20);
    changed[3] = { ...changed[3], extra: { ...changed[3].extra, ...extra } };
    return imported(chat({ rows: changed }));
  };
  for (const extra of [{ bbs_omit: true }, { bbs_internal_notice: true },
    { bbs_leaf: { ...leaf(2), swipe: 1 } }, { bbs_leaf: { ...leaf(2), seed: true } }]) {
    const g = withFloor2(extra);
    expect(history(prompt(g.studio, g.id))).toBe(expected([...perFloor(1, 4), chapter(5, 8, TWO), ...perFloor(9, 18)]));
  }

  // A floor hidden by hand comes in hidden: neither it nor its chapter is told until it is restored.
  const marked = withFloor2({ tavern_hidden_turn: true });
  expect(history(prompt(marked.studio, marked.id)))
    .toBe(expected([...perFloor(1, 1), ...perFloor(3, 4), chapter(5, 8, TWO), ...perFloor(9, 18)]));
  marked.studio.setHidden({ ...rev(marked.studio, marked.id), floors: '2', hidden: false });
  expect(history(prompt(marked.studio, marked.id)))
    .toBe(expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]));

  // A player message on its own interrupts the run of floors a chapter may cover.
  const standalone = floorRows(20);
  standalone.splice(4, 0, { is_user: true, mes: '〔独白〕', extra: { tavern_user_only: true } });
  const h = imported(chat({ rows: standalone }));
  expect(h.result.importedFloors).toBe(21);
  const text = prompt(h.studio, h.id);
  expect(text).not.toContain(ONE);
  expect(count(text, '〔独白〕')).toBe(1);
  expect(text).toContain(chapter(6, 9, TWO));

  // A system notice that stays skipped makes the chapter record unusable, as upstream does.
  const notice = floorRows(20);
  notice.splice(2, 0, { mes: '系统提示', is_system: true, extra: { type: 'comment' } });
  const n = imported(chat({ rows: notice }));
  expect(n.result.skippedLines).toBe(1);
  expect(n.studio.get({ id: n.id }).pairedHistory).toBeUndefined();
  expect(history(prompt(n.studio, n.id))).toBe(expected(perFloor(1, 18)));
  // Hidden by hand, not by 柏宝书: still skipped.
  expect(f.studio.get({ id: f.id }).floors).toHaveLength(20);
  const plain = floorRows(3).map((row, i) => i ? row : { ...row, is_system: true });
  expect(imported(chat({ rows: plain })).result.skippedLines).toBe(1);
});

it('leaves the core importer unchanged unless asked', () => {
  const rows = floorRows(2).map((row, i) => i > 1 ? row
    : { ...row, is_system: true, extra: { ...row.extra, bbs_hidden: true } });
  const result = parseSillyTavernChatJsonl(chat({ rows }), { greetings: [OPENING] });
  expect(result.skippedSystemCount).toBe(2);
  expect(result.turns).toHaveLength(1);
  expect('sources' in result).toBe(false);
});

it('selects entries for a floor range under a count or a character budget', () => {
  const line = (i: number) => `楼${i + 1}：` + '字'.repeat(10);
  const spans = [{ start: 1, end: 4, text: '甲' }, { start: 5, end: 8, text: '乙' }];
  const pick = (extra: object) => selectSummaries({ spans, from: 0, to: 12, protect: 2, line, ...extra })
    .map(e => [e.start, e.end]);
  expect(pick({})).toEqual([[0, 4], [4, 8], [8, 9], [9, 10], [10, 11], [11, 12]]);
  expect(pick({ maxEntries: 5 })).toEqual([[4, 8], [8, 9], [9, 10], [10, 11], [11, 12]]);
  expect(pick({ from: 2 })).toEqual([[2, 3], [3, 4], [4, 8], [8, 9], [9, 10], [10, 11], [11, 12]]);
  // Four lines of 13–14 characters plus their separators, then no room for the chapter.
  expect(pick({ maxChars: 60 })).toEqual([[8, 9], [9, 10], [10, 11], [11, 12]]);
  const entries = selectSummaries({ spans, from: 0, to: 12, protect: 2, line, maxChars: 80 });
  expect(entries[0]).toEqual({ start: 4, end: 8, text: chapter(5, 8, '乙') });
  expect(entries.map(e => e.text).join('\n').length).toBeLessThanOrEqual(80);
});

// --- The chapter record follows the text, not the position in time. ---

const LAYERED = expected([chapter(1, 4, ONE), chapter(5, 8, TWO), ...perFloor(9, 18)]);
const record = (f: Imported, id = f.id) => saved(f, id).pairedHistory;

it('stops using a chapter on another candidate and uses it again on the original one (A→B→A)', () => {
  const rows = floorRows(20);
  rows[3] = { ...rows[3], swipes: ['〔文02〕', '〔改02〕'], swipe_id: 0,
    swipe_info: [{ extra: { tavern_memory_summary: leafText(2) } }, { extra: {} }] };
  const f = imported(chat({ rows }));
  const original = record(f);
  expect(history(prompt(f.studio, f.id))).toBe(LAYERED);
  f.studio.selectCandidate({ ...rev(f.studio, f.id), floorIndex: 2, candidateIndex: 1 });
  expect(history(prompt(f.studio, f.id))).toBe(expected([floorLine(1), floorLine(2, '〔改02〕'), ...perFloor(3, 4),
    chapter(5, 8, TWO), ...perFloor(9, 18)]));
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 3, usable: 2 });
  expect(record(f)).toEqual(original);
  f.studio.selectCandidate({ ...rev(f.studio, f.id), floorIndex: 2, candidateIndex: 0 });
  expect(history(prompt(f.studio, f.id))).toBe(LAYERED);
});

it('falls back for an edited floor and recovers when the same text and summary return', () => {
  const f = imported();
  const original = record(f);
  const edit = (input: string, text: string) =>
    f.studio.editFloor({ ...rev(f.studio, f.id), floorIndex: 6, input, text });
  // An edit without a summary tag drops the floor's summary, as before.
  edit('〔行06〕', '〔改06〕');
  expect(history(prompt(f.studio, f.id))).toBe(expected([chapter(1, 4, ONE),
    ...perFloor(5, 5), floorLine(6, '〔改06〕'), ...perFloor(7, 18)]));
  expect(record(f)).toEqual(original);
  const tagged = `〔文06〕<memory_summary>${leafText(6)}</memory_summary>`;
  edit('换了行动', tagged);
  expect(history(prompt(f.studio, f.id))).toBe(expected([chapter(1, 4, ONE), ...perFloor(5, 18)]));
  edit('〔行06〕', tagged);
  expect(history(prompt(f.studio, f.id))).toBe(LAYERED);
});

// Plays floors through a bound thread, as a player would after rolling back.
async function play(f: Imported, thread: string, replies: string[]) {
  await f.studio.bind({ ...rev(f.studio, f.id), thread, harness: 'claude-code' });
  for (const reply of replies) {
    await f.studio.start({ ...rev(f.studio, f.id), thread, harness: 'claude-code', input: '继续' });
    f.finish(thread, reply);
    await f.studio.sync({ id: f.id });
  }
}
const newer = (n: number) => range(1, n).map(i => `新的一程${i}。`);

it('invalidates a chapter on a regenerated floor and keeps the record for the earlier draft', async () => {
  const f = imported();
  const original = record(f);
  f.studio.rollback({ ...rev(f.studio, f.id), keepFloors: 4 });
  const thread = 'cc1';
  await f.studio.bind({ ...rev(f.studio, f.id), thread, harness: 'claude-code' });
  await f.studio.regenerate({ ...rev(f.studio, f.id), thread, harness: 'claude-code' });
  f.finish(thread, '重抽后的第四楼。');
  await f.studio.sync({ id: f.id });
  expect(f.studio.get({ id: f.id }).floors[3].text).toBe('重抽后的第四楼。');
  await play(f, 'cc2', newer(10));
  expect(prompt(f.studio, f.id)).not.toContain(ONE);
  expect(history(prompt(f.studio, f.id)).split('\n')[3]).toBe('[第 4 楼摘要] 重抽后的第四楼。');
  expect(record(f)).toEqual(original);
  f.studio.selectCandidate({ ...rev(f.studio, f.id), floorIndex: 4, candidateIndex: 0 });
  expect(history(prompt(f.studio, f.id)).split('\n')[0]).toBe(chapter(1, 4, ONE));
});

it('keeps only the chapters that still match after a rollback and new floors', async () => {
  const f = imported(chat({ summaries: [...groups(), rootGroup()] }));
  const original = record(f);
  f.studio.rollback({ ...rev(f.studio, f.id), keepFloors: 8 });
  await play(f, 'cc1', newer(10));
  let text = prompt(f.studio, f.id);
  expect(history(text).split('\n')[0]).toBe(chapter(1, 8, ROOT));
  expect(text).toContain('[第 9 楼摘要] 新的一程1。');
  expect(record(f)).toEqual(original);
  f.studio.rollback({ ...rev(f.studio, f.id), keepFloors: 6 });
  await play(f, 'cc2', newer(12));
  text = prompt(f.studio, f.id);
  expect(history(text).split('\n').slice(0, 2)).toEqual([chapter(1, 4, ONE), floorLine(5)]);
  expect(text).not.toContain(TWO);
  expect(text).not.toContain(ROOT);
  expect(record(f)).toEqual(original);
});

it.each([[6, [chapter(1, 4, ONE), floorLine(5)]], [10, [chapter(1, 4, ONE), chapter(5, 8, TWO)]]] as const)(
  'carries the record into a branch taken at floor %i', async (fromFloor, head) => {
    const f = imported();
    const original = record(f);
    const branch = f.studio.branch({ ...rev(f.studio, f.id), fromFloor }).story;
    const b = { ...f, id: branch.id };
    expect(record(b)).toEqual(original);
    await play(b, 'cc1', newer(12));
    const text = prompt(f.studio, b.id);
    expect(history(text).split('\n').slice(0, 2)).toEqual(head);
    expect(text).not.toContain(THREE);
    expect(history(prompt(f.studio, f.id))).toBe(LAYERED);
    expect(record(f)).toEqual(original);
  });

it('keeps the record across a restart', () => {
  const f = imported(chat({ summaries: [...groups(), rootGroup()] }));
  const before = prompt(f.studio, f.id);
  const resumed = new Studio(f.dir, f.run);
  expect(prompt(resumed, f.id)).toBe(before);
  expect(resumed.get({ id: f.id }).pairedHistory).toEqual(record(f));
  expect(resumed.view(resumed.get({ id: f.id })))
    .toMatchObject({ layeredSummary: true, pairedHistoryInfo: { chapters: 4, usable: 4 } });
});

// --- Files. ---

// Written by upstream v0.16.1's serializeSillyTavernChat (9182bdc). It pins the format and the stamp.
const UPSTREAM_BOOK = '{"version":1,"greeting":0,"leaves":[{"id":"l1","index":1,"stamp":"2b38a53c565a72ba72cddb9695a0e411399371cbbc7549b07d5f8e01af63e2a3","summary":"52475ad9ec0910ac066a5fc64b9cd05a3a3db3afcfeaa92315a8b59daba03b1b"},{"id":"l2","index":2,"stamp":"4181306bcfcc4505af4ad9606f158589a29231bab29c690905bcda9848bbc0db","summary":"8f82ddc9216babe1785b9fc073a682c31eabbb72ca67711c6528a51f48685644"},{"id":"l3","index":3,"stamp":"63f4facb9ea0ed52a0594716ea91eb5a57e3c4113ddaaad92e099c8215c63350","summary":"b2f0242c5774f736299da7bce77c416ed2d38df6b673e01b4466dd74314af6ba"},{"id":"l4","index":4,"stamp":"b3828428dadeb4ced33dc2199c2fcc202f2a7e1b044b40e3ad31b5d16fd80e05","summary":"e70a8f72fcde20200e8a3b538692218b9e5aa2199942a59f6d57f4611756c1e5"}],"parents":[{"id":"p1","level":1,"childIds":["l1","l2"],"text":"〔章一〕众人渡河。"},{"id":"p2","level":1,"childIds":["l3","l4"],"text":"〔章二〕夜泊芦苇荡。"}]}';
const upstreamLeaf = (i: number) => `〔叶0${i}〕船夫记下了这一程的见闻与各人的打算。`;
const upstreamChat = () => lines([
  { user_name: '旅人', character_name: '青禾', chat_metadata: { tavern_paired_history: JSON.parse(UPSTREAM_BOOK) } },
  { name: '青禾', is_user: false, is_system: false, mes: OPENING, swipes: [OPENING], swipe_id: 0, extra: {} },
  ...range(1, 4).flatMap(i => [
    { name: '旅人', is_user: true, is_system: false, mes: `〔行0${i}〕`, extra: {} },
    { name: '青禾', is_user: false, is_system: false, mes: `〔文0${i}〕`,
      extra: { tavern_memory_summary: upstreamLeaf(i) }, swipes: [`〔文0${i}〕`], swipe_id: 0,
      swipe_info: [{ extra: { tavern_memory_summary: upstreamLeaf(i) } }], variables: [{}] },
  ]),
]);
const header = (jsonl: string) => JSON.parse(jsonl.split('\n')[0]).chat_metadata;

it('reads an upstream export and writes the same portable record back', () => {
  const f = imported(upstreamChat());
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 2, usable: 2 });
  expect(JSON.stringify(header(exported(f.studio, f.id, 'jsonl')).tavern_paired_history)).toBe(UPSTREAM_BOOK);
});

it('drops a portable leaf whose text no longer matches its stamp', () => {
  const f = imported(upstreamChat().replace('"mes":"〔文01〕"', '"mes":"〔改01〕"')
    .replace('"swipes":["〔文01〕"]', '"swipes":["〔改01〕"]'));
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 2, usable: 1 });
  expect(header(exported(f.studio, f.id, 'jsonl')).tavern_paired_history.parents.map((p: { id: string }) => p.id))
    .toEqual(['p2']);
});

it('round-trips through JSONL without crossing drafts and writes no record once nothing is valid', () => {
  const f = imported(chat({ summaries: [...groups(), rootGroup()] }));
  const before = history(prompt(f.studio, f.id));
  const file = exported(f.studio, f.id, 'jsonl');
  const book = header(file).tavern_paired_history;
  expect(book).toMatchObject({ version: 1, greeting: 0 });
  expect(book.leaves.map((l: { index: number }) => l.index)).toEqual(range(1, 12));
  expect(book.leaves[0]).toEqual({ id: 'l1', index: 1, stamp: record(f).leaves[0].stamp, summary: record(f).leaves[0].summary });
  expect(file).not.toContain('bbs_leaf');
  const again = f.studio.importChat({ ...rev(f.studio, f.id), jsonl: file }).story.id;
  expect(history(prompt(f.studio, again))).toBe(before);
  expect(record(f, again).parents).toEqual(record(f).parents);
  expect(record(f, again).openingDigest).toBe(record(f).openingDigest);

  // One stale chapter leaves with the leaves only it referenced.
  f.studio.editFloor({ ...rev(f.studio, f.id), floorIndex: 2, input: '〔行02〕', text: '〔改02〕' });
  const partial = header(exported(f.studio, f.id, 'jsonl')).tavern_paired_history;
  expect(partial.parents.map((p: { id: string }) => p.id)).toEqual(['p2', 'p3']);
  expect(partial.leaves.map((l: { index: number }) => l.index)).toEqual(range(5, 12));
  for (const floorIndex of [6, 10]) f.studio.editFloor({ ...rev(f.studio, f.id), floorIndex, input: '改', text: '改' });
  expect(header(exported(f.studio, f.id, 'jsonl'))).not.toHaveProperty('tavern_paired_history');
  expect(record(f).parents).toHaveLength(4);
});

it('writes the card template as the opening line only when it exports a chapter record', () => {
  const opening = { mes: '雨夜，旅人敲响了青禾的门。', swipe_id: 1,
    swipes: [OPENING, '雨夜，旅人敲响了青禾的门。'], extra: {} };
  const f = imported(chat({ opening: { name: '青禾', ...opening } }));
  expect(f.studio.get({ id: f.id }).greetingIndex).toBe(1);
  expect(history(prompt(f.studio, f.id))).toContain(chapter(1, 4, ONE));
  const file = exported(f.studio, f.id, 'jsonl');
  const line = JSON.parse(file.split('\n')[1]);
  expect(line).toMatchObject({ mes: card.data.alternate_greetings[0], swipe_id: 1,
    swipes: [OPENING, card.data.alternate_greetings[0]] });
  const again = f.studio.importChat({ ...rev(f.studio, f.id), jsonl: file }).story.id;
  expect(f.studio.get({ id: again }).greetingIndex).toBe(1);
  expect(history(prompt(f.studio, again))).toContain(chapter(1, 4, ONE));
  // Without a record the opening line is the rendered text, as before.
  const plain = imported(chat({ opening: { name: '青禾', ...opening }, metadata: {} }));
  expect(JSON.parse(exported(plain.studio, plain.id, 'jsonl').split('\n')[1]))
    .toMatchObject({ mes: '雨夜，旅人敲响了青禾的门。', swipe_id: 0, swipes: ['雨夜，旅人敲响了青禾的门。'] });
});

it('keeps the record in a JSON archive, including stale chapters, and restores it', () => {
  const rows = floorRows(20);
  rows[3] = { ...rows[3], swipes: ['〔文02〕', '〔改02〕'], swipe_id: 0,
    swipe_info: [{ extra: { tavern_memory_summary: leafText(2) } }, { extra: {} }] };
  const f = imported(chat({ rows }));
  f.studio.selectCandidate({ ...rev(f.studio, f.id), floorIndex: 2, candidateIndex: 1 });
  const json = exported(f.studio, f.id, 'archive');
  expect(JSON.parse(json).pairedHistory).toEqual(record(f));
  // Restore over a story with no record of its own.
  const plain = f.studio.importArchive({ id: f.base.id, revision: f.studio.get({ id: f.base.id }).revision, json }).story.id;
  f.studio.configure({ ...rev(f.studio, plain), ...MEMORY });
  expect(record(f, plain)).toEqual(record(f));
  f.studio.selectCandidate({ ...rev(f.studio, plain), floorIndex: 2, candidateIndex: 0 });
  expect(history(prompt(f.studio, plain))).toBe(LAYERED);
});

it('never inherits the source story record through an import', () => {
  const f = imported();
  const json = JSON.parse(exported(f.studio, f.id, 'archive'));
  delete json.pairedHistory;
  const fromArchive = f.studio.importArchive({ ...rev(f.studio, f.id), json: JSON.stringify(json) }).story.id;
  expect(record(f, fromArchive)).toBeUndefined();
  const fromChat = f.studio.importChat({ ...rev(f.studio, f.id), jsonl: chat({ metadata: {} }) }).story.id;
  expect(record(f, fromChat)).toBeUndefined();
});

it('stops using the record after the opening or the card changes', async () => {
  const f = imported();
  const original = record(f);
  const empty = f.studio.branch({ ...rev(f.studio, f.id), fromFloor: 0 }).story.id;
  f.studio.configure({ ...rev(f.studio, empty), greetingIndex: 1 });
  expect(f.studio.view(f.studio.get({ id: empty })).pairedHistoryInfo).toEqual({ chapters: 3, usable: 0 });
  const next = JSON.stringify({ data: { ...card.data, first_mes: '换了一张卡的开场。' } });
  const { token } = f.studio.previewReplacement(f.id, 'card_json', next);
  await f.studio.applyReplacement({ token, targets: [{ id: f.id, fields: ['opening'] }] });
  expect(record(f)).toEqual(original);
  expect(history(prompt(f.studio, f.id))).toBe(expected(perFloor(1, 18)));
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 3, usable: 0 });
  expect(header(exported(f.studio, f.id, 'jsonl'))).not.toHaveProperty('tavern_paired_history');
});

// stored: whether a record survives at all. Either way no chapter may be used.
const bad = (name: string, stored: boolean, build: () => Chat) => [name, stored, build] as const;
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 'x' + i, level: 1, childIds: ['l1'], text: 't' + i }));
const long = (i: number) => i + 'a'.repeat(15_998);
it.each([
  bad('a non-array list', false, () => ({ metadata: { baibai_book: { summaries: 'x'.repeat(100) } } })),
  bad('a non-object book', false, () => ({ metadata: { baibai_book: 7, tavern_paired_history: [null] } })),
  bad('a duplicate group id', false, () => ({ summaries: [group('p1', 1, 4, ONE), group('p1', 5, 8, TWO)] })),
  bad('a group id equal to a leaf id', false, () => ({ summaries: [group('l1', 1, 4, ONE)] })),
  bad('a child claimed by two groups', true, () => ({ summaries: [group('p1', 1, 4, ONE), group('p2', 4, 8, TWO)] })),
  bad('a child listed twice', true, () => ({ summaries: [{ ...group('p1', 1, 4, ONE), childIds: ['l1', 'l1'] }] })),
  bad('the same text twice', true, () => ({ summaries: [group('p1', 1, 4, ONE), group('p2', 5, 8, ONE)] })),
  bad('a missing child', true, () => ({ summaries: [{ ...group('p1', 1, 4, ONE), childIds: ['l1', 'gone'] }] })),
  bad('a gap between children', true, () => ({ summaries: [{ ...group('p1', 1, 4, ONE), childIds: ['l1', 'l3'] }] })),
  bad('a wrong level', true, () => ({ summaries: [{ ...group('p1', 1, 4, ONE), level: 2 }] })),
  bad('a level past the limit', false, () => ({ summaries: [{ ...group('p1', 1, 4, ONE), level: 33 }] })),
  bad('an oversized text', false, () => ({ summaries: [group('p1', 1, 4, '长'.repeat(16_001))] })),
  bad('an oversized id', false, () => ({ summaries: [group('p'.repeat(257), 1, 4, ONE)] })),
  bad('too many groups', false, () => ({ summaries: many(4097) })),
  bad('a book past the record limit', false, () => ({ summaries: [group('p1', 1, 4, ONE),
    ...range(5, 67).map(i => group('q' + i, i, i, long(i)))] })),
  bad('prototype keys', false, () => ({ metadata: JSON.parse(
    '{"__proto__":{"polluted":1},"baibai_book":{"summaries":[{"__proto__":{"level":1}}]}}') })),
  bad('a malformed portable leaf', false, () => ({ metadata: { tavern_paired_history: { version: 1, greeting: 0,
    leaves: [{ id: 'l1', index: 1e9, stamp: 'x', summary: 'y' }], parents: groups() } } })),
  bad('too many portable leaves', false, () => ({ metadata: { tavern_paired_history: { version: 1, greeting: 0,
    leaves: Array(4097).fill(null), parents: groups() } } })),
])('imports the chat and uses no chapter from %s', (_name, stored, build) => {
  const f = imported(chat(build()));
  expect(f.result.importedFloors).toBe(20);
  expect(!!record(f)).toBe(stored);
  expect(history(prompt(f.studio, f.id))).toBe(expected(perFloor(1, 18)));
  expect(header(exported(f.studio, f.id, 'jsonl'))).not.toHaveProperty('tavern_paired_history');
  expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
});

it('stores only the leaves a chapter refers to, so long chats stay within the record limit', () => {
  const f = imported(chat({ count: 1500, summaries: [group('p1', 1, 4, ONE)] }), { summaryFloors: 5 });
  expect(record(f).leaves).toHaveLength(4);
});

it('opens a story or an archive whose record on disk is malformed', () => {
  const f = imported();
  const file = join(f.dir, 'stories-v1.json');
  const stories = JSON.parse(readFileSync(file, 'utf8'));
  const target = stories.find((s: { id: string }) => s.id === f.id);
  const original = target.pairedHistory;
  const json = JSON.parse(exported(f.studio, f.id, 'archive'));
  for (const pairedHistory of ['x', [], { ...original, openingDigest: 5 }, { ...original, leaves: 'x' },
    { ...original, parents: [null] }, { ...original, leaves: [{ ...original.leaves[0], index: -1 }] }]) {
    target.pairedHistory = pairedHistory;
    writeFileSync(file, JSON.stringify(stories));
    const resumed = new Studio(f.dir, f.run);
    expect(resumed.get({ id: f.id }).pairedHistory).toBeUndefined();
    expect(history(prompt(resumed, f.id))).toBe(expected(perFloor(1, 18)));
    const restored = resumed.importArchive({ ...rev(resumed, f.id), json: JSON.stringify({ ...json, pairedHistory }) });
    expect(restored.importedFloors).toBe(20);
    expect(resumed.get({ id: restored.story.id }).pairedHistory).toBeUndefined();
  }
});

// --- Long chats, the notice for unused summaries, EJS openings and the cached counts. ---

const twenties = () => range(0, 99).map(n => group('c' + n, n * 20 + 1, n * 20 + 20, `〔章${n}〕渡过一程。`));

it('keeps and uses the record of a 2000-floor chat, past the 256 KB upstream stops at', () => {
  const f = imported(chat({ count: 2000, summaries: twenties() }), { summaryFloors: 200 });
  expect(f.result).not.toHaveProperty('chaptersDropped');
  expect(record(f).leaves).toHaveLength(2000);
  expect(JSON.stringify(record(f)).length).toBeGreaterThan(256_000);
  expect(f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo).toEqual({ chapters: 100, usable: 100 });
  const result = detail(f.studio, f.id);
  // The last chapter reaches into the protected eight, so its floors stay as they are.
  expect(history(result.prompt)).toBe(expected([...range(0, 98).map(n => chapter(n * 20 + 1, n * 20 + 20,
    `〔章${n}〕渡过一程。`)), ...perFloor(1981, 1998)], 1999, 2000));
  expect(result.truncatedFloors).toBe(0);
  const resumed = new Studio(f.dir, f.run);
  expect(prompt(resumed, f.id)).toBe(result.prompt);
});

const edited = { mes: '改过的开场。' };
const notice = () => {
  const rows = floorRows(20);
  rows.splice(2, 0, { mes: '系统提示', is_system: true, extra: { type: 'comment' } });
  return rows;
};
it.each([
  ['a system row that stays skipped', () => chat({ rows: notice() })],
  ['an opening the card does not have', () => chat({ opening: edited })],
  ['a record past the limit', () => chat({ summaries: range(1, 63).map(i => group('q' + i, i, i, long(i))) })],
  ['a portable record for another opening', () => upstreamChat().replaceAll(OPENING, edited.mes)],
])('says the chapter summaries were not taken for %s', (_name, jsonl) => {
  const f = imported(jsonl());
  expect(f.result.chaptersDropped).toBe(true);
  expect(record(f)).toBeUndefined();
});

it.each([
  ['a record that was stored', () => chat()],
  ['a chat without a book', () => chat({ metadata: {} })],
  ['an empty summary list', () => chat({ summaries: [] })],
  ['an empty portable record', () => chat({ metadata: { tavern_paired_history: { version: 1, parents: [] } } })],
  ['a skipped row in a chat without summaries', () => chat({ metadata: {}, rows: notice() })],
])('leaves the notice out for %s', (_name, jsonl) => {
  expect(imported(jsonl()).result).not.toHaveProperty('chaptersDropped');
});

const ejsCard = (first_mes: string, alternate_greetings: string[] = []) =>
  ({ data: { ...card.data, first_mes, alternate_greetings } });

it('keeps the rendered opening in the export of an EJS card, and still reads the record back', async () => {
  const template = '渡船<%= 1 + 1 %>号靠在旧码头。';
  const data = ejsCard(template);
  const f = imported(chat({ opening: { mes: template } }), { ejsEnabled: true }, data);
  // The reader's `get` loads the template sandbox before anything can be exported.
  await f.studio.ensureEjsForStory(f.studio.get({ id: f.id }));
  expect(history(prompt(f.studio, f.id))).toBe(LAYERED);
  const file = exported(f.studio, f.id, 'jsonl');
  expect(file).not.toContain('<%');
  expect(header(file).tavern_paired_history.parents).toHaveLength(3);
  expect(JSON.parse(file.split('\n')[1]))
    .toMatchObject({ mes: '渡船2号靠在旧码头。', swipe_id: 0, swipes: ['渡船2号靠在旧码头。'] });
  const again = f.studio.importChat({ ...rev(f.studio, f.id), jsonl: file });
  expect(again).not.toHaveProperty('chaptersDropped');
  expect(again.importedFloors).toBe(20);
  const id = again.story.id;
  expect(f.studio.get({ id }).greetingIndex).toBe(0);
  const text = prompt(f.studio, id);
  expect(history(text)).toBe(LAYERED);
  // The opening was recognised, not imported again as a floor.
  expect(count(text, '渡船2号靠在旧码头。')).toBe(1);
});

it('writes no EJS from another greeting into the export either', () => {
  const data = ejsCard(OPENING, ['<% if (true) { %>雨夜。<% } %>']);
  const f = imported(chat(), {}, data);
  const file = exported(f.studio, f.id, 'jsonl');
  expect(file).not.toContain('<%');
  expect(JSON.parse(file.split('\n')[1])).toMatchObject({ mes: OPENING, swipe_id: 0, swipes: [OPENING] });
  expect(history(prompt(f.studio, f.studio.importChat({ ...rev(f.studio, f.id), jsonl: file }).story.id))).toBe(LAYERED);
});

it('updates the counts after every change that saves the story', async () => {
  const f = imported();
  const usable = () => f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo;
  expect(usable()).toEqual({ chapters: 3, usable: 3 });
  expect(usable()).toEqual({ chapters: 3, usable: 3 });
  f.studio.editFloor({ ...rev(f.studio, f.id), floorIndex: 6, input: '改', text: '改' });
  expect(usable()).toEqual({ chapters: 3, usable: 2 });
  f.studio.rollback({ ...rev(f.studio, f.id), keepFloors: 4 });
  expect(usable()).toEqual({ chapters: 3, usable: 1 });
  const next = JSON.stringify({ data: { ...card.data, first_mes: '换了一张卡的开场。' } });
  const { token } = f.studio.previewReplacement(f.id, 'card_json', next);
  await f.studio.applyReplacement({ token, targets: [{ id: f.id, fields: ['opening'] }] });
  expect(usable()).toEqual({ chapters: 3, usable: 0 });
});

// --- Setting and other paths to the writer. ---

it('defaults the switch off, reads old saves and validates the setting and new-story default', async () => {
  const f = imported();
  const methods = new Map<string, (p: unknown) => unknown>();
  const api = (dir: string) => {
    activate({ dataDir: dir, handle: (name, fn) => methods.set(name, fn) });
    return async (name: string, p?: unknown): Promise<any> => methods.get(name)!(p);
  };
  const call = api(f.dir);
  expect((await call('get', { id: f.base.id })).layeredSummary).toBe(false);
  expect((await call('library')).defaults.story.layeredSummary).toBe(false);
  const ref = { id: f.id, revision: saved(f, f.id).revision };
  for (const layeredSummary of ['yes', 1, null]) {
    await expect(call('story.configure', { ...ref, layeredSummary })).rejects.toThrow();
    await expect(call('defaults.save', { story: { layeredSummary } })).rejects.toThrow();
  }
  await call('defaults.save', { story: { layeredSummary: true } });
  expect((await api(f.dir)('library')).defaults.story.layeredSummary).toBe(true);
  const created = await call('create', { json: JSON.stringify(card) });
  expect((created.view ?? created).layeredSummary).toBe(true);
  const view = await call('get', { id: f.id });
  expect(view.pairedHistoryInfo).toEqual({ chapters: 3, usable: 3 });
  // Counts only: no chapter text or ids reach the reader.
  expect(JSON.stringify(view)).not.toContain(ONE);
  expect(view).not.toHaveProperty('pairedHistory');
  expect(JSON.parse(JSON.stringify(view))).toStrictEqual(view);

  const file = join(f.dir, 'stories-v1.json');
  const [old] = JSON.parse(readFileSync(file, 'utf8')).filter((s: { id: string }) => s.id === f.id);
  delete old.layeredSummary;
  delete old.pairedHistory;
  writeFileSync(file, JSON.stringify([old]));
  const resumed = new Studio(f.dir, f.run);
  expect(resumed.get({ id: f.id }).layeredSummary).toBe(false);
  expect(history(prompt(resumed, f.id))).toBe(expected(perFloor(1, 18)));
});

it('gives the request hook, the preview and the sent turn the same chapters', async () => {
  const f = imported();
  const thread = 'cc1';
  f.studio.configure({ ...rev(f.studio, f.id), richDisplayEnabled: true, richBridgeEnabled: true,
    helperAccess: { requestHook: true } });
  const target = () => ({ ...rev(f.studio, f.id), thread, harness: 'claude-code' as const, input: '查看船票' });
  await f.studio.bind(target());
  const preview = prompt(f.studio, f.id);
  const request = await f.studio.helperRequest(target());
  await f.studio.start(target());
  expect(history(f.sent.at(-1)!)).toBe(LAYERED);
  expect(history(preview)).toBe(LAYERED);
  expect(request.parts.map(part => part.content).join('\n')).toBe(f.sent.at(-1));
  expect(f.sent.at(-1)).toBe(preview);
});
