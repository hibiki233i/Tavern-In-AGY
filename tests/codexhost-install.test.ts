import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostBuildStamp } from '../scripts/build-host.mjs';
import { installHost, needsBuild } from '../scripts/install-host.mjs';

let root: string;
let out: string;
const id = 'tavern-studio';
const manifest = { id, version: '0.11.1', manifestVersion: 2, page: { entry: 'page.mjs' }, backend: { entry: 'backend.mjs' } };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'host-install-'));
  out = join(root, 'dist', 'host-extension');
  for (const name of ['src', 'scripts', out]) mkdirSync(name === out ? out : join(root, name), { recursive: true });
  for (const name of ['scripts/build-host.mjs', 'package.json', 'package-lock.json', 'tsconfig.json', 'src/index.ts'])
    writeFileSync(join(root, name), '');
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest));
  for (const name of ['page.mjs', 'backend.mjs']) writeFileSync(join(out, name), '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('detects missing stamps, edited sources, stale outputs and incomplete packages', () => {
  const stamp = () => writeFileSync(out + '.sha256', hostBuildStamp(root));
  expect(needsBuild(root)).toBe(true);
  stamp();
  expect(needsBuild(root)).toBe(false);
  appendFileSync(join(root, 'src/index.ts'), 'x');
  expect(needsBuild(root)).toBe(true);
  stamp();
  appendFileSync(join(out, 'page.mjs'), 'x');
  expect(needsBuild(root)).toBe(true);
  stamp();
  rmSync(join(out, 'backend.mjs'));
  expect(needsBuild(root)).toBe(true);
});

it.each([true, false])('installs only through the loopback console, existing=%s', async existing => {
  const current = { id, state: 'valid', digest: 'abc', activationId: 'old' };
  const calls: string[] = [];
  const request = async (url: string, options: RequestInit) => {
    const path = new URL(url);
    expect(path.origin).toBe('http://127.0.0.1:4399');
    expect(options.redirect).toBe('error');
    calls.push(path.pathname);
    if (path.pathname === '/api/health') return Response.json({ service: 'codexhost-console' });
    if (path.pathname === '/api/extensions') return Response.json({ extensions: existing ? [current] : [] });
    expect(options.method).toBe('POST');
    expect(options.headers).toMatchObject({ 'x-codexhost-console': '1' });
    const source = { type: 'localDir', localDir: out };
    expect(JSON.parse(String(options.body))).toEqual(existing
      ? { id, expectedDigest: 'abc', expectedActivationId: 'old', expectedVersion: manifest.version, source }
      : { source });
    return Response.json({ id, manifest });
  };
  expect(await installHost(out, request, '4399')).toEqual({ id, manifest });
  expect(calls).toEqual(['/api/health', '/api/extensions', existing ? '/api/extensions/update' : '/api/extensions/install']);
});

it('stops on an unrelated local service, invalid port or a concurrent activation change', async () => {
  await expect(installHost(out, async () => Response.json({}), '4399')).rejects.toThrow(/控制台/);
  await expect(installHost(out, undefined, '1234/other')).rejects.toThrow(/PORT/);
  const results = [Response.json({ service: 'codexhost-console' }),
    Response.json({ extensions: [{ id, state: 'valid', digest: 'abc', activationId: 'old' }] }),
    Response.json({ error: 'activation changed' }, { status: 409 })];
  await expect(installHost(out, async () => results.shift(), '4399')).rejects.toThrow('activation changed');
  expect(results).toHaveLength(0);
});
