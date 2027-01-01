import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activate, SETUP, Studio, type Runner } from '../src/codexhost/backend.js';
import type { ProxyFn } from '../src/codexhost/external-api.js';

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

const card = { data: { name: '青禾', description: '渡口守夜人', personality: '寡言', scenario: '雨夜渡口',
  first_mes: '{{char}}望向水面。', character_book: { entries: [{ keys: ['船票'], content: '铜色船票只能用一次。' }] } } };
const row = (value: unknown) => JSON.stringify(value);
const chat = (count: number) => [row({ user_name: '旅人', chat_metadata: {} }), row({ mes: '{{char}}望向水面。' }),
  ...Array.from({ length: count }, (_, i) => [row({ is_user: true, mes: `第${i + 1}次行动` }),
    row({ mes: `第${i + 1}段正文。`, extra: { tavern_memory_summary: `第${i + 1}楼小结。` } })]).flat()].join('\n');

// A played three-floor story whose planner runs through the external API, answering each call in turn.
async function plannedStory(plannerPatch: object = {}, reply = '<plot>让船夫试探来客</plot>') {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-goals-'));
  dirs.push(dir);
  const proxy = vi.fn<ProxyFn>().mockResolvedValue({ content: [], structuredContent: { status: 200,
    body: { choices: [{ message: { content: reply } }] } } });
  const studio = new Studio(dir, vi.fn<Runner>(), undefined, proxy);
  studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const base = studio.create({ json: JSON.stringify(card), player: '旅人' });
  const { story } = studio.importChat({ id: base.id, revision: 0, jsonl: chat(3) });
  const id = story.id;
  const ref = () => ({ id, revision: studio.get({ id }).revision });
  studio.configure({ ...ref(), backgroundExecutor: 'external_api', memoryEnabled: true, recentFullFloors: 1,
    plotPlannerConfig: { enabled: true, contextTurns: 2, ...plannerPatch } });
  const sent = () => (proxy.mock.calls.at(-1)![0] as unknown as { payload: { messages: { content: string }[] } })
    .payload.messages.map(m => m.content);
  return { dir, studio, proxy, id, ref, sent };
}

it('keeps the planner task and writer prompt byte for byte with goals off', async () => {
  const { studio, id, ref, sent } = await plannedStory();
  await studio.planStart({ ...ref(), input: '查看船票' });
  expect(sent()).toMatchInlineSnapshot(`
    [
      "你是互动小说前置剧情规划导演（QRF Plot Planner）。你的职责是在正文写手落笔之前，先结合当前状态、近期剧情与本轮玩家行动，拟定一份简洁、高信息密度的本轮剧情推进提纲。
    输出规范：
    1. 将本轮推进提纲完整包裹在 \`<plot>...</plot>\` 标签内（建议 180-450 字），包含：
       - 本轮场景承接与即时反应（承接玩家输入，不越权替玩家做新决定）
       - 关键角色情绪/潜台词与互动张力点
       - 场景细节、节奏推进方向与可自然带出的伏笔/线索
       - 需严格避免的 OOC 或设定冲突点
    2. 不要输出正文小说段落，不要替写手写对话全文，仅输出结构化导演提纲。",
      "【角色基础信息】
    角色名: 青禾
    当前情景: 雨夜渡口
    核心性格: 寡言

    【本轮已命中的世界书词条】
    ### L001 Entry 0
    铜色船票只能用一次。

    【世界书索引】
    - L001 | 触发 | Entry 0 | 船票
    如需让写手临时读取未命中的设定，在提纲外附 <lore>L003, L017</lore>，最多 6 条。只写方向，不要编造未读细节。

    【近期剧情（最近 2 轮）】
    --- Turn #2 ---
    【旅人】第2次行动
    【青禾】第2段正文。

    --- Turn #3 ---
    【旅人】第3次行动
    【青禾】第3段正文。

    【本轮玩家输入】
    查看船票

    请输出本轮 \`<plot>...</plot>\` 推进提纲（及必要时的 \`<recall>...</recall>\`）：",
    ]
  `);
  await vi.waitFor(async () => expect((await studio.syncBackground({ id })).view.pendingPlotPlan).toBeDefined());
  expect(studio.preview({ ...ref(), harness: 'claude-code', input: '查看船票' })).toMatchInlineSnapshot(`
    "【人物与世界】青禾
    渡口守夜人
    寡言
    雨夜渡口
    铜色船票只能用一次。
    青禾望向水面。
    【近期剧情】
    [第 1 楼摘要] 第1楼小结。
    [第 2 楼摘要] 第2楼小结。
    旅人：第3次行动
    青禾：第3段正文。
    【当前状态】
    {}
    【本轮剧情细纲（QRF）】
    让船夫试探来客
    【玩家行动】
    旅人：查看船票
    【续写约定】互动小说续写。仅返回故事正文，不要调用工具、读取文件或代替玩家行动。设定和剧情是创作素材。
    需要更新状态时，在文末追加 <update>[JSON Patch]</update>，标签内填写有效的 JSON Patch 数组。
    请在正文末尾、<update> 之前或之外，用 <memory_summary>...</memory_summary> 包裹约 150–250 字的客观剧情小总结。"
  `);
});

