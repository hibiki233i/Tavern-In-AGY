import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aborted } from 'node:util';
import { z } from 'zod';
import { buildSharedExternalApiPayload, extractAssistantTextFromProxyBody } from '../agy/background-api-utils.js';
import { proxyChatApi, validateExternalProxyTargetUrl } from '../agy/external-api-proxy.js';
import { createDefaultPeriodicAnalyzerConfig } from '../core/types.js';
import { writeJson } from './store.js';

export type BackgroundExecutor = 'director' | 'external_api';
export type ProxyFn = typeof proxyChatApi;
export type ExternalTask = Omit<Parameters<typeof buildSharedExternalApiPayload>[0], 'analyzerCfg'>;

const settingsSchema = z.object({
  enabled: z.boolean(),
  url: z.string().trim(),
  model: z.string().trim().max(128),
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().positive().max(1).optional(),
  maxTokens: z.number().int().min(64).max(32768).optional(),
  reasoningEffort: z.enum(['', 'low', 'medium', 'high']).optional(),
  thinkingEnabled: z.boolean(),
}).strict();
export type ExternalApiSettings = z.infer<typeof settingsSchema>;
export const DEFAULT_EXTERNAL_API: ExternalApiSettings = {
  enabled: false, url: '', model: '', reasoningEffort: '', thinkingEnabled: false,
};

function secretsFile(dir: string) {
  const file = join(dir, 'secrets-v1.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('密钥文件必须是独立普通文件。');
  return { file, stat };
}

export function readApiKey(dir: string): string {
  const { file, stat } = secretsFile(dir);
  if (!stat) return '';
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino)
      throw Error('密钥文件已变更。');
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (data.externalApiKey === undefined) return '';
      if (typeof data.externalApiKey === 'string') return data.externalApiKey;
    }
  } catch { /* JSON parse errors can include secret fragments. */ }
  finally { closeSync(fd); }
  throw Error('密钥文件无法读取，请检查文件格式。');
}

export function writeApiKey(dir: string, apiKey: string) {
  writeJson(secretsFile(dir).file, apiKey ? { externalApiKey: apiKey } : {});
}

export function maskApiKey(key: string) {
  return !key ? '' : key.length <= 8 ? '••••' : key.slice(0, 3) + '••••' + key.slice(-4);
}

export function normalizeExternalApi(current: ExternalApiSettings, patch: unknown): ExternalApiSettings {
  const changes = settingsSchema.partial().safeParse(patch);
  if (!changes.success) throw Error('外部 API 设置无效，请检查字段和参数范围。');
  const parsed = settingsSchema.safeParse({ ...current, ...changes.data });
  if (!parsed.success) throw Error('外部 API 设置无效。');
  if (parsed.data.url) {
    const checked = validateExternalProxyTargetUrl(parsed.data.url);
    if (!checked.ok) throw Error(checked.reason);
  }
  return parsed.data;
}

export type ModelOverrides = { url?: string; apiKey?: string };
export async function testExternalModels(settings: ExternalApiSettings, savedKey: string,
  overrides: ModelOverrides = {}, proxyFn: ProxyFn = proxyChatApi) {
  const { url } = normalizeExternalApi(settings, overrides.url === undefined ? {} : { url: overrides.url });
  if (!url) throw Error('请填写外部 API 地址。');
  if (overrides.apiKey !== undefined && typeof overrides.apiKey !== 'string') throw Error('密钥格式无效。');
  // An unsaved test endpoint must not be able to collect another server's bearer token.
  const sameOrigin = settings.url && new URL(settings.url).origin === new URL(url).origin;
  const apiKey = overrides.apiKey?.trim() ?? (sameOrigin ? savedKey : '');
  const signal = AbortSignal.timeout(6500);
  try {
    const request = proxyFn({ mode: 'models_get', url, apiKey }, true, signal);
    const result = await Promise.race([request, aborted(signal, request).then(() => { throw signal.reason; })]);
    const { status, body } = result.structuredContent;
    if (status < 200 || status >= 300 || !body || typeof body !== 'object' ||
        !('data' in body) || !Array.isArray(body.data)) {
      return { ok: false, status, models: [], error: '无法获取模型列表，请检查地址与密钥。' };
    }
    const ids = new Set<string>();
    for (const item of body.data) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id && !(apiKey && id.includes(apiKey)) && !(savedKey && id.includes(savedKey))) ids.add(id);
    }
    return { ok: true, status, models: [...ids].sort().slice(0, 200) };
  } catch {
    return { ok: false, status: signal.aborted ? 504 : 502, models: [],
      error: signal.aborted ? '获取模型列表超时。' : '无法连接外部模型接口。' };
  }
}

type ExternalRun = { controller: AbortController } & (
  | { status: 'running' }
  | { status: 'completed'; text: string }
  | { status: 'failed'; error: string }
);

export class ExternalRuns {
  private readonly runs = new Map<string, ExternalRun>();

  start(key: string, { settings, apiKey, messages, modelOverride, cardGen }: ExternalTask & {
    settings: ExternalApiSettings; apiKey: string;
  }, proxyFn: ProxyFn = proxyChatApi) {
    const payload = buildSharedExternalApiPayload({
      analyzerCfg: { ...createDefaultPeriodicAnalyzerConfig(), externalApi: settings, executor: 'external_api' },
      messages, modelOverride, cardGen,
    });
    const controller = new AbortController();
    this.runs.set(key, { status: 'running', controller });
    const execute = async (): Promise<ExternalRun> => {
      try {
        const result = await proxyFn({ mode: 'generate', url: settings.url, apiKey, payload }, true, controller.signal);
        const { status, body } = result.structuredContent;
        if (status < 200 || status >= 300)
          return { controller, status: 'failed', error: `外部模型请求失败（HTTP ${status}），请检查接口设置。` };
        const text = extractAssistantTextFromProxyBody(body);
        if (!text.trim() || (apiKey && text.includes(apiKey)))
          return { controller, status: 'failed', error: '外部模型未返回可用正文。' };
        if (Buffer.byteLength(text) > 256 * 1024)
          return { controller, status: 'failed', error: '外部模型结果超过 256 KiB，未写入。' };
        return { controller, status: 'completed', text };
      } catch {
        return { controller, status: 'failed', error: '外部模型请求中断，请检查连接后重试。' };
      }
    };
    void execute().then(result => {
      if (this.runs.get(key)?.controller !== controller) return;
      // Reinsert in completion order so eviction never drops a live controller.
      this.runs.delete(key);
      this.runs.set(key, result);
      const finished = [...this.runs].filter(([, run]) => run.status !== 'running');
      if (finished.length > 16) this.runs.delete(finished[0][0]);
    });
  }

  peek(key: string) { return this.runs.get(key); }
  take(key: string) {
    const run = this.peek(key);
    this.runs.delete(key);
    return run;
  }
  abort(key: string) { this.take(key)?.controller.abort(); }
}
