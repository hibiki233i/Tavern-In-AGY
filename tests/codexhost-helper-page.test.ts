import { describe, expect, it } from 'vitest';
import { dynamicImports, frameFields, resourceWrite, networkHosts, sandboxPolicy, sandboxRelay, scriptReview } from '../src/codexhost/page.mjs';
import { runInNewContext } from 'node:vm';

describe('CodexHost helper page sandbox options', () => {
  it('rewrites https module imports into awaited imports and leaves everything else alone', () => {
    const code = [
      "import _ from 'https://cdn.example.com/lodash.js';",
      'import { a, b as c } from "https://cdn.example.com/m.js"',
      "import * as all from 'https://cdn.example.com/all.js';",
      "import def, { x } from 'https://cdn.example.com/both.js';",
      "import 'https://cdn.example.com/side.js';",
      "import local from './local.js';",
      "const text = \"import y from 'https://cdn.example.com/no.js'\";",
    ].join('\n');
    expect(dynamicImports(code).split('\n')).toEqual([
      'const __tsImport0=(await import("https://cdn.example.com/lodash.js"));const _=__tsImport0.default;',
      'const __tsImport1=(await import("https://cdn.example.com/m.js"));const {a, b: c}=__tsImport1;',
      'const __tsImport2=(await import("https://cdn.example.com/all.js"));const all=__tsImport2;',
      'const __tsImport3=(await import("https://cdn.example.com/both.js"));const def=__tsImport3.default;const {x}=__tsImport3;',
      'await import("https://cdn.example.com/side.js");',
      "import local from './local.js';",
      "const text = \"import y from 'https://cdn.example.com/no.js'\";",
    ]);
  });

  it('opens the sandbox only to valid hosts the story listed, and only with the network switch on', () => {
    expect(sandboxPolicy("'nonce-n'")).toContain("connect-src 'none'");
    expect(networkHosts({ helperAccess: { networkHosts: ['cdn.example.com'] } })).toEqual([]);
    const hosts = networkHosts({ helperAccess: { network: true, networkHosts: ['cdn.example.com', '*.jsdelivr.net', 'http://bad', 'x;y', 3] } });
    expect(hosts).toEqual(['cdn.example.com', '*.jsdelivr.net']);
    const policy = sandboxPolicy("'nonce-n'", hosts);
    expect(policy).toContain("script-src 'nonce-n' https://cdn.example.com https://*.jsdelivr.net;");
    expect(policy).toContain('connect-src https://cdn.example.com https://*.jsdelivr.net;');
    expect(policy).toContain("frame-src 'none'");
  });

  it('drops the fields a frame could use to pose as another story or as a reviewed write', () => {
    expect(frameFields({ id: 'other', revision: 9, reviewed: true, baseline: 'fake', version: 'fake', versions: {}, op: 'scripts', name: 'x' })).toEqual({ op: 'scripts', name: 'x' });
    expect(frameFields(null)).toEqual({});
  });

  it('fails closed on old chunks and advances only the acknowledged preset component', () => {
    expect(() => resourceWrite({}, 'worldbook', { op: 'replace', name: 'x' })).toThrow(/更新后端/);
    expect(resourceWrite({}, 'worldbook', { op: 'append', name: 'x' })).toEqual({});
    expect(() => resourceWrite({}, 'store', { scope: ' global ' })).toThrow(/更新后端/);
    const slot = { presetName: 'P', versions: new Map([['preset:P', 'a'], ['preset', 'b'], ['regex:preset', 'c']]) };
    const remove = () => resourceWrite(slot, 'preset', { op: 'delete', name: 'P' });
    const pending = remove();
    resourceWrite(slot, 'store', { scope: 'preset' }).accept({ stored: true, version: 'd' });
    expect(pending.baseline).toBe('a.b.c');
    expect(remove().baseline).toBe('a.d.c');
    resourceWrite(slot, 'preset', { op: 'replace', name: 'in_use' }).accept({ stored: true, version: 'e' });
    expect(remove().baseline).toBe('e.d.c');
  });

  it('shows every script the backend will store, folders flattened, with buttons, data keys and full code', () => {
    const long = 'x'.repeat(9000);
    const review = scriptReview([
      { type: 'folder', name: '夹', scripts: [{ type: 'script', name: '内', enabled: true, content: long,
        button: { buttons: [{ name: '按钮甲' }] }, data: { key1: 1 } }] },
      { type: 'script', name: '外', content: '  y  ' },
    ]);
    expect(review).toContain('启用 · 夹 / 内 · 9000 字节');
    expect(review).toContain('按钮：按钮甲');
    expect(review).toContain('数据键：key1');
    expect(review).toContain(long);
    expect(review).toContain('停用 · 外 · 5 字节\n  y  ');
    expect(scriptReview([])).toBe('（清空脚本）');
  });
});

