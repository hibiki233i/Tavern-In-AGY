import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, SETUP, Studio, type Runner } from '../src/codexhost/backend.js';
import { composePrompt } from '../src/codexhost/composer.js';
import type { ProxyFn } from '../src/codexhost/external-api.js';
import { loreEntryFrom } from '../src/codexhost/helper-host.js';
import { scanLorebooks } from '../src/core/lorebook-engine.js';
import { estimateContextTokens } from '../src/core/story-log.js';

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

const row = (value: unknown) => JSON.stringify(value);
const two = (n: number) => String(n).padStart(2, '0');
const leafText = (n: number) => `〔叶${two(n)}〕船夫记下了这一程的见闻与各人的打算。`;
const CHAPTER = '〔章一〕众人渡河。';
const OPENING = '渡船靠在旧码头。';
const chat = (count: number, chapter = true) => [
  row({ user_name: '旅人', chat_metadata: chapter ? { baibai_book: { summaries: [
    { id: 'p1', level: 1, childIds: ['l1', 'l2', 'l3', 'l4'], text: CHAPTER }] } } : {} }),
  row({ mes: OPENING }),
  ...Array.from({ length: count }, (_, i) => i + 1).flatMap(n => [row({ is_user: true, mes: `〔行${two(n)}〕` }),
    row({ mes: `〔文${two(n)}〕`, extra: { bbs_leaf: { id: 'l' + n, text: leafText(n), swipe: 0 },
      tavern_memory_summary: leafText(n) } })]),
].join('\n');

const plainCard = { data: { name: '青禾', description: '渡口守夜人', first_mes: OPENING } };

// Everything the writer prompt can be made of, in one story.
const richCard = { data: { name: '青禾', description: '渡口守夜人。第<%= 2 + 3 %>夜。', personality: '寡言', scenario: '雨夜渡口',
  first_mes: OPENING, system_prompt: '上一句：<%= last_char_message %>',
  extensions: { depth_prompt: { prompt: '〔深度注入〕', depth: 2, role: 'system' } },
  character_book: { entries: [
    { keys: ['船票'], content: '〔设定·船票〕铜色船票只能用一次。', comment: '船票' },
    { constant: true, content: '〔设定·常驻〕渡口只有一条船。', comment: '常驻' },
  ] } } };

const richPreset = { prompts: [
  { identifier: 'main', name: '主提示', content: '〔主提示〕按<%= "角色" %>扮演{{char}}。' },
  { identifier: 'worldInfoBefore', name: '世界书（前）', marker: true },
  { identifier: 'charDescription', name: '角色描述', marker: true },
  { identifier: 'worldInfoAfter', name: '世界书（后）', marker: true },
  { identifier: 'blank', name: '空条目', content: '{{// 只是注释}}' },
  { identifier: 'chatHistory', name: '历史', marker: true },
  { identifier: 'deep', name: '深度条目', content: '〔预设深度〕', injection_position: 1, injection_depth: 1 },
  { identifier: 'jail', name: '末尾条目', role: 'assistant', content: '〔预设末尾〕' },
] };