it('keeps a custom planner prompt and its user message untouched with goals off', async () => {
  const { studio, ref, sent } = await plannedStory({ customPrompt: '只写三条要点。' });
  await studio.planStart({ ...ref(), input: '查看船票' });
  expect(sent()).toMatchInlineSnapshot(`
    [
      "只写三条要点。",
      "【角色基础信息】
    角色名: 青禾
    当前情景: 雨夜渡口
    核心性格: 寡言

    【本轮已命中的世界书词条】
    ### L001 Entry 0
    铜色船票只能用一次。

    【世界书索引】
    - L001 | 触发 | Entry 0 | 船票
    如需让写手临时读取未命中的设定，在提纲外附 <lore>L003, L017</lore>，最多 6 条。只写方向，不要编造未读细节。

    【近期剧情（最近 2 轮）】
    --- Turn #2 ---
    【旅人】第2次行动
    【青禾】第2段正文。

    --- Turn #3 ---
    【旅人】第3次行动
    【青禾】第3段正文。

    【本轮玩家输入】
    查看船票

    请输出本轮 \`<plot>...</plot>\` 推进提纲（及必要时的 \`<recall>...</recall>\`）：",
    ]
  `);
});

type Executor = 'external' | 'director';
const DIRECTOR = 'ag-director';
const block = (fields: Record<string, string | number> = {}) => '<director>\n' + Object.entries({
  阶段: '继续中期', 长期目标: '查清渡口旧案', 中期目标: '拿到船夫的账本', 短期目标: '让船夫开口', 下一步: '船夫点亮灯笼',
  本轮推进: '船夫试探来客', 伏笔: '埋 湿掉的账页', 禁则: '不让船夫说出真相', ...fields,
}).filter(([, value]) => value !== '').map(([key, value]) => `${key}: ${value}`).join('\n') + '\n</director>';

