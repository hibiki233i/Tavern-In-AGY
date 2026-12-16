import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { startHelper } from '../src/codexhost/helper-runtime.mjs';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function stage() {
  const shell = { postMessage: vi.fn() };
  const child: any = { parent: shell, TavernBridge: { setInput: vi.fn(), triggerSlash: vi.fn() } };
  const handlers = new Map();
  vi.stubGlobal('addEventListener', (name: string, fn: unknown) => handlers.set(name, fn));
  vi.stubGlobal('window', child);
  vi.stubGlobal('document', { getElementById: (name: string) => name === 'ts-log' ? {} : null });
  const snapshot = { revision: 2, storyId: 'story', cardId: 'card', userName: 'A', charName: 'B', floorIndex: 1,
    statData: { score: 42 }, chatVariables: { weather: 'rain' }, presetName: 'P',
    messages: [
      { message_id: 0, role: 'assistant', name: 'B', message: 'opening', floor: 0 },
      { message_id: 3, role: 'user', name: 'A', message: 'question', floor: 1 },
      { message_id: 4, role: 'assistant', name: 'B', message: 'answer', floor: 1 },
    ] };
  startHelper(snapshot, { character: { firstMessage: 'opening' }, regex: { character: [], global: [], preset: [] },
    preset: { name: 'P', prompts: [{ identifier: 'main', content: 'instruction' }], settings: {} },
    books: [{ name: 'one', entries: [{ uid: 'e1', enabled: true, keys: ['A'], content: 'test' }] }] },
  [{ id: 's', name: 'S', data: { colors: ['blue'] } }, { id: 't', name: 'T' }]);
  const receive = (data: any, source: any = shell) => handlers.get('message')({ data, source });
  return { snapshot, child, api: child.TavernHelper, shell, receive };
}

it('reads the loaded range by absolute or negative message id and clones all mutable snapshots', async () => {
  const { child, api, shell } = stage();
  const declared = JSON.parse(readFileSync(new URL('../docs/codexhost-helper-api.json', import.meta.url), 'utf8'));
  expect(Object.keys(api).filter(key => typeof api[key] === 'function').sort()).toEqual(declared);
  expect(child.parent.document).toBe(document);
  expect(child.parent).not.toBe(shell);
  expect(child.SillyTavern.getContext().chat.map((m: any) => m.mes)).toEqual(['opening', 'question', 'answer']);
  expect(api.getChatMessages('0-{{lastMessageId}}', { role: 'assistant' }).map((m: any) => m.message_id)).toEqual([0, 4]);
  expect(api.getChatMessages('-2--1')).toHaveLength(2);
  expect(api.getChatMessages(1)).toEqual([]);
  expect(api.getCurrentMessageId()).toBe(4);
  api.getChatMessages(-1)[0].data.stat_data.score = -2;
  expect(child.Mvu.getMvuData({ type: 'message' }).stat_data.score).toBe(42);
  expect(api.getPreset().prompts[0].id).toBe('main');
  expect(api.getPresetNames()).toEqual(['P']);
  expect(() => api.getPreset('other')).toThrow();
  expect((await api.getWorldbook('one'))[0].strategy.keys).toEqual(['A']);
  await expect(api.getWorldbook('other')).rejects.toThrow();
  expect(await api.triggerSlash('/pass {{char}}')).toBe('B');
  expect(shell.postMessage).not.toHaveBeenCalled();
});

