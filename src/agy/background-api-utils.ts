import type { AnalyzerGenParams } from '../core/analyzer-config.js';
import type { PeriodicAnalyzerConfig } from '../core/types.js';

/** Per-story serialization queue so concurrent external_api runs (TableDB + RUBY + manual) never race on disk writes. */
const externalRunQueues = new Map<string, Promise<unknown>>();

export function enqueueStoryWork<T>(storyKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = externalRunQueues.get(storyKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  externalRunQueues.set(
    storyKey,
    next.finally(() => {
      if (externalRunQueues.get(storyKey) === next) {
        externalRunQueues.delete(storyKey);
      }
    }),
  );
  return next;
}

export function extractAssistantTextFromProxyBody(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const data = body as Record<string, unknown>;
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const msg = first?.message as Record<string, unknown> | undefined;
  if (typeof msg?.content === 'string' && msg.content.trim()) return msg.content;
  if (Array.isArray(msg?.content)) {
    const joined = msg.content
      .map((part) =>
        part && typeof part === 'object' ? String((part as Record<string, unknown>).text ?? '') : '',
      )
      .join('');
    if (joined.trim()) return joined;
  }
  if (typeof first?.text === 'string' && first.text.trim()) return first.text;
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (typeof data.content === 'string' && data.content.trim()) return data.content;
  return '';
}

export function buildSharedExternalApiPayload(params: {
  analyzerCfg: PeriodicAnalyzerConfig;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  modelOverride?: string;
  cardGen?: AnalyzerGenParams;
}): Record<string, unknown> {
  const { analyzerCfg, messages, modelOverride, cardGen } = params;
  const ext = analyzerCfg.externalApi;
  const resolvedModel = (modelOverride || '').trim() || ext.model;
  const payload: Record<string, unknown> = {
    model: resolvedModel,
    messages,
  };

  if (cardGen?.enabled) {
    for (const k of [
      'temperature',
      'top_p',
      'top_k',
      'presence_penalty',
      'frequency_penalty',
      'max_tokens',
    ] as const) {
      if (cardGen[k] !== undefined) payload[k] = cardGen[k];
    }
    if (cardGen.reasoning_effort) {
      payload.reasoning_effort = cardGen.reasoning_effort;
    }
  }

  if (ext.temperature !== undefined) payload.temperature = ext.temperature;
  if (ext.topP !== undefined) payload.top_p = ext.topP;
  if (ext.maxTokens !== undefined) payload.max_tokens = ext.maxTokens;
  if (ext.reasoningEffort) payload.reasoning_effort = ext.reasoningEffort;

  // Only send DeepSeek-specific `thinking` block to DeepSeek endpoints/models (avoid HTTP 400 on strict OpenAI servers)
  const isDeepSeek = /api\.deepseek\.com|deepseek/i.test(`${ext.url} ${resolvedModel}`);
  if (isDeepSeek) {
    payload.thinking = { type: ext.thinkingEnabled ? 'enabled' : 'disabled' };
    if (!ext.thinkingEnabled) {
      delete payload.reasoning_effort;
    }
  }

  return payload;
}