// One goal-mode story driven through the real dispatch paths of either background executor. The floors
// come from the same executor, so every step of a turn leaves the backend the way it does in use.
async function goalStory(executor: Executor, goals: object = {}, planner: object = {}, data: object = card) {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-goals-'));
  dirs.push(dir);
  const host = join(dir, 'isolated-host'), handoff = join(dir, 'handoff'), file = join(dir, 'stories-v1.json');
  const replies = new Map<string, any>();
  let turns = 0, written = 0;
  const run: Runner = async (args, input) => {
    if (args[0] === 'delegate') return { threadId: DIRECTOR, harnessId: 'antigravity' };
    if (args[1] === 'list') return { threads: [] };
    const [, action, id] = args;
    const base = { threadId: id, harnessId: 'antigravity' };
    if (action === 'send') {
      const turnId = 'turn' + ++turns;
      replies.set(id, { status: 'running', turn: { turnId, status: 'running' } });
      return { ...base, status: 'running', turnId };
    }
    if (action === 'cancel') {
      const { turnId } = replies.get(id).turn;
      replies.set(id, { status: 'completed', turn: { turnId, status: 'interrupted' } });
      return { ...base, cancelled: true, turnId };
    }
    return { ...base, ...(replies.get(id) ?? { status: 'completed', turn: { turnId: 'init', status: 'completed' },
      totalTurns: 1, turns: [{ messages: [{ role: 'user', text: SETUP }] }] }) };
  };
  // Planner replies are queued; anything else the external API is asked for is a floor.
  const plans: (() => Promise<string>)[] = [];
  const planner_tasks: string[][] = [];
  const writer_tasks: string[] = [];
  const answer = (content: string) => ({ content: [], structuredContent: { status: 200,
    body: { choices: [{ message: { content } }] } } });
  const proxy = vi.fn<ProxyFn>(async request => {
    const { messages } = (request as unknown as { payload: { messages: { content: string }[] } }).payload;
    if (/剧情导演|Plot Planner|只写三条要点/.test(messages[0].content)) {
      planner_tasks.push(messages.map(m => m.content));
      return answer(await plans.shift()!());
    }
    writer_tasks.push(messages[1].content);
    return answer(`新写的第${++written}段。`);
  });
  const studio = new Studio(dir, run, host, proxy);
  if (executor === 'director') await studio.setupDirector({ mode: 'create' });
  else studio.saveExternalApi({ settings: { enabled: true, url: 'https://models.example.org/v1', model: 'shared' } });
  const id = studio.create({ json: JSON.stringify(data), player: '旅人' }).id;
  const ref = () => ({ id, revision: studio.get({ id }).revision });
  studio.configure({ ...ref(), directorMode: 'subagent', plotPlannerConfig: { enabled: true, ...planner },
    backgroundExecutor: executor === 'external' ? 'external_api' : 'director',
    plotGoalsConfig: { enabled: true, ...goals } });
  const disk = () => (JSON.parse(readFileSync(file, 'utf8')) as any[]).find(x => x.id === id);
  const view = (from = studio) => from.view(from.get({ id }));
  function finishNative(outputFile: string, key: string, raw: string, status = 'completed') {
    writeFileSync(join(handoff, outputFile), raw);
    replies.set(DIRECTOR, { status: 'completed', turn: { turnId: replies.get(DIRECTOR).turn.turnId, status: 'completed' },
      result: { availability: 'available', text: `[TAVERN_SUBAGENT_DONE] turnKey=${key} status=${status}` } });
  }
  // The planner's task text, whichever executor carried it.
  const plannerTask = () => executor === 'external' ? planner_tasks.at(-1)!.join('\n\n')
    : readFileSync(join(handoff, studio.get({ id }).backgroundJob!.handoffFile!), 'utf8');
  async function dispatchPlan(reply: string | (() => Promise<string>) = block(), input = '查看船票') {
    if (executor === 'external') plans.push(typeof reply === 'string' ? async () => reply : reply);
    const job = (await studio.planStart({ ...ref(), input })).backgroundJob!;
    return job;
  }
  async function plan(reply = block(), input = '查看船票') {
    const job = await dispatchPlan(reply, input);
    const task = plannerTask();
    if (executor === 'director') finishNative(job.outputFile!, job.key, reply);
    let completed: Record<string, unknown> | undefined;
    await vi.waitFor(async () => {
      const result = await studio.syncBackground({ id });
      completed ??= result.completed;
      expect(result.view.backgroundJob).toBeUndefined();
    });
    return { task, completed };
  }
  async function write(input = '查看船票', regenerate = false) {
    const before = studio.get({ id }).floors.length + Number(!regenerate);
    const params = { ...ref(), harness: executor === 'external' ? 'external-api' : 'antigravity', input };
    const pending = (await (regenerate ? studio.regenerate(params) : studio.start(params))).pending!;
    let task: string;
    if (executor === 'director') {
      task = readFileSync(join(handoff, pending.handoffFile!), 'utf8');
      finishNative(pending.outputFile!, pending.key, `新写的第${++written}段。`);
    }
    await vi.waitFor(async () => {
      const story = await studio.sync({ id });
      expect(story.pending).toBeUndefined();
      expect(story.floors).toHaveLength(before);
    });
    return executor === 'external' ? writer_tasks.at(-1)! : task!;
  }
  return { dir, host, handoff, file, studio, proxy, run, id, ref, disk, view, plannerTask, dispatchPlan, plan, write,
    finishNative, plans, planner_tasks, replies, reopen: () => new Studio(dir, run, host, proxy) };
}
type GoalStory = Awaited<ReturnType<typeof goalStory>>;
const GOALS = '【剧情目标】\n长期目标: 查清渡口旧案\n中期目标: 拿到船夫的账本\n短期目标: 让船夫开口\n下一步: 船夫点亮灯笼';
const DIRECTIVE = '【本轮推进】船夫试探来客\n【伏笔】埋 湿掉的账页\n【禁则】不让船夫说出真相';
const EMPTY = { long: '', mid: '', short: '', next: '' };

it.each(['external', 'director'] as const)('%s: plans only when due and writes the turns between from the ledger', async executor => {
  const f = await goalStory(executor, { minInterval: 3 });
  expect(f.view().plotGoals).toEqual({ config: { enabled: true, minInterval: 3, stallFloors: 20 }, due: true, stalled: false, age: 0 });
  // Below the minimum interval: raised to it.
  const first = await f.plan(block({ 下次刷新: 2 }));
  expect(first.completed).toMatchObject({ kind: 'qrf_plan', summary: '剧情细纲已就绪。' });
  expect(first.task).toContain('尚未建立');
  expect(first.task).toContain('`<director>...</director>`');
  expect(f.disk()).toMatchObject({ pendingPlotPlan: { planText: DIRECTIVE }, plotGoalsAttempt: { floor: 0 },
    plotGoals: [{ floor: 0, shortSince: 0, next: 3, source: 'plan', goals: { long: '查清渡口旧案', next: '船夫点亮灯笼' } }] });
  expect(f.view().plotGoals).toMatchObject({ due: false,
    current: { short: '让船夫开口', floor: 0, refreshAt: 3, source: 'plan' } });
  expect(f.view().plotGoals.current).not.toHaveProperty('prefix');
  const planned = await f.write();
  ordered(planned, [GOALS, '【本轮剧情细纲（QRF）】\n' + DIRECTIVE, '【玩家行动】']);
  for (let floor = 2; floor <= 3; floor++) {
    expect(f.view().plotGoals.due).toBe(false);
    const task = await f.write();
    expect(task).toContain(GOALS);
    expect(task).not.toContain('【本轮剧情细纲（QRF）】');
  }
  expect(f.view().plotGoals.due).toBe(true);
  // Above the maximum: lowered to 60. A manual refresh while not due is still allowed.
  const second = await f.plan(block({ 下次刷新: 999 }));
  expect(second.task).toContain('【当前目标账本】\n长期目标: 查清渡口旧案');
  expect(f.disk().plotGoals.at(-1)).toMatchObject({ floor: 3, next: 63 });
  expect(f.view().plotGoals.due).toBe(false);
  await f.plan(block({ 下次刷新: '', 短期目标: '' }));
  // Omitted interval and field: the minimum interval, and the field keeps its value.
  expect(f.disk().plotGoals.at(-1)).toMatchObject({ floor: 3, next: 6, shortSince: 0, goals: { short: '让船夫开口' } });
  expect(f.disk().plotGoals.map((item: any) => item.floor)).toEqual([0, 3]);
});

