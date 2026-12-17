import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Studio, type Runner } from '../src/codexhost/backend.js';
import { archiveJson, parseArchive } from '../src/codexhost/archive.js';
import { GeminiApp, geminiMessage, geminiOutcome, geminiTitle, GEMINI_MESSAGE_RESERVE } from '../src/codexhost/gemini.js';
import { loadGeminiAssets } from '../src/codexhost/gemini-assets.js';
import { callTool, handleMessage, TOOLS, unwrapFence } from '../src/codexhost/gemini-bridge.mjs';
import { readLibrary } from '../src/codexhost/store.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tavern-gemini-'));
  vi.stubEnv('CODEXHOST_DATA_DIR', join(root, 'host'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const KEY = '0b9d6a52-6a43-4b7e-9d0e-5f3d2c1b0a99';
function armed(dir: string, key = KEY, nonce = 'TS-ABCDEF123456', createdAt = Date.now()) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, key + '.gemini.json'), JSON.stringify({ v: 1, key, nonce, createdAt }), { mode: 0o600 });
  return { key, nonce };
}
const submit = (dir: string, args: Record<string, unknown>) => callTool(dir, 'submit_turn', args);
const textOf = (result: { content: { text: string }[] }) => result.content[0].text;

it('lists two fixed-schema tools and answers the MCP handshake', () => {
  const init = handleMessage(root, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'tavern-studio', version: '1.0.0' },
    capabilities: { tools: { listChanged: false } } });
  expect(handleMessage(root, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  const listed = handleMessage(root, { jsonrpc: '2.0', id: 2, method: 'tools/list' }).result.tools;
  expect(listed.map((t: { name: string }) => t.name)).toEqual(['submit_turn', 'report_error']);
  expect(TOOLS[0].inputSchema).toMatchObject({ required: ['request_id', 'receipt_code', 'content'], additionalProperties: false });
  expect(TOOLS[1].inputSchema).toMatchObject({ required: ['request_id', 'receipt_code', 'reason'], additionalProperties: false });
  expect(handleMessage(root, { jsonrpc: '2.0', id: 3, method: 'resources/list' }).error.code).toBe(-32601);
});

it('accepts one submission per armed request, only with its receipt code, written atomically and privately', () => {
  const dir = join(root, 'handoff');
  const { key, nonce } = armed(dir);
  for (const id of ['../escape', KEY.toUpperCase(), 42]) {
    expect(textOf(submit(dir, { request_id: id, receipt_code: nonce, content: 'x' }))).toMatch(/request_id 无效/);
  }
  const wrong = submit(dir, { request_id: key, receipt_code: 'TS-000000000000', content: '正文' });
  expect(wrong.isError).toBe(true);
  expect(textOf(wrong)).toMatch(/校验码不符/);
  expect(submit(dir, { request_id: key, receipt_code: nonce, content: '  \n' }).isError).toBe(true);
  expect(submit(dir, { request_id: key, receipt_code: nonce, content: '字'.repeat(90_000) }).isError).toBe(true);
  expect(existsSync(join(dir, key + '.out.md'))).toBe(false);

  const ok = submit(dir, { request_id: key, receipt_code: ` ${nonce} `, content: '```markdown\n红灯亮了。\n<update>[]</update>\n```' });
  expect(ok.isError).toBe(false);
  expect(textOf(ok)).toMatch(/^已提交（RECEIVED-[0-9a-f]{8}）/);
  expect(readFileSync(join(dir, key + '.out.md'), 'utf8')).toBe('红灯亮了。\n<update>[]</update>');
  expect(statSync(join(dir, key + '.out.md')).mode & 0o777).toBe(0o600);
  expect(textOf(submit(dir, { request_id: key, receipt_code: nonce, content: '第二份' }))).toMatch(/已经提交过/);
  expect(textOf(callTool(dir, 'report_error', { request_id: key, receipt_code: nonce, reason: '晚了' }))).toMatch(/已经提交过/);
  expect(readFileSync(join(dir, key + '.out.md'), 'utf8')).toBe('红灯亮了。\n<update>[]</update>');
  expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

it('refuses cancelled, expired, linked or unarmed requests and records a reported failure once', () => {
  const dir = join(root, 'handoff');
  expect(textOf(submit(join(root, 'missing'), { request_id: KEY, receipt_code: 'x', content: 'x' }))).toMatch(/交接目录不存在/);
  mkdirSync(dir);
  expect(textOf(submit(dir, { request_id: KEY, receipt_code: 'x', content: 'x' }))).toMatch(/已取消或不存在/);
  armed(dir, KEY, 'TS-OLD000000000', Date.now() - 25 * 3600_000);
  expect(textOf(submit(dir, { request_id: KEY, receipt_code: 'TS-OLD000000000', content: 'x' }))).toMatch(/已过期/);
  rmSync(join(dir, KEY + '.gemini.json'));
  const elsewhere = join(root, 'planted.json');
  writeFileSync(elsewhere, JSON.stringify({ v: 1, key: KEY, nonce: 'TS-X', createdAt: Date.now() }));
  symlinkSync(elsewhere, join(dir, KEY + '.gemini.json'));
  expect(submit(dir, { request_id: KEY, receipt_code: 'TS-X', content: 'x' }).isError).toBe(true);
  rmSync(join(dir, KEY + '.gemini.json'));

  const { nonce } = armed(dir);
  expect(callTool(dir, 'report_error', { request_id: KEY, receipt_code: nonce, reason: '  ' }).isError).toBe(true);
  expect(callTool(dir, 'report_error', { request_id: KEY, receipt_code: nonce, reason: '材料\n不完整' }).isError).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, KEY + '.err.json'), 'utf8'))).toMatchObject({ v: 1, reason: '材料 不完整' });
  expect(geminiOutcome(dir, KEY)).toEqual({ output: false, error: '材料 不完整' });
  expect(callTool(dir, 'unknown_tool', {}).isError).toBe(true);
});

