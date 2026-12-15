import { execFileSync } from 'node:child_process';
import {
  appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { buildHostExtension, validateHostPackage } from '../scripts/build-host.mjs';

const limit = 2 * 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tavern-host-build-'));
  roots.push(root);
  const sourceDir = join(root, 'src', 'codexhost');
  const outDir = join(root, 'out');
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'manifest.json'), JSON.stringify({
    manifestVersion: 2, id: 'tavern-studio',
    page: { entry: 'page.mjs', style: 'reader.css' },
    web: { entry: 'web.mjs', style: 'reader.css' },
    backend: { entry: 'backend.mjs' },
    ...overrides,
  }));
  writeFileSync(join(sourceDir, 'page.mjs'), 'export function mount() {}');
  writeFileSync(join(sourceDir, 'web.mjs'), "export { mount } from './page.mjs';");
  writeFileSync(join(sourceDir, 'reader.css'), 'body { color: black; }');
  const backend = fileURLToPath(new URL('../src/codexhost/backend.ts', import.meta.url));
  symlinkSync(backend, join(sourceDir, 'backend.ts'));
  return { root, sourceDir, outDir };
}

// Exercise native ESM outside Vite and the repository's node_modules resolution path.
function runBackend(outDir: string, script: string) {
  const output = execFileSync(process.execPath, ['--input-type=module'], {
    cwd: outDir, encoding: 'utf8', timeout: 5000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    input: `
      const { activate, Studio, SETUP } = await import('./backend.mjs');
      ${script}
    `,
  });
  return JSON.parse(output);
}

it('builds six files and runs plain stories even when the sandbox module is absent', async () => {
  const { sourceDir, outDir } = fixture();
  mkdirSync(outDir);
  writeFileSync(join(outDir, 'stale.html'), '');
  writeFileSync(join(sourceDir, 'unused.mjs'), '');
  await buildHostExtension({ sourceDir, outDir });

  const assets = ['manifest.json', 'page.mjs', 'reader.css', 'web.mjs'];
  expect(readdirSync(outDir).sort()).toEqual(['backend.mjs', 'ejs-sandbox.mjs', ...assets]);
  for (const name of assets) {
    expect(readFileSync(join(outDir, name))).toEqual(readFileSync(join(sourceDir, name)));
  }
  for (const file of validateHostPackage(outDir)) {
    expect(file.name).not.toMatch(/\.(wasm|html)$/i);
    if (file.name.endsWith('.mjs')) expect(file.bytes).toBeLessThanOrEqual(limit);
  }
  rmSync(join(outDir, 'ejs-sandbox.mjs'));

  const { stories, prompt } = runBackend(outDir, `
    const methods = {};
    await activate({ dataDir: '../data', handle(name, fn) { methods[name] = fn; } });
    const story = await methods.create({ json: JSON.stringify({ data: {
      name: '远岚', first_mes: '{{char}}点起灯。',
      character_book: { entries: [{ keys: ['灯塔'], content: '守塔人每晚巡逻。' }] },
    } }) });
    const { stories } = await methods.library();
    const { prompt } = await methods.previewDetail({ ...await methods.get(story), input: '走向灯塔' });
    console.log(JSON.stringify({ stories, prompt }));
  `);
  expect(stories).toMatchObject([{ name: '远岚', count: 0 }]);
  expect(prompt).toContain('远岚点起灯。');
  expect(prompt).toContain('守塔人每晚巡逻。');
});

it('runs packaged QuickJS from memory with no node_modules, interrupts loops and recovers', async () => {
  const { root, sourceDir, outDir } = fixture();
  await buildHostExtension({ sourceDir, outDir });
  expect(readdirSync(root)).not.toContain('node_modules');
  const result = runBackend(outDir, `
    const methods = {};
    await activate({ dataDir: '../data', handle(name, fn) { methods[name] = fn; } });
    const story = await methods.create({ json: JSON.stringify({
      name: '远岚', first_mes: '<initvar>{"score":42}</initvar>分数=<%= getvar("stat_data.score") %>',
      description: '<%= _.upperCase("northWind") %> <%= getvar("stat_data.score") %>',
    }) });
    const sandbox = await import('./ejs-sandbox.mjs');
    const loop = '<% while (true) {} %>';
    const bad = await methods['story.configure']({ ...story, authorsNote: loop, authorsNoteEnabled: true });
    const interrupted = await methods.previewDetail({ ...bad, input: '继续' });
    const good = await methods['story.configure']({ ...bad, authorsNote: '<%= char %>回来了' });
    const next = await methods.previewDetail({ ...good, input: '继续' });
    console.log(JSON.stringify({ ready: sandbox.isHostEjsSandboxReady(), opening: story.opening,
      stopped: interrupted.prompt.includes(loop), next }));
  `);
  expect(result).toMatchObject({ ready: true, opening: '分数=42', stopped: true, next: { ejsEvaluated: true } });
  expect(result.next.prompt).toContain('NORTH WIND 42');
  expect(result.next.prompt).toContain('远岚回来了');
});