function host({ data = plainCard as object, jsonl = chat(3, false), settings = {} as object, preset = undefined as object | undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-breakdown-'));
  dirs.push(dir);
  const sent: string[] = [], apiCalls: { role: string; content: string }[][] = [];
  const replies = new Map<string, object>();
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
  const proxy = vi.fn<ProxyFn>(async request => {
    apiCalls.push((request as unknown as { payload: { messages: { role: string; content: string }[] } }).payload.messages);
    return { content: [], structuredContent: { status: 200, body: { choices: [{ message: { content: '到了。' } }] } } };
  });
  const studio = new Studio(dir, run, undefined, proxy);
  studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const base = studio.create({ json: JSON.stringify(data), player: '旅人' });
  const id = studio.importChat({ id: base.id, revision: 0, jsonl }).story.id;
  const ref = () => ({ id, revision: studio.get({ id }).revision });
  const presetId = preset
    ? studio.importPreset({ json: JSON.stringify(preset), name: '合成预设' }).id : undefined;
  studio.configure({ ...ref(), ...(presetId && { presetId }), ...settings });
  const detail = (input = '查看船票', extra: object = {}) =>
    studio.previewDetail({ ...ref(), harness: 'claude-code', input, ...extra });
  const library = () => (studio as unknown as { data: Parameters<typeof composePrompt>[2] }).data;
  return { dir, studio, id, ref, sent, apiCalls, detail, library, run };
}
type Host = ReturnType<typeof host>;

const hide = (f: Host, floors: string) => f.studio.setHidden({ ...f.ref(), floors, hidden: true });

const RICH = { memoryEnabled: true, layeredSummary: true, recentFullFloors: 2, summaryFloors: 40,
  authorsNote: '〔作者注释〕', authorsNoteEnabled: true, authorsNoteDepth: 3,
  backgroundExecutor: 'external_api', plotPlannerConfig: { enabled: true, contextTurns: 2 },
  plotGoalsConfig: { enabled: true } };

function rich(settings: object = {}) {
  const f = host({ data: richCard, jsonl: chat(20), settings: { ...RICH, ...settings }, preset: richPreset });
  hide(f, '15');
  f.studio.saveGoals({ ...f.ref(), goals: { long: '〔长期目标〕渡过大河', mid: '', short: '', next: '' } });
  return f;
}

// ---------- the EJS sandbox is process-wide, so this has to stay the first case in the file

it('renders templates in the preview exactly as the send does, loading the sandbox first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-breakdown-ejs-'));
  dirs.push(dir);
  const methods: Record<string, (p?: unknown) => Promise<any>> = {};
  await activate({ dataDir: dir, handle: (name, fn) => { methods[name] = fn as never; } });
  // The only template sits in the character's note.
  const story = await methods.create({ json: JSON.stringify({ data: { name: '青禾', first_mes: 'hi',
    extensions: { depth_prompt: { prompt: '〔注〕<%= 40 + 2 %>', depth: 4, role: 'system' } } } }), player: '旅人' });
  const result = await methods.previewDetail({ id: story.id, revision: story.revision, harness: 'claude-code', input: '走' });
  expect(result.prompt).toContain('〔注〕42');
  expect(result.breakdown.tokens.total).toBeGreaterThan(0);
});

// ---------- one assembly, collector or not

it('builds the same prompt with the collector on or off and runs each macro once', () => {
  const f = host({
    data: { data: { name: '青禾', description: '{{random::甲::乙::丙}}', first_mes: OPENING,
      post_history_instructions: '{{roll:1d6}}', character_book: { entries: [
        { constant: true, content: '{{random::一::二}}', comment: '随机', position: 'before_char' },
        { constant: true, content: '〔出口{{roll:1d6}}〕', comment: '出口', extensions: { position: 7, outlet_name: '角' } },
        { constant: true, content: '{{outlet::角}}{{random::三::四}}', comment: '引用', position: 'after_char' },
        { constant: true, content: '{{roll:1d6}}', comment: '深度', extensions: { position: 4, depth: 1 } },
        { constant: true, content: '{{random::五::六}}', comment: '@INJECT pos=1' },
      ] } } },
    jsonl: chat(20), settings: { ...RICH, authorsNote: '{{random::七::八}}' }, preset: richPreset });
  const story = f.studio.get({ id: f.id });
  const once = (explain: boolean) => {
    let calls = 0;
    const spy = vi.spyOn(Math, 'random').mockImplementation(() => (++calls * 0.137) % 1);
    try {
      const { breakdown, ...rest } = composePrompt(story, '查看船票', f.library(), { explain });
      return { rest, calls, breakdown };
    } finally { spy.mockRestore(); }
  };
  const off = once(false), on = once(true);
  expect(off.calls).toBeGreaterThan(5);
  expect(on.calls).toBe(off.calls);
  expect(on.rest).toEqual(off.rest);
  expect(off.breakdown).toBeUndefined();
  expect(on.breakdown).toBeDefined();
  // Trimming to fit goes through the same path.
  const trimmed = (explain: boolean) => {
    const spy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try { return composePrompt(story, '查看船票', f.library(), { explain, byteLimit: off.rest.bytes - 300 }).prompt; }
    finally { spy.mockRestore(); }
  };
  expect(trimmed(true)).toBe(trimmed(false));
});

it('leaves the saved files and the revision alone', () => {
  const f = rich();
  const files = () => (readdirSync(f.dir, { recursive: true }) as string[]).sort()
    .filter(name => statSync(join(f.dir, name)).isFile())
    .map(name => [name, readFileSync(join(f.dir, name), 'utf8')]);
  const before = files(), { revision } = f.ref();
  const result = f.detail();
  expect(result.breakdown).toBeDefined();
  expect(files()).toEqual(before);
  expect(f.ref().revision).toBe(revision);
});