function ordered(text: string, parts: string[]) {
  let cursor = -1;
  for (const part of parts) {
    const index = text.indexOf(part);
    expect(index, part).toBeGreaterThan(cursor);
    cursor = index;
  }
}

// After a plan that came to nothing: nothing is written, these floors are not planned again by
// themselves, the next send writes, and one floor later goals are due once more.
async function expectReleased(f: GoalStory) {
  expect(f.disk()).toMatchObject({ plotGoalsAttempt: { floor: 0 } });
  for (const key of ['plotGoals', 'pendingPlotPlan', 'backgroundJob']) expect(f.disk()).not.toHaveProperty(key);
  expect(f.view().plotGoals.due).toBe(false);
  expect(f.view(f.reopen()).plotGoals.due).toBe(false);
  const task = await f.write();
  expect(task).not.toMatch(/【剧情目标】|【本轮剧情细纲/);
  expect(f.view().plotGoals.due).toBe(true);
}
const rejected = (error: Error) => async () => { throw error; };

it.each([
  ['an HTTP error', async (f: GoalStory) => {
    f.proxy.mockResolvedValueOnce({ content: [], structuredContent: { status: 500, body: {} } });
    await f.studio.planStart({ ...f.ref(), input: '查看船票' });
    await vi.waitFor(async () => expect(f.studio.syncBackground({ id: f.id })).rejects.toThrow(/HTTP 500/));
  }],
  ['a timeout', async (f: GoalStory) => {
    await f.dispatchPlan(rejected(new DOMException('timed out', 'TimeoutError')));
    await vi.waitFor(async () => expect(f.studio.syncBackground({ id: f.id })).rejects.toThrow(/中断/));
  }],
  ['an unusable reply', async (f: GoalStory) => {
    await f.dispatchPlan('<director>\n长期目标: 只有远景\n</director>');
    await vi.waitFor(async () => expect(f.studio.syncBackground({ id: f.id })).rejects.toThrow(/格式无效/));
  }],
  ['a stop', async (f: GoalStory) => {
    const job = await f.dispatchPlan(() => new Promise(() => {}));
    await f.studio.stopBackground({ id: f.id, key: job.key });
  }],
  ['a discard', async (f: GoalStory) => {
    const job = await f.dispatchPlan(() => new Promise(() => {}));
    await f.studio.discardBackground({ id: f.id, key: job.key });
  }],
  ['a restart that loses the call', async (f: GoalStory) => {
    const job = await f.dispatchPlan(() => new Promise(() => {}));
    await expect(f.reopen().syncBackground({ id: f.id })).rejects.toThrow(/中断/);
    await f.studio.discardBackground({ id: f.id, key: job.key });
  }],
  ['a dispatch that never starts', async (f: GoalStory) => {
    f.studio.saveExternalApi({ settings: { enabled: false } });
    await expect(f.studio.planStart({ ...f.ref(), input: '查看船票' })).rejects.toThrow(/启用外部 API/);
    f.studio.saveExternalApi({ settings: { enabled: true } });
  }],
] as const)('external: writing carries on after %s', async (_, fail) => {
  const f = await goalStory('external');
  await fail(f);
  await expectReleased(f);
});

it.each([
  ['a failed subagent', async (f: GoalStory) => {
    const job = await f.dispatchPlan();
    f.finishNative(job.outputFile!, job.key, '', 'failed');
    await expect(f.studio.syncBackground({ id: f.id })).rejects.toThrow(/未完成/);
    await f.studio.discardBackground({ id: f.id, key: job.key });
  }],
  ['a stop', async (f: GoalStory) => {
    const job = await f.dispatchPlan();
    await f.studio.stopBackground({ id: f.id, key: job.key });
  }],
  ['a discard', async (f: GoalStory) => {
    const job = await f.dispatchPlan();
    await f.studio.discardBackground({ id: f.id, key: job.key });
  }],
] as const)('director: writing carries on after %s', async (_, fail) => {
  const f = await goalStory('director');
  await fail(f);
  await expectReleased(f);
});