it('only unwraps a single fence around the whole answer', () => {
  expect(unwrapFence('```\nA\n```')).toBe('A');
  expect(unwrapFence('前言\n```\nA\n```')).toBe('前言\n```\nA\n```');
  expect(unwrapFence('```\nA\n```\n中间\n```\nB\n```')).toBe('```\nA\n```\n中间\n```\nB\n```');
});

// The installed copy, run by Node over stdio the way Gemini starts it; state lives on disk, not in the process.
function bridgeProcess(script: string, dir: string, lines: unknown[]) {
  return new Promise<any[]>((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--handoff', dir], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))));
    child.stdin.end(lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n');
  });
}

it('runs as a stdio server from its installed copy and keeps refusing duplicates after a restart', async () => {
  const dir = join(root, 'handoff');
  const { key, nonce } = armed(dir);
  const script = join(root, 'gemini', 'bridge.mjs');
  mkdirSync(join(root, 'gemini'));
  writeFileSync(script, loadGeminiAssets().bridge);
  const call = (id: number, content: string) => ({ jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'submit_turn', arguments: { request_id: key, receipt_code: nonce, content } } });
  const first = await bridgeProcess(script, dir, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    'not json', call(2, '第一份'),
  ]);
  expect(first.map(m => m.id)).toEqual([1, null, 2]);
  expect(first[1].error.code).toBe(-32700);
  expect(first[2].result.isError).toBe(false);
  const second = await bridgeProcess(script, dir, [call(3, '第二份')]);
  expect(second[0].result.content[0].text).toMatch(/已经提交过/);
  expect(readFileSync(join(dir, key + '.out.md'), 'utf8')).toBe('第一份');
  const log = readFileSync(join(root, 'gemini', 'bridge.log'), 'utf8');
  expect(log).toMatch(/ init\n/);
  expect(log).toContain('submit ' + key);
  expect(log).not.toContain('第一份');
});

it('frames the message with a one-line title, the request id and the receipt code last', () => {
  expect(geminiTitle('青\n禾\u2028', 3)).toBe('酒馆 · 青 禾 · 第 3 层');
  expect(geminiTitle('', 1)).toBe('酒馆 · 角色 · 第 1 层');
  const message = geminiMessage({ key: KEY, nonce: 'TS-1', title: geminiTitle('长'.repeat(80), 2), task: '材料\n\n' });
  const lines = message.split('\n');
  expect(lines[0]).toBe('酒馆 · ' + '长'.repeat(24) + ' · 第 2 层');
  expect(lines[2]).toBe('# 酒馆写作请求 ' + KEY);
  expect(lines.at(-1)).toBe('本轮校验码：TS-1');
  expect(message).toContain('## 写作材料\n\n材料\n\n---');
  expect(Buffer.byteLength(message) - Buffer.byteLength('材料')).toBeLessThan(GEMINI_MESSAGE_RESERVE);
});