it('runs the CLI against a temporary project and reports the custom output sizes', () => {
  const { root, outDir } = fixture();
  mkdirSync(join(root, 'scripts'));
  const script = join(root, 'scripts', 'build-host.mjs');
  copyFileSync(new URL('../scripts/build-host.mjs', import.meta.url), script);
  const modules = fileURLToPath(new URL('../node_modules', import.meta.url));
  symlinkSync(modules, join(root, 'node_modules'), 'dir');

  const report = execFileSync(process.execPath, [script, '--out', 'out'], { cwd: root, encoding: 'utf8' });
  const files = validateHostPackage(outDir);
  const bytes = statSync(join(outDir, 'backend.mjs')).size;
  expect(report).toContain(`backend.mjs  ${bytes} bytes`);
  expect(report).toContain(`ejs-sandbox.mjs  ${statSync(join(outDir, 'ejs-sandbox.mjs')).size} bytes`);
  expect(report).toContain(`6 files, ${files.reduce((sum, file) => sum + file.bytes, 0)} bytes total`);
});

it('validates MVU patches in the bundled Studio without running the Host CLI', async () => {
  const { outDir } = await buildHostExtension(fixture());
  const floors = runBackend(outDir, `
    import assert from 'node:assert/strict';
    const thread = { threadId: 'mock', harnessId: 'codex' };
    let result = '';
    const studio = new Studio('../data', async ([, action]) => {
      if (action === 'send') return { ...thread, turnId: 'next', status: 'running' };
      assert.equal(action, 'read');
      return {
        ...thread, totalTurns: 1, status: 'completed',
        turns: [{ messages: [{ role: 'user', text: SETUP }] }],
        turn: { turnId: result ? 'next' : 'init', status: 'completed' },
        result: { availability: 'available', text: result },
      };
    });
    const { id } = studio.create({ json: JSON.stringify({ name: '远岚', first_mes: '起风了。' }) });
    const selection = { id, revision: 0, harness: 'codex', thread: 'mock', input: '登塔' };
    await studio.bind(selection);
    await studio.start(selection);
    result = '登顶。<update>[{"op":"add","path":"/_locked","value":1}]</update>';
    await assert.rejects(studio.sync({ id }), /状态更新/);
    result = '登顶。<update>[{"op":"add","path":"/height","value":1}]</update>';
    console.log(JSON.stringify((await studio.sync({ id })).floors));
  `);
  expect(floors).toMatchObject([{ text: '登顶。', state: { height: 1 } }]);
});

it('keeps the previous package if a declared source file is missing', async () => {
  const options = fixture();
  await buildHostExtension(options);
  rmSync(join(options.sourceDir, 'page.mjs'));
  await expect(buildHostExtension(options)).rejects.toThrow(/missing.*page\.mjs/i);
  expect(() => validateHostPackage(options.outDir)).not.toThrow();
});

it.each([
  [{ manifestVersion: 1 }, /manifestVersion/],
  [{ id: ' ' }, /id/],
  [{ page: { entry: '../escape.mjs' } }, /page\.entry.*escape\.mjs/],
  [{ web: { entry: 'web.mjs', style: '/outside.css' } }, /web\.style/],
  [{ backend: { entry: 'C:\\outside.mjs' } }, /backend\.entry/],
] as const)('rejects invalid manifest fields %j', async (overrides, error) => {
  await expect(buildHostExtension(fixture(overrides))).rejects.toThrow(error);
});

it('copies nested desktop files and detects a missing packaged style', async () => {
  const options = fixture({ desktop: { entry: 'ui/main.js', style: 'ui/main.css' } });
  const ui = join(options.sourceDir, 'ui');
  mkdirSync(ui);
  writeFileSync(join(ui, 'main.js'), 'export {}');
  writeFileSync(join(ui, 'main.css'), 'body {}');
  const { outDir } = await buildHostExtension(options);
  expect(readdirSync(join(outDir, 'ui')).sort()).toEqual(['main.css', 'main.js']);
  rmSync(join(outDir, 'ui/main.css'));
  expect(() => validateHostPackage(outDir)).toThrow(/missing.*main\.css/i);
});

it('rejects a symlinked parent of a declared asset', async () => {
  const options = fixture({ page: { entry: 'linked/page.mjs' } });
  mkdirSync(options.outDir);
  writeFileSync(join(options.outDir, 'page.mjs'), '');
  symlinkSync(options.outDir, join(options.sourceDir, 'linked'), 'dir');
  await expect(buildHostExtension(options)).rejects.toThrow(/symlink.*page\.mjs/i);
});

it.each(['index.html', 'module.wasm'])('rejects undeclared nested %s files', async name => {
  const { outDir } = await buildHostExtension(fixture());
  mkdirSync(join(outDir, 'extra'));
  writeFileSync(join(outDir, 'extra', name), '');
  expect(() => validateHostPackage(outDir)).toThrow(name);
});

it.each(['js', 'mjs', 'cjs'])('accepts exactly 2 MiB of .%s and rejects one extra byte', async ext => {
  const { outDir } = await buildHostExtension(fixture());
  const file = join(outDir, `extra.${ext}`);
  writeFileSync(file, Buffer.alloc(limit));
  expect(() => validateHostPackage(outDir)).not.toThrow();
  appendFileSync(file, 'x');
  expect(() => validateHostPackage(outDir)).toThrow(/extra\..*2 MiB/);
});