it('isolates script variables and buttons across async callbacks and dispatches ordered once-only events', async () => {
  const { child, api } = stage();
  const a = child.__tsScope(0), b = child.__tsScope(1);
  const opt = { type: 'script' };
  await b.updateVariablesWith(async () => ({ nested: { n: 1 } }), opt);
  expect(b.deleteVariable('nested.n', opt)).toEqual({ variables: { nested: {} }, delete_occurred: true });
  expect(a.getVariables(opt)).toEqual({ colors: ['blue'] });
  const calls: string[] = [];
  a.replaceScriptButtons([{ name: 'run' }]);
  a.eventOnButton('run', () => calls.push('a'));
  b.eventOnButton('run', () => calls.push('b'));
  const event = a.getButtonEvent('run');
  api.eventOnce(event, () => calls.push('once'));
  api.eventMakeFirst(event, () => calls.push('first'));
  await api.eventEmit(event);
  await api.eventEmit(event);
  api.eventClearEvent(event);
  await api.eventEmit(event);
  expect(calls).toEqual(['first', 'a', 'once', 'first', 'a']);
});

it('ignores other windows and stories, and settles reviewed changes only on a matching reply', async () => {
  const { api, receive, shell, snapshot } = stage();
  const edit = vi.fn();
  api.eventOn('message_edited', edit);
  const payload = structuredClone(snapshot);
  payload.messages[2].message = 'new';
  receive({ type: 'tavern:statSync', payload }, {});
  receive({ type: 'tavern:statSync', payload: { ...payload, storyId: 'other' } });
  expect(edit).not.toHaveBeenCalled();
  await expect(api.setChatMessages([{ message_id: 0, message: 'no' }])).rejects.toThrow();
  const result = api.setChatMessages([{ message_id: -1, message: 'new' }]);
  expect(shell.postMessage).toHaveBeenCalledWith({ type: 'ts:bridge-act', action: 'review',
    payload: { request: 1, revision: 2, kind: 'message', value: 'new' } }, '*');
  receive({ type: 'ts:review-result', request: 1 }, {});
  receive({ type: 'ts:review-result', request: 2 });
  receive({ type: 'ts:review-result', request: 1, error: '拒绝' });
  await expect(result).rejects.toThrow('拒绝');
  expect(api.getChatMessages(-1)[0].message).toBe('answer');
  receive({ type: 'tavern:statSync', payload });
  receive({ type: 'tavern:statSync', payload });
  expect(edit).toHaveBeenCalledExactlyOnceWith(4);
});

it('runs hooks on a draft copy, proposing changes without dispatching generation', async () => {
  const { api, receive, shell } = stage();
  const calls: string[] = [];
  api.eventOn('GENERATION_AFTER_COMMANDS', () => calls.push('commands'));
  api.injectPrompts([{ id: 'one', role: 'user', position: 'in_chat', content: 'hello {{char}}' }], { once: true });
  api.eventOn('chat_completion_settings_ready', (request: any) => {
    calls.push('settings');
    request.messages.at(-1).content += '!';
  });
  receive({ type: 'ts:compose', payload: 'draft' });
  await vi.waitFor(() => expect(shell.postMessage).toHaveBeenCalledOnce());
  expect(calls).toEqual(['commands', 'settings']);
  expect(shell.postMessage.mock.calls[0][0].payload).toMatchObject({ kind: 'input', value: 'draft!\n\nhello B' });
  receive({ type: 'ts:review-result', request: 1 });
});

// ---------- parity: generation, request hook, persisted scopes, message/worldbook writes, cross-frame events

