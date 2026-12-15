import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderDisplayText } from '../src/codexhost/composer.js';
import { activate, Studio, SETUP, cli, type Runner } from '../src/codexhost/backend.js';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const card = { data: { name: '青禾', description: '渡口守夜人', first_mes: '{{char}}望向水面。',
  character_book: { entries: [{ keys: ['船票'], content: '铜色船票只能用一次。' }] } } };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tavern-host-'));
  dirs.push(dir);
  const sent: string[] = [];
  const replies = new Map<string, any>();
  const run: Runner = async (args, input) => {
    const [,action,id] = args;
    const harnessId = id.startsWith('a') ? 'antigravity' : 'claude-code';
    const base = { threadId:id, harnessId };
    if (action === 'send') {
      sent.push(input!);
      const turnId = 't'+sent.length;
      replies.set(id, {status:'running', turn:{turnId,status:'running'}});
      return {...base, status:'running',turnId};
    }
    if (action === 'cancel') return {...base,cancelled:true,turnId:replies.get(id).turn.turnId};
    if (action !== 'read') throw Error('unexpected command');
    return {...base,...(replies.get(id) ?? { status:'completed',turn:{turnId:'init',status:'completed'},
      totalTurns:1,turns:[{messages:[{role:'user',text:SETUP}]}] })};
  };
  const studio = new Studio(dir,run);
  const story = studio.create({json: JSON.stringify(card)});
  const cc = {id:story.id,revision:0,harness:'claude-code',thread:'cc1',input:'查看船票'};
  function finish(thread:string,text:string) {
    replies.set(thread,{status:'completed',turn:{turnId:replies.get(thread).turn.turnId,status:'completed'},
      result:{availability:'available',text}});
  }
  return {studio,cc,finish,dir,run,sent,replies};
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait, release};
}