it.each([
  ['a bound thread', async (f: Host) => {
    await f.studio.bind({ ...f.ref(), harness: 'claude-code', thread: 'w1', input: '' });
    const params = { ...f.ref(), harness: 'claude-code', thread: 'w1', input: '查看船票' };
    const preview = f.studio.previewDetail(params);
    await f.studio.start(params);
    expect(f.sent.at(-1)).toBe(preview.prompt);
    expect(preview.breakdown!.tokens.parts.some(p => p.key === 'role')).toBe(false);
    return preview;
  }],
  ['a native subagent of the director', async (f: Host) => {
    await f.studio.setupDirector({ mode: 'bind', thread: 'cc-director' });
    const params = { ...f.ref(), harness: 'claude-code', dispatchMode: 'director' as const,
      directorMode: 'subagent' as const, input: '查看船票' };
    const preview = f.studio.previewDetail(params);
    const { pending } = await f.studio.start(params);
    const task = readFileSync(join(f.dir, 'handoff', pending!.handoffFile!), 'utf8');
    expect(task.endsWith('\n\n' + preview.prompt)).toBe(true);
    const role = task.slice(0, -preview.prompt.length - 2);
    expect(role).toContain('只续写一楼');
    expect(preview.breakdown!.tokens.parts).toContainEqual({ key: 'role', tokens: estimateContextTokens(role) });
    return preview;
  }],
  ['a thread the director delegates', async (f: Host) => {
    await f.studio.setupDirector({ mode: 'bind', thread: 'cc-director' });
    const params = { ...f.ref(), harness: 'codex', dispatchMode: 'director' as const,
      directorMode: 'thread' as const, input: '查看船票' };
    const preview = f.studio.previewDetail(params);
    const { pending } = await f.studio.start(params);
    expect(readFileSync(join(f.dir, 'handoff', pending!.handoffFile!), 'utf8')).toBe(preview.prompt);
    expect(preview.breakdown!.tokens.parts.some(p => p.key === 'role')).toBe(false);
    return preview;
  }],
  ['the external API', async (f: Host) => {
    const params = { ...f.ref(), harness: 'external-api', input: '查看船票' };
    const preview = f.studio.previewDetail(params);
    await f.studio.start(params);
    await vi.waitFor(() => expect(f.apiCalls).toHaveLength(1));
    const [system, user] = f.apiCalls[0];
    expect(user.content).toBe(preview.prompt);
    expect(preview.breakdown!.tokens.parts).toContainEqual({ key: 'role', tokens: estimateContextTokens(system.content) });
    return preview;
  }],
])('sends to %s the very text it previewed', async (_name, send) => {
  const preview = await send(rich());
  for (const part of ['第5夜', '〔章一〕', '〔叶05〕', '〔长期目标〕', '〔预设深度〕', '〔预设末尾〕', '〔设定·常驻〕'])
    expect(preview.prompt).toContain(part);
  expect(preview.prompt).not.toContain('〔文15〕');
  expect(preview.hiddenFloors).toBe(1);
});

it('leaves room for the writer role a send will install, even before the role files exist', async () => {
  // A long first floor: dropping it is how the prompt makes room.
  const f = host({ jsonl: chat(3, false).replace('〔行01〕', '长'.repeat(2000)) });
  const params = { ...f.ref(), harness: 'external-api', input: '走' };
  const small = f.studio.previewDetail(params);
  // Long enough that the prompt fits the limit on its own but not beside the role.
  const input = '走' + 'a'.repeat(256 * 1024 - small.bytes - 100);
  const preview = f.studio.previewDetail({ ...params, input });
  expect(preview.truncatedFloors).toBeGreaterThan(0);
  await f.studio.start({ ...params, input });
  await vi.waitFor(() => expect(f.apiCalls).toHaveLength(1));
  expect(f.apiCalls[0][1].content).toBe(preview.prompt);
});

// ---------- history

type Range = { from: number; to: number; mode: string; reason?: string };
const ranges = (result: { breakdown?: { history?: { ranges: Range[] } } }) =>
  result.breakdown!.history!.ranges.map(r => `${r.from}-${r.to} ${r.mode}${r.reason ? ':' + r.reason : ''}`);

it('names the floors a bound thread leaves out of its window, and hidden ones', () => {
  const f = host({ jsonl: chat(8, false), settings: { historyFloors: 3 } });
  hide(f, '2,7');
  expect(ranges(f.detail('查看船票', { thread: 'w1' }))).toEqual(['1-1 omitted:window', '2-2 omitted:hidden', '3-4 omitted:window',
    '5-6 full', '7-7 omitted:hidden', '8-8 full']);
});

it('names chapters, summary lines and the floors past the summary limit', () => {
  const f = host({ jsonl: chat(20), settings: { memoryEnabled: true, layeredSummary: true, recentFullFloors: 2,
    summaryFloors: 15 } });
  // A chapter counts as one entry: fourteen floor lines and one chapter reach the first floor.
  expect(ranges(f.detail())).toEqual(['1-4 chapter', '5-18 summary', '19-20 full']);
  f.studio.configure({ ...f.ref(), summaryFloors: 3 });
  expect(ranges(f.detail())).toEqual(['1-15 omitted:summaryLimit', '16-18 summary', '19-20 full']);
});

