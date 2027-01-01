import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Studio, type Runner } from '../src/codexhost/backend.js';

// Synthetic data and a fake Runner only: nothing here reaches a real CodexHost.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tavern-dispatch-'));
  vi.stubEnv('CODEXHOST_DATA_DIR', join(dir, 'host'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const DIRECTOR = 'ag-director';
const card = { data: { name: '青禾', description: '渡口守夜人', first_mes: '{{char}}望向水面。' } };

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const harnessOf = (id: string) => id.startsWith('ag') ? 'antigravity' : id.startsWith('019') ? 'codex' : 'claude-code';

async function fixture() {
  const sent: string[] = [];
  const replies = new Map<string, any>();
  const children: any[] = [];
  const cancelled: string[] = [];
  const lookups: string[][] = [];
  const fake = {
    /** What `thread list --cwd` answers; replaced per case. */
    models: (async () => ({ threads: [] })) as () => Promise<any>,
  };
  const run = vi.fn<Runner>(async (args, input) => {
    const [, action, id] = args;
    if (action === 'list') {
      if (args.includes('--parent')) return { threads: children };
      lookups.push(args);
      return fake.models();
    }
    const base = { threadId: id, harnessId: harnessOf(id) };
    if (action === 'send') {
      sent.push(input!);
      const turnId = 't' + sent.length;
      replies.set(id, { status: 'running', turn: { turnId, status: 'running' } });
      return { ...base, status: 'running', turnId };
    }
    if (action === 'cancel') {
      cancelled.push(id);
      return { ...base, cancelled: true, turnId: replies.get(id).turn.turnId };
    }
    if (action !== 'read') throw Error('unexpected command ' + args.join(' '));
    return { ...base, ...(replies.get(id) ?? { status: 'completed', turn: { turnId: 'init', status: 'completed' } }) };
  });
  const data = join(dir, 'data'), host = join(dir, 'host');
  const studio = new Studio(data, run, host);
  const story = studio.create({ json: JSON.stringify(card) });
  await studio.setupDirector({ mode: 'bind', thread: DIRECTOR });
  const ref = { id: story.id };
  const handoff = join(data, 'handoff'), workspace = join(data, 'workspace');
  const params = (extra: Record<string, unknown> = {}) => ({
    id: story.id, revision: studio.get(ref).revision, harness: 'claude-code', input: '查看船票', ...extra,
  }) as any;
  function finish(thread: string, text: string) {
    replies.set(thread, { status: 'completed', turn: { turnId: replies.get(thread)?.turn.turnId ?? 'w-' + thread, status: 'completed' },
      result: { availability: 'available', text } });
  }
  function spawn(thread: string, title?: string) {
    const req = studio.get(ref).pending ?? studio.get(ref).backgroundJob!;
    children.push({ threadId: thread, harnessId: req.harness, title: title ?? req.writerTaskName, status: 'running' });
    replies.set(thread, { status: 'running', turn: { turnId: 'w-' + thread, status: 'running' } });
  }
  /** Dispatches a turn, lets the director spawn its writer and finishes it. */
  async function write(thread: string, text: string, extra: Record<string, unknown> = {}, reroll = false) {
    await (reroll ? studio.regenerate(params(extra)) : studio.start(params(extra)));
    children.length = 0;
    spawn(thread);
    finish(DIRECTOR, '🎬');
    finish(thread, text);
  }
  const row = (threadId: string, more: Record<string, unknown>) =>
    ({ threadId, harnessId: harnessOf(threadId), title: 'x', status: 'completed', ...more });
  const answers = (...rows: Record<string, unknown>[]) => { fake.models = async () => ({ threads: rows }); };
  const resume = () => new Studio(data, run, host);
  return { studio, run, sent, replies, children, cancelled, lookups, fake, ref, data, host, handoff, workspace,
    params, finish, spawn, write, row, answers, resume };
}

const requested = { model: 'opus', thinking: 'high' };
const unverified = (floor: object) => {
  for (const key of ['modelVerified', 'requestedModel', 'requestedThinking']) expect(floor).not.toHaveProperty(key);
};

describe('the model a writer really ran on', () => {
  it('records the actual model beside the request, without changing later choices', async () => {
    const f = await fixture();
    f.studio.configure(f.params({ writerModels: { 'claude-code': requested } }));
    f.answers(f.row('cc-other', { model: 'nope' }), f.row('cc-one', { model: 'claude-code/claude-opus-9', thinking: 'low' }));
    await f.write('cc-one', '登船。');
    await f.studio.sync(f.ref);
    const meta = { model: 'claude-opus-9', thinking: 'low', requestedModel: 'opus', requestedThinking: 'high', modelVerified: true };
    const view = f.studio.view(f.studio.get(f.ref));
    expect(view).toMatchObject({ modelCheck: true, writerModels: { 'claude-code': requested },
      floors: [{ ...meta, text: '登船。', candidates: [meta] }] });
    expect(JSON.parse(JSON.stringify(view))).toStrictEqual(view);
    expect(f.lookups).toEqual([['thread', 'list', '--cwd', f.workspace, '--limit', '100']]);
    // Polling again asks nothing more.
    await f.studio.sync(f.ref);
    expect(f.lookups).toHaveLength(1);
    f.finish(DIRECTOR, '歇');
    await f.studio.regenerate(f.params());
    expect(f.sent.at(-1)).toContain('model=opus thinking=high');
    expect(f.studio.get(f.ref).pending).toMatchObject(requested);
    unverified(f.studio.get(f.ref).pending!);
  });

  it('keeps each draft’s own record through switching, reroll, restart, branching and archives', async () => {
    const f = await fixture();
    f.answers(f.row('cc-one', { model: 'opus', thinking: 'high' }));
    await f.write('cc-one', '第一稿。', requested);
    await f.studio.sync(f.ref);
    f.answers();
    await f.write('cc-two', '第二稿。', { model: 'sonnet' }, true);
    await f.studio.sync(f.ref);
    const first = { model: 'opus', thinking: 'high', modelVerified: true };
    let story = f.resume().get(f.ref);
    expect(story.floors[0]).toMatchObject({ model: 'sonnet', candidates: [first, { model: 'sonnet' }] });
    unverified(story.floors[0]);
    unverified(story.floors[0].candidates![1]);
    // Matching the request leaves nothing to set beside the actual value.
    expect(story.floors[0].candidates![0]).not.toHaveProperty('requestedModel');
    expect(story.floors[0].candidates![0]).not.toHaveProperty('requestedThinking');
    story = f.studio.selectCandidate({ ...f.params(), floorIndex: 1, candidateIndex: 0 });
    expect(story.floors[0]).toMatchObject(first);
    story = f.studio.selectCandidate({ ...f.params(), floorIndex: 1, candidateIndex: 1 });
    unverified(story.floors[0]);
    story = f.studio.selectCandidate({ ...f.params(), floorIndex: 1, candidateIndex: 0 });

    const branch = f.studio.branch({ ...f.params(), fromFloor: 1 }).story;
    expect(branch.floors[0]).toMatchObject({ ...first, candidates: [first, { model: 'sonnet' }] });

    const { json } = f.studio.exportStory(f.ref);
    const restored = (await f.studio.importArchive({ ...f.params(), json })).story;
    expect(restored.floors[0]).toMatchObject({ ...first, candidates: [first, { model: 'sonnet' }] });
    unverified(restored.floors[0].candidates![1]);
    const jsonl = f.studio.exportBegin({ id: f.ref.id, format: 'jsonl' });
    const text = Buffer.from(f.studio.downloads.chunk({ downloadId: jsonl.downloadId, index: 0 }).data, 'base64').toString('utf8');
    expect(text).toContain('第一稿。');
    expect(text).not.toMatch(/modelVerified|requestedModel|requestedThinking/);
  });

  it('records a backend default as actual, and an unreported thinking level as only requested', async () => {
    const f = await fixture();
    f.answers(f.row('cc-one', { model: 'claude-opus-9', thinking: 'low' }));
    await f.write('cc-one', '默认。');
    await f.studio.sync(f.ref);
    const floor = f.studio.get(f.ref).floors[0];
    expect(floor).toMatchObject({ model: 'claude-opus-9', thinking: 'low', modelVerified: true });
    expect(floor).not.toHaveProperty('requestedModel');
    expect(floor).not.toHaveProperty('requestedThinking');
    f.answers(f.row('cc-two', { model: 'opus' }));
    f.finish(DIRECTOR, '歇');
    await f.write('cc-two', '没报档位。', requested);
    await f.studio.sync(f.ref);
    const next = f.studio.get(f.ref).floors[1];
    expect(next).toMatchObject({ model: 'opus', requestedThinking: 'high', modelVerified: true });
    expect(next).not.toHaveProperty('thinking');
  });

  it.each<[string, (row: any) => () => Promise<any>]>([
    ['a failed command', () => async () => { throw Error('list failed'); }],
    ['no reply', () => async () => null],
    ['a list that is not one', () => async () => ({ threads: { length: 1 } })],
    ['empty and broken rows', () => async () => ({ threads: [null, 7, {}] })],
    ['no row for this writer', row => async () => ({ threads: [row('cc-other', { model: 'x' })] })],
    ['another backend’s row', row => async () => ({ threads: [row('cc-one', { harnessId: 'codex', model: 'x' })] })],
    ['a row without a model', row => async () => ({ threads: [row('cc-one', { thinking: 'low' })] })],
    ['an unsafe model', row => async () => ({ threads: [row('cc-one', { model: 'a b;$(x)' })] })],
    ['another backend’s prefix', row => async () => ({ threads: [row('cc-one', { model: 'codex/gpt' })] })],
    ['an oversized model', row => async () => ({ threads: [row('cc-one', { model: 'm'.repeat(97) })] })],
    ['a model that is not text', row => async () => ({ threads: [row('cc-one', { model: { id: 'x' } })] })],
  ])('commits the reply with the requested values after %s', async (_, answer) => {
    const f = await fixture();
    f.fake.models = answer(f.row);
    await f.write('cc-one', '照常入档。', requested);
    const saved = await f.studio.sync(f.ref);
    expect(saved.pending).toBeUndefined();
    expect(saved.floors).toMatchObject([{ text: '照常入档。', ...requested }]);
    unverified(saved.floors[0]);
    expect(f.lookups).toHaveLength(1);
    expect(readdirSync(f.handoff)).toEqual([]);
  });

  it('gives up on a hung lookup with time left to commit', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const f = await fixture();
    f.fake.models = () => new Promise(() => {});
    await f.write('cc-one', '不等了。', requested);
    let saved: any;
    const poll = f.studio.sync(f.ref).then(value => { saved = value; });
    await vi.advanceTimersByTimeAsync(7000);
    await poll;
    expect(f.lookups).toHaveLength(1);
    expect(saved.floors).toMatchObject([{ text: '不等了。', ...requested }]);
    unverified(saved.floors[0]);
  });

  it('skips the lookup when the reply itself used up the budget', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const f = await fixture();
    await f.write('cc-one', '赶时间。', requested);
    await f.studio.sync(f.ref);
    expect(f.studio.get(f.ref).floors).toHaveLength(1);
    f.lookups.length = 0;
    f.finish(DIRECTOR, '歇');
    await f.write('cc-two', '又赶时间。', requested);
    // First poll moves the turn to writing, so the slow poll below only reads the writer.
    const reply = f.replies.get('cc-two');
    f.replies.set('cc-two', { status: 'running', turn: { turnId: reply.turn.turnId, status: 'running' } });
    await f.studio.sync(f.ref);
    f.replies.set('cc-two', reply);
    const inner = f.run.getMockImplementation()!;
    f.run.mockImplementationOnce(async (args, input) => {
      vi.advanceTimersByTime(7600);
      return inner(args, input);
    });
    const saved = await f.studio.sync(f.ref);
    expect(saved.floors).toHaveLength(2);
    expect(f.lookups).toEqual([]);
  });

  it('commits once and looks up once when two polls finish the same turn', async () => {
    const f = await fixture();
    const held = gate();
    f.fake.models = async () => {
      await held.wait;
      return { threads: [f.row('cc-one', { model: 'opus', thinking: 'high' })] };
    };
    await f.write('cc-one', '只此一楼。', requested);
    const polls = [f.studio.sync(f.ref), f.studio.sync(f.ref)];
    await vi.waitFor(() => expect(f.lookups).toHaveLength(1));
    await new Promise(resolve => setImmediate(resolve));
    held.release();
    await Promise.all(polls);
    expect(f.studio.get(f.ref).floors).toMatchObject([{ text: '只此一楼。', modelVerified: true }]);
    expect(f.studio.get(f.ref).floors[0].candidates ?? []).toHaveLength(0);
    expect(f.lookups).toHaveLength(1);
  });

  it.each(['stop', 'discard', 'reroll'])('writes nothing when a %s arrives during the lookup', async what => {
    const f = await fixture();
    await f.write('cc-zero', '原稿。');
    await f.studio.sync(f.ref);
    f.finish(DIRECTOR, '歇');
    const held = gate();
    f.lookups.length = 0;
    f.fake.models = async () => { await held.wait; return { threads: [] }; };
    await f.write('cc-one', '迟到的稿。', {}, true);
    const key = f.studio.get(f.ref).pending!.key;
    const late = f.studio.sync(f.ref);
    await vi.waitFor(() => expect(f.lookups).toHaveLength(1));
    if (what === 'stop') await f.studio.stop({ ...f.ref, key });
    else f.studio.discard({ ...f.ref, key });
    if (what === 'reroll') {
      f.finish(DIRECTOR, '歇');
      await f.studio.regenerate(f.params());
    }
    held.release();
    const result = await late;
    expect(result.floors).toMatchObject([{ text: '原稿。' }]);
    expect(f.studio.get(f.ref).floors[0].candidates ?? []).toHaveLength(0);
    if (what === 'reroll') expect(result.pending!.key).not.toBe(key);
    else expect(result.pending).toBeUndefined();
  });

  it('carries the record through a salvaged draft', async () => {
    const f = await fixture();
    f.answers(f.row('cc-one', { model: 'claude-opus-9', thinking: 'high' }));
    await f.write('cc-one', '靠岸。<update>bad</update>', requested);
    const meta = { model: 'claude-opus-9', thinking: 'high', requestedModel: 'opus', modelVerified: true };
    const saved = await f.studio.sync(f.ref);
    expect(saved.draft).toMatchObject(meta);
    const committed = f.resume().commitDraft({ ...f.params(), text: '靠岸。' });
    expect(committed.floors).toMatchObject([meta]);
  });

  it('never asks for native subagents, whose model cannot be checked', async () => {
    const f = await fixture();
    const { pending } = await f.studio.start(f.params({ harness: 'antigravity', directorMode: 'subagent' }));
    writeFileSync(join(f.handoff, pending!.outputFile!), '子代理稿。');
    f.finish(DIRECTOR, '[TAVERN_SUBAGENT_DONE] turnKey=' + pending!.key + ' status=completed');
    const saved = await f.studio.sync(f.ref);
    expect(saved.floors).toMatchObject([{ model: 'subagent:inherit' }]);
    unverified(saved.floors[0]);
    expect(f.lookups).toEqual([]);
  });
});

