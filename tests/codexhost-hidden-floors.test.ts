import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, SETUP, Studio, type Runner } from '../src/codexhost/backend.js';
import { ensureHostEjsLoaded } from '../src/codexhost/composer.js';
import { candidatesOf } from '../src/codexhost/store.js';
import { parseSillyTavernChatJsonl } from '../src/core/st-chat-importer.js';
import type { ProxyFn } from '../src/codexhost/external-api.js';

const dirs: string[] = [];
// Templates run in the Host sandbox, as they do once the reader has opened a story that has them.
beforeAll(ensureHostEjsLoaded);
beforeEach(() => {
  const host = mkdtempSync(join(tmpdir(), 'tavern-test-host-'));
  dirs.push(host);
  vi.stubEnv('CODEXHOST_DATA_DIR', host);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The card asks for the history-derived macros and EJS reads, so a leak through either shows up.
const card = { data: { name: '青禾', description: '渡口守夜人。上一句回复：{{lastCharMessage}}', personality: '寡言',
  scenario: '雨夜渡口，第{{lastMessageId}}条。', first_mes: '{{char}}望向水面。',
  system_prompt: '上一句：<%= last_char_message %>；全部：<%= getChatMessages(0, 99).join("/") %>',
  extensions: { depth_prompt: { prompt: '〔深度注入〕', depth: 2, role: 'system' } },
  character_book: { entries: [
    { keys: ['船票'], content: '〔设定·船票〕铜色船票只能用一次。', comment: '船票' },
    { keys: ['暗号'], content: '〔设定·暗号〕灯灭三次。', comment: '暗号' },
  ] } } };

const row = (value: unknown) => JSON.stringify(value);
const reply = (n: number) => `〔文${n}〕船夫收起缆绳。`;
const chat = (count: number, extra: (n: number) => object = () => ({})) => [
  row({ user_name: '旅人', chat_metadata: {} }), row({ mes: '{{char}}望向水面。' }),
  ...Array.from({ length: count }, (_, i) => [row({ is_user: true, mes: `〔行${i + 1}〕` }),
    row({ mes: reply(i + 1), extra: { tavern_memory_summary: `〔摘${i + 1}〕`, reasoning: `〔思${i + 1}〕` },
      ...extra(i + 1) })]).flat()].join('\n');

const SETTINGS = { memoryEnabled: true, recentFullFloors: 2, authorsNote: '〔注释〕', authorsNoteEnabled: true,
  authorsNoteDepth: 3 };

// A played story with the external API standing in for both the planner and the writer.
function played(count = 6, { data = card as object, jsonl = chat(count), settings = {} as object } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-hidden-'));
  dirs.push(dir);
  const planned: string[][] = [], written: string[][] = [];
  const proxy = vi.fn<ProxyFn>(async request => {
    const { messages } = (request as unknown as { payload: { messages: { content: string }[] } }).payload;
    const plan = /Plot Planner/.test(messages[0].content);
    (plan ? planned : written).push(messages.map(m => m.content));
    return { content: [], structuredContent: { status: 200, body: { choices: [{ message: {
      content: plan ? '<plot>〔细纲〕</plot>' : '〔新〕船到了对岸。' } }] } } };
  });
  const studio = new Studio(dir, vi.fn<Runner>(), undefined, proxy);
  studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const base = studio.create({ json: JSON.stringify(data), player: '旅人' });
  const id = studio.importChat({ id: base.id, revision: 0, jsonl }).story.id;
  const ref = () => ({ id, revision: studio.get({ id }).revision });
  studio.configure({ ...ref(), backgroundExecutor: 'external_api', plotPlannerConfig: { enabled: true, contextTurns: 2 },
    ...SETTINGS, ...settings });
  return { dir, studio, proxy, id, ref, planned, written,
    preview: (input = '查看船票') => studio.preview({ ...ref(), harness: 'claude-code', input }),
    detail: (input = '查看船票') => studio.previewDetail({ ...ref(), harness: 'claude-code', input }) };
}
type Played = ReturnType<typeof played>;

async function plan(f: Played, input = '查看船票') {
  await f.studio.planStart({ ...f.ref(), input });
  await vi.waitFor(async () => expect((await f.studio.syncBackground({ id: f.id })).view.backgroundJob).toBeUndefined());
  return f.planned.at(-1)![1];
}

// Locked before hidden floors existed: with nothing hidden these texts must never change.
it('keeps the writer prompt byte for byte when no floor is hidden', () => {
  const f = played();
  expect(f.preview()).toMatchInlineSnapshot(`
    "【人物与世界】青禾
    上一句：〔文6〕船夫收起缆绳。；全部：青禾望向水面。/〔行1〕/〔文1〕船夫收起缆绳。/〔行2〕/〔文2〕船夫收起缆绳。/〔行3〕/〔文3〕船夫收起缆绳。/〔行4〕/〔文4〕船夫收起缆绳。/〔行5〕/〔文5〕船夫收起缆绳。/〔行6〕/〔文6〕船夫收起缆绳。/查看船票
    渡口守夜人。上一句回复：〔文6〕船夫收起缆绳。
    寡言
    雨夜渡口，第7条。
    〔设定·船票〕铜色船票只能用一次。
    青禾望向水面。
    【近期剧情】
    [第 1 楼摘要] 〔摘1〕
    [第 2 楼摘要] 〔摘2〕
    [第 3 楼摘要] 〔摘3〕
    [第 4 楼摘要] 〔摘4〕
    旅人：〔行5〕
    青禾：〔文5〕船夫收起缆绳。
    【作者注释】〔注释〕
    旅人：〔行6〕
    〔深度注入〕
    青禾：〔文6〕船夫收起缆绳。
    【当前状态】
    {}
    【玩家行动】
    旅人：查看船票
    【续写约定】互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。
    需要更新状态时，在文末追加 <update>[JSON Patch]</update>，标签内填写有效的 JSON Patch 数组。
    请在正文末尾、<update> 之前或之外，用 <memory_summary>...</memory_summary> 包裹约 150–250 字的客观剧情小总结。"
  `);
  expect(f.preview('选2')).toMatchInlineSnapshot(`
    "【人物与世界】青禾
    上一句：〔文6〕船夫收起缆绳。；全部：青禾望向水面。/〔行1〕/〔文1〕船夫收起缆绳。/〔行2〕/〔文2〕船夫收起缆绳。/〔行3〕/〔文3〕船夫收起缆绳。/〔行4〕/〔文4〕船夫收起缆绳。/〔行5〕/〔文5〕船夫收起缆绳。/〔行6〕/〔文6〕船夫收起缆绳。/选2
    渡口守夜人。上一句回复：〔文6〕船夫收起缆绳。
    寡言
    雨夜渡口，第7条。
    青禾望向水面。
    【近期剧情】
    [第 1 楼摘要] 〔摘1〕
    [第 2 楼摘要] 〔摘2〕
    [第 3 楼摘要] 〔摘3〕
    [第 4 楼摘要] 〔摘4〕
    旅人：〔行5〕
    青禾：〔文5〕船夫收起缆绳。
    【作者注释】〔注释〕
    旅人：〔行6〕
    〔深度注入〕
    青禾：〔文6〕船夫收起缆绳。
    【当前状态】
    {}
    【玩家行动】
    旅人：选2
    【续写约定】互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。
    需要更新状态时，在文末追加 <update>[JSON Patch]</update>，标签内填写有效的 JSON Patch 数组。
    请在正文末尾、<update> 之前或之外，用 <memory_summary>...</memory_summary> 包裹约 150–250 字的客观剧情小总结。"
  `);
});

it('keeps the planner task byte for byte when no floor is hidden', async () => {
  const f = played();
  expect(await plan(f)).toMatchInlineSnapshot(`
    "【角色基础信息】
    角色名: 青禾
    当前情景: 雨夜渡口，第{{lastMessageId}}条。
    核心性格: 寡言

    【本轮已命中的世界书词条】
    ### L001 船票
    〔设定·船票〕铜色船票只能用一次。

    【世界书索引】
    - L001 | 触发 | 船票 | 船票
    - L002 | 触发 | 暗号 | 暗号
    如需让写手临时读取未命中的设定，在提纲外附 <lore>L003, L017</lore>，最多 6 条。只写方向，不要编造未读细节。

    【近期剧情（最近 2 轮）】
    --- Turn #5 ---
    【旅人】〔行5〕
    【青禾】〔文5〕船夫收起缆绳。

    --- Turn #6 ---
    【旅人】〔行6〕
    【青禾】〔文6〕船夫收起缆绳。

    【本轮玩家输入】
    查看船票

    请输出本轮 \`<plot>...</plot>\` 推进提纲（及必要时的 \`<recall>...</recall>\`）："
  `);
});

// Everything floor n holds that could reach a model.
const traces = (n: number) => [`〔行${n}〕`, `〔文${n}〕`, `〔摘${n}〕`, `〔思${n}〕`];
const expectGone = (text: string, ...floors: number[]) => {
  for (const n of floors) for (const trace of traces(n)) expect(text).not.toContain(trace);
};
const hide = (f: { studio: Studio; ref(): { id: string; revision: number } }, floors: string, hidden = true) =>
  f.studio.setHidden({ ...f.ref(), floors, hidden });
const history = (text: string) => text.split('【近期剧情】\n')[1].split('\n【当前状态】')[0];
const full = (n: number) => `旅人：〔行${n}〕\n青禾：〔文${n}〕船夫收起缆绳。`;
const line = (n: number) => `[第 ${n} 楼摘要] 〔摘${n}〕`;
/** The history section without the note and depth prompt that sit inside it. */
const bare = (text: string) => history(text).split('\n')
  .filter(part => part !== '〔深度注入〕' && part !== '【作者注释】〔注释〕').join('\n');

function exported(f: { studio: Studio; id: string }, format: 'archive' | 'jsonl') {
  const { downloadId, chunkCount } = f.studio.exportBegin({ id: f.id, format });
  return Buffer.concat(Array.from({ length: chunkCount }, (_, index) =>
    Buffer.from(f.studio.downloads.chunk({ downloadId, index }).data, 'base64'))).toString();
}

type Path = 'direct' | 'director' | 'external';

// The same played story sent through each writing path; `task` is the text that path really wrote.
async function sender(path: Path, prepare: (f: { studio: Studio; ref(): { id: string; revision: number } }) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-hidden-'));
  dirs.push(dir);
  const sent: string[] = [];
  const replies = new Map<string, any>();
  const run: Runner = async (args, input) => {
    if (args[0] === 'delegate') return { threadId: 'ag-director', harnessId: 'antigravity' };
    if (args[1] === 'list') return { threads: [] };
    const [, action, id] = args;
    const base = { threadId: id, harnessId: path === 'director' ? 'antigravity' : 'claude-code' };
    if (action === 'send') {
      sent.push(input!);
      const turnId = 'turn' + sent.length;
      replies.set(id, { status: 'running', turn: { turnId, status: 'running' } });
      return { ...base, status: 'running', turnId };
    }
    return { ...base, ...(replies.get(id) ?? { status: 'completed', turn: { turnId: 'init', status: 'completed' },
      totalTurns: 1, turns: [{ messages: [{ role: 'user', text: SETUP }] }] }) };
  };
  const proxy = vi.fn<ProxyFn>(async request => {
    const { messages } = (request as unknown as { payload: { messages: { content: string }[] } }).payload;
    sent.push(messages[1].content);
    return { content: [], structuredContent: { status: 200, body: { choices: [{ message: { content: '〔新〕' } }] } } };
  });
  const host = join(dir, 'isolated-host'), handoff = join(dir, 'handoff');
  const studio = new Studio(dir, run, host, proxy);
  const id = studio.importChat({ id: studio.create({ json: JSON.stringify(card), player: '旅人' }).id,
    revision: 0, jsonl: chat(6) }).story.id;
  const ref = () => ({ id, revision: studio.get({ id }).revision });
  studio.configure({ ...ref(), directorMode: 'subagent', ...SETTINGS });
  if (path === 'director') await studio.setupDirector({ mode: 'create' });
  if (path === 'external') studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  if (path === 'direct') {
    studio.configure({ ...ref(), dispatchMode: 'direct' });
    await studio.bind({ ...ref(), harness: 'claude-code', thread: 'cc1' });
  }
  await studio.ensureEjsForStory(studio.get({ id }));
  prepare({ studio, ref });
  const harness = path === 'external' ? 'external-api' : path === 'director' ? 'antigravity' : 'claude-code';
  const pending = (await studio.start({ ...ref(), harness, input: '查看船票',
    ...(path === 'direct' && { thread: 'cc1' }) })).pending!;
  if (path === 'external') await vi.waitFor(() => expect(sent).toHaveLength(1));
  const task = path === 'director' ? readFileSync(join(handoff, pending.handoffFile!), 'utf8') : sent.at(-1)!;
  return { task, studio, id };
}

it.each(['direct', 'director', 'external'] as const)(
  '%s: a hidden floor leaves no trace in the task, and restoring brings the task back byte for byte', async path => {
    const untouched = await sender(path, () => {});
    expect(bare(untouched.task)).toBe([line(1), line(2), line(3), line(4), full(5), full(6)].join('\n'));

    const hidden = await sender(path, f => { hide(f, '2，6'); });
    expectGone(hidden.task, 2, 6);
    // With floor 6 gone the window of two reaches one floor further back.
    expect(bare(hidden.task)).toBe([line(1), line(3), full(4), full(5)].join('\n'));

    const restored = await sender(path, f => { hide(f, '2，6'); hide(f, '1-6', false); });
    expect(restored.task).toBe(untouched.task);
  });

it('keeps hidden floors out of the planner task, and restores it byte for byte', async () => {
  const f = played();
  const before = await plan(f);
  hide(f, '6');
  const task = await plan(f);
  expectGone(task, 6);
  // The window of two still holds two floors, under their own numbers.
  expect(task).toContain('--- Turn #4 ---\n【旅人】〔行4〕');
  expect(task).toContain('--- Turn #5 ---\n【旅人】〔行5〕');
  expect(task).not.toContain('Turn #6');
  hide(f, '6', false);
  expect(await plan(f)).toBe(before);
});

it('drops a plan made before the floors changed, and saves nothing when nothing changes', async () => {
  const f = played();
  await plan(f);
  expect(f.studio.get({ id: f.id }).pendingPlotPlan).toBeDefined();
  const revision = f.ref().revision;
  hide(f, '1-3', false);
  expect(f.ref().revision).toBe(revision);
  expect(f.studio.get({ id: f.id }).pendingPlotPlan).toBeDefined();
  hide(f, '3');
  expect(f.ref().revision).toBe(revision + 1);
  expect(f.studio.get({ id: f.id }).pendingPlotPlan).toBeUndefined();
  expect(f.studio.view(f.studio.get({ id: f.id })).pendingPlotPlan).toBeUndefined();
});

it('counts only the floors that stay for the full window, the summaries and their number', () => {
  // A bound thread keeps what it was told, so a direct story takes the set number of recent floors.
  const plain = played(8, { settings: { dispatchMode: 'direct', memoryEnabled: false, historyFloors: 2 } });
  hide(plain, '7');
  expect(bare(plain.preview())).toBe([full(6), full(8)].join('\n'));
  expect(plain.detail()).toMatchObject({ truncatedFloors: 5, hiddenFloors: 1 });

  const f = played(8, { settings: { recentFullFloors: 2, summaryFloors: 3 } });
  hide(f, '4-5，7');
  expect(bare(f.preview())).toBe([line(1), line(2), line(3), full(6), full(8)].join('\n'));
  expect(f.detail()).toMatchObject({ truncatedFloors: 0, hiddenFloors: 3 });
  // Three summaries still means three floors that stay.
  hide(f, '4-5', false);
  expect(bare(f.preview())).toBe([line(3), line(4), line(5), full(6), full(8)].join('\n'));
  expect(f.detail()).toMatchObject({ truncatedFloors: 2, hiddenFloors: 1 });
});

it('counts only visible messages for in-chat depth and regex depth', () => {
  const regex = { id: 'r1', scriptName: '最近两楼', findRegex: '/船夫/g', replaceString: '〔近〕船夫', placement: [2],
    disabled: false, promptOnly: true, markdownOnly: false, minDepth: 0, maxDepth: 3 };
  const f = played(5, { data: { data: { ...card.data, extensions: { ...card.data.extensions, regex_scripts: [regex] } } } });
  const marked = (n: number) => `青禾：〔文${n}〕〔近〕船夫收起缆绳。`;
  expect(history(f.preview())).toBe([line(1), line(2), line(3), '旅人：〔行4〕', marked(4), '【作者注释】〔注释〕',
    '旅人：〔行5〕', '〔深度注入〕', marked(5)].join('\n'));
  hide(f, '5');
  // Both the injected blocks and the regex now count from floor 4's reply.
  expect(history(f.preview())).toBe([line(1), line(2), '旅人：〔行3〕', marked(3), '【作者注释】〔注释〕',
    '旅人：〔行4〕', '〔深度注入〕', marked(4)].join('\n'));
});

it('does not trigger world info from hidden text, while timed counting still goes by real turns', () => {
  const jsonl = chat(6).replace('〔行6〕', '〔行6〕问起暗号');
  const f = played(6, { jsonl, settings: { authorsNoteInterval: 7 } });
  expect(f.preview()).toContain('〔设定·暗号〕');
  expect(f.preview()).toContain('【作者注释】');
  hide(f, '6');
  expect(f.preview()).not.toContain('〔设定·暗号〕');
  // Still the seventh turn of the story, so the note is due although only five floors are visible.
  expect(f.preview()).toContain('【作者注释】〔注释〕');
  expect(f.preview()).toContain('雨夜渡口，第7条。');
});

it('reads numbered choices from the reply right before, never from an older menu', () => {
  const menu = (a: string, b: string) => `\n<options>\n1. ${a}\n2. ${b}\n</options>`;
  const jsonl = chat(4, n => n === 3 ? { mes: reply(3) + menu('〔甲〕', '〔乙〕') }
    : n === 4 ? { mes: reply(4) + menu('〔丙〕', '〔丁〕') } : {}).replace('〔行4〕', '选1');
  const f = played(4, { jsonl });
  expect(f.preview('选2')).toContain('旅人：选2\n【已选行动】〔丁〕');
  expect(history(f.preview())).toContain('旅人：选1\n【已选行动】〔甲〕');
  hide(f, '4');
  const last = f.preview('选2');
  expect(last).toContain('【玩家行动】\n旅人：选2\n【续写约定】');
  expect(last).not.toContain('【已选行动】');
  hide(f, '4', false);
  hide(f, '3');
  const earlier = history(f.preview('选2'));
  expect(earlier).toContain('旅人：选1\n');
  expect(earlier).not.toContain('〔甲〕');
});

it('keeps hidden text out of message macros and EJS reads, with state and message count from the real last floor', () => {
  const jsonl = chat(6, n => ({ variables: [{ stat_data: { 进度: `〔态${n}〕` } }] }));
  const f = played(6, { jsonl });
  hide(f, '6');
  const text = f.preview();
  expectGone(text, 6);
  expect(text).toContain('上一句回复：〔文5〕船夫收起缆绳。');
  expect(text).toContain('上一句：〔文5〕船夫收起缆绳。；全部：青禾望向水面。/〔行1〕/');
  expect(text).toContain('〔行5〕/〔文5〕船夫收起缆绳。/查看船票');
  expect(text).toContain('【当前状态】\n{"进度":"〔态6〕"}');
  expect(text).toContain('雨夜渡口，第7条。');
  hide(f, '1-6');
  expect(f.preview()).toContain('上一句回复：青禾望向水面。');
});

it('still writes on with every floor hidden', async () => {
  const f = played();
  hide(f, '1-6');
  const text = f.preview('选2');
  expectGone(text, 1, 2, 3, 4, 5, 6);
  expect(text).toContain('【近期剧情】');
  expect(text).toContain('旅人：选2');
  expect(f.detail()).toMatchObject({ truncatedFloors: 0, hiddenFloors: 6 });
  expectGone(await plan(f), 1, 2, 3, 4, 5, 6);
  await f.studio.start({ ...f.ref(), harness: 'external-api', input: '查看船票' });
  await vi.waitFor(async () => expect((await f.studio.sync({ id: f.id })).floors).toHaveLength(7));
  expect(f.studio.get({ id: f.id }).floors[6].hidden).toBeUndefined();
});

it('leaves a chapter out while one of its floors is hidden', () => {
  const leaf = (n: number) => `〔叶${n}〕船夫记下了这一程的见闻与各人的打算。`;
  const rows = [row({ user_name: '旅人', chat_metadata: { baibai_book: { summaries: [
    { id: 'p1', level: 1, childIds: ['l1', 'l2', 'l3', 'l4'], text: '〔章一〕众人渡河。' },
    { id: 'p2', level: 1, childIds: ['l5', 'l6', 'l7', 'l8'], text: '〔章二〕夜泊。' }] } } }), row({ mes: '{{char}}望向水面。' }),
  ...Array.from({ length: 20 }, (_, i) => [row({ is_user: true, mes: `〔行${i + 1}〕` }),
    row({ mes: reply(i + 1), extra: { bbs_leaf: { id: 'l' + (i + 1), text: leaf(i + 1), swipe: 0 }, tavern_memory_summary: leaf(i + 1) } })]).flat()];
  const f = played(20, { jsonl: rows.join('\n'), settings: { layeredSummary: true } });
  const info = () => f.studio.view(f.studio.get({ id: f.id })).pairedHistoryInfo;
  const before = f.preview();
  expect(before).toContain('[第 1–4 楼章节总结] 〔章一〕');
  expect(info()).toEqual({ chapters: 2, usable: 2 });
  hide(f, '2');
  const text = f.preview();
  expect(text).not.toContain('〔章一〕');
  expect(text).not.toContain('〔叶2〕');
  expect(text).toContain(`[第 1 楼摘要] ${leaf(1)}\n[第 3 楼摘要] ${leaf(3)}\n[第 4 楼摘要] ${leaf(4)}\n[第 5–8 楼章节总结] 〔章二〕`);
  expect(info()).toEqual({ chapters: 2, usable: 1 });
  // The chat file keeps the chapter record, so restoring the floor in the copy brings its chapter back.
  const copy = f.studio.importChat({ ...f.ref(), jsonl: exported(f, 'jsonl') }).story.id;
  const ref = () => ({ id: copy, revision: f.studio.get({ id: copy }).revision });
  const read = () => f.studio.preview({ ...ref(), harness: 'claude-code', input: '查看船票' });
  expect(f.studio.get({ id: copy }).floors[1].hidden).toBe(true);
  expect(read()).not.toContain('〔章一〕');
  f.studio.setHidden({ ...ref(), floors: '2', hidden: false });
  expect(read()).toContain('[第 1–4 楼章节总结] 〔章一〕');
  // A hidden floor before a chapter moves its position, not its numbers.
  hide(f, '2', false);
  hide(f, '9');
  expect(f.preview()).toContain('[第 5–8 楼章节总结] 〔章二〕');
  hide(f, '9', false);
  expect(f.preview()).toBe(before);
});

it('keeps hidden floors out of the goal planner’s earlier story', async () => {
  const f = played(8, { settings: { plotGoalsConfig: { enabled: true } } });
  const earlier = async () => {
    await f.studio.planStart({ ...f.ref(), input: '查看船票' });
    await vi.waitFor(async () => expect((await f.studio.syncBackground({ id: f.id })).view.backgroundJob).toBeUndefined());
    return (f.proxy.mock.calls.at(-1)![0] as unknown as { payload: { messages: { content: string }[] } })
      .payload.messages[1].content;
  };
  hide(f, '2');
  const task = await earlier();
  expectGone(task, 2);
  expect(task).toContain(`【较早剧情】\n${[line(1), line(3), line(4), line(5), line(6)].join('\n')}`);
});

it('still gives table filling every floor under its own number', async () => {
  const f = played(4, { settings: { tableDbConfig: { enabled: true } } });
  const fill = async () => {
    await f.studio.fillStart({ ...f.ref(), mode: 'full' });
    const text = f.written.at(-1)!.join('\n');
    const job = f.studio.get({ id: f.id }).backgroundJob!;
    await f.studio.stopBackground({ id: f.id, key: job.key });
    return { text, ordinal: job.targetOrdinal };
  };
  const before = await fill();
  hide(f, '2，4');
  const after = await fill();
  expect(after).toEqual(before);
  for (const trace of ['〔行2〕', '〔文2〕', '〔文4〕']) expect(after.text).toContain(trace);
});

it('keeps the table takeover boundary on real floor numbers', async () => {
  const f = played(6, { settings: { tableDbConfig: { enabled: true }, memoryLongTermMode: 'table_db_takeover',
    recentFullFloors: 1 } });
  f.proxy.mockImplementationOnce(async () => ({ content: [], structuredContent: { status: 200, body: { choices: [{ message: {
    content: '<tableEdit><!--\ninsertRow(0, {"0":"雨夜","1":"渡船"})\n--></tableEdit>' } }] } } }));
  await f.studio.fillStart({ ...f.ref(), mode: 'full' });
  await vi.waitFor(async () => expect((await f.studio.syncBackground({ id: f.id })).view.backgroundJob).toBeUndefined());
  const covered = f.studio.view(f.studio.get({ id: f.id })).tableDbSummary.boundaryOrdinal;
  // The opening is ordinal 1, so this many floors are already told by the table.
  const floors = covered - 1;
  expect(floors).toBeGreaterThan(1);
  const summaries = () => [...bare(f.preview()).matchAll(/\[第 (\d+) 楼摘要\]/g)].map(match => Number(match[1]));
  const all = Array.from({ length: 5 - floors }, (_, i) => floors + 1 + i);
  expect(summaries()).toEqual(all);
  // Hiding a covered floor moves no boundary.
  hide(f, '1');
  expect(summaries()).toEqual(all);
});

it('gives each draft its own mark: a redraft starts visible and switching back finds the old mark', async () => {
  const f = played(3);
  hide(f, '3');
  await f.studio.regenerate({ ...f.ref(), harness: 'external-api' });
  await vi.waitFor(async () => expect((await f.studio.sync({ id: f.id })).pending).toBeUndefined());
  const floor = () => f.studio.get({ id: f.id }).floors[2];
  expect(f.written.at(-1)!.join('\n')).not.toContain('〔文3〕');
  expect(floor().hidden).toBeUndefined();
  expect(floor().candidates!.map(c => c.hidden)).toEqual([true, undefined]);
  expect(f.preview()).toContain('〔新〕船到了对岸。');

  f.studio.selectCandidate({ ...f.ref(), floorIndex: 3, candidateIndex: 0 });
  expect(floor().hidden).toBe(true);
  expectGone(f.preview(), 3);
  f.studio.editFloor({ ...f.ref(), floorIndex: 3, input: '〔改行〕', text: '〔改文〕' });
  expect(floor().hidden).toBe(true);
  expect(f.preview()).not.toContain('〔改');
  f.studio.patchState({ ...f.ref(), state: { 天气: '雨' } });
  expect(floor().hidden).toBe(true);

  const branch = f.studio.branch({ ...f.ref() });
  expect(branch.story).toMatchObject({ totalFloors: 0, hiddenFloorCount: 0 });
  const kept = f.studio.branch({ ...f.ref(), fromFloor: 3 });
  expect(kept.story.hiddenFloorCount).toBe(1);
  expect(new Studio(f.dir).get({ id: f.id }).floors[2].hidden).toBe(true);
  expect(new Studio(f.dir).get({ id: kept.story.id }).floors[2].candidates!.map(c => c.hidden)).toEqual([true, undefined]);

  // Restoring one draft leaves the other draft’s mark as it was.
  hide(f, '3', false);
  expect(floor().candidates!.map(c => c.hidden)).toEqual([undefined, undefined]);
  expect(Object.hasOwn(floor(), 'hidden')).toBe(false);
});

// Floors 1 and 3 hidden, 2 a player-only row, 4 with one hidden and one visible draft.
const mixed = [row({ user_name: '旅人', chat_metadata: {} }), row({ mes: '{{char}}望向水面。' }),
  row({ is_user: true, mes: '〔行1〕' }), row({ mes: '〔文1〕', extra: { tavern_hidden_turn: true } }),
  row({ is_user: true, mes: '〔独白〕', extra: { tavern_user_only: true, tavern_hidden_turn: true } }),
  row({ is_user: true, mes: '〔行3〕' }), row({ mes: '〔文3〕' }),
  row({ is_user: true, mes: '〔行4〕' }), row({ mes: '〔稿乙〕', swipe_id: 1, swipes: ['〔稿甲〕', '〔稿乙〕', '〔稿丙〕'],
    extra: {}, swipe_info: [{ extra: { tavern_hidden_turn: true } }, { extra: {} }, { extra: { tavern_hidden_turn: 'yes' } }] })].join('\n');
const marks = (floors: ReturnType<Studio['get']>['floors']) =>
  floors.map(floor => [!!floor.hidden, floor.userOnly ? null : candidatesOf(floor).map(c => !!c.hidden)]);
const MARKS = [[true, [true]], [true, null], [false, [false]], [false, [true, false, false]]];

it('round-trips each draft’s mark through the archive and the SillyTavern chat file', () => {
  const f = played(1, { jsonl: mixed });
  expect(marks(f.studio.get({ id: f.id }).floors)).toEqual(MARKS);
  const told = f.preview();
  for (const gone of ['〔行1〕', '〔文1〕', '〔独白〕', '〔稿甲〕']) expect(told).not.toContain(gone);
  expect(told).toContain('〔稿乙〕');
  const json = f.studio.exportStory({ id: f.id }).json;
  const saved = JSON.parse(json).floors;
  expect(saved.map((x: any) => x.hidden)).toEqual([true, true, undefined, undefined]);
  expect(saved[3].candidates.map((c: any) => c.hidden)).toEqual([true, undefined, undefined]);
  const restored = f.studio.importArchive({ ...f.ref(), json });
  expect(marks(f.studio.get({ id: restored.story.id }).floors)).toEqual(MARKS);

  const jsonl = exported(f, 'jsonl');
  const lines = jsonl.trim().split('\n').slice(2).map(text => JSON.parse(text));
  expect(lines.map(l => l.extra.tavern_hidden_turn)).toEqual([undefined, true, true, undefined, undefined, undefined, undefined]);
  expect(lines.every(l => l.is_system === false)).toBe(true);
  expect(lines[6].swipe_info.map((i: any) => i.extra.tavern_hidden_turn)).toEqual([true, undefined, undefined]);
  const again = f.studio.importChat({ ...f.ref(), jsonl });
  expect(marks(f.studio.get({ id: again.story.id }).floors)).toEqual(MARKS);
});

it('reads the mark in the core importer only when asked', () => {
  const plain = parseSillyTavernChatJsonl(mixed, { includeSwipes: true });
  expect(JSON.stringify(plain.turns)).not.toContain('"hidden"');
});

it('refuses bad ranges, a stale revision and a busy story without touching the save', async () => {
  const f = played();
  const file = () => readFileSync(join(f.dir, 'stories-v1.json'), 'utf8');
  const saved = file();
  for (const floors of ['', ' ', '0', '7', '1-7', '1-999999999999', 'a', '1.5', '-1', '1,', '1-2-3', ',', 3, null,
    '1,'.repeat(200)]) {
    expect(() => f.studio.setHidden({ ...f.ref(), floors, hidden: true }), String(floors)).toThrow(/楼/);
  }
  expect(() => f.studio.setHidden({ ...f.ref(), floors: '1', hidden: 'yes' })).toThrow();
  expect(() => f.studio.setHidden({ id: f.id, revision: f.ref().revision - 1, floors: '1', hidden: true })).toThrow(/刷新/);
  expect(file()).toBe(saved);

  await f.studio.fillStart({ ...f.ref(), mode: 'full' }).catch(() => {});
  f.studio.configure({ ...f.ref(), tableDbConfig: { enabled: true } });
  await f.studio.fillStart({ ...f.ref(), mode: 'full' });
  expect(() => hide(f, '1')).toThrow(/后台/);
  await f.studio.stopBackground({ id: f.id, key: f.studio.get({ id: f.id }).backgroundJob!.key });
  f.proxy.mockImplementation(() => new Promise(() => {}));
  await f.studio.start({ ...f.ref(), harness: 'external-api', input: '查看船票' });
  expect(() => hide(f, '1')).toThrow(/生成/);
  expect(f.studio.get({ id: f.id }).floors.some(floor => floor.hidden)).toBe(false);
});

it('accepts ranges written the ways a Chinese keyboard writes them, beyond the loaded page', () => {
  const f = played(30);
  const hidden = () => f.studio.get({ id: f.id }).floors.flatMap((floor, i) => floor.hidden ? [i + 1] : []);
  hide(f, ' １ － ３，　５ ～ ６ 9~8 12 ');
  expect(hidden()).toEqual([1, 2, 3, 5, 6, 8, 9, 12]);
  hide(f, '1-30', false);
  expect(hidden()).toEqual([]);
});

it('registers the RPC and returns the new view, with no key on floors that are not hidden', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-hidden-'));
  dirs.push(dir);
  const handlers = new Map<string, (p: unknown) => any>();
  activate({ dataDir: dir, handle: (name, handler) => { handlers.set(name, handler); } });
  const call = async (name: string, params?: unknown) => handlers.get(name)!(params);
  const created = await call('create', { json: JSON.stringify(card), player: '旅人' });
  expect(created).toMatchObject({ hiddenFloorCount: 0 });
  const { story } = await call('story.importChat', { id: created.id, revision: 0, jsonl: chat(30) });
  const view = await call('floors.setHidden', { id: story.id, revision: story.revision, floors: '1-2，30', hidden: true });
  expect(view).toMatchObject({ revision: story.revision + 1, hiddenFloorCount: 3, totalFloors: 30 });
  expect(view.floors.at(-1)).toMatchObject({ index: 30, hidden: true, text: '〔文30〕船夫收起缆绳。' });
  expect(Object.hasOwn(view.floors.at(-2), 'hidden')).toBe(false);
  const page = await call('floors.page', { id: story.id, before: 3 });
  expect(page.floors.map((floor: any) => floor.hidden)).toEqual([true, true]);
});

it('keeps marks when a script adds, deletes or moves messages', () => {
  const f = played(3);
  f.studio.configure({ ...f.ref(), richDisplayEnabled: true, richBridgeEnabled: true, helperAccess: { directWrite: true } });
  const change = (op: object) => f.studio.helperMessages({ ...f.ref(), change: op });
  const floors = () => f.studio.get({ id: f.id }).floors;
  const state = () => floors().map(floor => [floor.input, !!floor.hidden]);
  hide(f, '2');
  // Messages: 0 opening, then 1/2 floor 1, 3/4 floor 2, 5/6 floor 3.
  change({ op: 'set', id: 3, message: '〔改行2〕' });
  change({ op: 'set', id: 4, message: '〔改文2〕' });
  expect(state()).toEqual([['〔行1〕', false], ['〔改行2〕', true], ['〔行3〕', false]]);
  change({ op: 'set', id: 4, swipes: ['〔换稿〕', '〔添稿〕'] });
  expect(floors()[1].candidates!.map(c => c.hidden)).toEqual([true, undefined]);
  change({ op: 'rotate', begin: 1, middle: 3, end: 5 });
  expect(state()).toEqual([['〔改行2〕', true], ['〔行1〕', false], ['〔行3〕', false]]);
  change({ op: 'delete', ids: [3, 4] });
  expect(state()).toEqual([['〔改行2〕', true], ['〔行3〕', false]]);
  change({ op: 'create', before: null, messages: [{ role: 'user', message: '〔新行〕' }, { role: 'assistant', message: '〔新文〕' }] });
  expect(state()).toEqual([['〔改行2〕', true], ['〔行3〕', false], ['〔新行〕', false]]);
  // A reply put between a hidden action and its own reply must not carry the action into view.
  change({ op: 'create', before: 2, messages: [{ role: 'assistant', message: '〔插入〕' }] });
  expect(state()).toEqual([['〔改行2〕', true], ['', true], ['〔行3〕', false], ['〔新行〕', false]]);
  expect(f.preview()).not.toContain('〔改行2〕');
});

it('keeps hidden floors out of evaltemplate()', async () => {
  const f = played(3);
  f.studio.configure({ ...f.ref(), richDisplayEnabled: true, richBridgeEnabled: true });
  hide(f, '2');
  const { text } = await f.studio.helperEjs({ id: f.id, template: '<%= getChatMessages(0, 99).join("/") %>' });
  expect(text).toBe('〔行1〕/〔文1〕船夫收起缆绳。/〔行3〕/〔文3〕船夫收起缆绳。');
});
