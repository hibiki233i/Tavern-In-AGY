import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const script = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(script), '..');
const maxModuleBytes = 2 * 1024 * 1024;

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
    await build({
      entryPoints: [path.join(sourceDir, 'backend.ts')],
      outfile: path.join(staging, backend),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      packages: 'bundle',
    });
    fs.writeFileSync(path.join(staging, 'manifest.json'), raw, { flag: 'wx' });
    for (const name of assets) {
      const dest = path.join(staging, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(requireFile(sourceDir, name), dest, fs.constants.COPYFILE_EXCL);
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
  console.log(`Built Host extension in ${outDir}`);
  for (const { name, bytes } of files) console.log(`  ${name}  ${bytes} bytes`);
  console.log(`${files.length} files, ${files.reduce((sum, file) => sum + file.bytes, 0)} bytes total`);
}