const COMMAND = (f: { workspace: string; handoff: string }, key: string, middle: string, taskName: string, watch = 'true') =>
  '"$CODEXHOST_CLI_PATH" delegate start ' + middle + ' --task-name "' + taskName + '" --cwd "' + f.workspace +
  '" --parent-thread "$CODEXHOST_THREAD_ID" --watch ' + watch + ' --task-file "' + join(f.handoff, key + '.md') +
  '" --request-id "' + key + '"';

/** Every kind of [TAVERN_DISPATCH]: a writer, a background analysis and a delegated image agent. */
async function threeDispatches(f: Awaited<ReturnType<typeof fixture>>) {
  const done = async () => {
    const story = f.studio.get(f.ref);
    if (story.backgroundJob) await f.studio.discardBackground({ ...f.ref, key: story.backgroundJob.key });
    else f.studio.discard({ ...f.ref, key: story.pending!.key });
    f.finish(DIRECTOR, '歇');
  };
  const writer = (await f.studio.start(f.params({ ...requested, writerRole: 'none' }))).pending!;
  await done();
  f.studio.configure(f.params({ plotPlannerConfig: { enabled: true } }));
  const analysis = (await f.studio.planStart(f.params({ input: '渡河' }))).backgroundJob!;
  await done();
  const image = (await f.studio.imageStart(f.params({ target: 'card' }))).backgroundJob!;
  await done();
  return { writer, analysis, image };
}