it('gives each RPC 8 seconds and deducts the initial read from send and cancel timeouts', async () => {
  vi.useFakeTimers({toFake:['performance', 'setTimeout', 'clearTimeout']});
  const {dir, cc, run} = fixture();
  const calls: [string, number | undefined][] = [];
  const studio = new Studio(dir, async (args, input, timeoutMs) => {
    calls.push([args[1], timeoutMs]);
    if (args[1] === 'read') vi.advanceTimersByTime(3200);
    return run(args, input);
  });
  await studio.bind(cc);
  const {pending} = await studio.start(cc);
  await studio.sync(cc);
  await studio.stop({id:cc.id, key:pending!.key});
  expect(calls).toEqual([
    ['read', 8000], ['read', 8000], ['send', 4800],
    ['read', 8000], ['read', 8000], ['cancel', 4800],
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

it('times out a stalled preflight without dispatching a late send or reserving the story', async () => {
  vi.useFakeTimers({toFake:['performance', 'setTimeout', 'clearTimeout']});
  const {dir, cc, studio, run, sent} = fixture();
  await studio.bind(cc);
  const stalled = gate();
  const resumed = new Studio(dir, async (args, input) => {
    await stalled.wait;
    return run(args, input);
  });
  const timedOut = expect(resumed.start(cc)).rejects.toThrow(/超时/);
  await vi.advanceTimersByTimeAsync(8000);
  await timedOut;
  stalled.release();
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(0);
  expect(resumed.get(cc).pending).toBeUndefined();
});

it('inspects all three writers concurrently and isolates unavailable and failed adapters', async () => {
  vi.useFakeTimers({toFake:['performance', 'setTimeout', 'clearTimeout']});
  const {dir} = fixture();
  const calls: string[][] = [];
  const inspected = gate();
  const studio = new Studio(dir, async (args, _, timeoutMs) => {
    calls.push(args);
    expect(timeoutMs).toBe(8000);
    await inspected.wait;
    const harnessId = args[2];
    if (harnessId === 'codex') throw Error('offline');
    return {harnessId, inspection:{status:harnessId === 'antigravity' ? 'ready' : 'unavailable'}};
  });
  const result = studio.available();
  expect(calls).toEqual([
    ['harness','inspect','claude-code'], ['harness','inspect','antigravity'], ['harness','inspect','codex'],
  ]);
  inspected.release();
  expect(await result).toEqual(['antigravity']);
});

it('normalizes local thread references and rejects remote hosts or unexpected URL components', async () => {
  const {dir, cc, run} = fixture();
  const observed = vi.fn(run);
  const studio = new Studio(dir, observed);
  for (const thread of ['cc1', 'codex://threads/cc1', 'thread://cc1', 'thread://cc1?hostId=local']) {
    const bound = await studio.bind({...cc, thread});
    expect(bound.bindings['claude-code']?.thread).toBe('cc1');
  }
  for (const thread of [
    'thread://cc1?hostId=remote', 'thread://cc1?hostId=local&extra=1',
    'thread://cc1?hostId=local&hostId=local', 'thread://cc1?hostId=', 'thread://cc1/',
    'thread://cc1#fragment', 'thread://cc1/subpath', 'codex://threads/cc1?hostId=local', 'cc1?hostId=local',
  ]) {
    await expect(studio.bind({...cc, thread})).rejects.toThrow(/本机线程/);
  }
  expect(observed).toHaveBeenCalledTimes(4);
  expect(observed.mock.calls.every(([args]) => args[2] === 'cc1')).toBe(true);
});

it('requires exactly one unmodified setup message even when the first turn was steered', async () => {
  const {studio, cc, replies} = fixture();
  for (const inputs of [[SETUP, '请处理别的事项'], [SETUP, SETUP], [SETUP + ' '], []]) {
    const messages = inputs.map(text => ({role:'user', text}));
    messages.push({role:'agent', text:'就绪'});
    replies.set(cc.thread, {status:'completed', turn:{turnId:'init', status:'completed'}, totalTurns:1, turns:[{messages}]});
    await expect(studio.bind(cc)).rejects.toThrow(/启动语/);
  }
  expect(studio.get(cc).bindings).toEqual({});
});

it('rejects oversized expanded or JSON-escaped opening snapshots before saving', () => {
  const {studio, dir, run} = fixture();
  const before = studio.list();
  const expanded = {name:'青禾', first_mes:'{{user}}'.repeat(12000)};
  const escaped = {name:'"'.repeat(256), first_mes:'{{char}}'.repeat(2200)};
  for (const data of [expanded, escaped]) {
    expect(() => studio.create({json:JSON.stringify({data}), player:'客'.repeat(64)})).toThrow(/1 MiB/);
  }
  expect(studio.list()).toEqual(before);
  expect(new Studio(dir, run).list()).toEqual(before);
});

it('fences earlier and concurrent polls while stopping and keeps the fence after a failed cancel', async () => {
  const {dir, cc, studio, run, finish} = fixture();
  await studio.bind(cc);
  const {pending} = await studio.start(cc);
  const key = pending!.key;
  const oldPoll = gate(), cancelling = gate(), releaseCancel = gate();
  let reads = 0;
  const writer = new Studio(dir, async (args, input) => {
    if (args[1] === 'read' && ++reads === 1) await oldPoll.wait;
    if (args[1] === 'cancel') {
      cancelling.release();
      await releaseCancel.wait;
      throw Error('cancel timed out');
    }
    return run(args, input);
  });
  const poll = writer.sync(cc);
  const stop = writer.stop({id:cc.id, key});
  await cancelling.wait;
  expect(new Studio(dir, run).get(cc).pending?.stopping).toBe(true);
  finish(cc.thread, '迟到的正文。');
  oldPoll.release();
  expect((await poll).floors).toHaveLength(0);
  expect((await writer.sync(cc)).floors).toHaveLength(0);
  await expect(writer.stop({id:cc.id, key})).rejects.toThrow(/正在停止/);
  releaseCancel.release();
  await expect(stop).rejects.toThrow(/timed out/);
  const restarted = new Studio(dir, run);
  await expect(restarted.sync(cc)).rejects.toThrow(/停止/);
  expect(restarted.get(cc).floors).toHaveLength(0);
  const cleared = await restarted.stop({id:cc.id, key});
  expect(cleared.pending).toBeUndefined();
  expect(cleared.bindings).toEqual({});
});

it('rejects stale stop keys and refuses to cancel a different active turn', async () => {
  const {dir, cc, studio, run, replies} = fixture();
  await studio.bind(cc);
  const {pending} = await studio.start(cc);
  const observed = vi.fn(run);
  const writer = new Studio(dir, observed);
  await expect(writer.stop({id:cc.id, key:'old'})).rejects.toThrow(/回合已更新/);
  expect(writer.get(cc).pending?.stopping).toBeUndefined();
  replies.set(cc.thread, {status:'running', turn:{turnId:'other', status:'running'}});
  await expect(writer.stop({id:cc.id, key:pending!.key})).rejects.toThrow(/切换回合/);
  expect(observed.mock.calls.map(([args]) => args[1])).toEqual(['read']);
});

it('previews a card and matched world info without contacting the CLI', () => {
  const {studio,cc,sent} = fixture();
  expect(studio.preview(cc)).toContain('铜色船票只能用一次');
  expect(studio.preview(cc)).toContain('青禾望向水面');
  expect(sent).toEqual([]);
});
it('hands a persisted story and MVU state from Claude to AGY and back exactly once', async () => {
  const {studio,cc,finish,dir,run,sent} = fixture();
  await studio.bind(cc);
  await studio.start(cc);
  expect((await studio.sync(cc)).floors).toHaveLength(0);
  finish('cc1','启航。<update>[{"op":"add","path":"/票","value":1}]</update>');
  const resumed = new Studio(dir,run);
  await Promise.all([resumed.sync(cc),resumed.sync(cc)]);
  expect(resumed.get(cc).floors).toHaveLength(1);
  const ag = {...cc,harness:'antigravity',thread:'ag1',revision:1,input:'天色如何'};
  await resumed.bind(ag);
  await resumed.start(ag);
  expect(sent[1]).toContain('启航。');
  expect(sent[1]).toContain('"票":1');
  finish('ag1','月亮出来了。');
  await resumed.sync(ag);
  await resumed.start({...cc,revision:2});
  expect(sent[2]).toContain('月亮出来了');
  finish('cc1','抵岸。');
  expect((await resumed.sync(cc)).floors.map(f=>f.harness)).toEqual(['claude-code','antigravity','claude-code']);
});
it('refuses ordinary threads, mismatched harnesses, invalid references and oversized input', async () => {
  const {studio,cc,sent,replies} = fixture();
  await expect(studio.bind({...cc,thread:'--help'})).rejects.toThrow();
  await expect(studio.bind({...cc,thread:'ag1'})).rejects.toThrow();
  replies.set('cc1',{status:'completed',totalTurns:1,turns:[{messages:[{role:'user',text:'工程代码'}]}]});
  await expect(studio.bind(cc)).rejects.toThrow();
  await expect(studio.start(cc)).rejects.toThrow();
  expect(()=>studio.preview({...cc,input:'字'.repeat(100000)})).toThrow();
  expect(sent).toHaveLength(0);
});
it('rejects double submission and stale turns without cross-writing slots', async () => {
  const {studio,cc,replies,sent} = fixture();
  const other = studio.create({json: JSON.stringify(card)});
  await studio.bind(cc);
  await expect(studio.bind({...cc,id:other.id})).rejects.toThrow();
  const results = await Promise.allSettled([studio.start(cc),studio.start(cc)]);
  expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect(sent).toHaveLength(1);
  replies.set('cc1',{status:'completed',turn:{turnId:'wrong',status:'completed'},result:{availability:'available',text:'旧结果'}});
  await expect(studio.sync(cc)).rejects.toThrow();
  expect(studio.get(cc).floors).toHaveLength(0);
  expect(studio.get(other).pending).toBeFalsy();
});
it('cancels only the pending generation and rejects stale revisions after undo', async () => {
  const {studio,cc,finish} = fixture();
  await studio.bind(cc);
  await studio.start(cc);
  await studio.stop(cc);
  expect(studio.get(cc).pending).toBeFalsy();
  expect(studio.get(cc).floors).toHaveLength(0);
  await studio.bind({...cc,thread:'cc2'});
  await studio.start({...cc,thread:'cc2'});
  finish('cc2','登船');
  await studio.sync(cc);
  expect(()=>studio.undo(cc)).toThrow();
  const reset = studio.undo({...cc,revision:1});
  expect(reset.floors).toHaveLength(0);
  expect(reset.bindings).toEqual({});
  expect(reset.revision).toBe(2);
});
it('rejects malformed state updates without committing a floor', async () => {
  const {studio,cc,finish} = fixture();
  await studio.bind(cc);
  await studio.start(cc);
  finish('cc1','登船<update>bad</update>');
  await expect(studio.sync(cc)).rejects.toThrow();
  expect(studio.get(cc).floors).toHaveLength(0);
});
it('reports CLI errors without leaking arguments', async () => {
  await expect(cli('/does/not/exist')(['secret'])).rejects.toThrow(/CodexHost/);
});

it('exposes a narrow Web API and returns plain serializable snapshots', async () => {
  const {activate} = await import('../src/codexhost/backend.js');
  const {dir}=fixture();
  const methods=new Map();
  activate({dataDir:dir,handle:(method,fn)=>methods.set(method,fn)});
  const index=await methods.get('library')();
  expect(index.setup).toBe(SETUP);
  const s=await methods.get('get')(index.stories[0]);
  expect(s.name).toBe('青禾');
  expect(s).not.toHaveProperty('card');
  expect(JSON.parse(JSON.stringify(s))).toStrictEqual(s);
  expect(methods.has('exec')).toBe(false);
});
it('registers a pinned web reader with a matching disposer', async () => {
  const {activate}=await import('../src/codexhost/web.mjs');
  let tab, disposed=false, dispose;
  activate({track:fn=>dispose=fn,rightSidebar:{registerTab:spec=>{tab=spec;return ()=>disposed=true;}}});
  expect(tab.pinInStrip).toBe(true);
  expect(typeof tab.render).toBe('function');
  dispose();
  expect(disposed).toBe(true);
});

function api(dir: string) {
  const methods = new Map<string, (p: unknown) => unknown>();
  activate({ dataDir: dir, handle: (name, fn) => methods.set(name, fn) });
  return {
    names: [...methods.keys()],
    call: async (name: string, p?: unknown): Promise<any> => methods.get(name)!(p),
  };
}

function ordered(text: string, parts: string[]) {
  let cursor = -1;
  for (const part of parts) {
    const index = text.indexOf(part);
    expect(index, part).toBeGreaterThan(cursor);
    cursor = index;
  }
}

it('exposes exactly the 11 original and 17 workshop RPCs and initializes private JSON files', async () => {
  const { dir } = fixture();
  const { names, call } = api(dir);
  expect(names.sort()).toEqual([
    'library', 'available', 'create', 'get', 'preview', 'bind', 'start', 'sync', 'stop', 'discard', 'undo',
    'catalog', 'previewDetail', 'story.configure', 'preset.import', 'preset.get', 'preset.togglePrompt',
    'preset.delete', 'lorebook.import', 'lorebook.get', 'lorebook.toggleEntry', 'lorebook.delete',
    'persona.save', 'persona.activate', 'persona.delete', 'regex.import', 'regex.toggle', 'regex.delete',
  ].sort());
  expect(await call('library')).toMatchObject({
    stories: [{ name: '青禾', count: 0, presetId: null }], setup: SETUP,
    presets: [], lorebooks: [], regexScripts: [], activePersonaId: 'default',
    personas: [{ id: 'default', name: '旅人', description: '' }],
  });
  for (const name of ['stories-v1.json', 'library-v1.json'])
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
});

it('compiles ST prompt_order, markers, depth and trailing blocks, toggles prompts and unlinks deleted presets', async () => {
  const { dir } = fixture();
  const { call } = api(dir);
  const story = await call('create', { json: JSON.stringify({ ...card.data, system_prompt: '系统设定',
    personality: '人物性格', scenario: '渡口场景', mes_example: '示例对白',
    post_history_instructions: '尾注给{{user}}', character_book: { entries: [
      { constant: true, position: 4, depth: 1, role: 1, content: '用户深度' },
      { constant: true, position: 4, depth: 0, role: 2, content: '助手零层' },
    ] } }) });
  expect(story.cardMeta).toEqual({ hasSystemPrompt: true, hasPostHistory: true, regexCount: 0 });
  const prompts = [
    { identifier: 'charDescription', marker: true },
    { identifier: 'intro', content: '{{setvar::a::帆}}先行{{char}}' },
    { identifier: 'chatHistory', marker: true },
    { identifier: 'tail', content: '预设尾部{{getvar::a}}' },
    { identifier: 'deep', content: '系统深度', injection_position: 1, injection_depth: 1 },
    { identifier: 'zero', content: '系统零层', injection_position: 1, injection_depth: 0 },
    { identifier: 'unused', content: '备用条目' },
  ];
  const order = ['intro', 'charDescription', 'deep', 'zero', 'chatHistory', 'tail']
    .map(identifier => ({ identifier, enabled: true }));
  const { preset } = await call('preset.import', { name: '夜航', json: JSON.stringify({
    prompts, prompt_order: [{ character_id: 100001, order }],
  }) });
  expect((await call('library')).presets).toEqual([{ id: preset.id, name: '夜航', promptCount: 7, enabledCount: 6 }]);
  const bound = await call('story.configure', { id: story.id, revision: 0, presetId: preset.id });
  const sel = { id: story.id, revision: bound.revision, input: '启程' };
  const detail = await call('previewDetail', sel);
  expect(detail.presetName).toBe('夜航');
  expect(detail.bytes).toBe(Buffer.byteLength(detail.prompt));
  expect(await call('preview', sel)).toBe(detail.prompt);
  ordered(detail.prompt, ['先行青禾', '渡口守夜人', '青禾望向水面', '用户深度', '系统深度',
    '【当前状态】', '【玩家行动】', '旅人：启程', '助手零层', '系统零层', '预设尾部帆', '<update>']);
  expect(detail.prompt).not.toMatch(/story_commit_turn|MCP|备用条目|尾注给/);
  await call('preset.togglePrompt', { id: preset.id, identifier: 'intro', enabled: false });
  expect((await call('preset.get', preset)).prompts[0].enabled).toBe(false);
  expect(await call('preview', sel)).not.toContain('先行青禾');
  await call('preset.delete', preset);
  const unbound = await api(dir).call('get', story);
  expect(unbound.presetId).toBeNull();
  ordered(await call('preview', { ...sel, revision: unbound.revision }),
    ['系统设定', '渡口守夜人', '人物性格', '渡口场景', '示例对白', '旅人：启程', '尾注给旅人']);
});

it('scans across multiple books recursively, reports exact matches and honors embedded and entry toggles', async () => {
  const { dir, cc } = fixture();
  const { call } = api(dir);
  const { lorebook: a } = await call('lorebook.import', { name: '渡口', json: JSON.stringify({ entries: {
    5: { key: ['船票'], comment: '票据', content: '指向石碑', position: 0 },
  } }) });
  const { lorebook: b } = await call('lorebook.import', { json: JSON.stringify({ name: '石林', recursive_scanning: false,
    entries: [{ keys: ['石碑'], comment: '碑文', content: '刻着{{char}}', delayUntilRecursion: true }] }) });
  const bound = await call('story.configure', { ...cc, lorebookIds: [a.id, b.id], embeddedLorebookEnabled: false });
  expect(bound.embeddedLorebook).toMatchObject({ entryCount: 1, enabled: false });
  const sel = { ...cc, revision: bound.revision };
  const { prompt, matchedLore } = await call('previewDetail', sel);
  ordered(prompt, ['指向石碑', '渡口守夜人', '刻着青禾']);
  expect(prompt).not.toContain('铜色船票');
  expect(matchedLore).toEqual([
    { bookName: '渡口', comment: '票据', position: 'before_char' },
    { bookName: '石林', comment: '碑文', position: 'after_char' },
  ]);
  await call('lorebook.toggleEntry', { id: a.id, uid: '5', enabled: false });
  expect((await api(dir).call('lorebook.get', a)).entries[0].enabled).toBe(false);
  expect((await call('previewDetail', sel)).matchedLore).toEqual([]);
  await call('lorebook.delete', a);
  const remaining = await call('get', cc);
  expect(remaining.lorebookIds).toEqual([b.id]);
  const restored = await call('story.configure', { id: cc.id, revision: remaining.revision, embeddedLorebookEnabled: true });
  expect(await call('preview', { ...cc, revision: restored.revision })).toContain('铜色船票');
});

it('merges disabled initvar defaults, greeting overrides and patches, then carries state into the first floor', async () => {
  const { studio, cc, finish } = fixture();
  const story = studio.create({ json: JSON.stringify({
    name: '青禾', first_mes: '天亮<initvar>{"hp":3}</initvar>',
    alternate_greetings: [
      '夜深{{user}}<initvar>{"hp":6}</initvar><updatevariable>[{"op":"add","path":"/time","value":2}]</updatevariable>',
      '{{user}}'.repeat(60000),
    ], character_book: { entries: [{ comment: '[initvar]', enabled: false, content: '{"hp":1,"owner":"{{user}}"}' }] },
  }) });
  expect(studio.view(story)).toMatchObject({ greetingCount: 3, opening: '天亮', state: { hp: 3, owner: '旅人' } });
  const book = studio.importLorebook({ json: JSON.stringify({ entries: [
    { comment: '[initvar]', disable: true, content: '{"money":11}' },
  ] }) });
  const sel = { ...cc, id: story.id };
  expect(() => studio.configure({ ...sel, greetingIndex: 2, player: '人'.repeat(64) })).toThrow(/1 MiB/);
  expect(() => studio.configure({ ...sel, greetingIndex: 3 })).toThrow(/开场白/);
  const changed = studio.configure({ ...sel, greetingIndex: 1, lorebookIds: [book.id], player: '舟' });
  expect(studio.view(changed)).toMatchObject({ greetingIndex: 1, opening: '夜深舟', revision: 1,
    state: { hp: 6, owner: '舟', time: 2, money: 11 } });
  expect(() => studio.configure(sel)).toThrow(/更新/);
  const next = { ...sel, revision: 1 };
  await studio.bind(next);
  await studio.start(next);
  expect(() => studio.configure(next)).toThrow(/生成/);
  finish(cc.thread, '药效<update>[{"op":"replace","path":"/hp","value":7}]</update>');
  const done = await studio.sync(next);
  expect(done.floors[0].state).toEqual({ ...changed.initState, hp: 7 });
  expect(() => studio.configure({ ...next, revision: 2, greetingIndex: 0 })).toThrow(/楼层/);
  expect(studio.view(studio.undo({ ...next, revision: 2 })).state).toEqual(changed.initState);
});

it('manages personas and author notes, preserving a detached name and rejecting invalid resource references', async () => {
  const { dir, cc } = fixture();
  const { call } = api(dir);
  const saved = await call('persona.save', { name: '小舟', description: '老船长' });
  const p = { id: saved.persona.id, name: '小舟', description: '老船长' };
  const original = { id: 'default', name: '旅人', description: '' };
  expect(saved).toStrictEqual({ persona: p, personas: [original, p], activePersonaId: 'default' });
  expect(await call('persona.activate', p)).toStrictEqual({ personas: [original, p], activePersonaId: p.id });
  await expect(call('persona.delete', p)).rejects.toThrow(/默认/);
  expect((await call('create', { json: JSON.stringify(card) })).player).toBe('小舟');
  const bound = await call('create', { json: JSON.stringify(card), personaId: p.id, player: '路人' });
  expect(bound).toMatchObject({ player: '小舟', personaId: p.id, personaDescription: '老船长' });
  await call('persona.save', { ...p, name: '舟子', description: '摆渡人' });
  const edited = await call('get', bound);
  expect(edited).toMatchObject({ player: '舟子', personaDescription: '摆渡人' });
  const note = await call('story.configure', { id: edited.id, revision: edited.revision,
    authorsNote: '提醒{{user}}是{{persona}}' });
  expect(await call('preview', { ...note, input: '行动' })).not.toContain('提醒');
  const enabled = await call('story.configure', { id: note.id, revision: note.revision, authorsNoteEnabled: true });
  ordered(await call('preview', { ...enabled, input: '行动' }), ['【当前状态】', '提醒舟子是摆渡人', '【玩家行动】']);
  await call('persona.activate', { id: 'default' });
  expect(await call('persona.delete', p)).toStrictEqual({ personas: [original], activePersonaId: 'default' });
  expect(await api(dir).call('get', bound)).toMatchObject({ player: '舟子', personaId: null, personaDescription: '' });
  for (const patch of [{ presetId: 'gone' }, { lorebookIds: ['gone'] }, { personaId: 'gone' }])
    await expect(call('story.configure', { ...cc, ...patch })).rejects.toThrow(/不存在/);
  await expect(call('story.configure', { ...cc, authorsNote: '字'.repeat(6000) })).rejects.toThrow(/16 KiB/);
  await expect(call('persona.save', { name: '  ', description: '' })).rejects.toThrow(/称呼/);
  await expect(call('persona.save', { name: '客', description: '字'.repeat(3000) })).rejects.toThrow(/8 KiB/);
});

it('keeps raw floors, separates display and prompt rules and persists timing and lore counts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { dir, run, cc, finish, sent } = fixture();
  const { call } = api(dir);
  const rules = await call('regex.import', { json: JSON.stringify([
    { id: 'one', scriptName: '输入', findRegex: '查看', replaceString: '拿起', placement: [1], promptOnly: true },
    { id: 'one', scriptName: '正文', findRegex: '原文', replaceString: '展示', placement: [2], markdownOnly: true },
    { scriptName: '历史', findRegex: '原文', replaceString: '历史', placement: [2], promptOnly: true },
  ]) });
  const studio = new Studio(dir, run);
  const ids = studio.library().regexScripts.map(r => r.id);
  expect(new Set(ids).size).toBe(3);
  const summaries = [
    { id: ids[0], scriptName: '输入', disabled: false, placement: [1], markdownOnly: false, promptOnly: true },
    { id: ids[1], scriptName: '正文', disabled: false, placement: [2], markdownOnly: true, promptOnly: false },
    { id: ids[2], scriptName: '历史', disabled: false, placement: [2], markdownOnly: false, promptOnly: true },
  ];
  expect(rules).toStrictEqual({ added: 3, regexScripts: summaries });
  await studio.bind(cc);
  const { pending } = await studio.start(cc);
  expect(sent[0]).toContain('旅人：拿起船票');
  expect(pending).toMatchObject({ startedAt: Date.now(), matchedLoreCount: 1 });
  vi.advanceTimersByTime(321);
  const text = '<THINK>甲</think>原文<thought>乙</thought>';
  finish(cc.thread, text);
  const resumed = new Studio(dir, run);
  const done = resumed.view(await resumed.sync(cc));
  expect(done.floors[0]).toMatchObject({ text, displayText: '展示', thinking: '甲\n\n乙',
    index: 1, matchedLoreCount: 1, durationMs: 321 });
  const prompt = resumed.preview({ ...cc, revision: 1 });
  expect(prompt).toContain('历史');
  expect(prompt).not.toContain('展示');
  const fresh = api(dir);
  expect(await fresh.call('regex.toggle', { id: ids[1], disabled: true })).toStrictEqual({
    regexScripts: [summaries[0], { ...summaries[1], disabled: true }, summaries[2]],
  });
  expect((await fresh.call('get', cc)).floors[0].displayText).toBe('原文');
  expect(await fresh.call('regex.delete', { id: ids[1] })).toStrictEqual({
    regexScripts: [summaries[0], summaries[2]],
  });
  expect((await fresh.call('library')).regexScripts).toHaveLength(2);
});

it('repairs dangling thoughts, protects inline code and falls back if a display rule erases all prose', () => {
  const ctx = { char: '青禾', user: '旅人', vars: {} };
  const clean = renderDisplayText('<think_nya>甲<cot>乙</cot><game>正文</game>', [
    { scriptName: '全部', findRegex: '/[\\s\\S]+/g', replaceString: '', placement: [2], disabled: false },
  ], ctx);
  expect(clean).toEqual({ displayText: '<game>正文</game>', thinking: '甲乙' });
  const code = '`<think>示例</think>`';
  expect(renderDisplayText(code, [], ctx)).toEqual({ displayText: code });
});

it('collects model catalogs in parallel and isolates malformed rows and an offline writer', async () => {
  const { dir } = fixture();
  const pending = gate();
  const called: string[] = [];
  const studio = new Studio(dir, async ([, , harnessId]) => {
    called.push(harnessId);
    await pending.wait;
    if (harnessId === 'codex') throw Error('offline');
    const models = harnessId === 'claude-code'
      ? [null, {}, { ref: { id: 'cc' }, label: 'Claude', supportedThinkingOptionIds: ['low', 'high'] }]
      : [{ id: 'ag', resolvedModelLabel: 'AGY', thinkingOptions: [{ id: 'medium' }, null] }];
    return { harnessId, inspection: { status: 'ready', catalog: { models } } };
  });
  const result = studio.catalog();
  expect(called).toEqual(['claude-code', 'antigravity', 'codex']);
  pending.release();
  expect((await result).harnesses).toEqual([
    { id: 'claude-code', ready: true, models: [{ id: 'cc', label: 'Claude', thinkingOptions: ['low', 'high'] }] },
    { id: 'antigravity', ready: true, models: [{ id: 'ag', label: 'AGY', thinkingOptions: ['medium'] }] },
    { id: 'codex', ready: false, models: [] },
  ]);
});

it('loads legacy archives, counts omitted floors, and trims by UTF-8 bytes in the prompt and escaped IPC view', async () => {
  const { dir, cc } = fixture();
  const legacy = { id: cc.id, revision: 0, player: '旅人', bindings: {},
    card: { name: '青禾', firstMessage: '{{char}}出发', personality: '', description: '', scenario: '' } };
  const save = (floors: unknown[]) =>
    writeFileSync(join(dir, 'stories-v1.json'), JSON.stringify([{ ...legacy, floors }]));
  save([]);
  expect(await api(dir).call('get', cc)).toMatchObject({ opening: '青禾出发', greetingIndex: 0, greetingCount: 1,
    presetId: null, lorebookIds: [], personaId: null, authorsNote: '', authorsNoteEnabled: false, state: {}, totalFloors: 0 });
  const floors = Array.from({ length: 18 }, (_, i) =>
    ({ harness: cc.harness, input: '行动', text: '记录-' + i + '。', state: { i } }));
  save(floors);
  expect((await api(dir).call('previewDetail', cc)).truncatedFloors).toBe(2);
  floors[16].text = '"'.repeat(110000);
  floors[17].text = '雪'.repeat(60000);
  save(floors);
  const { call } = api(dir);
  const detail = await call('previewDetail', cc);
  expect(detail.truncatedFloors).toBe(17);
  expect(detail.bytes).toBe(Buffer.byteLength(detail.prompt));
  expect(detail.bytes).toBeLessThanOrEqual(262144);
  const view = await call('get', cc);
  expect(view.totalFloors).toBe(18);
  expect(view.floors.map((f: {index:number}) => f.index)).toEqual([18]);
  expect(view.state).toEqual({ i: 17 });
  await expect(call('preview', { ...cc, input: '雪'.repeat(90000) })).rejects.toThrow(/256 KiB/);
});

it('checks the normalized size of all card fields, presets and world books before writing', () => {
  const { studio, dir, run } = fixture();
  const large = '舟'.repeat(180000);
  expect(() => studio.create({ json: JSON.stringify({ ...card.data, mes_example: large }) })).toThrow(/512 KiB/);
  expect(() => studio.importPreset({ json: JSON.stringify({ main_prompt: large }) })).toThrow(/512 KiB/);
  expect(() => studio.importLorebook({ json: JSON.stringify({ entries: [{ content: large }] }) })).toThrow(/512 KiB/);
  expect(new Studio(dir, run).library()).toMatchObject({ presets: [], lorebooks: [] });
});

it('preserves pending sends, commits and stops when a resource is deleted during a CLI await', async () => {
  const { dir, cc, run, finish } = fixture();
  const sending = gate(), release = gate();
  const studio = new Studio(dir, async (args, input) => {
    if (args[1] === 'send') {
      sending.release();
      await release.wait;
    }
    return run(args, input);
  });
  const preset = studio.importPreset({ json: '{"main_prompt":"序"}' });
  const book = studio.importLorebook({ json: '{"entries":[]}' });
  const persona = studio.savePersona({ name: '船夫', description: '' });
  const bound = studio.configure({ ...cc, presetId: preset.id, lorebookIds: [book.id], personaId: persona.id });
  const sel = { ...cc, revision: bound.revision };
  await studio.bind(sel);
  const start = studio.start(sel);
  await sending.wait;
  studio.deletePreset(preset);
  release.release();
  expect(await start).toMatchObject({ presetId: null, pending: { turnId: 't1' } });
  finish(cc.thread, '第一幕');
  const poll = studio.sync(cc);
  studio.deleteLorebook(book);
  const done = await poll;
  expect(done).toMatchObject({ lorebookIds: [], floors: [{ text: '第一幕' }] });
  await studio.start({ ...cc, revision: done.revision });
  const stop = studio.stop(cc);
  studio.deletePersona(persona);
  expect((await stop).pending).toBeUndefined();
  expect(new Studio(dir, run).get(cc)).toMatchObject({
    presetId: null, lorebookIds: [], personaId: null, player: '船夫', bindings: {},
  });
});

it('resolves global, preset and card regex in order and preserves historical macro context across reloads', async () => {
  const { studio, dir, run, cc, finish } = fixture();
  const rule = (findRegex: string, replaceString: string) =>
    ({ scriptName: findRegex, findRegex, replaceString, placement: [2], markdownOnly: true });
  studio.importRegex({ json: JSON.stringify(rule('甲', '乙')) });
  const preset = studio.importPreset({ json: JSON.stringify({
    extensions: { regex_scripts: [rule('乙', '丙')] },
  }) });
  const { id } = studio.create({ json: JSON.stringify({
    ...card.data, extensions: { regex_scripts: [rule('丙', '{{lastMessageId}}楼')] },
  }) });
  const bound = studio.configure({ id, revision: 0, presetId: preset.id });
  const sel = { ...cc, id, revision: bound.revision };
  await studio.bind(sel);
  for (let i = 0; i < 2; i++) {
    await studio.start({ ...sel, revision: sel.revision + i });
    finish(cc.thread, '甲');
    await studio.sync(sel);
  }
  const view = await api(dir).call('get', sel);
  expect(view.cardMeta.regexCount).toBe(1);
  expect(view.floors.map((f: {displayText:string}) => f.displayText)).toEqual(['1楼', '2楼']);
  expect(new Studio(dir, run).get(sel).floors.map(f => f.text)).toEqual(['甲', '甲']);
});

it('returns exact workshop summaries and omits large prompt and lore bodies from get and toggle', async () => {
  const { dir } = fixture();
  const { call } = api(dir);
  const content = '正文'.repeat(60000);
  const imported = await call('preset.import', { name: '航线', json: JSON.stringify({
    prompts: [{ identifier: 'route', name: '方向', content, role: 'user', injection_position: 1, injection_depth: 2 }],
  }) });
  const preset = { id: imported.preset.id, name: '航线', promptCount: 1, enabledCount: 1 };
  expect(imported).toStrictEqual({ preset, presets: [preset] });
  const prompt = { identifier: 'route', name: '方向', role: 'user', enabled: true, marker: false,
    injectionPosition: 1, injectionDepth: 2, isSectionHeader: false };
  const detail = { id: preset.id, name: '航线', prompts: [prompt] };
  expect(await call('preset.get', preset)).toStrictEqual(detail);
  expect(await call('preset.togglePrompt', { id: preset.id, identifier: 'route', enabled: false }))
    .toStrictEqual({ ...detail, prompts: [{ ...prompt, enabled: false }] });
  expect(await call('preset.delete', preset)).toStrictEqual({ presets: [] });

  const loaded = await call('lorebook.import', { name: '港口', json: JSON.stringify({ entries: [
    { uid: '7', comment: '灯塔', keys: ['光'], position: 4, depth: 2, order: 3, content },
  ] }) });
  const lorebook = { id: loaded.lorebook.id, name: '港口', entryCount: 1 };
  expect(loaded).toStrictEqual({ lorebook, lorebooks: [lorebook] });
  const entry = { uid: '7', comment: '灯塔', keys: ['光'], enabled: true, constant: false,
    position: 'in_chat', depth: 2, order: 3 };
  const book = { id: lorebook.id, name: '港口', entries: [entry] };
  expect(await call('lorebook.get', lorebook)).toStrictEqual(book);
  expect(await call('lorebook.toggleEntry', { id: lorebook.id, uid: '7', enabled: false }))
    .toStrictEqual({ ...book, entries: [{ ...entry, enabled: false }] });
  expect(await call('lorebook.delete', lorebook)).toStrictEqual({ lorebooks: [] });
});

it('checks the initial snapshot without counting the history window during story.configure', async () => {
  const { dir, studio, cc } = fixture();
  const story = studio.create({ json: JSON.stringify({ name: '青禾', first_mes: 'a'.repeat(400 * 1024) }) });
  const floors = [1, 2].map(i => ({ harness: cc.harness, input: '继续', text: 'b'.repeat(158 * 1024), state: { i } }));
  writeFileSync(join(dir, 'stories-v1.json'), JSON.stringify([{ ...story, floors }]));
  const { call } = api(dir);
  const view = await call('story.configure', { id: story.id, revision: 0, authorsNote: '入夜', authorsNoteEnabled: true });
  expect(Buffer.byteLength(JSON.stringify(view))).toBeGreaterThan(1024 * 1024);
  expect(view).toMatchObject({ revision: 1, authorsNote: '入夜', totalFloors: 2, state: { i: 2 } });
  expect(view.floors).toHaveLength(2);
});

it('always keeps the newest floor when display expansion alone exceeds 640 KiB', async () => {
  const { studio, cc, finish, dir } = fixture();
  studio.importRegex({ json: JSON.stringify({
    scriptName: '展开', findRegex: '光', replaceString: 'x'.repeat(330 * 1024), markdownOnly: true, placement: [2],
  }) });
  await studio.bind(cc);
  for (const [revision, text] of ['前文', '光光'].entries()) {
    await studio.start({ ...cc, revision });
    finish(cc.thread, text);
    await studio.sync(cc);
  }
  const view = await api(dir).call('get', cc);
  expect(view.floors).toHaveLength(1);
  expect(view.floors[0]).toMatchObject({ index: 2, text: '光光' });
  expect(view.floors[0].displayText).toHaveLength(660 * 1024);
});

it('rejects oversized single and cumulative UTF-8 regex imports without changing memory or disk', async () => {
  const { dir } = fixture();
  const { call } = api(dir);
  const rule = (size: number) => ({ json: JSON.stringify({
    scriptName: '超限', findRegex: 'x', replaceString: '字'.repeat(size), placement: [2],
  }) });
  await expect(call('regex.import', rule(180000))).rejects.toThrow(/512 KiB/);
  expect((await call('library')).regexScripts).toEqual([]);
  const first = await call('regex.import', rule(90000));
  await expect(call('regex.import', rule(90000))).rejects.toThrow(/512 KiB/);
  expect((await call('library')).regexScripts).toStrictEqual(first.regexScripts);
  expect((await api(dir).call('library')).regexScripts).toStrictEqual(first.regexScripts);
});