// ---------- the reader: director wakes Gemini, the bridge hands the text back

const card = { data: { name: '青禾', description: '渡口守夜人', first_mes: '{{char}}望向水面。' } };
const DIRECTOR = 'ag-director';

function fixture(ready = true) {
  const dir = join(root, 'data');
  const host = join(root, 'host');
  const sent: string[] = [];
  const director = { status: 'completed', turn: 0 };
  const run = vi.fn<Runner>(async (args, input) => {
    const base = { threadId: DIRECTOR, harnessId: 'antigravity' };
    const [, action] = args;
    if (action === 'read') return { ...base, status: director.status, pendingQuestions: [],
      turn: { turnId: 't' + director.turn, status: director.status } };
    if (action === 'send') {
      sent.push(input!);
      director.turn++;
      director.status = 'running';
      return { ...base, status: 'running', turnId: 't' + director.turn };
    }
    if (action === 'cancel') {
      director.status = 'cancelled';
      return { ...base, cancelled: true, turnId: 't' + director.turn };
    }
    throw Error('unexpected command ' + args.join(' '));
  });
  const helper = join(root, 'gemini', 'gemini-ax');
  const gemini = { ready: () => ready, helper: () => { if (!ready) throw Error('还没装好'); return helper; } } as unknown as GeminiApp;
  const studio = new Studio(dir, run, host, undefined, gemini);
  const story = studio.create({ json: JSON.stringify(card) });
  const handoff = join(dir, 'handoff');
  const select = (extra = {}) => ({ id: story.id, revision: studio.get(story).revision, harness: 'gemini-app',
    dispatchMode: 'director' as const, input: '查看船票', ...extra });
  const files = (key: string) => (existsSync(handoff) ? readdirSync(handoff) : []).filter(name => name.startsWith(key)).sort();
  const nonceOf = (key: string) => JSON.parse(readFileSync(join(handoff, key + '.gemini.json'), 'utf8')).nonce as string;
  const helperResult = (key: string, ok: boolean, stage: string) =>
    writeFileSync(join(handoff, key + '.ax.json'), JSON.stringify({ ok, stage, version: 1 }));
  return { dir, host, studio, story, run, sent, director, helper, handoff, select, files, nonceOf, helperResult,
    bindDirector: () => studio.setupDirector({ mode: 'bind', thread: DIRECTOR }) };
}