describe('dispatch lines', () => {
  it('spell out the whole command with the turn key as request id', async () => {
    const f = await fixture();
    const { writer, analysis, image } = await threeDispatches(f);
    const [a, b, c] = f.sent.map(text => text.split('\n'));
    expect(a[0]).toBe('[TAVERN_DISPATCH] turnKey=' + writer.key + ' role=none harness=claude-code model=opus thinking=high' +
      ' taskName=' + writer.writerTaskName + ' cwd=' + f.workspace + ' taskFile=' + join(f.handoff, writer.key + '.md'));
    expect(a.at(-1)).toBe(COMMAND(f, writer.key, '--harness "claude-code" --model "opus" --thinking "high"', writer.writerTaskName!));
    expect(b.at(-1)).toBe(COMMAND(f, analysis.key,
      '--harness "antigravity" --role "story-analyzer" --model "gemini-4-carbon" --thinking "low"', analysis.writerTaskName!));
    expect(c.at(-1)).toBe(COMMAND(f, image.key, '--harness "antigravity" --model "gemini-4-carbon" --thinking "low"',
      image.writerTaskName!));
    for (const text of f.sent) expect(text).toContain('只执行一次');
  });

  it('leaves out an unchosen model and thinking level', async () => {
    const f = await fixture();
    const { pending } = await f.studio.start(f.params());
    expect(f.sent[0].split('\n')[0]).toContain('model=default thinking=default');
    expect(f.sent[0].split('\n').at(-1)).toBe(COMMAND(f, pending!.key,
      '--harness "claude-code" --role "story-writer"', pending!.writerTaskName!));
  });

  it('refuses a working directory that cannot be quoted, before anything is sent', async () => {
    const f = await fixture();
    for (const suffix of ['"', '$x', '\n', ' taskFile=x']) {
      const studio = new Studio(join(dir, 'unsafe' + suffix), f.run, f.host);
      const { id, revision } = studio.create({ json: JSON.stringify(card) });
      await studio.setupDirector({ mode: 'bind', thread: DIRECTOR });
      await expect(studio.start({ id, revision, harness: 'claude-code', input: '行动' })).rejects.toThrow(/含不安全字符/);
    }
    expect(f.sent).toEqual([]);
  });
});

