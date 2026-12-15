import {
  RELEASE_SYNC, newVariant, newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline,
  type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule,
} from 'quickjs-emscripten';
import type { Lorebook } from '../core/types.js';
import type { Card } from './store.js';
import { loadEjsAssets } from './ejs-assets.js';

export interface HostEjsContext {
  statData: Record<string, unknown>;
  vars: Record<string, string>;
  card?: Card | null;
  lorebooks?: Lorebook[];
  userName?: string;
}

const unsafe = new Set(['__proto__', 'constructor', 'prototype']);
let engine: QuickJSWASMModule | undefined;
let bootstrap: string;
let initializing: Promise<void> | undefined;
let vm: {
  runtime: QuickJSRuntime;
  context: QuickJSContext;
  render: QuickJSHandle;
  owner: HostEjsContext['vars'];
  uses: number;
} | undefined;

// All helpers, including EJS compilation, live in QuickJS. Only JSON strings
// cross the boundary. Retain the function handle privately, off the guest global.
function bootstrapSource(lodashSrc: string, ejsSrc: string) {
  return `
var window = globalThis, self = globalThis;
${lodashSrc}
;
${ejsSrc}
;
(function render(payloadJson) {
  const { template, statData, vars, wiMap, card, user } = JSON.parse(payloadJson);
  const variables = { ...vars, stat_data: statData, display_data: statData, delta_data: {} };
  const forbidden = key => ['__proto__', 'constructor', 'prototype'].includes(key);
  function getvar(key, opts) {
    key = String(key || '').trim();
    const path = _.toPath(key);
    if (!key || path.some(forbidden)) return opts?.defaults;
    if (key === 'delta_data') return variables.delta_data;
    if (path[0] === 'stat_data' || path[0] === 'display_data') {
      path.shift();
      if (!path.length) return statData;
    } else if (Object.hasOwn(vars, key)) return vars[key];
    return _.has(statData, path) ? _.get(statData, path, opts?.defaults) : opts?.defaults;
  }
  function setvar(key, value) {
    key = String(key || '').trim();
    const path = _.toPath(key);
    if (!key || path.some(forbidden)) return;
    if (path[0] === 'stat_data') {
      if (path.length > 1) _.set(statData, path.slice(1), value);
      else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const k of Object.keys(value)) if (!forbidden(k)) statData[k] = value[k];
      }
      return;
    }
    vars[key] = String(value ?? '');
    if (key !== 'display_data' && key !== 'delta_data') variables[key] = vars[key];
  }
  function getwi(title) {
    const key = String(title || '').trim().toLowerCase();
    return Object.hasOwn(wiMap, key) ? wiMap[key] : '';
  }
  const output = ejs.render(template, {
    getvar, setvar, getwi, getchar: () => ({ ...card }), variables,
    stat_data: statData, display_data: statData, delta_data: variables.delta_data,
    user, char: card.name, _
  }, { outputFunctionName: 'print' });
  return JSON.stringify({ output, statData, vars });
})
`;
}

export function isHostEjsSandboxReady(): boolean {
  return !!engine;
}

export async function initHostEjsSandbox(): Promise<void> {
  if (engine) return;
  initializing ??= (async () => {
    const assets = loadEjsAssets();
    // The installed variant types require a Promise<ArrayBuffer>. Copy only
    // the view's bytes, even when the source is a pooled Node Buffer.
    const variant = newVariant(RELEASE_SYNC, { wasmBinary: async () => Uint8Array.from(assets.wasmBinary).buffer });
    bootstrap = bootstrapSource(assets.lodashSrc, assets.ejsSrc);
    engine = await newQuickJSWASMModuleFromVariant(variant);
  })().catch(error => {
    initializing = undefined;
    disposeHostEjsSandbox();
    throw error;
  });
  return initializing;
}

export function disposeHostEjsSandbox(): void {
  const old = vm;
  vm = undefined;
  if (!old) return;
  for (const handle of [old.render, old.context, old.runtime]) {
    try { handle.dispose(); } catch { /* Continue releasing the remaining handles. */ }
  }
}

function acquire(owner: HostEjsContext['vars']) {
  // Never share guest globals between prompts, stories or opening previews.
  if (vm && vm.owner === owner && vm.uses < 50) return vm;
  disposeHostEjsSandbox();
  if (!engine) throw Error('EJS sandbox not initialized');
  const runtime = engine.newRuntime();
  let context: QuickJSContext | undefined;
  try {
    runtime.setMemoryLimit(16 * 1024 * 1024);
    runtime.setMaxStackSize(128 * 1024);
    context = runtime.newContext();
    const result = context.evalCode(bootstrap, 'ejs-bootstrap.js');
    if (result.error) {
      result.error.dispose();
      throw Error('EJS bootstrap failed');
    }
    vm = { runtime, context, render: result.value, owner, uses: 0 };
    return vm;
  } catch (error) {
    try { context?.dispose(); } finally { runtime.dispose(); }
    throw error;
  }
}

function loreLookup(books: Lorebook[] = []) {
  const lookup: Record<string, string> = Object.create(null);
  for (const book of books) {
    for (const entry of book.entries) {
      const key = entry.comment?.trim().toLowerCase();
      if (key && !unsafe.has(key)) lookup[key] ??= entry.content;
    }
  }
  return lookup;
}

function replaceRecord(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
  Object.assign(target, source);
}

export function renderHostEjsTemplate(template: string, ctx: HostEjsContext): string {
  if (!engine || !template.includes('<%')) return template;
  try {
    const guest = acquire(ctx.vars);
    const { runtime, context, render } = guest;
    const { name = '', description = '', personality = '', scenario = '' } = ctx.card ?? {};
    const json = JSON.stringify({
      template: template.replace(/^\s*@@preprocessing\s*\r?\n?/i, ''),
      statData: ctx.statData, vars: ctx.vars, user: ctx.userName ?? 'User',
      card: { name, description, personality, scenario },
      wiMap: template.includes('getwi') ? loreLookup(ctx.lorebooks) : {},
    });
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 200));
    const payload = context.newString(json);
    let raw: string;
    try {
      const result = context.callFunction(render, context.undefined, payload);
      if (result.error) {
        result.error.dispose();
        throw Error('EJS rendering failed');
      }
      try { raw = context.getString(result.value); } finally { result.value.dispose(); }
    } finally {
      payload.dispose();
      runtime.removeInterruptHandler();
    }
    const { output, vars, statData } = JSON.parse(raw, (k, v) => unsafe.has(k) ? undefined : v);
    if (typeof output !== 'string' || ![vars, statData].every(v => v && typeof v === 'object' && !Array.isArray(v))
        || Object.values(vars).some(v => typeof v !== 'string')) throw Error('Invalid EJS result');
    replaceRecord(ctx.statData, statData);
    replaceRecord(ctx.vars, vars);
    guest.uses++;
    return output;
  } catch {
    disposeHostEjsSandbox();
    return template;
  }
}
