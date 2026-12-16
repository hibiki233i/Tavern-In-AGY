// Bundled as text, executed only in an opaque child frame. No Host API lives here.
import jquery from 'jquery';
import lodash from 'lodash';
import { z } from 'zod4';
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

export function startHelper(initial, resources, scripts) {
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
  function rpc(method, params = {}, timeout = 130000) {
    const id = ++callSequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { calls.delete(id); reject(Error('酒馆助手请求没有得到回应。')); }, timeout);
      calls.set(id, (error, result) => { clearTimeout(timer); calls.delete(id); error ? reject(Error(error)) : resolve(result); });
      shell.postMessage({ type: 'ts:bridge-act', action: 'rpc', payload: { id, method, params: plain(params) } }, '*');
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
  const scopes = new Map();
  const flushes = new Map();
  function save(key) {
    const at = key.indexOf(':');
    const scope = at < 0 ? key : key.slice(0, at), rest = at < 0 ? undefined : key.slice(at + 1);
    const params = { scope, value: readScope(key) };
    if (scope === 'character') params.scopeId = s.cardId;
    else if (scope === 'script' || scope === 'extension') params.scopeId = rest;
    else if (scope === 'message') params.messageId = Number(rest);
    return rpc('store', params);
  }
  function persist(key) {
    if (!isLibraryKey(key) && !(access().directWrite && (key === 'chat' || key === 'preset' || key.startsWith('message:')))) return;
    let flush = flushes.get(key);
    if (!flush) flushes.set(key, flush = lodash.debounce(() => save(key).catch(report), 200));
    flush();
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

  function getChatMessages(range = '0-{{lastMessageId}}', options = {}) {
    const match = /^\s*(-?\d+)\s*(?:-\s*(-?\d+))?\s*$/.exec(String(range).replace(/{{lastMessageId}}/gi, String(last())));
    if (!match || options.hide_state === 'hidden') return [];
    const from = normalize(match[1]), to = normalize(match[2] ?? match[1]);
    return s.messages.filter(m => m.message_id >= from && m.message_id <= to &&
      (!options.role || options.role === 'all' || m.role === options.role)).map(m => {
      const { message_id, role, name, message } = m;
      const data = readScope('message:' + message_id);
      const base = { message_id, role, name, is_hidden: false };
      if (!options.include_swipes) return { ...base, message, data, extra: {} };
      const swipes = message_id === 0 && resources.character
        ? [resources.character.firstMessage, ...resources.character.alternateGreetings ?? []] : [message];
      const swipe_id = swipes.length > 1 ? s.greetingIndex : 0;
      swipes[swipe_id] = message;
      return { ...base, swipe_id, swipes, swipes_data: swipes.map((_, i) => i === swipe_id ? data : {}), swipes_info: swipes.map(() => ({})) };
    });
  }

  // ---------- messages: each change becomes floors on the reader's side, reviewed unless direct writes are on
  const messageChange = change => rpc('messages', { change });
  async function setChatMessages(rows) {
    if (!Array.isArray(rows) || !rows.length) throw TypeError('需要消息列表。');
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
      if (Array.isArray(item.swipes)) change.swipes = item.swipes.map(String);
      if (Number.isInteger(item.swipe_id) && item.swipe_id !== (old.swipe ?? 0)) change.swipeId = item.swipe_id;
      if (id === 0 && (change.message !== undefined || change.swipes)) throw Error('开场白只能切换版本，不能改写。');
      if (Object.keys(change).length > 2) await messageChange(change);
      if (item.data && table(item.data) === item.data) {
        scopes.set('message:' + id, copy(item.data));
        persist('message:' + id);
      }
    }
  }
  const setChatMessage = (fields, messageId, { swipe_id } = {}) => setChatMessages([{
    ...(typeof fields === 'string' ? { message: fields } : table(fields)), message_id: messageId ?? last(),
    ...(Number.isInteger(swipe_id) && { swipe_id }) }]);
  async function createChatMessages(rows, { insert_before = 'end' } = {}) {
    if (!Array.isArray(rows) || !rows.length) throw TypeError('需要消息列表。');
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
    if (type === 'extension') return 'extension:' + extension_id;
    return type;
  }
  function variables(id) {
    const getVariables = option => readScope(keyOf(option, id));
    function replaceVariables(value, option) {
      if (table(value) !== value) throw TypeError('变量必须是对象。');
      const key = keyOf(option, id);
      if (key === 'combined') {
        const { stat_data, ...chat } = value;
        scopes.set('chat', copy(chat));
        persist('chat');
        if (stat_data) {
          const message = 'message:' + last();
          scopes.set(message, { ...readScope(message), stat_data: copy(stat_data) });
          persist(message);
        }
      } else {
        (isLibraryKey(key) || key === 'preset' ? persisted : scopes).set(key, copy(value));
        persist(key);
      }
      drawButtons();
    }
    function updateVariablesWith(fn, option) {
      return resolveUpdate(fn(getVariables(option)), value => { replaceVariables(value, option); return copy(value); });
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
      lastUserMessage: s.messages.findLast(m => m.role === 'user')?.message,
      lastCharMessage: s.messages.at(-1).message, lastMessage: s.messages.at(-1).message, lastMessageId: last() };
  }
  const substitute = text => evaluateMacros(String(text), macroContext());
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
  const bookEdits = new Map();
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
    const list = withUids(entries);
    await rpc('worldbook', { op, name, entries: list });
    bookEdits.set(name, list);
    return true;
  }
  const replaceWorldbook = (name, entries) => writeBook('replace', name, entries);
  const createWorldbook = (name, entries = []) => writeBook('create', name, entries);
  async function deleteWorldbook(name) {
    await rpc('worldbook', { op: 'delete', name });
    bookEdits.set(name, null);
    return true;
  }
  async function createWorldbookEntries(name, entries) {
    const old = await readBook(name);
    const added = withUids(entries, old);
    await replaceWorldbook(name, [...old, ...added]);
    return { worldbook: await readBook(name), new_entries: copy(added) };
  }
  async function deleteWorldbookEntries(name, predicate) {
    const old = await readBook(name);
    const deleted = old.filter(e => predicate(e));
    await replaceWorldbook(name, old.filter(e => !deleted.includes(e)));
    return { worldbook: await readBook(name), deleted_entries: deleted };
  }
  function readPreset(name = 'in_use') {
    const key = name === 'in_use' ? s.presetName : name;
    return presetEdits.has(key) ? copy(presetEdits.get(key)) : resource.getPreset(name);
  }
  async function writePreset(op, name, preset) {
    await rpc('preset', { op, name, preset });
    presetEdits.set(name === 'in_use' ? s.presetName : name, preset);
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
      await replaceWorldbook(name, await fn(await readBook(name)));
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
      const old = await readBook(name);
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
    getPreset: readPreset,
    loadPreset: async name => { await rpc('preset', { op: 'load', name }); return true; },
    replacePreset: (name, preset) => writePreset('replace', name, preset),
    createPreset: (name, preset = { prompts: [] }) => writePreset('create', name, preset),
    createOrReplacePreset: (name, preset) => writePreset('create', name, preset).catch(() => writePreset('replace', name, preset)),
    deletePreset: async name => { await rpc('preset', { op: 'delete', name }); presetEdits.delete(name); return true; },
    async updatePresetWith(name, fn) {
      const next = await fn(readPreset(name));
      await writePreset('replace', name, next);
      return readPreset(name);
    },
    setPreset: async (name, partial) => writePreset('replace', name, lodash.merge(readPreset(name), partial)),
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
  let composing = false, draft;
  async function compose(text) {
    if (composing) return;
    composing = true;
    draft = { name: s.userName, mes: text, message: text, is_user: true, role: 'user', message_id: last() + 1 };
    const revision = s.revision;
    try {
      const options = { automatic_trigger: false, quiet_prompt: false };
      await events.emit(ST_EVENT_TYPES.GENERATION_AFTER_COMMANDS, 'normal', options, true);
      const chat = context.chat.map(m => ({ role: m.role, content: m.mes }));
      const inputMessage = chat.at(-1);
      const original = new Map(chat.map(m => [m, m.content]));
      const knownText = new Set(original.values());
      const payload = { chat, dryRun: true };
      await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_PROMPT_READY, payload);
      const request = { ...copy(context.chatCompletionSettings), type: 'normal', messages: payload.chat, dryRun: true };
      await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, request);
      await events.emit(ST_EVENT_TYPES.GENERATE_AFTER_DATA, request, true);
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
    await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_PROMPT_READY, payload);
    const request = { ...copy(context.chatCompletionSettings), type, messages: payload.chat, dryRun: false };
    await events.emit(ST_EVENT_TYPES.CHAT_COMPLETION_SETTINGS_READY, request);
    await events.emit(ST_EVENT_TYPES.GENERATE_AFTER_DATA, request, false);
    const messages = (Array.isArray(request.messages) ? request.messages : [])
      .filter(m => m && typeof m.content === 'string').map(m => ({ role: roleOf(m.role), content: m.content }));
    return injectInto(messages);
  }

  // ---------- generate() and generateRaw(): a background job on the story's executor
  const generations = new Map();
  let generationSequence = 0;
  const history = max => {
    const rows = s.messages.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.message }));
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
    if (!access().hostDom || !document.body || typeof document.createElement !== 'function') return;
    let host = document.getElementById('ts-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'ts-host';
      host.innerHTML = '<div id="sheld" style="display:none"><div id="chat"></div><div id="form_sheld">'
        + '<textarea id="send_textarea"></textarea><div id="send_but"></div></div></div>'
        + '<div id="extensions_settings"></div><div id="extensions_settings2"></div>';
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
    ...tools,
    eventTypes: ST_EVENT_TYPES, eventSource: events, getCurrentChatId: () => s.storyId,
    get chatId() { return s.storyId; }, get characterId() { return s.cardId; },
    get name1() { return s.userName; }, get name2() { return s.charName; },
    get characters() { return { [s.cardId]: resource.getCharData() }; },
    get chat() {
      const rows = getChatMessages().map(m => ({ ...m, mes: m.message, is_user: m.role === 'user', is_system: false }));
      return draft ? [...rows, draft] : rows;
    },
    get chatMetadata() { return { variables: readScope('chat') }; },
    chatCompletionSettings: copy(resources.preset?.settings ?? {}), extensionSettings: {},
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
  const api = {
    ...bridge, ...resource, ...worldbooks, ...scriptMethods(scripts[0] ?? { id: 'widget', name: '面板' }),
    getChatMessages, setChatMessages, setChatMessage, createChatMessages, deleteChatMessages, injectPrompts, uninjectPrompts,
    generate: config => generate(config), generateRaw: config => generate(config, true),
    stopGenerationById: id => stopGeneration(String(id)), stopAllGeneration: () => stopGeneration(),
    async triggerSlash(command) {
      const match = /^\/(pass|echo|getvar|setinput)\s+([\s\S]+)$/i.exec(String(command).trim());
      if (!match || /\|\s*\//.test(match[2])) return bridge.triggerSlash(command);
      const text = substitute(match[2]);
      switch (match[1].toLowerCase()) {
        case 'pass': return text;
        case 'echo': report(text); return text;
        case 'getvar': return lodash.get(readScope('chat'), text);
        case 'setinput': return bridge.setInput(text);
      }
    },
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
    Mvu, _: lodash, z, $: jquery, jQuery: jquery, tavern_events: ST_EVENT_TYPES, iframe_events: IFRAME_EVENT_TYPES,
    toastr: { info: report, warning: report, error: report, success: report } });
  if (scripts.length || access().hostDom) {
    // Opaque frames cannot access the real parent DOM. Scripts expecting a
    // document on their parent see this stage's document and libraries only.
    const localParent = { document, SillyTavern: context, TavernHelper: api, getContext: context.getContext,
      postMessage: shell.postMessage.bind(shell), $: jquery, jQuery: jquery, _: lodash, z, toastr: window.toastr };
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
      if (!next || typeof next.key !== 'string') return;
      if (next.key.startsWith('message:')) messageVars = { ...messageVars, [next.key.slice(8)]: table(next.value) };
      else persisted.set(next.key, table(next.value));
      return;
    }
    if (type !== 'tavern:statSync' || !next || next.storyId !== s.storyId || same(next, s)) return;
    const prev = s, before = last();
    s = next;
    if (!same(prev.chatVariables, s.chatVariables)) scopes.delete('chat');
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
  addEventListener('error', e => report(e.message));
  addEventListener('unhandledrejection', e => report(e.reason));
}

if (typeof window !== 'undefined') window.__tsStart = startHelper;
