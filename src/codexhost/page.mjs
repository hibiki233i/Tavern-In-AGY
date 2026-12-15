// Tavern Studio reader for the CodexHost page and Web right sidebar.
// Plain ESM without imports so the Host can load it as-is. Every RPC here maps
// one-to-one onto a handler registered in backend.ts.

const HANDS = [
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'antigravity', name: 'Antigravity' },
  { id: 'codex', name: 'Codex' },
];
const LAST_STORY_KEY = 'tavern-studio:last-story';
const MAX_CARD_BYTES = 1.4 * 1024 * 1024; // base64 must stay under the 2 MiB Host IPC limit
const POLL_MS = 2500;

const handName = (id) => HANDS.find((x) => x.id === id)?.name ?? id ?? '未知后端';
const lastIndex = (story) => story?.floors?.at(-1)?.index ?? 0;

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
    story: null,
    view: 'reader', // 'reader' | 'import'
    hands: new Map(), // story id -> chosen writer
    drafts: new Map(), // story id -> unsent action
    threadDraft: '',
    busy: false,
    notice: null, // { tone: 'error' | 'info', text }
    syncError: null,
    confirmUndo: false,
    preview: null,
    ledgerOpen: false,
    importFile: null,
    importPlayer: '',
    copied: false,
  };

  let disposed = false;
  let pollTimer = 0;
  let polling = false;
  let copyTimer = 0;
  let reqSeq = 0;
  let appliedSeq = 0;
  let bodyKey = '';
  let pendingScroll = null;
  let focusNext = null;

  const root = h('div', { class: 'ts-root', lang: 'zh-CN' });
  const header = h('header', { class: 'ts-head' });
  const scroller = h('main', { class: 'ts-scroll', tabindex: '0', 'aria-label': '故事正文' });
  const dock = h('footer', { class: 'ts-dock' });
  const sheet = h('section', { class: 'ts-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `ts-sheet-${uid}` });
  const live = h('div', { class: 'ts-sr', 'aria-live': 'polite' });
  sheet.hidden = true;
  root.append(header, scroller, dock, sheet, live);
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
    const entry = { id: view.id, name: view.name, count: lastIndex(view) };
    const at = state.stories.findIndex((x) => x.id === view.id);
    if (at >= 0) state.stories[at] = entry;
    else state.stories.unshift(entry);
    schedulePoll();
    return true;
  }

  function selection(extra) {
    const story = state.story;
    const hand = currentHand();
    return {
      id: story.id, revision: story.revision, harness: hand,
      thread: story.bindings?.[hand]?.thread ?? '', input: '', ...extra,
    };
  }

  // Runs one user action at a time. Mutating actions re-read the story on failure,
  // because the backend may have reserved a pending turn before the error.
  async function act(fn, { refresh = false } = {}) {
    if (state.busy || disposed) return;
    state.busy = true;
    state.notice = null;
    render();
    try {
      await fn();
    } catch (error) {
      if (disposed) return;
      const text = errorText(error);
      state.notice = { tone: 'error', text };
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
      state.stories = Array.isArray(library?.stories) ? library.stories : [];
      state.setup = typeof library?.setup === 'string' ? library.setup : '';
    } catch (error) {
      state.notice = { tone: 'error', text: errorText(error) };
    }
    invoke('available').then(
      (list) => { state.available = Array.isArray(list) ? list : null; if (!disposed) render(); },
      () => { /* unknown availability leaves every writer selectable */ },
    );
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

  function createStory() {
    const file = state.importFile;
    if (!file) return;
    void act(async () => {
      const params = file.kind === 'png' ? { png: file.data } : { json: file.data };
      const player = state.importPlayer.trim();
      if (player) params.player = player;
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
      state.preview = String(await invoke('preview', selection({ input: text })));
      focusNext = 'sheet-close';
    });
  }

  function closePreview() {
    state.preview = null;
    focusNext = 'preview';
    render();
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

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.preview != null) { event.stopPropagation(); closePreview(); }
    else if (state.confirmUndo) { event.stopPropagation(); state.confirmUndo = false; focusNext = 'undo'; render(); }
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

  function prose(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((x) => x.trim()).filter(Boolean);
    return h('div', { class: 'ts-prose' }, lines.map((line) => h('p', { text: line })));
  }

  function renderHeader() {
    const story = state.view === 'reader' ? state.story : null;
    const total = lastIndex(story);
    const title = story
      ? h('div', { class: 'ts-title' },
        h('h1', { text: story.name }),
        h('span', { class: 'ts-count', text: total ? `${total} 楼` : '尚未开篇' }))
      : h('div', { class: 'ts-title' }, h('h1', { text: '酒馆书房' }));

    const tools = h('div', { class: 'ts-head-tools' });
    if (state.stories.length) {
      const selectId = `ts-story-${uid}`;
      const select = h('select', {
        id: selectId, class: 'ts-select', disabled: state.busy, 'data-focus': 'story',
        onchange: (event) => openStory(event.target.value),
      },
      state.view === 'import' || !state.story ? h('option', { value: '', text: '选择存档', disabled: true }) : null,
      state.stories.map((x) => h('option', { value: x.id, text: `${x.name}（${x.count} 楼）` })));
      select.value = state.view === 'reader' && state.story ? state.story.id : '';
      tools.append(h('label', { class: 'ts-sr', for: selectId, text: '切换存档' }), select);
    }
    if (state.view === 'reader') {
      tools.append(h('button', {
        class: 'ts-btn', type: 'button', disabled: state.busy, 'data-focus': 'new',
        onclick: () => { state.view = 'import'; state.notice = null; focusNext = 'file'; render(); },
        text: '新故事',
      }));
    }
    header.replaceChildren(h('div', { class: 'ts-measure ts-head-row' }, title, tools));
  }

  function importView() {
    const first = !state.stories.length;
    const file = state.importFile;
    const fileId = `ts-file-${uid}`;
    const playerId = `ts-player-${uid}`;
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
      h('label', { class: 'ts-label', for: playerId, text: '你在故事里的称呼' }),
      h('input', {
        id: playerId, class: 'ts-field', value: state.importPlayer, maxlength: '64', placeholder: '旅人',
        autocomplete: 'off', 'data-focus': 'player',
        oninput: (event) => { state.importPlayer = event.target.value; },
        onkeydown: (event) => { if (event.key === 'Enter') createStory(); },
      }),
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
    return h('article', {
      class: 'ts-floor', 'data-hand': floor.harness,
      'aria-label': `第 ${floor.index} 楼，${handName(floor.harness)} 执笔`,
    },
    floor.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), floor.input) : null,
    prose(floor.text),
    h('p', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: `第 ${floor.index} 楼` }),
      h('span', { class: 'ts-hand-tag', text: handName(floor.harness) })));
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
      items.push(h('article', { class: 'ts-floor ts-opening', 'data-hand': 'card', 'aria-label': '开场白' },
        prose(story.opening),
        h('p', { class: 'ts-colophon' }, h('span', { class: 'ts-hand-tag', text: '开场白，来自角色卡' }))));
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
      return JSON.stringify(['import', state.importFile?.name, state.busy, state.notice?.text, state.stories.length, Boolean(state.story)]);
    }
    const s = state.story;
    return JSON.stringify([s.id, s.revision, lastIndex(s), s.floors.length, s.pending?.key, s.pending?.turnId, Boolean(s.pending?.stopping), Boolean(state.syncError)]);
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

  function renderSheet() {
    const open = state.preview != null;
    sheet.hidden = !open;
    for (const region of [header, scroller, dock]) region.inert = open;
    if (!open) { sheet.replaceChildren(); return; }
    sheet.replaceChildren(h('div', { class: 'ts-sheet-inner ts-measure' },
      h('div', { class: 'ts-row' },
        h('h2', { id: `ts-sheet-${uid}`, text: '这一轮将发送的完整上下文' }),
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'sheet-close', onclick: closePreview, text: '关闭' })),
      h('p', { class: 'ts-hint', text: `共 ${state.preview.length.toLocaleString('zh-CN')} 字。这里只是预览，不会发送。` }),
      h('pre', { class: 'ts-prompt', tabindex: '0', text: state.preview })));
  }

  function activeKey() {
    const active = container.nodeType === 11 ? container.activeElement : doc.activeElement;
    return active && root.contains(active) ? active.getAttribute('data-focus') : null;
  }

  function render() {
    if (disposed) return;
    const keep = focusNext ?? activeKey();
    focusNext = null;
    const wasAtBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96;
    const previousTop = scroller.scrollTop;
    renderHeader();
    const rebuilt = renderBody();
    renderDock();
    renderSheet();
    placeScroll(rebuilt, wasAtBottom, previousTop);
    if (keep) {
      const target = root.querySelector(`[data-focus="${keep}"]`);
      if (target && !target.disabled) target.focus({ preventScroll: true });
    }
    context?.setTitle?.(state.story?.pending ? '酒馆书房（执笔中）' : null);
  }

  // ---------- lifecycle

  function dispose() {
    if (disposed) return;
    disposed = true;
    win.clearTimeout(pollTimer);
    win.clearTimeout(copyTimer);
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
