import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Source/Vitest only. The Host build replaces this module with embedded bytes.
export function loadEjsAssets(): { wasmBinary: Uint8Array; lodashSrc: string; ejsSrc: string } {
  const require = createRequire(import.meta.url);
  const qjsRequire = createRequire(require.resolve('quickjs-emscripten'));
  const wasm = qjsRequire.resolve('@jitl/quickjs-wasmfile-release-sync/wasm');
  const entry = require.resolve('ejs');
  const ejs = ['../..', '..', '.'].map(dir => path.resolve(path.dirname(entry), dir, 'ejs.min.js'))
    .find(file => fs.existsSync(file));
  if (!ejs) throw Error(`Could not locate ejs.min.js near ${entry}`);
  return {
    wasmBinary: fs.readFileSync(wasm),
    lodashSrc: fs.readFileSync(require.resolve('lodash/lodash.min.js'), 'utf8'),
    ejsSrc: fs.readFileSync(ejs, 'utf8'),
  };
}