function opened(access: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const shell = { postMessage: vi.fn() };
  const child: any = { parent: shell, TavernBridge: { setInput: vi.fn(), triggerSlash: vi.fn() } };
  const handlers = new Map();
  vi.stubGlobal('addEventListener', (name: string, fn: unknown) => handlers.set(name, fn));
  vi.stubGlobal('window', child);
  vi.stubGlobal('document', { getElementById: () => null });
  const snapshot = { revision: 2, storyId: 'story', cardId: 'card', userName: 'A', charName: 'B', floorIndex: 1,
    statData: { score: 42 }, chatVariables: { weather: 'rain', bag: '["key"]' }, jsonKeys: ['bag'], presetName: 'P',
    helperAccess: access,
    messages: [
      { message_id: 0, role: 'assistant', name: 'B', message: 'opening', floor: 0 },
      { message_id: 3, role: 'user', name: 'A', message: 'question', floor: 1 },
      { message_id: 4, role: 'assistant', name: 'B', message: 'answer', floor: 1, swipe: 0 },
    ] };
  startHelper(snapshot, { variables: { global: { theme: 'dark' }, message: { 3: { mood: 'calm' } } },
    character: { description: 'd' }, preset: { name: 'P', prompts: [] },
    books: [{ name: 'one', entries: [{ uid: 7, enabled: true, keys: ['A'], content: 'test', comment: 'first' }] }], ...extra },
  [{ id: 's', name: 'S' }]);
  const receive = (data: any) => handlers.get('message')({ data, source: shell });
  const sent = () => shell.postMessage.mock.calls.map(c => c[0]);
  const rpcs = () => sent().filter(m => m.action === 'rpc').map(m => m.payload);
  const answer = (id: number, result?: unknown, error?: string) => receive({ type: 'ts:rpc-result', payload: { id, result, error } });
  return { child, api: child.TavernHelper, shell, receive, sent, rpcs, answer, snapshot };
}

it('refuses generation until the story allows it, then runs it as a request the reader answers once', async () => {
  const off = opened({});
  await expect(off.api.generate({ user_input: 'hi' })).rejects.toThrow(/允许脚本发起生成/);
  expect(off.rpcs()).toEqual([]);
  const { api, rpcs, answer, receive } = opened({ generate: true });
  const ended = vi.fn();
  api.eventOn('js_generation_ended', ended);
  api.injectPrompts([{ id: 'x', role: 'system', position: 'in_chat', depth: 1, content: '提示 {{char}}' }]);
  const text = api.generate({ user_input: 'hi', generation_id: 'g1', injects: [{ role: 'user', content: '末尾', depth: 0 }] });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0]).toEqual({ id: 1, method: 'request', params: { input: 'hi' } });
  answer(1, { parts: [{ role: 'system', content: 'head' }, { role: 'user', content: 'hi' }] });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(2));
  expect(rpcs()[1]).toEqual({ id: 2, method: 'generate', params: { request: 'g1', messages: [
    { role: 'system', content: 'head' }, { role: 'system', content: '提示 B' }, { role: 'user', content: 'hi' }, { role: 'user', content: '末尾' }] } });
  answer(2, { key: 'k' });
  receive({ type: 'ts:gen-result', payload: { request: 'other', text: 'no' } });
  receive({ type: 'ts:gen-result', payload: { request: 'g1', text: '回答' } });
  await expect(text).resolves.toBe('回答');
  expect(ended).toHaveBeenCalledWith('回答', 'g1');
  const failed = api.generateRaw({ ordered_prompts: ['chat_history', { role: 'user', content: '总结' }], max_chat_history: 1, generation_id: 'g2' });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(3));
  expect(rpcs()[2].params.messages).toEqual([{ role: 'assistant', content: 'answer' }, { role: 'system', content: '提示 B' }, { role: 'user', content: '总结' }]);
  receive({ type: 'ts:gen-result', payload: { request: 'g2', error: '生成已停止。' } });
  await expect(failed).rejects.toThrow('生成已停止。');
});

it('lets the model call registered tools through the text protocol, only with that switch on', async () => {
  const { child, api, rpcs, answer, receive } = opened({ generate: true, toolCalls: true });
  const action = vi.fn(async ({ city }: any) => `${city} 晴`);
  expect(child.SillyTavern.canPerformToolCalls()).toBe(true);
  child.SillyTavern.registerFunctionTool({ name: 'weather', description: '查天气', parameters: { type: 'object' }, action });
  const text = api.generateRaw({ ordered_prompts: [{ role: 'user', content: '天气？' }], generation_id: 't' });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0].params.messages.at(-1).content).toContain('<tool_call name="工具名">');
  answer(1, { key: 'a' });
  receive({ type: 'ts:gen-result', payload: { request: 't', text: '<tool_call name="weather">{"city":"上海"}</tool_call>' } });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(2));
  expect(action).toHaveBeenCalledWith({ city: '上海' });
  expect(rpcs()[1].params.request).toBe('t.1');
  expect(rpcs()[1].params.messages.slice(-3, -1)).toEqual([
    { role: 'assistant', content: '<tool_call name="weather">{"city":"上海"}</tool_call>' },
    { role: 'user', content: '【工具 weather 的结果】\n上海 晴' }]);
  answer(2, { key: 'b' });
  receive({ type: 'ts:gen-result', payload: { request: 't.1', text: '上海今天晴。' } });
  await expect(text).resolves.toBe('上海今天晴。');
  expect(opened({ generate: true }).child.SillyTavern.canPerformToolCalls()).toBe(false);
});