it('dispatches through the director with the whole turn as the Gemini message and finishes on the bridge file', async () => {
  const f = fixture();
  await f.bindDirector();
  f.run.mockClear();
  const started = await f.studio.start(f.select());
  const pending = started.pending!;
  const { key } = pending;
  expect(pending).toMatchObject({ harness: 'gemini-app', dispatchKind: 'director', directorMode: 'subagent', stage: 'dispatching',
    directorThread: DIRECTOR, directorHarness: 'antigravity', directorTurnId: 't1', writerRole: 'story-writer',
    handoffFile: key + '.md', outputFile: key + '.out.md' });
  expect(started.preferredHarness).toBe('gemini-app');
  expect(started.directorMode).toBe('thread');
  expect(f.files(key)).toEqual([key + '.gemini.json', key + '.md']);

  const message = readFileSync(join(f.handoff, key + '.md'), 'utf8');
  expect(message.split('\n')[0]).toBe('酒馆 · 青禾 · 第 1 层');
  expect(message).toContain('# 酒馆写作请求 ' + key);
  expect(message).toContain('只续写一楼');
  expect(message).toContain('查看船票');
  expect(message.trimEnd().split('\n').at(-1)).toBe('本轮校验码：' + f.nonceOf(key));
  expect(statSync(join(f.handoff, key + '.md')).mode & 0o777).toBe(0o600);
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0].split('\n')[0]).toBe(`[TAVERN_GEMINI_DISPATCH] turnKey=${key} helper=${f.helper} handoff=${f.handoff}`);
  expect(f.sent[0].trimEnd().split('\n').at(-1)).toBe(`"${f.helper}" send --request "${key}" --handoff "${f.handoff}"`);
  expect(f.sent[0]).not.toContain('查看船票');

  // The director is still running the helper: nothing to do yet.
  expect((await f.studio.sync(started)).pending).toMatchObject({ key, stage: 'dispatching' });
  f.helperResult(key, true, 'sent');
  f.director.status = 'completed';
  const writing = await f.studio.sync(started);
  expect(writing.pending).toMatchObject({ key, stage: 'writing' });
  expect((await f.studio.sync(started)).pending).toBe(writing.pending);

  const reply = submit(f.handoff, { request_id: key, receipt_code: f.nonceOf(key),
    content: '铜色船票在灯下泛光。\n<memory_summary>旅人查看船票。</memory_summary>' });
  expect(reply.isError).toBe(false);
  const done = await f.studio.sync(started);
  expect(done.pending).toBeUndefined();
  expect(done.floors).toHaveLength(1);
  expect(done.floors[0]).toMatchObject({ harness: 'gemini-app', key, thread: DIRECTOR, turnId: 't1', input: '查看船票',
    text: '铜色船票在灯下泛光。', memorySummary: '旅人查看船票。', writerRole: 'story-writer' });
  expect(done.bindings).toEqual({});
  expect(f.files(key)).toEqual([]);
  expect(textOf(submit(f.handoff, { request_id: key, receipt_code: 'x', content: '迟到' }))).toMatch(/已取消或不存在/);
  expect(f.studio.view(done)).toMatchObject({ preferredHarness: 'gemini-app', floors: [{ harness: 'gemini-app' }] });

  // A regeneration names the floor it replaces; the old candidate stays.
  const again = await f.studio.regenerate(f.select({ input: undefined }));
  const retry = again.pending!.key;
  expect(readFileSync(join(f.handoff, retry + '.md'), 'utf8').split('\n')[0]).toBe('酒馆 · 青禾 · 第 1 层');
  f.helperResult(retry, true, 'sent-unconfirmed');
  f.director.status = 'completed';
  submit(f.handoff, { request_id: retry, receipt_code: f.nonceOf(retry), content: '船票背面写着一行小字。' });
  const redone = await f.studio.sync(again);
  expect(redone.floors).toHaveLength(1);
  expect(redone.floors[0].candidates?.map(c => [c.harness, c.text])).toEqual([
    ['gemini-app', '铜色船票在灯下泛光。'], ['gemini-app', '船票背面写着一行小字。']]);
});

it('reports a refused wake, a Gemini failure or a director that never ran the helper without writing', async () => {
  const f = fixture();
  await f.bindDirector();
  let s = await f.studio.start(f.select());
  let key = s.pending!.key;
  f.helperResult(key, false, 'gemini-foreground');
  f.director.status = 'completed';
  await expect(f.studio.sync(s)).rejects.toThrow(/Gemini 正在前台.*没有发送/);
  expect(f.studio.get(s).pending?.key).toBe(key);
  s = f.studio.discard({ id: s.id, key });
  expect(f.files(key)).toEqual([]);

  f.director.status = 'completed';
  s = await f.studio.start(f.select());
  key = s.pending!.key;
  f.helperResult(key, true, 'sent');
  f.director.status = 'completed';
  callTool(f.handoff, 'report_error', { request_id: key, receipt_code: f.nonceOf(key), reason: '材料末尾没有校验码' });
  await expect(f.studio.sync(s)).rejects.toThrow('Gemini 没能完成本轮：材料末尾没有校验码。');
  s = f.studio.discard({ id: s.id, key });

  s = await f.studio.start(f.select());
  key = s.pending!.key;
  f.helperResult(key, false, 'some-new-stage');
  f.director.status = 'completed';
  await expect(f.studio.sync(s)).rejects.toThrow(/Gemini 唤醒失败（some-new-stage）/);
  s = f.studio.discard({ id: s.id, key });

  s = await f.studio.start(f.select());
  key = s.pending!.key;
  f.director.status = 'completed';
  await expect(f.studio.sync(s)).rejects.toThrow(/导演没有运行 Gemini 唤醒命令/);
  expect(f.studio.get(s).floors).toEqual([]);
});

