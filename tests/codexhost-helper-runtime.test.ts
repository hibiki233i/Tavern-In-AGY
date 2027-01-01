import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

function opened(access: Record<string, unknown>, extra: Record<string, unknown> = {}, rows?: Record<string, unknown>[]) {
  const shell = { postMessage: vi.fn() };
  const child: any = { parent: shell, TavernBridge: { setInput: vi.fn(), triggerSlash: vi.fn() } };
  const handlers = new Map();
  vi.stubGlobal('addEventListener', (name: string, fn: unknown) => handlers.set(name, fn));
  vi.stubGlobal('window', child);
  vi.stubGlobal('document', { getElementById: () => null });
  const snapshot = { revision: 2, storyId: 'story', cardId: 'card', userName: 'A', charName: 'B', floorIndex: 1,
    statData: { score: 42 }, chatVariables: { weather: 'rain', bag: '["key"]' }, jsonKeys: ['bag'], presetName: 'P',
    helperAccess: access,
    messages: rows ?? [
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
  api.eventOn('generate_after_data', (request: any) => {
    request.prompt = request.prompt.map((part: any) => part.content === 'b' ? { ...part, content: '改写' } : part);
  });
  api.injectPrompts([{ id: 'deep', role: 'user', position: 'in_chat', depth: 2, content: '深处' }], { once: true });
  receive({ type: 'ts:call', payload: { id: 9, method: 'hookRequest', params: { parts: [
    { role: 'system', content: 'a' }, { role: 'user', content: 'b' }] } } });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0]).toEqual({ id: 0, method: 'callResult', params: { id: 9, result: [
    { role: 'system', content: 'a' }, { role: 'user', content: '深处' }, { role: 'user', content: '改写' }, { role: 'system', content: '追加' }] } });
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
  expect(rpcs()[3].params).toMatchObject({ op: 'append', name: 'one' });
  expect(rpcs()[3].params.entries.map((e: any) => e.uid)).toEqual([8]);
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

it('sends chat, global, regex, character, persona, script and import writes to the reader and keeps them readable', async () => {
  const { api, rpcs, answer } = opened({ directWrite: true }, {
    lore: { chat: null, global: ['g'], all: ['one', 'g'], recursive: true, wholeWords: false },
    personas: [{ id: 'p1', name: 'A', description: 'me', isDefault: true }, { id: 'p2', name: 'C' }],
    presetNames: ['P', 'Q'], regex: { global: [], preset: [], character: [] },
    scriptTrees: { global: [{ id: 'x', name: 'X', content: 'c', enabled: true, button: { enabled: true, buttons: [] } }], preset: [], character: [] },
  });
  const done = async (n: number, call: Promise<unknown>, result: unknown = true) => {
    await vi.waitFor(() => expect(rpcs()).toHaveLength(n));
    answer(n, result);
    return call;
  };
  expect(api.getChatWorldbookName('current')).toBeNull();
  expect(api.getGlobalWorldbookNames()).toEqual(['g']);
  expect(api.getLorebookSettings()).toMatchObject({ selected_global_lorebooks: ['g'], recursive: true, match_whole_words: false });
  expect(await done(1, api.getOrCreateChatWorldbook('current'), { name: 'B 聊天' })).toBe('B 聊天');
  expect(rpcs()[0]).toMatchObject({ method: 'library', params: { op: 'chatBook', create: true } });
  expect(await api.getOrCreateChatWorldbook('current')).toBe('B 聊天');
  expect(rpcs()).toHaveLength(1);
  expect(api.getChatWorldbookName('current')).toBe('B 聊天');
  await done(2, api.rebindGlobalWorldbooks(['one']));
  expect(api.getGlobalWorldbookNames()).toEqual(['one']);
  const regex = { script_name: 'r', find_regex: 'a', replace_string: 'b', enabled: true };
  await done(3, api.replaceTavernRegexes([regex], { type: 'global' }));
  expect(rpcs()[2].params).toEqual({ op: 'regex', type: 'global', regexes: [regex] });
  expect(api.getTavernRegexes({ type: 'global' })).toEqual([regex]);
  await done(4, api.replaceCharacter('current', { description: '新' }));
  expect(rpcs()[3].params).toEqual({ op: 'character', patch: { description: '新' } });
  await expect(api.replaceCharacter('别人', {})).rejects.toThrow(/当前角色/);
  await expect(api.deleteCharacter('current')).rejects.toThrow(/周目/);
  expect(api.getPersonaNames()).toEqual(['A', 'C']);
  expect(api.getPersona('p2')).toMatchObject({ avatar_id: 'p2', name: 'C' });
  // Another persona's description is not in the bundle, so an update that only renames leaves it alone.
  await done(5, api.updatePersonaWith('p2', (p: any) => ({ ...p, name: 'C2' })));
  expect(rpcs()[4].params).toEqual({ op: 'persona', personaId: 'p2', name: 'C2' });
  await done(6, api.deletePersona('p2'));
  expect(rpcs()[5].params).toMatchObject({ op: 'persona', remove: true, personaId: 'p2' });
  expect(api.getScriptTrees({ type: 'global' })[0]).toMatchObject({ type: 'script', id: 'x', name: 'X', enabled: true });
  const trees = [{ type: 'script', name: 'Y', content: 'y', enabled: false }];
  await done(7, api.replaceScriptTrees(trees, { type: 'global' }));
  expect(api.getScriptTrees({ type: 'global' })).toEqual(trees);
  await done(8, api.importRawWorldbook('w.json', '{}'));
  expect(rpcs()[7].params).toEqual({ op: 'import', kind: 'worldbook', name: 'w.json', content: '{}' });
  await done(9, api.renamePreset('P', 'R'));
  expect(rpcs()[8]).toMatchObject({ method: 'preset', params: { op: 'rename', name: 'P', newName: 'R' } });
  expect(api.getPresetNames()).toEqual(['P', 'Q']);
  expect(api.getLoadedPresetName()).toBe('R');
  expect(api.getPreset('R')).toEqual(api.getPreset('in_use'));
  expect(() => api.getPreset('P')).toThrow(/没有加载/);
  const rotated = api.rotateChatMessages(3, 4, 5);
  await done(10, rotated);
  expect(rpcs()[9].params).toEqual({ change: { op: 'rotate', begin: 3, middle: 4, end: 5 } });
  expect(rpcs()).toHaveLength(10);
  await expect(api.rotateChatMessages(0, 3, 5)).rejects.toThrow(/开场白/);
});

it('applies macro-likes and variable schemas, plays audio in the frame, and renders EJS through the reader', async () => {
  class FakeAudio { src = ''; paused = true; muted = false; volume = 1; currentTime = 0; duration = 0;
    listeners: Record<string, () => void> = {};
    addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; } }
  vi.stubGlobal('Audio', FakeAudio);
  const { api, child, rpcs, answer } = opened({ directWrite: true });
  const { unregister } = api.registerMacroLike(/<<(\w+)>>/, (_: unknown, __: string, word: string) => word.toUpperCase());
  expect(api.substitudeMacros('{{user}} <<hi>> <<yo>>')).toBe('A HI YO');
  unregister();
  expect(api.substitudeMacros('<<hi>>')).toBe('<<hi>>');
  api.registerVariableSchema(child.z.object({ hp: child.z.number() }), { type: 'global' });
  expect(() => api.replaceVariables({ hp: 'x' }, { type: 'global' })).toThrow(/结构/);
  api.replaceVariables({ hp: 3 }, { type: 'global' });
  expect(api.getVariables({ type: 'global' })).toEqual({ hp: 3 });
  api.playAudio('bgm', { url: 'data:audio/mp3;base64,AA' });
  expect(api.getAudioList('bgm').map((x: any) => x.url)).toEqual(['data:audio/mp3;base64,AA']);
  expect(api.getCurrentAudio('bgm')).toMatchObject({ src: 'data:audio/mp3;base64,AA', playing: true });
  api.pauseAudio('bgm');
  expect(api.getCurrentAudio('bgm').playing).toBe(false);
  api.setAudioSettings('bgm', { volume: 20, mode: 'shuffle' });
  expect(api.getAudioSettings('bgm')).toMatchObject({ volume: 20, mode: 'shuffle', enabled: true });
  expect(() => api.playAudio('voice', { url: 'x' })).toThrow(/bgm/);
  expect(api.formatAsDisplayedMessage('**粗** <b>', { message_id: 4 })).toBe('<strong>粗</strong> &lt;b&gt;');
  expect(api.builtin_prompt_default_order).toContain('chat_history');
  expect(child.default_preset.prompts.map((p: any) => p.id)).toContain('chatHistory');
  const rendered = child.EjsTemplate.evaltemplate('<%= 1 %>', { a: 1 });
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0]).toMatchObject({ method: 'ejs', params: { template: '<%= 1 %>', context: { a: 1 } } });
  answer(1, { text: '1' });
  expect(await rendered).toBe('1');
});

