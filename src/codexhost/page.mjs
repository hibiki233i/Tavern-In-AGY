// Tavern Studio reader for the CodexHost page and Web right sidebar.
// Plain ESM without imports so the Host can load it as-is. Every RPC here maps
// one-to-one onto a handler registered in the backend. Stage-two fields are read
// defensively, so a stage-one backend still renders the plain reader.

const HANDS = [
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'antigravity', name: 'Antigravity' },
  { id: 'codex', name: 'Codex' },
];
const TABS = [
  { id: 'story', name: '本故事' },
  { id: 'presets', name: '预设' },
  { id: 'lorebooks', name: '世界书' },
  { id: 'personas', name: '人设' },
  { id: 'regex', name: '正则' },
];
const KINDS = {
  preset: { name: '预设', get: 'preset.get', remove: 'preset.delete', import: 'preset.import' },
  lorebook: { name: '世界书', get: 'lorebook.get', remove: 'lorebook.delete', import: 'lorebook.import' },
  persona: { name: '人设', remove: 'persona.delete' },
  regex: { name: '正则', remove: 'regex.delete', import: 'regex.import' },
};
const LAST_STORY_KEY = 'tavern-studio:last-story';
const MAX_CARD_BYTES = 1.4 * 1024 * 1024; // base64 must stay under the 2 MiB Host IPC limit
const MAX_JSON_BYTES = 512 * 1024;
const MAX_NAME_CHARS = 64;
const MAX_PERSONA_BYTES = 8 * 1024;
const PROMPT_BUDGET = 256 * 1024; // the context size the preview gauge measures against
const POLL_MS = 2500;
const CUSTOM = '__custom__';

// SillyTavern world-info positions, numeric and named; 4 / atDepth is rendered with its depth.
const LORE_POSITIONS = new Map([
  [0, '角色定义前'], [1, '角色定义后'], [2, '作者注释前'], [3, '作者注释后'],
  [5, '示例前'], [6, '示例后'], [7, '指定出口'],
  ['before', '角色定义前'], ['after', '角色定义后'], ['ANTop', '作者注释前'], ['ANBottom', '作者注释后'],
  ['EMTop', '示例前'], ['EMBottom', '示例后'], ['outlet', '指定出口'],
]);
const REGEX_PLACES = new Map([[1, '玩家输入'], [2, 'AI 输出'], [3, '快捷命令'], [5, '世界书'], [6, '思考过程']]);
const PROMPT_ROLES = new Map([['user', '用户'], ['assistant', '助手']]);