describe('turning off the writer notice', () => {
  it('defaults to watching, saves a boolean and survives a director reset and restart', async () => {
    const f = await fixture();
    expect(f.studio.library().defaults.skipWriterNotice).toBe(false);
    for (const bad of ['true', 1, 0, null, {}])
      expect(() => f.studio.saveDefaults({ skipWriterNotice: bad })).toThrow(/开关值无效/);
    expect(f.studio.saveDefaults({ skipWriterNotice: true }).defaults.skipWriterNotice).toBe(true);
    expect(f.studio.saveDefaults({ director: null }).defaults.skipWriterNotice).toBe(true);
    expect(f.resume().library().defaults.skipWriterNotice).toBe(true);
    expect(f.studio.saveDefaults({ skipWriterNotice: false }).defaults.skipWriterNotice).toBe(false);
    const saved = JSON.parse(readFileSync(join(f.data, 'library-v1.json'), 'utf8'));
    expect(saved).not.toHaveProperty('skipWriterNotice');
    writeFileSync(join(f.data, 'library-v1.json'), JSON.stringify({ ...saved, skipWriterNotice: 'yes' }));
    expect(f.resume().library().defaults.skipWriterNotice).toBe(false);
  });

  it('only changes --watch, in all three dispatches, and never the task file', async () => {
    const f = await fixture();
    const prompt = f.studio.preview(f.params(requested));
    const { pending } = await f.studio.start(f.params(requested));
    const task = readFileSync(join(f.handoff, pending!.handoffFile!), 'utf8');
    expect(task).toBe(prompt);
    f.studio.discard({ ...f.ref, key: pending!.key });
    f.finish(DIRECTOR, '歇');
    f.studio.saveDefaults({ skipWriterNotice: true });
    const again = (await f.studio.start(f.params(requested))).pending!;
    expect(readFileSync(join(f.handoff, again.handoffFile!), 'utf8')).toBe(task);
    const strip = (text: string, key: string) => text.replaceAll(key, 'KEY').replaceAll(key.slice(0, 8), 'KEY8');
    expect(strip(f.sent[1], again.key)).toBe(strip(f.sent[0], pending!.key).replace('--watch true', '--watch false'));
    f.studio.discard({ ...f.ref, key: again.key });
    f.finish(DIRECTOR, '歇');
    f.sent.length = 0;
    await threeDispatches(f);
    expect(f.sent).toHaveLength(3);
    for (const text of f.sent) {
      expect(text).toContain('--watch false');
      expect(text).not.toContain('--watch true');
    }
    // Native subagents are unaffected: their line carries no command at all.
    await f.studio.start(f.params({ harness: 'antigravity', directorMode: 'subagent' }));
    expect(f.sent.at(-1)).not.toMatch(/--watch|delegate/);
  });
});

