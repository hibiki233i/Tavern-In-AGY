import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { activate, SETUP, Studio, type Runner } from '../src/codexhost/backend.js';
import { parseSillyTavernChatJsonl } from '../src/core/st-chat-importer.js';
import { buildRubyTask, buildTableFillTask, readAnalyzerState, readTableDbState,
  writeAnalyzerState } from '../src/codexhost/memory-addons.js';
import { buildIncrementalRead } from '../src/core/analyzer-engine.js';
import { buildTableUpdatePrompt, createStoryTableDatabaseState,
  formatStoryFloorRangeText } from '../src/core/table-db-engine.js';
import { parseShujukuTemplateJson } from '../src/core/table-db-template.js';
import { candidatesOf, readLibrary, type Story } from '../src/codexhost/store.js';
import type { ProxyFn } from '../src/codexhost/external-api.js';

const dirs: string[] = [];
beforeEach(() => {
  const host = mkdtempSync(join(tmpdir(), 'tavern-test-host-'));
  dirs.push(host);
  vi.stubEnv('CODEXHOST_DATA_DIR', host);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const card = { data: { name: '青禾', description: '渡口守夜人', first_mes: '{{char}}对{{user}}点头。',
  alternate_greetings: ['雨停了。'],
  character_book: { entries: [{ keys: ['船票'], content: '铜色船票只能用一次。' }] } } };

const row = (value: unknown) => JSON.stringify(value);
// Messages with no name and no header name: the importer falls back to the story's own player.
// The opening is the card's own, so it is not read as a floor of its own.
const chat = (count: number) => [row({ chat_metadata: {} }), row({ mes: card.data.first_mes }),
  ...Array.from({ length: count }, (_, i) => [row({ is_user: true, mes: `〔行${i + 1}〕` }),
    row({ mes: `〔文${i + 1}〕`, extra: { tavern_memory_summary: `〔摘${i + 1}〕` } })]).flat()].join('\n');

function fixture(data: object = card) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-persona-'));
  dirs.push(dir);
  const proxy = vi.fn<ProxyFn>(async () => ({ content: [], structuredContent: { status: 200,
    body: { choices: [{ message: { content: '〔新文〕' } }] } } }));
  const run: Runner = async () => ({ status: 'completed', turn: { turnId: 'init', status: 'completed' },
    totalTurns: 1, turns: [{ messages: [{ role: 'user', text: SETUP }] }] });
  const studio = new Studio(dir, run, undefined, proxy);
  const base = studio.create({ json: JSON.stringify(data) });
  const ref = (id: string = base.id, db: Studio = studio) => ({ id, revision: db.get({ id }).revision });
  const persona = (name: string) => studio.savePersona({ name, description: name + '的来历' });
  const methods = () => {
    const map = new Map<string, (p: unknown) => any>();
    activate({ dataDir: dir, handle: (name, fn) => map.set(name, fn) });
    return (name: string, p?: unknown): Promise<any> => Promise.resolve(map.get(name)!(p));
  };
  return { dir, studio, proxy, id: base.id, ref, persona, methods };
}
type Fixture = ReturnType<typeof fixture>;

const imported = (f: Fixture, count = 3) =>
  f.studio.importChat({ ...f.ref(), jsonl: chat(count) }).story.id;

const storiesFile = (dir: string) => join(dir, 'stories-v1.json');
const libraryFile = (dir: string) => join(dir, 'library-v1.json');
const savedStory = (dir: string, id: string) =>
  (JSON.parse(readFileSync(storiesFile(dir), 'utf8')) as Story[]).find(s => s.id === id)!;

// Floors saved before names were kept carry none. Writes the story back without them.
function unsigned(f: Fixture, id: string) {
  const stories = JSON.parse(readFileSync(storiesFile(f.dir), 'utf8')) as Story[];
  for (const s of stories) if (s.id === id) for (const floor of s.floors) delete floor.player;
  writeFileSync(storiesFile(f.dir), JSON.stringify(stories));
  return new Studio(f.dir);
}

const players = (db: Studio, id: string) => db.get({ id }).floors.map(floor => floor.player);

// ---------- binding

it('opens a library whose binding table is damaged and drops only the bad entries', () => {
  const f = fixture();
  const { id } = f.persona('小舟');
  const cardId = f.studio.get(f).cardId;
  const saved = JSON.parse(readFileSync(libraryFile(f.dir), 'utf8'));
  expect(saved).not.toHaveProperty('cardPersonas');
  for (const bad of [null, 3, 'x', ['a'], {}]) {
    writeFileSync(libraryFile(f.dir), JSON.stringify({ ...saved, cardPersonas: bad }));
    const db = new Studio(f.dir);
    expect(db.library().cardPersonas).toEqual({});
    expect(db.library().personas).toHaveLength(2);
  }
  writeFileSync(libraryFile(f.dir), JSON.stringify(saved).replace(/^\{/,
    `{"cardPersonas":{"__proto__":"${id}","constructor":"${id}","gone-card":"${id}",` +
    `"${cardId}":"${id}","other":7,"x":"gone-persona"},`));
  const db = new Studio(f.dir);
  expect(db.library().cardPersonas).toEqual({ [cardId]: id });
  expect(db.library().warnings).toEqual([]);
  expect(({} as Record<string, unknown>).constructor).toBe(Object);
  expect(readLibrary(libraryFile(f.dir)).activePersonaId).toBe('default');
});

it('binds the card of the named playthrough and switches that playthrough in one step', async () => {
  const f = fixture();
  const { id: personaId } = f.persona('小舟');
  const call = f.methods();
  const cardId = f.studio.get(f).cardId;
  const first = await call('library');
  expect(first).toMatchObject({ cardPersonas: {}, storyCopy: true });
  const other = await call('story.branch', { id: f.id, revision: 0 });
  await expect(call('persona.bind', { id: f.id, revision: 5, personaId })).rejects.toThrow(/刷新/);
  await expect(call('persona.bind', { id: f.id, revision: 0, personaId: 'gone' })).rejects.toThrow(/人设/);
  await expect(call('persona.bind', { id: f.id, revision: 0 })).rejects.toThrow(/人设/);
  // The card comes from the playthrough, whatever else the caller claims.
  const result = await call('persona.bind', { id: f.id, revision: 0, personaId, cardId: 'forged' });
  expect(result).toMatchObject({ cardPersonas: { [cardId]: personaId }, activePersonaId: 'default',
    view: { id: f.id, revision: 1, personaId, player: '小舟', opening: '青禾对小舟点头。' } });
  // Playthroughs that already exist keep the choice they had.
  expect(await call('get', { id: other.story.id })).toMatchObject({ player: '旅人', personaId: null, revision: 0 });
  const unbound = await call('persona.bind', { id: f.id, revision: 1, personaId: null });
  expect(unbound).toMatchObject({ cardPersonas: {}, view: { revision: 1, personaId, player: '小舟' } });
  expect(JSON.parse(readFileSync(libraryFile(f.dir), 'utf8'))).not.toHaveProperty('cardPersonas');
});

it('leaves no half-made binding when either file cannot be written', () => {
  const f = fixture();
  const { id: personaId } = f.persona('小舟');
  const stories = readFileSync(storiesFile(f.dir), 'utf8'), library = readFileSync(libraryFile(f.dir), 'utf8');
  for (const method of ['save', 'updateLibrary']) {
    const fail = vi.spyOn(f.studio as any, method).mockImplementationOnce(() => { throw Error('写入失败'); });
    expect(() => f.studio.bindPersona({ ...f.ref(), personaId })).toThrow('写入失败');
    fail.mockRestore();
    expect(readFileSync(storiesFile(f.dir), 'utf8')).toBe(stories);
    expect(readFileSync(libraryFile(f.dir), 'utf8')).toBe(library);
    expect(f.studio.library().cardPersonas).toEqual({});
    expect(f.studio.get(f)).toMatchObject({ player: '旅人', personaId: null });
  }
});

it('uses the bound persona for blank and imported playthroughs, and the source for forks and copies', () => {
  const f = fixture();
  const bound = f.persona('小舟'), hand = f.persona('阿禾');
  const source = imported(f);
  const archive = f.studio.exportStory({ id: source }).json;
  f.studio.bindPersona({ ...f.ref(), personaId: bound.id });
  // Chosen by hand afterwards: the binding says nothing about this playthrough.
  f.studio.configure({ ...f.ref(source), personaId: hand.id });
  const ref = () => f.ref(source);

  const blank = f.studio.branch(ref()).story;
  expect(blank).toMatchObject({ player: '小舟', personaId: bound.id, opening: '青禾对小舟点头。' });
  expect(f.studio.branch({ ...ref(), fromFloor: 0 }).story).toMatchObject({ player: '小舟', personaId: bound.id });

  for (const run of [
    f.studio.branch({ ...ref(), fromFloor: 2 }).story,
    f.studio.branch({ ...ref(), fromFloor: 0, replay: true }).story,
    f.studio.branch({ ...ref(), fromFloor: 1, replay: true }).story,
    f.studio.branch({ ...ref(), copy: true }).story,
  ]) expect(run).toMatchObject({ player: '阿禾', personaId: hand.id });

  // Names in the file stay; a floor without one keeps the name it would have shown before.
  const fromChat = f.studio.importChat({ ...ref(), jsonl: chat(2) }).story;
  expect(fromChat).toMatchObject({ player: '小舟', personaId: bound.id });
  expect(players(f.studio, fromChat.id)).toEqual(['阿禾', '阿禾']);
  const named = f.studio.importChat({ ...ref(), jsonl: '{"is_user":true,"name":"路人","mes":"问路"}\n{"mes":"往东"}' });
  expect(players(f.studio, named.story.id)).toEqual(['路人']);
  const old = JSON.parse(archive);
  delete old.floors[0].player;
  old.floors[1].player = '路人';
  const restored = f.studio.importArchive({ ...ref(), json: JSON.stringify(old) }).story;
  expect(restored).toMatchObject({ player: '小舟', personaId: bound.id });
  expect(players(f.studio, restored.id)).toEqual(['阿禾', '路人', '旅人']);
});

it('creates playthroughs exactly as before when the card has no binding', () => {
  const f = fixture();
  const source = imported(f);
  const archive = f.studio.exportStory({ id: source }).json;
  const old = JSON.parse(archive);
  delete old.floors[0].player;
  const restored = f.studio.importArchive({ ...f.ref(source), json: JSON.stringify(old) }).story;
  expect(restored).toMatchObject({ player: '旅人', personaId: null });
  expect(players(f.studio, restored.id)).toEqual([undefined, '旅人', '旅人']);
});

it('drops bindings with their persona or card and keeps them through card updates and renames', async () => {
  const f = fixture(), call = f.methods();
  const { persona } = await call('persona.save', { name: '小舟', description: '' });
  const second = (await call('persona.save', { name: '阿禾', description: '' })).persona;
  const s = await call('create', { json: JSON.stringify(card) });
  const cardId = s.cardId;
  let bound = await call('persona.bind', { id: s.id, revision: 0, personaId: persona.id });
  expect((await call('persona.save', { ...persona, name: '舟子' })).cardPersonas).toEqual({ [cardId]: persona.id });
  const current = await call('get', { id: s.id });
  expect(current.revision).toBeGreaterThan(bound.view.revision);
  await call('card.update', { id: s.id, revision: current.revision, patch: { name: '青禾改' } });
  expect((await call('library')).cardPersonas).toEqual({ [cardId]: persona.id });
  expect((await call('persona.delete', { id: persona.id })).cardPersonas).toEqual({});

  const run = await call('get', { id: s.id });
  await call('persona.bind', { id: s.id, revision: run.revision, personaId: second.id });
  const blank = await call('story.branch', { id: s.id, revision: (await call('get', { id: s.id })).revision });
  await call('story.delete', { id: s.id });
  expect((await call('library')).cardPersonas).toEqual({ [cardId]: second.id });
  await call('story.delete', { id: blank.story.id });
  expect((await call('library')).cardPersonas).toEqual({});
});

// ---------- signatures

function scripted(f: Fixture) {
  f.studio.importRegex({ json: JSON.stringify([{ id: 'who', scriptName: 'who', findRegex: '/〔(行|文)(\\d)〕/g',
    replaceString: '〔$1$2·{{user}}·<user>〕', placement: [1, 2], markdownOnly: true, promptOnly: true }]) });
}

const oldText = (db: Studio, id: string) => {
  const s = db.get({ id });
  const prompt = db.preview({ id, revision: s.revision, harness: 'claude-code', input: '查看船票' });
  const lines = prompt.split('\n').filter(line => /〔[行文摘]\d/.test(line));
  const view = db.view(s);
  const shown = view.floors.map(({ text, input, displayText, inputDisplayText, player }) =>
    ({ text, input, displayText, inputDisplayText, player }));
  const jsonl = db.downloads && parseSillyTavernChatJsonl((db as any).exportFile(s, 'jsonl').text, {});
  const archive = JSON.parse(db.exportStory({ id }).json).floors
    .map(({ input, text, player }: any) => ({ input, text, player }));
  // The first parsed turn is the opening, which is not a floor: its {{user}} is whoever is playing.
  return { lines, shown, archive, jsonl: jsonl.turns.slice(1).map(t => [t.userName, t.userMessage, t.narrative]) };
};

it.each([
  ['a typed name', (f: Fixture, id: string) => { f.studio.configure({ ...f.ref(id), player: '新名' }); }],
  ['another persona', (f: Fixture, id: string) => {
    f.studio.configure({ ...f.ref(id), personaId: f.persona('新名').id });
  }],
  ['binding the card', (f: Fixture, id: string) => {
    f.studio.bindPersona({ ...f.ref(id), personaId: f.persona('新名').id });
  }],
])('keeps every older floor as it read after switching to %s', (_, change) => {
  const f = fixture();
  scripted(f);
  const id = imported(f);
  const db = unsigned(f, id);
  const now: Fixture = { ...f, studio: db, ref: (x = id) => ({ id: x, revision: db.get({ id: x }).revision }),
    persona: name => db.savePersona({ name, description: '' }) };
  // Nothing is migrated by merely opening the story.
  expect(players(db, id)).toEqual([undefined, undefined, undefined]);
  const before = oldText(db, id);
  expect(before.lines.join('\n')).toContain('旅人：〔行1·旅人·旅人〕');
  expect(players(new Studio(f.dir), id)).toEqual([undefined, undefined, undefined]);

  change(now, id);
  expect(db.get({ id }).player).toBe('新名');
  expect(players(db, id)).toEqual(['旅人', '旅人', '旅人']);
  expect(savedStory(f.dir, id).floors.map(floor => floor.player)).toEqual(['旅人', '旅人', '旅人']);
  const after = oldText(db, id);
  expect(after.lines).toEqual(before.lines);
  expect(after.shown).toEqual(before.shown.map(x => ({ ...x, player: '旅人' })));
  expect(after.archive).toEqual(before.archive.map((x: object) => ({ ...x, player: '旅人' })));
  expect(after.jsonl).toEqual(before.jsonl);
  expect(db.preview({ ...now.ref(id), harness: 'claude-code', input: '查看船票' })).toContain('新名：查看船票');
});

it('signs the floors when a persona is renamed or written by a helper, and only when the name changes', async () => {
  const f = fixture();
  const persona = f.persona('小舟');
  const id = imported(f);
  f.studio.configure({ ...f.ref(id), personaId: persona.id });
  let db = unsigned(f, id);
  const file = () => savedStory(f.dir, id).floors.map(floor => floor.player);

  db.savePersona({ id: persona.id, name: '小舟', description: '换了来历' });
  db.configure({ id, revision: db.get({ id }).revision, player: '小舟' });
  db.configure({ id, revision: db.get({ id }).revision, authorsNote: '注' });
  expect(file()).toEqual([undefined, undefined, undefined]);
  db.savePersona({ id: persona.id, name: '舟子', description: '' });
  expect(db.get({ id }).player).toBe('舟子');
  expect(file()).toEqual(['小舟', '小舟', '小舟']);

  db = unsigned(f, id);
  db.configure({ id, revision: db.get({ id }).revision, richDisplayEnabled: true, richBridgeEnabled: true,
    helperAccess: { directWrite: true } });
  await db.helperLibrary({ id, revision: db.get({ id }).revision, op: 'persona', personaId: persona.id, name: '船家' });
  expect(db.get({ id }).player).toBe('船家');
  expect(file()).toEqual(['舟子', '舟子', '舟子']);
  // Deleting the persona keeps the name, so there is nothing to sign.
  db = unsigned(f, id);
  db.deletePersona({ id: persona.id });
  expect(file()).toEqual([undefined, undefined, undefined]);
});

it('keeps the signature of a floor that is rerolled or regrouped after the switch', async () => {
  const f = fixture();
  f.studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const id = imported(f, 2);
  f.studio.configure({ ...f.ref(id), player: '新名', richDisplayEnabled: true, richBridgeEnabled: true,
    helperAccess: { directWrite: true } });
  await f.studio.regenerate({ ...f.ref(id), harness: 'external-api', thread: '', input: '' } as any);
  await vi.waitFor(async () => expect((await f.studio.sync({ id })).pending).toBeUndefined());
  expect(candidatesOf(f.studio.get({ id }).floors[1])).toHaveLength(2);
  expect(players(f.studio, id)).toEqual(['旅人', '旅人']);

  // Dropping the first reply and the second action leaves the first action with the second reply.
  f.studio.configure({ ...f.ref(id), player: '又一个' });
  const stories = JSON.parse(readFileSync(storiesFile(f.dir), 'utf8')) as Story[];
  stories.find(s => s.id === id)!.floors[1].player = '别人';
  writeFileSync(storiesFile(f.dir), JSON.stringify(stories));
  const db = new Studio(f.dir);
  db.helperMessages({ id, revision: db.get({ id }).revision, change: { op: 'delete', ids: [2, 3] } });
  expect(db.get({ id }).floors.map(x => [x.input, x.player])).toEqual([['〔行1〕', '旅人']]);
});

// ---------- table fill and archive analysis

/** Two exchanges, a player-only floor and one more exchange, each with a summary, in a story using both. */
function tabled() {
  const f = fixture();
  f.studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const rows = [chat(2), row({ is_user: true, mes: '〔独白〕', extra: { tavern_user_only: true } }),
    row({ is_user: true, mes: '〔行3〕' }), row({ mes: '〔文3〕', extra: { tavern_memory_summary: '〔摘3〕' } })];
  const id = f.studio.importChat({ ...f.ref(), jsonl: rows.join('\n') }).story.id;
  f.studio.configure({ ...f.ref(id), tableDbConfig: { enabled: true }, analyzerSettings: { enabled: true },
    memoryEnabled: true });
  f.studio.analyzerConfig({ ...f.ref(id), json: JSON.stringify({ tasks: [{ id: 1, enabled: true, displayName: '行踪',
    cyclePositions: [1], promptKey: '船票', outputKey: '航程档案', outputConstant: true }] }) }, false);
  return { ...f, id };
}

// Everything a table fill or an analysis would send about the floors, in every way either reads them.
function memoryTasks(db: Studio, dir: string, id: string) {
  const s = db.get({ id }), opening = db.view(s).opening;
  const table = () => readTableDbState(dir, s);
  // Partly filled, so the next batch also re-reads the floors before it as context.
  const partly = table();
  for (const uid of partly.sheetOrder) partly.lastProcessedOrdinalBySheet[uid] = 3;
  const analyzer = readAnalyzerState(dir, s);
  const read = (bookmark: number, memoryEnabled: boolean) => buildRubyTask({ ...s, memoryEnabled },
    { ...analyzer, bookmarks: { task_1: bookmark } }, null, opening, [], { taskId: 1 })!
    .messages.map(m => m.content).join('\n');
  const text = (task: ReturnType<typeof buildTableFillTask>) => task!.messages.map(m => m.content).join('\n');
  return {
    full: text(buildTableFillTask(s, table(), opening, { mode: 'full' })),
    due: text(buildTableFillTask(s, partly, opening)),
    summarized: read(0, true),
    all: read(0, false),
    fromBookmark: read(2, false),
  };
}
type Tasks = ReturnType<typeof memoryTasks>;
// Only lines that quote a floor's action: 【name】〔…
const spoken = (tasks: Tasks) => Object.fromEntries(Object.entries(tasks).map(([k, v]) =>
  [k, v.split('\n').filter(line => /^【[^】]*】〔/.test(line) && !line.startsWith('【青禾】'))]));

it('sends table fill and archive tasks with the name each older floor was written under', async () => {
  const f = tabled();
  const db = unsigned(f, f.id);
  const before = spoken(memoryTasks(db, f.dir, f.id));
  expect(before.full).toEqual(['【旅人】〔行1〕', '【旅人】〔行2〕', '【旅人】〔独白〕', '【旅人】〔行3〕']);
  expect(before.all).toEqual(before.full);
  // Older floors with a summary are read as that summary; the player-only one has none.
  expect(before.summarized).toEqual(['【旅人】〔独白〕', '【旅人】〔行3〕']);
  // Floor 3 onwards, counting the opening.
  expect(before.fromBookmark).toEqual(before.full.slice(1));
  expect(before.due).toEqual(before.full);

  db.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  db.configure({ id: f.id, revision: db.get(f).revision, player: '新名' });
  expect(spoken(memoryTasks(db, f.dir, f.id))).toEqual(before);

  // A floor written after the switch carries the new name.
  const live = new Studio(f.dir, vi.fn<Runner>(), undefined, f.proxy);
  await live.start({ id: f.id, revision: live.get(f).revision, harness: 'external-api', thread: '', input: '〔行新〕' });
  await vi.waitFor(async () => expect((await live.sync({ id: f.id })).pending).toBeUndefined());
  const after = spoken(memoryTasks(live, f.dir, f.id));
  expect(after.full).toEqual([...before.full, '【新名】〔行新〕']);
  expect(after.all).toEqual(after.full);
  expect(after.summarized).toEqual([...before.summarized, '【新名】〔行新〕']);
  expect(after.fromBookmark).toEqual([...before.fromBookmark, '【新名】〔行新〕']);
  expect(after.due).toEqual(after.full);
});

it('leaves both tasks of a story that never changed names exactly as they were', () => {
  const f = tabled();
  const signed = memoryTasks(f.studio, f.dir, f.id);
  expect(players(f.studio, f.id)).toEqual(['旅人', '旅人', '旅人', '旅人']);
  // Without any floor signature the builders can only use the story's name, as they did before.
  const db = unsigned(f, f.id);
  expect(memoryTasks(db, f.dir, f.id)).toEqual(signed);
});

it('keeps the shared prompt builders on the single user name unless asked for each turn\'s own', () => {
  const turn = (index: number, userName?: string) => ({ index, turnId: 't' + index, userMessage: '〔行' + index + '〕',
    ...(userName !== undefined && { userName }), narrative: '〔文' + index + '〕', timestamp: 0,
    createdAt: new Date(0).toISOString() });
  const turns = [turn(1, '甲'), turn(2), turn(3, '')], bare = [turn(1), turn(2), turn(3)];
  const range = { openingGreeting: '开场', startOrdinal: 1, endOrdinal: 4, charName: '青禾', userName: '现名' };
  expect(formatStoryFloorRangeText({ ...range, turns })).toBe(formatStoryFloorRangeText({ ...range, turns: bare }));
  expect(formatStoryFloorRangeText({ ...range, turns, turnUserNames: true }).match(/【[^】第]+】〔行\d〕/g))
    .toEqual(['【甲】〔行1〕', '【现名】〔行2〕', '【现名】〔行3〕']);

  const state = createStoryTableDatabaseState('s', 'c', parseShujukuTemplateJson(''), '');
  const table = { state, openingGreeting: '开场', charName: '青禾', userName: '现名', group: { groupId: 0,
    sheetKeys: state.sheetOrder, startOrdinal: 3, endOrdinal: 4, batchSize: 2, contextDepth: 3 } };
  expect(buildTableUpdatePrompt({ ...table, turns })).toEqual(buildTableUpdatePrompt({ ...table, turns: bare }));
  expect(buildTableUpdatePrompt({ ...table, turns, turnUserNames: true }).userPrompt).toContain('【甲】〔行1〕');

  const read = { openingGreeting: '开场', charName: '青禾', userName: '现名', bookmark: 0, customTags: [],
    task: { id: 1, enabled: true, displayName: 'x', cyclePositions: [1], promptKey: 'p' }, useMemorySummary: false,
    unlimitedInputChars: false };
  expect(buildIncrementalRead({ ...read, turns })).toEqual(buildIncrementalRead({ ...read, turns: bare }));
  expect(buildIncrementalRead({ ...read, turns, turnUserNames: true }).text).toContain('【甲】〔行1〕');
});

// ---------- copies

// Every Story key, read from the type itself, so a field added later cannot be forgotten.
function storyKeys() {
  const source = ts.createSourceFile('store.ts',
    readFileSync(new URL('../src/codexhost/store.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  for (const node of source.statements) {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'Story' && ts.isTypeLiteralNode(node.type))
      return node.type.members.map(member => member.name!.getText());
  }
  throw Error('Story type not found');
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64');
const ARCHIVE_ENTRY = { uid: 'a1', keys: ['渡口'], secondaryKeys: [], content: '档案记着渡口。', comment: '档案',
  constant: true, enabled: true, order: 1, position: 'before_char' };

/** A playthrough with every field set, its table, archive and chat worldbook, and pictures on two drafts. */
function full() {
  const f = fixture();
  const persona = f.persona('小舟');
  const id = imported(f);
  f.studio.configure({ ...f.ref(id), personaId: persona.id, richDisplayEnabled: true, richBridgeEnabled: true,
    helperAccess: { directWrite: true }, tableDbConfig: { enabled: true }, analyzerSettings: { enabled: true } });
  const image = f.studio.images.save(PNG);
  const book = f.studio.createLorebook({ name: '聊天书' });
  const shared = f.studio.createLorebook({ name: '共用书' });
  const db = f.studio.getTableDb({ id });
  const sheetUid = db.state.sheetOrder[0];
  f.studio.editTable({ ...f.ref(id), sheetUid, cells: ['雨夜', '渡船'] }, 'addRow');
  const analyzer = readAnalyzerState(f.dir, f.studio.get({ id }));
  analyzer.chatLorebook.entries.push({ ...ARCHIVE_ENTRY } as any);
  analyzer.lastProcessedOrdinal = 2;
  analyzer.bookmarks = { '1': 2 } as any;
  writeAnalyzerState(f.dir, analyzer);

  const stories = JSON.parse(readFileSync(storiesFile(f.dir), 'utf8')) as Story[];
  const s = stories.find(x => x.id === id)!;
  const first = s.floors[0];
  first.candidates = [{ harness: 'claude-code', text: first.text, state: { n: 1 }, memorySummary: '甲', image,
    reasoning: '想', model: 'm-1', thinking: 'low', modelVerified: true, requestedModel: 'm-0' },
  { harness: 'codex', text: '另一稿', state: { n: 2 }, hidden: true, image }];
  first.activeCandidate = 0;
  s.floors[1].hidden = true;
  Object.assign(s, {
    dispatchMode: 'direct', writerRole: 'my-writer', directorMode: 'subagent', subagentTier: 'pro',
    writerModels: { codex: { model: 'gpt-x' } }, preferredHarness: 'codex', memoryLongTermMode: 'hybrid_both',
    customAnalyzerConfig: { tasks: [], presets: [] }, pendingPlotPlan: { planText: '提纲', recalledCodes: [],
      inputHash: 'h', storyKey: id, createdAt: 1 },
    plotGoalsConfig: { ...s.plotGoalsConfig, enabled: true },
    plotGoals: [{ floor: 1, prefix: 'a'.repeat(64), goals: { long: '长', mid: '中', short: '短', next: '步' },
      shortSince: 1, next: 3, source: 'plan', at: 1 }],
    plotGoalsAttempt: { floor: 1, prefix: 'b'.repeat(64) }, backgroundExecutor: 'external_api',
    memoryEnabled: true, recentFullFloors: 4, chatVariables: { n: '3' }, helperJsonKeys: ['n'], ejsEnabled: false,
    imageHosts: ['images.example.org'], helperAccess: { directWrite: true, generate: true },
    helperMessageVars: { opening: { seen: true }, [first.key + ':u']: { at: 1 } },
    helperChatLorebookId: book.id, lorebookIds: [shared.id, book.id], embeddedLorebookEnabled: false,
    greetingIndex: 1, presetId: null, authorsNote: '注释', authorsNoteEnabled: true, initState: { hp: 5 },
    authorsNoteDepth: 2, authorsNoteRole: 'user', authorsNoteInterval: 3, historyFloors: 5, summaryFloors: 6,
    summaryLength: 70, summaryPrompt: '只记事实', presetSummary: true, layeredSummary: true,
    pairedHistory: { greeting: 1, openingDigest: 'c'.repeat(64), leaves: [{ id: 'l1', index: 1,
      stamp: 'd'.repeat(64), summary: 'e'.repeat(64) }], parents: [{ id: 'p1', level: 1, childIds: ['l1'], text: '章' }] },
    loreRecursion: false, loreWholeWords: false, unknownTagMode: 'keep',
  } satisfies Partial<Story>);
  s.card.embeddedLorebook!.entries[0].content = '改过的内置词条';
  writeFileSync(storiesFile(f.dir), JSON.stringify(stories));
  const studio = new Studio(f.dir);
  const ref = (x: string = id) => ({ id: x, revision: studio.get({ id: x }).revision });
  return { ...f, studio, ref, id, image, sheetUid, bookId: book.id, sharedId: shared.id };
}

const addon = (dir: string, kind: string, id: string) => JSON.parse(readFileSync(join(dir, kind, id + '.json'), 'utf8'));

it('copies every story field, and only the listed ones differ', () => {
  const f = full();
  const source = structuredClone(f.studio.get(f));
  const keys = storyKeys();
  expect(keys.length).toBeGreaterThan(60);
  const idleOnly = ['pending', 'draft', 'backgroundJob'];
  expect(keys.filter(key => !idleOnly.includes(key) && !Object.hasOwn(source, key))).toEqual([]);

  const result = f.studio.branch({ ...f.ref(), copy: true });
  const copy = f.studio.get(result.story);
  const chatBook = copy.helperChatLorebookId!;
  const expected: Partial<Record<keyof Story, unknown>> = {
    id: expect.not.stringMatching(f.id), revision: 0, playthroughName: source.playthroughName + ' 副本',
    bindings: {}, imageHosts: [], helperChatLorebookId: expect.not.stringMatching(f.bookId),
    lorebookIds: [f.sharedId, chatBook], pendingPlotPlan: undefined,
    pending: undefined, draft: undefined, backgroundJob: undefined,
  };
  for (const key of keys as (keyof Story)[]) {
    if (Object.hasOwn(expected, key)) expect(copy[key], key).toEqual(expected[key]);
    else expect(copy[key], key).toEqual(source[key]);
  }
  for (const key of ['pendingPlotPlan', 'pending', 'draft', 'backgroundJob']) expect(copy).not.toHaveProperty(key);
  expect(f.studio.getLorebook({ id: chatBook }).entries).toEqual(f.studio.getLorebook({ id: f.bookId }).entries);
  expect(f.studio.getLorebook({ id: chatBook }).name).not.toBe('聊天书');
  expect(f.studio.get(f)).toEqual(source);
  // The copy's table and archive are the source's under its own key.
  const table = addon(f.dir, 'table-db', copy.id), analyzer = addon(f.dir, 'analyzer', copy.id);
  const { updatedAt: _t, storyKey: _k, ...tableRest } = addon(f.dir, 'table-db', f.id);
  const { updatedAt: _a, storyKey: _s, chatLorebook, ...analyzerRest } = addon(f.dir, 'analyzer', f.id);
  expect(table).toMatchObject({ ...tableRest, storyKey: copy.id });
  expect(analyzer).toMatchObject({ ...analyzerRest, storyKey: copy.id,
    chatLorebook: { ...chatLorebook, id: 'chat-analysis-' + copy.id } });
  expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
});

it.each(['copy', 'source'])('keeps the other side untouched while the %s is edited, then deleted', async edited => {
  const f = full();
  const copyId = f.studio.branch({ ...f.ref(), copy: true }).story.id;
  const [mine, other] = edited === 'copy' ? [copyId, f.id] : [f.id, copyId];
  const snapshot = (db: Studio = f.studio) => {
    const s = db.get({ id: other });
    return { story: JSON.stringify(savedStory(f.dir, other)),
      table: readFileSync(join(f.dir, 'table-db', other + '.json'), 'utf8'),
      analyzer: readFileSync(join(f.dir, 'analyzer', other + '.json'), 'utf8'),
      book: JSON.stringify(db.getLorebook({ id: s.helperChatLorebookId! })) };
  };
  const before = snapshot();
  const ref = () => f.ref(mine);
  f.studio.editFloor({ ...ref(), floorIndex: 3, input: '改道', text: '折返' });
  f.studio.selectCandidate({ ...ref(), floorIndex: 1, candidateIndex: 1 });
  f.studio.imageClear({ ...ref(), target: 'floor', floorIndex: 1 });
  f.studio.setHidden({ ...ref(), floors: '1', hidden: true });
  f.studio.editVars({ ...ref(), key: 'n', value: '9' }, 'set');
  f.studio.helperStore({ ...ref(), scope: 'message', messageId: 0, value: { seen: false } } as any);
  f.studio.editTable({ ...ref(), sheetUid: f.sheetUid, cells: ['晴天', '木桥'] }, 'addRow');
  const book = f.studio.get({ id: mine }).helperChatLorebookId!;
  f.studio.editEntry({ id: book, entry: { content: '只改这一边', keys: ['桥'] } }, 'save');
  await f.studio.editEmbedded({ ...ref(), entry: { content: '内置新词条', keys: ['桥'] } }, 'save');
  f.studio.rollbackAnalyzer({ ...ref(), ordinal: 0 } as any);
  f.studio.rollback({ ...ref(), keepFloors: 1 });
  expect(snapshot()).toEqual(before);

  const restarted = new Studio(f.dir);
  expect(snapshot(restarted)).toEqual(before);
  restarted.deleteStory({ id: mine });
  expect(snapshot(restarted)).toEqual(before);
  expect(existsSync(join(restarted.images.dir, f.image))).toBe(true);
  expect(new Studio(f.dir).view(new Studio(f.dir).get({ id: other })).totalFloors).toBe(3);
  expect(existsSync(join(f.dir, 'table-db', mine + '.json'))).toBe(false);
  expect(existsSync(join(f.dir, 'analyzer', mine + '.json'))).toBe(false);
});

it('copies a playthrough with no floors without turning it into a blank one', () => {
  const f = fixture();
  const persona = f.persona('小舟');
  f.studio.configure({ ...f.ref(), greetingIndex: 1, richDisplayEnabled: true, richBridgeEnabled: true });
  f.studio.patchState({ ...f.ref(), state: { hp: 9 } });
  f.studio.helperStore({ ...f.ref(), scope: 'message', messageId: 0, value: { seen: true }, reviewed: true } as any);
  f.studio.bindPersona({ ...f.ref(), personaId: persona.id });
  f.studio.configure({ ...f.ref(), player: '手写名' });
  const stories = JSON.parse(readFileSync(storiesFile(f.dir), 'utf8')) as Story[];
  stories[0].initState = { hp: 9 };
  const book = f.studio.createLorebook({ name: '聊天书' });
  Object.assign(stories[0], { helperChatLorebookId: book.id, lorebookIds: [book.id] });
  writeFileSync(storiesFile(f.dir), JSON.stringify(stories));
  const db = new Studio(f.dir);
  const source = db.get(f);
  const copy = db.get(db.branch({ id: f.id, revision: source.revision, copy: true }).story);
  expect(copy).toMatchObject({ floors: [], initState: { hp: 9 }, greetingIndex: 1, player: '手写名',
    personaId: persona.id, helperMessageVars: { opening: { seen: true } } });
  expect(copy.helperChatLorebookId).not.toBe(book.id);
  expect(db.getLorebook({ id: copy.helperChatLorebookId! }).entries).toEqual(book.entries);
});

it('names copies uniquely within the card without cutting an emoji in half', () => {
  const f = fixture();
  const copy = (id = f.id) => f.studio.branch({ ...f.ref(id), copy: true }).story.playthroughName;
  expect(copy()).toBe('周目 1 副本');
  expect(copy()).toBe('周目 1 副本 2');
  expect(copy()).toBe('周目 1 副本 3');
  const long = '船'.repeat(58) + '👨‍👩‍👧' + '尾';
  f.studio.configure({ ...f.ref(), playthroughName: long });
  // The family does not fit whole, so none of it is kept.
  expect(copy()).toBe('船'.repeat(58) + ' 副本');
  expect(copy()).toBe('船'.repeat(58) + ' 副本 2');
  // Five code points each: twelve fit before " 副本", eleven before " 副本 2".
  f.studio.configure({ ...f.ref(), playthroughName: '👨‍👩‍👧'.repeat(12) });
  expect(copy()).toBe('👨‍👩‍👧'.repeat(12) + ' 副本');
  expect(copy()).toBe('👨‍👩‍👧'.repeat(11) + ' 副本 2');
  expect(() => f.studio.branch({ ...f.ref(), copy: true, fromFloor: 0 })).toThrow(/复制/);
  expect(() => f.studio.branch({ ...f.ref(), copy: true, replay: true })).toThrow(/复制/);
  expect(() => f.studio.branch({ ...f.ref(), copy: 'yes' as any })).toThrow(/开关/);
  expect(() => f.studio.branch({ id: f.id, revision: 99, copy: true })).toThrow(/刷新/);
});

it.each(['save', 'view'])('leaves no chat worldbook, table or archive behind when the %s step fails', step => {
  const f = full();
  const files = () => [readFileSync(storiesFile(f.dir), 'utf8'), readFileSync(libraryFile(f.dir), 'utf8'),
    readdirSync(join(f.dir, 'table-db')), readdirSync(join(f.dir, 'analyzer'))];
  const before = files();
  const fail = vi.spyOn(f.studio as any, step).mockImplementationOnce(() => { throw Error('写入失败'); });
  expect(() => f.studio.branch({ ...f.ref(), copy: true })).toThrow('写入失败');
  fail.mockRestore();
  expect(files()).toEqual(before);
  expect(new Studio(f.dir).list()).toHaveLength(2);
});