it('names the floors a table already keeps', async () => {
  const f = host({ jsonl: chat(8, false), settings: { memoryEnabled: true, recentFullFloors: 2, summaryFloors: 40,
    memoryLongTermMode: 'table_db_takeover', tableDbConfig: { enabled: true, skipUpdateFloors: 4 }, backgroundExecutor: 'external_api' } });
  f.studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  (f.studio as unknown as { proxy: ProxyFn }).proxy = async () => ({ content: [], structuredContent: { status: 200,
    body: { choices: [{ message: { content: '<tableEdit><!--\ninsertRow(0, {"0":"雨夜","1":"渡船"})\n--></tableEdit>' } }] } } });
  // A due fill leaves the latest floors for later.
  await f.studio.fillStart({ ...f.ref(), mode: 'due' });
  await vi.waitFor(async () => expect((await f.studio.syncBackground({ id: f.id })).view.backgroundJob).toBeUndefined());
  const view = f.studio.view(f.studio.get({ id: f.id })) as unknown as { tableDbSummary: { boundaryOrdinal: number } };
  // The opening is ordinal 1, so this many floors are already told by the table.
  const covered = view.tableDbSummary.boundaryOrdinal - 1;
  expect(covered).toBeGreaterThan(1);
  expect(covered).toBeLessThan(6);
  expect(ranges(f.detail())).toEqual([`1-${covered} omitted:table`, `${covered + 1}-6 summary`, '7-8 full']);
});

it('names the oldest floors cut to fit, after the final trim', () => {
  const f = host({ jsonl: chat(8, false), settings: { memoryEnabled: true, recentFullFloors: 3 } });
  const story = f.studio.get({ id: f.id });
  const full = composePrompt(story, '查看船票', f.library(), { explain: true });
  const cut = composePrompt(story, '查看船票', f.library(), { explain: true, byteLimit: full.bytes - 150 });
  expect(cut.truncatedFloors).toBeGreaterThan(0);
  const got = ranges(cut);
  expect(got[0]).toBe(`1-${cut.truncatedFloors} omitted:size`);
  for (let n = 1; n <= cut.truncatedFloors; n++) expect(cut.prompt).not.toContain(`〔叶${two(n)}〕`);
  expect(cut.prompt).toContain(`〔叶${two(cut.truncatedFloors + 1)}〕`);
});

it('puts every floor of random stories in exactly one range that matches the prompt', () => {
  const f = host({ jsonl: chat(30), settings: { memoryEnabled: true, layeredSummary: true } });
  const base = f.studio.get({ id: f.id });
  let seed = 7;
  const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const seen = new Set<string>();
  for (let round = 0; round < 250; round++) {
    const count = next(31);
    const story = { ...base, memoryEnabled: next(4) > 0, layeredSummary: next(3) > 0, recentFullFloors: next(5),
      summaryFloors: next(12), historyFloors: next(8),
      floors: base.floors.slice(0, count).map(floor => next(6) ? floor : { ...floor, hidden: true as const }) };
    const full = composePrompt(story, '查看船票', f.library(), { explain: true, fillHistory: next(4) === 0 });
    const result = next(2) ? full : composePrompt(story, '查看船票', f.library(),
      { explain: true, byteLimit: Math.max(900, full.bytes - next(1500)) });
    const list = result.breakdown!.history?.ranges ?? [];
    let expected = 1;
    const history = result.prompt.split('【近期剧情】')[1]?.split('【当前状态】')[0] ?? '';
    for (const range of list) {
      expect(range.from).toBe(expected);
      expected = range.to + 1;
      seen.add(range.mode + (range.reason ? ':' + range.reason : ''));
      for (let n = range.from; n <= range.to; n++) {
        const told = { full: history.includes(`〔文${two(n)}〕`), summary: history.includes(`[第 ${n} 楼摘要]`),
          chapter: history.includes(`[第 ${range.from}–${range.to} 楼章节总结]`) };
        expect([round, n, told]).toEqual([round, n, { full: range.mode === 'full',
          summary: range.mode === 'summary', chapter: range.mode === 'chapter' }]);
      }
    }
    expect([round, expected]).toEqual([round, count + 1]);
  }
  expect([...seen].sort()).toEqual(['chapter', 'full', 'omitted:hidden', 'omitted:size', 'omitted:summaryLimit',
    'omitted:window', 'summary']);
});

// ---------- World Info