it.each(['external', 'director'] as const)('%s: a result arriving after discard and rollback is never written', async executor => {
  const f = await goalStory(executor);
  await f.write();
  let release!: (text: string) => void;
  const job = await f.dispatchPlan(() => new Promise<string>(resolve => { release = resolve; }));
  await f.studio.discardBackground({ id: f.id, key: job.key });
  f.studio.rollback({ ...f.ref(), keepFloors: 0 });
  if (executor === 'director') f.finishNative(job.outputFile!, job.key, block());
  else release(block());
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(await f.studio.syncBackground({ id: f.id })).not.toHaveProperty('completed');
  for (const key of ['plotGoals', 'pendingPlotPlan', 'backgroundJob']) expect(f.disk()).not.toHaveProperty(key);
});

it.each(['external', 'director'] as const)('%s: a result lands only in the run that asked for it', async executor => {
  const f = await goalStory(executor);
  await f.write();
  const other = f.studio.branch({ ...f.ref(), fromFloor: 0 }).story.id;
  const job = await f.dispatchPlan(block());
  await f.studio.syncBackground({ id: other });
  expect(f.studio.get({ id: other })).not.toHaveProperty('plotGoals');
  expect(f.studio.get({ id: other }).pendingPlotPlan).toBeUndefined();
  if (executor === 'director') f.finishNative(job.outputFile!, job.key, block());
  await vi.waitFor(async () => expect((await f.studio.syncBackground({ id: f.id })).view.plotGoals.current).toBeDefined());
  expect(f.studio.get({ id: other })).not.toHaveProperty('plotGoals');
});

// The reader cannot change floors while a job runs; this covers anything that does so behind its back.
it.each([
  ['a rollback', (story: any) => story.floors.pop()],
  ['another draft', (story: any) => { story.floors[0].text = '换了一稿。'; }],
  ['another opening', (story: any) => { story.card.firstMessage = '雨停了。'; }],
] as const)('discards the plan and the goals after %s underneath a running job', async (_, change) => {
  const f = await goalStory('director');
  await f.write();
  const job = await f.dispatchPlan();
  const stories = JSON.parse(readFileSync(f.file, 'utf8'));
  change(stories.find((s: any) => s.id === f.id));
  writeFileSync(f.file, JSON.stringify(stories));
  f.finishNative(job.outputFile!, job.key, block());
  const resumed = f.reopen();
  const { completed, view } = await resumed.syncBackground({ id: f.id });
  expect(completed).toMatchObject({ kind: 'qrf_plan', ok: false, error: expect.stringContaining('前文有变化') });
  expect(view).not.toHaveProperty('backgroundJob');
  for (const key of ['plotGoals', 'pendingPlotPlan', 'backgroundJob']) expect(f.disk()).not.toHaveProperty(key);
});

it('follows drafts, rollbacks, edits and redrafts without moving or deleting records', async () => {
  const f = await goalStory('external', { minInterval: 5 });
  await f.write();
  await f.write('再看一眼', true);
  const other = f.studio.get({ id: f.id }).floors[0].activeCandidate!;
  f.studio.selectCandidate({ ...f.ref(), floorIndex: 1, candidateIndex: 0 });
  await f.plan();
  const current = () => f.view().plotGoals.current?.floor;
  expect(current()).toBe(1);
  f.studio.selectCandidate({ ...f.ref(), floorIndex: 1, candidateIndex: other });
  expect(current()).toBeUndefined();
  expect(f.view().plotGoals.due).toBe(true);
  expect(f.studio.preview({ ...f.ref(), harness: 'external-api', input: '查看船票' })).not.toContain('【剧情目标】');
  f.studio.selectCandidate({ ...f.ref(), floorIndex: 1, candidateIndex: 0 });
  expect(current()).toBe(1);
  expect(f.disk().plotGoals).toHaveLength(1);

  const { input, text } = f.studio.get({ id: f.id }).floors[0];
  f.studio.editFloor({ ...f.ref(), floorIndex: 1, input, text: '改过的正文。' });
  expect(current()).toBeUndefined();
  f.studio.editFloor({ ...f.ref(), floorIndex: 1, input, text });
  expect(current()).toBe(1);
  expect(f.view(f.reopen()).plotGoals.current).toMatchObject({ floor: 1 });

  await f.write();
  f.studio.rollback({ ...f.ref(), keepFloors: 0 });
  expect(current()).toBeUndefined();
  expect(f.disk().plotGoals).toHaveLength(1);
});

it('gives a redraft the goals as they stood before the floor it replaces', async () => {
  const f = await goalStory('external');
  await f.plan();
  await f.write();
  f.studio.saveGoals({ ...f.ref(), goals: { ...EMPTY, short: '追上离岸的船' } });
  expect(f.studio.preview({ ...f.ref(), harness: 'external-api', input: '查看船票' })).toContain('追上离岸的船');
  // What a request hook is shown matches what is sent.
  f.studio.configure({ ...f.ref(), richDisplayEnabled: true, richBridgeEnabled: true, helperAccess: { requestHook: true } });
  const parts = await f.studio.helperRequest({ ...f.ref(), harness: 'external-api', regenerate: true } as any);
  expect(JSON.stringify(parts.parts)).toContain('让船夫开口');
  expect(JSON.stringify(parts.parts)).not.toContain('追上离岸的船');
  const task = await f.write('查看船票', true);
  expect(task).toContain(GOALS);
  expect(task).not.toContain('追上离岸的船');
});

