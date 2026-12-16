// CodexHost Console (0.48). Use its local directory installer so Host owns the
// generation switch, backend restart and rollback. Never write into a live generation.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hostBuildStamp, validateHostPackage } from './build-host.mjs';

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), '..');
const out = path.join(root, 'dist', 'host-extension');

export function needsBuild(dir = root) {
  const output = path.join(dir, 'dist', 'host-extension');
  try {
    validateHostPackage(output);
    return fs.readFileSync(output + '.sha256', 'utf8') !== hostBuildStamp(dir);
  } catch { return true; }
}

export async function installHost(directory, request = fetch, port = process.env.CODEXHOST_CONSOLE_PORT || '4399') {
  validateHostPackage(directory);
  const { id, version } = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  if (id !== 'tavern-studio' || !version) throw Error('酒馆书房清单无效。');
  if (!/^\d+$/.test(port) || +port < 1024 || +port > 65535) throw Error('CODEXHOST_CONSOLE_PORT 无效。');
  async function consoleApi(route, params) {
    const res = await request('http://127.0.0.1:' + port + '/api/' + route, {
      redirect: 'error', signal: AbortSignal.timeout(params ? 150000 : 10000),
      ...(params && { method: 'POST', headers: { 'content-type': 'application/json', 'x-codexhost-console': '1' },
        body: JSON.stringify(params) }),
    });
    const result = await res.json();
    if (!res.ok) throw Error(result.error?.message || result.error || 'CodexHost HTTP ' + res.status);
    return result;
  }
  const health = await consoleApi('health');
  if (health.service !== 'codexhost-console') throw Error('该端口不是 CodexHost 控制台。');
  const current = (await consoleApi('extensions')).extensions.find(item => item.id === id);
  if (current && (current.state !== 'valid' || !current.digest || !current.activationId))
    throw Error('现有扩展状态异常，请在 CodexHost 控制台检查。');
  const source = { type: 'localDir', localDir: path.resolve(directory) };
  const installed = current
    ? await consoleApi('extensions/update', { id, expectedDigest: current.digest,
        expectedActivationId: current.activationId, expectedVersion: version, source })
    : await consoleApi('extensions/install', { source });
  if (installed.id !== id || installed.manifest?.version !== version) throw Error('安装回执与构建版本不一致。');
  return installed;
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.some(f => !['--check', '--skip-build'].includes(f))) throw Error('仅支持 --check 和 --skip-build。');
  if (!flags.includes('--skip-build') && needsBuild()) {
    console.log('Host 构建缺失或已过期，正在重建。');
    const npm = process.env.npm_execpath;
    const build = npm ? spawnSync(process.execPath, [npm, 'run', 'build:host'], { cwd: root, stdio: 'inherit' })
      : spawnSync('npm run build:host', { cwd: root, stdio: 'inherit', shell: true });
    if (build.error || build.status !== 0 || needsBuild()) throw Error('构建失败，已停止安装。');
  }
  validateHostPackage(out);
  if (flags.includes('--check')) return console.log('已验证 Host 扩展包，未安装。');
  const installed = await installHost(out);
  console.log('酒馆书房 ' + installed.manifest.version + ' 已安装，请重新加载扩展页面。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  main().catch(error => {
    console.error(error.message);
    if (error.cause?.code === 'ECONNREFUSED') console.error('请先打开 CodexHost 控制台，或通过本地目录安装 ' + out);
    process.exitCode = 1;
  });
}