type LoreRow = { comment: string; status: string; reason?: string; trigger?: string; keyword?: string;
  position?: string; depth?: number; outlet?: string; fixed?: string };
const entry = (comment: string, extra: object = {}) => ({ comment, content: `〔${comment}〕`, keys: ['船票'], ...extra });
const ext = (extensions: object) => ({ extensions });

function lore(entries: object[], settings: object = {}, preset?: object) {
  const f = host({ data: { data: { name: '青禾', first_mes: OPENING, character_book: { entries } } }, settings, preset });
  const result = f.detail('查看船票 lantern-post');
  const rows = (result.breakdown!.lore!.rows as LoreRow[]);
  const of = (comment: string) => rows.find(r => r.comment === comment)!;
  const why = (comment: string) => { const r = of(comment); return r.status + (r.reason ? ':' + r.reason : ''); };
  return { f, result, rows, of, why, lore: result.breakdown!.lore! };
}

it('says why each entry was triggered', () => {
  const t = lore([
    entry('常驻', { constant: true, keys: [] }),
    entry('关键词', { keys: ['没有', '船票'], content: '〔关键词〕提到了灯塔' }),
    entry('递归', { keys: ['灯塔'] }),
  ]);
  expect(t.of('常驻')).toMatchObject({ status: 'sent', trigger: 'constant', position: 'after_char' });
  expect(t.of('关键词')).toMatchObject({ status: 'sent', trigger: 'keyword', keyword: '船票' });
  expect(t.of('递归')).toMatchObject({ status: 'sent', trigger: 'recursion', keyword: '灯塔' });
  for (const r of t.rows) expect(t.result.prompt).toContain(`〔${r.comment}〕`);
});

it('says why each entry was not triggered, counting disabled ones only', () => {
  const t = lore([
    entry('没出现', { keys: ['龙'] }),
    entry('无关键词', { keys: [] }),
    entry('次级', { selective: true, secondary_keys: ['龙'] }),
    entry('仅递归', { delay_until_recursion: true }),
    entry('整词', { keys: ['lantern'], content: '〔整词〕' }),
    entry('整词且无关', { keys: ['lanterns'] }),
    entry('空', { content: '  ' }),
    entry('停用甲', { enabled: false }),
    entry('停用乙', { enabled: false }),
  ], { loreWholeWords: true, loreRecursion: false });
  // "-" ends a word, so this needs a key glued to more letters.
  expect(t.why('整词')).toBe('sent');
  expect(t.why('没出现')).toBe('missed:keys');
  expect(t.why('无关键词')).toBe('missed:noKeys');
  expect(t.why('次级')).toBe('missed:secondary');
  expect(t.why('仅递归')).toBe('missed:delayed');
  expect(t.why('整词且无关')).toBe('missed:keys');
  expect(t.why('空')).toBe('missed:empty');
  expect(t.rows.some(r => r.comment.startsWith('停用'))).toBe(false);
  expect(t.lore).toMatchObject({ disabled: 2, sent: 1, missed: 6, unplaced: 0 });
  const glued = lore([entry('整词', { keys: ['lant'] })], { loreWholeWords: true });
  expect(glued.why('整词')).toBe('missed:wholeWords');
});

it('lists template entries apart from ordinary settings, with what their directive did', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const t = lore([
    entry('[InitialVariables]起始', { constant: true, content: '{"gold":1}' }),
    entry('[RENDER:BEFORE]装饰', { constant: true }),
    entry('[GENERATE:BEFORE]前置', { constant: true }),
    entry('@INJECT pos=1', { constant: true }),
    entry('@INJECT target=assistant, index=99', { constant: true }),
    entry('[GENERATE:99:AFTER]越界', { constant: true }),
    entry('[GENERATE:AFTER]概率', { constant: true, extensions: {}, probability: 10 }),
    entry('[GENERATE:AFTER]落空', { constant: true, content: '{{// 无}}' }),
  ]);
  expect(t.why('[InitialVariables]起始')).toBe('missed:template');
  expect(t.why('[RENDER:BEFORE]装饰')).toBe('missed:template');
  expect(t.of('[GENERATE:BEFORE]前置')).toMatchObject({ status: 'sent', position: 'template' });
  expect(t.why('@INJECT pos=1')).toBe('sent');
  expect(t.why('@INJECT target=assistant, index=99')).toBe('unplaced:noTarget');
  expect(t.why('[GENERATE:99:AFTER]越界')).toBe('unplaced:noTarget');
  expect(t.why('[GENERATE:AFTER]落空')).toBe('missed:emptyRender');
  expect(['sent', 'missed:probability']).toContain(t.why('[GENERATE:AFTER]概率'));
});

