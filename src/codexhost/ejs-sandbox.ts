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
  character?: Record<string, unknown>;
  lorebooks?: Lorebook[];
  userName?: string;
  checkSyntax?: boolean;
  extra?: Record<string, unknown>;
  initial?: Record<string, unknown>;
  presets?: { identifier: string; name: string; content: string }[];
  messages?: { role: string; content: string }[];
  jsonKeys?: string[];
}

// Macro variables stay strings. Preserve EJS types only within the same composition.
const typedValues = new WeakMap<HostEjsContext['vars'], Record<string, unknown>>();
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
(async function render(payloadJson) {
  const { template, statData, vars, wiMap, card, character, user, extra, presets, messages, typed, initial, checkSyntax, first } = JSON.parse(payloadJson);
  const options = { async: true, outputFunctionName: 'print' };
  if (checkSyntax) {
    try { ejs.compile(template, options); return ''; }
    catch (error) { return String(error.message).slice(0, 1024); }
  }
  const variables = { ...(first ? character : {}), ...(first ? initial : {}), ...vars, ...typed, stat_data: statData, display_data: statData, delta_data: {} };
  const forbidden = key => ['__proto__', 'constructor', 'prototype'].includes(key);
  function keys(key, opts) {
    key = String(key ?? '').trim();
    const path = Object.hasOwn(variables, key) ? [key] : _.toPath(key);
    if (opts?.index != null) path.push(String(opts.index));
    return key && !path.some(forbidden) ? path : [];
  }
  function getvar(key, opts) {
    const path = keys(key, opts);
    if (!path.length) return opts?.defaults;
    if (opts?.scope === 'character') return _.get(character, path, opts.defaults);
    return _.has(variables, path) ? _.get(variables, path, opts?.defaults) : _.get(statData, path, opts?.defaults);
  }
  function setvar(key, value, opts = {}) {
    const path = keys(key, opts);
    if (!path.length) return;
    const flags = typeof opts === 'string' ? opts : opts.flags;
    const exists = _.has(variables,path), old = _.get(variables,path);
    if ((flags === 'nx' && exists) || (flags === 'xx' && !exists)) return old;
    if (opts.merge && _.isPlainObject(value)) value = _.merge({}, old, value);
    if (path.length === 1 && path[0] === 'stat_data') {
      if (_.isPlainObject(value)) for (const k of Object.keys(value)) if (!forbidden(k)) statData[k] = value[k];
    } else _.set(variables, path, value);
    return (opts.results ?? opts) === 'old' ? old : value;
  }
  const incvar = (k,v=1,o) => setvar(k,Number(getvar(k,o) ?? 0)+Number(v),o);
  const decvar = (k,v=1,o) => incvar(k,-v,o);
  function delvar(k, index) {
    const path = keys(k,{index});
    return !!path.length && _.unset(variables,path);
  }
  const norm = key => String(key ?? '').trim().toLowerCase();
  let nesting = 0;
  async function includeTemplate(source, data) {
    if (nesting >= 12) return '';
    nesting++;
    try { return await ejs.render(source, { ...locals, ...data }, options); }
    finally { nesting--; }
  }
  function getwi(book, title, data) {
    const scoped = typeof title === 'string' || typeof title === 'number';
    const key = scoped && book ? JSON.stringify([norm(book), norm(title)]) : norm(scoped ? title : book);
    const raw = Object.hasOwn(wiMap, key) ? wiMap[key] : '';
    return raw.includes('<%') ? includeTemplate(raw, scoped ? data : title) : raw;
  }
  const getchar = () => ({ ...card });
  function getpreset(name, data) {
    const raw = presets.find(p => name instanceof RegExp ? name.test(p.name) :
      p.name === name || p.identifier === name)?.content ?? '';
    return raw.includes('<%') ? includeTemplate(raw, data) : raw;
  }
  const chat = role => messages.filter(m => !role || m.role === role).map(m => m.content);
  const getChatMessage = (i, role) => chat(role).at(i) ?? '';
  const getChatMessages = (start, end, role) => typeof end === 'number'
    ? chat(role).slice(start, end) : start > 0 ? chat(end).slice(-start) : [];
  const locals = {
    ...extra, initialVariables: initial, getvar, setvar, incvar, decvar, delvar,
    getLocalVar:getvar, setLocalVar:setvar, incLocalVar:incvar, decLocalVar:decvar, delLocalVar:delvar,
    getwi, getWorldInfo:getwi, getchar, getChara:getchar, getCharData:getchar, getpreset, getPresetPrompt:getpreset,
    getChatMessages, getChatMessage, last_message: getChatMessage(-1), last_message_id: messages.length-1,
    last_user_message:getChatMessage(-1,'user'),last_char_message:getChatMessage(-1,'assistant'),
    variables, vars:variables, stat_data: statData, display_data: statData, delta_data: variables.delta_data,
    user, char: card.name, _, parseJSON: JSON.parse,
  };
  const output = await ejs.render(template, locals, options);
  for (const k of Object.keys(vars)) if (!Object.hasOwn(variables,k)) delete vars[k];
  for (const k of Object.keys(typed)) if (!Object.hasOwn(variables,k)) delete typed[k];
  for (const [k,v] of Object.entries(variables)) {
    if (forbidden(k) || ['stat_data','display_data','delta_data'].includes(k)) continue;
    if (typeof v === 'string') { vars[k] = v; delete typed[k]; }
    else { typed[k] = v; vars[k] = JSON.stringify(v) ?? ''; }
  }
  return JSON.stringify({ output, statData, vars, typed });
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
    runtime.setMemoryLimit(32 * 1024 * 1024);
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
      lookup[String(entry.uid)] ??= entry.content;
      for (const id of [key, String(entry.uid)]) if (id)
        lookup[JSON.stringify([book.name.trim().toLowerCase(), id.toLowerCase()])] ??= entry.content;
    }
  }
  return lookup;
}

