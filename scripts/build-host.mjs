import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const script = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(script), '..');
const maxModuleBytes = 2 * 1024 * 1024;

// Keep the stamp outside the six-file Host package. Hash inputs and outputs
// so a checkout, missing file or partial copy cannot fool a timestamp check.
export function hostBuildStamp(root = projectRoot) {
  const hash = createHash('sha256');
  function visit(name) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(name, child));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([name, stat.size])).update(fs.readFileSync(file));
    } else throw Error('Unexpected build input: ' + name);
  }
  for (const name of ['src', 'scripts/build-host.mjs', 'package.json', 'package-lock.json',
    'tsconfig.json', 'dist/host-extension']) visit(name);
  return hash.digest('hex');
}

function packagePath(value, field) {
  if (typeof value !== 'string' || !value.trim() || path.win32.isAbsolute(value) ||
      /^[a-z]:/i.test(value) || value.includes('\\') || value.split('/').includes('..')) {
    throw new Error(`Invalid manifest.json ${field}: expected a relative file path without "..", got ${value}`);
  }
  return path.normalize(value);
}

// Check each component so a symlinked parent cannot redirect a declared file.
function requireFile(dir, name) {
  let file = dir;
  let stat;
  for (const part of name.split(path.sep)) {
    file = path.join(file, part);
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) throw new Error(`Missing extension file: ${name}`);
    if (stat.isSymbolicLink()) throw new Error(`Symlink in extension path: ${name}`);
  }
  if (!stat.isFile()) throw new Error(`Expected an extension file: ${name}`);
  return file;
}

function readManifest(dir) {
  const raw = fs.readFileSync(requireFile(dir, 'manifest.json'));
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest?.manifestVersion !== 2) throw new Error('manifest.json requires manifestVersion 2');
  if (typeof manifest.id !== 'string' || !manifest.id.trim()) throw new Error('manifest.json requires an id');

  const assets = new Set();
  for (const key of ['page', 'web', 'desktop']) {
    const section = manifest[key];
    if (section === undefined) continue;
    assets.add(packagePath(section?.entry, `${key}.entry`));
    if (section.style !== undefined) assets.add(packagePath(section.style, `${key}.style`));
  }
  const backend = packagePath(manifest.backend?.entry, 'backend.entry');
  return { raw, assets, backend };
}

export function validateHostPackage(outDir) {
  const { assets, backend } = readManifest(outDir);
  for (const name of [backend, ...assets]) requireFile(outDir, name);

  const files = [];
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const name = path.relative(outDir, file);
      if (entry.isDirectory()) {
        scan(file);
        continue;
      }
      if (!entry.isFile()) throw new Error(`Expected a regular file: ${name}`);
      if (/\.(html|wasm)$/i.test(name)) throw new Error(`Forbidden Host extension file: ${name}`);
      const bytes = fs.statSync(file).size;
      if (/\.[cm]?js$/i.test(name) && bytes > maxModuleBytes) {
        throw new Error(`${name} exceeds the 2 MiB module limit (${bytes} bytes)`);
      }
      files.push({ name, bytes });
    }
  }
  scan(outDir);
  return files;
}

const inlineEjsAssets = {
  name: 'inline-ejs-assets',
  setup({ onLoad }) {
    onLoad({ filter: /[/\\]ejs-assets\.ts$/ }, ({ path: file }) => {
      const require = createRequire(file);
      const qjsRequire = createRequire(require.resolve('quickjs-emscripten'));
      const wasm = qjsRequire.resolve('@jitl/quickjs-wasmfile-release-sync/wasm');
      const lodash = require.resolve('lodash/lodash.min.js');
      const entry = require.resolve('ejs');
      const ejs = ['../..', '..', '.'].map(dir => path.resolve(path.dirname(entry), dir, 'ejs.min.js'))
        .find(candidate => fs.existsSync(candidate));
      if (!ejs) throw Error(`Could not locate ejs.min.js near ${entry}`);
      return { contents: `
        export function loadEjsAssets() {
          return {
            wasmBinary: Buffer.from('${fs.readFileSync(wasm, 'base64')}', 'base64'),
            lodashSrc: ${JSON.stringify(fs.readFileSync(lodash, 'utf8'))},
            ejsSrc: ${JSON.stringify(fs.readFileSync(ejs, 'utf8'))},
          };
        }` };
    });
  },
};