it('keeps compact imports separate from comments, example strings, templates and dynamic imports', () => {
  const example = "// import 'https://example.org/a'\nconst ex = `\nimport 'https://example.org/b'\n`;import('https://example.org/c');";
  expect(dynamicImports(example + "import{v as w}from'https://example.org/d';import'https://example.org/e'"))
    .toBe(example + 'const __tsImport0=(await import("https://example.org/d"));const {v: w}=__tsImport0;await import("https://example.org/e");');
});

it('scopes exact image hosts to img-src, including when the bridge is off', () => {
  const policy = sandboxPolicy("'nonce-abc'", [], ['pic.example','*.example.org','img.example; script-src *','bad:443']);
  expect(policy).toBe(sandboxPolicy("'nonce-abc'").replace('img-src data:;', 'img-src data: https://pic.example;'));
});

describe('CodexHost sandbox shell sizing', () => {
  function shell(fixed: boolean) {
    const listeners: ((e: { source: unknown; data: unknown }) => void)[] = [];
    const posted: { height: number }[] = [];
    const parent = { postMessage(m: { height: number }) { posted.push(m); } };
    const inner = {};
    const frame = { style: { height: '' }, contentWindow: inner, addEventListener() {} };
    runInNewContext(sandboxRelay('tok', false, fixed), {
      parent, document: { querySelector: () => frame },
      addEventListener: (type: string, fn: (e: { source: unknown; data: unknown }) => void) => { if (type === 'message') listeners.push(fn); },
    });
    const fire = (source: unknown, data: unknown) => listeners.forEach(fn => fn({ source, data }));
    return { frame, posted, report: (height: number) => fire(inner, { type: 'ts-sandbox-inner', height }),
      fit: (data: unknown, source: unknown = parent) => fire(source, data) };
  }

  it('lets a fixed card frame fill the shell and keeps reporting its content height', () => {
    const s = shell(true);
    s.report(500);
    expect(s.frame.style.height).toBe('');
    expect(s.posted.at(-1)?.height).toBe(500);
    s.fit({ type: 'ts-sandbox-fit', token: 'other', fixed: false });
    s.fit({ type: 'ts-sandbox-fit', token: 'tok', fixed: false }, {});
    expect(s.frame.style.height).toBe('');
    s.fit({ type: 'ts-sandbox-fit', token: 'tok', fixed: false });
    expect(s.frame.style.height).toBe('500px');
    // The reader hears the content height again so the plate can go back to it.
    expect(s.posted.map(m => m.height)).toEqual([500, 500]);
  });

  it('switches an automatic frame to fixed and back', () => {
    const s = shell(false);
    s.report(300);
    expect(s.frame.style.height).toBe('300px');
    s.fit({ type: 'ts-sandbox-fit', token: 'tok', fixed: true });
    expect(s.frame.style.height).toBe('');
    s.report(320);
    expect(s.frame.style.height).toBe('');
    s.fit({ type: 'ts-sandbox-fit', token: 'tok', fixed: false });
    expect(s.frame.style.height).toBe('320px');
  });
});
