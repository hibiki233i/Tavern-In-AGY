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

export function startHelper(initial, resources, scripts) {
  const shell = window.parent;
  let s = initial;
  const events = createContextEventSource();
  const notify = (...args) => events.emit(...args).catch(console.error);
  const tools = createFunctionToolRegistry();
  const scopes = new Map([['preset', resources.preset?.variables ?? {}]]);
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
    if (output) output.textContent = String(message).slice(0, 400);
    else console.warn(message);
  };
  for (const key of ['localStorage', 'sessionStorage']) {
    try { Object.defineProperty(window, key, { configurable: true, value: memoryStorage() }); } catch {}
  }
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
  async function setChatMessages(rows) {
    const row = rows?.[0];
    const currentRow = getChatMessages(-1)[0];
    if (!Array.isArray(rows) || rows.length !== 1 || !row || !last() || !Number.isInteger(row.message_id) ||
        normalize(row.message_id) !== last() || typeof row.message !== 'string' ||
        Object.keys(row).some(k => !['message', 'message_id'].includes(k) &&
          (!Object.hasOwn(currentRow, k) || !same(currentRow[k], row[k]))))
      throw Error('只可申请修改最后一条角色正文。');
    await review('message', row.message);
  }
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
  function readScope(key) {
    if (key === 'combined') return { ...readScope('chat'), ...readScope('message:' + last()) };
    if (scopes.has(key)) return copy(scopes.get(key));
    if (key === 'chat') return copy(s.chatVariables);
    return key === 'message:' + last() ? { stat_data: copy(s.statData) } : {};
  }
  function variables(id) {
    const getVariables = option => readScope(keyOf(option, id));
    function replaceVariables(value, option) {
      if (table(value) !== value) throw TypeError('变量必须是对象。');
      const key = keyOf(option, id);
      if (key === 'combined') {
        const { stat_data, ...chat } = value;
        scopes.set('chat', copy(chat));
        if (stat_data) scopes.set('message:' + last(), { stat_data: copy(stat_data) });
      } else scopes.set(key, copy(value));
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
    scopes.set('script:' + script.id, script.data ?? {});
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
  // A user-initiated dry run only. Capture additions for review without passing
  // a provider request, a model handle or the Host's system prompt to scripts.
  const injections = new Map();
  function uninjectPrompts(ids) {
    for (const id of ids) injections.delete(id);
  }
  function injectPrompts(prompts, { once = false } = {}) {
    for (const prompt of prompts) injections.set(prompt.id, { ...prompt, once });
    return { uninject: () => uninjectPrompts(prompts.map(p => p.id)) };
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
  const context = {
    ...tools, canPerformToolCalls: () => false,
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
  };
  context.getContext = () => context;
  const api = {
    ...bridge, ...resource, ...scriptMethods(scripts[0] ?? { id: 'widget', name: '面板' }),
    getChatMessages, setChatMessages, injectPrompts, uninjectPrompts,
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
    eventRemoveListener: events.off, eventEmit: events.emit, eventEmitAndWait: events.emitAndWait,
    eventClearEvent: events.clearEvent, eventClearListener: events.clearListener, eventClearAll: events.clearAll,
    initializeGlobal(name, value) {
      window[name] = value;
      for (const resolve of waiters.get(name) ?? []) resolve(value);
      waiters.delete(name);
    },
    waitGlobalInitialized(name) {
      if (window[name] != null) return Promise.resolve(window[name]);
      return new Promise(resolve => waiters.set(name, [...waiters.get(name) ?? [], resolve]));
    },
    getAllEnabledScriptButtons: () => Object.fromEntries([...buttons].map(([id, list]) => [id, list.filter(b => b.visible !== false)
      .map(b => ({ button_id: buttonEvent(id, b.name), button_name: b.name }))])),
    getTavernVersion: () => s.version + '-codexhost', getTavernHelperVersion: () => s.version + '-codexhost',
    getTavernHelperExtensionId: () => 'tavern-studio',
    substitudeMacros: substitute, substituteMacros: substitute,
    formatAsTavernRegexedString: (text, source, target, { depth = 0 } = {}) =>
      applyRegexScripts(text, Object.values(resources.regex ?? {}).flat(), { placement: placement[source], target, depth, macroCtx: macroContext() }),
    builtin: { duringGenerating: () => s.generating, parseRegexFromString: parseStRegex,
      promptManager: { getPromptCollection: () => ({ collection: resource.getPreset().prompts }) } },
    errorCatched: fn => function (...args) {
      try { const out = fn.apply(this, args); return out?.catch ? out.catch(report) : out; } catch (err) { report(err); }
    },
  };
  const Mvu = {
    getMvuData: opt => ({ initialized_lorebooks: {}, stat_data: {}, ...api.getVariables(opt) }),
    async replaceMvuData(value, opt = { type: 'message' }) {
      if (opt.type !== 'message' || normalize(opt.message_id) !== last()) throw Error('只可提交最新消息的状态。');
      await review('state', value.stat_data);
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
  if (scripts.length) {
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
    if (type !== 'tavern:statSync' || !next || next.storyId !== s.storyId || same(next, s)) return;
    const prev = s, before = last();
    s = next;
    if (!same(prev.chatVariables, s.chatVariables)) scopes.delete('chat');
    if (!same(prev.statData, s.statData) || before !== last()) scopes.delete('message:' + last());
    if (last() < before) {
      for (const key of scopes.keys()) if (key.startsWith('message:') && Number(key.slice(8)) > last()) scopes.delete(key);
    }
    drawButtons();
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
    drawButtons();
    notify(ST_EVENT_TYPES.APP_READY);
    notify(ST_EVENT_TYPES.CHAT_CHANGED, s.storyId);
  }, { once: true });
  addEventListener('error', e => report(e.message));
  addEventListener('unhandledrejection', e => report(e.reason));
}

if (typeof window !== 'undefined') window.__tsStart = startHelper;