it('stops a Gemini turn by cancelling the director and disarming the bridge, so a late text is refused', async () => {
  const f = fixture();
  await f.bindDirector();
  const s = await f.studio.start(f.select());
  const { key } = s.pending!;
  const nonce = f.nonceOf(key);
  const stopped = await f.studio.stop({ id: s.id, key });
  expect(stopped.pending).toBeUndefined();
  expect(f.run.mock.calls.map(([args]) => args.slice(0, 2).join(' '))).toContain('thread cancel');
  expect(f.files(key)).toEqual([]);
  expect(textOf(submit(f.handoff, { request_id: key, receipt_code: nonce, content: '迟到的正文' }))).toMatch(/已取消或不存在/);
  expect(f.studio.get(s).floors).toEqual([]);
});

it('keeps Gemini out of direct mode, bindings, directors and model defaults, and needs it installed', async () => {
  const f = fixture(false);
  await expect(f.studio.start(f.select({ dispatchMode: 'direct', thread: 'x1' }))).rejects.toThrow(/导演模式/);
  await expect(f.studio.start(f.select())).rejects.toThrow(/启动或绑定酒馆导演/);
  await f.bindDirector();
  await expect(f.studio.start(f.select())).rejects.toThrow('还没装好');
  expect(f.run.mock.calls.some(([args]) => args[1] === 'send')).toBe(false);
  await expect(f.studio.bind(f.select({ thread: 'x1' }))).rejects.toThrow(/只能写正文/);
  await expect(f.studio.setupDirector({ mode: 'bind', thread: DIRECTOR, harness: 'gemini-app' })).rejects.toThrow(/只能写正文/);
  expect(() => f.studio.saveDefaults({ director: { harness: 'gemini-app' } })).toThrow(/只能写正文/);
  expect(() => f.studio.saveDefaults({ writers: { 'gemini-app': { model: 'x' } } })).toThrow(/只能写正文/);
  // A director saved by hand with Gemini as its engine does not load.
  const libraryFile = join(f.dir, 'library-v1.json');
  const library = JSON.parse(readFileSync(libraryFile, 'utf8'));
  writeFileSync(libraryFile, JSON.stringify({ ...library, director: { ...library.director, harness: 'gemini-app' },
    directorDefault: { harness: 'gemini-app' }, writerDefaults: { 'gemini-app': { model: 'x' } } }));
  const loaded = readLibrary(libraryFile, []);
  expect(loaded.director).toBeUndefined();
  expect(loaded.directorDefault).toBeUndefined();
  expect(loaded.writerDefaults).toEqual({});

  const catalog = await new Studio(f.dir, async args => ({ harnessId: args[2], inspection: { status: 'ready' } }),
    f.host, undefined, { ready: () => true } as unknown as GeminiApp).catalog();
  expect(catalog.harnesses.map(h => [h.id, h.ready])).toEqual([
    ['claude-code', true], ['antigravity', true], ['codex', true], ['gemini-app', true]]);
});

it('archives and restores floors written by Gemini', async () => {
  const f = fixture();
  await f.bindDirector();
  const s = await f.studio.start(f.select());
  const { key } = s.pending!;
  f.helperResult(key, true, 'sent');
  f.director.status = 'completed';
  submit(f.handoff, { request_id: key, receipt_code: f.nonceOf(key), content: '水面映着灯。' });
  const done = await f.studio.sync(s);
  const restored = parseArchive(archiveJson(done, { opening: '', floors: done.floors }));
  expect(restored.floors[0]).toMatchObject({ harness: 'gemini-app', text: '水面映着灯。' });
});

// ---------- installing: system Node, the bridge copy, the MCP config and the helper built in the background