const every = (extra: object = {}) => [
  entry('前', { constant: true, position: 'before_char', ...extra }),
  entry('后', { constant: true, position: 'after_char' }),
  entry('示例前', { constant: true, ...ext({ position: 5 }) }),
  entry('注释前', { constant: true, ...ext({ position: 2 }) }),
  entry('注释后', { constant: true, ...ext({ position: 3 }) }),
  entry('无名出口', { constant: true, ...ext({ position: 7 }) }),
  entry('无人引用', { constant: true, ...ext({ position: 7, outlet_name: '角落' }) }),
  entry('有人引用', { constant: true, ...ext({ position: 7, outlet_name: '桌面' }) }),
  entry('深度', { constant: true, ...ext({ position: 4, depth: 3 }) }),
];

it('puts first the entries that were hit but have nowhere to go', () => {
  const preset = { prompts: [{ identifier: 'main', name: '主', content: '看{{outlet::桌面}}' },
    { identifier: 'chatHistory', name: '历史', marker: true }] };
  const t = lore([...every(), entry('龙', { keys: ['龙'] })], { authorsNoteInterval: 0 }, preset);
  expect(t.why('前')).toBe('unplaced:noSlot');
  expect(t.why('后')).toBe('unplaced:noSlot');
  expect(t.why('示例前')).toBe('unplaced:noSlot');
  expect(t.why('注释前')).toBe('unplaced:noteNotDue');
  expect(t.why('注释后')).toBe('unplaced:noteNotDue');
  expect(t.why('无名出口')).toBe('unplaced:outletNoName');
  expect(t.why('无人引用')).toBe('unplaced:outletUnused');
  expect(t.of('有人引用')).toMatchObject({ status: 'sent', position: 'outlet', outlet: '桌面' });
  expect(t.of('深度')).toMatchObject({ status: 'sent', position: 'in_chat', depth: 3 });
  expect(t.rows.map(r => r.status)).toEqual([...Array(7).fill('unplaced'), 'sent', 'sent', 'missed']);
  for (const r of t.rows.filter(r => r.status !== 'missed'))
    expect([r.comment, t.result.prompt.includes(`〔${r.comment}〕`)]).toEqual([r.comment, r.status === 'sent']);
});

it('counts every position as sent when there is no preset and the note is due', () => {
  const t = lore(every(), { authorsNoteInterval: 1 });
  expect(t.rows.filter(r => r.status === 'unplaced').map(r => r.comment)).toEqual(['无名出口', '无人引用', '有人引用']);
  for (const name of ['前', '后', '示例前', '注释前', '注释后']) expect(t.why(name)).toBe('sent');
});

it('says when an entry rendered to nothing', () => {
  const t = lore([
    entry('空深度', { constant: true, content: '{{// 无}}', ...ext({ position: 4, depth: 1 }) }),
    entry('空前置', { constant: true, content: '{{// 无}}', position: 'before_char' }),
  ]);
  expect(t.why('空深度')).toBe('missed:emptyRender');
  expect(t.why('空前置')).toBe('missed:emptyRender');
});

it('reports the table budget and duplicate numbers from the scan without changing its result', () => {
  const book = (id: string, entries: object[]) => ({ id, name: id, scanDepth: 4, tokenBudget: 2048,
    recursiveScanning: true, maxRecursionSteps: 3, importedAt: '', entries: entries as never });
  const row = (uid: string, order: number) => ({ uid, keys: ['票'], secondaryKeys: [], selective: false,
    selectiveLogic: 0, constant: false, content: '长'.repeat(30000), comment: uid, enabled: true, order, position: 'after_char' });
  const books = [book('__tavern_tabledb__', [row('a', 2), row('b', 1)]), book('plain', [row('c', 1), row('c', 1)])];
  const options = { recentMessages: ['船票'], currentTurn: 1, cooldownTurns: 0, injectedLorebookTurns: {} };
  const notes: Record<string, string>[] = [];
  const watched = scanLorebooks(books, { ...options, onEntry: note => notes.push({ id: note.entryKey,
    outcome: note.skipped ?? note.via! }) });
  expect(watched).toEqual(scanLorebooks(books, options));
  expect(notes).toEqual([{ id: '__tavern_tabledb__:a', outcome: 'keyword' }, { id: '__tavern_tabledb__:b', outcome: 'budget' },
    { id: 'plain:c', outcome: 'keyword' }, { id: 'plain:c', outcome: 'duplicate' }]);
});