describe('duplicate and late results', () => {
  it.each(['dispatching', 'writing'])('cancels both writers when the director ran the command twice, during %s', async stage => {
    const f = await fixture();
    await f.studio.start(f.params());
    f.spawn('cc-first');
    f.spawn('cc-second');
    if (stage === 'writing') expect((await f.studio.sync(f.ref)).pending?.writerThread).toBe('cc-first');
    const result = await f.studio.stop({ ...f.ref, key: f.studio.get(f.ref).pending!.key });
    expect(result.pending).toBeUndefined();
    expect(f.cancelled.filter(id => id !== DIRECTOR).sort()).toEqual(['cc-first', 'cc-second']);
    expect(result.floors).toEqual([]);
    expect(readdirSync(f.handoff)).toEqual([]);
  });

  it('stops a duplicate that is still running after the chosen writer has finished', async () => {
    const f = await fixture();
    await f.studio.start(f.params());
    f.spawn('cc-first');
    f.spawn('cc-second');
    await f.studio.sync(f.ref);
    f.finish('cc-first', '已写完。');
    await f.studio.stop({ ...f.ref, key: f.studio.get(f.ref).pending!.key });
    expect(f.cancelled).toEqual(['cc-second']);
    expect(f.studio.get(f.ref).floors).toEqual([]);
  });

  it('cancels both children of a doubled background job', async () => {
    const f = await fixture();
    f.studio.configure(f.params({ plotPlannerConfig: { enabled: true } }));
    for (const stage of ['dispatching', 'writing']) {
      const job = (await f.studio.planStart(f.params({ input: '渡河' }))).backgroundJob!;
      f.cancelled.length = 0;
      f.children.length = 0;
      f.spawn('ag-first-' + stage);
      f.spawn('ag-second-' + stage);
      if (stage === 'writing') await f.studio.syncBackground(f.ref);
      await f.studio.stopBackground({ ...f.ref, key: job.key });
      expect(f.cancelled.filter(id => id !== DIRECTOR).sort()).toEqual(['ag-first-' + stage, 'ag-second-' + stage]);
      expect(f.studio.get(f.ref).backgroundJob).toBeUndefined();
      f.finish(DIRECTOR, '歇');
    }
  });

  it('commits one floor from a doubled command', async () => {
    const f = await fixture();
    await f.studio.start(f.params());
    f.spawn('cc-first');
    f.spawn('cc-second');
    f.finish(DIRECTOR, '🎬');
    f.finish('cc-first', '第一条。');
    f.finish('cc-second', '第二条。');
    await Promise.all([f.studio.sync(f.ref), f.studio.sync(f.ref)]);
    await f.studio.sync(f.ref);
    expect(f.studio.get(f.ref).floors).toMatchObject([{ text: '第一条。', writerThread: 'cc-first' }]);
    expect(f.studio.get(f.ref).floors[0].candidates ?? []).toHaveLength(0);
  });

  it('commits one floor from a repeated receipt', async () => {
    const f = await fixture();
    await f.studio.start(f.params());
    const key = f.studio.get(f.ref).pending!.key;
    f.spawn('cc-first');
    f.children.length = 0;
    const receipt = '[TAVERN_DISPATCHED] turnKey=' + key + ' writerThread=cc-first writerTurn=w-cc-first';
    f.finish(DIRECTOR, receipt + '\n' + receipt);
    f.finish('cc-first', '只一份。');
    await Promise.all([f.studio.sync(f.ref), f.studio.sync(f.ref)]);
    await f.studio.sync(f.ref);
    expect(f.studio.get(f.ref).floors).toMatchObject([{ text: '只一份。' }]);
  });

  it('ignores the writer of a discarded turn once a new one has gone out', async () => {
    const f = await fixture();
    await f.studio.start(f.params());
    f.spawn('cc-old');
    await f.studio.sync(f.ref);
    const old = f.studio.get(f.ref).pending!;
    f.studio.discard({ ...f.ref, key: old.key });
    f.finish('cc-old', '旧稿。');
    expect((await f.studio.sync(f.ref)).floors).toEqual([]);
    f.finish(DIRECTOR, '歇');
    await f.studio.start(f.params());
    // Neither the old child in the list nor an old receipt can stand in for the new writer.
    f.finish(DIRECTOR, '[TAVERN_DISPATCHED] turnKey=' + old.key + ' writerThread=cc-old writerTurn=w-cc-old');
    await expect(f.studio.sync(f.ref)).rejects.toThrow(/未能派发写手子会话/);
    expect(f.studio.get(f.ref).floors).toEqual([]);
    f.spawn('cc-new');
    f.finish('cc-new', '新稿。');
    expect((await f.studio.sync(f.ref)).floors).toMatchObject([{ text: '新稿。', writerThread: 'cc-new' }]);
  });
});

