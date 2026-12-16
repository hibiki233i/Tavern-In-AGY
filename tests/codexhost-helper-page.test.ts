import { describe, expect, it } from 'vitest';
import { dynamicImports, networkHosts, sandboxPolicy } from '../src/codexhost/page.mjs';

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
});