function script(file: string, body: string) {
  writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

it.skipIf(process.platform !== 'darwin')('installs with the system Node, writes the MCP config and builds the helper detached', async () => {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const node = script(join(bin, 'node'), 'echo v22.11.0');
  const old = script(join(bin, 'old-node'), 'echo v16.20.0');
  // A stand-in compiler: installs a helper that reports a trusted, running Gemini.
  const fake = script(join(bin, 'fake-helper'), `echo '{"ok":true,"stage":"status","trusted":true,"geminiRunning":true}'`);
  const swiftc = script(join(bin, 'swiftc'), `while [ "$1" != "-o" ]; do shift; done; cp "${fake}" "$2"`);
  const dataDir = join(root, 'data');
  const handoff = join(dataDir, 'handoff');
  mkdirSync(handoff, { recursive: true });
  const app = new GeminiApp(dataDir, handoff, undefined, undefined, swiftc);
  expect(app.ready()).toBe(false);
  await expect(app.install({ nodePath: 'node' })).rejects.toThrow(/绝对路径/);
  await expect(app.install({ nodePath: old })).rejects.toThrow(/太旧/);
  await expect(app.install({ nodePath: join(bin, 'missing') })).rejects.toThrow(/不是可执行的 Node/);

  await app.install({ nodePath: node });
  expect(readFileSync(app.launcherFile, 'utf8')).toContain(`exec '${node}' `);
  // The real Node from here on, so the launcher can be run the way Gemini runs it.
  const first = await app.install({ nodePath: process.execPath });
  const launcher = join(dataDir, 'gemini', 'tavern-studio-mcp');
  expect(first).toMatchObject({ node: process.execPath, bridge: 'current', launcher: 'current', command: launcher,
    server: 'tavern-studio', mcpConfigFile: join(dataDir, 'gemini', 'mcp.json') });
  expect(['compiling', 'current']).toContain(first.helper);
  // One command and no arguments: a form with only a command field cannot lose them.
  expect(JSON.parse(readFileSync(app.mcpFile, 'utf8'))).toEqual({ mcpServers: { 'tavern-studio': { command: launcher, args: [] } } });
  expect(readFileSync(launcher, 'utf8')).toBe(`#!/bin/sh\n# Tavern Studio: starts the Gemini App bridge. Rewritten by 通用设定 → Gemini App → 安装或更新.\n` +
    `exec '${process.execPath}' '${app.bridgeFile}' --handoff '${handoff}'\n`);
  expect(readFileSync(app.bridgeFile, 'utf8')).toBe(loadGeminiAssets().bridge);
  expect(statSync(join(dataDir, 'gemini')).mode & 0o777).toBe(0o700);
  for (const file of [app.bridgeFile, app.mcpFile]) expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(launcher).mode & 0o777).toBe(0o700);
  const [hello] = await new Promise<any[]>((resolve, reject) => {
    const child = spawn(launcher, [], { stdio: ['pipe', 'pipe', 'inherit'], env: {}, cwd: '/' });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim().split('\n').map(line => JSON.parse(line))));
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
  });
  expect(hello).toMatchObject({ id: 0, result: { serverInfo: { name: 'tavern-studio' } } });
  await vi.waitFor(() => expect(app.ready()).toBe(true), { timeout: 5000, interval: 50 });
  expect(lstatSync(app.helperFile).isFile()).toBe(true);
  expect(existsSync(join(dataDir, 'gemini', 'compiling'))).toBe(false);
  const status = await app.status();
  expect(status).toMatchObject({ ready: true, helper: 'current', accessibility: true, geminiRunning: true });
  expect(app.helper()).toBe(app.helperFile);

  // A changed helper source rebuilds; a failed build reports the compiler's output.
  const broken = script(join(bin, 'broken-swiftc'), 'echo "gemini-ax.swift:1: error: boom" >&2; exit 1');
  const next = new GeminiApp(dataDir, handoff, undefined, () => ({ ...loadGeminiAssets(), helper: '// changed' }), broken);
  expect(next.ready()).toBe(false);
  await next.install({ nodePath: node });
  await vi.waitFor(async () => expect((await next.status()).helper).toBe('failed'), { timeout: 5000, interval: 50 });
  expect((await next.status()).compileError).toContain('error: boom');
  await expect(new GeminiApp(dataDir, handoff, undefined, () => ({ ...loadGeminiAssets(), helper: '// again' }),
    join(bin, 'no-swiftc')).install({ nodePath: node })).rejects.toThrow(/xcode-select --install/);
});
