import { expect, it, vi } from 'vitest';
import { parseCommand, runSlash, splitPipeline } from '../src/codexhost/slash.mjs';

function host(chat: Record<string, unknown> = {}, global: Record<string, unknown> = {}) {
  const tables: Record<string, Record<string, unknown>> = { chat, global };
  const h = {
    tables,
    substitute: vi.fn((t: string) => t.replace(/\{\{char\}\}/g, 'B')),
    vars: (scope: string) => ({ get: () => ({ ...tables[scope] }), set: vi.fn(async (v: Record<string, unknown>) => { tables[scope] = v; }) }),
    toast: vi.fn(), setInput: vi.fn(async () => {}),
    messages: vi.fn(() => [{ message_id: 3, role: 'user', name: 'A', message: 'hi' }, { message_id: 4, role: 'assistant', name: 'B', message: 'yo' }]),
    createMessage: vi.fn(async () => {}), deleteMessages: vi.fn(async () => {}),
    inject: vi.fn(), uninject: vi.fn(), generate: vi.fn(async (p: string, raw: boolean) => `${raw ? 'raw' : 'gen'}:${p}`),
  };
  return h;
}

it('splits pipelines only at top-level bars and parses named and quoted arguments', () => {
  expect(splitPipeline('/pass a | /echo "x|y" | /pass {{getvar::a|b}} | /pass a\\|b')).toEqual(
    ['/pass a', '/echo "x|y"', '/pass {{getvar::a|b}}', '/pass a\\|b']);
  expect(parseCommand('/setvar key=hp index=0 "10 20"')).toEqual({ name: 'setvar', named: { key: 'hp', index: '0' }, unnamed: '10 20' });
  expect(parseCommand('/sendas name="Old \\"Man\\"" hello')).toEqual({ name: 'sendas', named: { name: 'Old "Man"' }, unnamed: 'hello' });
  expect(() => parseCommand('echo hi')).toThrow(/以 \//);
});

it('reads and writes chat and global variables and pipes results through', async () => {
  const h = host({ hp: '5', bag: '["key"]' }, { lv: 1 });
  expect(await runSlash('/getvar hp', h)).toBe('5');
  expect(await runSlash('/incvar hp | /addvar key=hp 10 | /getvar hp', h)).toBe('16');
  expect(h.tables.chat.hp).toBe(16);
  expect(await runSlash('/addvar key=bag sword | /getvar key=bag index=1', h)).toBe('sword');
  expect(await runSlash('/setvar key=note hello | /addvar key=note  world', h)).toBe('helloworld');
  expect(await runSlash('/setglobalvar key=lv 3 | /decglobalvar lv', h)).toBe('2');
  expect(h.tables.global.lv).toBe(2);
  await runSlash('/flushvar note', h);
  expect(h.tables.chat).not.toHaveProperty('note');
  expect(await runSlash('/getvar missing', h)).toBe('');
  expect(await runSlash('/pass 7 | /setvar key=x', h)).toBe('7');
  expect(await runSlash('/pass {{char}}-{{pipe}}', h)).toBe('B-');
  expect(await runSlash('/pass {{char}} | /pass got {{pipe}}', h)).toBe('got B');
  expect(JSON.parse((await runSlash('/listvar', h))!)).toMatchObject({ global: { lv: 2 } });
  await expect(runSlash('/incvar bag', h)).rejects.toThrow(/不是数字/);
});

it('does arithmetic, lengths and message, injection and generation commands through the host', async () => {
  const h = host({ a: '4' });
  expect(await runSlash('/add 1 2 a', h)).toBe('7');
  expect(await runSlash('/sub 10 a | /mul {{pipe}} 2', h)).toBe('12');
  expect(await runSlash('/div 9 2', h)).toBe('4.5');
  await expect(runSlash('/mod 1 0', h)).rejects.toThrow(/除以 0/);
  expect(await runSlash('/len [1,2,3]', h)).toBe('3');
  expect(await runSlash('/messages 3-4', h)).toBe('A: hi\n\nB: yo');
  expect(await runSlash('/messages names=off 3-4', h)).toBe('hi\n\nyo');
  await runSlash('/send 你好', h);
  expect(h.createMessage).toHaveBeenLastCalledWith({ role: 'user', message: '你好' });
  await runSlash('/sendas name=旁白 夜深了', h);
  expect(h.createMessage).toHaveBeenLastCalledWith({ role: 'assistant', name: '旁白', message: '夜深了' });
  await runSlash('/cut 4', h);
  expect(h.deleteMessages).toHaveBeenCalledWith('4');
  await runSlash('/inject id=n position=chat depth=1 role=user 记住', h);
  expect(h.inject).toHaveBeenCalledWith({ id: 'n', position: 'in_chat', depth: 1, role: 'user', content: '记住' });
  await expect(runSlash('/inject id=n 记住', h)).rejects.toThrow(/position=chat/);
  await runSlash('/flushinject', h);
  expect(h.uninject).toHaveBeenCalledWith(undefined);
  expect(await runSlash('/gen 总结 | /pass {{pipe}}!', h)).toBe('gen:总结!');
  expect(await runSlash('/genraw 你好', h)).toBe('raw:你好');
  await runSlash('/echo done | /setinput', h);
  expect(h.toast).toHaveBeenCalledWith('done');
  expect(h.setInput).toHaveBeenCalledWith('done');
});

it('stops at /abort and names what it cannot run', async () => {
  const h = host();
  expect(await runSlash('/pass a | /abort | /setvar key=x 1', h)).toBeUndefined();
  expect(h.tables.chat).toEqual({});
  await expect(runSlash('/trigger', h)).rejects.toThrow(/书房/);
  await expect(runSlash('/if left=1 right=1 {: /echo x :}', h)).rejects.toThrow(/代码块/);
  await expect(runSlash('/while x', h)).rejects.toThrow(/条件和循环/);
  await expect(runSlash('/frobnicate', h)).rejects.toThrow(/不支持的斜杠命令：\/frobnicate/);
  await expect(runSlash('/sendas hi', h)).rejects.toThrow(/name=/);
});

it('keeps stray quotes as text, skips comments and handles numbers, paths and indexes like SillyTavern', async () => {
  const h = host({ stats: { hp: 3 } }, { g: '5' });
  expect(await runSlash('/echo 5\'11" tall | /setvar key=q 1 | /pass done', h)).toBe('done');
  expect(h.tables.chat.q).toBe(1);
  await expect(runSlash('/echo "open | /pass x', h)).rejects.toThrow(/引号/);
  expect(await runSlash('// a note | /# another | /pass ok', h)).toBe('ok');
  for (const raw of ['007', '1.0', '12345678901234567890']) {
    await runSlash(`/setvar key=n ${raw}`, h);
    expect(h.tables.chat.n).toBe(raw);
  }
  expect(await runSlash('/add 1 g', h)).toBe('6');
  expect(await runSlash('/sub 10 1 2', h)).toBe('7');
  expect(await runSlash('/add 1e3 .5', h)).toBe('1000.5');
  expect(await runSlash('/getvar stats.hp', h)).toBe('3');
  await runSlash('/setvar key=list index=0 a', h);
  expect(h.tables.chat.list).toEqual(['a']);
  await expect(runSlash('/setvar key=list index=x b', h)).rejects.toThrow(/数字/);
  await expect(runSlash('/setvar key=__proto__ 1', h)).rejects.toThrow(/变量名/);
  await runSlash('/setvar key=c index=k 1 | /incvar key=c index=k', h);
  expect(h.tables.chat.c).toEqual({ k: 2 });
  await runSlash('/inject id=n position=chat', h);
  expect(h.uninject).toHaveBeenLastCalledWith('n');
  await expect(runSlash('/cut', h)).rejects.toThrow(/范围/);
});