it('lists at most 200 entries and counts the rest', () => {
  const t = lore([...Array.from({ length: 230 }, (_, i) => entry('无' + i, { keys: ['龙'] })),
    entry('有', { constant: true }), entry('停', { enabled: false })]);
  expect(t.rows).toHaveLength(200);
  expect(t.rows[0].comment).toBe('有');
  expect(t.lore).toMatchObject({ sent: 1, missed: 230, unplaced: 0, disabled: 1 });
});

// ---------- positions the reader cannot set but a file can

it('keeps an entry whose depth falls between 0 and 1, or whose position is unknown', () => {
  const f = host({ data: { data: { name: '青禾', first_mes: OPENING, character_book: { entries: [
    entry('半层', { constant: true, ...ext({ position: 4, depth: 0.5 }) }), entry('怪位置', { constant: true }),
  ] } } } });
  (f.studio.get({ id: f.id }).card.embeddedLorebook!.entries[1] as { position: string }).position = 'nowhere';
  const result = f.detail();
  expect(result.prompt).toContain('〔半层〕');
  expect(result.prompt).toContain('〔怪位置〕');
  const rows = result.breakdown!.lore!.rows as LoreRow[];
  expect(rows.find(r => r.comment === '半层')).toMatchObject({ status: 'sent', position: 'after_char', fixed: 'depth' });
  expect(rows.find(r => r.comment === '怪位置')).toMatchObject({ status: 'sent', position: 'after_char', fixed: 'position' });
  expect(result.matchedLore.map(l => l.position)).toEqual(['after_char', 'after_char']);
});

it('loses no entry that an import or a helper script places oddly', () => {
  const f = host();
  const book = f.studio.importLorebook({ name: '书', json: JSON.stringify({ entries: [
    entry('怪编号', { constant: true, position: 99 }), entry('负深度', { constant: true, position: 4, depth: -3 }),
    entry('超深', { constant: true, position: 4, depth: 100000 }), entry('缺名出口', { constant: true, position: 7 }),
  ] }) });
  f.studio.configure({ ...f.ref(), lorebookIds: [book.id] });
  const result = f.detail();
  for (const name of ['怪编号', '负深度', '超深']) expect(result.prompt).toContain(`〔${name}〕`);
  const rows = result.breakdown!.lore!.rows as LoreRow[];
  expect(rows.find(r => r.comment === '怪编号')).toMatchObject({ status: 'sent', position: 'after_char' });
  expect(rows.find(r => r.comment === '超深')).toMatchObject({ status: 'sent', depth: 100000 });
  // As in SillyTavern, an outlet without a name goes nowhere; the preview says so.
  expect(rows.find(r => r.comment === '缺名出口')).toMatchObject({ status: 'unplaced', reason: 'outletNoName' });
  expect(loreEntryFrom({ position: { type: 'nowhere' }, content: 'x' }))
    .toMatchObject({ position: 'after_char' });
  expect(loreEntryFrom({ position: { type: 'at_depth', depth: 0.5 }, content: 'x' }))
    .toMatchObject({ position: 'in_chat', depth: 4 });
});

it.each(['constructor', '__proto__', 'toString'])('opens a story with an outlet named %s', name => {
  const t = lore([entry('出口', { constant: true, ...ext({ position: 7, outlet_name: name }) }),
    entry('引用', { constant: true, content: `〔引用〕{{outlet::${name}}}` })]);
  expect(t.result.prompt).toContain('〔引用〕〔出口〕');
  expect(t.why('出口')).toBe('sent');
});

it('refuses an outlet without a name and a depth out of range in the editor', () => {
  const f = host();
  const book = f.studio.createLorebook({ name: '书' });
  const save = (entry: object) => f.studio.editEntry({ id: book.id, entry } as never, 'save');
  expect(() => save({ content: 'x', position: 'outlet' })).toThrow(/出口名称/);
  expect(() => save({ content: 'x', position: 'in_chat', depth: 0.5 })).toThrow();
  expect(() => save({ content: 'x', position: 'in_chat', depth: 100 })).toThrow();
  expect(() => save({ content: 'x', position: 'nowhere' })).toThrow();
});

// ---------- preset slots

type Slot = { identifier: string; name: string; marker: boolean; role: string; position: string; depth?: number;
  tokens: number; text?: string; empty?: true; unsent?: string };

