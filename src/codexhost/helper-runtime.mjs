// Bundled as text, executed only in an opaque child frame. No Host API lives here.
import jquery from 'jquery';
import { installTavernDom } from './tavern-dom.mjs';
import { runSlash } from './slash.mjs';
import lodash from 'lodash';
import { z } from 'zod4';
// MVU's ES module expects these globals at evaluation time, before DOMContentLoaded.
import * as Vue from 'vue/dist/vue.esm-bundler.js';
import * as YAML from 'yaml';
import { createContextEventSource, createFunctionToolRegistry, ST_EVENT_TYPES, IFRAME_EVENT_TYPES } from '../ui/st-context.ts';
import { evaluateMacros } from '../core/macro-engine.ts';
import { applyMvuUpdates } from '../core/mvu-engine.ts';
import { applyRegexScripts, parseStRegex } from '../core/regex-engine.ts';

const copy = value => structuredClone(value);
const table = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const resolveUpdate = (value, done) => value?.then ? value.then(done) : done(value);
const system = ['main', 'nsfw', 'jailbreak', 'enhanceDefinitions'];
const markers = ['worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality',
  'scenario', 'worldInfoAfter', 'dialogueExamples', 'chatHistory'];
const placement = { user_input: 1, ai_output: 2, slash_command: 3, world_info: 5, reasoning: 6 };

// Tavern Helper's default_preset: SillyTavern's placeholder prompts in their usual order, no content of its own.
const MARKER_NAMES = ['World Info (before) - 角色定义之前', 'Persona Description - 玩家描述', 'Char Description - 角色描述',
  'Char Personality - 角色性格', 'Scenario - 情景', 'World Info (after) - 角色定义之后', 'Chat Examples - 对话示例',
  'Chat History - 聊天记录'];
function defaultPreset() {
  return {
    settings: { max_context: 2000000, max_completion_tokens: 300, reply_count: 1, should_stream: false, temperature: 1,
      frequency_penalty: 0, presence_penalty: 0, repetition_penalty: 1, top_p: 1, min_p: 0, top_k: 0, top_a: 0, seed: -1,
      squash_system_messages: false, reasoning_effort: 'auto', request_thoughts: false, request_images: false,
      enable_function_calling: false, enable_web_search: false, allow_sending_images: 'disabled', allow_sending_videos: false,
      character_name_prefix: 'none', wrap_user_messages_in_quotes: false },
    prompts: markers.map((id, i) => ({ id, name: MARKER_NAMES[i], enabled: true, position: { type: 'relative' }, role: 'system' })),
    prompts_unused: [], extensions: { tavern_helper: { scripts: [], variables: {} } },
  };
}

function memoryStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: i => [...data.keys()][i] ?? null,
    getItem: k => data.get(String(k)) ?? null,
    setItem: (k, v) => data.set(String(k), String(v)),
    removeItem: k => data.delete(String(k)),
    clear: () => data.clear(),
  };
}

function resourceMethods(s, res) {
  const { character: c, preset, regex, books = [], primary = null } = res;
  const current = id => [undefined, 'current', s.charName, s.cardId].includes(id);
  const requireData = () => {
    if (!c) throw Error('请在助手面板允许读取当前资源。');
  };
  function getCharData(name) {
    if (!current(name)) return null;
    return copy({ name: s.charName, userName: s.userName, description: c?.description, personality: c?.personality,
      scenario: c?.scenario, first_mes: c?.firstMessage, alternate_greetings: c?.alternateGreetings,
      mes_example: c?.messageExample, tags: c?.tags });
  }
  function getPreset(name = 'in_use') {
    requireData();
    if (!preset || !['in_use', preset.name].includes(name)) throw Error('没有加载该预设。');
    const prompts = preset.prompts.map(p => ({
      ...p, id: p.identifier, position: p.injectionPosition === 1
        ? { type: 'in_chat', depth: p.injectionDepth, order: p.injectionOrder } : { type: 'relative' },
    }));
    return copy({ settings: preset.settings, prompts: prompts.filter(p => !p.unused),
      prompts_unused: prompts.filter(p => p.unused), extensions: { tavern_helper: { variables: preset.variables ?? {} } } });
  }
  function getTavernRegexes({ type } = {}) {
    requireData();
    return (type ? regex[type] : Object.values(regex).flat()).map(r => ({
      id: r.id, script_name: r.scriptName, enabled: !r.disabled, find_regex: r.findRegex,
      replace_string: r.replaceString, trim_strings: copy(r.trimStrings ?? []),
      source: Object.fromEntries(Object.entries(placement).map(([key, id]) => [key, r.placement.includes(id)])),
      destination: { display: !r.promptOnly, prompt: !r.markdownOnly },
      run_on_edit: !!r.runOnEdit, min_depth: r.minDepth ?? null, max_depth: r.maxDepth ?? null,
    }));
  }
  const getWorldbookNames = () => books.map(b => b.name);
  const getCharWorldbookNames = () => ({ primary, additional: getWorldbookNames().filter(n => n !== primary) });
  async function getWorldbook(name) {
    requireData();
    const book = books.find(b => b.name === name);
    if (!book) throw Error('没有加载该世界书。');
    return copy(book.entries.map(e => ({
      ...e, name: e.comment, disable: !e.enabled, secondary_keys: e.secondaryKeys,
      strategy: { type: e.constant ? 'constant' : 'selective', keys: e.keys,
        keys_secondary: { logic: ['and_any','not_all','not_any','and_all'][e.selectiveLogic], keys: e.secondaryKeys },
        scan_depth: e.scanDepth ?? 'same_as_global' },
      position: { type: e.stPosition ?? e.position, role: e.role, depth: e.depth, order: e.order },
    })));
  }
  return {
    getCharData, getCharacterNames: () => [s.charName], getCurrentCharacterName: () => s.charName,
    getCharacterIds: () => [s.cardId], getCurrentCharacterId: () => s.cardId,
    async getCharacter(id) {
      requireData();
      if (!current(id)) throw Error('只能读取当前角色。');
      return { ...getCharData(), first_messages: [c.firstMessage, ...c.alternateGreetings ?? []], worldbook: primary,
        extensions: { regex_scripts: getTavernRegexes({ type: 'character' }) } };
    },
    getCurrentPersonaName: () => s.userName, getCurrentPersonaId: () => s.personaId,
    getPersonaNames: () => [s.userName], getPersonaIds: () => s.personaId ? [s.personaId] : [],
    getPersona(id = 'current') {
      requireData();
      if (id !== 'current' && id !== s.personaId) throw Error('只能读取当前人设。');
      return { name: s.userName, description: res.persona, avatar_id: s.personaId };
    },
    getPreset, getPresetNames: () => s.presetName ? [s.presetName] : [], getLoadedPresetName: () => s.presetName,
    isPresetNormalPrompt: p => !system.includes(p.id) && !markers.includes(p.id),
    isPresetSystemPrompt: p => system.includes(p.id), isPresetPlaceholderPrompt: p => markers.includes(p.id),
    getWorldbookNames, getCharWorldbookNames, getWorldbook, getLorebooks: getWorldbookNames,
    getCharLorebooks: getCharWorldbookNames, getCurrentCharPrimaryLorebook: () => primary,
    getLorebookEntries: async name => (await getWorldbook(name)).map(e => ({ ...e, position: e.position.type })),
    getTavernRegexes, isCharacterTavernRegexesEnabled: () => !!regex?.character.some(r => !r.disabled),
  };
}


const ROLES = ['system', 'user', 'assistant'];
const roleOf = role => ROLES.includes(role) ? role : 'system';
// Values crossing frames must be plain JSON: functions and DOM nodes would throw on postMessage.
const plain = value => { try { return JSON.parse(JSON.stringify(value ?? null)); } catch { return null; } };
const isLibraryKey = key => key === 'global' || key === 'character' || /^(script|extension):/.test(key);
const TOOL_ROUNDS = 5;

// A Tavern Helper worldbook entry in its documented shape, from either the new or the legacy form.
function bookEntry(e) {
  const v = table(e);
  const position = table(v.position);
  return {
    ...v, uid: v.uid, name: String(v.name ?? v.comment ?? ''),
    enabled: typeof v.enabled === 'boolean' ? v.enabled : typeof v.disable === 'boolean' ? !v.disable : true,
    content: String(v.content ?? ''),
    strategy: {
      type: v.strategy?.type ?? (v.constant ? 'constant' : 'selective'),
      keys: v.strategy?.keys ?? v.keys ?? [],
      keys_secondary: v.strategy?.keys_secondary ?? { logic: 'and_any', keys: v.secondary_keys ?? v.secondaryKeys ?? [] },
      scan_depth: v.strategy?.scan_depth ?? 'same_as_global',
    },
    position: typeof v.position === 'string'
      ? { type: v.position, role: v.role ?? 'system', depth: v.depth ?? 4, order: v.order ?? 100 }
      : { type: 'after_character_definition', role: 'system', depth: 4, order: 100, ...position },
  };
}