const handName = (id) => HANDS.find((x) => x.id === id)?.name ?? id ?? '未知后端';
const lastIndex = (story) => story?.floors?.at(-1)?.index ?? 0;
const list = (value) => (Array.isArray(value) ? value : []);
const utf8 = new TextEncoder();
const byteLength = (text) => utf8.encode(String(text ?? '')).length;
const kib = (bytes) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 100 * 1024 ? 1 : 0)} KiB`);
const greetingTotal = (story) => Math.max(1, Math.floor(Number(story?.greetingCount)) || 1);
const greetingAt = (story) => Math.min(greetingTotal(story) - 1, Math.max(0, Math.floor(Number(story?.greetingIndex)) || 0));

function errorText(error) {
  const message = error && typeof error.message === 'string' ? error.message : '';
  return message.trim() || '操作没有完成，请重试。';
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function formatDuration(ms) {
  const s = ms / 1000;
  if (s < 59.5) return `${s < 10 ? s.toFixed(1) : Math.round(s)} 秒`;
  const whole = Math.round(s);
  return `${Math.floor(whole / 60)} 分 ${whole % 60} 秒`;
}

function lorePosition(position, depth) {
  if (position === 4 || position === 'atDepth') return Number.isFinite(depth) ? `深度 ${depth}` : '按深度插入';
  return LORE_POSITIONS.get(position) ?? '';
}

// Preset section headers often carry their own rules ("━━ 世界观 ━━"); the divider draws its own.
function sectionTitle(name) {
  const raw = String(name ?? '').trim();
  const bare = raw.replace(/^[\s━─—–=\-*#~·•_|]+|[\s━─—–=\-*#~·•_|]+$/g, '');
  return bare || raw || '未命名分组';
}

function regexScope(script) {
  if (script.markdownOnly && !script.promptOnly) return '仅展示';
  if (script.promptOnly && !script.markdownOnly) return '仅提示词';
  return '双向';
}

async function readJsonFile(file, label) {
  const isJson = file.type === 'application/json' || /\.json$/i.test(file.name);
  if (!isJson) throw new Error(`只支持 JSON 格式的${label}文件。`);
  if (file.size > MAX_JSON_BYTES) throw new Error(`文件超过 512 KiB，请确认选的是${label}导出文件。`);
  const text = await file.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('这个 JSON 文件无法解析，请检查内容。');
  }
  return { text, data, base: file.name.replace(/\.json$/i, '').trim().slice(0, MAX_NAME_CHARS) };
}

function flattenState(value, prefix = '', out = []) {
  for (const [key, item] of Object.entries(value ?? {})) {
    if (out.length >= 200) break;
    const path = prefix ? `${prefix}.${key}` : key;
    if (item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length) {
      flattenState(item, path, out);
    } else if (Array.isArray(item) && item.length === 2 && typeof item[1] === 'string'
      && (item[0] === null || typeof item[0] !== 'object')) {
      // MVU convention: [value, description]
      out.push([path, String(item[0]), item[1]]);
    } else {
      out.push([path, typeof item === 'string' ? item : JSON.stringify(item)]);
    }
  }
  return out;
}

function builder(doc) {
  return function h(tag, attrs, ...kids) {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs ?? {})) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'value') el.value = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (typeof value === 'boolean') el[key] = value;
      else el.setAttribute(key, String(value));
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid != null && kid !== false) el.append(kid);
    }
    return el;
  };
}

export function mount(container, api, context) {
  const doc = container.ownerDocument ?? document;
  const win = doc.defaultView ?? globalThis;
  const hostEl = container.host ?? container;
  const h = builder(doc);
  const uid = Math.random().toString(36).slice(2, 8);
  const invoke = (method, params) => api.backend.invoke(method, params);
  const openThread = typeof api.navigate?.openThread === 'function'
    ? (thread) => api.navigate.openThread(thread)
    : null;

  const state = {
    loading: true,
    stories: [],
    setup: '',
    available: null, // harness ids reported by the Host; null while unknown
    models: new Map(), // harness id -> model labels from catalog()
    lib: { presets: [], lorebooks: [], personas: [], activePersonaId: '', regexScripts: [] },
    libRev: 0,
    story: null,
    view: 'reader', // 'reader' | 'import'
    hands: new Map(), // story id -> chosen writer
    drafts: new Map(), // story id -> unsent action
    threadDraft: '',
    busy: false,
    notice: null, // { tone: 'error' | 'info', text }
    syncError: null,
    confirmUndo: false,
    preview: null, // { prompt, bytes, detailed, truncatedFloors, matchedLore, presetName }
    ledgerOpen: false,
    thoughts: new Set(), // `${story id}:${floor index}` with the reasoning unfolded
    importFile: null,
    importPlayer: '',
    importPersona: null, // persona id, CUSTOM, or null to follow the default persona
    copied: false,
    desk: {
      open: false,
      tab: 'story',
      notice: null,
      expanded: null, // { kind: 'preset' | 'lorebook', id }
      details: new Map(), // `${kind}:${id}` -> preset.get / lorebook.get result
      filter: '',
      confirm: null, // { kind, id } awaiting a delete confirmation
      form: null, // { id: string | null, name, description } persona being written
      note: null, // { id: story id, base, text } author's note draft
      custom: null, // { id: story id, text } custom player name draft
    },
  };

  let disposed = false;
  let pollTimer = 0;
  let polling = false;
  let copyTimer = 0;
  let libTimer = 0;
  let reqSeq = 0;
  let appliedSeq = 0;
  let bodyKey = '';
  let pendingScroll = null;
  let focusNext = null;
  let revealFocus = false;
  let deskScrollReset = false;

  const root = h('div', { class: 'ts-root', lang: 'zh-CN' });
  const header = h('header', { class: 'ts-head' });
  const scroller = h('main', { class: 'ts-scroll', tabindex: '0', 'aria-label': '故事正文' });
  const dock = h('footer', { class: 'ts-dock' });
  const sheet = h('section', { class: 'ts-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `ts-sheet-${uid}` });
  const deskHead = h('div', { class: 'ts-desk-head' });
  const deskTabs = h('div', { class: 'ts-tabs', role: 'tablist', 'aria-label': '设定分页', onkeydown: onTabKey });
  const deskBody = h('div', { class: 'ts-desk-body', role: 'tabpanel', id: `ts-panel-${uid}` });
  const deskStatus = h('div', { class: 'ts-desk-status', 'aria-live': 'polite' });
  const deskLayer = h('div', { class: 'ts-desk-layer' },
    h('div', { class: 'ts-scrim', onclick: () => closeDesk() }),
    h('section', { class: 'ts-desk', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `ts-desk-title-${uid}` },
      deskHead, deskTabs, deskBody, deskStatus));
  const live = h('div', { class: 'ts-sr', 'aria-live': 'polite' });
  sheet.hidden = true;
  deskLayer.hidden = true;
  root.append(header, scroller, dock, sheet, deskLayer, live);
  container.replaceChildren(root);

  const draftBox = h('textarea', {
    class: 'ts-draft', rows: '3', 'aria-label': '你的行动', 'data-focus': 'draft',
    oninput: () => {
      if (state.story) state.drafts.set(state.story.id, draftBox.value);
      if (sendBtn) sendBtn.disabled = state.busy || !draftBox.value.trim();
    },
    onkeydown: (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void send();
      }
    },
  });
  let sendBtn = null;

  // ---------- theme: the page lives in Shadow DOM, so detect instead of relying on ancestor selectors

  function detectInk() {
    const themed = hostEl.closest?.('[data-theme]')?.getAttribute('data-theme') ?? '';
    if (/dark/i.test(themed)) return 'dark';
    if (/light/i.test(themed)) return 'light';
    if (hostEl.closest?.('.dark') || doc.documentElement.classList.contains('dark')) return 'dark';
    const scheme = win.getComputedStyle?.(doc.documentElement).colorScheme;
    if (scheme === 'dark' || scheme === 'light') return scheme;
    return win.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  const syncInk = () => { root.dataset.ink = detectInk(); };
  const themeObserver = new win.MutationObserver(syncInk);
  for (const node of [doc.documentElement, doc.body].filter(Boolean)) {
    themeObserver.observe(node, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
  }
  const schemeQuery = win.matchMedia?.('(prefers-color-scheme: dark)');
  schemeQuery?.addEventListener?.('change', syncInk);
  syncInk();

  // ---------- state helpers

  function announce(text) {
    live.textContent = '';
    win.setTimeout(() => { if (!disposed) live.textContent = text; }, 30);
  }

  function remember(id) {
    try { win.localStorage?.setItem(LAST_STORY_KEY, id); } catch { /* storage may be blocked */ }
  }
  function recall() {
    try { return win.localStorage?.getItem(LAST_STORY_KEY); } catch { return null; }
  }

  const usable = (id) => !state.available || state.available.includes(id);

  function defaultHand(story) {
    const last = story.floors?.at(-1)?.harness;
    if (last && usable(last)) return last;
    const bound = HANDS.find((x) => story.bindings?.[x.id] && usable(x.id));
    return (bound ?? HANDS.find((x) => usable(x.id)) ?? HANDS[0]).id;
  }

  function currentHand() {
    const story = state.story;
    if (!story) return HANDS[0].id;
    if (story.pending) return story.pending.harness;
    const chosen = state.hands.get(story.id);
    if (chosen && usable(chosen)) return chosen;
    const fallback = defaultHand(story);
    state.hands.set(story.id, fallback);
    return fallback;
  }

  async function call(method, params) {
    const seq = ++reqSeq;
    const view = await invoke(method, params);
    return { view, seq };
  }

  // Returns false when a newer response has already been applied.
  function applyView(view, seq) {
    if (!view || typeof view !== 'object' || seq < appliedSeq) return false;
    appliedSeq = seq;
    const previous = state.story;
    if (previous?.id !== view.id) {
      if (previous) state.drafts.set(previous.id, draftBox.value);
      draftBox.value = state.drafts.get(view.id) ?? '';
      state.confirmUndo = false;
      state.preview = null;
      state.syncError = null;
      state.threadDraft = '';
      pendingScroll = 'bottom';
      remember(view.id);
    }
    state.story = view;
    if (!view.pending) state.syncError = null;
    const entry = { id: view.id, name: view.name, count: lastIndex(view), presetId: view.presetId ?? null };
    const at = state.stories.findIndex((x) => x.id === view.id);
    if (at >= 0) state.stories[at] = entry;
    else state.stories.unshift(entry);
    schedulePoll();
    return true;
  }

  // Accepts library() and every workshop response; only the lists present are replaced.
  function applyLibrary(result) {
    if (!result || typeof result !== 'object') return;
    const lib = state.lib;
    if (Array.isArray(result.presets)) lib.presets = result.presets;
    if (Array.isArray(result.lorebooks)) lib.lorebooks = result.lorebooks;
    if (Array.isArray(result.personas)) lib.personas = result.personas;
    if (typeof result.activePersonaId === 'string') lib.activePersonaId = result.activePersonaId;
    if (Array.isArray(result.regexScripts)) lib.regexScripts = result.regexScripts;
    state.libRev += 1;
  }

  function selection(extra) {
    const story = state.story;
    const hand = currentHand();
    return {
      id: story.id, revision: story.revision, harness: hand,
      thread: story.bindings?.[hand]?.thread ?? '', input: '', ...extra,
    };
  }

  function setNotice(scope, notice) {
    if (scope === 'desk') state.desk.notice = notice;
    else state.notice = notice;
  }

  function say(text) {
    state.desk.notice = { tone: 'info', text };
    announce(text);
  }

  function deskError(text) {
    state.desk.notice = { tone: 'error', text };
    announce(text);
  }

  // Runs one user action at a time. Mutating actions re-read the story on failure,
  // because the backend may have reserved a pending turn before the error.
  // Controls are disabled while busy, so focus returns to the same control afterwards.
  async function act(fn, { refresh = false, scope = 'main' } = {}) {
    if (state.busy || disposed) return;
    const keep = activeElement()?.getAttribute('data-focus') ?? null;
    state.busy = true;
    setNotice(scope, null);
    render();
    try {
      await fn();
    } catch (error) {
      if (disposed) return;
      const text = errorText(error);
      setNotice(scope, { tone: 'error', text });
      announce(text);
      if (refresh && state.story) {
        try {
          const { view, seq } = await call('get', { id: state.story.id });
          applyView(view, seq);
        } catch { /* keep the original error visible */ }
      }
    } finally {
      if (!disposed) {
        state.busy = false;
        if (!focusNext && keep) focusNext = keep;
        render();
      }
    }
  }

  // ---------- polling a pending turn

  function schedulePoll(delay = POLL_MS) {
    win.clearTimeout(pollTimer);
    pollTimer = 0;
    const pending = state.story?.pending;
    if (disposed || !pending || !pending.turnId || pending.stopping || state.syncError) return;
    pollTimer = win.setTimeout(pollOnce, doc.hidden ? delay * 3 : delay);
  }

  async function pollOnce() {
    pollTimer = 0;
    const before = state.story;
    if (disposed || !before?.pending) return;
    if (state.busy || polling) return schedulePoll();
    polling = true;
    let changed = false;
    try {
      const { view, seq } = await call('sync', { id: before.id });
      if (disposed || state.story?.id !== before.id) return;
      changed = view.revision !== before.revision || view.pending?.turnId !== before.pending?.turnId
        || Boolean(view.pending) !== Boolean(before.pending);
      if (applyView(view, seq) && !view.pending && lastIndex(view) > lastIndex(before)) {
        pendingScroll = 'bottom';
        announce(`第 ${lastIndex(view)} 楼写好了`);
      }
    } catch (error) {
      if (disposed || state.story?.id !== before.id) return;
      state.syncError = errorText(error);
      announce(state.syncError);
      changed = true;
    } finally {
      polling = false;
    }
    if (changed) render();
    schedulePoll();
  }

  function onVisibility() {
    if (!doc.hidden && state.story?.pending && !state.syncError) schedulePoll(200);
  }
  doc.addEventListener('visibilitychange', onVisibility);

  // ---------- actions

  async function load() {
    try {
      const library = await invoke('library');
      state.stories = list(library?.stories);
      state.setup = typeof library?.setup === 'string' ? library.setup : '';
      applyLibrary(library);
    } catch (error) {
      state.notice = { tone: 'error', text: errorText(error) };
    }
    loadWriters();
    const want = recall();
    const target = state.stories.find((x) => x.id === want) ?? state.stories[0];
    if (target) {
      try {
        const { view, seq } = await call('get', { id: target.id });
        applyView(view, seq);
      } catch (error) {
        state.notice = { tone: 'error', text: errorText(error) };
      }
    }
    if (!state.story) state.view = 'import';
    state.loading = false;
    render();
  }

  // available() stays authoritative; catalog() adds model names and stands in only when available() fails.
  function loadWriters() {
    let fromCatalog = null;
    let availableFailed = false;
    invoke('available').then(
      (ids) => { if (Array.isArray(ids)) state.available = ids; if (!disposed) render(); },
      () => {
        availableFailed = true;
        if (fromCatalog && !disposed) { state.available = fromCatalog; render(); }
      },
    );
    invoke('catalog').then(
      (catalog) => {
        const harnesses = list(catalog?.harnesses).filter((x) => x && typeof x.id === 'string');
        state.models = new Map(harnesses.map((x) => [x.id,
          list(x.models).map((m) => String(m?.label || m?.id || '').trim()).filter(Boolean)]));
        if (harnesses.length) fromCatalog = harnesses.filter((x) => x.ready).map((x) => x.id);
        if (availableFailed && fromCatalog) state.available = fromCatalog;
        if (!disposed) render();
      },
      () => { /* without the catalog every writer keeps its plain binding guide */ },
    );
  }

  function refreshLibrarySoon() {
    win.clearTimeout(libTimer);
    libTimer = win.setTimeout(async () => {
      libTimer = 0;
      try {
        const library = await invoke('library');
        if (disposed) return;
        applyLibrary(library);
        if (!state.busy) render();
      } catch { /* counts catch up on the next library read */ }
    }, 450);
  }

  async function refreshStory() {
    if (!state.story) return;
    try {
      const { view, seq } = await call('get', { id: state.story.id });
      applyView(view, seq);
    } catch { /* the next read catches up */ }
  }

  function openStory(id) {
    if (id === state.story?.id && state.view === 'reader') return;
    void act(async () => {
      const { view, seq } = await call('get', { id });
      applyView(view, seq);
      state.view = 'reader';
      pendingScroll = 'bottom';
    });
  }

  async function pickFile(file) {
    if (!file || state.busy) return;
    const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);
    const isJson = file.type === 'application/json' || /\.json$/i.test(file.name);
    state.notice = null;
    if (!isPng && !isJson) {
      state.notice = { tone: 'error', text: '只支持 PNG 或 JSON 格式的角色卡。' };
    } else if (file.size > MAX_CARD_BYTES) {
      state.notice = { tone: 'error', text: '卡片文件超过 1.4 MB。请压缩图片，或改用 JSON 卡。' };
    } else {
      try {
        const data = isPng ? toBase64(new Uint8Array(await file.arrayBuffer())) : await file.text();
        if (!isPng) JSON.parse(data);
        state.importFile = { name: file.name, kind: isPng ? 'png' : 'json', data };
      } catch {
        state.notice = { tone: 'error', text: isPng ? '读取图片失败，请重新选择。' : '这个 JSON 文件无法解析，请检查卡片内容。' };
      }
    }
    if (state.notice) announce(state.notice.text);
    focusNext = 'create';
    render();
  }

  // '' means "just a name"; otherwise the persona the new story starts with.
  function importPersonaChoice() {
    const personas = state.lib.personas;
    if (!personas.length || state.importPersona === CUSTOM) return '';
    if (state.importPersona && personas.some((p) => p.id === state.importPersona)) return state.importPersona;
    return personas.some((p) => p.id === state.lib.activePersonaId) ? state.lib.activePersonaId : '';
  }

  function createStory() {
    const file = state.importFile;
    if (!file) return;
    const personaId = importPersonaChoice();
    void act(async () => {
      const params = file.kind === 'png' ? { png: file.data } : { json: file.data };
      if (personaId) {
        params.personaId = personaId;
      } else {
        const player = state.importPlayer.trim();
        if (player) params.player = player;
      }
      const { view, seq } = await call('create', params);
      state.importFile = null;
      state.importPlayer = '';
      state.view = 'reader';
      applyView(view, seq);
      focusNext = 'draft';
      announce(`已开始新故事《${view.name}》`);
    });
  }

  function bind() {
    // Send the link as pasted: the backend parses it and rejects threads on other hosts.
    const thread = state.threadDraft.trim();
    const hand = currentHand();
    if (!thread) {
      state.notice = { tone: 'error', text: '请粘贴专用会话的链接或 ID。' };
      focusNext = 'thread';
      render();
      return;
    }
    void act(async () => {
      const { view, seq } = await call('bind', selection({ thread }));
      state.threadDraft = '';
      applyView(view, seq);
      focusNext = 'draft';
      state.notice = { tone: 'info', text: `${handName(hand)} 的专用会话已绑定，可以开始写了。` };
      announce(state.notice.text);
    }, { refresh: true });
  }

  function send() {
    const story = state.story;
    const hand = currentHand();
    const text = draftBox.value.trim();
    if (!story || story.pending || state.busy || !text || !story.bindings?.[hand]) return;
    const floor = lastIndex(story) + 1;
    return act(async () => {
      const { view, seq } = await call('start', selection({ input: text }));
      draftBox.value = '';
      state.drafts.delete(story.id);
      applyView(view, seq);
      pendingScroll = 'bottom';
      announce(`已交给 ${handName(hand)}，正在写第 ${floor} 楼`);
    }, { refresh: true });
  }

  function stop() {
    const pending = state.story?.pending;
    if (!pending) return;
    void act(async () => {
      const { view, seq } = await call('stop', { id: state.story.id, key: pending.key });
      applyView(view, seq);
      state.notice = { tone: 'info', text: `已停止。${handName(pending.harness)} 要重新绑定一个新会话后才能继续执笔。` };
      announce(state.notice.text);
    }, { refresh: true });
  }

  function discard() {
    const pending = state.story?.pending;
    if (!pending) return;
    void act(async () => {
      const { view, seq } = await call('discard', { id: state.story.id, key: pending.key });
      applyView(view, seq);
      state.notice = { tone: 'info', text: `已放弃本轮。${handName(pending.harness)} 要重新绑定一个新会话后才能继续执笔。` };
      announce(state.notice.text);
    }, { refresh: true });
  }

  function retrySync() {
    state.syncError = null;
    render();
    void pollOnce();
  }

  function undo() {
    void act(async () => {
      const { view, seq } = await call('undo', selection());
      state.confirmUndo = false;
      applyView(view, seq);
      focusNext = 'draft';
      state.notice = { tone: 'info', text: '已撤回最后一楼。各后端都要重新绑定新会话。' };
      announce(state.notice.text);
    }, { refresh: true });
  }

  function preview() {
    const text = draftBox.value.trim();
    if (!text) {
      state.notice = { tone: 'error', text: '先写下你的行动，才能预览这一轮的完整上下文。' };
      focusNext = 'draft';
      render();
      return;
    }
    void act(async () => {
      const params = selection({ input: text });
      let result;
      try {
        const detail = await invoke('previewDetail', params);
        if (!detail || typeof detail.prompt !== 'string') throw new Error('previewDetail unavailable');
        result = {
          detailed: true,
          prompt: detail.prompt,
          bytes: Number.isFinite(detail.bytes) ? detail.bytes : byteLength(detail.prompt),
          truncatedFloors: Math.max(0, Number(detail.truncatedFloors) || 0),
          matchedLore: list(detail.matchedLore),
          presetName: typeof detail.presetName === 'string' ? detail.presetName : '',
        };
      } catch {
        // Older backends only know preview(); its errors are the ones worth showing.
        const prompt = String(await invoke('preview', params));
        result = { detailed: false, prompt, bytes: byteLength(prompt), truncatedFloors: 0, matchedLore: [], presetName: '' };
      }
      state.preview = result;
      focusNext = 'sheet-close';
    });
  }

  function closePreview() {
    state.preview = null;
    focusNext = 'preview';
    render();
  }

  function switchGreeting(step) {
    const story = state.story;
    if (!story || story.pending || story.floors.length) return;
    const count = greetingTotal(story);
    const next = greetingAt(story) + step;
    if (next < 0 || next >= count) return;
    void act(async () => {
      const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, greetingIndex: next });
      applyView(view, seq);
      announce(`已换成第 ${next + 1} 版开场白`);
      focusNext = next === 0 ? 'greet-next' : next === count - 1 ? 'greet-prev' : step < 0 ? 'greet-prev' : 'greet-next';
    }, { refresh: true });
  }

  async function copySetup() {
    try {
      await win.navigator.clipboard.writeText(state.setup);
      state.copied = true;
      win.clearTimeout(copyTimer);
      copyTimer = win.setTimeout(() => { state.copied = false; if (!disposed) render(); }, 1800);
      announce('启动语已复制');
    } catch {
      state.notice = { tone: 'error', text: '无法写入剪贴板，请手动选中启动语复制。' };
    }
    focusNext = 'copy';
    render();
  }

  // ---------- desk: story settings and the shared libraries

  const detailKey = (kind, id) => `${kind}:${id}`;
  const isConfirming = (kind, id) => state.desk.confirm?.kind === kind && state.desk.confirm.id === id;
  const isExpanded = (kind, id) => state.desk.expanded?.kind === kind && state.desk.expanded.id === id;

  function visibleTabs() {
    const reading = state.view === 'reader' && Boolean(state.story);
    return TABS.filter((tab) => tab.id !== 'story' || reading);
  }

  function openDesk() {
    const tabs = visibleTabs();
    if (!tabs.some((tab) => tab.id === state.desk.tab)) state.desk.tab = tabs[0].id;
    state.desk.open = true;
    state.desk.notice = null;
    state.desk.confirm = null;
    deskScrollReset = true;
    focusNext = `tab-${state.desk.tab}`;
    render();
  }

  function closeDesk() {
    if (!state.desk.open) return;
    state.desk.open = false;
    state.desk.confirm = null;
    state.desk.notice = null;
    focusNext = 'desk-open';
    render();
  }

  function switchTab(id) {
    if (state.desk.tab === id) return;
    state.desk.tab = id;
    state.desk.confirm = null;
    state.desk.notice = null;
    deskScrollReset = true;
    focusNext = `tab-${id}`;
    render();
  }

  function onTabKey(event) {
    const tabs = visibleTabs();
    const at = tabs.findIndex((tab) => tab.id === state.desk.tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (at + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (at - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    switchTab(tabs[next].id);
  }

  // Opens another tab, optionally unfolding one preset or lorebook there.
  function jumpTo(tab, kind, id) {
    state.desk.tab = tab;
    state.desk.confirm = null;
    state.desk.notice = null;
    deskScrollReset = true;
    revealFocus = true;
    if (kind) {
      state.desk.expanded = { kind, id };
      state.desk.filter = '';
      focusNext = `${kind}-open-${id}`;
      loadDetail(kind, id);
    } else {
      focusNext = `tab-${tab}`;
      render();
    }
  }

  function configure(patch, message) {
    const story = state.story;
    if (!story || story.pending) return;
    void act(async () => {
      const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, ...patch });
      applyView(view, seq);
      if (message) say(message);
    }, { refresh: true, scope: 'desk' });
  }

  function choosePersona(value) {
    const story = state.story;
    if (!story || state.busy) return;
    if (value === CUSTOM) {
      state.desk.custom = { id: story.id, text: story.player ?? '' };
      focusNext = 'custom-player';
      render();
      return;
    }
    state.desk.custom = null;
    const persona = state.lib.personas.find((p) => p.id === value);
    configure({ personaId: value }, `已改用人设「${persona?.name ?? '未命名'}」。`);
  }

  const canSaveCustom = (story, text) => Boolean(text.trim()) && (Boolean(story.personaId) || text.trim() !== story.player);

  function saveCustomPlayer() {
    const story = state.story;
    const draft = state.desk.custom;
    if (!story || !draft || state.busy) return;
    const name = draft.text.trim();
    if (!name) {
      deskError('先写下你在故事里的称呼。');
      focusNext = 'custom-player';
      render();
      return;
    }
    if (!canSaveCustom(story, draft.text)) return;
    configure({ personaId: null, player: name }, `已改用称呼「${name}」。`);
  }

  function syncNote(story) {
    const saved = typeof story.authorsNote === 'string' ? story.authorsNote : '';
    let note = state.desk.note;
    if (!note || note.id !== story.id) {
      note = state.desk.note = { id: story.id, base: saved, text: saved };
    } else if (note.base !== saved) {
      if (note.text === note.base || note.text === saved) note.text = saved;
      note.base = saved;
    }
    return note;
  }

  function saveNote() {
    const note = state.desk.note;
    if (!note || note.text === note.base || state.busy) return;
    configure({ authorsNote: note.text }, '作者注释已保存。');
  }

  function importJson(kind, file) {
    if (!file || state.busy) return;
    const label = KINDS[kind].name;
    void act(async () => {
      const picked = await readJsonFile(file, label);
      const params = { json: picked.text };
      // Presets carry no name of their own; a lorebook keeps its embedded name when it has one.
      if (kind === 'preset' && picked.base) params.name = picked.base;
      if (kind === 'lorebook' && picked.base && typeof picked.data?.name !== 'string') params.name = picked.base;
      const result = await invoke(KINDS[kind].import, params);
      applyLibrary(result);
      if (kind === 'preset') say(`已导入预设「${result?.preset?.name ?? picked.base}」。`);
      else if (kind === 'lorebook') say(`已导入世界书「${result?.lorebook?.name ?? picked.base}」。`);
      else say(Number(result?.added) > 0 ? `已导入 ${result.added} 条正则。` : '这个文件里没有可导入的新正则。');
      focusNext = `${kind}-import`;
    }, { scope: 'desk' });
  }

  function loadDetail(kind, id) {
    void act(async () => {
      const detail = await invoke(KINDS[kind].get, { id });
      if (detail && typeof detail === 'object') state.desk.details.set(detailKey(kind, id), detail);
    }, { scope: 'desk' });
  }

  function toggleExpand(kind, id) {
    const desk = state.desk;
    const same = isExpanded(kind, id);
    desk.expanded = same ? null : { kind, id };
    desk.filter = '';
    desk.confirm = null;
    focusNext = `${kind}-open-${id}`;
    if (same) render();
    else loadDetail(kind, id);
  }

  // Toggles flip locally first, so the checkbox does not flicker while the call is in flight.
  function togglePrompt(presetId, prompt, enabled) {
    if (state.busy) return;
    prompt.enabled = enabled;
    void act(async () => {
      try {
        const detail = await invoke('preset.togglePrompt', { id: presetId, identifier: prompt.identifier, enabled });
        if (Array.isArray(detail?.prompts)) state.desk.details.set(detailKey('preset', presetId), detail);
        refreshLibrarySoon();
      } catch (error) {
        prompt.enabled = !enabled;
        throw error;
      }
    }, { scope: 'desk' });
  }

  function toggleEntry(bookId, entry, enabled) {
    if (state.busy) return;
    entry.enabled = enabled;
    void act(async () => {
      try {
        const detail = await invoke('lorebook.toggleEntry', { id: bookId, uid: entry.uid, enabled });
        if (Array.isArray(detail?.entries)) state.desk.details.set(detailKey('lorebook', bookId), detail);
      } catch (error) {
        entry.enabled = !enabled;
        throw error;
      }
    }, { scope: 'desk' });
  }

  function toggleRegex(script, enabled) {
    if (state.busy) return;
    script.disabled = !enabled;
    void act(async () => {
      try {
        applyLibrary(await invoke('regex.toggle', { id: script.id, disabled: !enabled }));
      } catch (error) {
        script.disabled = enabled;
        throw error;
      }
    }, { scope: 'desk' });
  }

  function askDelete(kind, id) {
    state.desk.confirm = { kind, id };
    focusNext = 'delete-cancel';
    render();
  }

  function cancelDelete(kind, id) {
    state.desk.confirm = null;
    focusNext = `${kind}-delete-${id}`;
    render();
  }

  function remove(kind, id, name) {
    void act(async () => {
      applyLibrary(await invoke(KINDS[kind].remove, { id }));
      const desk = state.desk;
      desk.confirm = null;
      desk.details.delete(detailKey(kind, id));
      if (isExpanded(kind, id)) desk.expanded = null;
      if (kind === 'persona' && desk.form?.id === id) desk.form = null;
      say(`已删除${KINDS[kind].name}「${name}」。`);
      focusNext = kind === 'persona' ? 'persona-new' : `${kind}-import`;
      // The open story may have been using what was just deleted.
      if (kind !== 'regex') await refreshStory();
    }, { scope: 'desk' });
  }

  function editPersona(persona) {
    state.desk.form = persona
      ? { id: persona.id, name: persona.name ?? '', description: persona.description ?? '' }
      : { id: null, name: '', description: '' };
    state.desk.confirm = null;
    focusNext = 'persona-name';
    render();
  }

  function cancelPersona() {
    const id = state.desk.form?.id;
    state.desk.form = null;
    focusNext = id ? `persona-edit-${id}` : 'persona-new';
    render();
  }

  function savePersona() {
    const form = state.desk.form;
    if (!form || state.busy) return;
    const name = form.name.trim();
    const problem = !name ? '先给人设写一个称呼。'
      : [...name].length > MAX_NAME_CHARS ? `称呼最多 ${MAX_NAME_CHARS} 个字。`
        : byteLength(form.description) > MAX_PERSONA_BYTES ? '设定描述超过 8 KiB，请精简一些。' : '';
    if (problem) {
      deskError(problem);
      focusNext = name ? 'persona-desc' : 'persona-name';
      render();
      return;
    }
    void act(async () => {
      const params = { name, description: form.description };
      if (form.id) params.id = form.id;
      const result = await invoke('persona.save', params);
      applyLibrary(result);
      state.desk.form = null;
      say(form.id ? `已更新人设「${name}」。` : `已新建人设「${name}」。`);
      const savedId = result?.persona?.id ?? form.id;
      focusNext = savedId ? `persona-edit-${savedId}` : 'persona-new';
      if (form.id && state.story?.personaId === form.id) await refreshStory();
    }, { scope: 'desk' });
  }

  function activatePersona(persona) {
    void act(async () => {
      applyLibrary(await invoke('persona.activate', { id: persona.id }));
      say(`「${persona.name}」已设为默认人设，开新故事时会先选中它。`);
      focusNext = `persona-edit-${persona.id}`;
    }, { scope: 'desk' });
  }

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.preview) {
      event.stopPropagation();
      closePreview();
    } else if (state.desk.open) {
      // A search field clears itself first.
      if (event.target?.type === 'search' && event.target.value) return;
      event.stopPropagation();
      const confirm = state.desk.confirm;
      if (confirm) cancelDelete(confirm.kind, confirm.id);
      else closeDesk();
    } else if (state.confirmUndo) {
      event.stopPropagation();
      state.confirmUndo = false;
      focusNext = 'undo';
      render();
    }
  });

  // ---------- rendering

  function noticeLine() {
    const notice = state.notice;
    return notice ? h('p', { class: `ts-notice is-${notice.tone}`, text: notice.text }) : null;
  }

  function threadButton(thread, label = '打开写作会话') {
    if (!openThread || !thread) return null;
    return h('button', { class: 'ts-btn', type: 'button', onclick: () => openThread(thread), text: label });
  }

  function prose(text, className = 'ts-prose') {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((x) => x.trim()).filter(Boolean);
    return h('div', { class: className }, lines.map((line) => h('p', { text: line })));
  }

  function renderHeader() {
    const story = state.view === 'reader' ? state.story : null;
    const total = lastIndex(story);
    const switching = state.stories.length > 0;
    const title = h('div', { class: `ts-title${switching ? ' is-switch' : ''}` },
      h('h1', { text: story ? story.name : '酒馆书房' }),
      story ? h('span', { class: 'ts-count', text: total ? `${total} 楼` : '尚未开篇' }) : null);
    if (switching) {
      // The title is the archive switcher: a transparent native select sits over it.
      const select = h('select', {
        class: 'ts-switch', disabled: state.busy, 'data-focus': 'story', 'aria-label': '切换存档',
        onchange: (event) => openStory(event.target.value),
      },
      !story ? h('option', { value: '', text: '选择存档', disabled: true }) : null,
      state.stories.map((x) => h('option', { value: x.id, text: `${x.name}（${x.count} 楼）` })));
      select.value = story ? story.id : '';
      title.append(h('span', { class: 'ts-caret', 'aria-hidden': 'true' }), select);
    }

    const tools = h('div', { class: 'ts-head-tools' });
    if (state.view === 'reader') {
      tools.append(h('button', {
        class: 'ts-btn', type: 'button', disabled: state.busy, 'data-focus': 'new',
        onclick: () => { state.view = 'import'; state.notice = null; focusNext = 'file'; render(); },
        text: '新故事',
      }));
    }
    tools.append(h('button', {
      class: 'ts-btn', type: 'button', disabled: state.loading, 'data-focus': 'desk-open',
      'aria-haspopup': 'dialog', 'aria-expanded': String(state.desk.open),
      onclick: openDesk, text: '设定',
    }));
    header.replaceChildren(h('div', { class: 'ts-measure ts-head-row' }, title, tools));
  }

  function identityFields() {
    const personas = state.lib.personas;
    const playerId = `ts-player-${uid}`;
    const playerFields = () => [
      h('label', { class: 'ts-label', for: playerId, text: '你在故事里的称呼' }),
      h('input', {
        id: playerId, class: 'ts-field', value: state.importPlayer, maxlength: String(MAX_NAME_CHARS), placeholder: '旅人',
        autocomplete: 'off', 'data-focus': 'player',
        oninput: (event) => { state.importPlayer = event.target.value; },
        onkeydown: (event) => { if (event.key === 'Enter') createStory(); },
      }),
    ];
    if (!personas.length) return playerFields();
    const chosen = importPersonaChoice();
    const selectId = `ts-persona-${uid}`;
    const select = h('select', {
      id: selectId, class: 'ts-choice', disabled: state.busy, 'data-focus': 'import-persona',
      onchange: (event) => { state.importPersona = event.target.value; focusNext = 'import-persona'; render(); },
    },
    personas.map((p) => h('option', { value: p.id, text: p.id === state.lib.activePersonaId ? `${p.name}（默认）` : p.name })),
    h('option', { value: CUSTOM, text: '只用一个称呼' }));
    select.value = chosen || CUSTOM;
    const persona = personas.find((p) => p.id === chosen);
    return [
      h('label', { class: 'ts-label', for: selectId, text: '你在故事里的身份' }),
      select,
      persona
        ? h('p', { class: 'ts-excerpt', text: persona.description || '这个人设还没有写设定描述。' })
        : playerFields(),
    ];
  }

  function importView() {
    const first = !state.stories.length;
    const file = state.importFile;
    const fileId = `ts-file-${uid}`;
    const fileInput = h('input', {
      type: 'file', id: fileId, class: 'ts-file', accept: '.png,.json,image/png,application/json',
      'data-focus': 'file', disabled: state.busy,
      onchange: (event) => {
        const picked = event.target.files?.[0];
        event.target.value = '';
        void pickFile(picked);
      },
    });
    const zone = h('label', {
      class: `ts-drop${file ? ' has-file' : ''}`, for: fileId,
      ondragover: (event) => { event.preventDefault(); zone.classList.add('is-over'); },
      ondragleave: () => zone.classList.remove('is-over'),
      ondrop: (event) => {
        event.preventDefault();
        zone.classList.remove('is-over');
        void pickFile(event.dataTransfer?.files?.[0]);
      },
    },
    h('strong', { text: file ? file.name : '选择角色卡文件' }),
    h('span', { text: file ? '点按或拖入可以更换。' : '也可以把文件拖到这里。支持 PNG（V2/V3）和 JSON 角色卡。' }));

    return h('section', { class: 'ts-import ts-measure' },
      h('h2', { text: first ? '从一张角色卡开始' : '开始新故事' }),
      h('p', { class: 'ts-lede', text: '角色卡和剧情只保存在本机的插件目录里。每一楼由你选择的 Claude Code、Antigravity 或 Codex 专用会话执笔，可以随时换人接着写。' }),
      fileInput, zone,
      identityFields(),
      noticeLine(),
      h('div', { class: 'ts-row ts-row-end' },
        first ? null : h('button', {
          class: 'ts-btn', type: 'button', disabled: state.busy || !state.story, 'data-focus': 'cancel',
          onclick: () => { state.view = 'reader'; state.notice = null; focusNext = 'new'; render(); },
          text: '返回当前故事',
        }),
        h('button', {
          class: 'ts-primary', type: 'button', 'data-focus': 'create',
          disabled: state.busy || !file, onclick: createStory,
          text: state.busy ? '正在导入…' : '开始新故事',
        })));
  }

  function floorBlock(story, floor) {
    const body = floor.displayText ?? floor.text;
    const thinking = typeof floor.thinking === 'string' ? floor.thinking.trim() : '';
    const key = `${story.id}:${floor.index}`;
    const notes = [];
    if (Number(floor.matchedLoreCount) > 0) notes.push(`世界书 ${floor.matchedLoreCount} 条`);
    if (Number(floor.durationMs) > 0) notes.push(formatDuration(Number(floor.durationMs)));
    return h('article', {
      class: 'ts-floor', 'data-hand': floor.harness,
      'aria-label': `第 ${floor.index} 楼，${handName(floor.harness)} 执笔`,
    },
    floor.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), floor.input) : null,
    thinking ? h('details', {
      class: 'ts-thought', open: state.thoughts.has(key),
      ontoggle: (event) => {
        if (event.currentTarget.open) state.thoughts.add(key);
        else state.thoughts.delete(key);
      },
    },
    h('summary', { text: '思考过程' }),
    prose(thinking, 'ts-thought-body')) : null,
    prose(body),
    h('p', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: `第 ${floor.index} 楼` }),
      h('span', { class: 'ts-hand-tag', text: handName(floor.harness) }),
      notes.map((note) => h('span', { class: 'ts-floor-note', text: note }))));
  }

  function openingBlock(story) {
    const count = greetingTotal(story);
    const at = greetingAt(story);
    const canSwitch = count > 1 && !story.floors.length && !story.pending;
    return h('article', { class: 'ts-floor ts-opening', 'data-hand': 'card', 'aria-label': '开场白' },
      prose(story.opening),
      h('div', { class: 'ts-colophon' },
        h('span', { class: 'ts-hand-tag', text: '开场白，来自角色卡' }),
        canSwitch ? h('span', { class: 'ts-greet', role: 'group', 'aria-label': '切换开场白' },
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': 'greet-prev', disabled: state.busy || at <= 0,
            onclick: () => switchGreeting(-1), text: '上一版',
          }),
          h('span', { class: 'ts-greet-at', text: `${at + 1} / ${count}` }),
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': 'greet-next', disabled: state.busy || at >= count - 1,
            onclick: () => switchGreeting(1), text: '下一版',
          })) : null));
  }

  function pendingBlock(story) {
    const pending = story.pending;
    const stalled = Boolean(state.syncError) || !pending.turnId || Boolean(pending.stopping);
    const label = !pending.turnId
      ? '这一楼没有收到发送回执。'
      : pending.stopping
        ? '这一楼正在停止或等待确认。'
        : state.syncError
          ? '这一楼暂时读不到结果。'
          : `${handName(pending.harness)} 正在执笔…`;
    return h('article', {
      class: `ts-floor is-pending${stalled ? ' is-stalled' : ''}`, 'data-hand': pending.harness,
      'aria-label': `第 ${lastIndex(story) + 1} 楼，${handName(pending.harness)} 执笔中`,
    },
    pending.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), pending.input) : null,
    h('p', { class: 'ts-penning', text: label }),
    h('p', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: `第 ${lastIndex(story) + 1} 楼` }),
      h('span', { class: 'ts-hand-tag', text: handName(pending.harness) })));
  }

  function ledger(stat) {
    const rows = flattenState(stat);
    if (!rows.length) return null;
    return h('details', {
      class: 'ts-ledger', open: state.ledgerOpen,
      ontoggle: (event) => { state.ledgerOpen = event.currentTarget.open; },
    },
    h('summary', { text: `当前状态（${rows.length} 项）` }),
    h('dl', {}, rows.map(([key, value, note]) => [
      h('dt', { text: key }),
      h('dd', {}, value, note ? h('span', { class: 'ts-note', text: note }) : null),
    ])));
  }

  function readerView(story) {
    const first = story.floors[0]?.index ?? 1;
    const items = [];
    if (first > 1) {
      items.push(h('p', { class: 'ts-gap', text: `更早的 ${first - 1} 楼篇幅较长，没有载入。这里从第 ${first} 楼开始。` }));
    } else if (story.opening) {
      items.push(openingBlock(story));
    }
    for (const floor of story.floors) items.push(floorBlock(story, floor));
    if (story.pending) items.push(pendingBlock(story));
    else if (!story.floors.length) {
      items.push(h('p', { class: 'ts-empty', text: `写下${story.player}的第一个行动，再选一位执笔者，故事就从第 1 楼开始。` }));
    }
    items.push(ledger(story.state));
    return h('div', { class: 'ts-manuscript ts-measure' }, items);
  }

  function bodySignature() {
    if (state.loading) return 'loading';
    if (state.view === 'import' || !state.story) {
      return JSON.stringify(['import', state.importFile?.name, state.busy, state.notice?.text, state.stories.length,
        Boolean(state.story), state.importPersona, state.libRev]);
    }
    const s = state.story;
    return JSON.stringify([s.id, s.revision, lastIndex(s), s.floors.length, s.pending?.key, s.pending?.turnId,
      Boolean(s.pending?.stopping), Boolean(state.syncError), greetingAt(s), greetingTotal(s),
      s.floors.length ? false : state.busy]);
  }

  // Returns true when the manuscript was rebuilt.
  function renderBody() {
    const key = bodySignature();
    if (key === bodyKey) return false;
    bodyKey = key;
    let content;
    if (state.loading) content = h('p', { class: 'ts-loading ts-measure', text: '正在打开书房…' });
    else if (state.view === 'import' || !state.story) content = importView();
    else content = readerView(state.story);
    scroller.replaceChildren(content);
    return true;
  }

  // Runs after the dock renders, because the dock height decides how much of the manuscript is visible.
  function placeScroll(rebuilt, wasAtBottom, previousTop) {
    const reading = !state.loading && state.view === 'reader' && Boolean(state.story);
    if (reading && (pendingScroll === 'bottom' || wasAtBottom)) {
      if (scroller.scrollHeight > scroller.clientHeight) scroller.scrollTop = scroller.scrollHeight;
      else if (pendingScroll === 'bottom') scroller.firstElementChild?.lastElementChild?.scrollIntoView?.({ block: 'end' });
    } else if (rebuilt) {
      scroller.scrollTop = reading ? previousTop : 0;
    }
    pendingScroll = null;
  }

  function handPicker(story, hand, locked) {
    const name = `ts-hand-${uid}`;
    return h('fieldset', { class: 'ts-hands', disabled: locked || state.busy },
      h('legend', { text: locked ? '这一楼的执笔者' : '下一楼由谁执笔' }),
      h('div', { class: 'ts-hand-row' }, HANDS.map((x) => {
        const off = !usable(x.id);
        const status = off ? '不可用' : story.bindings?.[x.id] ? '已绑定' : '待绑定';
        return h('label', { class: 'ts-hand', 'data-hand': x.id },
          h('input', {
            type: 'radio', name, value: x.id, checked: x.id === hand, disabled: off, 'data-focus': `hand-${x.id}`,
            onchange: () => {
              state.hands.set(story.id, x.id);
              state.notice = null;
              state.confirmUndo = false;
              focusNext = `hand-${x.id}`;
              render();
            },
          }),
          h('span', { class: 'ts-hand-name', text: x.name }),
          h('span', { class: 'ts-hand-state', text: status }));
      })));
  }

  // Antigravity threads created without a model reply "plan model not specified".
  function modelTip(hand) {
    if (hand !== 'antigravity') return null;
    const names = (state.models.get('antigravity') ?? []).slice(0, 2);
    const example = names.length ? `（例如 ${names.join('、')}）` : '';
    return h('p', {
      class: 'ts-tip',
      text: `新建时请先选定一个具体模型${example}。没有指定模型的会话会报 plan model not specified，无法回复。`,
    });
  }

  function bindPanel(hand) {
    const name = handName(hand);
    const inputId = `ts-thread-${uid}`;
    const bindBtn = h('button', {
      class: 'ts-primary', type: 'button', 'data-hand': hand, 'data-focus': 'bind',
      disabled: state.busy || !state.threadDraft.trim(), onclick: bind,
      text: state.busy ? '正在核对…' : '绑定会话',
    });
    const threadInput = h('input', {
      id: inputId, class: 'ts-field', value: state.threadDraft, autocomplete: 'off', spellcheck: 'false',
      placeholder: '会话链接或 ID', 'data-focus': 'thread', disabled: state.busy,
      oninput: (event) => {
        state.threadDraft = event.target.value;
        bindBtn.disabled = state.busy || !state.threadDraft.trim();
      },
      onkeydown: (event) => { if (event.key === 'Enter') bind(); },
    });
    return h('div', { class: 'ts-bind' },
      h('p', { class: 'ts-hint', text: `${name} 还没有这个存档的专用会话。用一个全新会话写作，可以避免混入其他工作的上下文。` }),
      h('ol', { class: 'ts-steps' },
        h('li', {},
          h('span', { text: `在 CodexHost 新建一个 ${name} 会话，只发送下面这句话，等它回复。` }),
          modelTip(hand),
          h('div', { class: 'ts-setup' },
            h('span', { class: 'ts-setup-text', text: state.setup || '（未能读取启动语，请刷新）' }),
            h('button', {
              class: 'ts-btn', type: 'button', 'data-focus': 'copy', disabled: !state.setup,
              onclick: copySetup, text: state.copied ? '已复制' : '复制',
            }))),
        h('li', {},
          h('label', { for: inputId, text: '把这个会话的链接或 ID 粘贴到这里。' }),
          h('div', { class: 'ts-inline' }, threadInput, bindBtn))),
      noticeLine());
  }

  function writePanel(story, hand) {
    const name = handName(hand);
    const total = lastIndex(story);
    const binding = story.bindings[hand];
    draftBox.placeholder = `${story.player}接下来做什么？`;
    draftBox.disabled = state.busy;
    sendBtn = h('button', {
      class: 'ts-primary', type: 'button', 'data-hand': hand, 'data-focus': 'send',
      disabled: state.busy || !draftBox.value.trim(), onclick: () => { void send(); },
      title: '⌘/Ctrl + Enter',
      text: state.busy ? '正在发送…' : `交给 ${name} 续写`,
    });
    const actions = state.confirmUndo
      ? h('div', { class: 'ts-confirm' },
        h('p', { text: `撤回第 ${total} 楼？撤回后三个后端的专用会话都会解除绑定，之后要各换一个新会话。` }),
        h('div', { class: 'ts-row ts-row-end' },
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': 'undo-cancel',
            onclick: () => { state.confirmUndo = false; focusNext = 'undo'; render(); }, text: '保留',
          }),
          h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'undo-confirm', disabled: state.busy, onclick: undo, text: `撤回第 ${total} 楼` })))
      : h('div', { class: 'ts-row' },
        h('div', { class: 'ts-aux' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'preview', disabled: state.busy, onclick: preview, text: '预览上下文' }),
          total ? h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': 'undo', disabled: state.busy,
            onclick: () => { state.confirmUndo = true; focusNext = 'undo-cancel'; render(); }, text: '撤回上一楼',
          }) : null),
        sendBtn);
    return h('div', { class: 'ts-write' },
      h('p', { class: 'ts-thread' },
        h('span', { text: `写作会话 ${binding.thread.slice(0, 8)}` }),
        threadButton(binding.thread, '打开')),
      draftBox, noticeLine(), actions);
  }

  function pendingPanel(story) {
    const pending = story.pending;
    const name = handName(pending.harness);
    if (!pending.turnId) {
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-hint', text: `没有收到 ${name} 的发送回执。请先打开写作会话确认是否已发出；放弃本轮后，要为 ${name} 重新绑定一个新会话。` }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' },
          threadButton(pending.thread),
          h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'discard', disabled: state.busy, onclick: discard, text: '放弃本轮' })));
    }
    if (pending.stopping) {
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-hint', text: `${name} 这一轮的停止结果尚未确认。可以重试停止，或直接放弃本轮并更换新会话。` }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' },
          threadButton(pending.thread),
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'stop', disabled: state.busy, onclick: stop, text: state.busy ? '正在停止…' : '重试停止' }),
          h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'discard', disabled: state.busy, onclick: discard, text: '放弃本轮' })));
    }
    if (state.syncError) {
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-notice is-error', text: state.syncError }),
        h('p', { class: 'ts-hint', text: `如果 ${name} 的会话还在写，可以稍后重新读取。放弃本轮后，要为 ${name} 重新绑定一个新会话。` }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' },
          threadButton(pending.thread),
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'retry', disabled: state.busy, onclick: retrySync, text: '重新读取' }),
          h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'discard', disabled: state.busy, onclick: discard, text: '放弃本轮' })));
    }
    return h('div', { class: 'ts-waiting' },
      h('p', {
        class: 'ts-hint',
        text: `${name} 正在写第 ${lastIndex(story) + 1} 楼。写完后会自动出现在上方。`,
      }),
      noticeLine(),
      h('div', { class: 'ts-row ts-row-end' },
        threadButton(pending.thread),
        h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'stop', disabled: state.busy, onclick: stop, text: state.busy ? '正在停止…' : '停止并放弃本轮' })));
  }

  function renderDock() {
    const story = state.story;
    dock.hidden = state.loading || state.view !== 'reader' || !story;
    sendBtn = null;
    if (dock.hidden) { dock.replaceChildren(); return; }
    const hand = currentHand();
    let panel;
    if (story.pending) panel = pendingPanel(story);
    else if (!story.bindings?.[hand]) panel = bindPanel(hand);
    else panel = writePanel(story, hand);
    dock.dataset.hand = hand;
    dock.replaceChildren(h('div', { class: 'ts-measure' }, handPicker(story, hand, Boolean(story.pending)), panel));
  }

  function loreHits(hits) {
    const shown = hits.slice(0, 60);
    return h('div', { class: 'ts-hits-wrap' },
      h('p', { class: 'ts-hint', text: hits.length ? `这一轮命中世界书 ${hits.length} 条` : '这一轮没有命中世界书词条。' }),
      shown.length ? h('ul', { class: 'ts-hits' }, shown.map((hit) => h('li', { title: lorePosition(hit?.position) || null },
        h('span', { class: 'ts-hit-book', text: hit?.bookName || '世界书' }),
        h('span', { text: hit?.comment || '未命名词条' })))) : null,
      hits.length > shown.length ? h('p', { class: 'ts-hint', text: `另有 ${hits.length - shown.length} 条没有列出。` }) : null);
  }

  function renderSheet() {
    const preview = state.preview;
    sheet.hidden = !preview;
    if (!preview) { sheet.replaceChildren(); return; }
    const ratio = preview.bytes / PROMPT_BUDGET;
    const fill = h('span');
    fill.style.width = `${(Math.min(1, ratio) * 100).toFixed(1)}%`;
    const size = `${kib(preview.bytes)} / ${kib(PROMPT_BUDGET)}`;
    sheet.replaceChildren(h('div', { class: 'ts-sheet-inner ts-measure' },
      h('div', { class: 'ts-row' },
        h('h2', { id: `ts-sheet-${uid}`, text: '这一轮将发送的完整上下文' }),
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'sheet-close', onclick: closePreview, text: '关闭' })),
      h('div', {
        class: `ts-meter${ratio > 0.9 ? ' is-high' : ''}`, role: 'meter', 'aria-label': '上下文体积',
        'aria-valuemin': '0', 'aria-valuemax': String(PROMPT_BUDGET),
        'aria-valuenow': String(Math.min(preview.bytes, PROMPT_BUDGET)), 'aria-valuetext': size,
      }, fill),
      h('p', { class: 'ts-gauge' },
        h('span', { class: 'ts-gauge-size', text: size }),
        preview.detailed ? h('span', { text: preview.presetName ? `预设「${preview.presetName}」` : '未使用预设' }) : null,
        h('span', { text: `共 ${preview.prompt.length.toLocaleString('zh-CN')} 字` })),
      preview.truncatedFloors > 0
        ? h('p', { class: 'ts-notice', text: `历史较长，最早的 ${preview.truncatedFloors} 楼没有放进这一轮的上下文。` })
        : null,
      preview.detailed ? loreHits(preview.matchedLore) : null,
      h('p', { class: 'ts-hint', text: '这里只是预览，不会发送。' }),
      h('pre', { class: 'ts-prompt', tabindex: '0', text: preview.prompt })));
  }

  // ----- desk panels

  function part(title, ...kids) {
    return h('section', { class: 'ts-part' }, h('h3', { text: title }), kids);
  }

  function goLink(text, tab, action) {
    return h('p', { class: 'ts-hint' }, text,
      h('button', { class: 'ts-link', type: 'button', 'data-focus': `goto-${tab}`, onclick: () => jumpTo(tab), text: action }));
  }

  function toggleRow({ focus, checked, title, tags = [], meta, onchange }) {
    return h('label', { class: 'ts-entry' },
      h('input', {
        type: 'checkbox', class: 'ts-check', checked: Boolean(checked), disabled: state.busy, 'data-focus': focus,
        onchange: (event) => onchange(event.target.checked),
      }),
      h('span', { class: 'ts-entry-main' },
        h('span', { class: 'ts-entry-head' },
          h('span', { class: 'ts-entry-name', text: title }),
          tags.filter(Boolean).map((tag) => h('span', { class: 'ts-tag', text: tag }))),
        meta ? h('span', { class: 'ts-entry-meta', text: meta }) : null));
  }

  function presetPart(story) {
    const presets = state.lib.presets;
    const current = story.presetId ?? '';
    const known = presets.find((p) => p.id === current);
    const select = h('select', {
      class: 'ts-choice', 'aria-label': '生效预设', 'data-focus': 'story-preset',
      onchange: (event) => {
        const picked = presets.find((p) => p.id === event.target.value);
        configure({ presetId: picked ? picked.id : null }, picked ? `已改用预设「${picked.name}」。` : '已停用预设。');
      },
    },
    h('option', { value: '', text: '不使用预设' }),
    presets.map((p) => h('option', { value: p.id, text: p.name || '未命名' })),
    current && !known ? h('option', { value: current, text: '已不在预设库中的预设', disabled: true }) : null);
    select.value = current;
    return part('预设', select,
      known
        ? h('div', { class: 'ts-row' },
          h('span', { class: 'ts-hint', text: `启用 ${known.enabledCount ?? 0} / ${known.promptCount ?? 0} 条提示词` }),
          h('button', {
            class: 'ts-link', type: 'button', 'data-focus': 'story-preset-edit',
            onclick: () => jumpTo('presets', 'preset', known.id), text: '逐条调整',
          }))
        : presets.length ? null : goLink('预设库还是空的。', 'presets', '去导入预设'));
  }

  function lorePart(story) {
    const books = state.lib.lorebooks;
    const chosen = new Set(list(story.lorebookIds));
    const embedded = story.embeddedLorebook;
    const rows = [];
    if (embedded) {
      rows.push(toggleRow({
        focus: 'story-embedded', checked: embedded.enabled, title: embedded.name || '角色卡自带的世界书',
        tags: ['卡内'], meta: `${embedded.entryCount ?? 0} 条词条`,
        onchange: (on) => {
          if (state.busy) return;
          embedded.enabled = on;
          configure({ embeddedLorebookEnabled: on }, on ? '已启用卡内世界书。' : '已停用卡内世界书。');
        },
      }));
    }
    for (const book of books) {
      rows.push(toggleRow({
        focus: `story-book-${book.id}`, checked: chosen.has(book.id), title: book.name || '未命名',
        meta: `${book.entryCount ?? 0} 条词条`,
        onchange: (on) => {
          if (state.busy) return;
          const next = books.map((b) => b.id).filter((id) => (id === book.id ? on : chosen.has(id)));
          story.lorebookIds = next;
          configure({ lorebookIds: next }, on ? `已为本故事启用世界书「${book.name}」。` : `已停用世界书「${book.name}」。`);
        },
      }));
    }
    return part('世界书',
      rows.length ? h('div', { class: 'ts-entries' }, rows) : null,
      books.length ? null : goLink(embedded ? '世界书库里还没有外部世界书。' : '这张卡没有自带世界书，世界书库也还是空的。', 'lorebooks', '去导入世界书'));
  }

  function playerPart(story) {
    const personas = state.lib.personas;
    const desk = state.desk;
    const customMode = desk.custom?.id === story.id || !story.personaId || !personas.length;
    if (customMode && desk.custom?.id !== story.id) desk.custom = { id: story.id, text: story.player ?? '' };
    const kids = [];
    if (personas.length) {
      const known = personas.some((p) => p.id === story.personaId);
      const select = h('select', {
        class: 'ts-choice', 'aria-label': '玩家人设', 'data-focus': 'story-persona',
        onchange: (event) => choosePersona(event.target.value),
      },
      personas.map((p) => h('option', { value: p.id, text: p.id === state.lib.activePersonaId ? `${p.name}（默认）` : p.name })),
      story.personaId && !known ? h('option', { value: story.personaId, text: '已删除的人设', disabled: true }) : null,
      h('option', { value: CUSTOM, text: '只用一个称呼' }));
      select.value = customMode ? CUSTOM : story.personaId;
      kids.push(select);
    }
    if (customMode) {
      const draft = desk.custom;
      const save = h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': 'custom-save',
        disabled: state.busy || !canSaveCustom(story, draft.text), onclick: saveCustomPlayer, text: '保存称呼',
      });
      kids.push(h('div', { class: 'ts-inline' },
        h('input', {
          class: 'ts-field', value: draft.text, maxlength: String(MAX_NAME_CHARS), placeholder: '旅人', autocomplete: 'off',
          'aria-label': '你在故事里的称呼', 'data-focus': 'custom-player',
          oninput: (event) => {
            draft.text = event.target.value;
            save.disabled = state.busy || !canSaveCustom(story, draft.text);
          },
          onkeydown: (event) => { if (event.key === 'Enter') saveCustomPlayer(); },
        }),
        save));
    } else {
      const persona = personas.find((p) => p.id === story.personaId);
      const description = story.personaDescription || persona?.description || '';
      kids.push(h('p', { class: 'ts-excerpt', text: description || '这个人设还没有写设定描述。' }));
    }
    return part('玩家', kids, personas.length ? null : goLink('人设库还是空的。', 'personas', '去新建人设'));
  }

  function notePart(story) {
    const note = syncNote(story);
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'note-save',
      disabled: state.busy || note.text === note.base, onclick: saveNote, text: '保存注释',
    });
    return part('作者注释',
      toggleRow({
        focus: 'note-enabled', checked: story.authorsNoteEnabled, title: '写进上下文',
        meta: '开启后，续写时会把下面这段注释放进上下文。',
        onchange: (on) => {
          if (state.busy) return;
          story.authorsNoteEnabled = on;
          configure({ authorsNoteEnabled: on }, on ? '作者注释已开启。' : '作者注释已关闭。');
        },
      }),
      h('textarea', {
        class: 'ts-field ts-note-box', rows: '4', value: note.text, 'aria-label': '作者注释内容',
        placeholder: '例如：保持第三人称，节奏放慢，多写雨声和气味。', 'data-focus': 'note-text',
        oninput: (event) => {
          note.text = event.target.value;
          save.disabled = state.busy || note.text === note.base;
        },
      }),
      h('div', { class: 'ts-row ts-row-end' }, save));
  }

  function cardPart(story) {
    const meta = story.cardMeta;
    const count = greetingTotal(story);
    const rows = [['开场白', count > 1 ? `${count} 版，正在用第 ${greetingAt(story) + 1} 版` : '1 版']];
    if (meta && typeof meta === 'object') {
      rows.push(
        ['系统提示', meta.hasSystemPrompt ? '卡内自带' : '没有'],
        ['后置指令', meta.hasPostHistory ? '卡内自带' : '没有'],
        ['内嵌正则', Number(meta.regexCount) > 0 ? `${meta.regexCount} 条` : '没有'],
      );
    }
    return part('角色卡',
      h('dl', { class: 'ts-facts' }, rows.map(([key, value]) => [h('dt', { text: key }), h('dd', { text: value })])),
      count > 1 && !story.floors.length ? h('p', { class: 'ts-hint', text: '尚未开篇时，可以在开场白下方切换版本。' }) : null);
  }

  function storyPanel(story) {
    const locked = Boolean(story.pending);
    return h('div', { class: 'ts-panel' },
      h('p', {
        class: locked ? 'ts-notice' : 'ts-hint',
        text: locked
          ? `${handName(story.pending.harness)} 正在执笔。等这一轮写完，才能调整设定。`
          : '选项改动会立即保存，从下一楼起生效。',
      }),
      h('fieldset', { class: 'ts-fields', disabled: locked || state.busy },
        h('legend', { class: 'ts-sr', text: `《${story.name}》的设定` }),
        presetPart(story), lorePart(story), playerPart(story), notePart(story), cardPart(story)));
  }

  function importBar(kind, label, hint) {
    const id = `ts-${kind}-file-${uid}`;
    return h('div', { class: 'ts-importer' },
      h('p', { class: 'ts-hint', text: hint }),
      h('span', { class: 'ts-pick' },
        h('input', {
          type: 'file', id, class: 'ts-file', accept: '.json,application/json', disabled: state.busy,
          'data-focus': `${kind}-import`,
          onchange: (event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            importJson(kind, file);
          },
        }),
        h('label', { class: 'ts-ghost', for: id, text: label })));
  }

  function deleteConfirm(kind, item) {
    const name = item.name || item.scriptName || '未命名';
    return h('div', { class: 'ts-confirm', role: 'group', 'aria-label': `确认删除${KINDS[kind].name}` },
      h('p', { text: `删除${KINDS[kind].name}「${name}」？${kind === 'persona' ? '删除后无法恢复。' : '删除后要重新导入才能再用。'}` }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'delete-cancel', onclick: () => cancelDelete(kind, item.id), text: '保留' }),
        h('button', {
          class: 'ts-danger', type: 'button', 'data-focus': 'delete-confirm', disabled: state.busy,
          onclick: () => remove(kind, item.id, name), text: '删除',
        })));
  }

  function detailPending(kind, id) {
    if (state.busy) return h('p', { class: 'ts-hint', text: '正在读取…' });
    return h('p', { class: 'ts-hint' }, '没能读取。',
      h('button', { class: 'ts-link', type: 'button', 'data-focus': `${kind}-retry-${id}`, onclick: () => loadDetail(kind, id), text: '重试' }));
  }

  function presetDetail(preset) {
    const detail = state.desk.details.get(detailKey('preset', preset.id));
    if (!detail) return detailPending('preset', preset.id);
    const prompts = list(detail.prompts);
    if (!prompts.length) return h('p', { class: 'ts-hint', text: '这份预设里没有提示词条目。' });
    return prompts.map((prompt) => (prompt.isSectionHeader
      ? h('p', { class: 'ts-sub', text: sectionTitle(prompt.name) })
      : toggleRow({
        focus: `prompt-${preset.id}-${prompt.identifier}`,
        checked: prompt.enabled,
        title: prompt.name || prompt.identifier || '未命名提示词',
        tags: [
          prompt.marker ? '占位' : '',
          PROMPT_ROLES.get(prompt.role) ?? '',
          prompt.injectionPosition === 1 ? `深度 ${prompt.injectionDepth ?? 0}` : '',
        ],
        onchange: (on) => togglePrompt(preset.id, prompt, on),
      })));
  }

  function bookDetail(book) {
    const detail = state.desk.details.get(detailKey('lorebook', book.id));
    if (!detail) return detailPending('lorebook', book.id);
    const entries = list(detail.entries);
    if (!entries.length) return h('p', { class: 'ts-hint', text: '这本世界书里还没有词条。' });
    const rows = entries.map((entry) => {
      const keys = list(entry.keys).map(String).filter(Boolean);
      const row = toggleRow({
        focus: `entry-${book.id}-${entry.uid}`,
        checked: entry.enabled,
        title: entry.comment || keys[0] || `词条 ${entry.uid}`,
        tags: [entry.constant ? '常驻' : '', lorePosition(entry.position, entry.depth)],
        meta: keys.length ? `关键词：${keys.join('、')}` : entry.constant ? '常驻词条，不需要关键词。' : '没有关键词。',
        onchange: (on) => toggleEntry(book.id, entry, on),
      });
      return [row, `${entry.comment ?? ''} ${keys.join(' ')}`.toLowerCase()];
    });
    const kids = [];
    if (entries.length > 12) {
      // Filtering hides rows in place, so typing never rebuilds the drawer.
      const count = h('span', { class: 'ts-hint' });
      const apply = (query) => {
        let shown = 0;
        for (const [row, text] of rows) {
          const hit = !query || text.includes(query);
          row.hidden = !hit;
          if (hit) shown += 1;
        }
        count.textContent = query ? `${shown} / ${rows.length} 条` : `共 ${rows.length} 条`;
      };
      kids.push(h('div', { class: 'ts-filter' },
        h('input', {
          class: 'ts-field', type: 'search', value: state.desk.filter, placeholder: '按标题或关键词筛选',
          'aria-label': '筛选词条', 'data-focus': `filter-${book.id}`,
          oninput: (event) => {
            state.desk.filter = event.target.value;
            apply(event.target.value.trim().toLowerCase());
          },
        }),
        count));
      apply(state.desk.filter.trim().toLowerCase());
    }
    kids.push(rows.map(([row]) => row));
    return kids;
  }

  function shelfItem(kind, item, index, meta, inUse) {
    const open = isExpanded(kind, item.id);
    const detailId = `ts-detail-${uid}-${kind}-${index}`;
    return h('li', { class: `ts-shelf-item${open ? ' is-open' : ''}` },
      h('div', { class: 'ts-shelf-row' },
        h('button', {
          class: 'ts-shelf-name', type: 'button', 'aria-expanded': String(open), 'aria-controls': open ? detailId : null,
          'data-focus': `${kind}-open-${item.id}`, disabled: state.busy, onclick: () => toggleExpand(kind, item.id),
        },
        h('span', { class: 'ts-shelf-title', text: item.name || '未命名' }),
        h('span', { class: 'ts-shelf-meta', text: meta })),
        inUse ? h('span', { class: 'ts-tag is-ink', text: '本故事在用' }) : null,
        h('button', {
          class: 'ts-btn', type: 'button', 'data-focus': `${kind}-delete-${item.id}`, disabled: state.busy,
          onclick: () => askDelete(kind, item.id), text: '删除',
        })),
      isConfirming(kind, item.id) ? deleteConfirm(kind, item) : null,
      open ? h('div', { class: 'ts-detail', id: detailId }, kind === 'preset' ? presetDetail(item) : bookDetail(item)) : null);
  }

  function presetsPanel() {
    const presets = state.lib.presets;
    const reading = state.view === 'reader' && state.story;
    return h('div', { class: 'ts-panel' },
      importBar('preset', '导入预设', '导入 SillyTavern 导出的预设 JSON，512 KiB 以内。展开一份预设，可以逐条开关提示词。'),
      presets.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '预设库' }, presets.map((p, i) => shelfItem('preset', p, i,
          `启用 ${p.enabledCount ?? 0} / ${p.promptCount ?? 0} 条`, reading && state.story.presetId === p.id)))
        : h('p', { class: 'ts-hint', text: '预设库还是空的。导入之后，就能在「本故事」里选用。' }));
  }

  function lorebooksPanel() {
    const books = state.lib.lorebooks;
    const using = new Set(state.view === 'reader' ? list(state.story?.lorebookIds) : []);
    return h('div', { class: 'ts-panel' },
      importBar('lorebook', '导入世界书', '导入 SillyTavern 导出的世界书 JSON，512 KiB 以内。展开一本世界书，可以逐条开关词条。'),
      books.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '世界书库' }, books.map((b, i) => shelfItem('lorebook', b, i,
          `${b.entryCount ?? 0} 条词条`, using.has(b.id))))
        : h('p', { class: 'ts-hint', text: '世界书库还是空的。导入之后，就能在「本故事」里挂上。' }));
  }

  function personaForm(form) {
    const nameId = `ts-pname-${uid}`;
    const descId = `ts-pdesc-${uid}`;
    const meter = h('span', { class: 'ts-size' });
    const save = h('button', { class: 'ts-primary', type: 'button', 'data-focus': 'persona-save', onclick: savePersona, text: '保存人设' });
    const sync = () => {
      const bytes = byteLength(form.description);
      const over = bytes > MAX_PERSONA_BYTES;
      // The running size only matters near the limit; before that, state the limit once.
      meter.textContent = over ? `${kib(bytes)}，超出 8 KiB 上限`
        : bytes >= MAX_PERSONA_BYTES * 0.75 ? `${kib(bytes)} / 8 KiB` : '上限 8 KiB';
      meter.classList.toggle('is-over', over);
      save.disabled = state.busy || !form.name.trim() || over;
    };
    const node = h('div', { class: 'ts-form', role: 'group', 'aria-label': form.id ? '编辑人设' : '新建人设' },
      h('label', { class: 'ts-label', for: nameId, text: '称呼' }),
      h('input', {
        id: nameId, class: 'ts-field', value: form.name, maxlength: String(MAX_NAME_CHARS), autocomplete: 'off',
        placeholder: '例如：林岚', 'data-focus': 'persona-name',
        oninput: (event) => { form.name = event.target.value; sync(); },
      }),
      h('label', { class: 'ts-label', for: descId, text: '设定描述' }),
      h('textarea', {
        id: descId, class: 'ts-field ts-note-box', rows: '5', value: form.description,
        placeholder: '外貌、来历、说话方式，以及故事里的人会怎样看待你。', 'data-focus': 'persona-desc',
        oninput: (event) => { form.description = event.target.value; sync(); },
      }),
      h('div', { class: 'ts-row' },
        meter,
        h('div', { class: 'ts-row-tools' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'persona-cancel', onclick: cancelPersona, text: '取消' }),
          save)));
    sync();
    return node;
  }

  function personaItem(persona, active) {
    const form = state.desk.form;
    if (form?.id === persona.id) return h('li', { class: 'ts-shelf-item is-open' }, personaForm(form));
    const locked = state.busy || Boolean(form);
    return h('li', { class: 'ts-shelf-item' },
      h('div', { class: 'ts-persona' },
        h('div', { class: 'ts-entry-head' },
          h('span', { class: 'ts-shelf-title', text: persona.name || '未命名' }),
          active ? h('span', { class: 'ts-tag is-ink', text: '默认' }) : null),
        h('p', { class: 'ts-excerpt', text: persona.description || '还没有写设定描述。' }),
        h('div', { class: 'ts-row-tools' },
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': `persona-edit-${persona.id}`, disabled: locked,
            onclick: () => editPersona(persona), text: '编辑',
          }),
          active ? null : h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': `persona-default-${persona.id}`, disabled: locked,
            onclick: () => activatePersona(persona), text: '设为默认',
          }),
          active ? null : h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': `persona-delete-${persona.id}`, disabled: locked,
            onclick: () => askDelete('persona', persona.id), text: '删除',
          }))),
      isConfirming('persona', persona.id) ? deleteConfirm('persona', persona) : null);
  }

  function personasPanel() {
    const { personas, activePersonaId } = state.lib;
    const form = state.desk.form;
    return h('div', { class: 'ts-panel' },
      h('div', { class: 'ts-importer' },
        h('p', { class: 'ts-hint', text: '人设是你在故事里的身份：一个称呼，加一段设定描述。开新故事时，会先选中标着「默认」的那一位。' }),
        h('span', { class: 'ts-pick' },
          h('button', {
            class: 'ts-ghost', type: 'button', 'data-focus': 'persona-new', disabled: state.busy || Boolean(form),
            onclick: () => editPersona(null), text: '新建人设',
          }))),
      form && !form.id ? personaForm(form) : null,
      personas.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '人设库' }, personas.map((p) => personaItem(p, p.id === activePersonaId)))
        : form ? null : h('p', { class: 'ts-hint', text: '还没有人设。新建一位，开新故事时就能直接选用。' }));
  }

  function regexPanel() {
    const scripts = state.lib.regexScripts;
    return h('div', { class: 'ts-panel' },
      importBar('regex', '导入正则', '导入 SillyTavern 导出的正则 JSON，512 KiB 以内。这里的正则对所有故事生效；角色卡自带的正则跟着卡片走。'),
      scripts.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '全局正则' }, scripts.map((script) => {
          const places = list(script.placement).map((p) => REGEX_PLACES.get(Number(p))).filter(Boolean);
          return h('li', { class: 'ts-shelf-item' },
            h('div', { class: 'ts-shelf-row' },
              toggleRow({
                focus: `regex-${script.id}`, checked: !script.disabled, title: script.scriptName || '未命名正则',
                tags: [regexScope(script)], meta: places.length ? `作用范围：${places.join('、')}` : '',
                onchange: (on) => toggleRegex(script, on),
              }),
              h('button', {
                class: 'ts-btn', type: 'button', 'data-focus': `regex-delete-${script.id}`, disabled: state.busy,
                onclick: () => askDelete('regex', script.id), text: '删除',
              })),
            isConfirming('regex', script.id) ? deleteConfirm('regex', script) : null);
        }))
        : h('p', { class: 'ts-hint', text: '还没有全局正则。' }));
  }

  function renderDesk() {
    const desk = state.desk;
    deskLayer.hidden = !desk.open;
    if (!desk.open) {
      deskHead.replaceChildren();
      deskTabs.replaceChildren();
      deskBody.replaceChildren();
      deskStatus.replaceChildren();
      return;
    }
    const tabs = visibleTabs();
    if (!tabs.some((tab) => tab.id === desk.tab)) {
      desk.tab = tabs[0].id;
      deskScrollReset = true;
    }
    const top = deskBody.scrollTop;
    deskHead.replaceChildren(
      h('h2', { id: `ts-desk-title-${uid}`, text: '设定' }),
      h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-close', onclick: closeDesk, text: '关闭' }));
    deskTabs.replaceChildren(...tabs.map((tab) => h('button', {
      class: 'ts-tab', type: 'button', role: 'tab', id: `ts-tab-${uid}-${tab.id}`,
      'aria-selected': String(tab.id === desk.tab), 'aria-controls': deskBody.id,
      tabindex: tab.id === desk.tab ? '0' : '-1', 'data-focus': `tab-${tab.id}`,
      onclick: () => switchTab(tab.id), text: tab.name,
    })));
    deskBody.setAttribute('aria-labelledby', `ts-tab-${uid}-${desk.tab}`);
    const panel = desk.tab === 'story' ? storyPanel(state.story)
      : desk.tab === 'presets' ? presetsPanel()
        : desk.tab === 'lorebooks' ? lorebooksPanel()
          : desk.tab === 'personas' ? personasPanel()
            : regexPanel();
    deskBody.replaceChildren(panel);
    deskBody.scrollTop = deskScrollReset ? 0 : top;
    deskScrollReset = false;
    const notice = desk.notice;
    deskStatus.hidden = !notice;
    if (notice) deskStatus.replaceChildren(h('p', { class: `ts-notice is-${notice.tone}`, text: notice.text }));
    else deskStatus.replaceChildren();
  }

  // ---------- focus bookkeeping across rebuilds

  function activeElement() {
    const active = container.nodeType === 11 ? container.activeElement : doc.activeElement;
    return active && root.contains(active) ? active : null;
  }

  // Keys can carry arbitrary ids, so compare attributes instead of building a selector.
  function findFocus(key) {
    for (const el of root.querySelectorAll('[data-focus]')) {
      if (el.getAttribute('data-focus') === key) return el;
    }
    return null;
  }

  function readCaret(el) {
    try {
      return el && typeof el.selectionStart === 'number' ? [el.selectionStart, el.selectionEnd] : null;
    } catch {
      return null;
    }
  }

  function render() {
    if (disposed) return;
    const active = activeElement();
    const keep = focusNext ?? active?.getAttribute('data-focus') ?? null;
    const caret = focusNext ? null : readCaret(active);
    const reveal = revealFocus;
    focusNext = null;
    revealFocus = false;
    const wasAtBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96;
    const previousTop = scroller.scrollTop;
    renderHeader();
    const rebuilt = renderBody();
    renderDock();
    renderSheet();
    renderDesk();
    const overlay = Boolean(state.preview) || state.desk.open;
    for (const region of [header, scroller, dock]) region.inert = overlay;
    placeScroll(rebuilt, wasAtBottom, previousTop);
    if (keep) {
      const target = findFocus(keep);
      if (target && target !== active && !target.matches(':disabled')) {
        target.focus({ preventScroll: !reveal });
        if (caret) {
          try { target.setSelectionRange(caret[0], caret[1]); } catch { /* not a text control */ }
        }
      } else if (overlay && (!target || target.matches(':disabled'))) {
        findFocus(state.preview ? 'sheet-close' : 'desk-close')?.focus({ preventScroll: true });
      }
    }
    context?.setTitle?.(state.story?.pending ? '酒馆书房（执笔中）' : null);
  }

  // ---------- lifecycle

  function dispose() {
    if (disposed) return;
    disposed = true;
    win.clearTimeout(pollTimer);
    win.clearTimeout(copyTimer);
    win.clearTimeout(libTimer);
    themeObserver.disconnect();
    schemeQuery?.removeEventListener?.('change', syncInk);
    doc.removeEventListener('visibilitychange', onVisibility);
    context?.setTitle?.(null);
    root.remove();
  }
  for (const signal of [api.signal, context?.signal]) {
    if (!signal) continue;
    if (signal.aborted) dispose();
    else signal.addEventListener('abort', dispose, { once: true });
  }

  render();
  void load();
  return dispose;
}