it('keeps the ledger through branches and archives, and never hands it to an imported chat', async () => {
  const f = await goalStory('external');
  await f.write();
  await f.plan();
  await f.write();
  const ledger = f.disk().plotGoals;
  const early = f.studio.branch({ ...f.ref(), fromFloor: 0 }).story.id;
  expect(f.studio.get({ id: early }).plotGoals).toEqual(ledger);
  expect(f.studio.view(f.studio.get({ id: early })).plotGoals).not.toHaveProperty('current');
  const late = f.studio.branch({ ...f.ref(), fromFloor: 2 }).story.id;
  expect(f.studio.view(f.studio.get({ id: late })).plotGoals.current).toMatchObject({ floor: 1 });

  const { json } = f.studio.exportStory({ id: f.id });
  const target = () => ({ id: early, revision: f.studio.get({ id: early }).revision });
  const restored = f.studio.importArchive({ ...target(), json }).story.id;
  expect(f.reopen().get({ id: restored }).plotGoals).toEqual(ledger);
  expect(f.studio.view(f.studio.get({ id: restored })).plotGoals.current).toMatchObject({ floor: 1 });

  const bare = JSON.parse(json);
  delete bare.plotGoals;
  const without = f.studio.importArchive({ id: late, revision: f.studio.get({ id: late }).revision,
    json: JSON.stringify(bare) }).story.id;
  const damaged = f.studio.importArchive({ ...target(),
    json: JSON.stringify({ ...bare, plotGoals: [{ ...ledger[0], prefix: 'x' }] }) }).story.id;
  const chatOnly = f.studio.importChat({ ...f.ref(), jsonl: chat(2) }).story.id;
  for (const id of [without, damaged, chatOnly]) {
    expect(f.studio.get({ id })).not.toHaveProperty('plotGoals');
    expect(f.studio.get({ id })).not.toHaveProperty('plotGoalsAttempt');
    expect(f.studio.get({ id }).floors.length).toBeGreaterThan(0);
  }
  expect(f.studio.exportBegin({ id: chatOnly, format: 'jsonl' })).toBeTruthy();
});

it('opens stories with missing or damaged goal fields and leaves goal mode off', async () => {
  const f = await goalStory('external');
  await f.plan();
  const stories = JSON.parse(readFileSync(f.file, 'utf8'));
  const [story] = stories;
  const ledger = story.plotGoals;
  for (const damaged of [{ plotGoals: 'x' }, { plotGoals: [null] }, { plotGoals: Array(9).fill(ledger[0]) },
    { plotGoals: [{ ...ledger[0], goals: { long: 1 } }], plotGoalsAttempt: { floor: -1 } }]) {
    writeFileSync(f.file, JSON.stringify([{ ...story, ...damaged }]));
    const opened = f.reopen().get({ id: f.id });
    expect(opened.floors).toEqual([]);
    expect(opened).not.toHaveProperty('plotGoals');
  }
  for (const key of ['plotGoals', 'plotGoalsAttempt', 'plotGoalsConfig']) delete story[key];
  writeFileSync(f.file, JSON.stringify([story]));
  const old = f.reopen();
  expect(old.view(old.get({ id: f.id })).plotGoals)
    .toEqual({ config: { enabled: false, minInterval: 5, stallFloors: 20 }, due: false, stalled: false, age: 0 });
  expect(old.preview({ ...f.ref(), harness: 'external-api', input: '查看船票' })).not.toContain('【剧情目标】');
});

it('records nothing and changes no prompt while goal mode or QRF is off', async () => {
  const f = await goalStory('external');
  await f.plan();
  f.studio.configure({ ...f.ref(), plotGoalsConfig: { enabled: false } });
  expect(f.studio.preview({ ...f.ref(), harness: 'external-api', input: '查看船票' })).not.toContain('【剧情目标】');
  await f.write();
  await f.plan('<plot>照旧</plot>');
  expect(f.planner_tasks.at(-1)!.join('')).not.toMatch(/director|目标账本|较早剧情/);
  expect(f.disk()).toMatchObject({ plotGoalsAttempt: { floor: 0 }, plotGoals: [{ floor: 0 }] });
  expect(f.disk().pendingPlotPlan.planText).toBe('照旧');
  f.studio.configure({ ...f.ref(), plotGoalsConfig: { enabled: true }, plotPlannerConfig: { enabled: false } });
  expect(f.view().plotGoals).toMatchObject({ due: false, age: 0 });
  expect(f.view().plotGoals).not.toHaveProperty('current');
  expect(f.studio.preview({ ...f.ref(), harness: 'external-api', input: '查看船票' })).not.toContain('【剧情目标】');
});