it('runs the request hooks on the real request and answers the reader with the rewritten messages', async () => {
  const { api, receive, rpcs } = opened({ requestHook: true });
  api.eventOn('chat_completion_prompt_ready', (data: any) => { data.chat.push({ role: 'system', content: '追加' }); });
  api.injectPrompts([{ id: 'deep', role: 'user', position: 'in_chat', depth: 2, content: '深处' }], { once: true });
  receive({ type: 'ts:call', payload: { id: 9, method: 'hookRequest', params: { parts: [
    { role: 'system', content: 'a' }, { role: 'user', content: 'b' }] } } });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0]).toEqual({ id: 0, method: 'callResult', params: { id: 9, result: [
    { role: 'system', content: 'a' }, { role: 'user', content: '深处' }, { role: 'user', content: 'b' }, { role: 'system', content: '追加' }] } });
  receive({ type: 'ts:call', payload: { id: 10, method: 'nope', params: {} } });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(2));
  expect(rpcs()[1].params).toMatchObject({ id: 10, error: expect.any(String) });
});

it('saves library scopes as they change, chat and message scopes only with direct writes, and reads saved JSON back', async () => {
  vi.useFakeTimers();
  const { api, child, rpcs, receive } = opened({});
  expect(api.getVariables({ type: 'global' })).toEqual({ theme: 'dark' });
  expect(api.getVariables({ type: 'chat' })).toEqual({ weather: 'rain', bag: ['key'] });
  expect(api.getVariables({ type: 'message', message_id: 3 })).toEqual({ mood: 'calm' });
  api.insertOrAssignVariables({ n: 1 }, { type: 'global' });
  api.insertOrAssignVariables({ n: 2 }, { type: 'global' });
  child.__tsScope(0).replaceVariables({ x: 1 }, { type: 'script' });
  api.replaceVariables({ met: true }, { type: 'character' });
  api.replaceVariables({ weather: 'sun' }, { type: 'chat' });
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs().map(r => r.params)).toEqual([
    { scope: 'global', value: { theme: 'dark', n: 2 } },
    { scope: 'script', scopeId: 's', value: { x: 1 } },
    { scope: 'character', scopeId: 'card', value: { met: true } }]);
  receive({ type: 'ts:vars', payload: { key: 'global', value: { theme: 'light' } } });
  receive({ type: 'ts:vars', payload: { key: 'message:4', value: { note: 'n' } } });
  expect(api.getVariables({ type: 'global' })).toEqual({ theme: 'light' });
  expect(api.getVariables({ type: 'message', message_id: 4 })).toEqual({ note: 'n', stat_data: { score: 42 } });

  const direct = opened({ directWrite: true });
  direct.api.replaceVariables({ weather: 'sun', list: [1] }, { type: 'chat' });
  direct.api.updateVariablesWith((v: any) => ({ ...v, stat_data: { score: 1 } }), { type: 'message' });
  await vi.advanceTimersByTimeAsync(300);
  expect(direct.rpcs().map(r => r.params)).toEqual([
    { scope: 'chat', value: { weather: 'sun', list: [1] } },
    { scope: 'message', messageId: 4, value: { stat_data: { score: 1 } } }]);
});