it('keeps the actual swipe index and refuses to replace drafts from a partial display snapshot', async () => {
  const { api, snapshot, receive, rpcs, answer } = opened({ directWrite: true });
  const next = structuredClone(snapshot);
  Object.assign(next.messages[2], { swipe: 1, swipeCount: 3 });
  receive({ type: 'tavern:statSync', payload: next });
  const rows = api.getChatMessages(-1, { include_swipes: true });
  expect(rows[0]).toMatchObject({ swipe_id: 1, swipes_partial: true, swipes: [null, 'answer', null] });
  await api.setChatMessages(structuredClone(rows));
  rows[0].swipes[1] = 'edited';
  await expect(api.setChatMessages(rows)).rejects.toThrow(/部分/);
  expect(rpcs()).toEqual([]);
  const change = api.setChatMessages([{ message_id: 4, swipe_id: 0 }]);
  expect(rpcs()[0].params.change).toEqual({ op: 'set', id: 4, swipeId: 0 });
  answer(1, true);
  await change;
});

it('appends blindly without treating a reused chat worldbook as readable or empty', async () => {
  const { api, rpcs, answer } = opened({}, { character: undefined, books: [] });
  const book = api.getOrCreateChatWorldbook();
  answer(1, { name: 'chat', created: false });
  const name = await book;
  await expect(api.getWorldbook(name)).rejects.toThrow();
  const request = api.createWorldbookEntries(name, [{ content: 'added' }]);
  expect(rpcs()[1].params).toMatchObject({ op: 'append', name, entries: [{ content: 'added' }] });
  answer(2, { uids: ['assigned'] });
  expect(await request).toMatchObject({ worldbook: null, new_entries: [{ uid: 'assigned' }] });
  await expect(api.getWorldbook(name)).rejects.toThrow();
  await expect(api.deleteWorldbookEntries(name, () => true)).rejects.toThrow();
  await expect(api.replaceWorldbook(name, [])).rejects.toThrow(/整本覆盖/);
  expect(rpcs()).toHaveLength(2);
});