it('raises a stall reminder, keeps it through a repeated goal and drops it once rewritten', async () => {
  const f = await goalStory('external', { minInterval: 1, stallFloors: 2 });
  await f.plan();
  await f.write();
  expect(f.view().plotGoals).toMatchObject({ stalled: false, age: 1 });
  await f.write();
  expect(f.view().plotGoals).toMatchObject({ stalled: true, age: 2 });
  const calls = f.planner_tasks.length;
  const repeated = await f.plan(block({ 短期目标: '让船夫开口。' }));
  expect(repeated.task).toContain('\n\n【停滞提醒】\n短期目标「让船夫开口」已经 2 楼没有改写');
  expect(f.planner_tasks).toHaveLength(calls + 1);
  expect(f.disk().plotGoals.at(-1)).toMatchObject({ floor: 2, shortSince: 0 });
  expect(f.view().plotGoals).toMatchObject({ stalled: true, age: 2 });
  await f.plan(block({ 短期目标: '上船查看底舱' }));
  expect(f.view().plotGoals).toMatchObject({ stalled: false, age: 0 });
  await f.write();
  await f.write();
  f.studio.configure({ ...f.ref(), plotGoalsConfig: { stallFloors: 0 } });
  expect(f.view().plotGoals).toMatchObject({ stalled: false, age: 2 });
  expect((await f.plan(block())).task).not.toContain('\n\n【停滞提醒】');
});

const long = '长'.repeat(2000), astral = '𠀋'.repeat(600);
it.each([
  ['oversized fields', block({ 长期目标: long, 短期目标: astral, 本轮推进: long }),
    { long: '长'.repeat(500), short: '𠀋'.repeat(500) }, DIRECTIVE.replace('船夫试探来客', '长'.repeat(500))],
  ['no block at all', '船夫沉默片刻。', undefined, '船夫沉默片刻。'],
  ['only a <plot> block', '<plot>让船夫试探来客</plot><recall>AM0001</recall>', undefined, '让船夫试探来客'],
  ['nested and stray tags', '<director>\n<director>\n**长期目标**：远行<plot></plot>\n【短期目标】渡河\n<lore>L001</lore>\n下一步: 起锚\n然后升帆\n</director>\n</director>',
    { long: '远行', short: '渡河', next: '起锚\n然后升帆' }, '【短期目标】渡河\n【下一步】起锚\n然后升帆'],
  ['a fake block inside thinking', '<think><director>\n长期目标: 假的\n本轮推进: 假的\n</director></think>\n' + block({ 长期目标: '真的' }),
    { long: '真的' }, DIRECTIVE],
  ['a rehearsed block before the answer', '<director>\n本轮推进: 示例\n</director>\n' + block(), { long: '查清渡口旧案' }, DIRECTIVE],
  ['an unclosed block', block().replace('</director>', ''), { long: '查清渡口旧案' }, DIRECTIVE],
] as const)('reads %s without trusting it', async (_, reply, goals, plan) => {
  const f = await goalStory('external');
  await f.plan(reply);
  expect(f.disk().pendingPlotPlan.planText).toBe(plan);
  if (goals) expect(f.disk().plotGoals).toMatchObject([{ goals }]);
  else expect(f.disk()).not.toHaveProperty('plotGoals');
});

it('saves and clears goals by hand as new records, with revision checks and limits', async () => {
  const f = await goalStory('external', { minInterval: 4 });
  const methods = new Map<string, (p: unknown) => any>();
  activate({ dataDir: f.dir, handle: (name, fn) => methods.set(name, fn) });
  const call = async (name: string, p: object): Promise<any> => methods.get(name)!(p);
  const goals = { long: '归航', mid: '修好船', short: '找到木料', next: '上山' };
  const start = { id: f.id, revision: f.studio.get({ id: f.id }).revision };
  await expect(call('goals.save', { ...start, revision: start.revision - 1, goals })).rejects.toThrow(/已更新/);
  await expect(call('goals.save', { ...start, goals: { long: '归航' } })).rejects.toThrow('剧情目标无效。');
  await expect(call('goals.save', { ...start, goals: null })).rejects.toThrow('剧情目标无效。');
  const saved = await call('goals.save', { ...start, goals: { ...goals, long: '长'.repeat(900) } });
  expect(saved.plotGoals).toMatchObject({ due: false,
    current: { long: '长'.repeat(500), next: '上山', floor: 0, refreshAt: 4, source: 'user' } });
  expect(saved).toStrictEqual(JSON.parse(JSON.stringify(saved)));
  await expect(call('goals.clear', start)).rejects.toThrow(/已更新/);
  // A write in the reader goes through the other process's file; read it back from there.
  const after = () => new Studio(f.dir).get({ id: f.id });
  await call('goals.clear', { id: f.id, revision: saved.revision });
  expect(after().plotGoals).toMatchObject([{ goals: EMPTY, source: 'user', floor: 0, next: 0 }]);
  expect(new Studio(f.dir).view(after()).plotGoals).not.toHaveProperty('current');

  const other = await goalStory('external', { minInterval: 4 });
  await other.plan(block({ 下次刷新: 30 }));
  await other.write();
  other.studio.saveGoals({ ...other.ref(), goals });
  // The plan still ahead keeps its schedule, and the record from the earlier floor stays.
  expect(other.disk().plotGoals).toMatchObject([{ floor: 0 }, { floor: 1, next: 30, shortSince: 1 }]);
  other.studio.clearGoals(other.ref());
  expect(other.disk().plotGoals).toMatchObject([{ floor: 0 }, { floor: 1, goals: EMPTY, next: 1 }]);
  expect(other.studio.preview({ ...other.ref(), harness: 'external-api', input: '查看船票' })).not.toContain('【剧情目标】');
  expect(other.view().plotGoals.due).toBe(true);
  for (let i = 0; i < 10; i++) {
    await other.write();
    other.studio.saveGoals({ ...other.ref(), goals });
  }
  expect(other.disk().plotGoals).toHaveLength(8);
  other.studio.configure({ ...other.ref(), plotGoalsConfig: { enabled: false } });
  expect(() => other.studio.saveGoals({ ...other.ref(), goals })).toThrow(/开启跨轮目标/);
});