describe('cleaning up duplicate writers while stopping', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  /** Makes the matching CLI calls fail, hang or come back unconfirmed; every other call is untouched. */
  function sabotage(f: Fixture, how: (args: string[]) => 'fail' | 'hang' | 'unconfirmed' | undefined) {
    const inner = f.run.getMockImplementation()!;
    f.run.mockImplementation(async (args, input) => {
      const what = how(args);
      if (what === 'fail') throw Error('CLI failed');
      if (what === 'hang') return new Promise<never>(() => {});
      const reply = await inner(args, input);
      return what === 'unconfirmed' ? { ...reply, cancelled: false } : reply;
    });
  }
  const parentList = (args: string[]) => args[1] === 'list' && args.includes('--parent');

  /** A turn whose director ran the command three times, stopped at the given point. */
  async function tripled(f: Fixture, stage: 'dispatching' | 'writing' | 'background') {
    if (stage === 'background') f.studio.configure(f.params({ plotPlannerConfig: { enabled: true } }));
    const key = stage === 'background' ? (await f.studio.planStart(f.params({ input: '渡河' }))).backgroundJob!.key
      : (await f.studio.start(f.params())).pending!.key;
    for (const id of ['first', 'second', 'third']) f.spawn(harness(stage) + id);
    if (stage === 'writing') await f.studio.sync(f.ref);
    return () => stage === 'background' ? f.studio.stopBackground({ ...f.ref, key }) : f.studio.stop({ ...f.ref, key });
  }
  const harness = (stage: string) => stage === 'background' ? 'ag-' : 'cc-';
  const stopped = (f: Fixture) => {
    expect(f.studio.get(f.ref).pending).toBeUndefined();
    expect(f.studio.get(f.ref).backgroundJob).toBeUndefined();
    expect(readdirSync(f.handoff)).toEqual([]);
  };
  const writers = (f: Fixture) => f.cancelled.filter(id => id !== DIRECTOR).sort();

  it('stops a writing turn when the children cannot be listed', async () => {
    const f = await fixture();
    const stop = await tripled(f, 'writing');
    sabotage(f, args => parentList(args) ? 'fail' : undefined);
    await stop();
    stopped(f);
    expect(writers(f)).toEqual(['cc-first']);
  });

  it.each(['dispatching', 'writing', 'background'] as const)('finishes the stop past a duplicate that cannot be read, during %s', async stage => {
    const f = await fixture();
    const stop = await tripled(f, stage);
    const id = harness(stage);
    sabotage(f, args => args[1] === 'read' && args[2] === id + 'second' ? 'fail' : undefined);
    await stop();
    stopped(f);
    expect(writers(f)).toEqual([id + 'first', id + 'third']);
  });

  it.each(['dispatching', 'writing', 'background'] as const)('finishes the stop when a duplicate’s cancel is unconfirmed, during %s', async stage => {
    const f = await fixture();
    const stop = await tripled(f, stage);
    sabotage(f, args => args[1] === 'cancel' && args[2] === harness(stage) + 'second' ? 'unconfirmed' : undefined);
    await stop();
    stopped(f);
    expect(writers(f)).toEqual(['first', 'second', 'third'].map(n => harness(stage) + n));
  });

  it.each(['dispatching', 'writing', 'background'] as const)('finishes the stop within the budget when a duplicate hangs, during %s', async stage => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const f = await fixture();
    const stop = await tripled(f, stage);
    const id = harness(stage);
    sabotage(f, args => args[1] === 'read' && args[2] === id + 'second' ? 'hang' : undefined);
    const done = stop();
    await vi.advanceTimersByTimeAsync(8000);
    await done;
    stopped(f);
    expect(writers(f)).toEqual([id + 'first', id + 'third']);
  });

  it.each(['dispatching', 'writing', 'background'] as const)('still refuses to call it stopped when the chosen writer’s cancel is unconfirmed, during %s', async stage => {
    const f = await fixture();
    const stop = await tripled(f, stage);
    sabotage(f, args => args[1] === 'cancel' && args[2] === harness(stage) + 'first' ? 'unconfirmed' : undefined);
    await expect(stop()).rejects.toThrow(/未确认停止/);
    const story = f.studio.get(f.ref);
    expect((story.backgroundJob ?? story.pending)!.stopping).toBe(true);
  });

  it('still reports a failed first listing while dispatching', async () => {
    const f = await fixture();
    const stop = await tripled(f, 'dispatching');
    sabotage(f, args => parentList(args) ? 'fail' : undefined);
    await expect(stop()).rejects.toThrow('CLI failed');
    expect(f.studio.get(f.ref).pending!.stopping).toBe(true);
  });
});