export function startHelper(initial, resources, scripts, resident = true) {
  const shell = window.parent;
  let s = initial;
  const access = () => table(s.helperAccess);
  const events = createContextEventSource();
  const notify = (...args) => events.emit(...args).catch(console.error);
  const tools = createFunctionToolRegistry(() => ({ function_calling: access().toolCalls === true }));
  const waiters = new Map();
  const pending = new Map();
  let sequence = 0;
  const bridge = window.TavernBridge;
  const last = () => s.messages.at(-1).message_id;
  const normalize = id => id === 'latest' || id == null ? last() : Number(id) < 0 ? last() + 1 + Number(id) : Number(id);
  const current = () => s.messages.findLast(m => m.floor === s.floorIndex)?.message_id ?? last();
  const resource = resourceMethods(s, resources);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const report = message => {
    const output = document.getElementById('ts-log');
    if (output) output.textContent = String(message?.message ?? message).slice(0, 400);
    else console.warn(message);
  };
  for (const key of ['localStorage', 'sessionStorage']) {
    try { Object.defineProperty(window, key, { configurable: true, value: memoryStorage() }); } catch {}
  }

  // ---------- calls to the reader, through the shell. The reader checks each against the story's switches.
  const calls = new Map();
  let callSequence = 0;
  function rpc(method, params = {}, timeout = 130000, sourceRevision = method === 'messages' ? s.revision : undefined) {
    const id = ++callSequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { calls.delete(id); reject(Error('酒馆助手请求没有得到回应。')); }, timeout);
      calls.set(id, (error, result) => { clearTimeout(timer); calls.delete(id); error ? reject(Error(error)) : resolve(result); });
      shell.postMessage({ type: 'ts:bridge-act', action: 'rpc', payload: { id, method, params: plain(params), ...(sourceRevision !== undefined && { sourceRevision }) } }, '*');
    });
  }
  const tell = (method, params) =>
    shell.postMessage({ type: 'ts:bridge-act', action: 'rpc', payload: { id: 0, method, params: plain(params) } }, '*');

  function review(kind, value) {
    const request = ++sequence;
    if (new TextEncoder().encode(JSON.stringify({ kind, value, request, revision: s.revision })).length > 64 * 1024)
      return Promise.reject(Error('助手修改超过 64 KiB。'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(request); reject(Error('助手修改未获确认。')); }, 120000);
      pending.set(request, error => { clearTimeout(timer); error ? reject(Error(error)) : resolve(); });
      shell.postMessage({ type: 'ts:bridge-act', action: 'review', payload: { kind, value, request, revision: s.revision } }, '*');
    });
  }

  // ---------- variables. Library scopes (global, character, script, extension) are saved as they change;
  // chat, message and preset scopes are saved directly only with that switch on, otherwise they wait for review.
  const stored = table(resources.variables);
  const persisted = new Map([['global', table(stored.global)], ['character', table(stored.character)],
    ['preset', table(resources.preset?.variables)]]);
  for (const [id, value] of Object.entries(table(stored.extension))) persisted.set('extension:' + id, table(value));
  for (const [id, value] of Object.entries(table(stored.script))) persisted.set('script:' + id, table(value));
  let messageVars = table(stored.message);
  let messageEpoch = 0;
  const scopes = new Map();
  const flushes = new Map();
  // The chat rows exposed below are snapshots. saveChat waits for writes made
  // through the helper APIs, never writes a reconstructed chat over the archive.
  const chatSaves = new Set();
  function trackChatSave(promise) {
    chatSaves.add(promise);
    const done = () => chatSaves.delete(promise);
    promise.then(done, done);
    return promise;
  }
  async function saveChat() {
    const pending = [...chatSaves];
    for (const [key, item] of flushes) {
      if (key !== 'chat' && !key.startsWith('message:')) continue;
      clearTimeout(item.timer);
      pending.push(item.flush());
    }
    for (const [key, item] of reviews) {
      if (!key.startsWith('message:')) continue;
      clearTimeout(item.timer);
      item.ready = true;
      item.receipt ??= new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
      pending.push(item.receipt);
    }
    void drainReviews();
    await Promise.all(pending);
  }
  function save(key, value = readScope(key), revision, sourceRevision = s.revision) {
    const at = key.indexOf(':');
    const scope = at < 0 ? key : key.slice(0, at), rest = at < 0 ? undefined : key.slice(at + 1);
    const params = { scope, value, revision };
    if (scope === 'character') params.scopeId = s.cardId;
    else if (scope === 'script' || scope === 'extension') params.scopeId = rest;
    else if (scope === 'message') params.messageId = Number(rest);
    const write = rpc('store', params, 130000, revision ?? sourceRevision);
    return scope === 'message' || scope === 'chat' ? trackChatSave(write) : write;
  }
  // The reader has one confirmation panel. Snapshot each replacement before
  // showing it, and advance queued revisions only on our own acknowledged save.
  const reviews = new Map();
  let reviewing;
  async function drainReviews() {
    if (reviewing) return;
    try {
      for (;;) {
        const item = [...reviews.values()].find(entry => entry.ready);
        if (!item) return;
        const { key, value, revision } = item;
        reviews.delete(key);
        reviewing = item;
        try {
          const result = await save(key, value, revision);
          item.resolve?.();
          if (Number.isSafeInteger(result?.revision)) {
            for (const queued of reviews.values()) {
              if (queued.revision === revision) queued.revision = result.revision;
            }
          }
        } catch (error) { item.reject?.(error); report(error); }
      }
    } finally { reviewing = undefined; }
  }
  function cancelDraft(key) {
    const item = reviews.get(key) ?? flushes.get(key);
    if (item) {
      clearTimeout(item.timer);
      item.reject?.(Error('周目或变量已更新，待保存的修改已取消。'));
      reviews.delete(key);
      flushes.delete(key);
      report('周目或变量已更新，待保存的修改已取消。');
    }
    scopes.delete(key);
  }
  function cancelMessageDrafts() {
    messageEpoch++;
    for (const key of new Set([...scopes.keys(), ...reviews.keys(), ...flushes.keys()]))
      if (key.startsWith('message:')) cancelDraft(key);
  }
  function persist(key, previous) {
    if (!isLibraryKey(key) && !access().directWrite) {
      if (!resident || (key !== 'preset' && !key.startsWith('message:'))) return;
      const value = readScope(key);
      // A state-only edit must never propose clearing ordinary message variables.
      if (key.startsWith('message:') && Object.hasOwn(value, 'stat_data')) {
        const stateChanged = !same(value.stat_data, previous?.stat_data);
        delete value.stat_data;
        if (stateChanged && !Object.keys(value).length) return;
        if (previous) {
          delete previous.stat_data;
          if (same(previous, value)) return;
        }
      }
      const queued = reviews.get(key);
      if (queued && queued.revision === s.revision && same(queued.value, value)) return;
      clearTimeout(queued?.timer);
      queued?.reject?.(Error('变量已被更新的修改替代。'));
      if (reviewing?.key === key && same(reviewing.value, value)) {
        reviews.delete(key);
        return;
      }
      const item = { key, value, revision: s.revision, ready: false };
      reviews.set(key, item);
      item.timer = setTimeout(() => { item.ready = true; void drainReviews(); }, 200);
      return;
    }
    if (!isLibraryKey(key) && key !== 'chat' && key !== 'preset' && !key.startsWith('message:')) return;
    clearTimeout(flushes.get(key)?.timer);
    const value = readScope(key), revision = s.revision;
    const flush = () => {
      flushes.delete(key);
      return save(key, value, undefined, revision);
    };
    const timer = setTimeout(() => flush().catch(report), 200);
    flushes.set(key, { timer, flush });
  }
  function chatValue() {
    const keys = new Set(Array.isArray(s.jsonKeys) ? s.jsonKeys : []);
    return Object.fromEntries(Object.entries(table(s.chatVariables)).map(([k, v]) => {
      if (keys.has(k)) try { return [k, JSON.parse(v)]; } catch {}
      return [k, v];
    }));
  }
  function readScope(key) {
    if (key === 'combined') return { ...readScope('chat'), ...readScope('message:' + last()) };
    if (scopes.has(key)) return copy(scopes.get(key));
    if (persisted.has(key)) return copy(persisted.get(key));
    if (key === 'chat') return chatValue();
    if (key.startsWith('message:')) {
      const id = Number(key.slice(8));
      const value = copy(table(messageVars[id]));
      if (id === last()) value.stat_data = copy(s.statData);
      return value;
    }
    return {};
  }

  const activeSwipe = m => m.swipe ?? (m.message_id === 0 ? s.greetingIndex : 0) ?? 0;
  // Floors the reader hid from the context. Scripts can still read them, flagged; nothing built for a
  // model here picks them up.
  const unhidden = () => s.messages.filter(m => !m.hidden);
  function getChatMessages(range = '0-{{lastMessageId}}', options = {}) {
    const match = /^\s*(-?\d+)\s*(?:-\s*(-?\d+))?\s*$/.exec(String(range).replace(/{{lastMessageId}}/gi, String(last())));
    if (!match) return [];
    const from = normalize(match[1]), to = normalize(match[2] ?? match[1]);
    const shown = m => options.hide_state === 'hidden' ? !!m.hidden : options.hide_state !== 'unhidden' || !m.hidden;
    return s.messages.filter(m => m.message_id >= from && m.message_id <= to && shown(m) &&
      (!options.role || options.role === 'all' || m.role === options.role)).map(m => {
      const { message_id, role, name, message } = m;
      const data = readScope('message:' + message_id);
      const base = { message_id, role, name, is_hidden: !!m.hidden };
      if (!options.include_swipes) return { ...base, message, data, extra: {} };
      // The synchronous snapshot contains display text only. Never synthesize missing drafts.
      const opening = message_id === 0 && resources.character;
      const swipe_id = activeSwipe(m);
      const count = message_id === 0 ? s.greetingCount : m.swipeCount;
      const swipes = opening ? [opening.firstMessage, ...opening.alternateGreetings ?? []]
        : Array(Math.max(swipe_id + 1, count ?? 1)).fill(null);
      swipes[swipe_id] = message;
      return { ...base, swipes_partial: true, swipe_id, swipes, swipes_data: swipes.map((_, i) => i === swipe_id ? data : {}), swipes_info: swipes.map(() => ({})) };
    });
  }

  // ---------- messages: each change becomes floors on the reader's side, reviewed unless direct writes are on
  const messageChange = change => trackChatSave(rpc('messages', { change }));
  // Hiding is the reader's own control. Saying yes without doing it would leave a script believing
  // something stays out of the context when it does not.
  const noHiding = () => Error('脚本暂不能修改楼层的隐藏状态，请在书房里隐藏或恢复。');
  async function setChatMessages(rows) {
    if (!Array.isArray(rows) || !rows.length) throw TypeError('需要消息列表。');
    if (rows.some(item => {
      if (item?.is_hidden === undefined) return false;
      const old = s.messages.find(m => m.message_id === normalize(item.message_id));
      return old && !!item.is_hidden !== !!old.hidden;
    })) throw noHiding();
    const row = rows[0];
    const currentRow = getChatMessages(-1)[0];
    // The old path, kept: a lone edit of the latest reply is a review of that text.
    if (!access().directWrite && rows.length === 1 && row && last() && Number.isInteger(row.message_id) &&
        normalize(row.message_id) === last() && typeof row.message === 'string' &&
        Object.keys(row).every(k => ['message', 'message_id'].includes(k) || (Object.hasOwn(currentRow, k) && same(currentRow[k], row[k]))))
      return review('message', row.message);
    for (const item of rows) {
      const id = normalize(item?.message_id);
      const old = s.messages.find(m => m.message_id === id);
      if (!old) throw Error('消息未载入：' + item?.message_id);
      const change = { op: 'set', id };
      if (typeof item.message === 'string' && item.message !== old.message) change.message = item.message;
      if (typeof item.name === 'string' && item.name !== old.name) change.name = item.name;
      if (item.swipes_partial) {
        const snapshot = getChatMessages(id, { include_swipes: true })[0];
        if (!['swipes', 'swipes_data', 'swipes_info'].every(k => same(item[k], snapshot[k])))
          throw Error('候选仅为部分展示，不能覆盖。请用 message 修改正文或显式提供完整候选列表。');
      } else if (Array.isArray(item.swipes)) {
        if (item.swipes.some(v => v == null)) throw Error('不能写入不完整的候选列表。');
        change.swipes = item.swipes.map(String);
      }
      if (Number.isInteger(item.swipe_id) && item.swipe_id !== activeSwipe(old)) change.swipeId = item.swipe_id;
      if (id === 0 && (change.message !== undefined || change.swipes)) throw Error('开场白只能切换版本，不能改写。');
      if (Object.keys(change).length > 2) await messageChange(change);
      if (item.data && table(item.data) === item.data) {
        const key = 'message:' + id;
        const previous = readScope(key);
        scopes.set(key, copy(item.data));
        persist(key, previous);
      }
    }
  }
  const setChatMessage = (fields, messageId, { swipe_id } = {}) => setChatMessages([{
    ...(typeof fields === 'string' ? { message: fields } : table(fields)), message_id: messageId ?? last(),
    ...(Number.isInteger(swipe_id) && { swipe_id }) }]);
  async function createChatMessages(rows, { insert_before = 'end' } = {}) {
    if (!Array.isArray(rows) || !rows.length) throw TypeError('需要消息列表。');
    if (rows.some(r => r?.is_hidden)) throw noHiding();
    const messages = rows.map(r => ({ role: r?.role === 'user' ? 'user' : 'assistant', message: String(r?.message ?? ''),
      ...(typeof r?.name === 'string' && { name: r.name }) }));
    const before = insert_before === 'end' || insert_before == null ? null : normalize(insert_before);
    await messageChange({ op: 'create', before, messages });
  }
  const deleteChatMessages = async ids => { await messageChange({ op: 'delete', ids: [].concat(ids).map(normalize) }); };

  function keyOf(option = {}, id) {
    const { type = 'combined', message_id, script_id, extension_id } = option;
    if (type === 'message') {
      const index = normalize(message_id);
      if (!s.messages.some(m => m.message_id === index)) throw Error('消息未载入。');
      return 'message:' + index;
    }
    if (type === 'script') return 'script:' + (script_id ?? id);
    if (type === 'extension') return 'extension:' + String(extension_id).trim();
    return type;
  }
  function variables(id) {
    const getVariables = option => readScope(keyOf(option, id));
    function replaceVariables(value, option) {
      if (table(value) !== value) throw TypeError('变量必须是对象。');
      value = checkedVariables(value, option);
      const key = keyOf(option, id);
      if (key === 'combined') {
        const { stat_data, ...chat } = value;
        scopes.set('chat', copy(chat));
        persist('chat');
        if (stat_data) {
          const message = 'message:' + last();
          scopes.set(message, { ...readScope(message), stat_data: copy(stat_data) });
          if (access().directWrite) persist(message);
        }
      } else {
        const previous = key.startsWith('message:') ? readScope(key) : undefined;
        (isLibraryKey(key) || key === 'preset' ? persisted : scopes).set(key, copy(value));
        persist(key, previous);
      }
      drawButtons();
    }
    function updateVariablesWith(fn, option) {
      const key = keyOf(option, id);
      const local = key === 'chat' || key === 'combined' || key.startsWith('message:');
      const check = unchanged(local ? scopes : persisted, key);
      const revision = s.revision, epoch = messageEpoch;
      const before = getVariables(option);
      const original = local && copy(before);
      return resolveUpdate(fn(before), value => {
        check();
        if (keyOf(option, id) !== key || (local && (revision !== s.revision || epoch !== messageEpoch ||
            !same(original, getVariables(option))))) throw Error('周目或变量已更新，请重新读取后再保存。');
        replaceVariables(value, option);
        return copy(value);
      });
    }
    return {
      getVariables, replaceVariables, updateVariablesWith,
      getAllVariables: () => lodash.merge({}, ...['global', 'preset', 'character', 'chat', 'script', 'message'].map(type => getVariables({ type }))),
      getVariable: (key, option) => lodash.get(getVariables(option), key),
      insertVariables: (v, opt) => updateVariablesWith(old => lodash.defaultsDeep(old, v), opt),
      insertOrAssignVariables: (v, opt) => updateVariablesWith(old => lodash.merge(old, v), opt),
      deleteVariable(path, opt) {
        const value = getVariables(opt);
        const deleted = lodash.has(value, path) && lodash.unset(value, path);
        if (deleted) replaceVariables(value, opt);
        return { variables: value, delete_occurred: deleted };
      },
    };
  }
  function macroContext() {
    return { char: s.charName, user: s.userName, persona: resources.persona, scenario: resources.character?.scenario,
      vars: readScope('chat'), globalVars: readScope('global'), statData: readScope('message:' + last()).stat_data,
      lastUserMessage: unhidden().findLast(m => m.role === 'user')?.message,
      lastCharMessage: unhidden().at(-1)?.message ?? '', lastMessage: unhidden().at(-1)?.message ?? '', lastMessageId: last() };
  }
  // registerMacroLike(): a script's own {{…}}-style replacements, run after the built-in macros.
  const macroLikes = [];
  const substitute = text => macroLikes.reduce((out, { regex, replace }) => out.replace(regex, (match, ...rest) => {
    try { return String(replace({}, match, ...rest)); } catch (error) { report(error); return match; }
  }), evaluateMacros(String(text), macroContext()));
  const buttonEvent = (id, name) => JSON.stringify(['button', id, name]);
  const buttons = new Map();
  for (const script of scripts) {
    if (!persisted.has('script:' + script.id)) persisted.set('script:' + script.id, script.data ?? {});
    buttons.set(script.id, script.button?.enabled ? script.button.buttons : []);
  }
  function drawButtons() {
    const bar = document.getElementById('ts-buttons');
    if (!bar) return;
    bar.replaceChildren();
    function add(label, callback) {
      const node = document.createElement('button');
      node.textContent = label;
      node.onclick = () => Promise.resolve().then(callback).catch(report);
      bar.append(node);
    }
    for (const [id, items] of buttons) {
      for (const item of items) if (item.visible !== false) add(item.name, () => events.emit(buttonEvent(id, item.name)));
    }
    if (access().directWrite) return;
    if (scopes.has('chat')) add('提交聊天变量', () => review('chat', readScope('chat')));
    const key = 'message:' + last();
    if (scopes.has(key) && readScope(key).stat_data) add('提交状态', () => review('state', readScope(key).stat_data));
  }
  function scriptMethods(script) {
    const { id, name } = script;
    const getButtonEvent = label => buttonEvent(id, label);
    const getScriptButtons = () => copy(buttons.get(id) ?? []);
    const replaceScriptButtons = items => {
      buttons.set(id, items.filter(i => typeof i?.name === 'string').map(i => ({ name: i.name, visible: i.visible !== false })));
      drawButtons();
    };
    return {
      ...variables(id), getScriptName: () => name, getScriptId: () => id, getScriptInfo: () => script.info ?? '',
      replaceScriptInfo: info => { script.info = String(info); },
      getButtonEvent, eventOnButton: (label, fn) => events.on(getButtonEvent(label), fn),
      getScriptButtons, replaceScriptButtons,
      updateScriptButtonsWith: fn => resolveUpdate(fn(getScriptButtons()), list => { replaceScriptButtons(list); return getScriptButtons(); }),
      appendInexistentScriptButtons: list => replaceScriptButtons(lodash.uniqBy([...getScriptButtons(), ...list], 'name')),
      getIframeName: () => 'ts-' + id + '-' + current(),
    };
  }

  // ---------- worldbooks and presets: written through the reader, then kept here so reads see them at once
  // An async updater can yield to another script in this very frame. Its old
  // value must never be submitted against the other script's newer receipt.
  function unchanged(cache, key) {
    const before = cache.get(key);
    return () => {
      if (cache.get(key) !== before) throw Error('资源已变更，请重新读取后再保存。');
    };
  }
  const writing = new Set();
  async function commit(key, send, accept) {
    if (writing.has(key)) throw Error('该资源正在保存，请等待完成后重新读取。');
    writing.add(key);
    try { accept(await send()); }
    finally { writing.delete(key); }
  }
  const bookEdits = new Map();
  let loadedPreset = s.presetName;
  const presetEdits = new Map();
  function worldbookNames() {
    const names = new Set(resource.getWorldbookNames());
    for (const [name, entries] of bookEdits) entries ? names.add(name) : names.delete(name);
    return [...names];
  }
  async function readBook(name) {
    if (!bookEdits.has(name)) return resource.getWorldbook(name);
    const entries = bookEdits.get(name);
    if (!entries) throw Error('没有加载该世界书。');
    return copy(entries);
  }
  function withUids(entries, taken = []) {
    if (!Array.isArray(entries)) throw TypeError('世界书条目必须是列表。');
    let next = Math.max(-1, ...[...taken, ...entries].map(e => Number(e?.uid)).filter(Number.isInteger)) + 1;
    return entries.map(e => bookEntry({ ...table(e), uid: e?.uid ?? next++ }));
  }
  async function writeBook(op, name, entries = []) {
    if (op === 'replace' && name === chatBook && !bookEdits.has(name) && !resource.getWorldbookNames().includes(name))
      throw Error('未读取聊天世界书，不能整本覆盖。请先允许读取当前资源并重载，或只追加条目。');
    const list = copy(withUids(entries));
    await commit('book:' + name, () => rpc('worldbook', { op, name, entries: list }), () => bookEdits.set(name, list));
    return true;
  }
  const replaceWorldbook = (name, entries) => writeBook('replace', name, entries);
  const createWorldbook = (name, entries = []) => writeBook('create', name, entries);
  async function deleteWorldbook(name) {
    await commit('book:' + name, () => rpc('worldbook', { op: 'delete', name }), () => bookEdits.set(name, null));
    return true;
  }
  async function createWorldbookEntries(name, entries) {
    const readable = bookEdits.has(name) || resource.getWorldbookNames().includes(name);
    if (!readable && (!chatBook || name !== chatBook)) throw Error('没有加载该世界书。');
    const check = unchanged(bookEdits, name);
    const old = readable ? await readBook(name) : null;
    check();
    const added = copy(withUids(entries, old ?? []));
    // For a blind append, let the host assign fresh IDs without probing existing ones.
    const delta = old ? added : added.map(({ uid, ...entry }) => entry);
    const append = () => rpc('worldbook', { op: 'append', name, entries: delta });
    const accept = result => {
      added.forEach((entry, i) => {
        const uid = result?.uids?.[i];
        if (uid !== undefined && String(entry.uid) !== uid) entry.uid = uid;
      });
      if (old) bookEdits.set(name, [...old, ...added]);
    };
    // Blind appends can run concurrently and never populate the read cache.
    if (old) await commit('book:' + name, append, accept);
    else accept(await append());
    return { worldbook: old ? await readBook(name) : null, new_entries: copy(added) };
  }
  async function deleteWorldbookEntries(name, predicate) {
    const check = unchanged(bookEdits, name);
    const old = await readBook(name);
    const deleted = old.filter(e => predicate(e));
    check();
    await replaceWorldbook(name, old.filter(e => !deleted.includes(e)));
    return { worldbook: await readBook(name), deleted_entries: deleted };
  }
  function readPreset(name = 'in_use') {
    const key = name === 'in_use' ? loadedPreset : name;
    if (presetEdits.get(key) === null) throw Error('没有加载该预设。');
    const value = presetEdits.has(key) ? copy(presetEdits.get(key)) : resource.getPreset(name);
    if (key === loadedPreset && value?.extensions?.tavern_helper)
      value.extensions.tavern_helper.variables = readScope('preset');
    return value;
  }
  async function writePreset(op, name, preset) {
    preset = copy(preset);
    const key = name === 'in_use' ? loadedPreset : name;
    await commit('preset:' + key, () => rpc('preset', { op, name, preset }), () => presetEdits.set(key, preset));
    return true;
  }
  const worldbooks = {
    getWorldbookNames: worldbookNames, getLorebooks: worldbookNames, getWorldbook: readBook,
    getLorebookEntries: async name => (await readBook(name)).map(e => ({ ...e, comment: e.name, keys: e.strategy.keys,
      position: e.position.type, disable: !e.enabled })),
    replaceWorldbook, createWorldbook, deleteWorldbook, createWorldbookEntries, deleteWorldbookEntries,
    async createOrReplaceWorldbook(name, entries = []) {
      return worldbookNames().includes(name) ? replaceWorldbook(name, entries)
        : createWorldbook(name, entries).catch(() => replaceWorldbook(name, entries));
    },
    async updateWorldbookWith(name, fn) {
      const check = unchanged(bookEdits, name);
      const next = await fn(await readBook(name));
      check();
      await replaceWorldbook(name, next);
      return readBook(name);
    },
    async rebindCharWorldbooks(_character, { primary, additional = [] } = {}) {
      await rpc('worldbook', { op: 'bind', primary, additional });
    },
    createLorebook: name => createWorldbook(name),
    deleteLorebook: name => deleteWorldbook(name),
    createLorebookEntries: async (name, entries) =>
      ({ new_uids: (await createWorldbookEntries(name, entries)).new_entries.map(e => e.uid) }),
    async setLorebookEntries(name, entries) {
      const patches = new Map(entries.map(e => [String(e.uid), e]));
      const check = unchanged(bookEdits, name);
      const old = await readBook(name);
      check();
      await replaceWorldbook(name, old.map(e => {
        const patch = patches.get(String(e.uid));
        if (!patch) return e;
        const merged = bookEntry({ ...e, ...patch, name: patch.comment ?? patch.name ?? e.name,
          enabled: patch.enabled ?? (typeof patch.disable === 'boolean' ? !patch.disable : e.enabled) });
        if (!patch.strategy) merged.strategy = { ...e.strategy, ...(patch.keys && { keys: patch.keys }),
          ...(typeof patch.constant === 'boolean' && { type: patch.constant ? 'constant' : 'selective' }) };
        return merged;
      }));
    },
    deleteLorebookEntries: (name, uids) => deleteWorldbookEntries(name, e => [].concat(uids).map(String).includes(String(e.uid))),
    getPreset: readPreset, getLoadedPresetName: () => loadedPreset,
    loadPreset: async name => { await rpc('preset', { op: 'load', name }); return true; },
    replacePreset: (name, preset) => writePreset('replace', name, preset),
    createPreset: (name, preset = { prompts: [] }) => writePreset('create', name, preset),
    createOrReplacePreset: (name, preset) => writePreset('create', name, preset).catch(() => writePreset('replace', name, preset)),
    async deletePreset(name) {
      const key = name === 'in_use' ? loadedPreset : name;
      await commit('preset:' + key, () => rpc('preset', { op: 'delete', name }), () => presetEdits.set(key, null));
      return true;
    },
    async updatePresetWith(name, fn) {
      const check = unchanged(presetEdits, name === 'in_use' ? loadedPreset : name);
      const next = await fn(readPreset(name));
      check();
      await writePreset('replace', name, next);
      return readPreset(name);
    },
    setPreset: async (name, partial) => writePreset('replace', name, lodash.merge(readPreset(name), partial)),
  };

  // ---------- library writes beyond worldbook entries and presets. Each goes through the reader like the rest.
  const lore = table(resources.lore);
  let chatBook = typeof lore.chat === 'string' ? lore.chat : null;
  let globalBooks = Array.isArray(lore.global) ? [...lore.global] : [];
  const loreFlags = { recursive: lore.recursive !== false, match_whole_words: lore.wholeWords !== false };
  const library = op => params => rpc('library', { op, ...params });
  const requireRead = () => { if (!resources.character) throw Error('请在助手面板允许读取当前资源。'); };
  const currentChat = name => {
    if (name !== undefined && name !== 'current') throw Error('只能操作当前聊天。');
  };
  async function getOrCreateChatWorldbook(chat = 'current', name) {
    currentChat(chat);
    if (chatBook) return chatBook;
    const result = await library('chatBook')({ create: true, ...(typeof name === 'string' && { name }) });
    chatBook = result?.name ?? null;
    if (chatBook && result.created === true) bookEdits.set(chatBook, []);
    return chatBook;
  }
  async function rebindChatWorldbook(chat = 'current', name) {
    currentChat(chat);
    await library('chatBook')({ name: name ?? null });
    chatBook = name ?? null;
  }
  async function rebindGlobalWorldbooks(names) {
    if (!Array.isArray(names)) throw TypeError('需要世界书名称列表。');
    await library('globalBooks')({ names });
    globalBooks = [...new Set(names.map(String))];
  }
  const lorebookSettings = () => ({ selected_global_lorebooks: [...globalBooks], scan_depth: 2, context_percentage: 25,
    budget_cap: 0, min_activations: 0, max_depth: 0, max_recursion_steps: 0, insertion_strategy: 'character_first',
    include_names: true, recursive: loreFlags.recursive, case_sensitive: false, match_whole_words: loreFlags.match_whole_words,
    use_group_scoring: false, overflow_alert: false });
  function setLorebookSettings(settings = {}) {
    const next = table(settings);
    library('loreSettings')({ settings: next }).then(() => {
      if (Array.isArray(next.selected_global_lorebooks)) globalBooks = next.selected_global_lorebooks.map(String);
      for (const key of ['recursive', 'match_whole_words']) if (typeof next[key] === 'boolean') loreFlags[key] = next[key];
    }, report);
  }

  // Regexes in Tavern Helper's own shape, replaced a whole kind at a time.
  const regexEdits = new Map();
  function getTavernRegexes(option = {}) {
    const type = table(option).type;
    if (type && regexEdits.has(type)) return copy(regexEdits.get(type));
    const all = resource.getTavernRegexes(option);
    if (type) return all;
    return [...['global', 'preset', 'character'].flatMap(kind => regexEdits.has(kind) ? copy(regexEdits.get(kind))
      : resource.getTavernRegexes({ type: kind }))];
  }
  async function replaceTavernRegexes(regexes, option = {}) {
    const type = table(option).type ?? 'character';
    if (!Array.isArray(regexes)) throw TypeError('需要正则列表。');
    regexes = copy(regexes);
    await commit('regex:' + type, () => library('regex')({ type, regexes }), () => regexEdits.set(type, regexes));
  }
  function updateTavernRegexesWith(fn, option = {}) {
    const check = unchanged(regexEdits, table(option).type ?? 'character');
    return resolveUpdate(fn(getTavernRegexes(option)), async next => {
      check();
      await replaceTavernRegexes(next, option);
      return getTavernRegexes(option);
    });
  }

  // The current character: its card text, regexes, scripts and variables.
  const isCurrent = name => [undefined, 'current', s.charName, s.cardId].includes(name);
  function characterPatch(character) {
    const c = table(character), patch = {};
    if (typeof c.name === 'string') patch.name = c.name;
    if (typeof c.description === 'string') patch.description = c.description;
    if (Array.isArray(c.first_messages)) {
      const [first = '', ...rest] = c.first_messages.map(String);
      patch.firstMessage = first;
      patch.alternateGreetings = rest;
    }
    for (const [from, to] of [['personality', 'personality'], ['scenario', 'scenario'], ['mes_example', 'messageExample'],
      ['system_prompt', 'systemPrompt'], ['post_history_instructions', 'postHistoryInstructions']])
      if (typeof c[from] === 'string') patch[to] = c[from];
    return patch;
  }
  async function replaceCharacter(name, character) {
    if (!isCurrent(name)) throw Error('只能修改当前角色。其它角色在这里是另外的故事。');
    const c = table(character), extensions = table(c.extensions), helper = table(extensions.tavern_helper);
    const patch = characterPatch(c);
    if (Object.keys(patch).length) await library('character')({ patch });
    if (Array.isArray(extensions.regex_scripts)) await replaceTavernRegexes(extensions.regex_scripts, { type: 'character' });
    if (Array.isArray(helper.scripts)) await replaceScriptTrees(helper.scripts, { type: 'character' });
    if (table(helper.variables) === helper.variables) api.replaceVariables(helper.variables, { type: 'character' });
    if (c.worldbook !== undefined) await rpc('worldbook', { op: 'bind', primary: c.worldbook ?? null,
      additional: resource.getCharWorldbookNames().additional });
  }
  async function createCharacter(name, character = {}) {
    if (isCurrent(name)) throw Error('已有同名角色。');
    const c = table(character), first = Array.isArray(c.first_messages) ? c.first_messages.map(String) : [];
    const data = { name: String(name).replace(/\.png$/i, ''), description: String(c.description ?? ''),
      first_mes: first[0] ?? '', alternate_greetings: first.slice(1), creator: String(c.creator ?? ''),
      creator_notes: String(c.creator_notes ?? ''), character_version: String(c.version ?? ''),
      extensions: plain(table(c.extensions)) };
    await library('createCharacter')({ json: JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data }) });
    return true;
  }

  // Personas, read from the expanded bundle when the player allowed it.
  const personaList = () => Array.isArray(resources.personas) ? resources.personas
    : [{ id: s.personaId, name: s.userName, description: resources.persona ?? '' }];
  const personaNamed = name => {
    const matches = personaList().filter(p => p.name === name);
    if (matches.length > 1) throw Error('存在同名人设，请使用人设编号。');
    return matches[0];
  };
  const personaOf = id => {
    const current = id === 'current' || id === undefined;
    const key = current ? s.personaId : id;
    // Host-generated IDs must not become name lookups when their owner disappears.
    const hostId = typeof key === 'string' && /^(?:default|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(key);
    const found = typeof key === 'string' && key && (personaList().find(p => p.id === key)
      ?? (!current && !hostId && personaNamed(key)));
    if (!found) throw Error('人设不存在。');
    return found;
  };
  const personaShape = p => ({ avatar_id: p.id, name: p.name, title: '', description: p.description ?? '',
    position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: !!p.isDefault });
  async function savePersonaAs(old, persona, createOnly = false) {
    const v = table(persona);
    const name = typeof v.name === 'string' ? v.name : old?.name;
    // Another persona's description is not in the bundle: an empty one means "leave it as it is".
    const unread = old && typeof old.description !== 'string';
    const description = typeof v.description === 'string' && !(unread && v.description === '') ? v.description
      : old?.description;
    await library('persona')({ ...(old?.id && { personaId: old.id }), name,
      ...(createOnly && { createOnly }), ...(typeof description === 'string' && { description }) });
  }
  const personas = {
    getPersonaNames: () => personaList().map(p => p.name), getPersonaIds: () => personaList().map(p => p.id).filter(Boolean),
    getPersona: (id = 'current') => { requireRead(); return personaShape(personaOf(id)); },
    getPersonaAvatarPath: () => null,
    async createPersona(name, persona = {}) {
      if (typeof name === 'string') name = name.trim();
      if (personaNamed(name)) throw Error('已有同名人设。');
      await savePersonaAs(null, { ...table(persona), name }, true);
      return true;
    },
    async createOrReplacePersona(name, persona = {}) {
      if (typeof name === 'string') name = name.trim();
      await savePersonaAs(personaNamed(name) ?? null, { ...table(persona), name });
      return true;
    },
    replacePersona: async (id, persona) => { await savePersonaAs(personaOf(id), persona); },
    async updatePersonaWith(id, fn) {
      const old = personaOf(id);
      const next = await fn(personaShape(old));
      await savePersonaAs(old, next);
      return next;
    },
    async deletePersona(id) {
      const p = personaOf(id);
      await library('persona')({ remove: true, ...(p.id ? { personaId: p.id } : { name: p.name }) });
      return true;
    },
  };

  // Script trees: folders are flattened when saved, as CodexHost keeps one list per source.
  const scriptEdits = new Map();
  function getScriptTrees({ type = 'character' } = {}) {
    if (scriptEdits.has(type)) return copy(scriptEdits.get(type));
    requireRead();
    const list = table(resources.scriptTrees)[type] ?? [];
    return list.map(x => ({ type: 'script', enabled: x.enabled === true, name: x.name, id: x.id, content: x.content,
      info: x.info ?? '', button: { enabled: x.button?.enabled !== false, buttons: copy(x.button?.buttons ?? []) }, data: copy(x.data ?? {}) }));
  }
  async function replaceScriptTrees(trees, { type = 'character' } = {}) {
    if (!Array.isArray(trees)) throw TypeError('需要脚本列表。');
    await library('scripts')({ type, scripts: trees });
    scriptEdits.set(type, copy(trees));
  }
  const updateScriptTreesWith = (fn, option = {}) =>
    resolveUpdate(fn(getScriptTrees(option)), async next => { await replaceScriptTrees(next, option); return getScriptTrees(option); });

  // Raw imports: the same parsers as the reader's own import buttons.
  const asText = async content => typeof content === 'string' ? content : await content.text();
  const ok = () => (typeof Response === 'function' ? new Response(null, { status: 200 }) : { ok: true, status: 200 });
  const imports = {
    async importRawCharacter(filename, content) {
      if (/\.png$/i.test(String(filename)) || content?.type === 'image/png') {
        const bytes = new Uint8Array(await content.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        await library('createCharacter')({ png: btoa(binary) });
      } else await library('createCharacter')({ json: await asText(content) });
      return ok();
    },
    importRawChat: async (filename, content) => { await library('import')({ kind: 'chat', name: filename, content: await asText(content) }); return ok(); },
    importRawPreset: async (filename, content) => { await library('import')({ kind: 'preset', name: filename, content: await asText(content) }); return true; },
    importRawWorldbook: async (filename, content) => { await library('import')({ kind: 'worldbook', name: filename, content: await asText(content) }); return ok(); },
    importRawTavernRegex(filename, content) {
      // Synchronous in Tavern Helper. Here the save waits for the reader, so failures go to the log.
      library('import')({ kind: 'regex', name: filename, content: String(content) }).catch(report);
      return true;
    },
  };

  // Background music and sound effects, played inside this frame. Links must be data:, blob: or an allowed host.
  const audio = Object.fromEntries(['bgm', 'ambient'].map(type => [type, { list: [], index: -1, player: null,
    settings: { enabled: true, mode: type === 'bgm' ? 'repeat_all' : 'play_one_and_stop', muted: false, volume: 50 } }]));
  const audioOf = type => {
    if (!audio[type]) throw Error('音频类型只能是 bgm 或 ambient。');
    return audio[type];
  };
  const titled = item => ({ title: String(item?.title || String(item?.url ?? '').split(/[/?#]/).filter(Boolean).at(-1) || ''), url: String(item?.url ?? '') });
  function audioPlayer(type) {
    const a = audioOf(type);
    if (a.player || typeof Audio !== 'function') return a.player;
    a.player = new Audio();
    a.player.addEventListener('ended', () => {
      const { mode } = a.settings, n = a.list.length;
      if (!n || mode === 'play_one_and_stop') return;
      const next = mode === 'repeat_one' ? a.index : mode === 'shuffle' ? Math.floor(Math.random() * n) : (a.index + 1) % n;
      start(type, next);
    });
    return a.player;
  }
  function start(type, index) {
    const a = audioOf(type), player = audioPlayer(type), item = a.list[index];
    if (!player || !item || !a.settings.enabled) return;
    a.index = index;
    if (player.src !== item.url) player.src = item.url;
    player.muted = a.settings.muted;
    player.volume = Math.min(1, Math.max(0, a.settings.volume / 100));
    player.play()?.catch?.(report);
  }
  const audios = {
    playAudio(type, item) {
      const a = audioOf(type), next = titled(item);
      let index = a.list.findIndex(x => x.url === next.url);
      if (index < 0) index = a.list.push(next) - 1;
      start(type, index);
    },
    pauseAudio: type => { audioOf(type).player?.pause(); },
    getAudioList: type => copy(audioOf(type).list),
    replaceAudioList(type, list) {
      const a = audioOf(type), playing = a.list[a.index]?.url;
      a.list = (Array.isArray(list) ? list : []).map(titled).filter(x => x.url);
      a.index = a.list.findIndex(x => x.url === playing);
      if (a.index < 0) a.player?.pause();
    },
    appendAudioList(type, list) {
      const a = audioOf(type);
      for (const item of (Array.isArray(list) ? list : []).map(titled)) if (item.url && !a.list.some(x => x.url === item.url)) a.list.push(item);
    },
    getAudioSettings: type => copy(audioOf(type).settings),
    setAudioSettings(type, settings) {
      const a = audioOf(type), next = table(settings);
      if (typeof next.enabled === 'boolean') a.settings.enabled = next.enabled;
      if (['repeat_one', 'repeat_all', 'shuffle', 'play_one_and_stop'].includes(next.mode)) a.settings.mode = next.mode;
      if (typeof next.muted === 'boolean') a.settings.muted = next.muted;
      if (Number.isFinite(next.volume)) a.settings.volume = Math.min(100, Math.max(0, next.volume));
      if (a.player) { a.player.muted = a.settings.muted; a.player.volume = a.settings.volume / 100; }
      if (!a.settings.enabled) a.player?.pause();
    },
    getCurrentAudio(type) {
      const a = audioOf(type), item = a.list[a.index], p = a.player;
      return { src: item?.url ?? '', title: item?.title ?? '', playing: !!p && !p.paused,
        progress: p?.duration ? Math.round(p.currentTime / p.duration * 100) : 0 };
    },
  };

  // Displayed messages: the display regexes and a light Markdown pass, as text a script can put in its own page.
  const escapeHtml = text => text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function formatAsDisplayedMessage(text, { message_id = 'last' } = {}) {
    const id = message_id === 'last_user' ? s.messages.findLast(m => m.role === 'user')?.message_id
      : message_id === 'last_char' ? s.messages.findLast(m => m.role !== 'user')?.message_id : normalize(message_id);
    const row = s.messages.find(m => m.message_id === id);
    if (!row) throw Error('消息不存在。');
    const depth = last() - id;
    const rules = Object.values(resources.regex ?? {}).flat();
    const regexed = applyRegexScripts(substitute(text), rules,
      { placement: row.role === 'user' ? 1 : 2, target: 'display', depth, macroCtx: macroContext() });
    return escapeHtml(regexed).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/\n/g, '<br>');
  }
  function retrieveDisplayedMessage(id) {
    const index = normalize(id);
    const found = jquery(`#ts-host .mes[mesid="${index}"] .mes_text`);
    if (found.length) return found;
    const row = s.messages.find(m => m.message_id === index);
    return jquery('<div class="mes_text"></div>').text(row?.message ?? '');
  }

  // Variable schemas: a script's zod schema checks what it writes to that scope.
  const schemas = new Map();
  function checkedVariables(value, option = {}) {
    const schema = schemas.get(table(option).type ?? 'chat');
    if (!schema) return value;
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw Error('变量不符合脚本登记的结构：' + parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('；').slice(0, 300));
    return parsed.data;
  }

  const extras = {
    getChatWorldbookName: chat => { currentChat(chat); return chatBook; },
    getOrCreateChatWorldbook, rebindChatWorldbook,
    getGlobalWorldbookNames: () => [...globalBooks], rebindGlobalWorldbooks,
    getChatLorebook: () => chatBook, setChatLorebook: name => rebindChatWorldbook('current', name ?? null),
    getOrCreateChatLorebook: name => getOrCreateChatWorldbook('current', name),
    getLorebookSettings: lorebookSettings, setLorebookSettings,
    async setCurrentCharLorebooks({ primary, additional } = {}) {
      const now = resource.getCharWorldbookNames();
      await rpc('worldbook', { op: 'bind', primary: primary === undefined ? now.primary : primary,
        additional: additional ?? now.additional });
    },
    replaceLorebookEntries: (name, entries) => worldbooks.replaceWorldbook(name, entries),
    async updateLorebookEntriesWith(name, fn) {
      const check = unchanged(bookEdits, name);
      const next = await fn(await worldbooks.getLorebookEntries(name));
      check();
      await worldbooks.replaceWorldbook(name, next);
      return worldbooks.getLorebookEntries(name);
    },
    getTavernRegexes, replaceTavernRegexes, updateTavernRegexesWith,
    replaceCharacter, createCharacter,
    async createOrReplaceCharacter(name, character) {
      if (isCurrent(name)) await replaceCharacter(name, character);
      else await createCharacter(name, character);
      return true;
    },
    async updateCharacterWith(name, fn) {
      const next = await fn(await resource.getCharacter(name));
      await replaceCharacter(name, next);
      return next;
    },
    deleteCharacter: async () => { throw Error('CodexHost 里删除角色会删掉它的全部周目，请在书房里手动删除。'); },
    getCharAvatarPath: () => null,
    // The current card's other playthroughs stand for its chat files; group chats do not exist here.
    async getChatHistoryBrief(name = 'current') {
      requireRead();
      return rpc('chatHistory', { op: 'brief', name: name || 'current' });
    },
    async getChatHistoryDetail(data, isGroupChat = false) {
      requireRead();
      if (isGroupChat) return null;
      const files = (Array.isArray(data) ? data : Object.values(table(data)))
        .map(item => typeof item === 'string' ? item : item?.file_id ?? item?.file_name).filter(x => typeof x === 'string');
      return rpc('chatHistory', { op: 'detail', files });
    },
    // Scripts here come from the global library, presets and cards, never from a worldbook entry.
    getScriptWorldbookName: () => null,
    ...personas, getScriptTrees, replaceScriptTrees, updateScriptTreesWith, ...imports, ...audios,
    getPresetNames: () => Array.isArray(resources.presetNames) ? [...resources.presetNames] : resource.getPresetNames(),
    async renamePreset(name, newName) {
      const key = name === 'in_use' ? loadedPreset : name;
      const value = readPreset(name);
      await commit('preset:' + key, () => rpc('preset', { op: 'rename', name, newName }), () => {
        presetEdits.set(key, null);
        presetEdits.set(newName, value);
        if (key === loadedPreset) loadedPreset = newName;
      });
      return true;
    },
    rotateChatMessages: async (begin, middle, end) => {
      // Like std::rotate: [middle, end) moves in front of begin. The backend validates the entire move.
      const from = normalize(begin), mid = normalize(middle), to = normalize(end);
      if (!(from >= 1 && from < mid && mid < to && to <= last() + 1)) throw Error('楼层范围无效（开场白不能移动）。');
      await messageChange({ op: 'rotate', begin: from, middle: mid, end: to });
    },
    registerMacroLike(regex, replace) {
      if (!(regex instanceof RegExp) || typeof replace !== 'function') throw TypeError('需要正则和替换函数。');
      const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
      const index = macroLikes.findIndex(m => m.source === regex.source && m.flags === regex.flags);
      const item = { source: regex.source, flags: regex.flags, regex: global, replace };
      if (index < 0) macroLikes.push(item); else macroLikes[index] = item;
      return { unregister: () => extras.unregisterMacroLike(regex) };
    },
    unregisterMacroLike(regex) {
      const index = macroLikes.findIndex(m => m.source === regex?.source && m.flags === regex?.flags);
      if (index >= 0) macroLikes.splice(index, 1);
    },
    registerVariableSchema(schema, { type } = {}) {
      if (typeof schema?.safeParse !== 'function') throw TypeError('需要 zod 结构。');
      schemas.set(type ?? 'chat', schema);
    },
    formatAsDisplayedMessage, retrieveDisplayedMessage,
    refreshOneMessage: async () => { await rpc('refresh'); },
    reloadIframe: () => { tell('reload', {}); },
    getModelList: async ({ apiurl, key } = {}) => {
      // Fetched from this frame: only works when the story allows that host.
      const response = await fetch(String(apiurl).replace(/\/+$/, '') + '/models', key ? { headers: { Authorization: 'Bearer ' + key } } : {});
      const body = await response.json();
      return (Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []).map(m => String(m?.id ?? m)).filter(Boolean);
    },
    getProxyPresetNames: () => [],
    builtin_prompt_default_order: ['world_info_before', 'persona_description', 'char_description', 'char_personality',
      'scenario', 'world_info_after', 'dialogue_examples', 'chat_history', 'user_input'],
  };
  const ejsFeatures = () => ({ enabled: true, generate_enabled: true, generate_loader_enabled: true, inject_loader_enabled: true,
    render_enabled: true, render_loader_enabled: true, code_blocks_enabled: false, raw_message_evaluation_enabled: false,
    filter_message_enabled: false, depth_limit: -1, autosave_enabled: false, preload_worldinfo_enabled: false,
    with_context_disabled: false, debug_enabled: false, invert_enabled: false, compile_workers: false, sandbox: true, cache_enabled: 0, cache_size: 64, cache_hasher: 'h32ToString' });
  let features = ejsFeatures();
  const evaltemplate = async (code, context) => (await rpc('ejs', { template: String(code), context: plain(table(context)) }))?.text ?? '';
  const EjsTemplate = {
    evaltemplate, evalTemplate: evaltemplate,
    prepareContext: async (extra = {}) => ({ ...readScope('combined'), ...table(extra) }),
    getSyntaxErrorInfo: async code => (await rpc('ejs', { template: String(code), checkSyntax: true }))?.text ?? '',
    allVariables: () => readScope('combined'),
    getFeatures: () => copy(features), setFeatures: next => { features = { ...features, ...table(next) }; },
    resetFeatures: () => { features = ejsFeatures(); },
  };

  // ---------- prompts injected by scripts: kept for the dry-run preview, the request hook and generate()
  const injections = new Map();
  function uninjectPrompts(ids) {
    for (const id of ids) injections.delete(id);
  }
  function injectPrompts(prompts, { once = false } = {}) {
    for (const prompt of prompts) injections.set(prompt.id, { ...prompt, once });
    return { uninject: () => uninjectPrompts(prompts.map(p => p.id)) };
  }
  async function injectInto(messages, extra = []) {
    const out = [...messages];
    for (const entry of [...injections.values(), ...extra]) {
      if ((entry.position ?? 'in_chat') !== 'in_chat' || (entry.filter && !await entry.filter())) continue;
      const depth = Math.max(0, Math.floor(Number(entry.depth) || 0));
      out.splice(Math.max(0, out.length - depth), 0, { role: roleOf(entry.role), content: substitute(entry.content ?? '') });
      if (entry.once) injections.delete(entry.id);
    }
    return out;
  }

  // ---------- the dry-run preview of the input box (user-initiated)
  async function prepareRequest(type, payload) {
    await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_PROMPT_READY, payload);
    const request = { ...copy(context.chatCompletionSettings), type, messages: payload.chat, dryRun: payload.dryRun };
    Object.defineProperty(request, 'prompt', { configurable: true,
      get: () => request.messages, set: value => { request.messages = value; } });
    await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, request);
    await events.emit(ST_EVENT_TYPES.GENERATE_AFTER_DATA, request, payload.dryRun);
    return request;
  }

  let composing = false, draft;
  async function compose(text) {
    if (composing) return;
    composing = true;
    draft = { name: s.userName, mes: text, message: text, is_user: true, role: 'user', message_id: last() + 1 };
    const revision = s.revision;
    try {
      const options = { automatic_trigger: false, quiet_prompt: false };
      await events.emit(ST_EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', options, true);
      const chat = context.chat.filter(m => !m.is_hidden).map(m => ({ role: m.role, content: m.mes }));
      const inputMessage = chat.at(-1);
      const original = new Map(chat.map(m => [m, m.content]));
      const knownText = new Set(original.values());
      const request = await prepareRequest('normal', { chat, dryRun: true });
      const extra = [];
      for (const entry of injections.values()) {
        if (entry.position !== 'in_chat' || (entry.filter && !await entry.filter())) continue;
        extra.push(substitute(entry.content));
        if (entry.once) injections.delete(entry.id);
      }
      let input = text;
      for (const message of request.messages) {
        const content = message?.content;
        if (typeof content !== 'string') continue;
        if (message === inputMessage) input = content;
        else if (!original.has(message) && !knownText.has(content)) extra.push(content);
        else if (original.has(message) && content.startsWith(original.get(message))) extra.push(content.slice(original.get(message).length));
      }
      if (s.revision !== revision) throw Error('周目已更新，请重新预览。');
      const result = [input, ...extra].filter(Boolean).join('\n\n');
      if (!result.trim() || result === text) return report('助手没有修改输入。');
      if (result.length > 4000) throw Error('助手建议超过 4000 字，请精简。');
      await review('input', result);
      report('已填入输入框，请在书房确认后发送。');
    } finally {
      composing = false;
      draft = undefined;
    }
  }

  // ---------- the real request of a turn, handed over by the reader when the request hook is on.
  // The same events SillyTavern fires before sending; whatever the hooks leave in messages is sent.
  async function hookRequest({ parts, regenerate }) {
    if (!Array.isArray(parts)) throw TypeError('请求格式无效。');
    const type = regenerate ? 'regenerate' : 'normal';
    await events.emit(ST_EVENT_TYPES.GENERATION_AFTER_COMMANDS, type, { automatic_trigger: false, quiet_prompt: false }, false);
    const payload = { chat: parts.map(p => ({ role: roleOf(p?.role), content: String(p?.content ?? '') })), dryRun: false };
    const request = await prepareRequest(type, payload);
    const messages = (Array.isArray(request.messages) ? request.messages : [])
      .filter(m => m && typeof m.content === 'string').map(m => ({ role: roleOf(m.role), content: m.content }));
    return injectInto(messages);
  }

  // ---------- generate() and generateRaw(): a background job on the story's executor
  const generations = new Map();
  let generationSequence = 0;
  const history = max => {
    const rows = unhidden().map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.message }));
    return Number.isInteger(max) && max >= 0 ? rows.slice(rows.length - max) : rows;
  };
  const builtin = {
    char_description: () => resources.character?.description, char_personality: () => resources.character?.personality,
    scenario: () => resources.character?.scenario, persona_description: () => resources.persona,
    dialogue_examples: () => resources.character?.messageExample,
  };
  function orderedParts({ ordered_prompts, user_input = '', max_chat_history }) {
    const out = [];
    for (const item of ordered_prompts) {
      if (item === 'chat_history') out.push(...history(max_chat_history));
      else if (item === 'user_input') { if (String(user_input).trim()) out.push({ role: 'user', content: substitute(user_input) }); }
      else if (typeof item === 'string') {
        const text = builtin[item]?.();
        if (text) out.push({ role: 'system', content: substitute(text) });
      } else if (item && typeof item.content === 'string') out.push({ role: roleOf(item.role), content: substitute(item.content) });
    }
    return out;
  }
  function oneGeneration(id, messages) {
    return new Promise((resolve, reject) => {
      if (generations.has(id)) return reject(Error('已有同一编号的生成。'));
      const timer = setTimeout(() => { generations.delete(id); reject(Error('生成等待超时。')); }, 15 * 60000);
      generations.set(id, (error, text) => { clearTimeout(timer); generations.delete(id); error ? reject(Error(error)) : resolve(text); });
      rpc('generate', { messages, request: id }).catch(error => generations.get(id)?.(String(error.message ?? error)));
    });
  }
  function toolPrompt(list) {
    return { role: 'system', content: ['你可以调用下面的工具。需要调用时，只输出一个或多个',
      '<tool_call name="工具名">{JSON 参数}</tool_call>，不要输出别的内容；收到结果后再写正式回复。',
      ...list.map(t => `- ${t.name}：${t.description}\n  参数：${JSON.stringify(t.parameters)}`)].join('\n') };
  }
  function toolCallsIn(text) {
    const found = [];
    for (const m of String(text).matchAll(/<tool_call\s+name\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/tool_call>/g)) {
      let args = {};
      try { args = m[2].trim() ? JSON.parse(m[2]) : {}; } catch {}
      found.push({ name: m[1], args });
    }
    return found;
  }
  async function runGeneration(id, messages, config) {
    const list = access().toolCalls && config.tool_calls !== false
      ? tools.ToolManager.tools.filter(t => typeof t.action === 'function') : [];
    let chat = messages;
    notify(IFRAME_EVENT_TYPES.GENERATION_STARTED, id);
    for (let round = 0; ; round++) {
      const text = await oneGeneration(round ? `${id}.${round}` : id, list.length ? [...chat, toolPrompt(list)] : chat);
      const found = list.length && round < TOOL_ROUNDS ? toolCallsIn(text) : [];
      if (!found.length) {
        notify(IFRAME_EVENT_TYPES.STREAM_TOKEN_RECEIVED_FULLY, text, id);
        notify(IFRAME_EVENT_TYPES.GENERATION_ENDED, text, id);
        return text;
      }
      const results = [];
      for (const call of found) {
        const tool = list.find(t => t.name === call.name);
        let out;
        try { out = tool ? await tool.action(call.args) : '没有这个工具。'; } catch (e) { out = '工具出错：' + String(e?.message ?? e); }
        results.push(`【工具 ${call.name} 的结果】\n` + (typeof out === 'string' ? out : JSON.stringify(out)));
      }
      chat = [...chat, { role: 'assistant', content: text }, { role: 'user', content: results.join('\n\n') }];
    }
  }
  async function generate(config = {}, raw = false) {
    if (!access().generate) throw Error('本故事没有允许脚本发起生成，可以在「酒馆助手权限」里打开。');
    const id = String(config.generation_id ?? `gen-${Date.now().toString(36)}-${++generationSequence}`).replace(/[^\w.:-]/g, '_').slice(0, 60);
    const input = String(config.user_input ?? '');
    const base = raw && Array.isArray(config.ordered_prompts) ? orderedParts(config)
      : (await rpc('request', { input: input.trim() || '（继续）' })).parts;
    const messages = await injectInto(base, Array.isArray(config.injects) ? config.injects : []);
    if (!messages.length) throw Error('没有可发送的内容。');
    return runGeneration(id, messages, config);
  }
  const stopGeneration = request => rpc('stopGenerate', request ? { request } : {}).then(Boolean, () => false);

  // ---------- globals shared across frames: the assistant owns them, floor plates call them by proxy (async)
  function remote(name, path) {
    return new Proxy(function () {}, {
      get: (_, key) => key === 'then' || typeof key === 'symbol' ? undefined : remote(name, [...path, key]),
      apply: (_, __, args) => rpc('resident', { name, path, args }),
    });
  }
  function settleGlobal(name, value) {
    for (const resolve of waiters.get(name) ?? []) resolve(value);
    waiters.delete(name);
  }
  async function answerCall(method, params) {
    if (method === 'hookRequest') return hookRequest(params);
    if (method === 'global') {
      const path = Array.isArray(params.path) ? params.path.map(String) : [];
      const owner = path.length > 1 ? lodash.get(window[params.name], path.slice(0, -1)) : window[params.name];
      const target = path.length ? lodash.get(window[params.name], path) : window[params.name];
      return plain(typeof target === 'function' ? await target.apply(owner, Array.isArray(params.args) ? params.args : []) : target);
    }
    throw Error('未知的调用。');
  }

  // ---------- an imitation of SillyTavern's page for scripts that query it (opt-in): #chat .mes[mesid] .mes_text
  function hostSkeleton() {
    if ((!access().hostDom && !access().compatibility) || !document.body || typeof document.createElement !== 'function') return;
    let host = document.getElementById('ts-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'ts-host';
      host.innerHTML = '<div id="sheld" style="display:none"><div id="chat"></div><div id="form_sheld">'
        + '<textarea id="send_textarea"></textarea><div id="send_but"></div></div></div>'
        + '<div id="extensions_settings"></div><div id="extensions_settings2"></div><div id="extensionsMenu"></div><input type="file" hidden id="openai_preset_import_file"><div id="completion_prompt_manager"></div>';
      document.body.append(host);
    }
    const chat = host.querySelector('#chat');
    chat.replaceChildren(...s.messages.map(m => {
      const node = document.createElement('div');
      node.className = 'mes';
      node.setAttribute('mesid', String(m.message_id));
      node.setAttribute('is_user', String(m.role === 'user'));
      node.setAttribute('ch_name', m.name ?? '');
      const block = document.createElement('div');
      block.className = 'mes_block';
      const text = document.createElement('div');
      text.className = 'mes_text';
      text.textContent = m.message;
      block.append(text);
      node.append(block);
      return node;
    }));
  }

  const context = {
    ...tools, saveChat,
    eventTypes: ST_EVENT_TYPES, eventSource: events, getCurrentChatId: () => s.storyId,
    get chatId() { return s.storyId; }, get characterId() { return s.cardId; },
    get name1() { return s.userName; }, get name2() { return s.charName; },
    get characters() { return { [s.cardId]: resource.getCharData() }; },
    get chat() {
      // SillyTavern marks a hidden message as a system one.
      const rows = getChatMessages().map(m => ({ ...m, mes: m.message, is_user: m.role === 'user', is_system: m.is_hidden }));
      return draft ? [...rows, draft] : rows;
    },
    get chatMetadata() { return { variables: readScope('chat') }; },
    chatCompletionSettings: { ...copy(resources.preset?.settings ?? {}), preset_settings_openai: s.presetName ?? '',
      prompts: copy(resources.preset?.prompts ?? []).map(p => ({ ...p.extra, ...p })), extensions: { regex_scripts: copy(resources.regex?.preset ?? []),
        ...copy(resources.preset?.extensions ?? {}) } },
    extensionSettings: { regex: copy(resources.regex?.global ?? []) }, getPresetNames: extras.getPresetNames,
    // Match the AGY fallback when a provider tokenizer is unavailable.
    getTokenCountAsync: async text => new TextEncoder().encode(String(text)).length,
    saveSettingsDebounced: lodash.debounce(() => {
      window.sessionStorage.setItem('settings', JSON.stringify(context.extensionSettings));
    }, 100),
    groups: [], groupId: null, mainApi: 'codexhost', substituteParams: substitute,
    generate: config => generate(config), generateRaw: config => generate(config, true),
    generateQuietPrompt: (prompt) => generate({ ordered_prompts: ['chat_history', { role: 'system', content: String(prompt) }] }, true),
  };
  context.getContext = () => context;
  // triggerSlash(): the common STscript commands, each through the TavernHelper function it stands for.
  const slashVars = variables(scripts[0]?.id ?? 'widget');
  const slashHost = {
    substitute,
    vars: type => ({ get: () => slashVars.getVariables({ type }), set: value => slashVars.replaceVariables(value, { type }) }),
    toast: text => report(text),
    setInput: text => bridge.setInput(text),
    messages: range => getChatMessages(range),
    createMessage: row => createChatMessages([row]),
    deleteMessages: range => deleteChatMessages(getChatMessages(range).map(m => m.message_id)),
    inject: prompt => injectPrompts([prompt]),
    uninject: id => uninjectPrompts(id === undefined ? [...injections.keys()] : [id]),
    generate: (prompt, raw) => generate({ ordered_prompts: raw ? [{ role: 'user', content: prompt }]
      : ['chat_history', { role: 'system', content: prompt }] }, true),
  };
  const api = {
    ...bridge, ...resource, ...worldbooks, ...extras, ...scriptMethods(scripts[0] ?? { id: 'widget', name: '面板' }),
    getChatMessages, setChatMessages, setChatMessage, createChatMessages, deleteChatMessages, injectPrompts, uninjectPrompts,
    generate: config => generate(config), generateRaw: config => generate(config, true),
    stopGenerationById: id => stopGeneration(String(id)), stopAllGeneration: () => stopGeneration(),
    triggerSlash: command => runSlash(command, slashHost),
    getCurrentMessageId: current, getLastMessageId: last,
    getMessageId: name => Number(/(\d+)$/.exec(name)?.[1] ?? -1),
    eventOn(name, fn) {
      const { stop } = events.on(name, fn);
      return Object.assign(stop, { stop });
    },
    eventOnce: events.once, eventMakeFirst: events.makeFirst, eventMakeLast: events.makeLast,
    eventRemoveListener: events.off,
    // Like SillyTavern's shared event source: an event a script emits also reaches the other frames.
    eventEmit(name, ...args) {
      if (!String(name).startsWith('["button"')) tell('emit', { name, args });
      return events.emit(name, ...args);
    },
    eventEmitAndWait: events.emitAndWait,
    eventClearEvent: events.clearEvent, eventClearListener: events.clearListener, eventClearAll: events.clearAll,
    initializeGlobal(name, value) {
      window[name] = value;
      settleGlobal(name, value);
      tell('global', { name });
    },
    waitGlobalInitialized(name) {
      if (window[name] != null) return Promise.resolve(window[name]);
      return new Promise(resolve => {
        waiters.set(name, [...waiters.get(name) ?? [], resolve]);
        rpc('globalReady', { name }, 10000).then(ready => { if (ready) settleGlobal(name, remote(name, [])); }, () => {});
      });
    },
    getAllEnabledScriptButtons: () => Object.fromEntries([...buttons].map(([id, list]) => [id, list.filter(b => b.visible !== false)
      .map(b => ({ button_id: buttonEvent(id, b.name), button_name: b.name }))])),
    getTavernVersion: () => s.version + '-codexhost', getTavernHelperVersion: () => s.version + '-codexhost',
    getTavernHelperExtensionId: () => 'tavern-studio',
    substitudeMacros: substitute, substituteMacros: substitute,
    formatAsTavernRegexedString: (text, source, target, { depth = 0 } = {}) =>
      applyRegexScripts(text, Object.values(resources.regex ?? {}).flat(), { placement: placement[source], target, depth, macroCtx: macroContext() }),
    builtin: { duringGenerating: () => s.generating, parseRegexFromString: parseStRegex,
      promptManager: { getPromptCollection: () => ({ collection: readPreset().prompts }) } },
    errorCatched: fn => function (...args) {
      try { const out = fn.apply(this, args); return out?.catch ? out.catch(report) : out; } catch (err) { report(err); }
    },
  };
  const Mvu = {
    getMvuData: opt => ({ initialized_lorebooks: {}, stat_data: {}, ...api.getVariables(opt) }),
    async replaceMvuData(value, opt = { type: 'message' }) {
      if (opt.type !== 'message' || normalize(opt.message_id) !== last()) throw Error('只可提交最新消息的状态。');
      if (!access().directWrite) return review('state', value.stat_data);
      const key = 'message:' + last();
      clearTimeout(flushes.get(key)?.timer);
      flushes.delete(key);
      scopes.set(key, { ...readScope(key), stat_data: copy(value.stat_data) });
      await save(key);
    },
    async parseMessage(text, old) {
      const body = /<updatevariable/i.test(text) ? text : '<UpdateVariable>' + text + '</UpdateVariable>';
      return { ...copy(old), stat_data: applyMvuUpdates(old.stat_data, body).statData };
    },
  };
  // Keep the legacy bridge's synchronous request API separate from the richer helper namespace.
  Object.assign(window, api, { TavernHelper: api, SillyTavern: context, getContext: context.getContext,
    Mvu, EjsTemplate, default_preset: defaultPreset(), placeholder_prompt_default_order: extras.builtin_prompt_default_order,
    _: lodash, z, Vue, YAML, $: jquery, jQuery: jquery, tavern_events: ST_EVENT_TYPES, iframe_events: IFRAME_EVENT_TYPES,
    toastr: { info: report, warning: report, error: report, success: report } });
  if (resident && (access().hostDom || access().compatibility)) {
    hostSkeleton();
    installTavernDom(context, jquery, substitute);
  }
  if (scripts.length || access().hostDom || access().compatibility) {
    // Opaque frames cannot access the real parent DOM. Scripts expecting a
    // document on their parent see this stage's document and libraries only.
    const localParent = { document, EjsTemplate, SillyTavern: context, TavernHelper: api, getContext: context.getContext,
      postMessage: shell.postMessage.bind(shell), $: jquery, jQuery: jquery, _: lodash, z, Vue, YAML, toastr: window.toastr };
    try { Object.defineProperty(window, 'parent', { value: localParent, configurable: true }); } catch {}
  }
  window.__tsScope = index => {
    const local = scriptMethods(scripts[index]);
    return { ...local, TavernHelper: { ...api, ...local } };
  };
  addEventListener('message', e => {
    if (e.source !== shell) return;
    const { type, payload: next, request, error } = e.data ?? {};
    if (type === 'ts:compose' && typeof next === 'string') { compose(next).catch(report); return; }
    if (type === 'ts:review-result') { pending.get(request)?.(error); pending.delete(request); return; }
    if (type === 'ts:rpc-result') { if (next) calls.get(next.id)?.(next.error, next.result); return; }
    if (type === 'ts:gen-result') { if (next) generations.get(next.request)?.(next.error, next.text); return; }
    if (type === 'ts:call') {
      if (!next || !Number.isSafeInteger(next.id)) return;
      Promise.resolve().then(() => answerCall(next.method, table(next.params))).then(
        result => tell('callResult', { id: next.id, result }),
        failure => tell('callResult', { id: next.id, error: String(failure?.message ?? failure) }));
      return;
    }
    if (type === 'ts:event') {
      if (typeof next?.global === 'string' && window[next.global] == null) settleGlobal(next.global, remote(next.global, []));
      else if (typeof next?.name === 'string') events.emit(next.name, ...Array.isArray(next.args) ? next.args : []).catch(report);
      return;
    }
    if (type === 'ts:vars') {
      if (next?.resetMessages === true) return cancelMessageDrafts();
      if (!next || typeof next.key !== 'string') return;
      cancelDraft(next.key);
      if (next.key.startsWith('message:')) {
        messageVars = { ...messageVars, [next.key.slice(8)]: table(next.value) };
      } else persisted.set(next.key, table(next.value));
      return;
    }
    if (type !== 'tavern:statSync' || !next || next.storyId !== s.storyId || same(next, s)) return;
    const prev = s, before = last();
    s = next;
    if (!same(prev.messages, s.messages)) cancelMessageDrafts();
    if (!same(prev.chatVariables, s.chatVariables) || !same(prev.jsonKeys, s.jsonKeys)) {
      cancelDraft('chat');
    }
    if (!same(prev.statData, s.statData) || before !== last()) scopes.delete('message:' + last());
    if (last() < before) {
      for (const key of scopes.keys()) if (key.startsWith('message:') && Number(key.slice(8)) > last()) scopes.delete(key);
    }
    drawButtons();
    hostSkeleton();
    for (const name of ['stat_sync','statSync','tavern:statSync']) notify(name, copy(s));
    if (!prev.generating && s.generating) notify(ST_EVENT_TYPES.GENERATION_STARTED, s.generationMode, {}, false);
    if (last() < before) notify(ST_EVENT_TYPES.MESSAGE_DELETED, last() + 1);
    const previous = new Map(prev.messages.map(m => [m.message_id, m]));
    for (const row of s.messages) {
      const old = previous.get(row.message_id);
      if (row.message_id > before) {
        notify(row.role === 'user' ? ST_EVENT_TYPES.MESSAGE_SENT : ST_EVENT_TYPES.MESSAGE_RECEIVED, row.message_id, 'normal');
        notify(row.role === 'user' ? ST_EVENT_TYPES.USER_MESSAGE_RENDERED : ST_EVENT_TYPES.CHARACTER_MESSAGE_RENDERED, row.message_id);
      } else if (old && old.swipe !== row.swipe) notify(ST_EVENT_TYPES.MESSAGE_SWIPED, row.message_id);
      else if (old && old.message !== row.message) notify(ST_EVENT_TYPES.MESSAGE_EDITED, row.message_id);
    }
    if (prev.generating && !s.generating) notify(ST_EVENT_TYPES.GENERATION_ENDED, last());
  });
  addEventListener('DOMContentLoaded', () => {
    hostSkeleton();
    drawButtons();
    notify(ST_EVENT_TYPES.APP_READY);
    notify(ST_EVENT_TYPES.CHAT_CHANGED, s.storyId);
  }, { once: true });
  window.__tsErrorText = error => {
    const raw = String(error?.message ?? error);
    let moduleURL;
    const message = raw.replace(/https?:\/\/[^\s"'<>]+/gi, text => {
      try {
        const url = new URL(text);
        moduleURL ??= url;
        return url.hostname;
      } catch { return '[网址]'; }
    }).slice(0, 300);
    if (!/failed to fetch dynamically imported module|importing a module script failed|error loading dynamically imported module/i.test(raw))
      return message;
    const host = moduleURL?.hostname;
    const prefix = '模块加载失败' + (host ? '（' + host.slice(0, 253) + '）' : '') + '。';
    if (moduleURL && moduleURL.protocol !== 'https:') return prefix + '请使用 HTTPS 地址。';
    if (access().openHttps !== false) return prefix + '请检查模块地址、依赖模块、跨域许可、网络或宿主安全策略。';
    if (moduleURL?.port)
      return prefix + '仅支持使用默认端口的 HTTPS 地址。';
    if (access().network !== true) return prefix + '「本故事 → 酒馆助手权限」的联网开关未开启。';
    const hosts = access().networkHosts;
    if (host && !(Array.isArray(hosts) && hosts.some(h => typeof h === 'string' &&
      (h === host || (h.startsWith('*.') && host.endsWith(h.slice(1)))))))
      return prefix + '此域名不在酒馆助手允许的网址中。';
    return prefix + '请检查依赖模块、跨域许可、网络或宿主安全策略。';
  };
  addEventListener('error', e => report(window.__tsErrorText(e.message)));
  addEventListener('unhandledrejection', e => report(window.__tsErrorText(e.reason)));
}

if (typeof window !== 'undefined') window.__tsStart = startHelper;