// The Gemini bridge and AX helper sources travel inside backend.mjs; the reader writes them out
// on setup, so the package stays at six files.
const inlineGeminiAssets = {
  name: 'inline-gemini-assets',
  setup({ onLoad }) {
    onLoad({ filter: /[/\\]gemini-assets\.ts$/ }, ({ path: file }) => {
      const read = (name) => JSON.stringify(fs.readFileSync(path.join(path.dirname(file), name), 'utf8'));
      return { contents: `
        export function loadGeminiAssets() {
          return { bridge: ${read('gemini-bridge.mjs')}, helper: ${read('gemini-ax.swift')} };
        }` };
    });
  },
};

const lazySandbox = {
  name: 'lazy-ejs-sandbox',
  setup({ onResolve }) {
    onResolve({ filter: /^\.\/ejs-sandbox\.js$/ }, () => ({ path: './ejs-sandbox.mjs', external: true }));
  },
};

export async function buildHostExtension({
  sourceDir = path.join(projectRoot, 'src', 'codexhost'),
  outDir = path.join(projectRoot, 'dist', 'host-extension'),
} = {}) {
  sourceDir = fs.realpathSync(sourceDir);
  outDir = path.resolve(outDir);
  const { raw, assets, backend } = readManifest(sourceDir);
  if (fs.existsSync(outDir)) {
    if (!fs.statSync(outDir).isDirectory()) throw new Error(`Expected an output directory: ${outDir}`);
    const dest = fs.realpathSync(outDir);
    if (sourceDir === dest || sourceDir.startsWith(dest + path.sep)) {
      throw new Error(`Output directory would overwrite the source: ${outDir}`);
    }
  }

  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  const staging = fs.mkdtempSync(`${outDir}.tmp-`);
  try {
    const backendEntry = fs.realpathSync(path.join(sourceDir, 'backend.ts'));
    const sandbox = path.join(path.dirname(backendEntry), 'ejs-sandbox.ts');
    const options = { bundle: true, platform: 'node', format: 'esm', target: 'node20', packages: 'bundle' };
    const plugins = [inlineGeminiAssets];
    if (fs.existsSync(sandbox)) {
      await build({ ...options, entryPoints: [sandbox], outfile: path.join(staging, 'ejs-sandbox.mjs'),
        plugins: [inlineEjsAssets] });
      plugins.push(lazySandbox);
    }
    await build({ ...options, entryPoints: [backendEntry], outfile: path.join(staging, backend), plugins });
    fs.writeFileSync(path.join(staging, 'manifest.json'), raw, { flag: 'wx' });
    for (const name of assets) {
      const dest = path.join(staging, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const file = requireFile(sourceDir, name);
      const marker = "/* HOST_HELPER_RUNTIME */ ''";
      if (name === 'page.mjs' && fs.readFileSync(file, 'utf8').includes(marker)) {
        // Keep all third-party globals in the opaque frame and the Host package at six files.
        const runtime = await build({ entryPoints: [requireFile(sourceDir, 'helper-runtime.mjs')],
          bundle: true, platform: 'browser', target: 'es2022', format: 'iife', minify: true, write: false,
          // Keep Vue's runtime-only bundler entry. Templates must be precompiled under the card CSP.
          define: { __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false',
            __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' } });
        const source = JSON.stringify(runtime.outputFiles[0].text);
        const contents = fs.readFileSync(file, 'utf8').replace(marker, () => source);
        await build({ stdin: { contents, resolveDir: sourceDir, sourcefile: name },
          bundle: true, platform: 'browser', target: 'es2022', format: 'esm', outfile: dest });
      } else fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
    }
    const files = validateHostPackage(staging);

    // A non-empty directory must move aside before the validated tree can be renamed.
    const previous = `${staging}.old`;
    const replacing = fs.existsSync(outDir);
    if (replacing) fs.renameSync(outDir, previous);
    try {
      fs.renameSync(staging, outDir);
    } catch (error) {
      if (replacing) fs.renameSync(previous, outDir);
      throw error;
    }
    if (replacing) fs.rmSync(previous, { recursive: true });
    return { outDir, files };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === script) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const { outDir, files } = await buildHostExtension({ outDir: values.out });
  if (!values.out) fs.writeFileSync(outDir + '.sha256', hostBuildStamp());
  console.log(`Built Host extension in ${outDir}`);
  for (const { name, bytes } of files) console.log(`  ${name}  ${bytes} bytes`);
  console.log(`${files.length} files, ${files.reduce((sum, file) => sum + file.bytes, 0)} bytes total`);
}