describe('the next dispatch after a change', () => {
  it('follows backend, model, thinking, role, mode, tier and background model', async () => {
    const f = await fixture();
    const next = async (extra: Record<string, unknown> = {}) => {
      const pending = (await f.studio.start(f.params(extra))).pending!;
      f.studio.discard({ ...f.ref, key: pending.key });
      f.finish(DIRECTOR, '歇');
      return f.sent.at(-1)!;
    };
    f.studio.saveDefaults({ writers: { 'claude-code': requested, codex: { model: 'gpt-shared' } } });
    // A story that chose nothing follows the general settings, then remembers what it wrote with.
    expect(await next()).toContain('harness=claude-code model=opus thinking=high');
    f.studio.saveDefaults({ writers: { 'claude-code': { model: 'sonnet' } } });
    expect(await next()).toContain('model=opus thinking=high');
    f.studio.configure(f.params({ writerModels: { 'claude-code': { model: 'haiku', thinking: 'low' } }, writerRole: 'none' }));
    expect(await next()).toContain('role=none harness=claude-code model=haiku thinking=low');
    // A different model without a level does not inherit the old model's level.
    const changed = await next({ model: 'opus' });
    expect(changed).toContain('model=opus thinking=default');
    expect(changed).not.toContain('--thinking');
    expect(await next({ harness: 'codex', writerRole: 'story-writer' }))
      .toContain('role=story-writer harness=codex model=gpt-shared');
    f.studio.configure(f.params({ directorMode: 'subagent', subagentTier: 'pro' }));
    expect(await next({ harness: 'antigravity' })).toContain('tier=pro ');
    f.studio.configure(f.params({ subagentTier: 'flash' }));
    expect(await next({ harness: 'antigravity' })).toContain('tier=flash ');
    f.studio.configure(f.params({ directorMode: 'thread' }));
    expect(await next()).toContain('[TAVERN_DISPATCH]');
  });

  it('follows the background model and a rebound director', async () => {
    const f = await fixture();
    f.studio.configure(f.params({ plotPlannerConfig: { enabled: true } }));
    const plan = async () => {
      const job = (await f.studio.planStart(f.params({ input: '渡河' }))).backgroundJob!;
      await f.studio.discardBackground({ ...f.ref, key: job.key });
      return f.sent.at(-1)!;
    };
    expect(await plan()).toContain('harness=antigravity model=gemini-4-carbon thinking=low');
    f.finish(DIRECTOR, '歇');
    f.studio.saveDefaults({ background: { antigravity: { model: 'light-model' } } });
    expect(await plan()).toContain('--model "light-model" --thinking "low"');
    await f.studio.setupDirector({ mode: 'bind', thread: 'cc-director', model: 'opus', thinking: 'max' });
    f.finish('cc-director', '歇');
    expect(await plan()).toContain('harness=claude-code model=opus thinking=max');
    f.finish('cc-director', '歇');
    await f.studio.start(f.params());
    expect(f.run.mock.calls.filter(([args]) => args[1] === 'send').at(-1)![0][2]).toBe('cc-director');
  });
});