it('serializes debounced variable reviews, advances only acknowledged revisions and never includes MVU', async () => {
  vi.useFakeTimers();
  const { api, answer, rpcs } = opened({});
  const message = { type: 'message', message_id: 4 };
  api.replaceVariables({ n: 1 }, message);
  api.replaceVariables({ n: 2, stat_data: { score: -1 } }, message);
  api.replaceVariables({ p: [1] }, { type: 'preset' });
  api.replaceVariables({ n: 3 }, { type: 'message', message_id: 3 });
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toHaveLength(1);
  expect(rpcs()[0].params).toEqual({ scope: 'message', messageId: 4, value: { n: 2 }, revision: 2 });
  answer(1, { revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(rpcs()[1].params).toEqual({ scope: 'preset', value: { p: [1] }, revision: 3 });
  answer(2, undefined, '拒绝');
  await vi.advanceTimersByTimeAsync(0);
  expect(rpcs()[2].params).toMatchObject({ messageId: 3, revision: 3 });
  api.replaceVariables({ p: 2 }, { type: 'preset' });
  await vi.advanceTimersByTimeAsync(130001);
  expect(rpcs()[3].params).toMatchObject({ scope: 'preset', value: { p: 2 } });
  answer(4, true);
  await vi.advanceTimersByTimeAsync(200000);
  expect(rpcs()).toHaveLength(4);
});

it('keeps the pending snapshot fixed and reviews deletion of the last ordinary key separately from MVU', async () => {
  vi.useFakeTimers();
  const { api, answer, rpcs } = opened({});
  const latest = { type: 'message' };
  api.replaceVariables({ stat_data: { score: 5 } }, latest);
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toEqual([]);
  api.insertVariables({ flag: true }, latest);
  await vi.advanceTimersByTimeAsync(300);
  api.deleteVariable('flag', latest);
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs().map(r => r.params.value)).toEqual([{ flag: true }]);
  answer(1, { revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(rpcs()[1].params).toEqual({ scope: 'message', messageId: 4, value: {}, revision: 3 });
  answer(2, { revision: 4 });
});

it('reads restored chat types after restart and invalidates a local draft on a marker-only sync', async () => {
  const { Studio } = await import('../src/codexhost/backend.js');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'helper-types-'));
  try {
    const studio = new Studio(dir);
    const card = studio.create({ json: '{"name":"渡口","first_mes":"开场"}' });
    const source = studio.importChat({ ...card, jsonl: '{"mes":"第一楼"}' }).story;
    const enable = ({ id, revision }: typeof card | typeof source) =>
      studio.configure({ id, revision, richDisplayEnabled: true, richBridgeEnabled: true });
    const values = { n: 3, flag: false, arr: [1], obj: { a: true }, literal: '3', text: '{"a":true}' };
    studio.helperStore({ ...enable(source), scope: 'chat', reviewed: true, value: values });
    const json = studio.exportStory(source).json;
    studio.helperStore({ ...enable(card), scope: 'chat', reviewed: true, value: { literal: 3, unrelated: true } });
    const target = studio.get(card);
    const restored = studio.importArchive({ ...target, json }).story;
    const legacy = studio.importArchive({ ...target, json: JSON.stringify({ ...JSON.parse(json), helperJsonKeys: undefined }) }).story;
    const fresh = new Studio(dir);
    const { api, snapshot, receive } = opened({});
    const sync = (story: typeof restored) => {
      const view = fresh.view(fresh.get(story));
      receive({ type: 'tavern:statSync', payload: { ...snapshot, chatVariables: view.chatVariables, jsonKeys: view.helperJsonKeys ?? [] } });
      return api.getVariables({ type: 'chat' });
    };
    expect(sync(restored)).toEqual(values);
    api.replaceVariables({ stale: true }, { type: 'chat' });
    expect(sync(legacy)).toEqual(JSON.parse(json).chatVariables);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('resolves exact persona IDs before names and refuses ambiguous name writes', async () => {
  const stale = '00000000-0000-4000-8000-000000000001';
  const { api, rpcs, answer } = opened({}, { personas: [
    { id: 'p4', name: stale },
    { id: 'p1', name: 'p2' }, { id: 'p2', name: '客' }, { id: 'p3', name: '客' },
  ] });
  expect(api.getPersona('p2').avatar_id).toBe('p2');
  expect(() => api.getPersona('客')).toThrow(/同名/);
  await expect(api.deletePersona('客')).rejects.toThrow(/同名/);
  await expect(api.deletePersona(stale)).rejects.toThrow(/不存在/);
  await expect(api.deletePersona(null)).rejects.toThrow(/不存在/);
  await expect(api.createOrReplacePersona(' 客 ', {})).rejects.toThrow(/同名/);
  await expect(api.replacePersona('gone', { name: '客' })).rejects.toThrow(/不存在/);
  expect(rpcs()).toEqual([]);
  const removed = api.deletePersona('p2');
  expect(rpcs()[0].params).toEqual({ op: 'persona', remove: true, personaId: 'p2' });
  answer(1, true);
  await removed;
  const created = api.createPersona('新客');
  expect(rpcs()[1].params).toEqual({ op: 'persona', name: '新客', createOnly: true });
  answer(2, true);
  await created;
});

it('checks the actual helper cache against the reader snapshot across two playthroughs', async () => {
  const { Studio } = await import('../src/codexhost/backend.js');
  const { resourceWrite, frameFields } = await import('../src/codexhost/page.mjs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'helper-shared-'));
  try {
    const studio = new Studio(dir);
    const book = studio.importLorebook({ name: 'one', json: '{"entries":[{"uid":7,"content":"original","keys":["k"]}]}' });
    const a = studio.configure({ ...studio.create({ json: '{"name":"A","first_mes":"hi"}' }), lorebookIds: [book.id],
      richDisplayEnabled: true, richBridgeEnabled: true, helperAccess: { directWrite: true } });
    const b = studio.branch({ ...a, fromFloor: 0 }).story;
    function mount(ref: { id: string }) {
      const s = studio.get(ref);
      const chunk = studio.helperChunk({ ...s, key: studio.view(s).helperKey!, expanded: true, offset: 0 });
      const { versions, ...resources } = JSON.parse(Buffer.from(chunk.data, 'base64').toString());
      const slot = { versions: new Map(Object.entries(versions)) };
      const { api, shell, answer } = opened({ directWrite: true }, resources);
      shell.postMessage.mockImplementation(async ({ action, payload }) => {
        if (action !== 'rpc') return;
        const { id, method, params } = payload;
        try {
          const write = resourceWrite(slot, method, params);
          const result: any = await studio.helperWorldbook({ ...studio.get(ref), ...frameFields(params), baseline: write.baseline });
          write.accept?.(result);
          answer(id, params.op === 'append' ? { uids: result.uids } : true);
        } catch (error) { answer(id, undefined, String(error)); }
      });
      return api;
    }
    const first = mount(a), second = mount(b);
    await second.createWorldbookEntries('one', [{ content: 'added' }]);
    const edit = (rows: any[]) => rows.map((e, i) => i ? e : { ...e, content: 'edited' });
    for (const attempt of [
      () => first.updateWorldbookWith('one', edit),
      () => first.deleteWorldbookEntries('one', () => true),
      () => first.setLorebookEntries('one', [{ uid: 7, content: 'lost' }]),
      () => first.updateLorebookEntriesWith('one', edit),
      () => first.deleteLorebookEntries('one', [7]),
      () => first.replaceWorldbook('one', []),
      () => first.deleteWorldbook('one'),
      () => first.createWorldbookEntries('one', [{ content: 'late' }]),
    ]) await expect(attempt()).rejects.toThrow(/重读/);
    await second.updateWorldbookWith('one', edit);
    await second.setLorebookEntries('one', [{ uid: 7, content: 'final' }]);
    expect(studio.getLorebook(book).entries.map(e => e.content)).toEqual(['final', 'added']);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const pending = second.updateWorldbookWith('one', async (rows: any[]) => { await wait; return rows; });
    await second.createWorldbookEntries('one', [{ content: 'third' }]);
    release();
    await expect(pending).rejects.toThrow(/重新读取/);
    expect(studio.getLorebook(book).entries).toHaveLength(3);
    const fresh = mount(a);
    await fresh.deleteWorldbookEntries('one', (e: any) => e.content === 'third');
    expect(studio.getLorebook(book).entries).toHaveLength(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('cancels both direct and reviewed positional drafts on reorder, rollback or replacement', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const directWrite of [true, false]) {
      const { api, receive, rpcs, snapshot } = opened({ directWrite });
      const edit = () => api.replaceVariables({ note: 'draft' }, { type: 'message', message_id: 3 });
      edit();
      const messages = snapshot.messages.map(m => ({ ...m, message: 'changed' + m.message_id }));
      receive({ type: 'tavern:statSync', payload: { ...snapshot, revision: 3, messages } });
      await vi.advanceTimersByTimeAsync(250);
      edit();
      receive({ type: 'ts:vars', payload: { key: 'message:3', value: { note: 'other' } } });
      await vi.advanceTimersByTimeAsync(250);
      edit();
      receive({ type: 'tavern:statSync', payload: { ...snapshot, revision: 4, messages: messages.slice(0, 1) } });
      await vi.advanceTimersByTimeAsync(250);
      expect(rpcs()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/已取消/));
    }
  } finally { warn.mockRestore(); }
});

it('keeps the edit revision through direct debounce even for identical message text', async () => {
  vi.useFakeTimers();
  const { api, receive, snapshot, rpcs, answer } = opened({ directWrite: true });
  api.replaceVariables({ n: 1 }, { type: 'message', message_id: 3 });
  receive({ type: 'tavern:statSync', payload: { ...snapshot, revision: 3 } });
  await vi.advanceTimersByTimeAsync(201);
  expect(rpcs()[0]).toMatchObject({ sourceRevision: 2, params: { messageId: 3, value: { n: 1 } } });
  answer(1, true);
});

it('rejects an async message updater that resumes after an identical-text rotation', async () => {
  vi.useFakeTimers();
  const { api, receive, rpcs } = opened({ directWrite: true });
  const edit = api.updateVariablesWith(async () => ({ n: 9 }), { type: 'message', message_id: 4 });
  receive({ type: 'ts:vars', payload: { resetMessages: true } });
  await expect(edit).rejects.toThrow(/已更新/);
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toEqual([]);
});

it('diagnoses MVU module failures without showing signed paths or granting extra network access', () => {
  const error = new TypeError('Failed to fetch dynamically imported module: https://testingcf.jsdelivr.net/gh/example/bundle.js?key=PRIVATE');
  const explain = (network:boolean, networkHosts:string[]) => opened({openHttps:false,network,networkHosts}).child.__tsErrorText(error);
  expect(opened({network:false}).child.__tsErrorText(error)).toContain('依赖模块');
  expect(explain(false,[])).toMatch(/testingcf\.jsdelivr\.net.*联网开关未开启/);
  expect(explain(true,['cdn.jsdelivr.net'])).toContain('不在酒馆助手允许的网址中');
  for (const host of ['testingcf.jsdelivr.net','*.jsdelivr.net']) {
    const text = explain(true,[host]);
    expect(text).toContain('依赖模块');
    expect(text).not.toMatch(/bundle|PRIVATE|example/);
  }
});

it('supports MVU saveChat as an unbound callback and flushes direct variable writes only once', async () => {
  vi.useFakeTimers();
  const { api, child, answer, rpcs } = opened({ directWrite: true });
  const { saveChat } = child.SillyTavern;
  const saved = vi.fn();
  api.replaceVariables({ n: 7 }, { type: 'chat' });
  const first = saveChat().then(saved);
  const second = saveChat().then(saved);
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toHaveLength(1);
  expect(rpcs()[0].params).toMatchObject({ scope: 'chat', value: { n: 7 } });
  expect(saved).not.toHaveBeenCalled();
  answer(1, { revision: 3 });
  await Promise.all([first, second]);
  expect(saved).toHaveBeenCalledTimes(2);
});

it('waits for message review and propagates rejection without persisting snapshots or MVU state', async () => {
  vi.useFakeTimers();
  const { api, child, answer, rpcs } = opened({});
  const { saveChat } = child.SillyTavern;
  child.SillyTavern.chat[0].mes = 'ignore raw edits';
  api.replaceVariables({ local: true }, { type: 'chat' });
  api.replaceVariables({ stat_data: { score: 0 } }, { type: 'message' });
  await saveChat();
  expect(rpcs()).toEqual([]);
  api.replaceVariables({ n: 2, stat_data: { score: 1 } }, { type: 'message' });
  api.replaceVariables({ n: 3 }, { type: 'message', message_id: 3 });
  const saved = saveChat();
  expect(rpcs()).toHaveLength(1);
  expect(rpcs()[0].params).toEqual({ scope: 'message', messageId: 4, value: { n: 2 }, revision: 2 });
  answer(1, { revision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(rpcs()[1].params).toMatchObject({ messageId: 3, revision: 3 });
  answer(2, undefined, '拒绝');
  await expect(saved).rejects.toThrow(/拒绝/);
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toHaveLength(2);
});

it('rejects a waiting saveChat when the message snapshot becomes stale', async () => {
  vi.useFakeTimers();
  const { api, child, answer, rpcs, receive } = opened({});
  api.replaceVariables({ n: 1 }, { type: 'message' });
  api.replaceVariables({ n: 2 }, { type: 'message', message_id: 3 });
  const saved = child.SillyTavern.saveChat();
  receive({ type: 'ts:vars', payload: { resetMessages: true } });
  await expect(saved).rejects.toThrow(/取消/);
  answer(1, { revision: 3 });
  await vi.advanceTimersByTimeAsync(300);
  expect(rpcs()).toHaveLength(1);
});

it('runs slash commands through the helper APIs and reads other playthroughs only after the read grant', async () => {
  const { api, child } = opened({ directWrite: true });
  expect(await api.triggerSlash('/getvar weather | /pass 天气：{{pipe}}')).toBe('天气：rain');
  expect(await api.triggerSlash('/getvar key=bag index=0')).toBe('key');
  expect(await api.triggerSlash('/messages names=off 3-4')).toBe('question\n\nanswer');
  await api.triggerSlash('/setinput 草稿');
  expect(child.TavernBridge.setInput).toHaveBeenCalledWith('草稿');
  await api.triggerSlash('/setvar key=hp 3');
  expect(api.getVariables({ type: 'chat' })).toMatchObject({ weather: 'rain', hp: 3 });
  await expect(api.triggerSlash('/trigger')).rejects.toThrow(/书房/);
  expect(api.getScriptWorldbookName()).toBeNull();
  const denied = opened({}, { character: undefined });
  await expect(denied.api.getChatHistoryBrief()).rejects.toThrow(/允许读取/);
  expect(denied.rpcs()).toEqual([]);
  const granted = opened({});
  const brief = granted.api.getChatHistoryBrief();
  await vi.waitFor(() => expect(granted.rpcs()).toHaveLength(1));
  expect(granted.rpcs()[0]).toMatchObject({ method: 'chatHistory', params: { op: 'brief', name: 'current' } });
  granted.answer(1, [{ file_name: '周目 1', file_id: 'p1' }]);
  expect(await brief).toEqual([{ file_name: '周目 1', file_id: 'p1' }]);
  const detail = granted.api.getChatHistoryDetail([{ file_name: '周目 1', file_id: 'p1' }, '周目 2']);
  await vi.waitFor(() => expect(granted.rpcs()).toHaveLength(2));
  expect(granted.rpcs()[1].params).toEqual({ op: 'detail', files: ['p1', '周目 2'] });
  granted.answer(2, { '周目 1': [] });
  expect(await detail).toEqual({ '周目 1': [] });
  expect(await granted.api.getChatHistoryDetail([], true)).toBeNull();
});

const hiddenRows = [
  { message_id: 0, role: 'assistant', name: 'B', message: 'opening', floor: 0 },
  { message_id: 1, role: 'user', name: 'A', message: 'kept question', floor: 1 },
  { message_id: 2, role: 'assistant', name: 'B', message: 'kept answer', floor: 1 },
  { message_id: 3, role: 'user', name: 'A', message: 'secret question', floor: 2, hidden: true },
  { message_id: 4, role: 'assistant', name: 'B', message: 'secret answer', floor: 2, hidden: true },
];

it('reports hidden floors to scripts and keeps them out of what is built for a model', async () => {
  const { api, child, rpcs } = opened({ generate: true }, {}, hiddenRows);
  expect(api.getChatMessages().map((m: any) => m.is_hidden)).toEqual([false, false, false, true, true]);
  expect(api.getChatMessages('0-4', { hide_state: 'all' })).toHaveLength(5);
  expect(api.getChatMessages('0-4', { hide_state: 'hidden' }).map((m: any) => m.message_id)).toEqual([3, 4]);
  expect(api.getChatMessages('0-4', { hide_state: 'unhidden' }).map((m: any) => m.message_id)).toEqual([0, 1, 2]);
  expect(child.SillyTavern.getContext().chat.map((m: any) => m.is_system)).toEqual([false, false, false, true, true]);
  // Message ids still count every message.
  expect(await api.triggerSlash('/pass {{lastMessageId}}|{{lastMessage}}|{{lastUserMessage}}'.replaceAll('|', ' / ')))
    .toBe('4 / kept answer / kept question');
  expect(await api.triggerSlash('/messages names=off')).toBe('opening\n\nkept question\n\nkept answer');
  api.generateRaw({ ordered_prompts: ['chat_history', { role: 'user', content: '{{lastCharMessage}}' }],
    max_chat_history: 2, generation_id: 'g' }).catch(() => {});
  await vi.waitFor(() => expect(rpcs()).toHaveLength(1));
  expect(rpcs()[0].params.messages).toEqual([{ role: 'user', content: 'kept question' },
    { role: 'assistant', content: 'kept answer' }, { role: 'user', content: 'kept answer' }]);
});

it('refuses a script write that would change whether a floor is hidden, instead of reporting success', async () => {
  const { api, shell } = opened({ directWrite: true }, {}, hiddenRows);
  await expect(api.setChatMessages([{ message_id: 2, is_hidden: true }])).rejects.toThrow(/隐藏/);
  await expect(api.setChatMessages([{ message_id: 1, message: 'edit' }, { message_id: 4, is_hidden: false }]))
    .rejects.toThrow(/隐藏/);
  await expect(api.setChatMessage({ is_hidden: false }, 4)).rejects.toThrow(/隐藏/);
  await expect(api.createChatMessages([{ role: 'user', message: 'x', is_hidden: true }])).rejects.toThrow(/隐藏/);
  expect(shell.postMessage).not.toHaveBeenCalled();
  // Rows read back and written unchanged are still accepted.
  await api.setChatMessages(api.getChatMessages());
  expect(shell.postMessage).not.toHaveBeenCalled();
});