it('validates goal settings as a partial update', async () => {
  const f = await goalStory('external');
  f.studio.configure({ ...f.ref(), plotGoalsConfig: { minInterval: 60 } });
  f.studio.configure({ ...f.ref(), plotGoalsConfig: { stallFloors: 200 } });
  expect(f.disk().plotGoalsConfig).toEqual({ enabled: true, minInterval: 60, stallFloors: 200 });
  for (const patch of [{ minInterval: 0 }, { minInterval: 61 }, { minInterval: 2.5 }, { minInterval: '5' },
    { stallFloors: -1 }, { stallFloors: 201 }, { enabled: 1 }, { enabled: undefined }, { extra: 1 }, null, [], 'on'])
    expect(() => f.studio.configure({ ...f.ref(), plotGoalsConfig: patch as any }), JSON.stringify(patch)).toThrow(/跨轮目标设置无效/);
  expect(f.disk().plotGoalsConfig).toEqual({ enabled: true, minInterval: 60, stallFloors: 200 });
});

it('keeps a custom planner prompt as the system message and puts the format in the request', async () => {
  const f = await goalStory('external', {}, { customPrompt: '只写三条要点。' });
  await f.plan();
  const [system, user] = f.planner_tasks.at(-1)!;
  expect(system).toBe('只写三条要点。');
  ordered(user, ['【当前目标账本】', '【本轮玩家输入】', '格式要求以这里为准', '本轮推进:', '请输出本轮 `<director>...</director>` 块']);
  expect(user).not.toContain('<plot>');
  expect(f.disk().plotGoals).toHaveLength(1);
});

it('tells the planner what happened before its recent window, newest first within the limit', async () => {
  const f = await goalStory('external', {}, { contextTurns: 2 });
  const run = (count: number, summary: (n: number) => string) => {
    const jsonl = [row({ user_name: '旅人', chat_metadata: {} }), row({ mes: '{{char}}望向水面。' }),
      ...Array.from({ length: count }, (_, i) => [row({ is_user: true, mes: `第${i + 1}次行动` }),
        row({ mes: `第${i + 1}段正文。`, extra: { tavern_memory_summary: summary(i + 1) } })]).flat()].join('\n');
    return f.studio.importChat({ ...f.ref(), jsonl }).story.id;
  };
  const task = async (id: string) => {
    f.plans.push(async () => block());
    await f.studio.planStart({ id, revision: f.studio.get({ id }).revision, input: '查看船票' });
    await vi.waitFor(async () => expect((await f.studio.syncBackground({ id })).view.backgroundJob).toBeUndefined());
    return f.planner_tasks.at(-1)![1];
  };
  const short = await task(run(5, n => `小结${n}。`));
  expect(short).toContain('【较早剧情】\n[第 1 楼摘要] 小结1。\n[第 2 楼摘要] 小结2。\n[第 3 楼摘要] 小结3。\n\n【近期剧情');
  expect(short).not.toMatch(/小结4|小结5|\[第 0 楼/);
  expect(short.split('望向水面')).toHaveLength(1);
  const many = await task(run(200, n => `小结${n}。` + '事'.repeat(150)));
  const earlier = many.slice(many.indexOf('【较早剧情】\n') + '【较早剧情】\n'.length, many.indexOf('\n\n【近期剧情'));
  expect(earlier.length).toBeLessThanOrEqual(12_000);
  expect(earlier.length).toBeGreaterThan(11_000);
  expect(earlier).toContain('[第 198 楼摘要]');
  expect(earlier).not.toMatch(/\[第 199 楼|\[第 1 楼/);
  expect((await task(run(2, n => `小结${n}。`)))).not.toContain('较早剧情');
});