it('lists every enabled preset entry in order with what it rendered to', () => {
  const f = host({ data: richCard, preset: { prompts: [...richPreset.prompts,
    { identifier: 'half', name: '半层', content: '〔半层预设〕', injection_position: 1, injection_depth: 0.5 },
    { identifier: 'off', name: '停用', content: '不送', enabled: false }] }, settings: {} });
  const result = f.detail();
  const slots = result.breakdown!.slots as Slot[];
  expect(slots.map(s => s.identifier)).toEqual(['main', 'worldInfoBefore', 'charDescription', 'worldInfoAfter', 'blank',
    'chatHistory', 'deep', 'jail', 'half']);
  const of = (id: string) => slots.find(s => s.identifier === id)!;
  expect(of('charDescription')).toMatchObject({ name: '角色描述', marker: true, position: 'before', role: 'system' });
  expect(of('blank')).toMatchObject({ empty: true, tokens: 0, position: 'before' });
  expect(of('chatHistory')).toMatchObject({ position: 'history', marker: true });
  expect(of('deep')).toMatchObject({ position: 'depth', depth: 1, text: '〔预设深度〕' });
  expect(of('jail')).toMatchObject({ position: 'after', role: 'assistant', text: '〔预设末尾〕' });
  expect(of('half')).toMatchObject({ unsent: 'depth' });
  expect(result.prompt).not.toContain('〔半层预设〕');
  for (const slot of slots) if (slot.text && !slot.unsent) {
    expect(result.prompt).toContain(slot.text);
    expect(slot.tokens).toBe(estimateContextTokens(slot.text));
  }
});

it('shows a slot as it is sent when sensitive words are replaced', () => {
  const f = host({ preset: { prompts: [{ identifier: 'main', name: '主', content: '〔主〕船票' }] },
    settings: { sensitiveFilterConfig: { enabled: true, customWordsText: '船票=ㄔㄨㄢˊㄆㄧㄠˋ' } } });
  const result = f.detail();
  const [slot] = result.breakdown!.slots as Slot[];
  expect(slot.text).toBe('〔主〕ㄔㄨㄢˊㄆㄧㄠˋ');
  expect(result.prompt).toContain(slot.text);
  expect(result.breakdown!.tokens.parts.map(p => p.key)).toContain('hint');
});

it('leaves out what does not apply', () => {
  const f = host({ jsonl: row({ user_name: '旅人', chat_metadata: {} }) + '\n' + row({ mes: OPENING }) + '\n'
    + row({ is_user: true, mes: '走' }) + '\n' + row({ mes: '到了' }) });
  const breakdown = f.detail().breakdown!;
  expect(breakdown).not.toHaveProperty('slots');
  expect(breakdown).not.toHaveProperty('lore');
  expect(breakdown.history!.ranges).toHaveLength(1);
});

// ---------- tokens and size

it('splits the estimate into segments that add up to the total', () => {
  const f = rich({ sensitiveFilterConfig: { enabled: false } });
  const result = f.detail();
  const { total, parts } = result.breakdown!.tokens;
  expect(parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(total);
  expect(parts.map(p => p.key)).toEqual(['world', 'opening', 'summary', 'history', 'depth', 'note', 'state', 'goals',
    'action', 'rules']);
  // Nothing is counted twice: estimated apart, the segments only differ from the whole by rounding and line breaks.
  expect(Math.abs(total - estimateContextTokens(result.prompt))).toBeLessThan(result.prompt.split('\n').length);
});

it('drops slot texts, never numbers, when the reply would pass the IPC limit', () => {
  // A depth between 0 and 1 is listed but never sent, so these outgrow the prompt limit through a macro.
  const unsent = (count: number) => Array.from({ length: count }, (_, i) => ({ identifier: 'half' + i, name: '半' + i,
    content: '{{scenario}}', injection_position: 1, injection_depth: 0.5 }));
  const run = (scenario: string) => {
    const result = host({ data: { data: { name: '青禾', first_mes: OPENING, scenario } },
      preset: { prompts: unsent(30) } }).detail();
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2 * 1024 * 1024);
    const slots = result.breakdown!.slots as (Slot & { textOmitted?: true })[];
    expect(slots).toHaveLength(30);
    expect(slots.every(s => s.tokens > 10000)).toBe(true);
    return { slots };
  };
  // Texts past the slot budget go first.
  const plain = run('长'.repeat(30000));
  expect(plain.slots.filter(s => s.text).length).toBeGreaterThan(0);
  expect(plain.slots.filter(s => s.textOmitted && !('text' in s)).length).toBeGreaterThan(0);
  // Text that grows six times over in JSON takes every slot text with it.
  const escaped = run('\u0001'.repeat(45000));
  expect(escaped.slots.every(s => s.textOmitted && !('text' in s))).toBe(true);
});

it('never returns undefined own properties', () => {
  const result = rich().detail();
  const walk = (value: unknown, path: string) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      expect([path + '.' + key, child === undefined]).toEqual([path + '.' + key, false]);
      walk(child, path + '.' + key);
    }
  };
  walk(result.breakdown, 'breakdown');
});
