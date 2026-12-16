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
