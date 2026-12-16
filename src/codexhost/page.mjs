// Tavern Studio reader for the CodexHost page and Web right sidebar.
// Plain ESM without imports so the Host can load it as-is. Every RPC here maps
// one-to-one onto a handler registered in the backend. Newer fields are read
// defensively: a stage-two backend (no playthrough fields) keeps the stage-two
// reader, and a stage-one backend still renders the plain reader.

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
const ASK_POLL_MS = 6000; // a turn held for approval is re-read gently; returning to the page reads it at once
const CUSTOM = '__custom__';
const MAX_CHAT_BYTES = 1.4 * 1024 * 1024; // a SillyTavern .jsonl crosses the same 2 MiB Host IPC limit as a card
const MAX_STATE_BYTES = 128 * 1024;
const FULL_FLOORS_MIN = 1;
const FULL_FLOORS_MAX = 50;
const DEFAULT_RUN = '周目 1';
const TREE_ROWS = 400; // state rows drawn before the ledger stops unfolding
const CANDIDATE_DOTS = 8;
// Stage six: a director session sends a fresh writer sub-session every turn.
const DEFAULT_DIRECTOR = { harness: 'antigravity', model: 'gemini-4-neon', thinking: 'high' };
const DEFAULT_WRITER_ROLE = 'story-writer';
// Stands in until the backend lists its writer roles (built-ins plus ~/.codexhost/roles).
const BUILTIN_WRITER_ROLES = [
  { slug: 'story-writer', name: '酒馆写手', description: '', builtin: true },
  { slug: 'none', name: '原生直写', description: '', builtin: true },
];
const THINKING_NAMES = new Map([
  ['none', '不思考'], ['minimal', '极简'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '超高'], ['max', '最大'],
]);
// v0.6.1: a director can also write through its own engine's native subagent, gone once the floor is written.
// Only an Antigravity director offers tiers; every other engine's subagent inherits the director's model.
const SUBAGENT_TIERS = [
  { id: 'inherit', label: '继承导演（默认）', short: '继承导演' },
  { id: 'pro', label: 'Pro', short: 'Pro' },
  { id: 'flash', label: 'Flash', short: 'Flash' },
  { id: 'flash_lite', label: 'Flash Lite', short: 'Flash Lite' },
];
const SUBAGENT_PREFIX = 'subagent:';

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
const chars = (text) => [...String(text ?? '')].length;

// Stage-three backends report the playthrough; without it the floor tools, memory and archive stay hidden.
const isStage3 = (story) => typeof story?.playthroughName === 'string' || typeof story?.memoryEnabled === 'boolean';
const runName = (item) => (typeof item?.playthroughName === 'string' && item.playthroughName.trim()) || DEFAULT_RUN;
const hasBindings = (story) => Object.values(story?.bindings ?? {}).some(Boolean);
const isRedraft = (pending) => pending?.mode === 'regenerate';
// Stage-four backends: a turn can be held for approval, and an unreadable reply is kept as a draft.
const isAsking = (pending) => pending?.blockedReason === 'approval';
const draftOf = (story) => (story?.draft && typeof story.draft === 'object' ? story.draft : null);
const draftKey = (draft) => (typeof draft?.key === 'string' && draft.key) || String(draft?.rawText ?? '');
const draftRaw = (draft) => (typeof draft?.rawText === 'string' ? draft.rawText : String(draft?.proseText ?? ''));
// A pending turn or an unresolved draft both freeze the floors, the settings and the dock.
const held = (story) => Boolean(story?.pending) || Boolean(draftOf(story));
const candidateTotal = (floor) => Math.max(1, Math.floor(Number(floor?.candidateCount)) || 1);
const candidateAt = (floor) => Math.min(candidateTotal(floor) - 1, Math.max(0, Math.floor(Number(floor?.candidateIndex)) || 0));
const candidateMeta = (floor, at) => list(floor?.candidates).find((c) => Number(c?.index) === at) ?? list(floor?.candidates)[at] ?? null;
const fullFloors = (value) => Math.min(FULL_FLOORS_MAX, Math.max(FULL_FLOORS_MIN, Math.round(Number(value)) || 8));
const validFullFloors = (text) => /^\d+$/.test(String(text).trim())
  && Number(text) >= FULL_FLOORS_MIN && Number(text) <= FULL_FLOORS_MAX;

// Stage-six backends report dispatchMode; without it a story keeps the direct, bound-session flow.
const isDirectorMode = (story) => (typeof story?.dispatchMode === 'string' ? story.dispatchMode === 'director' : false);
const viaDirector = (pending) => pending?.dispatchKind === 'director';
// A turn written by the director's native subagent: no writer thread, only the director's own.
const viaSubagent = (pending) => viaDirector(pending)
  && (pending?.directorMode === 'subagent' || str(pending?.model).startsWith(SUBAGENT_PREFIX));
// Bindings only matter to the direct flow; a director never asks for a session to be rebound.
const boundDirect = (story) => !isDirectorMode(story) && hasBindings(story);
const str = (value) => (typeof value === 'string' ? value.trim() : '');
// Catalog ids may carry the harness ("codex/…"); the bare name is what a reader recognises.
const bareModel = (id) => str(id).replace(/^.*\//, '');
// Native-subagent turns record "subagent:<tier>"; the reader sees the tier in words, never the prefix.
function shortModel(id) {
  const raw = str(id);
  if (!raw.startsWith(SUBAGENT_PREFIX)) return bareModel(raw);
  const tier = raw.slice(SUBAGENT_PREFIX.length).trim() || 'inherit';
  return `原生子代理 · ${SUBAGENT_TIERS.find((t) => t.id === tier)?.short ?? tier}`;
}
const modelKey = (value) => bareModel(value).toLowerCase().replace(/[\s_]+/g, '-');
const thinkingName = (id) => THINKING_NAMES.get(id) ?? id;

// catalog().harnesses[].models: full entries now, though an older catalog may send bare strings.
function catalogModels(models) {
  const seen = new Map();
  for (const raw of list(models)) {
    const id = typeof raw === 'string' ? raw.trim() : str(raw?.id) || str(raw?.label);
    if (!id || seen.has(id)) continue;
    const label = (typeof raw === 'object' && str(raw?.label)) || id;
    const options = list(raw?.thinkingOptions).map((o) => (typeof o === 'string' ? o.trim() : str(o?.id))).filter(Boolean);
    seen.set(id, { id, label, thinkingOptions: [...new Set(options)] });
  }
  return [...seen.values()];
}

function directorOf(value) {
  const thread = str(value?.thread);
  if (!thread) return null;
  const createdAt = Number(value.createdAt);
  return {
    thread, harness: str(value.harness), model: str(value.model), thinking: str(value.thinking),
    createdAt: Number.isFinite(createdAt) ? createdAt : 0,
  };
}

function writerRoleEntry(item) {
  const slug = str(item?.slug);
  if (!slug) return null;
  return { slug, name: str(item.name) || slug, description: str(item.description), builtin: item.builtin === true };
}

// library.stories[] and the switcher entries: older backends lack cardId and playthroughName.
function storyEntry(item) {
  return {
    ...item,
    cardId: item.cardId || item.id,
    playthroughName: runName(item),
    count: Math.max(0, Number(item.count) || 0),
  };
}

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

// A SillyTavern chat export: one JSON object per line, the first being chat metadata.
async function readChatFile(file) {
  const isJsonl = /\.jsonl$/i.test(file.name) || /jsonl|ndjson/i.test(file.type);
  if (!isJsonl) throw new Error('只支持 SillyTavern 导出的 .jsonl 聊天记录。');
  if (file.size > MAX_CHAT_BYTES) throw new Error('聊天记录超过 1.4 MiB，无法一次导入。');
  const text = await file.text();
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) throw new Error('这个聊天记录是空的。');
  const readable = lines.slice(0, 5).some((line) => {
    try {
      const row = JSON.parse(line);
      return Boolean(row) && typeof row === 'object';
    } catch {
      return false;
    }
  });
  if (!readable) throw new Error('这个文件不像 SillyTavern 的聊天记录：开头几行都不是 JSON。');
  const base = [...file.name.replace(/\.jsonl$/i, '').trim()].slice(0, MAX_NAME_CHARS).join('').trim();
  return { text, base };
}

// ----- MVU state: `$` keys are hidden metadata, `_` keys are read-only,
// and a [value, description] pair reads as a value with its note.

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isScalar = (value) => value === null || typeof value !== 'object';
const shownKeys = (value) => Object.keys(value).filter((key) => !key.startsWith('$'));

function stateShape(item) {
  let value = item;
  let note = '';
  if (Array.isArray(item) && item.length === 2 && typeof item[1] === 'string') [value, note] = item;
  if (isPlainObject(value) && shownKeys(value).length) return { kids: value, note };
  if (Array.isArray(value) && value.length && !value.every(isScalar)) {
    return { kids: Object.fromEntries(value.map((entry, i) => [`第 ${i + 1} 项`, entry])), note };
  }
  return { text: scalarText(value), note };
}

function scalarText(value) {
  if (value === null || value === undefined || value === '') return '（空）';
  if (Array.isArray(value)) return value.length ? value.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join('、') : '（空）';
  if (typeof value === 'object') return '（空）'; // only hidden keys inside
  return String(value);
}

function countRows(value, budget = { left: TREE_ROWS * 4 }) {
  let rows = 0;
  for (const key of shownKeys(value)) {
    if (--budget.left < 0) break;
    const shape = stateShape(value[key]);
    rows += shape.kids ? countRows(shape.kids, budget) : 1;
  }
  return rows;
}

// Engines word JSON.parse errors differently and often leave out the offset, so after a
// failed parse this small scanner walks the grammar itself and returns where it broke (-1 if unknown).
function jsonErrorAt(text) {
  let i = 0;
  const fail = () => { throw i; };
  const space = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i += 1; };
  const string = () => {
    i += 1;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') { i += 1; return; }
      if (c < ' ') fail();
      i += c === '\\' ? 2 : 1;
    }
    fail();
  };
  const value = () => {
    space();
    const c = text[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i += 1;
      space();
      if (text[i] === close) { i += 1; return; }
      for (;;) {
        if (c === '{') {
          space();
          if (text[i] !== '"') fail();
          string();
          space();
          if (text[i] !== ':') fail();
          i += 1;
        }
        value();
        space();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === close) { i += 1; return; }
        fail();
      }
    }
    if (c === '"') { string(); return; }
    const token = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (!token) fail();
    i += token[0].length;
  };
  try {
    value();
    space();
    if (i < text.length) fail();
    return -1;
  } catch (at) {
    return typeof at === 'number' ? at : -1; // a RangeError from absurd nesting has no position
  }
}

// A line number is what a person can find in a 128 KiB textarea.
function checkStateText(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    const at = jsonErrorAt(text);
    const line = at >= 0 ? text.slice(0, at).split('\n').length : 0;
    return { error: line ? `第 ${line} 行附近的 JSON 格式有误。` : 'JSON 格式有误，请检查括号、引号和逗号。' };
  }
  if (!isPlainObject(value)) return { error: '状态必须是一个用 { } 包起来的对象。' };
  const bytes = byteLength(JSON.stringify(value));
  if (bytes > MAX_STATE_BYTES) return { error: `状态有 ${kib(bytes)}，超出 128 KiB 上限。` };
  return { value, bytes };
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

// ---------- rich display: card HTML only ever runs inside null-origin sandboxed frames.
// The reader never parses card markup itself; the string goes into srcdoc and nowhere else.
//
// Two frames per plate. The outer shell holds only our own code; the card lives in a frame
// inside it. The shell's CSP has frame-src 'none', and the browser checks a frame's navigation
// against its parent's policy, so a card that tries to leave its document (a script setting
// location, a meta refresh, a link) is refused before any request goes out. The Navigation API
// cannot do this: its events are disabled in opaque-origin documents. The shell also keeps the
// reader's token to itself, so card scripts never see it.

const SANDBOX_MIN = 40;
const SANDBOX_MAX = 2400;
const SANDBOX_START = 120;
const SANDBOX_MESSAGE = 'ts-sandbox-height';
const SANDBOX_INNER = 'ts-sandbox-inner';
const SANDBOX_INK = {
  dark: { ink: '#d8cfbf', bright: '#eee6d7', rule: '#554c40', stop: '#e07259' },
  light: { ink: '#2a2721', bright: '#14120e', rule: '#a2a498', stop: '#ab3d28' },
};
const SANDBOX_STOP_TEXT = '这个面板试图跳转到沙箱之外，已停止显示。可以查看源码了解它的内容。';

const richOn = (story) => story?.richDisplayEnabled === true;
const richSegments = (value) => (Array.isArray(value) && value.length ? value : null);
// Exact for a double-quoted attribute value: the tokenizer only ends it at " and decodes &.
const attrText = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