it('turns message, worldbook and preset calls into reader requests and keeps the written books readable', async () => {
  const { api, rpcs, answer } = opened({ directWrite: true });
  const done = async (n: number, call: Promise<unknown>) => {
    await vi.waitFor(() => expect(rpcs()).toHaveLength(n));
    answer(n, true);
    return call;
  };
  await done(1, api.setChatMessages([{ message_id: 4, message: '新', swipes: ['新', '旧'], swipe_id: 0 }]));
  expect(rpcs()[0].params).toEqual({ change: { op: 'set', id: 4, message: '新', swipes: ['新', '旧'] } });
  await expect(api.setChatMessages([{ message_id: 0, message: 'x' }])).rejects.toThrow(/开场白/);
  await done(2, api.createChatMessages([{ role: 'user', message: '你好' }, { role: 'assistant', message: '嗯' }], { insert_before: 3 }));
  expect(rpcs()[1].params).toEqual({ change: { op: 'create', before: 3, messages: [{ role: 'user', message: '你好' }, { role: 'assistant', message: '嗯' }] } });
  await done(3, api.deleteChatMessages([-1, 3]));
  expect(rpcs()[2].params).toEqual({ change: { op: 'delete', ids: [4, 3] } });
  const added = done(4, api.createWorldbookEntries('one', [{ name: 'new', content: 'c', strategy: { type: 'constant', keys: [] } }]));
  const result: any = await added;
  expect(result.new_entries[0]).toMatchObject({ uid: 8, name: 'new', enabled: true });
  expect(rpcs()[3].params).toMatchObject({ op: 'replace', name: 'one' });
  expect(rpcs()[3].params.entries.map((e: any) => e.uid)).toEqual([7, 8]);
  expect((await api.getWorldbook('one')).map((e: any) => e.name)).toEqual(['first', 'new']);
  await done(5, api.deleteWorldbook('one'));
  await expect(api.getWorldbook('one')).rejects.toThrow();
  expect(api.getWorldbookNames()).toEqual([]);
  await done(6, api.replacePreset('in_use', { prompts: [{ id: 'main', content: 'x' }] }));
  expect(api.getPreset('in_use')).toEqual({ prompts: [{ id: 'main', content: 'x' }] });
});

it('shares emitted events and globals with the other frames, calling a remote global by proxy', async () => {
  const { api, rpcs, receive, child, answer } = opened({});
  const seen = vi.fn();
  api.eventOn('custom', seen);
  await api.eventEmit('custom', { a: 1 });
  expect(rpcs()[0]).toEqual({ id: 0, method: 'emit', params: { name: 'custom', args: [{ a: 1 }] } });
  receive({ type: 'ts:event', payload: { name: 'custom', args: ['from plate'] } });
  await vi.waitFor(() => expect(seen).toHaveBeenLastCalledWith('from plate'));
  expect(rpcs()).toHaveLength(1);
  api.initializeGlobal('Local', { ok: true });
  expect(rpcs()[1]).toEqual({ id: 0, method: 'global', params: { name: 'Local' } });
  const waiting = api.waitGlobalInitialized('Remote');
  await vi.waitFor(() => expect(rpcs()[2]).toMatchObject({ method: 'globalReady', params: { name: 'Remote' } }));
  receive({ type: 'ts:event', payload: { global: 'Remote' } });
  const proxy: any = await waiting;
  const value = proxy.store.get('k');
  await vi.waitFor(() => expect(rpcs()[3]).toMatchObject({ method: 'resident', params: { name: 'Remote', path: ['store', 'get'], args: ['k'] } }));
  answer(rpcs()[3].id, 'v');
  await expect(value).resolves.toBe('v');
  child.Shared = { add: (a: number, b: number) => a + b };
  receive({ type: 'ts:call', payload: { id: 3, method: 'global', params: { name: 'Shared', path: ['add'], args: [2, 3] } } });
  await vi.waitFor(() => expect(rpcs().at(-1)).toEqual({ id: 0, method: 'callResult', params: { id: 3, result: 5 } }));
});