function replaceRecord(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key];
  Object.assign(target, source);
}

export function renderHostEjsTemplate(template: string, ctx: HostEjsContext): string {
  if (!engine || !template.includes('<%')) return ctx.checkSyntax ? '' : template;
  try {
    const guest = acquire(ctx.vars);
    const { runtime, context, render } = guest;
    const { name = '', description = '', personality = '', scenario = '' } = ctx.card ?? {};
    const typed = typedValues.get(ctx.vars) ?? Object.create(null);
    if (!typedValues.has(ctx.vars)) for (const key of ctx.jsonKeys ?? []) {
      if (Object.hasOwn(ctx.vars, key) && !unsafe.has(key)) {
        try { typed[key] = JSON.parse(ctx.vars[key]); } catch { /* Legacy text. */ }
      }
    }
    const json = JSON.stringify({
      first: !typedValues.has(ctx.vars), initial: ctx.initial ?? {}, checkSyntax: ctx.checkSyntax,
      typed, extra: ctx.extra ?? {}, presets: /getpreset|getPresetPrompt/.test(template) ? ctx.presets ?? [] : [],
      messages: /getChatMessage|last_/.test(template) ? ctx.messages ?? [] : [],
      template: template.replace(/^\s*@@preprocessing\s*\r?\n?/i, ''),
      statData: ctx.statData, vars: ctx.vars, user: ctx.userName ?? 'User',
      character: ctx.character ?? ctx.card?.tavernHelperVariables ?? {},
      card: { name, description, personality, scenario },
      wiMap: /getwi|getWorldInfo/.test(template) ? loreLookup(ctx.lorebooks) : {},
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
      try {
        // Await guest promises without yielding the shared runtime to another story.
        const jobs = runtime.executePendingJobs(256);
        if (jobs.error) { jobs.error.dispose(); throw Error('EJS jobs failed'); }
        if (runtime.hasPendingJob()) throw Error('EJS has unfinished tasks');
        const state = context.getPromiseState(result.value);
        if (state.type === 'rejected') { state.error.dispose(); throw Error('EJS rejected'); }
        if (state.type !== 'fulfilled') throw Error('EJS did not settle');
        try { raw = context.getString(state.value); } finally { if (!state.notAPromise) state.value.dispose(); }
      } finally { result.value.dispose(); }
    } finally {
      payload.dispose();
      runtime.removeInterruptHandler();
    }
    if (ctx.checkSyntax) return raw;
    const { output, vars, statData, typed: nextTyped } = JSON.parse(raw, (k, v) => unsafe.has(k) ? undefined : v);
    if (typeof output !== 'string' || ![vars, statData].every(v => v && typeof v === 'object' && !Array.isArray(v))
        || Object.values(vars).some(v => typeof v !== 'string')) throw Error('Invalid EJS result');
    replaceRecord(ctx.statData, statData);
    replaceRecord(ctx.vars, vars);
    typedValues.set(ctx.vars, nextTyped);
    guest.uses++;
    return output;
  } catch {
    disposeHostEjsSandbox();
    return ctx.checkSyntax ? '模板编译失败。' : template;
  }
}
