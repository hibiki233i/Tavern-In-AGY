import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Studio, type Runner } from '../src/codexhost/backend.js';
import { requestDirectorSetup } from '../src/codexhost/page.mjs';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'director-recovery-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const config = { harness: 'antigravity', model: 'gemini-4-neon', thinking: 'high' };
const row = { threadId: 'saved-director', harnessId: 'antigravity', title: '酒馆导演', status: 'completed' };
const launchId = 'abc12345'.repeat(4);

it('recovers the exact director after a lost launch receipt, without sending another task', async () => {
  let ref = '';
  let launches = 0;
  const run: Runner = async args => {
    if (args[0] === 'delegate') {
      launches++;
      ref = args[args.indexOf('--ref') + 1];
      throw Error('Extension backend could not complete the call');
    }
    if (args[1] === 'list' && args.includes('--ref') && args.includes(ref)) return { threads: [row] };
    if (args[1] === 'read' && args[2] === row.threadId) return row;
    throw Error('unexpected command');
  };
  const host = join(dir, 'host');
  const studio = new Studio(dir, run, host);
  const result = await requestDirectorSetup((method: string, p: any) => {
    expect(method).toBe('director.setup');
    return studio.setupDirector(p);
  }, 'create', config);
  expect(launches).toBe(1);
  expect(ref).toMatch(/^urn:tavern-studio:director:[a-f0-9]{32}$/);
  expect(result.director).toMatchObject({ ...config, thread: row.threadId });
  expect(new Studio(dir, run, host).directorStatus().director).toEqual(result.director);
});

it('only rebinds a unique matching director, never a writer or another harness', async () => {
  for (const threads of [[], [row, { ...row, threadId: 'other' }], [{ ...row, title: '写手' }],
    [{ ...row, harnessId: 'codex' }], [{ ...row, status: 'failed' }]]) {
    const studio = new Studio(dir, async () => ({ threads }), join(dir, 'host'));
    const result = await studio.setupDirector({ mode: 'recover', ...config, launchId });
    expect(result.director).toBeNull();
  }
});

it('avoids changing the binding when another page has since selected a director', async () => {
  const studio = new Studio(dir, async args => args[1] === 'list' ? { threads: [row] }
    : { ...row, threadId: args[2] }, join(dir, 'host'));
  await studio.setupDirector({ mode: 'bind', thread: 'user-selected' });
  await studio.setupDirector({ mode: 'recover', ...config, launchId });
  expect(studio.directorStatus().director?.thread).toBe('user-selected');
});

it('explains how to use the existing session when the Host rejects both RPCs', async () => {
  const modes: string[] = [];
  const fail = async (_: string, p: { mode: string }) => {
    modes.push(p.mode);
    throw Error('Extension backend could not complete the call');
  };
  await expect(requestDirectorSetup(fail, 'create', config)).rejects.toThrow(/绑定已有导演会话/);
  expect(modes).toEqual(['create', 'recover']);
});

it('does not launch or rebind on a bad reference or failed identity check', async () => {
  const studio = new Studio(dir, async args => {
    if (args[1] === 'list') return { threads: [row] };
    return { ...row, threadId: 'wrong-thread' };
  }, join(dir, 'host'));
  await expect(studio.setupDirector({ mode: 'recover', ...config, launchId: 'bad' })).rejects.toThrow(/启动编号/);
  await expect(studio.setupDirector({ mode: 'recover', ...config, launchId })).rejects.toThrow(/不匹配/);
  expect(studio.directorStatus().director).toBeNull();
});
