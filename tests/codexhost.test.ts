import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Studio, SETUP, cli, type Runner } from '../src/codexhost/backend.js';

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