function randomToken() {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sandboxPolicy(scripts) {
  return "default-src 'none'; style-src 'unsafe-inline'; "
    + `script-src ${scripts}; img-src data:; font-src data:; connect-src 'none'; `
    + "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
}

// The CSP is always the first element in <head>, ahead of anything else in the document.
function sandboxHead(policy, tone, style) {
  return '<!doctype html><html><head>'
    + `<meta http-equiv="Content-Security-Policy" content="${policy}">`
    + '<meta http-equiv="x-dns-prefetch-control" content="off">'
    + '<meta name="referrer" content="no-referrer">'
    + `<meta name="color-scheme" content="${tone}">`
    + `<style>${style}</style>`;
}

// Card frame defaults: low specificity so the card's own styles always win; transparent so the plate shows through.
function sandboxBase(tone) {
  const c = SANDBOX_INK[tone];
  return `:where(:root){color-scheme:${tone}}`
    + '*,*::before,*::after{box-sizing:border-box}'
    + ':where(html,body){margin:0;padding:0;background:transparent}'
    + `:where(body){display:flow-root;color:${c.ink};font:14px/1.75 "Songti SC","Noto Serif SC","Source Han Serif SC",`
    + '"Noto Serif CJK SC","STSong",serif;letter-spacing:.02em;overflow-wrap:anywhere}'
    + `:where(a){color:${c.bright};text-decoration-color:${c.rule};text-underline-offset:3px}`
    + ':where(img,video,canvas){max-width:100%;height:auto}:where(svg){max-width:100%}'
    + ':where(table){max-width:100%;border-collapse:collapse}:where(pre){white-space:pre-wrap}'
    + `:where(hr){border:0;border-top:1px solid ${c.rule}}`;
}

function sandboxShellStyle(tone) {
  const c = SANDBOX_INK[tone];
  return `:root{color-scheme:${tone}}html,body{height:100%;margin:0;padding:0;background:transparent;overflow:hidden}`
    + 'iframe{display:block;width:100%;height:100%;border:0;background:transparent}'
    + `p{margin:0;padding:2px 0 2px 10px;color:${c.ink};border-left:2px solid ${c.stop};`
    + 'font:12.5px/1.6 "PingFang SC","Hiragino Sans GB","Noto Sans SC","Microsoft YaHei",system-ui,sans-serif}';
}

// Runs in the card frame before any card markup, so an unclosed tag in the card can neither
// swallow it nor borrow its nonce. It only reports the content height to the shell. Height comes
// from the body's children rather than scrollHeight, so `min-height: 100vh` cards settle at their
// content instead of growing with every report.
function sandboxProbe() {
  return '(function(){var last=-1,queued=0,ro=null;'
    + 'function px(v){v=parseFloat(v);return isFinite(v)?v:0;}'
    + 'function measure(){queued=0;var b=document.body;if(!b)return;var r=document.createRange(),bottom=0;'
    + 'for(var n=b.firstChild;n;n=n.nextSibling){'
    + 'if(n.nodeType===1){var s=getComputedStyle(n);if(s.position==="fixed"||s.display==="none")continue;'
    + 'if(s.display==="contents"){r.selectNodeContents(n);bottom=Math.max(bottom,r.getBoundingClientRect().bottom);continue;}'
    + 'bottom=Math.max(bottom,n.getBoundingClientRect().bottom+px(s.marginBottom));if(ro)ro.observe(n);}'
    + 'else if(n.nodeType===3&&/\\S/.test(n.data)){r.selectNodeContents(n);bottom=Math.max(bottom,r.getBoundingClientRect().bottom);}}'
    + 'var bs=getComputedStyle(b);'
    + 'var h=Math.ceil(bottom+(window.scrollY||0)+px(bs.paddingBottom)+px(bs.borderBottomWidth)+px(bs.marginBottom));'
    + `if(h===last)return;last=h;parent.postMessage({type:${JSON.stringify(SANDBOX_INNER)},height:h},"*");}`
    + 'function schedule(){if(!queued)queued=requestAnimationFrame(measure);}'
    + 'if(typeof ResizeObserver==="function"){ro=new ResizeObserver(schedule);ro.observe(document.documentElement);}'
    + 'new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true,attributes:true,characterData:true});'
    + 'document.addEventListener("DOMContentLoaded",function(){if(ro&&document.body)ro.observe(document.body);schedule();});'
    + 'document.addEventListener("load",schedule,true);document.addEventListener("toggle",schedule,true);'
    + 'addEventListener("load",schedule);if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule);'
    + '})();';
}

// Runs in the shell. Accepts heights only from its own card frame and relays them with the token.
// Any blocked child-frame navigation fires a frame-src CSP violation on the shell (even when a
// script redirects synchronously before the first load) or a second load; the frame is removed
// and a short note takes its place.
function sandboxRelay(token) {
  return `(function(){var t=${JSON.stringify(token)},f=document.querySelector("iframe"),loads=0,last=-1;`
    + `function send(h){h=Math.max(0,Math.min(${SANDBOX_MAX},Math.ceil(h)));if(h===last)return;last=h;`
    + `parent.postMessage({type:${JSON.stringify(SANDBOX_MESSAGE)},token:t,height:h},"*");}`
    + 'function stop(){if(!f)return;f.remove();f=null;'
    + `var p=document.createElement("p");p.textContent=${JSON.stringify(SANDBOX_STOP_TEXT)};document.body.append(p);`
    + 'send(p.getBoundingClientRect().bottom);}'
    + 'addEventListener("securitypolicyviolation",function(e){if(/frame-src/i.test(e.effectiveDirective||e.violatedDirective||""))stop();});'
    + 'addEventListener("message",function(e){if(!f||e.source!==f.contentWindow)return;var d=e.data;'
    + `if(!d||typeof d!=="object"||d.type!==${JSON.stringify(SANDBOX_INNER)}||typeof d.height!=="number"||!isFinite(d.height))return;`
    + `var h=Math.max(0,Math.min(${SANDBOX_MAX},Math.ceil(d.height)));f.style.height=h+"px";send(h);});`
    + 'if(f)f.addEventListener("load",function(){loads+=1;if(loads>=2)stop();});'
    + '})();';
}

// Builds the shell's srcdoc for one segment; the card document rides inside it as an escaped srcdoc.
// Card markup follows our prologue as-is: the HTML parser folds a full document's
// <!doctype>/<html>/<head> into the prologue, and a fragment lands in <body>.
// Both frames share one policy (a srcdoc frame also inherits its parent's). 'html' segments get a
// nonce-only script-src, which blocks the card's own scripts, inline handlers and javascript: URLs.
function buildSandboxDoc(rawHtml, { token, allowCardScripts, ink }) {
  const tone = ink === 'light' ? 'light' : 'dark';
  const markup = String(rawHtml ?? '').replace(/<base\b[^>]*>/gi, '');
  const nonce = allowCardScripts ? '' : randomToken();
  const policy = sandboxPolicy(allowCardScripts ? "'unsafe-inline'" : `'nonce-${nonce}'`);
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  const card = sandboxHead(policy, tone, sandboxBase(tone))
    + `<script${nonceAttr}>${sandboxProbe()}</script>`
    + markup;
  return sandboxHead(policy, tone, sandboxShellStyle(tone)) + '</head><body>'
    + `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="卡片内容" srcdoc="${attrText(card)}"></iframe>`
    + `<script${nonceAttr}>${sandboxRelay(token)}</script></body></html>`;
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
    models: new Map(), // harness id -> [{ id, label, thinkingOptions }] from catalog()
    director: null, // { thread, harness, model, thinking, createdAt } shared by every story in director mode
    directorKnown: false, // the backend has reported the director at least once
    rolesInstalled: false,
    defaultDirector: { ...DEFAULT_DIRECTOR },
    writerRoles: [], // [{ slug, name, description, builtin }]
    directorBindOpen: false,
    directorBindDraft: '',
    directorBusy: false, // 'create' | 'bind' | 'clear' | 'installRoles' while director.setup runs
    writerPicks: new Map(), // story id -> { hands: { [harness]: { model, thinking } }, role } chosen in the dock
    writerSaving: false, // a writer choice is being saved, not a turn being sent
    lib: { presets: [], lorebooks: [], personas: [], activePersonaId: '', regexScripts: [] },
    libRev: 0,
    story: null,
    view: 'reader', // 'reader' | 'import'
    hands: new Map(), // story id -> writer the reader picked by hand; otherwise the default applies
    drafts: new Map(), // story id -> unsent action
    threadDraft: '',
    busy: false,
    notice: null, // { tone: 'error' | 'info', text }
    syncError: null,
    confirmUndo: false,
    preview: null, // { prompt, bytes, detailed, truncatedFloors, matchedLore, presetName, ejsEvaluated }
    ledgerOpen: false,
    thoughts: new Set(), // `${story id}:${floor index}` with the reasoning unfolded
    summaries: new Set(), // `${story id}:${floor index}` with the memory summary unfolded
    edit: null, // { id, index, input, text, baseInput, baseText } floor being rewritten
    floorAsk: null, // { id, index, kind: 'rollback' | 'candidate', to, back } inline confirmation under a floor
    stateEdit: null, // { id, text, base } MVU state as JSON
    draftEdit: new Map(), // story id -> { key, base, text } the reply draft being repaired; survives rebuilds
    draftAsk: null, // { id, key } inline confirmation before a draft is discarded
    salvaging: null, // 'fix' | 'prose' | 'discard' while a draft call is in flight
    reading: false, // a manual re-read of a turn held for approval is in flight
    warnings: [], // library.warnings: damaged files the backend backed up
    warnSeen: '', // the warnings the reader dismissed with 知道了
    importFile: null,
    importPlayer: '',
    importPersona: null, // persona id, CUSTOM, or null to follow the default persona
    copied: false,
    sandboxSource: new Set(), // `${story id}:${place}:${segment}` plates showing their HTML source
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
      run: null, // { id: story id, base, text } playthrough name draft
      memory: null, // { id: story id, enabled, floors, baseEnabled, baseFloors } memory settings draft
    },
  };

  let disposed = false;
  let pollTimer = 0;
  let polling = false;
  let inflight = null;
  let nudgedAt = 0;
  let copyTimer = 0;
  let libTimer = 0;
  let reqSeq = 0;
  let appliedSeq = 0;
  let bodyKey = '';
  let pendingScroll = null;
  let focusNext = null;
  let revealFocus = false;
  let deskScrollReset = false;
  let quietRevision = null; // { id, from, to }: revisions added only by saving writer choices
  const sandboxFrames = new Map(); // token -> iframe in the current manuscript
  const sandboxHeights = new Map(); // plate key -> last reported height, so rebuilds keep their layout

  const root = h('div', { class: 'ts-root', lang: 'zh-CN' });
  const header = h('header', { class: 'ts-head' });
  const scroller = h('main', { class: 'ts-scroll', tabindex: '0', 'aria-label': '故事正文', 'data-focus': 'manuscript' });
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
      if (sendBtn) sendBtn.disabled = state.busy || state.writerSaving || !draftBox.value.trim();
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
  // Sandboxed plates carry their base ink inside srcdoc, so a theme change redraws them.
  const syncInk = () => {
    const ink = detectInk();
    if (root.dataset.ink === ink) return;
    root.dataset.ink = ink;
    if (state.view === 'reader' && richOn(state.story)) render();
  };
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
    const preferred = story.preferredHarness;
    if (HANDS.some((x) => x.id === preferred) && usable(preferred)) return preferred;
    const last = story.floors?.at(-1)?.harness;
    if (last && usable(last)) return last;
    const bound = HANDS.find((x) => story.bindings?.[x.id] && usable(x.id));
    return (bound ?? HANDS.find((x) => usable(x.id)) ?? HANDS[0]).id;
  }

  // Only a writer picked by hand is remembered, so the story's preferred writer
  // keeps applying until the reader chooses otherwise.
  function currentHand() {
    const story = state.story;
    if (!story) return HANDS[0].id;
    if (story.pending) return story.pending.harness;
    const draft = draftOf(story);
    if (draft && typeof draft.harness === 'string' && draft.harness) return draft.harness;
    // A native subagent writes on the director's own engine; no other writer can be chosen.
    const pinned = pinnedHand(story);
    if (pinned) return pinned;
    const chosen = state.hands.get(story.id);
    if (chosen && usable(chosen)) return chosen;
    return defaultHand(story);
  }

  // ---------- director dispatch: one shared director, a fresh writer per turn

  const directorReady = () => Boolean(state.director?.thread);
  const modelsOf = (hand) => state.models.get(hand) ?? [];

  function findModel(hand, id) {
    if (!id) return null;
    const models = modelsOf(hand);
    const key = modelKey(id);
    return models.find((m) => m.id === id) ?? models.find((m) => modelKey(m.id) === key)
      ?? models.find((m) => modelKey(m.label) === key) ?? null;
  }

  const modelLabel = (hand, id) => findModel(hand, id)?.label ?? shortModel(id);

  // Antigravity cannot start without a concrete model; the others fall back to their own default ('').
  function defaultModel(hand) {
    if (hand !== 'antigravity') return '';
    const want = state.defaultDirector.harness === hand && state.defaultDirector.model
      ? state.defaultDirector.model : DEFAULT_DIRECTOR.model;
    return (findModel(hand, want) ?? modelsOf(hand)[0])?.id ?? want;
  }

  function picksOf(id) {
    if (!state.writerPicks.has(id)) state.writerPicks.set(id, { hands: {}, role: null, directorMode: null, tier: null });
    return state.writerPicks.get(id);
  }

  // Execution mode for a director-mode story: 'thread' (a writer sub-session on any engine)
  // or 'subagent' (the director's native subagent). Backends without directorMode stay 'thread'.
  function directorModeOf(story) {
    const mode = state.writerPicks.get(story?.id)?.directorMode ?? story?.directorMode;
    return mode === 'subagent' ? 'subagent' : 'thread';
  }

  const isSubagentMode = (story) => isDirectorMode(story) && directorModeOf(story) === 'subagent';
  const directorHand = () => (HANDS.some((x) => x.id === state.director?.harness) ? state.director.harness : null);
  const pinnedHand = (story) => (isSubagentMode(story) ? directorHand() : null);

  // Tiers exist only for an Antigravity director; any other engine's subagent inherits.
  function subagentTier(story) {
    if (state.director?.harness !== 'antigravity') return 'inherit';
    const tier = state.writerPicks.get(story?.id)?.tier ?? str(story?.subagentTier);
    return SUBAGENT_TIERS.some((t) => t.id === tier) ? tier : 'inherit';
  }

  const tierLabel = (tier) => SUBAGENT_TIERS.find((t) => t.id === tier)?.label ?? tier;

  // A choice made in the dock wins, then the story's saved choice, then the catalog default.
  function writerPick(story, hand) {
    const local = state.writerPicks.get(story?.id)?.hands?.[hand];
    const saved = story?.writerModels?.[hand];
    const source = local ?? (isPlainObject(saved) ? saved : null);
    let model = typeof source?.model === 'string' ? source.model.trim() : null;
    if (model === null || (hand === 'antigravity' && !model)) model = defaultModel(hand);
    const meta = findModel(hand, model);
    if (meta) model = meta.id;
    let thinking = model ? str(source?.thinking) : '';
    if (meta && !meta.thinkingOptions.includes(thinking)) thinking = '';
    return { model, thinking, meta };
  }

  function writerRoles() {
    const roles = state.writerRoles.length ? state.writerRoles : BUILTIN_WRITER_ROLES;
    return roles.some((r) => r.slug === DEFAULT_WRITER_ROLE) ? roles : [BUILTIN_WRITER_ROLES[0], ...roles];
  }

  const writerRole = (story) => state.writerPicks.get(story?.id)?.role || str(story?.writerRole) || DEFAULT_WRITER_ROLE;
  const roleName = (slug) => writerRoles().find((r) => r.slug === slug)?.name ?? slug;
  const roleLabel = (role) => (role.slug === DEFAULT_WRITER_ROLE && !role.name.includes('默认') ? `${role.name}（默认）` : role.name);

  const canDispatch = (story, hand) => (isDirectorMode(story)
    ? directorReady() && usable(hand)
    : Boolean(story.bindings?.[hand]));

  // start / regenerate / preview in director mode: no thread, the director picks the session.
  function directorParams(story, hand, extra) {
    const base = { id: story.id, revision: story.revision, dispatchMode: 'director' };
    if (isSubagentMode(story)) {
      // The director's own engine writes: no model or thinking goes out, only the tier.
      return {
        ...base, harness: directorHand() ?? hand, directorMode: 'subagent', subagentTier: subagentTier(story),
        writerRole: writerRole(story), ...extra,
      };
    }
    const pick = writerPick(story, hand);
    return {
      ...base, harness: hand,
      // Only a backend that reports the execution modes is told which one this turn uses.
      ...(typeof story.directorMode === 'string' ? { directorMode: 'thread' } : {}),
      ...(pick.model ? { model: pick.model } : {}),
      ...(pick.thinking ? { thinking: pick.thinking } : {}),
      writerRole: writerRole(story), ...extra,
    };
  }

  // The session a director turn is waiting on: its writer once one is writing, otherwise the director.
  function pendingSession(pending) {
    const name = handName(pending.harness);
    if (!viaDirector(pending)) return { thread: str(pending.thread), label: '打开写作会话', who: `${name} 的写作会话`, extra: '' };
    const writer = str(pending.writerThread);
    const director = str(pending.directorThread);
    if (writer && pending.stage !== 'dispatching') {
      return { thread: writer, label: '打开写手会话', who: `${name} 写手会话`, extra: director };
    }
    return { thread: director || writer, label: '打开导演会话', who: '酒馆导演会话', extra: '' };
  }

  const pendingModel = (pending) => (str(pending?.model) ? `（${shortModel(pending.model)}）` : '');

  // After a call that may have cleared the bindings, the dock shows the draft, the bind field or the director card.
  const dockFocus = () => {
    const story = state.story;
    if (isDirectorMode(story)) return directorReady() ? 'draft' : 'director-create';
    return story?.bindings?.[currentHand()] ? 'draft' : 'thread';
  };

  function adoptStories(stories) {
    if (Array.isArray(stories)) state.stories = stories.filter((x) => x && typeof x.id === 'string').map(storyEntry);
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
    dropStaleEdits(view);
    const at = state.stories.findIndex((x) => x.id === view.id);
    const before = at >= 0 ? state.stories[at] : null;
    const entry = {
      ...before,
      id: view.id,
      name: view.name,
      count: lastIndex(view),
      presetId: view.presetId ?? null,
      cardId: view.cardId || before?.cardId || view.id,
      playthroughName: typeof view.playthroughName === 'string' ? runName(view) : runName(before),
      preferredHarness: view.preferredHarness ?? before?.preferredHarness ?? null,
    };
    if (at >= 0) state.stories[at] = entry;
    else state.stories.unshift(entry);
    schedulePoll();
    return true;
  }

  // Inline editors and confirmations belong to one story and one floor; drop them once those are gone.
  function dropStaleEdits(view) {
    const floors = list(view.floors);
    const has = (index) => floors.some((floor) => floor.index === index);
    const edit = state.edit;
    if (edit && (edit.id !== view.id || !has(edit.index))) state.edit = null;
    const ask = state.floorAsk;
    if (ask && (ask.id !== view.id || held(view) || !has(ask.index)
      || (ask.kind === 'rollback' && ask.index >= lastIndex(view)))) state.floorAsk = null;
    if (state.stateEdit && state.stateEdit.id !== view.id) state.stateEdit = null;
    // A repaired draft is kept per story until that exact draft is committed or discarded.
    const draft = draftOf(view);
    const kept = state.draftEdit.get(view.id);
    if (kept && (!draft || kept.key !== draftKey(draft))) state.draftEdit.delete(view.id);
    const dropAsk = state.draftAsk;
    if (dropAsk && (dropAsk.id !== view.id || !draft || dropAsk.key !== draftKey(draft))) state.draftAsk = null;
    if (draft) state.confirmUndo = false;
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
    // Older backends send no warnings; workshop responses leave the last library() reading alone.
    if (Array.isArray(result.warnings)) {
      state.warnings = result.warnings.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
    }
    applyDirector(result);
    state.libRev += 1;
  }

  // library(), director.status() and director.setup() all carry the director; a field that is
  // absent leaves the last reading alone, while director: null means it was cleared.
  function applyDirector(result) {
    if (!result || typeof result !== 'object') return;
    if ('director' in result) {
      state.director = directorOf(result.director);
      state.directorKnown = true;
    }
    if (typeof result.rolesInstalled === 'boolean') state.rolesInstalled = result.rolesInstalled;
    const config = result.defaultDirector ?? result.defaultConfig;
    if (isPlainObject(config)) {
      state.defaultDirector = {
        harness: str(config.harness) || DEFAULT_DIRECTOR.harness,
        model: str(config.model) || DEFAULT_DIRECTOR.model,
        thinking: str(config.thinking) || DEFAULT_DIRECTOR.thinking,
      };
    }
    if (Array.isArray(result.writerRoles)) {
      const seen = new Set();
      state.writerRoles = result.writerRoles.map(writerRoleEntry)
        .filter((role) => role && !seen.has(role.slug) && seen.add(role.slug));
    }
  }

  const warnSignature = () => state.warnings.join('\n');
  const showWarnings = () => state.warnings.length > 0 && state.warnSeen !== warnSignature();

  function dismissWarnings() {
    state.warnSeen = warnSignature();
    focusNext = state.view === 'reader' && state.story ? 'manuscript' : 'file';
    render();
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

  // Without an explicit delay, a turn held for approval is re-read at the gentler pace.
  function schedulePoll(delay) {
    win.clearTimeout(pollTimer);
    pollTimer = 0;
    const pending = state.story?.pending;
    if (disposed || !pending || !pending.turnId || pending.stopping || state.syncError) return;
    const wait = delay ?? (isAsking(pending) ? ASK_POLL_MS : POLL_MS);
    pollTimer = win.setTimeout(pollOnce, doc.hidden ? wait * 3 : wait);
  }

  // A read already in flight is shared, so 继续读取 waits for it instead of reporting too early.
  function pollOnce() {
    pollTimer = 0;
    if (!polling) inflight = readPending();
    return inflight;
  }

  async function readPending() {
    const before = state.story;
    if (disposed || !before?.pending) return;
    if (state.busy) return schedulePoll();
    polling = true;
    let changed = false;
    try {
      const { view, seq } = await call('sync', { id: before.id });
      if (disposed || state.story?.id !== before.id) return;
      changed = view.revision !== before.revision || view.pending?.turnId !== before.pending?.turnId
        || Boolean(view.pending) !== Boolean(before.pending)
        || (view.pending?.blockedReason ?? null) !== (before.pending?.blockedReason ?? null)
        // A director turn moves from dispatching to writing without a new revision.
        || (view.pending?.stage ?? null) !== (before.pending?.stage ?? null)
        || (view.pending?.writerThread ?? null) !== (before.pending?.writerThread ?? null)
        || (view.pending?.model ?? null) !== (before.pending?.model ?? null)
        || draftKey(draftOf(view)) !== draftKey(draftOf(before));
      if (applyView(view, seq) && !view.pending) {
        const last = view.floors?.at(-1);
        const draft = draftOf(view);
        if (draft && draftKey(draft) !== draftKey(draftOf(before))) {
          pendingScroll = 'bottom';
          announce(`${handName(draft.harness)} 的回复没能直接写进剧情，已经存成草稿，请在正文末尾处理。`);
        } else if (isRedraft(before.pending) && last && candidateTotal(last) > candidateTotal(before.floors?.at(-1))) {
          pendingScroll = 'bottom';
          announce(`第 ${last.index} 楼的新候选写好了，现在显示第 ${candidateAt(last) + 1} / ${candidateTotal(last)} 稿`);
        } else if (lastIndex(view) > lastIndex(before)) {
          pendingScroll = 'bottom';
          announce(`第 ${lastIndex(view)} 楼写好了`);
        }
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

  // The approval happens in the writer's own session; coming back to this window or panel
  // re-reads at once rather than waiting out the slow approval interval.
  function onReturn() {
    const pending = state.story?.pending;
    if (disposed || doc.hidden || polling || state.syncError || !isAsking(pending)) return;
    const now = Date.now();
    if (now - nudgedAt < 2000) return;
    nudgedAt = now;
    schedulePoll(200);
  }
  win.addEventListener('focus', onReturn);
  root.addEventListener('pointerenter', onReturn);

  // The only thing a sandboxed plate may say is its own content height. The token finds the
  // frame, the source must be that exact frame's window, and every other message is dropped.
  function onSandboxMessage(event) {
    if (event.origin !== 'null') return;
    const data = event.data;
    if (!data || typeof data !== 'object' || typeof data.token !== 'string') return;
    const frame = sandboxFrames.get(data.token);
    if (!frame || event.source !== frame.contentWindow) return;
    if (data.type !== SANDBOX_MESSAGE || typeof data.height !== 'number' || !Number.isFinite(data.height)) return;
    const px = Math.round(Math.min(SANDBOX_MAX, Math.max(SANDBOX_MIN, data.height)));
    if (frame.style.height === `${px}px`) return;
    // A reader parked at the end of the story stays there while plates settle.
    const atEnd = scroller.scrollHeight > scroller.clientHeight
      && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
    frame.style.height = `${px}px`;
    const key = frame.getAttribute('data-sandbox');
    if (key) {
      if (sandboxHeights.size > 400) sandboxHeights.clear();
      sandboxHeights.set(key, px);
    }
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
  }
  win.addEventListener('message', onSandboxMessage);

  // ---------- actions

  async function load() {
    try {
      const library = await invoke('library');
      adoptStories(library?.stories);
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
        // Reopening on a turn held for approval usually means the reader just approved it.
        if (applyView(view, seq) && isAsking(view.pending)) schedulePoll(200);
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
        state.models = new Map(harnesses.map((x) => [x.id, catalogModels(x.models)]));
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
    if (!story || held(story) || state.busy || state.writerSaving || !text || !canDispatch(story, hand)) return;
    const floor = lastIndex(story) + 1;
    const directed = isDirectorMode(story);
    return act(async () => {
      const params = directed ? directorParams(story, hand, { input: text }) : selection({ input: text });
      const { view, seq } = await call('start', params);
      draftBox.value = '';
      state.drafts.delete(story.id);
      applyView(view, seq);
      pendingScroll = 'bottom';
      announce(!directed ? `已交给 ${handName(hand)}，正在写第 ${floor} 楼`
        : isSubagentMode(story) ? `已交给酒馆导演，由 ${handName(hand)} 原生子代理写第 ${floor} 楼`
          : `已交给酒馆导演，派 ${handName(hand)} 写第 ${floor} 楼`);
    }, { refresh: true });
  }

  // A stopped redraw leaves the original last floor exactly as it was; say so.
  // A director sends a fresh writer next time, so only the direct flow asks for a new session.
  function endedText(pending, verb) {
    const rebind = viaDirector(pending) ? '' : `${handName(pending.harness)} 要重新绑定一个新会话后才能继续执笔。`;
    if (!isRedraft(pending)) return `${verb}本轮。${rebind}`;
    return `${verb}重抽，原来的第 ${lastIndex(state.story)} 楼没有变化。${rebind}`;
  }

  function stop() {
    const pending = state.story?.pending;
    if (!pending) return;
    void act(async () => {
      const text = endedText(pending, '已停止');
      const { view, seq } = await call('stop', { id: state.story.id, key: pending.key });
      applyView(view, seq);
      state.notice = { tone: 'info', text };
      announce(text);
    }, { refresh: true });
  }

  function discard() {
    const pending = state.story?.pending;
    if (!pending) return;
    void act(async () => {
      const text = endedText(pending, '已放弃');
      const { view, seq } = await call('discard', { id: state.story.id, key: pending.key });
      applyView(view, seq);
      state.notice = { tone: 'info', text };
      announce(text);
    }, { refresh: true });
  }

  function retrySync() {
    state.syncError = null;
    render();
    void pollOnce();
  }

  // 继续读取: the reader says the approval is handled; read now and say plainly if it is still held.
  function resume() {
    const story = state.story;
    if (!story?.pending || state.busy || state.reading) return;
    state.syncError = null;
    state.notice = null;
    state.reading = true;
    focusNext = 'resume';
    render();
    void Promise.resolve(pollOnce()).finally(() => {
      state.reading = false;
      if (disposed) return;
      const pending = state.story?.id === story.id ? state.story.pending : null;
      if (isAsking(pending) && !state.syncError) {
        info(`${pendingSession(pending).who}还在等待确认。处理好之后，再点「继续读取」。`);
      }
      if (!focusNext) focusNext = pending ? 'resume' : draftOf(state.story) ? 'salvage-text' : dockFocus();
      render();
    });
  }

  function undo() {
    const directed = isDirectorMode(state.story);
    void act(async () => {
      const { view, seq } = await call('undo', selection());
      state.confirmUndo = false;
      applyView(view, seq);
      focusNext = dockFocus();
      state.notice = {
        tone: 'info',
        text: directed ? '已撤回最后一楼。下一楼会由导演派新的写手接着写。' : '已撤回最后一楼。各后端都要重新绑定新会话。',
      };
      announce(state.notice.text);
    }, { refresh: true });
  }

  // ---------- floors: redraw, candidates, edit, branch, rollback

  function info(text) {
    state.notice = { tone: 'info', text };
    announce(text);
  }

  function regenerate() {
    const story = state.story;
    const hand = currentHand();
    const last = story?.floors?.at(-1);
    if (!story || held(story) || state.busy || state.writerSaving || !last || !canDispatch(story, hand)) return;
    const directed = isDirectorMode(story);
    void act(async () => {
      let params;
      if (directed) {
        params = directorParams(story, hand);
      } else {
        const { id, revision, harness, thread } = selection();
        params = { id, revision, harness, thread };
      }
      const { view, seq } = await call('regenerate', params);
      applyView(view, seq);
      pendingScroll = 'bottom';
      announce(!directed ? `已交给 ${handName(hand)}，正在重抽第 ${last.index} 楼`
        : isSubagentMode(story) ? `已交给酒馆导演，由 ${handName(hand)} 原生子代理重抽第 ${last.index} 楼`
          : `已交给酒馆导演，派 ${handName(hand)} 重抽第 ${last.index} 楼`);
    }, { refresh: true });
  }

  function pickCandidate(floor, to, back) {
    const story = state.story;
    if (!story || held(story) || state.busy || to < 0 || to >= candidateTotal(floor)) return;
    if (boundDirect(story)) {
      // Switching drafts recomputes the state, so every bound session has to start over: ask once.
      state.floorAsk = { id: story.id, index: floor.index, kind: 'candidate', to, back };
      focusNext = 'floor-ask-cancel';
      revealFocus = true;
      render();
      return;
    }
    selectCandidate(floor.index, to, back);
  }

  function selectCandidate(index, to, back) {
    const story = state.story;
    if (!story || held(story)) return;
    const wasBound = boundDirect(story);
    void act(async () => {
      const { view, seq } = await call('floor.selectCandidate', {
        id: story.id, revision: story.revision, floorIndex: index, candidateIndex: to,
      });
      state.floorAsk = null;
      applyView(view, seq);
      const floor = list(view.floors).find((f) => f.index === index);
      const total = candidateTotal(floor);
      info(`第 ${index} 楼换成了第 ${to + 1} 稿（${handName(floor?.harness)}${str(floor?.model) ? `，${shortModel(floor.model)}` : ''} 执笔）。`
        + (wasBound ? '各后端的专用会话已解除绑定，接着写之前要换一个新会话。' : ''));
      focusNext = to <= 0 ? `cand-next-${index}` : to >= total - 1 ? `cand-prev-${index}` : back;
    }, { refresh: true });
  }

  function askRollback(floor) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    state.floorAsk = { id: story.id, index: floor.index, kind: 'rollback', back: `floor-rollback-${floor.index}` };
    focusNext = 'floor-ask-cancel';
    revealFocus = true;
    render();
  }

  function cancelAsk() {
    const ask = state.floorAsk;
    if (!ask) return;
    state.floorAsk = null;
    focusNext = ask.back;
    render();
  }

  function rollbackTo(keep) {
    const story = state.story;
    if (!story || held(story)) return;
    const removed = lastIndex(story) - keep;
    const rebind = isDirectorMode(story) ? '' : '各后端都要重新绑定新会话。';
    void act(async () => {
      const { view, seq } = await call('story.rollback', { id: story.id, revision: story.revision, keepFloors: keep });
      state.floorAsk = null;
      applyView(view, seq);
      pendingScroll = 'bottom';
      info(`已回滚到第 ${keep} 楼，移除了后面的 ${removed} 楼。${rebind}`);
      focusNext = dockFocus();
    }, { refresh: true });
  }

  function openEdit(floor) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const input = typeof floor.input === 'string' ? floor.input : '';
    const text = typeof floor.text === 'string' ? floor.text : '';
    state.floorAsk = null;
    state.edit = { id: story.id, index: floor.index, input, text, baseInput: input, baseText: text };
    focusNext = `floor-text-${floor.index}`;
    revealFocus = true;
    render();
  }

  const editDirty = (edit) => Boolean(edit) && (edit.input !== edit.baseInput || edit.text !== edit.baseText);

  function cancelEdit() {
    const edit = state.edit;
    if (!edit) return;
    state.edit = null;
    focusNext = `floor-edit-${edit.index}`;
    render();
  }

  function saveEdit() {
    const story = state.story;
    const edit = state.edit;
    if (!story || !edit || edit.id !== story.id || held(story) || state.busy || !editDirty(edit)) return;
    if (!edit.text.trim()) {
      state.notice = { tone: 'error', text: '正文不能为空。想删掉这一楼，可以用「回滚至此」或「撤回上一楼」。' };
      announce(state.notice.text);
      focusNext = `floor-text-${edit.index}`;
      render();
      return;
    }
    const wasBound = boundDirect(story);
    void act(async () => {
      const { view, seq } = await call('floor.edit', {
        id: story.id, revision: story.revision, floorIndex: edit.index, input: edit.input.trim(), text: edit.text.trim(),
      });
      state.edit = null;
      applyView(view, seq);
      info(`第 ${edit.index} 楼已修改。${wasBound ? '各后端的专用会话已解除绑定，接着写之前要换一个新会话。' : ''}`);
      focusNext = `floor-edit-${edit.index}`;
    }, { refresh: true });
  }

  function branchFrom(floor) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    void act(async () => {
      const { view: result, seq } = await call('story.branch', { id: story.id, revision: story.revision, fromFloor: floor.index });
      if (!result?.story) throw new Error('没有收到新周目，请刷新后再试。');
      adoptStories(result.stories);
      applyView(result.story, seq);
      state.view = 'reader';
      info(`已从第 ${floor.index} 楼分出新周目「${runName(result.story)}」。原来的周目保持不变，可以点标题切换回去。`);
      focusNext = dockFocus();
    }, { refresh: true });
  }

  // ---------- reply drafts: a reply whose <update> could not be read waits here instead of in the story

  function salvageEdit(story, draft) {
    const key = draftKey(draft);
    let edit = state.draftEdit.get(story.id);
    if (!edit || edit.key !== key) {
      const base = draftRaw(draft);
      edit = { key, base, text: base };
      state.draftEdit.set(story.id, edit);
    }
    return edit;
  }

  // 仅存正文 keeps the reader's own edits; untouched, it takes the prose the backend already separated.
  function proseOnly(edit, draft) {
    if (edit.text !== edit.base) return edit.text;
    return typeof draft.proseText === 'string' && draft.proseText.trim() ? draft.proseText : edit.text;
  }

  function commitDraft(ignoreUpdate) {
    const story = state.story;
    const draft = draftOf(story);
    if (!story || !draft || story.pending || state.busy) return;
    const edit = salvageEdit(story, draft);
    const text = ignoreUpdate ? proseOnly(edit, draft) : edit.text;
    if (!text.trim()) {
      state.notice = { tone: 'error', text: '草稿是空的。可以点「还原原始回复」找回原文，或者放弃这份草稿。' };
      announce(state.notice.text);
      focusNext = 'salvage-text';
      render();
      return;
    }
    const redraft = draft.mode === 'regenerate';
    state.salvaging = ignoreUpdate ? 'prose' : 'fix';
    void act(async () => {
      const { view, seq } = await call('draft.commit', { id: story.id, revision: story.revision, text, ignoreUpdate });
      state.draftEdit.delete(story.id);
      state.draftAsk = null;
      applyView(view, seq);
      pendingScroll = 'bottom';
      const last = list(view.floors).at(-1);
      const kept = ignoreUpdate ? '当前状态保持不变。' : '状态已按 <update> 更新。';
      info(redraft && last
        ? `第 ${last.index} 楼的重抽稿已保存，现在显示第 ${candidateAt(last) + 1} / ${candidateTotal(last)} 稿。${kept}`
        : `第 ${lastIndex(view)} 楼已写进剧情。${kept}`);
      focusNext = draftOf(view) ? 'salvage-text' : dockFocus();
    }, { refresh: true }).then(() => { state.salvaging = null; });
  }

  function askDiscardDraft() {
    const story = state.story;
    const draft = draftOf(story);
    if (!draft || state.busy) return;
    state.draftAsk = { id: story.id, key: draftKey(draft) };
    focusNext = 'salvage-keep';
    revealFocus = true;
    render();
  }

  function cancelDiscardDraft() {
    if (!state.draftAsk) return;
    state.draftAsk = null;
    focusNext = 'salvage-discard';
    render();
  }

  function discardDraft() {
    const story = state.story;
    const draft = draftOf(story);
    if (!story || !draft || state.busy) return;
    const name = handName(draft.harness);
    const safe = draft.mode === 'regenerate' ? `原来的第 ${lastIndex(story)} 楼没有变化` : '正式剧情没有变化';
    const rebind = isDirectorMode(story) ? '' : `${name} 要重新绑定一个新会话后才能继续执笔。`;
    state.salvaging = 'discard';
    void act(async () => {
      const { view, seq } = await call('draft.discard', { id: story.id, revision: story.revision });
      state.draftEdit.delete(story.id);
      state.draftAsk = null;
      applyView(view, seq);
      info(`已放弃草稿，${safe}。${rebind}`);
      focusNext = dockFocus();
    }, { refresh: true }).then(() => { state.salvaging = null; });
  }

  // The dock's way back to the draft, which may sit far above in a long story.
  function gotoDraft() {
    focusNext = 'salvage-text';
    revealFocus = true;
    render();
  }

  // ---------- MVU state editing

  function openStateEdit() {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const text = JSON.stringify(isPlainObject(story.state) ? story.state : {}, null, 2);
    state.stateEdit = { id: story.id, text, base: text };
    state.ledgerOpen = true;
    focusNext = 'state-text';
    revealFocus = true;
    render();
  }

  function cancelStateEdit() {
    state.stateEdit = null;
    focusNext = 'state-edit';
    render();
  }

  function saveState() {
    const story = state.story;
    const edit = state.stateEdit;
    if (!story || !edit || edit.id !== story.id || held(story) || state.busy || edit.text === edit.base) return;
    const checked = checkStateText(edit.text);
    if (checked.error) {
      state.notice = { tone: 'error', text: checked.error };
      announce(checked.error);
      focusNext = 'state-text';
      render();
      return;
    }
    void act(async () => {
      const { view, seq } = await call('state.patch', { id: story.id, revision: story.revision, state: checked.value });
      state.stateEdit = null;
      applyView(view, seq);
      info('状态已保存，下一楼会从这里接着算。');
      focusNext = 'state-edit';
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
    const story = state.story;
    void act(async () => {
      // A director-mode preview needs no bound thread; the writer choices shape the prompt instead.
      const params = isDirectorMode(story)
        ? directorParams(story, currentHand(), { input: text })
        : selection({ input: text });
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
          ejsEvaluated: detail.ejsEvaluated === true,
        };
      } catch {
        // Older backends only know preview(); its errors are the ones worth showing.
        const prompt = String(await invoke('preview', params));
        result = {
          detailed: false, prompt, bytes: byteLength(prompt), truncatedFloors: 0, matchedLore: [], presetName: '', ejsEvaluated: false,
        };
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
    if (!story || held(story) || story.floors.length) return;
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

  // ---------- director and writer choices

  // director.setup for every mode; scope 'desk' reports in the settings drawer instead of the dock.
  function runDirector(mode, extra = {}, scope = 'main') {
    if (state.busy || disposed) return;
    state.directorBusy = mode;
    void act(async () => {
      const result = await invoke('director.setup', { mode, ...extra });
      applyDirector(result);
      const director = state.director;
      if ((mode === 'create' || mode === 'bind') && !director) throw new Error('没有收到导演会话，请稍后再试。');
      let text;
      if (mode === 'create') {
        text = `酒馆导演已就位（${handName(director.harness)}${director.model ? `，${shortModel(director.model)}` : ''}）。选好执笔后端就可以开写。`;
      } else if (mode === 'bind') {
        text = `已绑定导演会话 ${director.thread.slice(0, 8)}。选好执笔后端就可以开写。`;
        state.directorBindOpen = false;
        state.directorBindDraft = '';
      } else if (mode === 'clear') {
        text = '已解绑酒馆导演。导演模式的故事要重新启动或绑定导演后才能续写。';
      } else {
        text = '角色定义已同步：story-director、story-writer、story-analyzer。';
      }
      if (scope === 'desk') say(text);
      else info(text);
      if (scope === 'main' && director && (mode === 'create' || mode === 'bind')) focusNext = 'draft';
    }, { scope }).finally(() => { state.directorBusy = false; });
  }

  function createDirector(scope) {
    const d = state.defaultDirector;
    runDirector('create', {
      harness: d.harness,
      ...(d.model ? { model: d.model } : {}),
      ...(d.thinking ? { thinking: d.thinking } : {}),
    }, scope);
  }

  function toggleDirectorBind() {
    state.directorBindOpen = !state.directorBindOpen;
    state.notice = null;
    focusNext = state.directorBindOpen ? 'director-thread' : 'director-bind-toggle';
    render();
  }

  function bindDirector() {
    // Sent as pasted, like a writer binding: the backend parses links and rejects other hosts.
    const thread = state.directorBindDraft.trim();
    if (!thread) {
      state.notice = { tone: 'error', text: '请粘贴导演会话的链接或 ID。' };
      announce(state.notice.text);
      focusNext = 'director-thread';
      render();
      return;
    }
    runDirector('bind', { thread });
  }

  // Writer choices are kept locally at once and saved with the story while it is idle, so the
  // next turn uses them even if saving fails; every turn also sends them explicitly.
  // Saving is quiet: it never sets busy, only holds the dock controls that would race on the
  // revision, and the revision it adds is not allowed to rebuild the manuscript (and its plates).
  // Resolves true once the story has saved the patch. scope 'desk' reports in the settings drawer.
  function saveWriter(patch, spoken, scope = 'main') {
    const story = state.story;
    if (!story || held(story) || state.busy || state.writerSaving || !isDirectorMode(story)) {
      render();
      return Promise.resolve(false);
    }
    const keep = activeElement()?.getAttribute('data-focus') ?? null;
    state.writerSaving = true;
    setNotice(scope, null);
    render();
    return (async () => {
      try {
        const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, ...patch });
        if (disposed) return false;
        const base = quietRevision?.id === story.id && quietRevision.to === story.revision ? quietRevision.from : story.revision;
        if (applyView(view, seq)) quietRevision = { id: view.id, from: base, to: view.revision };
        if (spoken) {
          if (scope === 'desk') say(spoken);
          else announce(spoken);
        }
        return true;
      } catch (error) {
        if (disposed) return false;
        const text = `${errorText(error)} 这次的选择仍会用在下一轮。`;
        setNotice(scope, { tone: 'error', text });
        announce(text);
        await refreshStory();
        return false;
      } finally {
        if (!disposed) {
          state.writerSaving = false;
          if (!focusNext && keep) focusNext = keep;
          render();
        }
      }
    })();
  }

  function pickWriter(hand, change) {
    const story = state.story;
    if (!story || state.busy) return;
    const next = { ...writerPick(story, hand), ...change };
    if ('model' in change) {
      // A thinking level only carries over when the new model offers it too.
      const meta = findModel(hand, next.model);
      if (!next.model || (meta && !meta.thinkingOptions.includes(next.thinking))) next.thinking = '';
    }
    const compact = (c) => ({ ...(c.model ? { model: c.model } : {}), ...(c.thinking ? { thinking: c.thinking } : {}) });
    const choice = compact({ model: next.model, thinking: next.thinking });
    picksOf(story.id).hands[hand] = { model: next.model, thinking: next.thinking };
    const saved = {};
    for (const [key, value] of Object.entries(isPlainObject(story.writerModels) ? story.writerModels : {})) {
      if (isPlainObject(value)) saved[key] = compact({ model: str(value.model), thinking: str(value.thinking) });
    }
    const spoken = 'model' in change
      ? `${handName(hand)} 写手改用${choice.model ? ` ${modelLabel(hand, choice.model)}` : '后端默认模型'}`
      : `思考深度改为${choice.thinking ? thinkingName(choice.thinking) : '默认'}`;
    saveWriter({ writerModels: { ...saved, [hand]: choice } }, spoken);
  }

  function pickRole(slug) {
    const story = state.story;
    if (!story || state.busy || !slug) return;
    picksOf(story.id).role = slug;
    saveWriter({ writerRole: slug }, `写手子体改为${roleName(slug)}`);
  }

  // Mode and tier are kept locally only until the story reports them back, so a later change
  // from the settings drawer or another window shows through instead of a stale local copy.
  function settlePick(id, key, ok, value) {
    const picks = state.writerPicks.get(id);
    if (ok && picks && state.story?.id === id && picks[key] === value) picks[key] = null;
  }

  // The dock switch and the settings drawer share this, so both always show the same mode.
  function pickDirectorMode(value, scope = 'main') {
    const story = state.story;
    const mode = value === 'subagent' ? 'subagent' : 'thread';
    const harness = directorHand();
    if (!story || state.busy || state.writerSaving || held(story) || !isDirectorMode(story)
      || mode === directorModeOf(story) || (mode === 'subagent' && !harness)) {
      render();
      return;
    }
    picksOf(story.id).directorMode = mode;
    // Native subagents write on the director's engine: the selected writer lines up with it.
    if (mode === 'subagent') state.hands.set(story.id, harness);
    state.confirmUndo = false;
    const spoken = mode === 'subagent'
      ? `已改为原生子代理：由导演所在的 ${handName(harness)} 用子代理执笔，写完即毁，执笔后端锁定为 ${handName(harness)}。`
      : '已改为跨引擎子会话：可以自由切换三个后端和具体模型。';
    void saveWriter({ directorMode: mode }, spoken, scope).then((ok) => {
      settlePick(story.id, 'directorMode', ok && str(state.story?.directorMode) === mode, mode);
    });
  }

  function pickTier(value) {
    const story = state.story;
    const tier = SUBAGENT_TIERS.find((t) => t.id === value)?.id;
    if (!story || !tier || state.busy || state.writerSaving || held(story) || !isSubagentMode(story)) {
      render();
      return;
    }
    picksOf(story.id).tier = tier;
    void saveWriter({ subagentTier: tier }, `子代理档位改为${tierLabel(tier)}`).then((ok) => {
      settlePick(story.id, 'tier', ok && str(state.story?.subagentTier) === tier, tier);
    });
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

  // From the plain-text hint: open 本故事 with focus on the sandbox switch, so the reader
  // reads the safety note and turns it on themselves instead of it changing silently.
  function openRichSettings() {
    if (state.view !== 'reader' || !state.story) return;
    state.desk.tab = 'story';
    state.desk.open = true;
    state.desk.notice = null;
    state.desk.confirm = null;
    deskScrollReset = true;
    revealFocus = true;
    focusNext = 'story-rich';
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
    if (!story || held(story)) return;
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

  // ----- playthroughs and the archive

  function syncRun(story) {
    const saved = runName(story);
    let run = state.desk.run;
    if (!run || run.id !== story.id) {
      run = state.desk.run = { id: story.id, base: saved, text: saved };
    } else if (run.base !== saved) {
      if (run.text === run.base || run.text === saved) run.text = saved;
      run.base = saved;
    }
    return run;
  }

  function saveRunName() {
    const run = state.desk.run;
    if (!run || state.busy) return;
    const name = run.text.trim();
    const problem = !name ? '周目名称不能为空。' : chars(name) > MAX_NAME_CHARS ? `周目名称最多 ${MAX_NAME_CHARS} 个字。` : '';
    if (problem) {
      deskError(problem);
      focusNext = 'run-name';
      render();
      return;
    }
    if (name === run.base) return;
    configure({ playthroughName: name }, `这个周目已改名为「${name}」。`);
  }

  function syncMemory(story) {
    const enabled = Boolean(story.memoryEnabled);
    const floors = fullFloors(story.recentFullFloors);
    let draft = state.desk.memory;
    if (!draft || draft.id !== story.id) {
      draft = state.desk.memory = { id: story.id, enabled, floors: String(floors), baseEnabled: enabled, baseFloors: floors };
    } else if (draft.baseEnabled !== enabled || draft.baseFloors !== floors) {
      if (draft.enabled === draft.baseEnabled) draft.enabled = enabled;
      if (Number(draft.floors) === draft.baseFloors) draft.floors = String(floors);
      draft.baseEnabled = enabled;
      draft.baseFloors = floors;
    }
    return draft;
  }

  const memoryChanged = (draft) => draft.enabled !== draft.baseEnabled
    || (validFullFloors(draft.floors) && Number(draft.floors) !== draft.baseFloors);

  function saveMemory() {
    const draft = state.desk.memory;
    if (!draft || state.busy || !memoryChanged(draft)) return;
    if (draft.enabled && !validFullFloors(draft.floors)) {
      deskError(`保留全文的楼数要在 ${FULL_FLOORS_MIN} 到 ${FULL_FLOORS_MAX} 之间。`);
      focusNext = 'memory-floors';
      render();
      return;
    }
    const patch = { memoryEnabled: draft.enabled };
    if (validFullFloors(draft.floors)) patch.recentFullFloors = Number(draft.floors);
    configure(patch, draft.enabled
      ? `记忆摘要已开启，最近 ${patch.recentFullFloors ?? draft.baseFloors} 楼保留全文。`
      : '记忆摘要已关闭，上下文按原样放入历史楼层。');
  }

  function newBlankRun() {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    void act(async () => {
      const { view: result, seq } = await call('story.branch', { id: story.id, revision: story.revision, fromFloor: 0 });
      if (!result?.story) throw new Error('没有收到新周目，请刷新后再试。');
      adoptStories(result.stories);
      applyView(result.story, seq);
      state.view = 'reader';
      say(`已新建空白周目「${runName(result.story)}」，从开场白重新开始。原来的周目保持不变。`);
      focusNext = 'run-new';
    }, { refresh: true, scope: 'desk' });
  }

  function importChat(file) {
    const story = state.story;
    if (!file || !story || held(story) || state.busy) return;
    void act(async () => {
      const picked = await readChatFile(file);
      const params = { id: story.id, revision: story.revision, jsonl: picked.text };
      if (picked.base) params.playthroughName = picked.base;
      const { view: result, seq } = await call('story.importChat', params);
      if (!result?.story) throw new Error('没有收到导入结果，请刷新后再试。');
      adoptStories(result.stories);
      applyView(result.story, seq);
      state.view = 'reader';
      const floors = Math.max(0, Number(result.importedFloors) || 0);
      const skipped = Math.max(0, Number(result.skippedLines) || 0);
      say(`已导入 ${floors} 楼，现在打开的是新周目「${runName(result.story)}」。${skipped ? `有 ${skipped} 行无法识别，已跳过。` : ''}`);
      focusNext = 'chat-import';
    }, { scope: 'desk' });
  }

  function exportStory() {
    const story = state.story;
    if (!story || state.busy) return;
    void act(async () => {
      const result = await invoke('story.export', { id: story.id });
      const json = typeof result?.json === 'string' ? result.json : JSON.stringify(result?.json ?? null, null, 2);
      if (!json || json === 'null') throw new Error('没有收到存档内容，请重试。');
      const filename = typeof result?.filename === 'string' && result.filename.trim() ? result.filename.trim() : `${story.name}.json`;
      const url = win.URL.createObjectURL(new win.Blob([json], { type: 'application/json' }));
      const link = h('a', { href: url, download: filename, class: 'ts-sr' });
      root.append(link);
      link.click();
      link.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 4000);
      const bytes = Number.isFinite(result?.bytes) ? result.bytes : byteLength(json);
      say(`已导出 ${filename}（${kib(bytes)}）。`);
      focusNext = 'story-export';
    }, { scope: 'desk' });
  }

  function deleteStory() {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const gone = `已删除《${story.name}》的「${runName(story)}」。`;
    void act(async () => {
      const result = await invoke('story.delete', { id: story.id });
      const deletedId = typeof result?.deletedId === 'string' ? result.deletedId : story.id;
      state.desk.confirm = null;
      state.drafts.delete(deletedId);
      state.hands.delete(deletedId);
      state.edit = null;
      state.floorAsk = null;
      state.stateEdit = null;
      adoptStories(result?.stories);
      state.stories = state.stories.filter((x) => x.id !== deletedId);
      state.story = null;
      state.view = 'import';
      draftBox.value = '';
      const next = state.stories[0];
      if (!next) {
        state.desk.open = false;
        state.desk.notice = null;
        info(`${gone}书房里没有其他存档了，可以从一张角色卡重新开始。`);
        focusNext = 'file';
        return;
      }
      const { view, seq } = await call('get', { id: next.id });
      applyView(view, seq);
      state.view = 'reader';
      say(`${gone}现在打开的是《${view.name}》的「${runName(view)}」。`);
      focusNext = 'tab-story';
    }, { scope: 'desk' });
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
    } else if (state.directorBindOpen && event.target?.getAttribute?.('data-focus') === 'director-thread') {
      event.stopPropagation();
      toggleDirectorBind();
    } else if (state.confirmUndo && (dock.contains(event.target) || !state.floorAsk)) {
      event.stopPropagation();
      state.confirmUndo = false;
      focusNext = 'undo';
      render();
    } else if (state.floorAsk) {
      event.stopPropagation();
      cancelAsk();
    } else if (state.draftAsk) {
      event.stopPropagation();
      cancelDiscardDraft();
    } else if (event.target?.getAttribute?.('data-focus') === 'salvage-text') {
      // The draft has no cancel: Escape never resets it, and a repaired draft keeps Escape to itself.
      const edit = state.draftEdit.get(state.story?.id);
      if (edit && edit.text !== edit.base) event.stopPropagation();
    } else if (state.edit && !editDirty(state.edit)) {
      // An edited draft is never thrown away by a stray Escape; 取消 does that on purpose.
      event.stopPropagation();
      cancelEdit();
    } else if (state.stateEdit && state.stateEdit.text === state.stateEdit.base) {
      event.stopPropagation();
      cancelStateEdit();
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

  // Display segments with the sandbox view on: text stays plain DOM, HTML goes onto a sandboxed plate.
  // `place` is 'open' for the greeting or the floor number, which keeps plate keys stable across rebuilds.
  function segmentsView(story, place, segments) {
    return h('div', { class: 'ts-segments' }, segments.map((seg, index) => {
      if (!seg || typeof seg !== 'object') return null;
      if (seg.kind === 'text') return typeof seg.content === 'string' && seg.content.trim() ? prose(seg.content) : null;
      if ((seg.kind === 'html' || seg.kind === 'widget') && typeof seg.html === 'string' && seg.html.trim()) {
        return sandboxPlate(story, place, index, seg);
      }
      return null;
    }));
  }

  // One plate tipped into the manuscript. Switching to the source redraws only this plate,
  // so the other panels keep whatever state their own scripts were holding.
  function sandboxPlate(story, place, index, seg) {
    const widget = seg.kind === 'widget';
    const key = `${story.id}:${place}:${index}`;
    const sizeKey = `${key}:${seg.html.length}`;
    const focus = `sandbox-${place}-${index}`;
    const title = (typeof seg.title === 'string' && seg.title.trim()) || (widget ? '美化面板' : '排版块');
    const seal = widget ? '空源沙箱' : '静态沙箱';
    const plate = h('figure', { class: `ts-sandbox${widget ? ' is-widget' : ''}`, 'aria-label': `${title}，${seal}` });
    let token = '';

    const toggle = () => {
      const current = bodySignature() === bodyKey;
      if (state.sandboxSource.has(key)) state.sandboxSource.delete(key);
      else state.sandboxSource.add(key);
      if (!current) { focusNext = focus; render(); return; } // the manuscript is stale anyway: rebuild it
      draw();
      bodyKey = bodySignature();
      findFocus(focus)?.focus({ preventScroll: true });
    };

    function draw() {
      if (token) sandboxFrames.delete(token);
      token = '';
      const source = state.sandboxSource.has(key);
      let body;
      if (source) {
        body = h('pre', { class: 'ts-sandbox-src', tabindex: '0', 'aria-label': `${title}的源码`, text: seg.html });
      } else {
        token = randomToken();
        body = sandboxFrame(token, seg.html, widget, `${title}（${seal}）`, sizeKey);
      }
      plate.replaceChildren(
        h('figcaption', { class: 'ts-sandbox-head' },
          h('span', { class: 'ts-sandbox-title', text: title }),
          h('span', {
            class: 'ts-sandbox-seal',
            title: widget ? '面板脚本只在空源沙箱里运行，不能联网，也读不到书房的任何数据。' : '只显示排版，卡片里的脚本一律不运行。',
            text: seal,
          }),
          h('button', {
            class: 'ts-mini ts-sandbox-toggle', type: 'button', 'data-focus': focus, onclick: toggle,
            title: source ? '回到沙箱里的显示效果' : '以纯文本查看这段 HTML，不会运行其中的任何代码',
            text: source ? '返回视图' : '查看源码',
          })),
        body);
    }

    draw();
    return plate;
  }

  // sandbox="allow-scripts" and nothing else: no same-origin, forms, popups, modals, downloads
  // or top navigation. The shell inside holds no card markup, so this frame never navigates.
  function sandboxFrame(token, html, widget, label, sizeKey) {
    const frame = h('iframe', {
      class: 'ts-sandbox-frame', sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', loading: 'lazy',
      title: label, 'data-sandbox': sizeKey,
      srcdoc: buildSandboxDoc(html, { token, allowCardScripts: widget, ink: root.dataset.ink }),
    });
    frame.style.height = `${sandboxHeights.get(sizeKey) ?? SANDBOX_START}px`;
    sandboxFrames.set(token, frame);
    return frame;
  }

  // Playthroughs of one card sit together under the card's name; a lone one names its card inline.
  function switchOptions() {
    const groups = new Map();
    for (const item of state.stories) {
      const key = item.cardId || item.id;
      if (!groups.has(key)) groups.set(key, { name: item.name || '未命名', items: [] });
      groups.get(key).items.push(item);
    }
    return [...groups.values()].map(({ name, items }) => (items.length > 1
      ? h('optgroup', { label: name }, items.map((x) => h('option', { value: x.id, text: `${runName(x)}（${x.count} 楼）` })))
      : h('option', { value: items[0].id, text: `${name} · ${runName(items[0])}（${items[0].count} 楼）` })));
  }

  function renderHeader() {
    const story = state.view === 'reader' ? state.story : null;
    const total = lastIndex(story);
    const switching = state.stories.length > 0;
    const floors = total ? `${total} 楼` : '尚未开篇';
    const title = h('div', { class: `ts-title${switching ? ' is-switch' : ''}` },
      h('h1', { text: story ? story.name : '酒馆书房' }),
      story ? h('span', { class: 'ts-count', text: isStage3(story) ? `${runName(story)}，${floors}` : floors }) : null);
    if (switching) {
      // The title is the archive switcher: a transparent native select sits over it.
      const select = h('select', {
        class: 'ts-switch', disabled: state.busy, 'data-focus': 'story', 'aria-label': '切换存档或周目',
        onchange: (event) => openStory(event.target.value),
      },
      !story ? h('option', { value: '', text: '选择存档', disabled: true }) : null,
      switchOptions());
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
      warningSlip(),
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

  function foldable(set, key, className, label, text) {
    return h('details', {
      class: className, open: set.has(key),
      ontoggle: (event) => {
        if (event.currentTarget.open) set.add(key);
        else set.delete(key);
      },
    },
    h('summary', { text: label }),
    prose(text, `${className}-body`));
  }

  function floorBlock(story, floor) {
    const body = floor.displayText ?? floor.text;
    const segments = richOn(story) ? richSegments(floor.displaySegments) : null;
    const thinking = typeof floor.thinking === 'string' ? floor.thinking.trim() : '';
    const summary = typeof floor.memorySummary === 'string' ? floor.memorySummary.trim() : '';
    const key = `${story.id}:${floor.index}`;
    const editing = state.edit?.id === story.id && state.edit.index === floor.index;
    const ask = state.floorAsk?.id === story.id && state.floorAsk.index === floor.index ? state.floorAsk : null;
    const notes = [];
    if (Number(floor.matchedLoreCount) > 0) notes.push(`世界书 ${floor.matchedLoreCount} 条`);
    if (Number(floor.durationMs) > 0) notes.push(formatDuration(Number(floor.durationMs)));
    return h('article', {
      class: `ts-floor${editing ? ' is-editing' : ''}`, 'data-hand': floor.harness,
      'aria-label': `第 ${floor.index} 楼，${handName(floor.harness)} 执笔`,
    },
    editing ? floorEditor(story, floor) : [
      floor.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), floor.input) : null,
      thinking ? foldable(state.thoughts, key, 'ts-thought', '思考过程', thinking) : null,
      segments ? segmentsView(story, floor.index, segments) : prose(body),
      summary ? foldable(state.summaries, key, 'ts-summary', '剧情摘要', summary) : null,
    ],
    h('div', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: `第 ${floor.index} 楼` }),
      h('span', { class: 'ts-hand-tag', text: handName(floor.harness) }),
      modelNote(floor),
      notes.map((note) => h('span', { class: 'ts-floor-note', text: note })),
      floorTools(story, floor, editing)),
    ask ? floorConfirm(story, floor, ask) : null);
  }

  // The model a floor was written with, set beside its writer like a diluted seal of the same ink.
  function modelNote(item) {
    const model = shortModel(item?.model);
    if (!model) return null;
    const thinking = str(item.thinking);
    const role = str(item.writerRole);
    const title = [`模型 ${model}`, thinking ? `思考 ${thinkingName(thinking)}` : '', role ? `写手子体 ${roleName(role)}` : '']
      .filter(Boolean).join('，');
    return h('span', { class: 'ts-model-note', title, text: model });
  }

  // The floor's own commands, set after its colophon like marginalia: drafts stay readable,
  // edit / branch / rollback only come up to full ink when the reader reaches for this floor.
  function floorTools(story, floor, editing) {
    if (!isStage3(story)) return null;
    const n = floor.index;
    const locked = state.busy || held(story) || Boolean(state.edit);
    const kids = [];
    if (candidateTotal(floor) > 1) kids.push(candidateSwitch(floor, locked));
    const origin = str(floor.writerThread);
    if (!held(story) && !editing) {
      kids.push(h('span', { class: 'ts-tools' },
        openThread && origin ? h('button', {
          class: 'ts-mini ts-origin', type: 'button', 'data-focus': `floor-thread-${n}`,
          'aria-label': `打开第 ${n} 楼的写手会话`, title: '在 CodexHost 打开写这一楼的写手子会话',
          onclick: () => openThread(origin), text: '原会话',
        }) : null,
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-edit-${n}`, disabled: locked,
          'aria-label': `编辑第 ${n} 楼`, onclick: () => openEdit(floor), text: '编辑',
        }),
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-branch-${n}`, disabled: locked,
          'aria-label': `从第 ${n} 楼分叉出新周目`, title: '以这一楼为结尾另开一个周目，原来的周目不变',
          onclick: () => branchFrom(floor), text: '分叉',
        }),
        n < lastIndex(story) ? h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-rollback-${n}`, disabled: locked,
          'aria-label': `回滚至此（第 ${n} 楼）`, 'aria-expanded': String(state.floorAsk?.kind === 'rollback' && state.floorAsk.index === n),
          onclick: () => askRollback(floor), text: '回滚至此',
        }) : null));
    }
    return kids.length ? h('span', { class: 'ts-floor-tools' }, kids) : null;
  }

  // Alternate drafts of one floor: a small square seal per draft in its writer's pigment.
  function candidateSwitch(floor, locked) {
    const n = floor.index;
    const total = candidateTotal(floor);
    const at = candidateAt(floor);
    const metas = Array.from({ length: total }, (_, i) => candidateMeta(floor, i));
    const describe = (meta, i) => {
      const model = shortModel(meta?.model ?? (i === at ? floor.model : ''));
      return `第 ${i + 1} 稿：${handName(meta?.harness ?? (i === at ? floor.harness : null))}`
        + (model ? `（${model}）` : '')
        + (Number(meta?.durationMs) > 0 ? `，${formatDuration(Number(meta.durationMs))}` : '');
    };
    return h('span', {
      class: 'ts-cand', role: 'group', 'aria-label': `第 ${n} 楼的候选稿`,
      title: metas.map(describe).join('\n'),
    },
    h('button', {
      class: 'ts-mini ts-turn is-prev', type: 'button', 'data-focus': `cand-prev-${n}`, disabled: locked || at <= 0,
      'aria-label': '上一稿', onclick: () => pickCandidate(floor, at - 1, `cand-prev-${n}`),
    }),
    total <= CANDIDATE_DOTS ? h('span', { class: 'ts-cand-dots', 'aria-hidden': 'true' },
      metas.map((meta, i) => h('span', {
        class: `ts-cand-dot${i === at ? ' is-on' : ''}`, 'data-hand': meta?.harness ?? floor.harness,
      }))) : null,
    h('span', { class: 'ts-cand-at', text: `${at + 1} / ${total}` }),
    h('button', {
      class: 'ts-mini ts-turn is-next', type: 'button', 'data-focus': `cand-next-${n}`, disabled: locked || at >= total - 1,
      'aria-label': '下一稿', onclick: () => pickCandidate(floor, at + 1, `cand-next-${n}`),
    }));
  }

  function floorConfirm(story, floor, ask) {
    const n = floor.index;
    const locked = state.busy || held(story);
    const keep = h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'floor-ask-cancel', onclick: cancelAsk, text: '保留' });
    if (ask.kind === 'rollback') {
      const total = lastIndex(story);
      const span = total - n > 1 ? `第 ${n + 1} 至 ${total} 楼` : `第 ${total} 楼`;
      return h('div', { class: 'ts-confirm', role: 'group', 'aria-label': `确认回滚到第 ${n} 楼` },
        h('p', { text: `回滚到第 ${n} 楼？${span}会被移除${isDirectorMode(story) ? '' : '，各后端的专用会话都会解除绑定'}。想留下原来的走向，可以先在这一楼「分叉」。` }),
        h('div', { class: 'ts-row ts-row-end' }, keep,
          h('button', {
            class: 'ts-danger', type: 'button', 'data-focus': 'floor-ask-confirm', disabled: locked,
            onclick: () => rollbackTo(n), text: `回滚至第 ${n} 楼`,
          })));
    }
    const meta = candidateMeta(floor, ask.to);
    return h('div', { class: 'ts-confirm is-calm', role: 'group', 'aria-label': `确认换到第 ${ask.to + 1} 稿` },
      h('p', { text: `换到第 ${ask.to + 1} 稿${meta?.harness ? `（${handName(meta.harness)}）` : ''}？切换后各后端的专用会话都会解除绑定，状态也会按这一稿重新计算。` }),
      h('div', { class: 'ts-row ts-row-end' }, keep,
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'floor-ask-confirm', disabled: locked,
          onclick: () => selectCandidate(n, ask.to, ask.back), text: `换到第 ${ask.to + 1} 稿`,
        })));
  }

  function floorEditor(story, floor) {
    const edit = state.edit;
    const n = floor.index;
    const inputId = `ts-fin-${uid}-${n}`;
    const textId = `ts-ftx-${uid}-${n}`;
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': `floor-save-${n}`, onclick: saveEdit,
      text: state.busy ? '正在保存…' : '保存修改',
    });
    const sync = () => {
      save.disabled = state.busy || held(story) || !edit.text.trim() || !editDirty(edit);
    };
    const onkeydown = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        saveEdit();
      }
    };
    const lines = edit.text.split('\n').length + Math.ceil(edit.text.length / 36);
    const hint = story.pending ? '等这一轮写完，才能保存修改。'
      : draftOf(story) ? '先处理正文末尾的草稿，才能保存修改。'
      : boundDirect(story) ? '保存后，各后端的专用会话都会解除绑定，接着写之前要换一个新会话。'
        : '保存后，下一楼会按修改后的内容接着写。';
    const node = h('div', { class: 'ts-redact', role: 'group', 'aria-label': `修改第 ${n} 楼` },
      h('label', { class: 'ts-label', for: inputId, text: `${story.player}的行动` }),
      h('textarea', {
        id: inputId, class: 'ts-field ts-redact-input', rows: '2', value: edit.input, 'data-focus': `floor-input-${n}`,
        placeholder: '这一楼没有记录行动', disabled: state.busy,
        oninput: (event) => { edit.input = event.target.value; sync(); }, onkeydown,
      }),
      h('label', { class: 'ts-label', for: textId, text: '正文' }),
      h('textarea', {
        id: textId, class: 'ts-field ts-redact-text', rows: String(Math.min(18, Math.max(6, lines))), value: edit.text,
        'data-focus': `floor-text-${n}`, disabled: state.busy,
        oninput: (event) => { edit.text = event.target.value; sync(); }, onkeydown,
      }),
      h('p', { class: 'ts-hint', text: hint }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': `floor-cancel-${n}`, disabled: state.busy, onclick: cancelEdit, text: '取消' }),
        save));
    sync();
    return node;
  }

  function openingBlock(story) {
    const count = greetingTotal(story);
    const at = greetingAt(story);
    const canSwitch = count > 1 && !story.floors.length && !held(story);
    const segments = richOn(story) ? richSegments(story.openingSegments) : null;
    return h('article', { class: 'ts-floor ts-opening', 'data-hand': 'card', 'aria-label': '开场白' },
      segments ? segmentsView(story, 'open', segments) : prose(story.opening),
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
    const redraft = isRedraft(pending);
    const name = handName(pending.harness);
    const n = redraft ? lastIndex(story) : lastIndex(story) + 1;
    const stalled = Boolean(state.syncError) || !pending.turnId || Boolean(pending.stopping);
    const asking = isAsking(pending) && !stalled;
    const directed = viaDirector(pending);
    const subject = redraft ? `第 ${n} 楼的重抽` : '这一楼';
    const model = pendingModel(pending);
    let working;
    if (!directed) working = redraft ? `正在用 ${name} 重抽第 ${n} 楼的新候选…` : `${name} 正在执笔…`;
    else if (viaSubagent(pending)) {
      working = redraft
        ? `酒馆导演正通过 ${name} 原生子代理重抽第 ${n} 楼（写完即毁）…`
        : `酒馆导演正通过 ${name} 原生子代理执笔（写完即毁）…`;
    } else if (pending.stage === 'writing') working = redraft ? `${name}${model} 写手正在重抽第 ${n} 楼的新候选…` : `${name}${model} 写手正在执笔…`;
    else working = `酒馆导演正在派发 ${name} 写手子会话…`;
    const label = !pending.turnId
      ? `${subject}没有收到发送回执。`
      : pending.stopping
        ? `${subject}正在停止或等待确认。`
        : state.syncError
          ? `${subject}暂时读不到结果。`
          : asking
            ? directed ? `${pendingSession(pending).who}正在等待你的确认。` : `${name} 正在写作会话里等待你的确认。`
            : working;
    const next = candidateTotal(story.floors.at(-1)) + 1;
    return h('article', {
      class: `ts-floor is-pending${redraft ? ' is-redraft' : ''}${stalled ? ' is-stalled' : ''}${asking ? ' is-asking' : ''}`,
      'data-hand': pending.harness,
      'aria-label': redraft ? `第 ${n} 楼的新候选，${name} 重抽中` : `第 ${n} 楼，${name} 执笔中`,
    },
    !redraft && pending.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), pending.input) : null,
    h('p', { class: 'ts-penning', text: label }),
    redraft ? h('p', { class: 'ts-hint ts-keep', text: `原来的第 ${n} 楼保留在上方，不会被覆盖。新稿写好后会作为第 ${next} 稿并列保存。` }) : null,
    h('p', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: redraft ? `第 ${n} 楼，第 ${next} 稿` : `第 ${n} 楼` }),
      h('span', { class: 'ts-hand-tag', text: name }),
      modelNote(pending)));
  }

  // A reply that could not be written in whole: a loose slip under the last floor, not yet part of the story.
  // Its text lives in state.draftEdit, so rebuilding the manuscript never loses a repair in progress.
  function salvageBlock(story, draft) {
    const edit = salvageEdit(story, draft);
    const name = handName(draft.harness);
    const redraft = draft.mode === 'regenerate';
    const n = redraft ? lastIndex(story) : lastIndex(story) + 1;
    const textId = `ts-salvage-${uid}`;
    const hintId = `ts-salvage-hint-${uid}`;
    const blocked = state.busy || Boolean(story.pending);
    const working = (kind) => state.busy && state.salvaging === kind;
    const notes = [];
    if (Number(draft.matchedLoreCount) > 0) notes.push(`世界书 ${draft.matchedLoreCount} 条`);
    if (Number(draft.durationMs) > 0) notes.push(formatDuration(Number(draft.durationMs)));

    const field = h('textarea', {
      id: textId, class: 'ts-field ts-salvage-text', value: edit.text, spellcheck: 'false',
      rows: String(Math.min(16, Math.max(6, edit.text.split('\n').length + Math.ceil(edit.text.length / 40)))),
      'aria-describedby': hintId, 'data-focus': 'salvage-text', disabled: state.busy,
      oninput: (event) => { edit.text = event.target.value; sync(); },
      onkeydown: (event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          commitDraft(false);
        }
      },
    });
    const fix = h('button', {
      class: 'ts-primary', type: 'button', 'data-focus': 'salvage-fix', title: '⌘/Ctrl + Enter',
      onclick: () => commitDraft(false), text: working('fix') ? '正在落盘…' : '修复并落盘',
    });
    const proseBtn = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'salvage-prose',
      title: '去掉 <update> 后只把正文写进剧情，当前状态不变',
      onclick: () => commitDraft(true), text: working('prose') ? '正在落盘…' : '仅存正文（忽略状态）',
    });
    const restore = h('button', {
      class: 'ts-mini', type: 'button', 'data-focus': 'salvage-restore', disabled: state.busy,
      onclick: () => {
        edit.text = edit.base;
        field.value = edit.base;
        sync();
        field.focus();
      },
      text: '还原原始回复',
    });
    const sync = () => {
      fix.disabled = blocked || !edit.text.trim();
      proseBtn.disabled = blocked || !proseOnly(edit, draft).trim();
      restore.hidden = edit.text === edit.base;
    };

    // Discarding sits in the margin after the colophon, like a floor's own tools; its confirmation opens below.
    const asking = state.draftAsk?.id === story.id;
    const confirm = asking
      ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': '确认放弃草稿' },
        h('p', {
          text: `放弃这份草稿？${redraft ? `原来的第 ${n} 楼` : '正式剧情'}不会有任何变化`
            + (isDirectorMode(story) ? '，下一轮导演会派新的写手接着写。' : `，${name} 的专用会话会解除绑定，之后要重新绑定一个新会话。`),
        }),
        h('div', { class: 'ts-row ts-row-end' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'salvage-keep', onclick: cancelDiscardDraft, text: '保留' }),
          h('button', {
            class: 'ts-danger', type: 'button', 'data-focus': 'salvage-discard-confirm', disabled: state.busy,
            onclick: discardDraft, text: working('discard') ? '正在放弃…' : '放弃草稿',
          })))
      : null;
    // A director-mode draft names its writer sub-session; a direct one, the bound thread.
    const draftThread = str(draft.writerThread) || str(draft.thread);
    const session = openThread && draftThread
      ? h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': 'salvage-thread', onclick: () => openThread(draftThread),
        text: str(draft.writerThread) ? '打开写手会话' : '打开写作会话',
      })
      : null;

    const node = h('article', {
      class: `ts-floor is-salvage${redraft ? ' is-redraft' : ''}`, 'data-hand': draft.harness,
      'aria-label': redraft ? `第 ${n} 楼的重抽草稿，${name} 执笔，尚未保存` : `第 ${n} 楼的待处理草稿，${name} 执笔，尚未写入剧情`,
    },
    h('p', { class: 'ts-salvage-mark', text: redraft ? `第 ${n} 楼重抽草稿，不影响原楼层` : '待处理草稿，未写入正式剧情' }),
    !redraft && draft.input ? h('p', { class: 'ts-action' }, h('span', { class: 'ts-who', text: `${story.player}：` }), draft.input) : null,
    h('div', { class: 'ts-salvage' },
      h('p', { class: 'ts-notice is-error', text: typeof draft.reason === 'string' && draft.reason.trim() ? draft.reason.trim() : '这次回复没能直接写进剧情。' }),
      h('div', { class: 'ts-salvage-head' },
        h('label', { class: 'ts-label', for: textId, text: `${name} 的原始回复` }),
        session),
      field,
      h('div', { class: 'ts-salvage-foot' },
        h('p', { class: 'ts-hint', id: hintId, text: '修复并落盘会重新检查 <update>；仅存正文会去掉它，当前状态保持不变。' }),
        restore),
      noticeLine(),
      h('div', { class: 'ts-row ts-row-end ts-salvage-actions' }, proseBtn, fix)),
    h('p', { class: 'ts-colophon' },
      h('span', { class: 'ts-floor-no', text: redraft ? `第 ${n} 楼，重抽草稿` : `第 ${n} 楼，草稿` }),
      h('span', { class: 'ts-hand-tag', text: name }),
      notes.map((note) => h('span', { class: 'ts-floor-note', text: note })),
      h('span', { class: 'ts-floor-tools' },
        h('button', {
          class: 'ts-mini is-danger', type: 'button', 'data-focus': 'salvage-discard', disabled: state.busy || asking,
          'aria-expanded': String(asking), onclick: askDiscardDraft, text: '放弃草稿',
        }))),
    confirm);
    sync();
    return node;
  }

  // Damaged files the backend set aside: a quiet slip at the top of the page, gone once acknowledged.
  function warningSlip() {
    if (!showWarnings()) return null;
    const items = state.warnings;
    const shown = items.slice(0, 5);
    return h('section', { class: 'ts-warn', 'aria-label': '文件备份提醒' },
      h('div', { class: 'ts-warn-head' },
        h('p', { class: 'ts-warn-title', text: '有文件已损坏，原件已自动备份。' }),
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'warn-dismiss', onclick: dismissWarnings, text: '知道了' })),
      h('ul', { class: 'ts-warn-list' }, shown.map((text) => h('li', { text }))),
      items.length > shown.length ? h('p', { class: 'ts-hint', text: `另有 ${items.length - shown.length} 条没有列出。` }) : null);
  }

  // The card has rich display but the reader has not opted in: one quiet line, and the way to the switch.
  function richHint(story) {
    if (typeof story.richDisplayEnabled !== 'boolean' || richOn(story) || story.hasRichDisplay !== true) return null;
    return h('aside', { class: 'ts-rich-hint', 'aria-label': '美化排版提示' },
      h('p', { text: '这张卡包含美化排版，当前按纯文本显示。' }),
      h('button', {
        class: 'ts-btn', type: 'button', 'data-focus': 'open-rich-settings', 'aria-haspopup': 'dialog',
        onclick: openRichSettings, text: '开启沙箱视图',
      }));
  }

  // MVU state as a tree: consecutive leaves share one aligned list, objects open an indented group.
  function stateTree(value, budget) {
    const out = [];
    let leaves = [];
    const flush = () => {
      if (leaves.length) out.push(h('dl', { class: 'ts-leaves' }, leaves));
      leaves = [];
    };
    for (const key of shownKeys(value)) {
      if (budget.left <= 0) break;
      const shape = stateShape(value[key]);
      const lock = key.startsWith('_') ? h('span', { class: 'ts-tag', text: '只读' }) : null;
      const note = shape.note ? h('span', { class: 'ts-note', text: shape.note }) : null;
      if (shape.kids) {
        flush();
        out.push(h('div', { class: 'ts-branch' },
          h('p', { class: 'ts-branch-key' }, h('span', { text: key }), lock, note),
          h('div', { class: 'ts-branch-body' }, stateTree(shape.kids, budget))));
      } else {
        budget.left -= 1;
        leaves.push(h('dt', {}, key, lock), h('dd', {}, shape.text, note));
      }
    }
    flush();
    return out;
  }

  function stateEditor(story) {
    const edit = state.stateEdit;
    const statusId = `ts-state-status-${uid}`;
    const status = h('span', { class: 'ts-size', id: statusId });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'state-save', onclick: saveState, text: '保存状态' });
    const sync = () => {
      const checked = checkStateText(edit.text);
      status.textContent = checked.error ?? `格式正确，${kib(checked.bytes)} / 128 KiB`;
      status.classList.toggle('is-over', Boolean(checked.error));
      save.disabled = state.busy || held(story) || Boolean(checked.error) || edit.text === edit.base;
    };
    const node = h('div', { class: 'ts-json-edit', role: 'group', 'aria-label': '编辑状态' },
      h('p', { class: 'ts-hint', text: '直接修改下面的 JSON。以 $ 开头的是隐藏的元数据，以 _ 开头的是只读变量，通常不需要改动。' }),
      h('textarea', {
        class: 'ts-field ts-json', rows: '14', spellcheck: 'false', autocomplete: 'off', value: edit.text,
        'aria-label': '状态 JSON', 'aria-describedby': statusId, 'data-focus': 'state-text', disabled: state.busy,
        oninput: (event) => { edit.text = event.target.value; sync(); },
        onkeydown: (event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            saveState();
          }
        },
      }),
      h('div', { class: 'ts-row' },
        status,
        h('div', { class: 'ts-row-tools' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'state-cancel', disabled: state.busy, onclick: cancelStateEdit, text: '取消' }),
          save)));
    sync();
    return node;
  }

  function ledger(story) {
    const stat = isPlainObject(story.state) ? story.state : {};
    const editing = state.stateEdit?.id === story.id;
    const rows = countRows(stat);
    if (!rows && !editing) return null;
    const budget = { left: TREE_ROWS };
    const tree = editing ? null : stateTree(stat, budget);
    const hidden = editing ? 0 : rows - (TREE_ROWS - budget.left);
    const canEdit = isStage3(story) && !held(story) && !editing;
    return h('details', {
      class: 'ts-ledger', open: state.ledgerOpen || editing,
      ontoggle: (event) => { state.ledgerOpen = event.currentTarget.open; },
    },
    h('summary', { text: `当前状态（${rows} 项）` }),
    canEdit ? h('div', { class: 'ts-ledger-tools' },
      h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': 'state-edit', disabled: state.busy || Boolean(state.edit),
        onclick: openStateEdit, text: '编辑状态',
      })) : null,
    editing ? stateEditor(story) : h('div', { class: 'ts-tree' }, tree),
    hidden > 0 ? h('p', {
      class: 'ts-hint', text: `另有 ${hidden} 项没有展开。${isStage3(story) ? '可以在「编辑状态」里查看全部。' : ''}`,
    }) : null);
  }

  function readerView(story) {
    const first = story.floors[0]?.index ?? 1;
    const items = [warningSlip(), richHint(story)];
    if (first > 1) {
      items.push(h('p', { class: 'ts-gap', text: `更早的 ${first - 1} 楼篇幅较长，没有载入。这里从第 ${first} 楼开始。` }));
    } else if (story.opening || (richOn(story) && richSegments(story.openingSegments))) {
      items.push(openingBlock(story));
    }
    for (const floor of story.floors) items.push(floorBlock(story, floor));
    const draft = draftOf(story);
    if (draft) items.push(salvageBlock(story, draft));
    if (story.pending) items.push(pendingBlock(story));
    else if (!story.floors.length && !draft) {
      items.push(h('p', { class: 'ts-empty', text: `写下${story.player}的第一个行动，再选一位执笔者，故事就从第 1 楼开始。` }));
    }
    items.push(ledger(story));
    return h('div', { class: 'ts-manuscript ts-measure' }, items);
  }

  // The manuscript is rebuilt only when this changes. Floor tools and inline editors
  // depend on busy; a stage-two story only needs it for the greeting switcher.
  function bodySignature() {
    if (state.loading) return 'loading';
    const warn = showWarnings() ? warnSignature() : '';
    if (state.view === 'import' || !state.story) {
      return JSON.stringify(['import', state.importFile?.name, state.busy, state.notice?.text, state.stories.length,
        Boolean(state.story), state.importPersona, state.libRev, warn]);
    }
    const s = state.story;
    const ask = state.floorAsk;
    const draft = draftOf(s);
    // A revision that only saved writer choices changes nothing in the manuscript.
    const quiet = quietRevision?.id === s.id && quietRevision.to === s.revision;
    // With a draft open, its notices and busy labels are drawn inside the draft card.
    return JSON.stringify([s.id, quiet ? quietRevision.from : s.revision, lastIndex(s), s.floors.length, s.pending?.key, s.pending?.turnId,
      s.pending?.mode ?? null, Boolean(s.pending?.stopping), s.pending?.blockedReason ?? null,
      // Director turns change stage and writer without a new revision; the mode rewords the confirmations.
      s.dispatchMode ?? null, s.pending?.stage ?? null, s.pending?.writerThread ?? null, s.pending?.model ?? null,
      s.pending?.directorMode ?? null,
      state.writerRoles.length,
      Boolean(state.syncError), greetingAt(s), greetingTotal(s),
      isStage3(s) || !s.floors.length || draft ? state.busy : false, hasBindings(s),
      state.edit ? [state.edit.id, state.edit.index] : null,
      ask ? [ask.id, ask.kind, ask.index, ask.to ?? null] : null,
      state.stateEdit?.id ?? null,
      draft ? [draftKey(draft), draft.mode ?? null, draft.reason ?? null, state.draftAsk?.id === s.id,
        state.notice?.tone ?? null, state.notice?.text ?? null, state.salvaging] : null,
      warn,
      // Sandboxed plates bake their ink into srcdoc, and each one may be showing its source instead.
      Boolean(s.richDisplayEnabled), Boolean(s.ejsEnabled), Boolean(s.hasRichDisplay),
      richOn(s) ? [root.dataset.ink, [...state.sandboxSource].filter((k) => k.startsWith(`${s.id}:`)).sort()] : null]);
  }

  // Returns true when the manuscript was rebuilt.
  function renderBody() {
    const key = bodySignature();
    if (key === bodyKey) return false;
    bodyKey = key;
    sandboxFrames.clear(); // the old frames are about to leave the document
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
    const directed = isDirectorMode(story);
    // Native-subagent mode: the director's engine is the writer, the other two are ruled out.
    const native = pinnedHand(story);
    const heading = !locked ? '下一楼由谁执笔'
      : !story.pending ? '这份草稿的执笔者'
        : isRedraft(story.pending) ? '这次重抽的执笔者' : '这一楼的执笔者';
    const modes = locked ? null : modeSwitch(story);
    const set = h('fieldset', { class: 'ts-hands', disabled: locked || state.busy },
      // With the mode switch beside it, the visible heading moves into that row; the legend still names the group.
      h('legend', { class: modes ? 'ts-sr' : null, text: heading }),
      h('div', { class: 'ts-hand-row' }, HANDS.map((x) => {
        const off = !usable(x.id);
        const pinned = Boolean(native) && x.id !== native;
        // With a director every ready writer can be sent at once; the pill names its chosen model.
        const model = !off && directed && !native ? shortModel(writerPick(story, x.id).model) : '';
        let status;
        let title = model ? `${x.name}，模型 ${model}` : null;
        if (off) {
          status = h('span', { class: 'ts-hand-state', text: '不可用' });
        } else if (pinned) {
          status = h('span', { class: 'ts-hand-state', text: '此模式不可切换' });
          title = `原生子代理模式固定由导演所在的 ${handName(native)} 执笔；切回「跨引擎子会话」才能换后端。`;
        } else if (native) {
          // Two unbreakable halves: one line when there is room, stacked without the dot in a narrow panel.
          status = h('span', { class: 'ts-hand-state is-split' },
            h('span', { text: '原生子代理' }),
            h('span', { class: 'ts-hand-sep', 'aria-hidden': 'true', text: ' · ' }),
            h('span', { text: '用完即毁' }));
          title = '由导演引擎内置子代理执笔并用完即毁';
        } else {
          status = h('span', {
            class: 'ts-hand-state',
            text: directed ? model || '可派发' : story.bindings?.[x.id] ? '已绑定' : '待绑定',
          });
        }
        return h('label', { class: `ts-hand${pinned ? ' is-locked' : ''}`, 'data-hand': x.id, title },
          h('input', {
            type: 'radio', name, value: x.id, checked: x.id === hand, disabled: off || pinned, 'data-focus': `hand-${x.id}`,
            onchange: () => {
              state.hands.set(story.id, x.id);
              state.notice = null;
              state.confirmUndo = false;
              focusNext = `hand-${x.id}`;
              render();
            },
          }),
          h('span', { class: 'ts-hand-name', text: x.name }),
          status);
      })));
    if (!modes) return set;
    return h('div', { class: 'ts-hands-wrap' },
      h('div', { class: 'ts-hands-head' }, h('span', { class: 'ts-hands-title', 'aria-hidden': 'true', text: heading }), modes),
      set);
  }

  // How the director writes the next floor. Only for a ready director whose backend reports
  // directorMode; while a turn or a draft holds the story the pills already say what is running.
  function modeSwitch(story) {
    if (!isDirectorMode(story) || !directorReady() || typeof story.directorMode !== 'string') return null;
    const mode = directorModeOf(story);
    const harness = directorHand();
    const name = `ts-mode-${uid}`;
    const option = (value, text, title, off) => h('label', { class: 'ts-mode', title },
      h('input', {
        type: 'radio', name, value, checked: mode === value, 'data-focus': `director-mode-${value}`,
        disabled: state.busy || state.writerSaving || off,
        onchange: () => pickDirectorMode(value),
      }),
      h('span', { text }));
    return h('fieldset', { class: 'ts-mode-switch' },
      h('legend', { class: 'ts-sr', text: '导演执行模式' }),
      h('div', { class: 'ts-mode-rail' },
        option('thread', '跨引擎子会话', '每轮派出独立的写手子会话，可以切换三个后端和具体模型', false),
        option('subagent', '原生子代理',
          harness ? '由导演引擎内置子代理执笔并用完即毁，锁定与导演同后端' : '还不知道导演所在的后端，暂时不能使用原生子代理',
          !harness && mode !== 'subagent')));
  }

  // Up to two model names from catalog(), without the harness prefix a bare id carries ("codex/…").
  function modelNames(hand) {
    const names = new Map();
    const prefix = new RegExp(`^${hand.replace(/[^\w-]/g, '')}/`, 'i');
    for (const model of modelsOf(hand)) {
      const name = String(model.label || model.id).replace(prefix, '').trim();
      const key = name.toLowerCase();
      if (name && !names.has(key)) names.set(key, name);
      if (names.size >= 2) break;
    }
    return [...names.values()];
  }

  // Antigravity threads created without a model reply "plan model not specified";
  // a Codex thread started inside a code repository picks up that repository's own rules.
  function modelTip(hand) {
    if (hand === 'antigravity') {
      const names = modelNames('antigravity');
      const example = names.length ? `（例如 ${names.join('、')}）` : '';
      return h('p', {
        class: 'ts-tip',
        text: `新建时请先选定一个具体模型${example}。没有指定模型的会话会报 plan model not specified，无法回复。`,
      });
    }
    if (hand === 'codex') {
      const names = modelNames('codex');
      const example = names.length ? `模型可以选 ${names.join(' 或 ')}。` : '';
      return h('p', {
        class: 'ts-tip',
        text: `建议在一个空白的专用目录里新建 Codex 会话再发送启动语，以免混入代码仓库里 AGENTS.md 之类的规则。${example}`,
      });
    }
    return null;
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
    const directed = isDirectorMode(story);
    const binding = directed ? null : story.bindings[hand];
    draftBox.placeholder = `${story.player}接下来做什么？`;
    draftBox.disabled = state.busy;
    sendBtn = h('button', {
      class: 'ts-primary', type: 'button', 'data-hand': hand, 'data-focus': 'send',
      disabled: state.busy || state.writerSaving || !draftBox.value.trim() || (directed && !canDispatch(story, hand)),
      onclick: () => { void send(); },
      title: '⌘/Ctrl + Enter',
      text: state.busy ? '正在发送…' : `交给 ${name} 续写`,
    });
    const undoText = directed
      ? `撤回第 ${total} 楼？下一楼会由导演派新的写手接着写。`
      : `撤回第 ${total} 楼？撤回后三个后端的专用会话都会解除绑定，之后要各换一个新会话。`;
    const actions = state.confirmUndo
      ? h('div', { class: 'ts-confirm' },
        h('p', { text: undoText }),
        h('div', { class: 'ts-row ts-row-end' },
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': 'undo-cancel',
            onclick: () => { state.confirmUndo = false; focusNext = 'undo'; render(); }, text: '保留',
          }),
          h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'undo-confirm', disabled: state.busy, onclick: undo, text: `撤回第 ${total} 楼` })))
      : h('div', { class: 'ts-row ts-actions' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'preview', disabled: state.busy, onclick: preview, text: '预览上下文' }),
        total ? h('button', {
          class: 'ts-btn', type: 'button', 'data-focus': 'undo', disabled: state.busy || state.writerSaving,
          onclick: () => { state.confirmUndo = true; focusNext = 'undo-cancel'; render(); }, text: '撤回上一楼',
        }) : null,
        redraftButton(story, hand),
        sendBtn);
    return h('div', { class: 'ts-write' },
      directed ? writerBar(story, hand) : h('p', { class: 'ts-thread' },
        h('span', { text: `写作会话 ${binding.thread.slice(0, 8)}` }),
        threadButton(binding.thread, '打开')),
      directed ? rolesTip() : null,
      draftBox, noticeLine(), actions);
  }

  // Native-subagent mode: one tier select takes the place of model and thinking. An Antigravity
  // director offers four tiers; any other engine's subagent inherits, shown fixed rather than as a choice.
  function tierSelect(story) {
    const director = state.director;
    const tiered = director?.harness === 'antigravity';
    const select = h('select', {
      class: `ts-choice ts-writer-model ts-writer-tier${tiered ? '' : ' is-fixed'}`,
      'aria-label': '子代理模型档位', 'data-focus': 'subagent-tier',
      disabled: state.busy || state.writerSaving || !tiered,
      title: tiered
        ? 'Antigravity 原生子代理使用的模型档位；「继承导演」与导演用同一个模型'
        : `${handName(director?.harness)} 的原生子代理沿用导演自己的模型`,
      onchange: (event) => pickTier(event.target.value),
    },
    (tiered ? SUBAGENT_TIERS : SUBAGENT_TIERS.slice(0, 1)).map((t) => h('option', { value: t.id, text: t.label })));
    select.value = subagentTier(story);
    return select;
  }

  // Director mode: model, thinking depth and writer role for the next turn, one compact line.
  function writerBar(story, hand) {
    if (isSubagentMode(story)) return writerRow(story, hand, tierSelect(story), null);
    const pick = writerPick(story, hand);
    const models = modelsOf(hand);
    const thinking = pick.meta?.thinkingOptions ?? [];
    const model = h('select', {
      class: 'ts-choice ts-writer-model', 'aria-label': '写手模型', 'data-focus': 'writer-model', disabled: state.busy || state.writerSaving,
      title: pick.model ? `${handName(hand)} 写手模型：${modelLabel(hand, pick.model)}` : `${handName(hand)} 写手使用后端默认模型`,
      onchange: (event) => pickWriter(hand, { model: event.target.value }),
    },
    // Antigravity needs a concrete model, so only the other writers may defer to their backend.
    hand !== 'antigravity' ? h('option', { value: '', text: '后端默认模型' }) : null,
    models.map((m) => h('option', { value: m.id, text: m.label })),
    pick.model && !pick.meta
      ? h('option', { value: pick.model, text: models.length ? `${shortModel(pick.model)}（不在模型目录中）` : shortModel(pick.model) })
      : null);
    model.value = pick.model;

    let depth = null;
    if (thinking.length) {
      depth = h('select', {
        class: 'ts-choice ts-writer-think', 'aria-label': '思考深度', 'data-focus': 'writer-thinking', disabled: state.busy || state.writerSaving,
        onchange: (event) => pickWriter(hand, { thinking: event.target.value }),
      },
      h('option', { value: '', text: '思考：默认' }),
      thinking.map((id) => h('option', { value: id, text: `思考：${thinkingName(id)}` })));
      depth.value = pick.thinking;
    }
    return writerRow(story, hand, model, depth);
  }

  // The shared tail of the writer bar: the role select and the way to the director's session.
  function writerRow(story, hand, model, depth) {
    const roles = writerRoles();
    const current = writerRole(story);
    const known = roles.find((r) => r.slug === current);
    const role = h('select', {
      class: 'ts-choice ts-writer-role', 'aria-label': '写手子体', 'data-focus': 'writer-role', disabled: state.busy || state.writerSaving,
      title: known?.description ? `写手子体：${known.description}` : '写手子体：每轮派出的写手按这个角色写作',
      onchange: (event) => pickRole(event.target.value),
    },
    roles.map((r) => h('option', { value: r.slug, text: roleLabel(r) })),
    known ? null : h('option', { value: current, text: `${current}（未安装）`, disabled: true }));
    role.value = current;

    const thread = state.director?.thread;
    return h('div', {
      class: `ts-writer-bar${depth ? '' : ' is-plain'}`, role: 'group',
      'aria-label': isSubagentMode(story) ? `${handName(hand)} 原生子代理设置` : `${handName(hand)} 写手设置`,
    },
    model, depth, role,
    openThread && thread ? h('button', {
      class: 'ts-mini ts-writer-link', type: 'button', 'data-focus': 'director-open',
      title: `在 CodexHost 打开酒馆导演的会话（${thread.slice(0, 8)}）`, onclick: () => openThread(thread), text: '导演会话',
    }) : null);
  }

  // Shown only once the backend has said the role definitions are missing.
  function rolesTip() {
    if (!state.directorKnown || state.rolesInstalled) return null;
    return h('p', { class: 'ts-tip' },
      '写手角色定义还没有安装，派出的写手可能不按书房规范写作。',
      h('button', {
        class: 'ts-link', type: 'button', 'data-focus': 'roles-install', disabled: state.busy,
        onclick: () => runDirector('installRoles'),
        text: state.busy && state.directorBusy === 'installRoles' ? '正在同步…' : '同步角色定义',
      }));
  }

  // Director mode before a director exists: the one step left, in place of three binding guides.
  function directorSetupPanel() {
    const d = state.defaultDirector;
    const titleId = `ts-director-title-${uid}`;
    const formId = `ts-director-bind-${uid}`;
    const working = (mode) => state.busy && state.directorBusy === mode;
    let form = null;
    if (state.directorBindOpen) {
      const bindBtn = h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': 'director-bind',
        disabled: state.busy || !state.directorBindDraft.trim(), onclick: bindDirector,
        text: working('bind') ? '正在核对…' : '绑定',
      });
      form = h('div', { class: 'ts-inline ts-director-bind', id: formId },
        h('input', {
          class: 'ts-field', value: state.directorBindDraft, autocomplete: 'off', spellcheck: 'false',
          placeholder: '导演会话的链接或 ID', 'aria-label': '导演会话的链接或 ID', 'data-focus': 'director-thread',
          disabled: state.busy,
          oninput: (event) => {
            state.directorBindDraft = event.target.value;
            bindBtn.disabled = state.busy || !state.directorBindDraft.trim();
          },
          onkeydown: (event) => { if (event.key === 'Enter') bindDirector(); },
        }),
        bindBtn);
    }
    return h('section', { class: 'ts-director-setup', 'data-hand': d.harness, 'aria-labelledby': titleId },
      h('h2', { class: 'ts-director-title', id: titleId, text: '酒馆导演还没有就位' }),
      h('p', {
        class: 'ts-hint',
        text: `由酒馆导演每轮派发全新写手，切换三端与模型无需反复绑定。默认导演：${handName(d.harness)} · ${modelLabel(d.harness, d.model)} (${d.thinking})。`,
      }),
      usable(d.harness) ? null : h('p', {
        class: 'ts-tip', text: `${handName(d.harness)} 目前不可用，一键启动可能失败；可以先绑定一个已有的导演会话。`,
      }),
      h('div', { class: 'ts-row ts-director-actions' },
        h('button', {
          class: 'ts-primary', type: 'button', 'data-focus': 'director-create', disabled: state.busy,
          onclick: () => createDirector('main'), text: working('create') ? '正在启动导演…' : '一键启动酒馆导演',
        }),
        h('button', {
          class: 'ts-btn', type: 'button', 'data-focus': 'director-bind-toggle', disabled: state.busy,
          'aria-expanded': String(state.directorBindOpen), 'aria-controls': state.directorBindOpen ? formId : null,
          onclick: toggleDirectorBind, text: '绑定已有导演会话',
        })),
      form,
      noticeLine());
  }

  // Redraws the last floor with the selected, bound writer; the result joins it as another draft.
  function redraftButton(story, hand) {
    const last = story.floors.at(-1);
    if (!isStage3(story) || !last) return null;
    const same = last.harness === hand;
    return h('button', {
      class: 'ts-btn', type: 'button', 'data-focus': 'redraft', disabled: state.busy || state.writerSaving, onclick: regenerate,
      title: `让 ${handName(hand)} 重写第 ${last.index} 楼，新稿和原稿并列保留`,
      text: same ? '重抽最后一楼' : `换 ${handName(hand)} 重抽`,
    });
  }

  function pendingPanel(story) {
    const pending = story.pending;
    const name = handName(pending.harness);
    const redraft = isRedraft(pending);
    const n = lastIndex(story);
    // A redraw never touches the floor it redraws; every way out of it says so.
    const round = redraft ? '重抽' : '本轮';
    const safe = redraft ? `放弃重抽不会影响原来的第 ${n} 楼。` : '';
    const directed = viaDirector(pending);
    const session = pendingSession(pending);
    const model = pendingModel(pending);
    // A director spends no bound session: abandoning a turn only means sending it again.
    const after = directed ? `放弃${round}后可以直接重新发送。` : `放弃${round}后，要为 ${name} 重新绑定一个新会话。`;
    const sessions = () => [
      threadButton(session.thread, session.label),
      session.extra ? threadButton(session.extra, '导演会话') : null,
    ];
    const discardBtn = h('button', {
      class: 'ts-danger', type: 'button', 'data-focus': 'discard', disabled: state.busy, onclick: discard, text: `放弃${round}`,
    });
    if (!pending.turnId) {
      const lost = directed
        ? `没有收到酒馆导演的派发回执。请先打开导演会话确认是否已发出；${after}${safe}`
        : `没有收到 ${name} 的发送回执。请先打开写作会话确认是否已发出；${after}${safe}`;
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-hint', text: lost }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' }, sessions(), discardBtn));
    }
    if (pending.stopping) {
      const unsure = directed
        ? `这次派发${redraft ? '重抽' : ''}的停止结果尚未确认。可以重试停止，或直接放弃${round}。${safe}`
        : `${name} 这次${redraft ? '重抽' : '执笔'}的停止结果尚未确认。可以重试停止，或直接放弃${round}并更换新会话。${safe}`;
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-hint', text: unsure }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' },
          sessions(),
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'stop', disabled: state.busy, onclick: stop, text: state.busy ? '正在停止…' : '重试停止' }),
          discardBtn));
    }
    if (state.syncError) {
      const still = !directed ? `如果 ${name} 的会话还在写，可以稍后重新读取。`
        : viaSubagent(pending) ? `如果 ${name} 原生子代理还在写，可以稍后重新读取。`
          : `如果 ${name} 写手还在写，可以稍后重新读取。`;
      return h('div', { class: 'ts-stalled' },
        h('p', { class: 'ts-notice is-error', text: state.syncError }),
        h('p', { class: 'ts-hint', text: `${still}${after}${safe}` }),
        noticeLine(),
        h('div', { class: 'ts-row ts-row-end' },
          sessions(),
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'retry', disabled: state.busy, onclick: retrySync, text: '重新读取' }),
          discardBtn));
    }
    if (isAsking(pending)) {
      // Held for approval: the way forward is in the session that asked, so that is the main action here.
      const open = openThread && session.thread;
      const resumeBtn = h('button', {
        class: open ? 'ts-ghost' : 'ts-primary', type: 'button', 'data-focus': 'resume',
        disabled: state.busy || state.reading, onclick: resume, text: state.reading ? '正在读取…' : '继续读取',
      });
      return h('div', { class: 'ts-asking', role: 'group', 'aria-label': `${session.who}等待确认` },
        h('p', {
          class: 'ts-asking-text',
          text: open
            ? `${session.who}正在等待你的确认或审批。请打开会话处理，再回来继续读取。`
            : `${session.who}正在等待你的确认或审批。请到 CodexHost 里打开这个会话处理，再回来继续读取。`,
        }),
        safe ? h('p', { class: 'ts-hint', text: safe }) : null,
        noticeLine(),
        h('div', { class: 'ts-row ts-asking-actions' },
          h('span', { class: 'ts-row-tools' },
            h('button', {
              class: 'ts-danger', type: 'button', 'data-focus': 'stop', disabled: state.busy, onclick: stop,
              text: state.busy ? '正在停止…' : `停止并放弃${round}`,
            }),
            h('button', {
              class: 'ts-btn is-danger', type: 'button', 'data-focus': 'discard', disabled: state.busy,
              title: `不再等待${directed ? '这一轮派发' : ` ${name}`}，直接丢弃这一轮`, onclick: discard, text: `放弃${round}`,
            })),
          h('span', { class: 'ts-row-tools' },
            resumeBtn,
            open ? h('button', {
              class: 'ts-primary', type: 'button', 'data-focus': 'ask-open', onclick: () => openThread(session.thread),
              text: session.label,
            }) : null)));
    }
    let waiting;
    if (!directed) {
      waiting = redraft
        ? `${name} 正在重抽第 ${n} 楼，写好后会作为新候选出现在上方。${safe}`
        : `${name} 正在写第 ${n + 1} 楼。写完后会自动出现在上方。`;
    } else if (viaSubagent(pending)) {
      // No writer thread exists here: the session button below leads to the director.
      waiting = redraft
        ? `酒馆导演正通过 ${name} 原生子代理重抽第 ${n} 楼（写完即毁），写好后会作为新候选出现在上方。${safe}`
        : `酒馆导演正通过 ${name} 原生子代理执笔（写完即毁），第 ${n + 1} 楼写完后会自动出现在上方。`;
    } else if (pending.stage === 'writing') {
      waiting = redraft
        ? `${name}${model} 写手正在重抽第 ${n} 楼，写好后会作为新候选出现在上方。${safe}`
        : `${name}${model} 写手正在写第 ${n + 1} 楼。写完后会自动出现在上方。`;
    } else {
      waiting = redraft
        ? `酒馆导演正在派发 ${name} 写手子会话，重抽第 ${n} 楼。${safe}`
        : `酒馆导演正在派发 ${name} 写手子会话，第 ${n + 1} 楼写完后会自动出现在上方。`;
    }
    return h('div', { class: 'ts-waiting' },
      h('p', { class: 'ts-hint', text: waiting }),
      noticeLine(),
      h('div', { class: 'ts-row ts-row-end' },
        sessions(),
        h('button', {
          class: 'ts-danger', type: 'button', 'data-focus': 'stop', disabled: state.busy, onclick: stop,
          text: state.busy ? '正在停止…' : `停止并放弃${round}`,
        })));
  }

  function renderDock() {
    const story = state.story;
    dock.hidden = state.loading || state.view !== 'reader' || !story;
    sendBtn = null;
    if (dock.hidden) { dock.replaceChildren(); return; }
    const hand = currentHand();
    const directed = isDirectorMode(story);
    // Until a director exists its card is the only thing to do here, so the writer row waits.
    const setup = directed && !held(story) && !directorReady();
    let panel;
    if (story.pending) panel = pendingPanel(story);
    else if (draftOf(story)) panel = heldPanel(story);
    else if (setup) panel = directorSetupPanel();
    else if (!directed && !story.bindings?.[hand]) panel = bindPanel(hand);
    else panel = writePanel(story, hand);
    dock.dataset.hand = setup ? state.defaultDirector.harness : hand;
    dock.replaceChildren(h('div', { class: 'ts-measure' }, setup ? null : handPicker(story, hand, held(story)), panel));
  }

  // While a draft waits, the next action stays typed but cannot be sent; the draft card carries its own notices.
  function heldPanel(story) {
    draftBox.placeholder = `${story.player}接下来做什么？`;
    draftBox.disabled = true;
    return h('div', { class: 'ts-held' },
      h('p', { class: 'ts-notice', text: '上方有一份待处理的草稿，请先提交或放弃后再继续续写。' }),
      draftBox,
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'salvage-goto', onclick: gotoDraft, text: '查看草稿' })));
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
        h('span', { text: `共 ${preview.prompt.length.toLocaleString('zh-CN')} 字` }),
        preview.ejsEvaluated ? h('span', { class: 'ts-tag', text: '已执行 EJS 沙箱' }) : null),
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

  // How turns reach a writer. Shown only to backends that report dispatchMode; the director
  // itself is shared by every story, so its controls act on it directly.
  function dispatchPart(story) {
    if (typeof story.dispatchMode !== 'string') return null;
    const directed = isDirectorMode(story);
    const dispatchId = `ts-dispatch-${uid}`;
    const select = h('select', {
      id: dispatchId, class: 'ts-choice', 'aria-label': '调度方式', 'data-focus': 'story-dispatch',
      onchange: (event) => {
        const mode = event.target.value === 'direct' ? 'direct' : 'director';
        configure({ dispatchMode: mode }, mode === 'director'
          ? '已改为导演派写手：每一轮由酒馆导演派出全新的写手子会话。'
          : '已改为直连专用线程：每个后端要各自绑定一个专用会话。');
      },
    },
    h('option', { value: 'director', text: '导演派写手（默认，每轮全新子会话，免反复绑定）' }),
    h('option', { value: 'direct', text: '直连专用线程（旧版每后端手绑模式）' }));
    select.value = directed ? 'director' : 'direct';
    if (!directed) {
      return part('导演与调度', select,
        h('p', { class: 'ts-hint', text: '每个后端要各自绑定一个专用会话；回滚、编辑或换稿之后，要重新绑定新会话。' }));
    }

    const director = state.director;
    const working = (mode) => state.busy && state.directorBusy === mode;
    const facts = director
      ? [
        ['导演', handName(director.harness || state.defaultDirector.harness)],
        ['模型', director.model
          ? `${modelLabel(director.harness, director.model)}${director.thinking ? `（思考 ${thinkingName(director.thinking)}）` : ''}`
          : '后端默认'],
        ['会话', director.thread.slice(0, 8)],
      ]
      : [['导演', '尚未启动']];
    if (state.directorKnown) facts.push(['角色定义', state.rolesInstalled ? '已安装' : '尚未安装']);

    // Execution mode, per story: the same choice as the dock switch, through the same save.
    const execution = typeof story.directorMode === 'string' ? directorModeOf(story) : null;
    let modeField = null;
    if (execution) {
      const modeId = `ts-director-mode-${uid}`;
      const harness = directorHand();
      const modeSelect = h('select', {
        id: modeId, class: 'ts-choice', 'data-focus': 'story-director-mode', disabled: state.writerSaving,
        onchange: (event) => pickDirectorMode(event.target.value, 'desk'),
      },
      h('option', { value: 'thread', text: '跨引擎子会话（可切三端与精确模型）' }),
      h('option', { value: 'subagent', text: '原生子代理（用完即毁，锁定与导演同引擎）', disabled: !harness && execution !== 'subagent' }));
      modeSelect.value = execution;
      const explain = execution === 'thread'
        ? '每一轮派出一个独立的写手子会话，可以自由切换三个后端和具体模型；这些子会话都归拢在导演之下。'
        : harness
          ? `每一轮由导演调用 ${handName(harness)} 的原生子代理执笔，写完即销毁，侧栏不会多出子会话；执笔后端固定为导演所在的 ${handName(harness)}。`
          : '每一轮由导演调用自己引擎的原生子代理执笔，写完即销毁；导演就位后，执笔后端会固定为导演所在的后端。';
      modeField = [
        h('label', { class: 'ts-label', for: modeId, text: '导演派发方式' }),
        modeSelect,
        h('p', { class: 'ts-hint', text: harness || execution === 'subagent' ? explain : `${explain}原生子代理要等导演就位后才能选用。` }),
      ];
    }

    return part('导演与调度',
      execution ? h('label', { class: 'ts-label', for: dispatchId, text: '调度方式' }) : null,
      select,
      modeField,
      h('dl', { class: 'ts-facts' }, facts.map(([key, value]) => [h('dt', { text: key }), h('dd', { text: value })])),
      h('p', {
        class: 'ts-hint',
        text: execution
          ? '酒馆导演由所有故事共用；派发方式只对本故事生效。'
          : '酒馆导演由所有故事共用。每一轮，它会按你在底栏选的后端、模型与子体派出一个全新的写手。',
      }),
      h('div', { class: 'ts-archive' },
        openThread && director ? h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'desk-director-open',
          onclick: () => openThread(director.thread), text: '打开导演会话',
        }) : null,
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'desk-director-create',
          title: `用默认配置（${handName(state.defaultDirector.harness)}，${state.defaultDirector.model}）新建一个导演会话`,
          onclick: () => createDirector('desk'),
          text: working('create') ? '正在启动导演…' : director ? '重建默认导演' : '启动默认导演',
        }),
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'desk-roles-install',
          title: '重新写入 story-director、story-writer、story-analyzer 三个角色定义',
          onclick: () => runDirector('installRoles', {}, 'desk'),
          text: working('installRoles') ? '正在同步…' : '刷新角色定义',
        })),
      director ? h('div', { class: 'ts-row' },
        h('button', {
          class: 'ts-btn is-danger ts-director-clear', type: 'button', 'data-focus': 'desk-director-clear',
          title: '只解除书房与这个会话的关联，会话本身仍留在 CodexHost 里',
          onclick: () => runDirector('clear', {}, 'desk'), text: working('clear') ? '正在解绑…' : '解绑导演',
        })) : null);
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
      if (typeof meta.hasEjs === 'boolean') rows.push(['动态模板', meta.hasEjs ? '检测到 EJS' : '没有']);
    }
    return part('角色卡',
      h('dl', { class: 'ts-facts' }, rows.map(([key, value]) => [h('dt', { text: key }), h('dd', { text: value })])),
      count > 1 && !story.floors.length ? h('p', { class: 'ts-hint', text: '尚未开篇时，可以在开场白下方切换版本。' }) : null);
  }

  // Each switch appears only when the backend reports its flag, so an older backend never
  // receives a parameter it does not know.
  function templatePart(story) {
    const ejsKnown = typeof story.ejsEnabled === 'boolean';
    const richKnown = typeof story.richDisplayEnabled === 'boolean';
    if (!ejsKnown && !richKnown) return null;
    const rich = Boolean(story.richDisplayEnabled);
    return part('模板与沙箱', h('div', { class: 'ts-entries' },
      ejsKnown ? toggleRow({
        focus: 'story-ejs', checked: story.ejsEnabled !== false, title: 'EJS 动态模板',
        tags: story.cardMeta?.hasEjs ? ['检测到模板'] : [],
        meta: '在隔离的 QuickJS 沙箱中渲染卡片、预设与世界书里的动态模板；不接触本机文件与网络。',
        onchange: (on) => {
          if (state.busy) return;
          story.ejsEnabled = on;
          configure({ ejsEnabled: on }, on ? '已启用 EJS 动态模板。' : '已停用 EJS 动态模板。');
        },
      }) : null,
      richKnown ? toggleRow({
        focus: 'story-rich', checked: rich, title: '美化卡片沙箱视图',
        tags: [rich ? null : '默认关闭', story.hasRichDisplay ? '检测到美化内容' : null],
        meta: '仅在独立空源沙箱内渲染美化排版与面板；禁止联网、访问宿主数据或触发写作。',
        onchange: (on) => {
          if (state.busy) return;
          story.richDisplayEnabled = on;
          configure({ richDisplayEnabled: on }, on ? '已开启美化卡片沙箱视图。' : '已关闭美化卡片沙箱视图，恢复纯文本显示。');
        },
      }) : null));
  }

  function memoryPart(story) {
    const draft = syncMemory(story);
    const numberId = `ts-full-${uid}`;
    const status = h('span', { class: 'ts-size is-over' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'memory-save', onclick: saveMemory, text: '保存记忆设置' });
    const number = h('input', {
      id: numberId, class: 'ts-field ts-number', type: 'number', min: String(FULL_FLOORS_MIN), max: String(FULL_FLOORS_MAX),
      step: '1', inputmode: 'numeric', value: draft.floors, 'data-focus': 'memory-floors',
      oninput: (event) => { draft.floors = event.target.value; sync(); },
      onkeydown: (event) => { if (event.key === 'Enter') saveMemory(); },
    });
    const sync = () => {
      const bad = draft.enabled && !validFullFloors(draft.floors);
      number.disabled = state.busy || !draft.enabled;
      status.textContent = bad ? `填 ${FULL_FLOORS_MIN} 到 ${FULL_FLOORS_MAX} 之间的整数` : '';
      save.disabled = state.busy || bad || !memoryChanged(draft);
    };
    const summarized = list(story.floors).filter((f) => typeof f.memorySummary === 'string' && f.memorySummary.trim()).length;
    const node = part('长期记忆',
      toggleRow({
        focus: 'memory-enabled', checked: draft.enabled, title: '启用记忆摘要',
        meta: '较早的楼层改用剧情摘要写进上下文，只有最近几楼保留全文，长故事也不容易超出篇幅。',
        onchange: (on) => { draft.enabled = on; sync(); },
      }),
      h('div', { class: 'ts-memory-row' },
        h('label', { class: 'ts-label', for: numberId, text: '保留全文的最近楼数' }),
        number,
        status),
      summarized ? h('p', { class: 'ts-hint', text: `已有 ${summarized} 楼写好了摘要，可以在正文里展开查看。` }) : null,
      h('div', { class: 'ts-row ts-row-end' }, save));
    sync();
    return node;
  }

  function archivePart(story) {
    const run = syncRun(story);
    const nameId = `ts-run-${uid}`;
    const fileId = `ts-chat-file-${uid}`;
    const siblings = state.stories.filter((x) => x.cardId === (story.cardId || story.id)).length;
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'run-save', onclick: saveRunName, text: '保存名称',
      disabled: state.busy || !run.text.trim() || run.text.trim() === run.base,
    });
    return part('周目与存档',
      h('label', { class: 'ts-label', for: nameId, text: '这个周目的名称' }),
      h('div', { class: 'ts-inline' },
        h('input', {
          id: nameId, class: 'ts-field', value: run.text, maxlength: String(MAX_NAME_CHARS), autocomplete: 'off',
          'data-focus': 'run-name',
          oninput: (event) => {
            run.text = event.target.value;
            save.disabled = state.busy || !run.text.trim() || run.text.trim() === run.base;
          },
          onkeydown: (event) => { if (event.key === 'Enter') saveRunName(); },
        }),
        save),
      h('p', {
        class: 'ts-hint',
        text: `${siblings > 1 ? `《${story.name}》共有 ${siblings} 个周目，点标题可以切换。` : ''}想从某一楼另开分支，点正文里那一楼落款旁的「分叉」。`,
      }),
      h('div', { class: 'ts-archive' },
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'run-new', onclick: newBlankRun, text: '新建空白周目' }),
        h('span', { class: 'ts-pick' },
          h('input', {
            type: 'file', id: fileId, class: 'ts-file', accept: '.jsonl,application/jsonl,application/x-ndjson',
            'data-focus': 'chat-import',
            onchange: (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              importChat(file);
            },
          }),
          h('label', { class: 'ts-ghost', for: fileId, text: '导入 ST 记录 (.jsonl)' })),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'story-export', onclick: exportStory, text: '导出存档' })),
      h('p', { class: 'ts-hint', text: 'SillyTavern 的聊天记录（1.4 MiB 以内）会导入成这张卡的一个新周目。导出的存档是一个 JSON 文件。' }),
      h('div', { class: 'ts-farewell' },
        isConfirming('story', story.id)
          ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': '确认删除存档' },
            h('p', { text: `删除《${story.name}》的「${runName(story)}」（${lastIndex(story)} 楼）？删除后无法恢复，这张卡的其他周目不受影响。` }),
            h('div', { class: 'ts-row ts-row-end' },
              h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'delete-cancel', onclick: () => cancelDelete('story', story.id), text: '保留' }),
              h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'delete-confirm', onclick: deleteStory, text: '删除存档' })))
          : h('button', {
            class: 'ts-btn is-danger', type: 'button', 'data-focus': `story-delete-${story.id}`,
            onclick: () => askDelete('story', story.id), text: '删除本存档',
          })));
  }

  function storyPanel(story) {
    const locked = held(story);
    const stage3 = isStage3(story);
    const pending = story.pending;
    const writer = viaDirector(pending) ? `${handName(pending?.harness)} 写手` : handName(pending?.harness);
    const lockedText = !pending
      ? '正文末尾有一份待处理的草稿。提交或放弃之后，才能调整设定。'
      : isAsking(pending)
        ? viaDirector(pending)
          ? `${pendingSession(pending).who}正在等待你的确认。这一轮结束后，才能调整设定。`
          : `${handName(pending.harness)} 正在写作会话里等待你的确认。这一轮结束后，才能调整设定。`
        : viaSubagent(pending)
          ? `酒馆导演正通过 ${handName(pending.harness)} 原生子代理${isRedraft(pending) ? '重抽' : '执笔'}。等这一轮写完，才能调整设定。`
          : viaDirector(pending) && pending.stage !== 'writing'
            ? '酒馆导演正在派发写手。等这一轮结束，才能调整设定。'
            : isRedraft(pending)
              ? `${writer} 正在重抽第 ${lastIndex(story)} 楼。等重抽结束，才能调整设定。`
              : `${writer} 正在执笔。等这一轮写完，才能调整设定。`;
    return h('div', { class: 'ts-panel' },
      h('p', {
        class: locked ? 'ts-notice' : 'ts-hint',
        text: locked ? lockedText : '选项改动会立即保存，从下一楼起生效。',
      }),
      h('fieldset', { class: 'ts-fields', disabled: locked || state.busy },
        h('legend', { class: 'ts-sr', text: `《${story.name}》的设定` }),
        dispatchPart(story),
        presetPart(story), lorePart(story), playerPart(story), notePart(story),
        stage3 ? memoryPart(story) : null,
        templatePart(story),
        cardPart(story),
        stage3 ? archivePart(story) : null));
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
    const pending = state.story?.pending;
    context?.setTitle?.(pending
      ? isAsking(pending) ? '酒馆书房（等待确认）'
        : viaDirector(pending) && pending.stage !== 'writing' ? '酒馆书房（派发中）'
          : isRedraft(pending) ? '酒馆书房（重抽中）' : '酒馆书房（执笔中）'
      : draftOf(state.story) ? '酒馆书房（草稿待处理）' : null);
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
    win.removeEventListener('focus', onReturn);
    win.removeEventListener('message', onSandboxMessage);
    root.removeEventListener('pointerenter', onReturn);
    sandboxFrames.clear();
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
