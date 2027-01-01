import { str, isPlainObject, objOf, frameFields, resourceWrite } from './helper-protocol.mjs';
import { stripLiteral } from 'strip-literal';
export { frameFields, resourceWrite };
// For tests: the shell's relay script, which only ever runs inside the sandbox.
export { sandboxRelay };

// Tavern Studio reader for the CodexHost page and Web right sidebar.
// Bundled as standalone ESM so the Host can load it as-is. Every RPC here maps
// one-to-one onto a handler registered in the backend. Newer fields are read
// defensively: a stage-two backend (no playthrough fields) keeps the stage-two
// reader, and a stage-one backend still renders the plain reader.

export const READER_VERSION = '0.17.0';
export function versionWarning(versions) {
  if (!versions?.runtime) return '后端版本未知。请更新酒馆书房并重新加载页面。';
  if (versions.runtime === READER_VERSION && (!versions.manifest || versions.manifest === READER_VERSION)) return '';
  return '酒馆书房版本不一致（界面 ' + READER_VERSION + '，后端 ' + versions.runtime +
    (versions.manifest ? '，清单 ' + versions.manifest : '') + '）。请重新安装扩展并刷新页面。';
}

const GEMINI_HAND = 'gemini-app';
const EXTERNAL_HAND = 'external-api';
const HANDS = [
  // short: the name a phone-width writer row shows; the full name stays for screen readers.
  { id: 'claude-code', name: 'Claude Code', short: 'Claude' },
  { id: 'antigravity', name: 'Antigravity', short: 'AGY' },
  { id: 'codex', name: 'Codex', short: 'Codex' },
  // v0.11: woken by the director in a new background Task; it writes but never directs, binds or picks a model here.
  { id: GEMINI_HAND, name: 'Gemini App', short: 'Gemini', writerOnly: true },
  // v0.11.1: the shared external API (规划与分析), called by the backend itself with its default model.
  { id: EXTERNAL_HAND, name: '外部 API', short: 'API', writerOnly: true },
];
// Engines with CodexHost threads: the ones a story can bind, a director can run on, and models are set for.
const THREAD_HANDS = HANDS.filter((x) => !x.writerOnly);
// Writers that start fresh each turn without a bound thread, so a story picks them in either dispatch mode
// and a native-subagent director does not pin them away.
const isWriterOnly = (id) => id === GEMINI_HAND || id === EXTERNAL_HAND;
// The two story-scoped stage-seven tabs sit beside 本故事; the library tabs follow.
const TABS = [
  { id: 'story', name: '本故事' },
  { id: 'memory', name: '记忆库', focus: 'desk-tab-memory' },
  { id: 'intel', name: '规划与分析', focus: 'desk-tab-intel' },
  // v0.9.2: settings that need no open story, so they sit first once no story is open.
  { id: 'general', name: '通用设定', focus: 'desk-tab-general' },
  { id: 'cards', name: '角色卡库' },
  { id: 'presets', name: '预设' },
  { id: 'lorebooks', name: '世界书' },
  { id: 'personas', name: '人设' },
  { id: 'regex', name: '正则' },
  { id: 'reading', name: '阅读显示', focus: 'desk-tab-reading' },
];
const KINDS = {
  preset: { name: '预设', get: 'preset.get', remove: 'preset.delete', import: 'preset.import', upload: 'preset' },
  lorebook: { name: '世界书', get: 'lorebook.get', remove: 'lorebook.delete', import: 'lorebook.import', upload: 'lorebook' },
  persona: { name: '人设', remove: 'persona.delete' },
  regex: { name: '正则', remove: 'regex.delete', import: 'regex.import', upload: 'regex' },
};
const LAST_STORY_KEY = 'tavern-studio:last-story';
// v0.9.2: how the reader looks. Kept in this browser only, for every story alike.
const READING_KEY = 'tavern-studio:reading';
const DOCK_KEY = 'tavern-studio:dock';
const DOCK_MIN = 96; // px: the grip, one line of the input and a row of buttons
const DOCK_MAX_SHARE = 0.75;
// v0.11.5: the resident assistant's stage and hand-sized plates, kept per browser like the dock.
// v0.11.6: the assistant can float in a window over the reader, and its default height follows its page.
const HELPER_KEY = 'tavern-studio:helper';
const HELPER_MIN = 160; // px: room for a script's button row and a small popup
const HELPER_MAX_SHARE = 0.8;
const HELPER_FLOAT_KEY = 'tavern-studio:helper-float';
const HELPER_FLOAT_MIN_W = 240;
const PLATE_KEY = 'tavern-studio:plates';
const PLATE_MIN_H = 80;
const PLATE_MIN_W = 200;
const PLATE_KEEP = 300; // remembered plate sizes, oldest dropped first
const READING_LIMITS = { size: [12, 24], leading: [1.4, 2.4], zoom: [80, 130] };
const READING_WIDTHS = [['', '默认（约 38 字宽）'], ['30rem', '窄'], ['46rem', '宽'], ['56rem', '更宽'], ['none', '铺满']];
const READING_DEFAULT = { size: null, leading: null, width: '', zoom: 100, replyStart: false, rememberPosition: true };
function readingOf(raw) {
  const v = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const within = (x, [min, max]) => (typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max ? x : null);
  return {
    size: within(v.size, READING_LIMITS.size),
    leading: within(v.leading, READING_LIMITS.leading),
    width: READING_WIDTHS.some(([key]) => key === v.width) ? v.width : '',
    zoom: within(v.zoom, READING_LIMITS.zoom) ?? 100,
    replyStart: v.replyStart === true,
    rememberPosition: v.rememberPosition !== false,
  };
}
// Unset values fall back to the stylesheet's own sizes, which differ between a sidebar and a wide page.
function applyReading(node, reading) {
  const set = (name, value) => (value == null || value === '' ? node.style.removeProperty(name) : node.style.setProperty(name, value));
  set('--ts-prose-size', reading.size == null ? null : `${reading.size}px`);
  set('--ts-prose-leading', reading.leading == null ? null : String(reading.leading));
  set('--ts-measure', reading.width);
  node.style.zoom = reading.zoom === 100 ? '' : String(reading.zoom / 100);
}
const UNKNOWN_TAG_MODES = [
  ['fold', '折叠成可展开的小标签（默认）'], ['keep', '原样显示'], ['hide', '从正文里隐藏'],
];
// where: which way the length fields lie from this switch.
const presetSummaryHint = (where) => `开启后只用预设自己的摘要要求，${where}的长度和额外要求不生效；没选预设时仍用内置要求。`
  + '能识别 <memory_summary>、<wave_summary>、<summary>，其他格式的楼层以后按正文开头节选。表格接管长期记忆时仍以表格为准，不受此开关影响。';
const chapterSummaryHint = (info) => '开启记忆摘要后，用导入聊天里已有的章节总结代替较早楼层的逐楼摘要，一段算一条。'
  + (!info ? '' : `本周目记录了 ${info.chapters} 段，当前可用 ${info.usable} 段。`)
  + '正文改过或换了候选，对不上的部分自动退回逐楼摘要。只复用，不会生成新的总结。';
const MIB = 1024 * 1024;
const MAX_JSON_BYTES = 512 * 1024;
// Stage eight: an import too large for one 2 MiB Host message goes up in chunks.
// legacy: the single-shot ceiling an older backend accepts; direct: the largest file still sent
// whole; max: the ceiling of a chunked upload. A PNG travels as base64, a third larger than the file.
const UPLOAD_CHUNK = 512 * 1024;
const UPLOADS = {
  card_png: { legacy: 1.4 * MIB, direct: 1.2 * MIB, max: 32 * MIB },
  card_json: { legacy: 1.4 * MIB, direct: 900 * 1024, max: 8 * MIB },
  chat_jsonl: { legacy: 1.4 * MIB, direct: 900 * 1024, max: 16 * MIB },
  story_archive: { legacy: 1.4 * MIB, direct: 900 * 1024, max: 16 * MIB },
  avatar: { legacy: 1.2 * MIB, direct: 1.2 * MIB, max: 16 * MIB },
  lorebook: { legacy: MAX_JSON_BYTES, direct: MAX_JSON_BYTES, max: 8 * MIB },
  preset: { legacy: MAX_JSON_BYTES, direct: MAX_JSON_BYTES, max: 8 * MIB },
  regex: { legacy: MAX_JSON_BYTES, direct: MAX_JSON_BYTES, max: 2 * MIB },
  tabledb_template: { legacy: 768 * 1024, direct: 768 * 1024, max: 2 * MIB },
  ruby_config: { legacy: MAX_JSON_BYTES, direct: MAX_JSON_BYTES, max: 2 * MIB },
};
const MAX_NAME_CHARS = 64;
const MAX_PERSONA_BYTES = 8 * 1024;
const PROMPT_BUDGET = 256 * 1024; // the context size the preview gauge measures against
const POLL_MS = 2500;
const ASK_POLL_MS = 6000; // a turn held for approval is re-read gently; returning to the page reads it at once
const CUSTOM = '__custom__';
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

// Stage seven: structured memory (TableDB), plot planning before a turn (QRF) and the
// periodic archive analyzer (RUBY). Every field is optional; an older backend shows none of it.
const UPKEEP_DELAY_MS = 2500; // a floor's background upkeep waits out the director's own wrap-up
const LONG_TERM_MODES = [
  {
    id: 'light_summary', label: '轻量每楼摘要（默认）',
    hint: '较早的楼层以每楼摘要写进上下文，开销最小，适合大多数故事。',
  },
  {
    id: 'table_db_takeover', label: '表格数据库接管长程记忆',
    hint: '较早的剧情改由表格数据库里的人物、物品、纪要等表格承载，不再逐楼放入摘要。',
  },
  {
    id: 'hybrid_both', label: '摘要 + 表格双轨并行',
    hint: '每楼摘要和表格数据库同时写进上下文：信息最全，上下文也最长。',
  },
];
// `api`: the same job when the story hands its background work to an external API instead of the director.
const JOBS = new Map([
  ['table_fill', { doing: '正在维护表格数据库…', api: '正在通过外部 API 维护表格数据库…', name: '表格数据库维护' }],
  ['qrf_plan', { doing: '正在规划本轮剧情细纲（QRF）…', api: '正在通过外部 API 规划剧情细纲…', name: '剧情细纲规划' }],
  ['ruby_analyze', { doing: '正在整理周期档案（RUBY）…', api: '正在通过外部 API 整理周期档案…', name: '周期档案整理' }],
  ['image_gen', { doing: '配图助手正在作画…', name: '配图' }],
  ['helper_gen', { doing: '酒馆助手脚本正在请求生成…', api: '正在通过外部 API 为酒馆助手生成…', name: '酒馆助手生成' }],
]);
// Image agents: a light model on a harness whose own image tool draws the picture.
const IMAGE_HANDS = [['antigravity', 'Antigravity（generate_image）'], ['codex', 'Codex（image_gen）']];
const PICTURE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
// TableDB knobs: the backend clamps to the same ranges, the reader says so before saving.
const TDB_KNOBS = [
  { key: 'autoUpdateFrequency', label: '更新频率', unit: '楼一次', min: 1, max: 50, fallback: 1, title: '每写好几楼，自动整理一次表格' },
  { key: 'autoUpdateThreshold', label: '上下文楼层', unit: '楼', min: 1, max: 50, fallback: 3, title: '整理表格时读取最近几楼的正文' },
  { key: 'updateBatchSize', label: '批处理大小', unit: '楼一批', min: 1, max: 20, fallback: 3, title: '补齐积压楼层时，每一批处理几楼' },
  { key: 'skipUpdateFloors', label: '跳过最新楼层', unit: '楼', min: 0, max: 20, fallback: 0, title: '最新的几楼先不整理，等剧情稳定下来' },
  { key: 'recentChronicleBlueLightCount', label: '近期纪要蓝灯', unit: '条', min: 0, max: 30, fallback: 3, title: '最近几条大事纪要常驻上下文；0 表示不常驻' },
  { key: 'worldbookTokenBudget', label: '注入预算', unit: 'token', min: 2048, max: 65536, fallback: 16384, title: '表格投射进世界书的篇幅上限' },
];
const QRF_TURNS_MIN = 1;
const QRF_TURNS_MAX = 30;
const RUBY_SOURCES = new Map([['card', '角色卡内置'], ['imported', '手动导入'], ['none', '未配置']]);
const LOG_ROWS = 30; // execution log lines shown, newest first
const TABLE_ROWS = 300; // rows drawn per sheet before the rest are only counted
const ROW_FILTER_AT = 12; // a sheet longer than this gets a row filter
const EXECUTORS = new Map([['subagent', '原生子代理'], ['external_api', '外部接口'], ['thread', '子会话']]);

// SillyTavern world-info positions, numeric and named; 4 / atDepth is rendered with its depth.
const LORE_POSITIONS = new Map([
  [0, '角色定义前'], [1, '角色定义后'], [2, '作者注释前'], [3, '作者注释后'],
  [5, '示例前'], [6, '示例后'], [7, '指定出口'],
  ['before', '角色定义前'], ['after', '角色定义后'], ['ANTop', '作者注释前'], ['ANBottom', '作者注释后'],
  ['EMTop', '示例前'], ['EMBottom', '示例后'], ['outlet', '指定出口'],
  ['before_char', '角色定义前'], ['after_char', '角色定义后'],
  ['an_top', '作者注释前'], ['an_bottom', '作者注释后'], ['em_top', '示例前'], ['em_bottom', '示例后'],
]);
// The context preview: how the backend names what it did with each floor, lore entry and preset entry.
const HISTORY_MODES = new Map([['full', '全文'], ['summary', '逐楼摘要'], ['chapter', '章节总结'], ['omitted', '省略']]);
const HISTORY_REASONS = new Map([['window', '超出设置的历史楼数'], ['summaryLimit', '超出摘要条数'],
  ['table', '已由表格维护'], ['size', '超过 256 KiB，被裁掉'], ['hidden', '已隐藏']]);
const LORE_TRIGGERS = new Map([['constant', '常驻'], ['keyword', '关键词'], ['recursion', '递归触发'],
  ['promoted', 'QRF 点名补充']]);
const LORE_REASONS = new Map([
  ['noSlot', '预设里没有放它的位置'], ['outletNoName', '没有填出口名称'], ['outletUnused', '没有任何地方引用这个出口'],
  ['noteNotDue', '这一轮不插入作者注释'], ['noTarget', '找不到模板指定的插入位置'], ['keys', '关键词没出现'],
  ['noKeys', '没有关键词，也不是常驻'], ['secondary', '次级关键词条件不满足'], ['delayed', '仅限递归触发，这一轮没有轮到'],
  ['wholeWords', '整词匹配下不算命中'], ['empty', '正文为空'], ['template', '模板条目，不作为设定送出'],
  ['budget', '表格预算不足'], ['cooldown', '冷却中'], ['duplicate', '与同一本书里另一条编号重复'],
  ['probability', '按触发概率，这一轮跳过'], ['emptyRender', '命中了，但渲染后为空'],
]);
const LORE_FIXES = new Map([['position', '位置无效，改放在角色定义后'], ['depth', '深度无效，改放在角色定义后']]);
const SEGMENT_NAMES = new Map([['padding', '前置语料'], ['world', '世界与人物'], ['opening', '开场'],
  ['summary', '摘要与总结'], ['history', '历史全文'], ['depth', '按深度插入'], ['note', '作者注释'], ['state', '状态'],
  ['supplement', '补充世界书'], ['goals', '剧情目标与细纲'], ['action', '玩家行动'], ['rules', '末尾规则'],
  ['template', '模板插入'], ['hint', '注音提示'], ['role', '角色指令']]);
const SLOT_ROLES = new Map([['system', '系统'], ['user', '用户'], ['assistant', '助手']]);
const SLOT_PLACES = new Map([['before', '正文前'], ['after', '历史后']]);

const REGEX_PLACES = new Map([[1, '玩家输入'], [2, 'AI 输出'], [3, '快捷命令'], [5, '世界书'], [6, '思考过程']]);
const PROMPT_ROLES = new Map([['user', '用户'], ['assistant', '助手']]);

// Stage eight: the asset editors. Every write goes through its own RPC; a field the backend
// did not send is never guessed, so an entry without its text cannot be opened for editing.
const ROLES = [['system', '系统'], ['user', '用户'], ['assistant', '助手']];
const ROLE_IDS = new Set(ROLES.map(([id]) => id));
const LORE_PLACES = [['before_char', '角色定义前'], ['after_char', '角色定义后'], ['in_chat', '对话中'],
  ['an_top', '作者注释前'], ['an_bottom', '作者注释后'], ['em_top', '示例对话前'], ['em_bottom', '示例对话后'],
  ['outlet', '指定出口（用 {{outlet::名称}} 取用）']];
const REGEX_SCOPES = [['both', '双向（显示与提示词）'], ['display', '仅显示'], ['prompt', '仅提示词']];
const CARD_TEXT_KEYS = ['name', 'description', 'personality', 'scenario', 'firstMessage', 'systemPrompt', 'postHistoryInstructions', 'messageExample'];
const CARD_GROUPS = [
  { title: '人物', fields: [
    { key: 'description', label: '外貌与设定', rows: 6, hint: '角色的外貌、来历与世界观，写手每一轮都会读到。' },
    { key: 'personality', label: '性格', rows: 3 },
    { key: 'scenario', label: '情景', rows: 3 },
  ] },
  { title: '指令', fields: [
    { key: 'systemPrompt', label: '系统提示词', rows: 4, hint: '留空时使用预设里的主提示词。' },
    { key: 'postHistoryInstructions', label: '历史后指令', rows: 3, hint: '放在对话记录之后、写手下笔之前的叮嘱。' },
    { key: 'messageExample', label: '对话示例', rows: 5, hint: '每段以 <START> 开头，示范角色说话的口吻。' },
  ] },
];
const FILTER_TRIAL_CHARS = 2000; // the 注音 trial box; a quick check, not a whole chapter
const MAX_VAR_KEY_CHARS = 128;

// v0.9: background jobs on an external OpenAI-compatible API, and TavernHelper-style helper scripts.
// The ranges match the backend's schema, so a value it would refuse is caught before saving.
const EXECUTOR_CHOICES = [
  ['director', '导演子代理（默认，沿用当前导演会话）'],
  ['external_api', '外部 OpenAI 兼容 API（独立直连，无需启动导演）'],
];
const EFFORTS = [['', '默认（不指定）'], ['low', '低'], ['medium', '中'], ['high', '高']];
const EXT_MODEL_CHARS = 128;
// `open`: the minimum itself is excluded. `rule` finishes the sentence when a value is out of range.
const EXT_NUMBERS = [
  { key: 'temperature', label: '温度', min: 0, max: 2, int: false, rule: '要在 0 到 2 之间', title: '0 到 2，越高越发散；留空用接口默认' },
  { key: 'topP', label: 'Top P', min: 0, max: 1, int: false, open: true, rule: '要大于 0、不超过 1', title: '大于 0、不超过 1；留空用接口默认' },
  { key: 'maxTokens', label: '最大输出', min: 64, max: 32768, int: true, rule: '要是 64 到 32768 之间的整数', title: '一次最多写多少 token；留空用接口默认' },
];
const originOf = (url) => {
  try { return new URL(url).origin; } catch { return ''; }
};
const hostOf = (url) => {
  try { return new URL(url).host; } catch { return url; }
};
const HELPER_NAME_CHARS = 120;
const HELPER_CODE_BYTES = 512 * 1024;
const HELPER_INFO_BYTES = 2 * 1024;

const handName = (id) => HANDS.find((x) => x.id === id)?.name ?? id ?? '未知后端';
// A floor or candidate from an imported chat was written by no harness here.
const writerOf = (item) => (item?.imported === true ? 'imported' : item?.harness);
const writerName = (item) => item?.userOnly ? '玩家消息' : (item?.imported === true ? '导入的聊天' : handName(item?.harness));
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
const turnHeld = (story) => Boolean(story?.pending) || Boolean(draftOf(story));
// Stage seven: a background job (table upkeep, plot planning, archive analysis) talks to the same
// director, so it freezes them too, while the reader keeps reading and typing the next action.
const held = (story) => turnHeld(story) || Boolean(jobOf(story));
const candidateTotal = (floor) => Math.max(1, Math.floor(Number(floor?.candidateCount)) || 1);
// The name a floor's input was written under. Floors saved before names were kept carry none.
const floorPlayer = (story, floor) => (typeof floor?.player === 'string' && floor.player) || story.player;
const candidateAt = (floor) => Math.min(candidateTotal(floor) - 1, Math.max(0, Math.floor(Number(floor?.candidateIndex)) || 0));
const candidateMeta = (floor, at) => list(floor?.candidates).find((c) => Number(c?.index) === at) ?? list(floor?.candidates)[at] ?? null;
const fullFloors = (value) => Math.min(FULL_FLOORS_MAX, Math.max(FULL_FLOORS_MIN, Math.round(Number(value)) || 8));
const validFullFloors = (text) => /^\d+$/.test(String(text).trim())
  && Number(text) >= FULL_FLOORS_MIN && Number(text) <= FULL_FLOORS_MAX;

// Stage-six backends report dispatchMode; without it a story keeps the direct, bound-session flow.
const isDirectorMode = (story) => (typeof story?.dispatchMode === 'string' ? story.dispatchMode === 'director' : false);
const viaDirector = (pending) => pending?.dispatchKind === 'director';
// A turn written in a bound thread, which a stop or a discarded draft unbinds; the director, Gemini and
// the external API leave no binding behind.
const viaBinding = (item) => !viaDirector(item) && item?.dispatchKind !== 'external'
  && item?.harness !== GEMINI_HAND && item?.harness !== EXTERNAL_HAND;
// A turn written by the director's native subagent: no writer thread, only the director's own.
const viaSubagent = (pending) => viaDirector(pending) && pending?.harness !== GEMINI_HAND
  && (pending?.directorMode === 'subagent' || str(pending?.model).startsWith(SUBAGENT_PREFIX));
// v0.11: a turn the director handed to a new Gemini App Task; 'writing' once Gemini got the message.
const viaGemini = (pending) => viaDirector(pending) && pending?.harness === GEMINI_HAND;
// Gemini usually hands in within a minute. Past three, it is likely waiting on someone at the Mac.
const GEMINI_SLOW_MS = 3 * 60 * 1000;
const geminiSlow = (pending) => viaGemini(pending) && pending.stage === 'writing'
  && Number.isFinite(pending.startedAt) && Date.now() - pending.startedAt > GEMINI_SLOW_MS;
// Bindings only matter to the direct flow; a director never asks for a session to be rebound.
const boundDirect = (story) => !isDirectorMode(story) && hasBindings(story);
// Only a backend that reports the count can hide floors.
const canHide = (story) => typeof story?.hiddenFloorCount === 'number';
// Catalog ids may carry the harness ("codex/…"); the bare name is what a reader recognises.
const bareModel = (id) => str(id).replace(/^.*\//, '');
// Native-subagent turns record "subagent:<tier>"; the reader sees the tier in words, never the prefix.
function shortModel(id) {
  const raw = str(id);
  if (!raw.startsWith(SUBAGENT_PREFIX)) return bareModel(raw);
  const tier = raw.slice(SUBAGENT_PREFIX.length).trim() || 'inherit';
  const short = SUBAGENT_TIERS.find((t) => t.id === tier)?.short ?? tier;
  // A tier is only asked for: nothing reports which model the subagent ran on.
  return `原生子代理 · ${tier === 'inherit' ? short : `请求 ${short}`}`;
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

function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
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
  if (position === 4 || position === 'atDepth' || position === 'in_chat') return Number.isFinite(depth) ? `深度 ${depth}` : '按深度插入';
  return LORE_POSITIONS.get(position) ?? '';
}

// 12 MiB, 900 KiB: the limits the reader states, rounded the way a person would say them.
function sizeText(bytes) {
  if (bytes >= MIB) return `${Number((bytes / MIB).toFixed(1))} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

// The chunks of one upload, made one at a time as they are sent. A PNG is cut on multiples of
// three bytes, so every chunk's base64 ends without padding and the joined chunks equal the
// whole file's base64. Text is cut on UTF-8 character boundaries, so the joined chunks are the text.
function uploadPieces(bytes, size, binary) {
  const step = binary ? Math.max(3, size - (size % 3)) : Math.max(4, size);
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const pieces = [];
  for (let at = 0; at < bytes.length;) {
    let end = Math.min(bytes.length, at + step);
    if (!binary) while (end < bytes.length && end > at + 1 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    const slice = bytes.subarray(at, end);
    pieces.push(() => (binary ? toBase64(slice) : decoder.decode(slice)));
    at = end;
  }
  return pieces;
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

async function readJsonFile(file, label, limit = MAX_JSON_BYTES) {
  const isJson = file.type === 'application/json' || /\.json$/i.test(file.name);
  if (!isJson) throw new Error(`只支持 JSON 格式的${label}文件。`);
  if (file.size > limit) throw new Error(`文件超过 ${sizeText(limit)}，请确认选的是${label}导出文件。`);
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
async function readChatFile(file, limit) {
  const isJsonl = /\.jsonl$/i.test(file.name) || /jsonl|ndjson/i.test(file.type);
  if (!isJsonl) throw new Error('只支持 SillyTavern 导出的 .jsonl 聊天记录。');
  if (file.size > limit) throw new Error(`聊天记录超过 ${sizeText(limit)}，无法导入。`);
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

// An archive this reader exported: one JSON object, version 1, with its floors.
async function readArchiveFile(file, limit) {
  if (file.size > limit) throw new Error(`存档超过 ${sizeText(limit)}，无法导入。`);
  const text = await file.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('这个文件不是有效的 JSON。'); }
  if (!isPlainObject(data) || data.version !== 1 || !Array.isArray(data.floors))
    throw new Error('这个 JSON 不像本插件导出的存档。SillyTavern 的聊天记录请选 .jsonl 文件。');
  const base = [...file.name.replace(/\.json$/i, '').trim()].slice(0, MAX_NAME_CHARS).join('').trim();
  return { text, base };
}

// ----- MVU state: `$` keys are hidden metadata, `_` keys are read-only,
// and a [value, description] pair reads as a value with its note.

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

// ---------- stage seven: defensive readers for TableDB, QRF and RUBY

const intOf = (value, fallback) => (Number.isFinite(Number(value)) && value !== '' && value !== null ? Math.floor(Number(value)) : fallback);
const isStage7 = (story) => isPlainObject(story?.tableDbConfig);
const jobOf = (story) => {
  const job = story?.backgroundJob;
  return isPlainObject(job) && typeof job.key === 'string' && job.key ? job : null;
};
const jobInfo = (job) => JOBS.get(job?.kind) ?? { doing: '正在处理后台任务…', name: '后台任务' };
const planOf = (story) => {
  const plan = story?.pendingPlotPlan;
  return isPlainObject(plan) && typeof plan.planText === 'string' && plan.planText.trim() ? plan : null;
};
// QRF goal mode. A backend without it sends no plotGoals, so none of it shows.
const goalsOf = (story) => (isPlainObject(story?.plotGoals?.config) ? story.plotGoals : null);
const goalsOn = (story) => goalsOf(story)?.config.enabled === true && qrfConfigOf(story).enabled;
// Not due yet, or already tried for these floors: the next send writes without planning.
const directNext = (story) => goalsOn(story) && story.plotGoals.due !== true;
const GOALS_RETRY = '规划没有完成，再点发送会直接续写。';
const GOAL_FIELDS = [['long', '长期目标'], ['mid', '中期目标'], ['short', '短期目标'], ['next', '下一步']];
const GOAL_KNOBS = [
  { key: 'minInterval', label: '最小刷新间隔（楼）', min: 1, max: 60 },
  { key: 'stallFloors', label: '停滞提醒楼数（0 为关闭）', min: 0, max: 200 },
];
const planCodes = (plan) => list(plan?.recalledCodes).map((code) => String(code ?? '').trim()).filter(Boolean);
const dueOf = (story) => objOf(story?.dueBackground);

function tdbConfigOf(story) {
  const raw = objOf(story?.tableDbConfig);
  const config = { enabled: raw.enabled === true, specialIndexLockEnabled: raw.specialIndexLockEnabled !== false };
  for (const knob of TDB_KNOBS) config[knob.key] = intOf(raw[knob.key], knob.fallback);
  config.customTemplateName = str(raw.customTemplateName);
  // null: this backend has no per-job model for the external API, so the field stays hidden.
  config.externalModelOverride = typeof raw.externalModelOverride === 'string' ? raw.externalModelOverride.trim() : null;
  return config;
}

function qrfConfigOf(story) {
  const raw = objOf(story?.plotPlannerConfig);
  return {
    enabled: raw.enabled === true,
    contextTurns: intOf(raw.contextTurns, 6),
    includeTableDbContext: raw.includeTableDbContext !== false,
    enableChronicleRecall: raw.enableChronicleRecall !== false,
    customPrompt: typeof raw.customPrompt === 'string' ? raw.customPrompt : '',
    externalModelOverride: typeof raw.externalModelOverride === 'string' ? raw.externalModelOverride.trim() : null,
  };
}

function rubySettingsOf(story) {
  const raw = objOf(story?.analyzerSettings);
  return { enabled: raw.enabled === true, autoTrigger: raw.autoTrigger === true, activePresetId: str(raw.activePresetId) };
}

function longTermMode(story) {
  const mode = story?.memoryLongTermMode;
  return LONG_TERM_MODES.some((m) => m.id === mode) ? mode : LONG_TERM_MODES[0].id;
}

// RPCs answer with a view, with { view, … } or with { skipped, reason, view }.
function viewIn(result) {
  const view = result?.view ?? result;
  return isPlainObject(view) && typeof view.id === 'string' && view.id && Number.isSafeInteger(view.revision)
    && typeof view.name === 'string' && Array.isArray(view.floors) ? view : null;
}

// Timestamps arrive as epoch milliseconds or ISO strings.
function clockText(at) {
  const date = new Date(typeof at === 'number' || /^\d+$/.test(String(at ?? '')) ? Number(at) : String(at ?? ''));
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// tabledb.get / every tabledb.* result's `tabledb`: sheets in template order, cells as strings.
function tableDbData(raw) {
  if (!isPlainObject(raw)) return null;
  const st = objOf(raw.state);
  const source = objOf(st.sheets);
  const sheets = new Map();
  for (const [key, sheet] of Object.entries(source)) {
    if (!isPlainObject(sheet)) continue;
    const uid = str(sheet.uid) || key;
    const content = list(sheet.content).filter(Array.isArray).map((row) => row.map((cell) => (cell == null ? '' : String(cell))));
    if (!content.length) content.push(['row_id']);
    sheets.set(uid, { uid, name: str(sheet.name) || uid, head: content[0], rows: content.slice(1) });
  }
  const order = list(st.sheetOrder).map(String).filter((uid) => sheets.has(uid));
  for (const uid of sheets.keys()) if (!order.includes(uid)) order.push(uid);
  const locked = new Map();
  for (const [uid, ids] of Object.entries(objOf(st.lockedRowsBySheet))) locked.set(uid, new Set(list(ids).map(String)));
  const stats = objOf(raw.stats);
  return {
    templateName: str(st.templateName),
    order,
    sheets,
    locked,
    logs: list(st.logs).filter(isPlainObject),
    snapshots: list(raw.snapshots).filter((s) => isPlainObject(s) && Number.isFinite(Number(s.ordinal)))
      .map((s) => ({ ordinal: Number(s.ordinal), capturedAt: s.capturedAt, totalRows: intOf(s.totalRows, 0) }))
      .sort((a, b) => b.ordinal - a.ordinal),
    stats: {
      sheetCount: intOf(stats.sheetCount, order.length),
      totalRows: intOf(stats.totalRows, [...sheets.values()].reduce((n, s) => n + s.rows.length, 0)),
      lockedRows: intOf(stats.lockedRows, [...locked.values()].reduce((n, s) => n + s.size, 0)),
      snapshotCount: intOf(stats.snapshotCount, list(raw.snapshots).length),
      boundaryOrdinal: intOf(stats.boundaryOrdinal, 0),
    },
  };
}

// The chronicle sheet's AM code column: numbered by the backend, read-only while the code lock is on.
const CHRONICLE_SHEETS = new Set(['纪要表', '总结表', '纪要']);
function codeColumn(sheet) {
  if (!CHRONICLE_SHEETS.has(String(sheet?.name ?? '').trim())) return -1;
  return list(sheet.head).findIndex((name, i) => i > 0 && /编码|索引/.test(String(name)));
}

function rubyTask(raw, startup) {
  if (!isPlainObject(raw)) return null;
  return {
    id: intOf(raw.id, startup ? 0 : -1),
    startup,
    enabled: raw.enabled === true,
    manualOnly: raw.manualOnly === true,
    name: str(raw.displayName) || (startup ? '开局分析' : `任务 ${intOf(raw.id, 0)}`),
    positions: list(raw.cyclePositions).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    outputKey: str(raw.outputKey),
  };
}

// analyzer.get / every analyzer.* result's `analyzer`.
function analyzerData(raw) {
  if (!isPlainObject(raw)) return null;
  const config = isPlainObject(raw.config) ? raw.config : null;
  const st = objOf(raw.state);
  const presets = list(config?.presets).filter(isPlainObject).map((p) => ({
    id: str(p.id),
    name: str(p.name) || str(p.id) || '未命名方案',
    description: str(p.description),
    startup: rubyTask(p.startupTask, true),
    tasks: list(p.tasks).map((t) => rubyTask(t, false)).filter((t) => t && t.id >= 0),
  })).filter((p) => p.id);
  return {
    configured: Boolean(config),
    source: str(raw.source),
    charName: str(config?.charName),
    presets,
    activePresetId: str(st.activePresetId) || str(config?.activePresetId),
    lastProcessedOrdinal: intOf(st.lastProcessedOrdinal, 0),
    entries: list(st.entries).filter((e) => isPlainObject(e) && e.uid != null),
    snapshots: list(st.snapshots).filter((s) => isPlainObject(s) && s.id != null)
      .sort((a, b) => (intOf(b.floorOrdinal, 0) - intOf(a.floorOrdinal, 0)) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))),
    logs: list(st.logs).filter(isPlainObject),
  };
}

// The RUBY cycle: the largest trigger position among the tasks that run on their own.
function rubyCycle(preset) {
  let max = 0;
  const startup = preset?.startup;
  if (startup?.enabled) for (const n of startup.positions.length ? startup.positions : [1]) max = Math.max(max, n);
  for (const task of list(preset?.tasks)) {
    if (task.enabled && !task.manualOnly) for (const n of task.positions) max = Math.max(max, n);
  }
  return max;
}

// ---------- stage eight: defensive readers for context preprocessing, chat variables and the editors

const isStage8 = (story) => isPlainObject(story?.chatVariables)
  || isPlainObject(story?.sensitiveFilterConfig) || isPlainObject(story?.promptPaddingConfig);
const textOf = (value) => (typeof value === 'string' ? value : '');

function filterConfigOf(story) {
  const raw = objOf(story?.sensitiveFilterConfig);
  return {
    enabled: raw.enabled === true,
    useBuiltInWords: raw.useBuiltInWords !== false,
    customWordsText: textOf(raw.customWordsText),
    excludeWordsText: textOf(raw.excludeWordsText),
    injectHint: raw.injectHint !== false,
  };
}

function paddingConfigOf(story) {
  const raw = objOf(story?.promptPaddingConfig);
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'fixed' ? 'fixed' : 'random',
    fixedEntryId: str(raw.fixedEntryId),
    useBuiltInPool: raw.useBuiltInPool !== false,
    customCorpusText: textOf(raw.customCorpusText),
    customIgnoreInstruction: textOf(raw.customIgnoreInstruction),
  };
}

// The backend numbers custom corpus entries custom-1, custom-2… in the order they are written,
// split on a line holding only ---; the fixed-entry list follows the same rule.
function customCorpus(text) {
  if (!text.trim()) return [];
  return text.replace(/\r\n/g, '\n').split(/\n[ \t]*---[ \t]*\n/).map((part) => part.trim()).filter(Boolean)
    .map((part, i) => {
      const first = [...part.split('\n')[0].trim()];
      return { id: `custom-${i + 1}`, title: `自定义语料 #${i + 1}：${first.slice(0, 18).join('')}${first.length > 18 ? '…' : ''}` };
    });
}

// card.get: every text field as a string, the alternate greetings as a list.
function cardData(raw) {
  if (!isPlainObject(raw)) return null;
  const card = {};
  for (const key of CARD_TEXT_KEYS) card[key] = textOf(raw[key]);
  card.alternateGreetings = list(raw.alternateGreetings).map((g) => (typeof g === 'string' ? g : String(g ?? '')));
  return card;
}

const sameList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i]);
const splitKeys = (text) => [...new Set(String(text).split(/[,，\n]/).map((k) => k.trim()).filter(Boolean))];
const isInt = (text) => /^-?\d+$/.test(String(text).trim());

// A lorebook entry as the form edits it: every field a string or a boolean.
function loreDraft(entry) {
  const e = objOf(entry);
  const position = LORE_PLACES.some(([id]) => id === e.position) ? e.position
    : e.position === 4 || e.position === 'atDepth' ? 'in_chat'
      : e.position === 1 || e.position === 'after' ? 'after_char' : entry ? 'before_char' : 'after_char';
  return {
    comment: textOf(e.comment),
    constant: e.constant === true,
    keysText: list(e.keys).map(String).filter(Boolean).join(', '),
    content: textOf(e.content),
    position,
    outletName: textOf(e.outletName),
    depth: String(Math.min(99, Math.max(0, intOf(e.depth, 4)))),
    order: String(intOf(e.order, 100)),
    role: ROLE_IDS.has(e.role) ? e.role : 'system',
    preventRecursion: e.preventRecursion === true,
    excludeRecursion: e.excludeRecursion === true,
  };
}

// What the form does not show but an existing entry carries; it is sent back unchanged.
function loreKeep(entry) {
  const e = objOf(entry);
  const keep = {};
  if (Array.isArray(e.secondaryKeys)) keep.secondaryKeys = e.secondaryKeys.map(String);
  if (typeof e.selective === 'boolean') keep.selective = e.selective;
  if ([0, 1, 2, 3].includes(e.selectiveLogic)) keep.selectiveLogic = e.selectiveLogic;
  if (typeof e.caseSensitive === 'boolean') keep.caseSensitive = e.caseSensitive;
  keep.enabled = entry ? e.enabled !== false : true;
  return keep;
}

function regexDraft(script) {
  const s = objOf(script);
  const places = list(s.placement).map(Number);
  return {
    scriptName: textOf(s.scriptName),
    findRegex: textOf(s.findRegex),
    replaceString: textOf(s.replaceString),
    user: script ? places.includes(1) : false,
    ai: script ? places.includes(2) : true,
    scope: s.markdownOnly && !s.promptOnly ? 'display' : s.promptOnly && !s.markdownOnly ? 'prompt' : 'both',
    minDepth: Number.isInteger(s.minDepth) ? String(s.minDepth) : '',
    maxDepth: Number.isInteger(s.maxDepth) ? String(s.maxDepth) : '',
  };
}

// The backend reads /pattern/flags or a bare pattern, and accepts the flags g i m s u y d.
function regexProblem(raw) {
  if (!raw.trim()) return '查找正则不能为空。';
  if (byteLength(raw) > 8 * 1024) return '查找正则超过 8 KiB。';
  const literal = /^\/([\s\S]*)\/([a-z]*)$/i.exec(raw.trim());
  if (literal && !literal[1]) return '斜杠之间还没有写正则。';
  if (literal && /[^gimsuyd]/.test(literal[2])) return `不支持的标志「${literal[2].replace(/[gimsuyd]/g, '')}」，可用 g i m s u y d。`;
  try {
    if (literal) new RegExp(literal[1], literal[2]);
    else new RegExp(raw.trim());
  } catch (error) {
    return `查找正则无法解析：${errorText(error)}`;
  }
  return '';
}

function promptDraft(prompt) {
  const p = objOf(prompt);
  return {
    name: textOf(p.name),
    role: ROLE_IDS.has(p.role) ? p.role : 'system',
    content: textOf(p.content),
    position: Number(p.injectionPosition) === 1 ? '1' : '0',
    depth: String(intOf(p.injectionDepth, 4)),
    order: String(intOf(p.injectionOrder, 100)),
  };
}

// ---------- v0.9: defensive readers for the external API, helper scripts and card-sent state writes

// externalApi.get / .save and library().externalApi. The key itself never reaches the reader, only its mask.
function externalApiOf(raw) {
  const s = objOf(raw?.settings);
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    settings: {
      enabled: s.enabled === true,
      url: textOf(s.url).trim(),
      model: textOf(s.model).trim(),
      temperature: num(s.temperature),
      topP: num(s.topP),
      maxTokens: num(s.maxTokens),
      reasoningEffort: EFFORTS.some(([id]) => id === s.reasoningEffort) ? s.reasoningEffort : '',
      thinkingEnabled: s.thinkingEnabled === true,
    },
    hasApiKey: raw?.hasApiKey === true,
    apiKeyMask: str(raw?.apiKeyMask),
  };
}

// library().helperScripts carry a byte count; helper.* answers carry the code itself.
function helperRow(raw) {
  if (!isPlainObject(raw) || !str(raw.id)) return null;
  const content = typeof raw.content === 'string' ? raw.content : null;
  return {
    id: str(raw.id),
    name: str(raw.name) || '未命名脚本',
    enabled: raw.enabled === true,
    info: textOf(raw.info).trim(),
    bytes: Number.isFinite(raw.bytes) ? Math.max(0, Math.floor(raw.bytes)) : content === null ? 0 : byteLength(content),
    content,
  };
}
const helperRows = (value) => list(value).map(helperRow).filter(Boolean);

// What the manuscript draws from a view, short of the state ledger. Two views with the same key
// draw the same pages, so a write that changed only the state or the variables can leave every
// sandboxed plate (and whatever its scripts are holding) in place.
function displayKey(view) {
  return JSON.stringify([view?.opening ?? null, view?.openingSegments ?? null, view?.hasRichDisplay ?? null,
    view?.greetingIndex ?? null, list(view?.floors)]);
}

// MVU leaves `_` keys to the story itself and `$` keys are hidden metadata: a card never writes either.
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const guardedKey = (key) => key.startsWith('_') || key.startsWith('$') || UNSAFE_KEYS.has(key);
const PATCH_OPS = new Set(['add', 'remove', 'replace', 'test']);
const jsonCopy = (value) => JSON.parse(JSON.stringify(value));

// RFC 6901: "/a/b" walks down from the root; ~1 stands for "/" and ~0 for "~". "" (the root) is refused.
function pointerParts(pointer) {
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) return null;
  return pointer.slice(1).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
}
const pointerOf = (parts) => parts.map((part) => `/${String(part).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');

// A card's path: a JSON pointer, or the lodash form TavernHelper cards use ("stat_data.角色.好感度[0]").
function statPath(path) {
  const raw = String(path ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('/')) return pointerParts(raw);
  const parts = [];
  for (const piece of raw.split('.')) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(piece);
    if (!match || (!match[1] && !match[2])) return null;
    if (match[1]) parts.push(match[1]);
    for (const index of match[2].matchAll(/\[(\d+)\]/g)) parts.push(index[1]);
  }
  if (parts[0] === 'stat_data') parts.shift();
  return parts.length ? parts : null;
}

const arrayAt = (key, length) => (/^(0|[1-9]\d*)$/.test(key) && Number(key) < length ? Number(key) : -1);

function childAt(node, key) {
  if (Array.isArray(node)) {
    const at = arrayAt(key, node.length);
    return at < 0 ? undefined : node[at];
  }
  return isPlainObject(node) && Object.hasOwn(node, key) ? node[key] : undefined;
}

function hasPath(doc, parts) {
  let node = doc;
  for (const key of parts) {
    node = childAt(node, key);
    if (node === undefined) return false;
  }
  return true;
}

// updateStat(path, value) behaves like lodash's _.set, which TavernHelper cards expect: missing
// parent objects are added first. A missing list index is not invented; the patch then refuses it.
function pathWrite(doc, parts, value) {
  const ops = [];
  let node = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next = childAt(node, parts[i]);
    if (next === undefined) {
      if (Array.isArray(node)) break;
      for (let j = i; j < parts.length - 1; j += 1) ops.push({ op: 'add', path: pointerOf(parts.slice(0, j + 1)), value: {} });
      return [...ops, { op: 'add', path: pointerOf(parts), value }];
    }
    node = next;
  }
  return [{ op: hasPath(doc, parts) ? 'replace' : 'add', path: pointerOf(parts), value }];
}

// A full stat_data object from an older card script becomes leaf-level operations: only what
// actually changed is written, and guarded keys are left alone rather than refusing the whole update.
function statDiff(before, after, parts, ops) {
  for (const [key, value] of Object.entries(after)) {
    if (guardedKey(key) || value === undefined || ops.length > BRIDGE_PATCH_OPS) continue;
    const path = [...parts, key];
    const has = Object.hasOwn(before, key);
    if (has && isPlainObject(before[key]) && isPlainObject(value)) statDiff(before[key], value, path, ops);
    else if (!has || JSON.stringify(before[key]) !== JSON.stringify(value)) ops.push({ op: has ? 'replace' : 'add', path: pointerOf(path), value });
  }
  return ops;
}

// Applies add / remove / replace / test to a copy. The backend's state.patch takes a whole state,
// so the reader is where a card's write is held to its paths: no root, no guarded key, nothing missing.
function applyStatPatch(base, ops) {
  const doc = jsonCopy(objOf(base));
  for (const op of ops) {
    if (!isPlainObject(op) || !PATCH_OPS.has(op.op)) return { error: '只支持 add、remove、replace、test 四种操作' };
    const parts = pointerParts(op.path);
    if (!parts || !parts.length || parts.some((part) => !part)) return { error: '路径无效，卡片也不能整体替换状态' };
    const where = parts.join('.');
    if (parts.some(guardedKey)) return { error: `「${where}」是只读或隐藏字段` };
    if (op.op !== 'remove' && op.value === undefined) return { error: `「${where}」缺少要写入的值` };
    let parent = doc;
    for (const key of parts.slice(0, -1)) {
      parent = childAt(parent, key);
      if (!parent || typeof parent !== 'object') return { error: `路径「${where}」不存在` };
    }
    const key = parts.at(-1);
    let current;
    if (Array.isArray(parent)) {
      const at = op.op === 'add' && key === '-' ? parent.length
        : op.op === 'add' ? arrayAt(key, parent.length + 1) : arrayAt(key, parent.length);
      if (at < 0) return { error: `「${where}」超出了列表范围` };
      current = parent[at];
      if (op.op === 'remove') parent.splice(at, 1);
      else if (op.op === 'add') parent.splice(at, 0, jsonCopy(op.value));
      else if (op.op === 'replace') parent[at] = jsonCopy(op.value);
    } else {
      const has = Object.hasOwn(parent, key);
      if (!has && op.op !== 'add') return { error: `「${where}」不存在` };
      current = parent[key];
      if (op.op === 'remove') delete parent[key];
      else if (op.op !== 'test') parent[key] = jsonCopy(op.value);
    }
    if (op.op === 'test' && JSON.stringify(current) !== JSON.stringify(op.value)) return { error: `「${where}」与卡片预期的值不同` };
  }
  return { state: doc };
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
// reader -> shell: a fixed frame (the resident assistant, a plate sized by hand) lets the card's
// document fill the shell and scroll inside it, so fixed popups and vh units get a real viewport.
const SANDBOX_FIT = 'ts-sandbox-fit';
const SANDBOX_INK = {
  dark: { ink: '#d8cfbf', bright: '#eee6d7', rule: '#554c40', stop: '#e07259' },
  light: { ink: '#2a2721', bright: '#14120e', rule: '#a2a498', stop: '#ab3d28' },
};
const SANDBOX_STOP_TEXT = '这个面板试图跳转到沙箱之外，已停止显示。可以查看源码了解它的内容。';

const richOn = (story) => story?.richDisplayEnabled === true;
const richSegments = (value) => (Array.isArray(value) && value.length ? value : null);

// v0.9, opt-in and off by default: a restricted bridge for widget plates whose story turned on both
// switches. The shell and reader each enforce the action list: the card asks its shell, the
// shell relays with the reader's token (which the card never sees), and the reader acts only after
// its own checks. Nothing on this path can send, generate or touch a lorebook.
const HELPER_RUNTIME = /* HOST_HELPER_RUNTIME */ '';
const SANDBOX_BRIDGE = 'ts-sandbox-bridge'; // shell -> reader: one whitelisted action, with the token
const SANDBOX_READY = 'ts-sandbox-ready'; // shell -> reader: the shell is up and wants the latest snapshot
const BRIDGE_SYNC = 'ts:bridge-sync'; // reader -> shell: the read-only snapshot, with the token
const BRIDGE_ACT = 'ts:bridge-act'; // card -> shell: an action request
const CARD_SYNC = 'tavern:statSync'; // shell -> card: the snapshot, never the token
const BRIDGE_ACTIONS = new Set(['setInput', 'selectGreeting', 'updateStat', 'setVar', 'review', 'rpc']);
// A helper's call to the reader (generation, persisted variables, messages, worldbooks, presets, events).
// No user activation: the reader checks each call against the story's own helper switches.
const BRIDGE_RPC_CHARS = 1024 * 1024;
const REVIEW_CHARS = 200000; // what a review panel shows in full
const BRIDGE_DOWN = ['ts:rpc-result', 'ts:call', 'ts:event', 'ts:gen-result', 'ts:vars'];
const BRIDGE_INPUT_CHARS = 4000;
const BRIDGE_VALUE_CHARS = 64 * 1024; // one action's JSON, checked in the shell and again in the reader
const BRIDGE_PATCH_OPS = 200;
const BRIDGE_BLOCKED = '安全边界禁止自动发送';
const FILL_FLASH_MS = 1600;

const bridgeOn = (story) => richOn(story) && story?.richBridgeEnabled === true;
const accessOf = (story) => (isPlainObject(story?.helperAccess) ? story.helperAccess : {});

// JSON for an inline <script>: nothing in it can close the element or open an HTML comment.
const scriptJson = (value) => JSON.stringify(value ?? null)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

// FNV-1a: enough to notice that a helper script's code changed, so its plates are rebuilt.
function textHash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}
// Exact for a double-quoted attribute value: the tokenizer only ends it at " and decodes &.
const attrText = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

function randomToken() {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// The script library as the backend will store it: folders flattened, every script in full.
export function scriptReview(items) {
  const out = [];
  const walk = (nodes, path, depth) => {
    for (const node of list(nodes)) {
      const x = objOf(node);
      if (x.type === 'folder') {
        if (depth < 4) walk(x.scripts, [...path, str(x.name)], depth + 1);
        continue;
      }
      const buttons = list(objOf(x.button).buttons).map((b) => str(objOf(b).name)).filter(Boolean);
      const data = Object.keys(objOf(x.data));
      const content = typeof x.content === 'string' ? x.content : '';
      out.push([`${x.enabled === true ? '启用' : '停用'} · ${[...path, str(x.name)].filter(Boolean).join(' / ')} · ${byteLength(content)} 字节`,
        buttons.length ? `按钮：${buttons.join('、')}` : '', data.length ? `数据键：${data.join('、')}` : '', content].filter(Boolean).join('\n'));
    }
  };
  walk(items, [], 0);
  return out.length ? out.join('\n\n') : '（清空脚本）';
}

export function sandboxPolicy(scripts, hosts = [], imageHosts = [], openHttps = false, httpsImages = false) {
  // Only bridged widgets and the resident assistant can load remote scripts.
  const net = openHttps ? " https:" : hosts.map((host) => ` https://${host}`).join('');
  const images = httpsImages && !openHttps ? " https:" : list(imageHosts).slice(0, 32).filter((host) => typeof host === 'string' && host.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host))
    .map((host) => ` https://${host}`).join('');
  return `default-src 'none'; style-src 'unsafe-inline'${net}; `
    + `script-src ${scripts}${net}; img-src data:${net}${images}; media-src data: blob:${net}; font-src data:${net}; connect-src ${net ? net.trim() : "'none'"}; `
    + "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
}

// Hostnames as the backend validated them: letters, digits, dots and hyphens, with an optional leading *.
const NET_HOST = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export function networkHosts(snapshot) {
  const access = objOf(snapshot?.helperAccess);
  return access.network === true ? list(access.networkHosts).filter((h) => typeof h === 'string' && NET_HOST.test(h)).slice(0, 32) : [];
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

// This function runs entirely in the opaque frame. Never forward card URLs to the reader.
// The browser can report both a generic load error and a policy violation for one request.
function sandboxDiagnostics() {
  const issues = new Map();
  let box;
  function show(key, message, blocked = false) {
    if (issues.has(key) ? !blocked || issues.get(key) === message : issues.size >= 6) return;
    issues.set(key, message);
    draw();
  }
  function draw() {
    if (!document.body || !issues.size) return;
    if (!box) {
      box = document.createElement('aside');
      box.setAttribute('data-ts-diagnostics', '');
      box.style.cssText = 'position:static;font:12px/1.6 system-ui;white-space:pre-line;overflow-wrap:anywhere;padding:4px';
      document.body.prepend(box);
    }
    box.textContent = [...issues.values()].join('\n');
  }
  function resource(kind, raw, blocked) {
    let url;
    try { url = new URL(raw); } catch { return; }
    if (!/^https?:$/.test(url.protocol)) return;
    const host = url.hostname.slice(0, 253);
    const why = url.protocol !== 'https:' ? '仅支持 HTTPS'
      : blocked ? (kind === '图片' ? '安全策略拦截，请核对「本故事 → 图片域名」及宿主限制'
        : '安全策略拦截，请核对酒馆助手联网权限、允许的网址及宿主限制')
      : kind === '图片' ? '加载失败，请检查链接有效期、防盗链或网络'
      : '加载失败，请检查模块地址、跨域许可或网络';
    show(kind + host, kind + ' · ' + host + ' · ' + why, blocked);
  }
  addEventListener('securitypolicyviolation', event => {
    const rule = event.effectiveDirective;
    if (rule === 'img-src') resource('图片', event.blockedURI, true);
    if (rule === 'script-src' || rule === 'script-src-elem') resource('脚本', event.blockedURI, true);
  });
  addEventListener('error', event => {
    const el = event.target;
    if (el?.tagName === 'IMG') resource('图片', el.currentSrc || el.src, false);
    if (el?.tagName === 'SCRIPT') resource('脚本', el.src, false);
  }, true);
  document.addEventListener('DOMContentLoaded', draw, { once: true });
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
// and a short note takes its place. A fixed shell leaves the card frame at the shell's own size
// (the stylesheet's 100%) and keeps reporting the content height, so turning auto back on is instant.
function sandboxRelay(token, bridge = false, fixed = false) {
  return `(function(){var t=${JSON.stringify(token)},f=document.querySelector("iframe"),loads=0,last=-1,ih=-1,fixed=${fixed ? 'true' : 'false'};`
    + `function send(h){h=Math.max(0,Math.min(${SANDBOX_MAX},Math.ceil(h)));if(h===last)return;last=h;`
    + `parent.postMessage({type:${JSON.stringify(SANDBOX_MESSAGE)},token:t,height:h},"*");}`
    + 'function fit(){if(f)f.style.height=fixed||ih<0?"":ih+"px";}'
    + 'addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d||typeof d!=="object"'
    + `||d.type!==${JSON.stringify(SANDBOX_FIT)}||d.token!==t)return;fixed=d.fixed===true;fit();if(!fixed&&ih>=0){last=-1;send(ih);}});`
    + 'function stop(){if(!f)return;f.remove();f=null;'
    + `var p=document.createElement("p");p.textContent=${JSON.stringify(SANDBOX_STOP_TEXT)};document.body.append(p);`
    + 'send(p.getBoundingClientRect().bottom);}'
    + 'addEventListener("securitypolicyviolation",function(e){if(/frame-src/i.test(e.effectiveDirective||e.violatedDirective||""))stop();});'
    + 'addEventListener("message",function(e){if(!f||e.source!==f.contentWindow)return;var d=e.data;'
    + `if(!d||typeof d!=="object"||d.type!==${JSON.stringify(SANDBOX_INNER)}||typeof d.height!=="number"||!isFinite(d.height))return;`
    + `var h=Math.max(0,Math.min(${SANDBOX_MAX},Math.ceil(d.height)));ih=h;if(!fixed)f.style.height=h+"px";send(h);});`
    + 'if(f)f.addEventListener("load",function(){loads+=1;if(loads>=2)stop();});'
    + (bridge ? sandboxBridgeRelay() : '')
    + '})();';
}

// The shell's half of the bridge, inside the relay's closure (t is the token, f the card frame).
// Down: a snapshot from the reader (source must be the parent, token must match) goes to the card
// without the token, and again once the card has loaded so the first one is never lost to a race.
// Direct writes require activation in this panel. Review requests only populate a reader-owned
// proposal. The assistant cannot click the confirmation button outside its opaque frame.
// Each payload is rebuilt from known fields; tavern:send, generate, slash commands and lorebook
// writes match nothing here and are dropped. The legacy names are the ones older card scripts post.
function sandboxBridgeRelay() {
  const j = JSON.stringify;
  return `var snap=null,acts=Object.fromEntries(${j([...BRIDGE_ACTIONS])}.map(k=>[k,1])),`
    + 'legacy={"tavern:setInput":"setInput","tavern:selectGreeting":"selectGreeting","tavern:updateStat":"updateStat","tavern:setVar":"setVar"};'
    + 'function own(o,k){return Object.prototype.hasOwnProperty.call(o,k);}'
    + 'function touched(){var u=navigator.userActivation;return !u||u.isActive===true;}'
    + `function clean(v){try{var s=JSON.stringify(v);if(typeof s!=="string"||s.length>${BRIDGE_VALUE_CHARS})return;return JSON.parse(s);}catch(e){}}`
    + 'function text(v,n){return String(v==null?"":v).slice(0,n);}'
    + `function big(v){try{var s=JSON.stringify(v);if(typeof s!=="string"||s.length>${BRIDGE_RPC_CHARS})return;return JSON.parse(s);}catch(e){}}`
    + 'function pack(a,d){var v;'
    + 'if(a==="rpc"){v=big({id:d.id,method:d.method,params:d.params,sourceRevision:d.sourceRevision});return v&&typeof v.method==="string"&&typeof v.id==="number"?v:null;}'
    + 'if(a==="review")return clean({kind:d.kind,value:d.value,request:d.request,revision:d.revision});'
    + `if(a==="setInput")return{text:text(d.text,${BRIDGE_INPUT_CHARS * 2})};`
    + 'if(a==="selectGreeting"){v=Number(d.index);return v>=0&&v<1000&&Math.floor(v)===v?{index:v}:null;}'
    + `if(a==="setVar"){v=text(d.key,256);return v?{key:v,value:text(d.value,${BRIDGE_VALUE_CHARS})}:null;}`
    + 'if(Array.isArray(d.patch)){v=clean(d.patch);return v?{patch:v}:null;}'
    + 'if(d.statData&&typeof d.statData==="object"&&!Array.isArray(d.statData)){v=clean(d.statData);return v?{statData:v}:null;}'
    + 'if(typeof d.path==="string"&&own(d,"value")){v=clean(d.value);return v===undefined?null:{path:d.path.slice(0,512),value:v};}'
    + 'return null;}'
    + `function down(){if(snap&&f&&f.contentWindow)f.contentWindow.postMessage({type:${j(CARD_SYNC)},payload:snap},"*");}`
    + 'addEventListener("message",function(e){var d=e.data,a,p;if(!d||typeof d!=="object")return;'
    + 'if(e.source===parent){if(d.token!==t||!f)return;'
    + 'if(d.type==="ts:compose")f.contentWindow.postMessage({type:d.type,payload:d.payload},"*");'
    + 'if(d.type==="ts:review-result")f.contentWindow.postMessage({type:d.type,request:d.request,error:d.error},"*");'
    + `if(${j(BRIDGE_DOWN)}.indexOf(d.type)>=0)f.contentWindow.postMessage({type:d.type,payload:d.payload},"*");`
    + `if(d.type===${j(BRIDGE_SYNC)}&&d.payload&&typeof d.payload==="object"){snap=d.payload;down();}return;}`
    + 'if(!f||e.source!==f.contentWindow)return;'
    + `if(d.type===${j(BRIDGE_ACT)}){a=d.action;d=d.payload;}else a=typeof d.type==="string"&&own(legacy,d.type)?legacy[d.type]:"";`
    + 'if(typeof a!=="string"||!own(acts,a)||!d||typeof d!=="object"||(a!=="review"&&a!=="rpc"&&!touched()))return;'
    + `p=pack(a,d);if(p)parent.postMessage({type:${j(SANDBOX_BRIDGE)},token:t,action:a,payload:p},"*");});`
    + 'if(f)f.addEventListener("load",down);'
    + `parent.postMessage({type:${j(SANDBOX_READY)},token:t},"*");`;
}

// Runs in the card frame before any helper script or card markup: TavernBridge and its TavernHelper
// alias. Reads come from a snapshot (the one baked in at build time, then each statSync); writes
// become requests to the shell. Sending and generating always answer { ok: false, blocked: true }.
// Nothing here is a boundary — the card shares this realm — the shell and the reader are.
function sandboxBridgeShim(snapshot) {
  const j = JSON.stringify;
  return '(function(parent){'
    + `var R=${j(BRIDGE_BLOCKED)},S=null,last="",hooks=[],api;`
    + 'function obj(v){return v&&typeof v==="object"&&!Array.isArray(v)?v:{};}'
    + 'function num(v,d){v=Number(v);return isFinite(v)?Math.floor(v):d;}'
    + 'function copy(v){try{return structuredClone(v);}catch(e){return JSON.parse(JSON.stringify(v));}}'
    + 'function norm(p){p=obj(p);return{statData:obj(p.statData),chatVariables:obj(p.chatVariables),'
    + 'charName:String(p.charName||""),userName:String(p.userName||""),greetingIndex:num(p.greetingIndex,0),'
    + 'greetingCount:num(p.greetingCount,1),floorIndex:num(p.floorIndex,0)};}'
    + 'function adopt(p){var n=norm(p),s=JSON.stringify(n);if(s===last)return false;last=s;S=n;return true;}'
    + `adopt(${scriptJson({ ...snapshot, messages: [] })});`
    + `function post(a,p){try{parent.postMessage({type:${j(BRIDGE_ACT)},action:a,payload:p},"*");return{ok:true,requested:true};}`
    + 'catch(e){return{ok:false,reason:String(e&&e.message||e)};}}'
    + 'function refuse(what){try{console.warn("[TavernBridge] "+what+"："+R);}catch(e){}return{ok:false,blocked:true,reason:R};}'
    + 'function topic(n){n=String(n||"");return n==="stat_sync"||n==="tavern:statSync"?"statSync":n;}'
    + 'function on(n,fn){if(topic(n)!=="statSync"||typeof fn!=="function")return function(){};hooks.push(fn);'
    + 'return function(){var i=hooks.indexOf(fn);if(i>=0)hooks.splice(i,1);};}'
    + 'function emit(){var list=hooks.slice();for(var i=0;i<list.length;i++){try{list[i](copy(S));}catch(e){try{console.error(e);}catch(_){}}}'
    + 'try{dispatchEvent(new CustomEvent("tavern:statSync",{detail:copy(S)}));}catch(e){}}'
    + 'function slash(cmd){var s=String(cmd==null?"":cmd).trim(),m=/^\\/setinput\\s+([\\s\\S]*\\S)\\s*$/i.exec(s);'
    + 'return Promise.resolve(m&&!/\\|\\s*\\//.test(m[1])?api.setInput(m[1]):refuse("triggerSlash"));}'
    + 'api=Object.freeze({'
    + 'getVariables:function(){var v=copy(S.chatVariables);v.stat_data=copy(S.statData);return v;},'
    + 'getStatData:function(){return copy(S.statData);},'
    + 'getCharData:function(){return{name:S.charName,userName:S.userName};},'
    + 'getGreetingIndex:function(){return S.greetingIndex;},'
    + 'getGreetingCount:function(){return S.greetingCount;},'
    + 'getFloorIndex:function(){return S.floorIndex;},'
    + 'on:on,eventOn:on,'
    + 'setInput:function(t){return post("setInput",{text:String(t==null?"":t)});},'
    + 'selectGreeting:function(i){return post("selectGreeting",{index:Number(i)});},'
    + 'updateStat:function(p,v){return post("updateStat",{path:String(p==null?"":p),value:v});},'
    + 'patchStat:function(ops){return post("updateStat",{patch:ops});},'
    + 'setVariable:function(k,v){if(v!==null&&typeof v==="object"){try{v=JSON.stringify(v);}catch(e){v=String(v);}}'
    + 'return post("setVar",{key:String(k==null?"":k),value:String(v==null?"":v)});},'
    + 'send:function(){return refuse("send");},'
    + 'generate:function(){return refuse("generate");},'
    + 'triggerSlash:slash});'
    + 'try{Object.defineProperty(window,"TavernBridge",{value:api,enumerable:true});}catch(e){}'
    + 'window.TavernHelper=api;'
    + 'if(typeof window.getVariables!=="function")window.getVariables=api.getVariables;'
    + 'if(typeof window.eventOn!=="function")window.eventOn=api.on;'
    + 'if(typeof window.triggerSlash!=="function")window.triggerSlash=slash;'
    + 'addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data;'
    + `if(!d||typeof d!=="object"||d.type!==${j(CARD_SYNC)}||!d.payload||typeof d.payload!=="object")return;if(adopt(d.payload))emit();});`
    + '})(window.parent);';
}

// One helper script, in its own element so a syntax error costs only itself, and inside try/catch
// plus an async wrapper so a thrown error or a rejected top-level await never stops the card.
// "</script" and "<!--" are the only sequences that can end or derail a script element; inside
// strings, templates, regexes and comments the escaped forms mean the same characters.
// Tavern Helper scripts are ES modules; here they run inside an async function, where a static import is a
// syntax error. Each top-level import of an absolute https URL becomes the same binding from await import().
// Whether the URL loads depends on the story's network switch (and on the page hosting the reader).
export function dynamicImports(code) {
  if (!/\bimport\b/.test(code)) return code;
  // Mask literals like the AGY inline stage. The offsets still refer to the original source.
  let masked;
  try { masked = stripLiteral(code, { fillChar: '_' }); } catch { return code; }
  const declaration = /import\s*(?:(?:([\w$]+)(?:\s*,)?\s*)?(?:(?:\*\s+as\s+([\w$]+)|\{([^}]*)\})\s*)?from\s*)?(['"])([^'"\r\n]*)\4[ \t]*;?/y;
  let n = 0, cursor = 0, depth = 0, result = '';
  for (const match of masked.matchAll(/(?<![\w$.])import\b|[()[\]{}]/g)) {
    if (match.index < cursor) continue;
    if (match[0] !== 'import') {
      depth += '([{'.includes(match[0]) ? 1 : -1;
      continue;
    }
    if (depth !== 0) continue;
    declaration.lastIndex = match.index;
    const m = declaration.exec(masked);
    if (!m) continue;
    const start = match.index + m[0].indexOf(m[4]) + 1;
    const href = code.slice(start, start + m[5].length);
    if (!/^https:\/\/[^'"\s\\]+$/i.test(href)) continue;
    result += code.slice(cursor, match.index);
    cursor = declaration.lastIndex;
    const load = `await import(${JSON.stringify(href)})`;
    if (!m[1] && !m[2] && !m[3]) { result += load + ';'; continue; }
    const ref = `__tsImport${n++}`;
    result += `const ${ref}=(${load});`;
    if (m[1]) result += `const ${m[1]}=${ref}.default;`;
    if (m[2]) result += `const ${m[2]}=${ref};`;
    if (m[3]?.trim()) result += `const {${m[3].trim().replace(/\s+as\s+/g, ': ')}}=${ref};`;
  }
  return result + code.slice(cursor);
}

function helperScriptTag(script, nonceAttr, index) {
  const code = dynamicImports(String(script?.content ?? '')).replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
  const label = scriptJson(str(script?.name) || str(script?.id) || '助手脚本');
  // A lexical scope keeps each script's identity across awaits and later callbacks.
  const scope = HELPER_RUNTIME ? `const {TavernHelper,getScriptId,getScriptName,getScriptInfo,replaceScriptInfo,getButtonEvent,
    eventOnButton,getScriptButtons,replaceScriptButtons,appendInexistentScriptButtons,updateScriptButtonsWith,getIframeName,
    getVariables,getAllVariables,getVariable,replaceVariables,insertVariables,insertOrAssignVariables,updateVariablesWith,deleteVariable}
    =window.__tsScope(${index});` : '';
  return `<script${nonceAttr}>(function(){var n=${label};function r(e){
    var msg=window.__tsErrorText?window.__tsErrorText(e):"脚本运行失败";
    var o=document.getElementById("ts-log");if(o)o.textContent=n+" · "+msg;else console.warn("[助手脚本] "+n,msg);}
    ${scope}
    (async function(){\n${code}\n}).call(window).catch(r);})();</script>`;
}

function helperRuntimeTag(bridge) {
  if (!HELPER_RUNTIME) return '';
  const meta = list(bridge.scripts).map(({ content, ...item }) => item);
  const source = HELPER_RUNTIME.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
  // JSON.parse also makes "__proto__" an ordinary data key.
  const args = scriptJson(JSON.stringify([bridge.snapshot, bridge.resources ?? {}, meta, Boolean(bridge.resident)]));
  return `<script>${source}\nwindow.__tsStart(...JSON.parse(${args}));</script>`;
}

// Builds the shell's srcdoc for one segment; the card document rides inside it as an escaped srcdoc.
// Card markup follows our prologue as-is: the HTML parser folds a full document's
// <!doctype>/<html>/<head> into the prologue, and a fragment lands in <body>.
// Both frames share one policy (a srcdoc frame also inherits its parent's). 'html' segments get a
// nonce-only script-src, which blocks the card's own scripts, inline handlers and javascript: URLs.
// Widgets and the resident assistant receive a bridge. Their script-src is
// 'unsafe-inline' and must stay so (CSP ignores 'unsafe-inline' once any nonce is listed), so the
// shim and helper scripts share the probe's nonce slot — a nonce on a static plate, none on a widget.
function buildSandboxDoc(rawHtml, { token, allowCardScripts, ink, bridge = null, imageHosts = [], httpsImages = false, fixed = false }) {
  const tone = ink === 'light' ? 'light' : 'dark';
  const markup = String(rawHtml ?? '').replace(/<base\b[^>]*>/gi, '');
  const nonce = allowCardScripts ? '' : randomToken();
  // Script hosts require the bridge. Image grants are independent and apply only to img-src.
  const openHttps = Boolean(allowCardScripts && bridge && bridge.snapshot?.helperAccess?.openHttps !== false);
  const hosts = allowCardScripts && bridge && !openHttps ? networkHosts(bridge.snapshot) : [];
  const compatibility = allowCardScripts && bridge?.snapshot?.helperAccess?.compatibility === true;
  const imports = bridge?.resident && (compatibility || bridge.snapshot?.helperAccess?.hostDom) ? ' data:' : '';
  const compiler = compatibility ? " 'unsafe-eval' blob:" : '';
  const policy = sandboxPolicy(allowCardScripts ? "'unsafe-inline'" + imports + compiler : `'nonce-${nonce}'`, hosts, imageHosts, openHttps, httpsImages);
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  const helpers = bridge
    ? `<script${nonceAttr}>${sandboxBridgeShim(bridge.snapshot)}</script>`
      + helperRuntimeTag(bridge)
      + list(bridge.scripts).map((script, i) => helperScriptTag(script, nonceAttr, i)).join('')
    : '';
  const card = sandboxHead(policy, tone, sandboxBase(tone))
    + `<script${nonceAttr}>${sandboxProbe()}(${sandboxDiagnostics.toString()})();</script>`
    + (bridge?.resident ? '</head><body><div id="ts-buttons"></div><output id="ts-log"></output>' : '')
    + helpers
    + markup;
  return sandboxHead(policy, tone, sandboxShellStyle(tone)) + '</head><body>'
    + `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="卡片内容" srcdoc="${attrText(card)}"></iframe>`
    + `<script${nonceAttr}>${sandboxRelay(token, Boolean(bridge), fixed)}</script></body></html>`;
}

// Recovery is a separate RPC with its own time budget. A retry must never
// dispatch a second task or attach an unrelated thread with the same title.
export async function requestDirectorSetup(invoke, mode, extra, previousThread) {
  if (mode !== 'create') return invoke('director.setup', { mode, ...extra });
  const launch = { ...extra, launchId: randomToken(), previousThread };
  try {
    const result = await invoke('director.setup', { ...launch, mode });
    if (result?.director) return result;
  } catch { /* Host can hide the underlying CLI error behind a generic failure. */ }
  for (const delay of [0, 1000, 2500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const result = await invoke('director.setup', { ...launch, mode: 'recover' });
      if (result?.director && result.director.thread !== previousThread) return result;
    } catch { break; }
  }
  throw new Error('未能确认导演会话。若已收到「导演就绪」，请点「绑定已有导演会话」粘贴链接或 ID，无需重复启动。否则请检查导演后端与模型设置。');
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
    // Older floors fetched on request, valid only for the revision they came from: { id, revision, floors }.
    earlier: null,
    stories: [],
    setup: '',
    available: null, // harness ids reported by the Host; null while unknown
    // v0.11: gemini.status for 通用设定, loaded when that tab is first drawn.
    gemini: { status: null, loading: false, error: '', nodePath: '', probe: null, copied: false },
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
    // stage8: the backend reported a stage-eight field (editors, chunked uploads, preprocessing).
    lib: {
      presets: [], lorebooks: [], personas: [], activePersonaId: '', regexScripts: [],
      // null and false until a backend reports them; an older one offers neither control.
      cardPersonas: null, storyCopy: false,
      paddingCorpus: [], builtinWords: null, stage8: false,
      // v0.9: null until library() reports them; an older backend never shows either section.
      externalApi: null, // { settings, hasApiKey, apiKeyMask }
      helperScripts: null, // [{ id, name, enabled, info, bytes, content: null }]
    },
    upload: null, // { scope, sent, total, committing } while a chunked upload is on its way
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
    // Stage seven background work. A send that waits on its plot plan stays in the input box
    // until start() succeeds; a failed or stopped plan only forgets the intent.
    autoSend: null, // { storyId, input } a send waiting for its QRF plan
    qrfAsk: null, // { storyId, input } a plan being written: the action it is for
    qrfFor: new Map(), // story id -> { input, hash } the action the pending plan was made for
    qrfOpen: false, // the plan slip in the dock is unfolded
    bgError: null, // bg.sync failed; shown on the background bar with a way to read again
    bgBusy: false, // an automatic background start is in flight; holds the send button only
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
      ask: null, // { kind, id: story id, back, … } the one overwrite / rollback / delete question in 记忆库 or 规划与分析
      tdb: null, // { id, data, loading, error, sheet, edit, add, filter, snapshot, logOpen } 记忆库 tables
      intel: null, // { id, data, loading, error, open: Set, snapshot, logOpen } 规划与分析 archive
      tdbCfg: null, // { id, base, values } TableDB knobs being edited
      qrfCfg: null, // { id, base, values } plot planner settings being edited
      goalsCfg: null, // { id, base, values } goal mode settings being edited
      goalsEdit: null, // { id, base, values } the goals themselves being edited
      // Stage eight. One editor form of each kind at a time; each keeps its draft until saved or cancelled.
      filterCfg: null, // { id, base, values } 注音过滤 settings being edited
      padCfg: null, // { id, base, values } 前置校准语料 settings being edited
      trial: null, // { id, text, result } the 注音 trial box
      vars: null, // { id, edit: { key, text, base }, add: { key, value }, filter } chat variables
      card: null, // { id, open, loading, error, base, values } the card and its greetings
      cardBook: null, // { id, open, loading, error, data } the card's own lorebook
      loreForm: null, // { scope: 'book' | 'card', bookId, uid, base, values, keep } an entry being written
      bookNew: null, // { name } a lorebook being created
      regexForm: null, // { id, base, values, keep } a global regex being written
      promptForm: null, // { presetId, identifier, marker, base, values, keep } a preset prompt being written
      // v0.9. extCfg is a syncDraft of the shared external API settings; ext holds what is never saved as-is.
      extCfg: null, // { id: 'global', base, values } 外部 API settings being edited
      ext: null, // { open, key, models, testing, test } the key being typed and the last model list
      helpers: null, // { items, loading, error, form } 全局助手脚本 with their code, read on demand
    },
  };

  let disposed = false;
  let pollTimer = 0;
  let slowShown = false; // the Gemini long-wait hint was in the last render
  let polling = false;
  let inflight = null;
  let nudgedAt = 0;
  let copyTimer = 0;
  let libTimer = 0;
  let reqSeq = 0;
  let appliedSeq = 0;
  let bodyKey = '';
  let pendingScroll = null;
  let settling = null; // A short placeholder can grow past the bottom after its first height report.
  let focusNext = null;
  let revealFocus = false;
  let deskScrollReset = false;
  let quietRevision = null; // { id, from, to }: revisions added only by saving writer choices
  let bgTimer = 0; // bg.sync while a background job runs
  let bgPolling = false;
  let upkeepTimer = 0; // the gentle start of table upkeep or archive analysis after a floor lands
  let followTimer = 0; // the planned send, waiting for a user action to finish
  let upkeepChain = null; // story id whose automatic upkeep may still continue with RUBY
  let completedNote = null; // bg.sync's report for the view being applied
  let endingJob = null; // key of a job the reader is stopping or discarding; they report it themselves
  let tdbSeq = 0;
  let intelSeq = 0;
  let cardSeq = 0;
  let cardBookSeq = 0;
  const sandboxFrames = new Map(); // token -> iframe in the current manuscript
  const sandboxHeights = new Map(); // plate key -> last reported height, so rebuilds keep their layout
  // v0.9 bridge. Only widgets and the resident assistant with both switches on are listed here.
  const bridgeFrames = new Map(); // token -> { storyId, floorIndex }
  const snapshots = new WeakMap(); // view -> { base, key }: the read-only snapshot every bridged plate shares
  const helperKeys = new WeakMap(); // view -> signature of its activeHelperScripts
  let bridgeSent = ''; // the snapshot key the bridged plates already hold
  let bridgeBusy = false; // a card's state or variable write is on its way
  let ledgerSlot = null; // the state ledger's place in the manuscript, redrawn alone on a quiet revision
  let ledgerRev = '';
  let fillTimer = 0;
  let helperSeq = 0;

  const root = h('div', { class: 'ts-root', lang: 'zh-CN' });
  const header = h('header', { class: 'ts-head' });
  const scroller = h('main', { class: 'ts-scroll', tabindex: '0', 'aria-label': '故事正文', 'data-focus': 'manuscript' });
  const dock = h('footer', { class: 'ts-dock' });
  // The dock's height is the reader's to set: a grip on its top edge, kept per browser like the reading width.
  const dockBody = h('div', { class: 'ts-dock-body' });
  const dockGrip = h('div', {
    class: 'ts-dock-grip', role: 'separator', 'aria-orientation': 'horizontal', tabindex: '0',
    'aria-label': '底部栏高度', title: '拖动调整底部栏高度，双击恢复自动',
    'aria-description': '上下方向键调整高度，按住 Shift 调得更快，Esc 恢复自动高度',
    onpointerdown: (event) => startDockDrag(event), onkeydown: (event) => dockKey(event),
    ondblclick: () => setDockHeight(null),
  });
  const sheet = h('section', { class: 'ts-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `ts-sheet-${uid}` });
  const deskHead = h('div', { class: 'ts-desk-head' });
  const deskTabs = h('div', { class: 'ts-tabs', role: 'tablist', 'aria-label': '设定分页', onkeydown: onTabKey, onscroll: () => markTabEdges() });
  const deskBody = h('div', { class: 'ts-desk-body', role: 'tabpanel', id: `ts-panel-${uid}` });
  const deskStatus = h('div', { class: 'ts-desk-status', 'aria-live': 'polite' });
  const deskLayer = h('div', { class: 'ts-desk-layer' },
    h('div', { class: 'ts-scrim', onclick: () => closeDesk() }),
    h('section', { class: 'ts-desk', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `ts-desk-title-${uid}` },
      deskHead, deskTabs, deskBody, deskStatus));
  const live = h('div', { class: 'ts-sr', 'aria-live': 'polite' });
  sheet.hidden = true;
  deskLayer.hidden = true;
  const helperPanel = h('details', { class: 'ts-helper-panel', hidden: true });
  const helperTitle = h('summary', {});
  const helperActions = h('div', {});
  const helperReview = h('div', {});
  // The assistant's frame has a stage of its own: a height the reader drags in the panel, a window that
  // floats over the reader, or the whole reader at once, so a script's page, floating buttons and popups
  // are not squeezed into a strip. Only CSS moves the stage: the frame never leaves the DOM, because a
  // moved iframe reloads and would lose the scripts' state, grants and channel.
  const helperStage = h('div', { class: 'ts-helper-stage' });
  const helperBarLabel = h('span', { class: 'ts-helper-bar-label' });
  const helperBarButtons = h('span', { class: 'ts-helper-bar-buttons' });
  const helperBar = h('div', {
    class: 'ts-helper-bar', tabindex: '0', 'aria-label': '酒馆助手窗口',
    'aria-description': '浮动时可拖动这一栏移动窗口，或用方向键移动，按住 Shift 移得更快',
    onpointerdown: (event) => {
      if (helperMode !== 'float' || event.target?.closest?.('button')) return;
      gripDrag(helperBar, event, (dx, dy) => setHelperFloat({ ...helperDragFrom, x: helperDragFrom.x + dx, y: helperDragFrom.y + dy }, false),
        () => setHelperFloat(helperFloat), () => { helperDragFrom = { ...floatBox() }; });
    },
    onkeydown: (event) => {
      if (helperMode !== 'float' || event.target !== helperBar) return;
      const step = event.shiftKey ? 64 : 16, box = floatBox();
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
      if (!move) return;
      event.preventDefault();
      setHelperFloat({ ...box, x: box.x + move[0], y: box.y + move[1] });
    },
  }, helperBarLabel, helperBarButtons);
  const helperCorner = h('div', {
    class: 'ts-helper-corner ts-frame-grip', role: 'separator', tabindex: '0',
    'aria-label': '酒馆助手窗口大小', title: '拖动调整窗口大小，双击恢复默认大小',
    'aria-description': '方向键调整宽度和高度，按住 Shift 调得更快',
    onpointerdown: (event) => gripDrag(helperCorner, event,
      (dx, dy) => setHelperFloat({ ...helperDragFrom, w: helperDragFrom.w + dx, h: helperDragFrom.h + dy }, false),
      () => setHelperFloat(helperFloat), () => { helperDragFrom = { ...floatBox() }; }),
    onkeydown: (event) => {
      const step = event.shiftKey ? 64 : 16, box = floatBox();
      const grow = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
      if (!grow) return;
      event.preventDefault();
      event.stopPropagation();
      setHelperFloat({ ...box, w: box.w + grow[0], h: box.h + grow[1] });
    },
    ondblclick: () => setHelperFloat(null),
  });
  const helperGrip = h('div', {
    class: 'ts-helper-grip ts-frame-grip', role: 'separator', 'aria-orientation': 'horizontal', tabindex: '0',
    'aria-label': '酒馆助手高度', title: '拖动调整助手高度，双击恢复默认',
    'aria-description': '上下方向键调整高度，按住 Shift 调得更快，Esc 恢复默认高度',
    onpointerdown: (event) => gripDrag(helperGrip, event, (dx, dy) => setHelperHeight(helperDragStart + dy, false),
      () => setHelperHeight(helperHeight), () => { helperDragStart = helperStage.getBoundingClientRect().height; }),
    onkeydown: (event) => {
      const next = gripStep(event, helperStage.getBoundingClientRect().height, HELPER_MIN, helperLimit());
      if (next === undefined) return;
      setHelperHeight(next);
      announce(next === null ? '酒馆助手恢复默认高度' : `酒馆助手高度 ${helperHeight} 像素`);
    },
    ondblclick: () => setHelperHeight(null),
  });
  helperPanel.append(helperTitle, helperActions, helperReview, helperStage, helperGrip);
  // A closed panel hides everything inside it, the stage too, so closing it brings the assistant home.
  helperPanel.addEventListener('toggle', () => { if (!helperPanel.open && helperMode !== 'dock') setHelperMode('dock'); });
  let helperHeight = null, helperMode = 'dock', helperDragStart = 0, helperFloat = null, helperDragFrom = null;
  let resident = null, proposal = null;
  // Helper calls into the reader: the resident's answers to the reader's own calls, globals it shared,
  // generation requests waiting for their job, and the persisted variable scopes plates start from.
  const helperCalls = new Map();
  const helperGlobals = new Set();
  const helperGens = new Map();
  let helperCallSeq = 0;
  let passive = null; // Variable-only loader when there are no resident scripts.
  let helperQueue = Promise.resolve();
  const confirmations = [];
  let confirming = false;
  function pumpConfirmations() {
    if (confirming || !confirmations.length) return;
    const item = confirmations.shift();
    win.clearTimeout(item.timer);
    confirming = true;
    const done = () => { confirming = false; pumpConfirmations(); };
    try {
      if (!item.slot || !currentHelper(item.slot) || item.revision !== state.story.revision) throw Error('助手已关闭或周目已更新。');
      if (item.deadline <= Date.now()) throw Error('修改已过期。');
      item.run(item.deadline).finally(done).then(item.resolve, item.reject);
    } catch (error) { item.reject(error); done(); }
  }
  function confirmInOrder(slot, revision, run) {
    if (confirmations.length >= 12) return Promise.reject(Error('等待确认的修改过多。'));
    return new Promise((resolve, reject) => {
      const item = { slot, revision, run, resolve, reject, deadline: Date.now() + 110000 };
      confirmations.push(item);
      item.timer = win.setTimeout(() => {
        const index = confirmations.indexOf(item);
        if (index >= 0) { confirmations.splice(index, 1); reject(Error('修改已过期。')); }
      }, 110000);
      pumpConfirmations();
    });
  }
  root.append(header, scroller, helperPanel, dock, sheet, deskLayer, live);
  container.replaceChildren(root);
  let reading = { ...READING_DEFAULT };
  try { reading = readingOf(JSON.parse(win.localStorage?.getItem(READING_KEY) ?? 'null')); } catch { /* storage may be blocked */ }
  applyReading(root, reading);

  // ---------- dock height: auto (capped by the stylesheet) until the reader drags the grip

  let dockHeight = null;
  try {
    const saved = JSON.parse(win.localStorage?.getItem(DOCK_KEY) ?? 'null')?.height;
    if (Number.isFinite(saved) && saved >= DOCK_MIN) dockHeight = Math.round(saved);
  } catch { /* storage may be blocked */ }
  // The manuscript always keeps a quarter of the page, however tall the dock was saved on a bigger window.
  const dockLimit = () => {
    const total = root.clientHeight;
    return total > 0 ? Math.max(DOCK_MIN, Math.round(total * DOCK_MAX_SHARE)) : DOCK_MIN * 8;
  };
  function applyDock() {
    const px = dockHeight === null ? null : Math.min(Math.max(dockHeight, DOCK_MIN), dockLimit());
    if (px === null) root.style.removeProperty('--ts-dock-row');
    else root.style.setProperty('--ts-dock-row', `${px}px`);
    dock.classList.toggle('is-sized', px !== null);
    dockGrip.setAttribute('aria-valuemin', String(DOCK_MIN));
    dockGrip.setAttribute('aria-valuemax', String(dockLimit()));
    // Auto height has no number worth a forced layout on every render; the text says what it is.
    if (px === null) dockGrip.removeAttribute('aria-valuenow');
    else dockGrip.setAttribute('aria-valuenow', String(px));
    dockGrip.setAttribute('aria-valuetext', px === null ? '自动高度' : `${px} 像素`);
  }
  // A dock too short for what it holds shows its end: the input and the send button, not the writer row.
  function keepDockEnd() {
    if (dockBody.scrollHeight > dockBody.clientHeight + 1) dockBody.scrollTop = dockBody.scrollHeight;
  }
  function setDockHeight(px, persist = true) {
    dockHeight = px === null ? null : Math.round(Math.min(Math.max(px, DOCK_MIN), dockLimit()));
    applyDock();
    keepDockEnd();
    if (!persist) return;
    try {
      if (dockHeight === null) win.localStorage?.removeItem(DOCK_KEY);
      else win.localStorage?.setItem(DOCK_KEY, JSON.stringify({ height: dockHeight }));
    } catch { /* storage may be blocked */ }
  }
  function startDockDrag(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = dock.getBoundingClientRect().height;
    let moved = false;
    dockGrip.setPointerCapture?.(event.pointerId);
    const move = (e) => {
      const delta = startY - e.clientY;
      // A click (or the first of a double click) leaves the height as it was.
      if (!moved && Math.abs(delta) < 3) return;
      if (!moved) dock.classList.add('is-resizing');
      moved = true;
      setDockHeight(startHeight + delta, false);
    };
    const end = () => {
      dockGrip.removeEventListener('pointermove', move);
      dockGrip.removeEventListener('pointerup', end);
      dockGrip.removeEventListener('pointercancel', end);
      dockGrip.removeEventListener('lostpointercapture', end);
      dock.classList.remove('is-resizing');
      if (moved) setDockHeight(dockHeight);
    };
    dockGrip.addEventListener('pointermove', move);
    dockGrip.addEventListener('pointerup', end);
    dockGrip.addEventListener('pointercancel', end);
    dockGrip.addEventListener('lostpointercapture', end);
  }
  function dockKey(event) {
    const step = event.shiftKey ? 64 : 16;
    const current = dock.getBoundingClientRect().height;
    let next;
    if (event.key === 'ArrowUp') next = current + step;
    else if (event.key === 'ArrowDown') next = current - step;
    else if (event.key === 'Home') next = DOCK_MIN;
    else if (event.key === 'End') next = dockLimit();
    else if (event.key === 'Escape') next = null;
    else return;
    event.preventDefault();
    event.stopPropagation();
    setDockHeight(next);
    announce(next === null ? '底部栏恢复自动高度' : `底部栏高度 ${dockHeight} 像素`);
  }
  // ---------- frame grips: the resident assistant's stage and hand-sized plates
  // While a grip is held, frames ignore the pointer (the stylesheet keys on is-frame-resizing), so a
  // drag that crosses a sandbox never loses its pointer to the card's document.

  function gripDrag(grip, event, onMove, onEnd, onStart) {
    if (event.button !== 0) return;
    event.preventDefault();
    const x0 = event.clientX, y0 = event.clientY;
    let moved = false, done = false;
    onStart?.();
    grip.setPointerCapture?.(event.pointerId);
    const move = (e) => {
      const dx = e.clientX - x0, dy = e.clientY - y0;
      // A click (or the first of a double click) leaves the size as it was.
      if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      if (!moved) root.classList.add('is-frame-resizing');
      moved = true;
      onMove(dx, dy);
    };
    const end = () => {
      if (done) return;
      done = true;
      for (const [type, fn] of listeners) grip.removeEventListener(type, fn);
      root.classList.remove('is-frame-resizing');
      if (moved) onEnd();
    };
    const listeners = [['pointermove', move], ['pointerup', end], ['pointercancel', end], ['lostpointercapture', end]];
    for (const [type, fn] of listeners) grip.addEventListener(type, fn);
  }
  // Arrow keys step a grip, Home and End go to the limits, Escape goes back to automatic (null).
  // Returns undefined for any other key.
  function gripStep(event, current, min, max, keys = ['ArrowDown', 'ArrowUp']) {
    const step = event.shiftKey ? 64 : 16;
    let next;
    if (event.key === keys[0]) next = current + step;
    else if (event.key === keys[1]) next = current - step;
    else if (event.key === 'Home') next = min;
    else if (event.key === 'End') next = max;
    else if (event.key === 'Escape') next = null;
    else return undefined;
    event.preventDefault();
    event.stopPropagation();
    return next;
  }

  try {
    const saved = JSON.parse(win.localStorage?.getItem(HELPER_KEY) ?? 'null')?.height;
    if (Number.isFinite(saved) && saved >= HELPER_MIN) helperHeight = Math.round(saved);
  } catch { /* storage may be blocked */ }
  // The manuscript keeps a fifth of the page however tall the stage was saved on a bigger window.
  const helperLimit = () => {
    const total = root.clientHeight;
    return total > 0 ? Math.max(HELPER_MIN, Math.round(total * HELPER_MAX_SHARE)) : HELPER_MIN * 12;
  };
  function applyHelperHeight() {
    const px = helperHeight === null ? null : Math.min(Math.max(helperHeight, HELPER_MIN), helperLimit());
    if (px === null) helperStage.style.removeProperty('--ts-helper-h');
    else helperStage.style.setProperty('--ts-helper-h', `${px}px`);
    helperGrip.setAttribute('aria-valuetext', px === null ? '默认高度' : `${px} 像素`);
  }
  function setHelperHeight(px, persist = true) {
    helperHeight = px === null ? null : Math.round(Math.min(Math.max(px, HELPER_MIN), helperLimit()));
    applyHelperHeight();
    if (!persist) return;
    try {
      if (helperHeight === null) win.localStorage?.removeItem(HELPER_KEY);
      else win.localStorage?.setItem(HELPER_KEY, JSON.stringify({ height: helperHeight }));
    } catch { /* storage may be blocked */ }
  }
  // dock: in the panel. float: a window over the reader, moved by its bar and sized by its corner, kept
  // per browser. full: the whole reader. Floating and covering last for this sitting only; a proposal
  // waiting for confirmation ends covering, because its buttons sit in the panel the stage would cover.
  function setHelperMode(mode) {
    const want = mode === 'float' || mode === 'full' ? mode : 'dock';
    helperMode = want !== 'dock' && !helperPanel.hidden && resident?.frame ? want : 'dock';
    if (helperMode !== 'dock') helperPanel.open = true;
    helperPanel.classList.toggle('is-full', helperMode === 'full');
    helperPanel.classList.toggle('is-float', helperMode === 'float');
    if (helperMode === 'float') applyHelperFloat();
    else for (const name of ['left', 'top', 'width', 'height']) helperStage.style.removeProperty(name);
    helperBarLabel.textContent = helperMode === 'full' ? '酒馆助手 · 铺满阅读器' : '酒馆助手 · 浮动窗口';
    helperBar.setAttribute('title', helperMode === 'float' ? '拖动这一栏移动窗口' : '');
    const button = (text, next) => h('button', { type: 'button', class: 'ts-mini', text, onclick: () => setHelperMode(next) });
    helperBarButtons.replaceChildren(
      helperMode === 'full' ? button('改成浮动窗口', 'float') : button('铺满', 'full'),
      button('收回面板', 'dock'));
  }
  try {
    const saved = JSON.parse(win.localStorage?.getItem(HELPER_FLOAT_KEY) ?? 'null');
    if (saved && [saved.x, saved.y, saved.w, saved.h].every(Number.isFinite)) helperFloat = { x: saved.x, y: saved.y, w: saved.w, h: saved.h };
  } catch { /* storage may be blocked */ }
  // The window always keeps its bar inside the reader, so it can be dragged back however small the reader got.
  function floatBox(box = helperFloat) {
    const width = root.clientWidth > 0 ? root.clientWidth : 1200, height = root.clientHeight > 0 ? root.clientHeight : 800;
    const top = header.offsetHeight || 0;
    const base = box ?? (() => {
      const w = Math.min(560, width - 24), h = Math.min(Math.max(HELPER_MIN, Math.round(height * 0.7)), height - top - 24);
      return { x: width - w - 12, y: top + 8, w, h };
    })();
    const w = Math.round(Math.min(Math.max(base.w, Math.min(HELPER_FLOAT_MIN_W, width)), width));
    const h = Math.round(Math.min(Math.max(base.h, Math.min(HELPER_MIN, height)), height));
    const x = Math.round(Math.min(Math.max(base.x, 0), Math.max(0, width - w)));
    const y = Math.round(Math.min(Math.max(base.y, 0), Math.max(0, height - 36)));
    return { x, y, w, h };
  }
  function applyHelperFloat() {
    if (helperMode !== 'float') return;
    const box = floatBox();
    helperStage.style.setProperty('left', `${box.x}px`);
    helperStage.style.setProperty('top', `${box.y}px`);
    helperStage.style.setProperty('width', `${box.w}px`);
    helperStage.style.setProperty('height', `${box.h}px`);
    helperCorner.setAttribute('aria-valuetext', `${box.w} × ${box.h} 像素`);
  }
  function setHelperFloat(box, persist = true) {
    helperFloat = box === null ? null : floatBox(box);
    applyHelperFloat();
    if (!persist) return;
    try {
      if (helperFloat === null) win.localStorage?.removeItem(HELPER_FLOAT_KEY);
      else win.localStorage?.setItem(HELPER_FLOAT_KEY, JSON.stringify(helperFloat));
    } catch { /* storage may be blocked */ }
  }
  // A reader made smaller pulls the window back inside it.
  win.addEventListener('resize', () => applyHelperFloat());
  applyHelperHeight();

  // A plate sized by hand keeps that size for every plate of the same card with the same title and kind,
  // in this browser, until the reader double-clicks its grip. Anything else stays automatic.
  let plateSizes = null;
  function plateSizesNow() {
    if (plateSizes) return plateSizes;
    plateSizes = new Map();
    try {
      const saved = JSON.parse(win.localStorage?.getItem(PLATE_KEY) ?? 'null');
      if (Array.isArray(saved)) {
        for (const entry of saved.slice(-PLATE_KEEP)) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'string' || entry[0].length > 400) continue;
          const size = plateSizeOf(entry[1]);
          if (size) plateSizes.set(entry[0], size);
        }
      }
    } catch { /* storage may be blocked */ }
    return plateSizes;
  }
  function plateSizeOf(value) {
    if (!value || typeof value !== 'object') return null;
    const height = Number.isFinite(value.height) ? Math.round(Math.min(Math.max(value.height, PLATE_MIN_H), SANDBOX_MAX)) : null;
    if (height === null) return null;
    const width = Number.isFinite(value.width) && value.width >= PLATE_MIN_W ? Math.round(value.width) : null;
    return { height, width };
  }
  function rememberPlate(id, size) {
    const sizes = plateSizesNow();
    sizes.delete(id);
    if (size) sizes.set(id, size);
    while (sizes.size > PLATE_KEEP) sizes.delete(sizes.keys().next().value);
    try { win.localStorage?.setItem(PLATE_KEY, JSON.stringify([...sizes])); } catch { /* storage may be blocked */ }
  }

  // ---------- full screen: the browser's own where it has one, otherwise the reader covers the screen.
  // iPhone Safari cannot put an element in full screen, and a phone browser shows the web client's
  // sidebar inside its own chrome; there the reader turns into a fixed layer over the whole viewport.

  let immersive = false;
  const nativeFull = () => (doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null) === root;
  const isFullscreen = () => immersive || nativeFull();
  function fitImmersive() {
    if (!immersive) return;
    // The visual viewport shrinks under the on-screen keyboard; follow it so the input stays above it.
    const vv = win.visualViewport;
    root.style.setProperty('--ts-vv-h', `${Math.round(vv?.height ?? win.innerHeight)}px`);
    root.style.setProperty('--ts-vv-w', `${Math.round(vv?.width ?? win.innerWidth)}px`);
    root.style.setProperty('--ts-vv-top', `${Math.round(vv?.offsetTop ?? 0)}px`);
    root.style.setProperty('--ts-vv-left', `${Math.round(vv?.offsetLeft ?? 0)}px`);
    // An ancestor with a transform (a sliding drawer) becomes the fixed layer's frame: measure and undo it.
    root.style.setProperty('--ts-fix-x', '0px');
    root.style.setProperty('--ts-fix-y', '0px');
    const box = root.getBoundingClientRect();
    const dx = Math.round(box.left - (vv?.offsetLeft ?? 0));
    const dy = Math.round(box.top - (vv?.offsetTop ?? 0));
    if (dx) root.style.setProperty('--ts-fix-x', `${-dx}px`);
    if (dy) root.style.setProperty('--ts-fix-y', `${-dy}px`);
  }
  function setImmersive(on) {
    if (immersive === on) return;
    immersive = on;
    root.classList.toggle('is-immersive', on);
    if (on) {
      win.visualViewport?.addEventListener('resize', fitImmersive);
      win.visualViewport?.addEventListener('scroll', fitImmersive);
      win.addEventListener('resize', fitImmersive);
      fitImmersive();
    } else {
      win.visualViewport?.removeEventListener('resize', fitImmersive);
      win.visualViewport?.removeEventListener('scroll', fitImmersive);
      win.removeEventListener('resize', fitImmersive);
      for (const name of ['--ts-vv-h', '--ts-vv-w', '--ts-vv-top', '--ts-vv-left', '--ts-fix-x', '--ts-fix-y'])
        root.style.removeProperty(name);
    }
  }
  async function toggleFullscreen() {
    if (nativeFull()) {
      try { await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.()); } catch { /* already left */ }
    } else if (immersive) {
      setImmersive(false);
    } else {
      const request = root.requestFullscreen ?? root.webkitRequestFullscreen;
      let native = false;
      if (request && (doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled)) {
        try { await request.call(root, { navigationUI: 'hide' }); native = true; } catch { /* fall back below */ }
      }
      if (!native) {
        // In the web client's sidebar, ask the Host to widen the panel too; harmless where it already is.
        try { api.rightSidebar?.openTab?.('reader'); } catch { /* an older Host */ }
        setImmersive(true);
      }
    }
    focusNext = 'fullscreen';
    render();
    announce(isFullscreen() ? '已进入全屏阅读' : '已退出全屏');
  }
  // Esc or the system gesture can leave native full screen without the button.
  const onFullscreenChange = () => { if (!disposed) render(); };
  doc.addEventListener('fullscreenchange', onFullscreenChange);
  doc.addEventListener('webkitfullscreenchange', onFullscreenChange);

  // A smaller window brings a saved height back under the limit; a larger one lets it grow back.
  const dockObserver = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(() => {
    if (dockHeight !== null) applyDock();
    if (!dock.hidden) keepDockEnd();
    if (!disposed && pendingScroll && scroller.clientHeight) placeScroll(false, false, scroller.scrollTop);
  }) : null;
  dockObserver?.observe(root);

  let composingAction = false;
  const draftBox = h('textarea', {
    oncompositionstart: () => { composingAction = true; },
    oncompositionend: () => { composingAction = false; },
    onblur: () => { composingAction = false; },
    class: 'ts-draft', rows: '3', 'aria-label': '你的行动', 'data-focus': 'draft',
    oninput: () => {
      if (state.story) state.drafts.set(state.story.id, draftBox.value);
      const empty = !draftBox.value.trim();
      if (sendBtn) sendBtn.disabled = sendHeld(state.story) || empty;
      if (planBtn) planBtn.disabled = sendHeld(state.story) || empty;
    },
    onkeydown: (event) => {
      if (composingAction || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void send();
      }
    },
  });
  let sendBtn = null;
  let planBtn = null;
  // Sending waits for user actions, writer saves, a background job and an automatic start of one.
  const sendHeld = (story) => state.busy || state.writerSaving || state.bgBusy || held(story);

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

  // The external API is ready once 规划与分析 has it switched on with an address and a model; the Host reports the rest.
  const usable = (id) => (id === EXTERNAL_HAND ? externalReady() : !state.available || state.available.includes(id));

  const handsFor = () => HANDS;
  const offered = (story, id) => handsFor(story).some((x) => x.id === id) && usable(id);

  function defaultHand(story) {
    const preferred = story.preferredHarness;
    if (offered(story, preferred)) return preferred;
    const last = story.floors?.at(-1)?.harness;
    if (last && offered(story, last)) return last;
    const bound = THREAD_HANDS.find((x) => story.bindings?.[x.id] && usable(x.id));
    return (bound ?? handsFor(story).find((x) => usable(x.id)) ?? HANDS[0]).id;
  }

  // Only a writer picked by hand is remembered, so the story's preferred writer
  // keeps applying until the reader chooses otherwise.
  function currentHand() {
    const story = state.story;
    if (!story) return HANDS[0].id;
    if (story.pending) return story.pending.harness;
    const draft = draftOf(story);
    if (draft && typeof draft.harness === 'string' && draft.harness) return draft.harness;
    // A native subagent writes on the director's own engine; of the other engines only Gemini App and
    // the external API, which need no subagent, can still be chosen.
    const pinned = pinnedHand(story);
    const chosen = state.hands.get(story.id);
    if (chosen && offered(story, chosen) && (!pinned || chosen === pinned || isWriterOnly(chosen))) return chosen;
    const fallback = defaultHand(story);
    return pinned && !isWriterOnly(fallback) ? pinned : fallback;
  }

  // ---------- director dispatch: one shared director, a fresh writer per turn

  const directorReady = () => Boolean(state.director?.thread);
  const modelsOf = (hand) => state.models.get(hand) ?? [];

  // v0.9: a story's background jobs (TableDB upkeep, QRF plans, RUBY archives) run on the director
  // or, once the story picks it, on the shared external API, which needs no director at all.
  const usesExternal = (story) => story?.backgroundExecutor === 'external_api';
  function externalReady() {
    const s = state.lib.externalApi?.settings;
    return Boolean(s?.enabled && s.url && s.model);
  }
  const bgReady = (story) => (usesExternal(story) ? externalReady() : directorReady());
  // Why a background button is held, or null when it is not.
  const bgWait = (story, what) => (bgReady(story) ? null
    : usesExternal(story) ? `外部 API 启用并填好地址与默认模型之后才能${what}` : `酒馆导演就位之后才能${what}`);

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
  const directorHand = () => (THREAD_HANDS.some((x) => x.id === state.director?.harness) ? state.director.harness : null);
  const pinnedHand = (story) => (isSubagentMode(story) ? directorHand() : null);

  // Tiers exist only for an Antigravity director; any other engine's subagent inherits.
  function subagentTier(story) {
    if (state.director?.harness !== 'antigravity') return 'inherit';
    const tier = state.writerPicks.get(story?.id)?.tier ?? str(story?.subagentTier);
    return SUBAGENT_TIERS.some((t) => t.id === tier) ? tier : 'inherit';
  }

  const tierLabel = (tier) => SUBAGENT_TIERS.find((t) => t.id === tier)?.label ?? tier;

  // A choice made in the dock wins, then the story's saved choice, then 通用设定, then the catalog default.
  function writerPick(story, hand) {
    const local = state.writerPicks.get(story?.id)?.hands?.[hand];
    const saved = story?.writerModels?.[hand];
    // v0.9.2: a story that never chose a model for this engine uses the one set in 通用设定.
    const shared = state.lib.defaults?.writers?.[hand];
    const chosen = isPlainObject(saved) && (str(saved.model) || str(saved.thinking));
    const source = local ?? (chosen ? saved : isPlainObject(shared) ? shared : isPlainObject(saved) ? saved : null);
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

  const canDispatch = (story, hand) => (hand === EXTERNAL_HAND ? externalReady()
    : hand === GEMINI_HAND || isDirectorMode(story) ? directorReady() && usable(hand)
      : Boolean(story.bindings?.[hand]));

  // start / regenerate / preview in director mode: no thread, the director picks the session.
  function directorParams(story, hand, extra) {
    // Gemini App and the external API take only the role, in either dispatch mode.
    if (isWriterOnly(hand)) return { id: story.id, revision: story.revision, harness: hand, writerRole: writerRole(story), ...extra };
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

  // A turn's parameters: a bound thread's selection, or what the director or a fresh writer needs.
  const turnParams = (story, hand, extra) => (isDirectorMode(story) || isWriterOnly(hand)
    ? directorParams(story, hand, extra) : selection(extra));

  // What the reader hears once a turn has gone out.
  function sentText(story, hand, what) {
    if (hand === EXTERNAL_HAND) return `已交给外部 API，正在${what}`;
    if (hand === GEMINI_HAND) return `已交给酒馆导演，唤醒 Gemini App ${what}`;
    if (!isDirectorMode(story)) return `已交给 ${handName(hand)}，正在${what}`;
    return isSubagentMode(story) ? `已交给酒馆导演，由 ${handName(hand)} 原生子代理${what}` : `已交给酒馆导演，派 ${handName(hand)} ${what}`;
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
    const hand = currentHand();
    if (hand === EXTERNAL_HAND) return 'draft';
    if (isDirectorMode(story)) return directorReady() ? 'draft' : 'director-create';
    return hand === GEMINI_HAND || story?.bindings?.[hand] ? 'draft' : 'thread';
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
      helperGens.clear();
      shelf.page = 0;
      chosenRuns.clear();
      if (previous) {
        savePosition();
        state.drafts.set(previous.id, draftBox.value);
      }
      draftBox.value = state.drafts.get(view.id) ?? '';
      state.confirmUndo = false;
      state.preview = null;
      state.syncError = null;
      state.threadDraft = '';
      pendingScroll = storedPosition(view) ?? 'bottom';
      remember(view.id);
      // Background intents belong to the story they started on; the action stays in its draft.
      state.bgError = null;
      if (state.autoSend?.storyId !== view.id) state.autoSend = null;
      if (state.qrfAsk?.storyId !== view.id) state.qrfAsk = null;
      state.desk.ask = null;
      // An entry of the previous card's own lorebook is not this story's to save.
      if (state.desk.loreForm?.scope === 'card') state.desk.loreForm = null;
      win.clearTimeout(upkeepTimer);
      win.clearTimeout(followTimer);
      upkeepTimer = 0;
      followTimer = 0;
      upkeepChain = null;
    }
    const lastJob = previous?.id === view.id ? jobOf(previous) : null;
    state.story = view;
    if (!view.pending) state.syncError = null;
    if (!jobOf(view)) state.bgError = null;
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
    scheduleBgPoll();
    if (lastJob && jobOf(view)?.key !== lastJob.key) jobEnded(lastJob, view, completedNote, previous);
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
    if (Array.isArray(result.stories) && 'setup' in result) {
      lib.versionWarning = versionWarning(result.versions);
      lib.cardLibrary = Boolean(result.versions?.runtime);
      lib.cardReplacement = result.cardReplacement === true;
      lib.branchReplay = result.branchReplay === true;
      // An older backend ignores `copy` and would start a blank playthrough, so it must say it can.
      lib.storyCopy = result.storyCopy === true;
      lib.cardPersonas = null;
    }
    if (isPlainObject(result.cardPersonas)) lib.cardPersonas = result.cardPersonas;
    if (Array.isArray(result.presets)) lib.presets = result.presets;
    if (Array.isArray(result.lorebooks)) lib.lorebooks = result.lorebooks;
    if (Array.isArray(result.personas)) lib.personas = result.personas;
    if (typeof result.activePersonaId === 'string') lib.activePersonaId = result.activePersonaId;
    if (Array.isArray(result.regexScripts)) lib.regexScripts = result.regexScripts;
    // Stage eight: only library() carries these; a workshop response leaves them alone.
    if (Array.isArray(result.paddingCorpus)) {
      lib.paddingCorpus = result.paddingCorpus.filter(isPlainObject)
        .map((c) => ({ id: str(c.id), title: str(c.title) || str(c.id) })).filter((c) => c.id);
      lib.stage8 = true;
    }
    if (Number.isFinite(result.builtinSensitiveWordCount)) {
      lib.builtinWords = Math.max(0, Math.floor(result.builtinSensitiveWordCount));
      lib.stage8 = true;
    }
    // v0.9: also only from library(); externalApi.* and helper.* answers are adopted where they are made.
    if (isPlainObject(result.externalApi)) lib.externalApi = externalApiOf(result.externalApi);
    if (isPlainObject(result.imageGen)) lib.imageGen = result.imageGen;
    if (isPlainObject(result.defaults)) {
      lib.defaults = result.defaults;
      if (isPlainObject(result.defaults.director)) applyDirector({ defaultDirector: result.defaults.director });
    }
    if (Array.isArray(result.helperScripts)) lib.helperScripts = helperRows(result.helperScripts).map((row) => ({ ...row, content: null }));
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
      // The built-in model only fits the built-in engine; another engine may start on its own default.
      const harness = str(config.harness) || DEFAULT_DIRECTOR.harness;
      const builtIn = harness === DEFAULT_DIRECTOR.harness;
      state.defaultDirector = {
        harness,
        model: str(config.model) || (builtIn ? DEFAULT_DIRECTOR.model : ''),
        thinking: str(config.thinking) || (builtIn ? DEFAULT_DIRECTOR.thinking : ''),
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
  async function act(fn, { refresh = false, scope = 'main', savingPermissions = false } = {}) {
    if (state.busy || disposed) return;
    const keep = activeElement()?.getAttribute('data-focus') ?? null;
    state.busy = true;
    setNotice(scope, null);
    // The desk already makes the reader inert. Rebuilding a plate here would issue
    // another request with the old policy just as its permission is being revoked.
    if (savingPermissions && state.desk.open) renderDesk();
    else render();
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
        || draftKey(draftOf(view)) !== draftKey(draftOf(before))
        // Nothing in the view changes while Gemini writes, so its long-wait hint is a render of its own.
        || geminiSlow(view.pending) !== slowShown;
      slowShown = geminiSlow(view.pending);
      if (!view.pending && !atReaderEnd()) {
        await restorePages(view, seq, visibleFloor());
        if (disposed || state.story?.id !== before.id) return;
      }
      if (applyView(view, seq) && !view.pending) {
        const last = view.floors?.at(-1);
        const draft = draftOf(view);
        if (draft && draftKey(draft) !== draftKey(draftOf(before))) {
          if (atReaderEnd()) pendingScroll = 'bottom';
          announce(`${handName(draft.harness)} 的回复没能直接写进剧情，已经存成草稿，请在正文末尾处理。`);
        } else if (isRedraft(before.pending) && last && candidateTotal(last) > candidateTotal(before.floors?.at(-1))) {
          if (atReaderEnd()) pendingScroll = 'bottom';
          announce(`第 ${last.index} 楼的新候选写好了，现在显示第 ${candidateAt(last) + 1} / ${candidateTotal(last)} 稿`);
        } else if (lastIndex(view) > lastIndex(before)) {
          if (atReaderEnd()) pendingScroll = reading.replyStart && !last?.userOnly ? 'reply' : 'bottom';
          announce(`第 ${lastIndex(view)} 楼写好了`);
          // A new floor may leave tables or archive tasks due: start them quietly, a moment later.
          armUpkeep(view.id);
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

  // ---------- polling a background job (table upkeep, plot planning, archive analysis)

  // The same pace as a turn: 2.5 s, gentler while the director waits for an approval.
  function scheduleBgPoll(delay) {
    win.clearTimeout(bgTimer);
    bgTimer = 0;
    const job = jobOf(state.story);
    // An unconfirmed stop is not read again: bg.sync refuses it, and the bar offers 重试停止 / 放弃.
    if (disposed || !job || job.stopping || state.bgError) return;
    const wait = delay ?? (isAsking(job) ? ASK_POLL_MS : POLL_MS);
    bgTimer = win.setTimeout(readBackground, doc.hidden ? wait * 3 : wait);
  }

  async function readBackground() {
    bgTimer = 0;
    const before = state.story;
    const job = jobOf(before);
    if (disposed || !job || bgPolling) return;
    if (state.busy) return scheduleBgPoll();
    bgPolling = true;
    let changed = false;
    try {
      const { view: result, seq } = await call('bg.sync', { id: before.id });
      if (disposed || state.story?.id !== before.id) return;
      const view = viewIn(result);
      if (view?.id !== before.id) throw new Error('没有收到后台任务的状态。可以重新读取，或停止这个任务。');
      const next = jobOf(view);
      changed = view.revision !== before.revision || (next?.key ?? null) !== job.key
        || (next?.stage ?? null) !== (job.stage ?? null)
        || (next?.blockedReason ?? null) !== (job.blockedReason ?? null)
        || (next?.writerThread ?? null) !== (job.writerThread ?? null)
        || Boolean(next?.stopping) !== Boolean(job.stopping)
        || (planOf(view)?.createdAt ?? null) !== (planOf(before)?.createdAt ?? null);
      completedNote = isPlainObject(result?.completed) ? result.completed : null;
      applyView(view, seq);
    } catch (error) {
      if (disposed || state.story?.id !== before.id) return;
      const released = job.kind === 'qrf_plan' && goalsOn(before)
        && await planReleased(before.id, job.key, errorText(error));
      if (disposed || state.story?.id !== before.id) return;
      if (!released) {
        state.bgError = errorText(error);
        announce(state.bgError);
      }
      changed = true;
    } finally {
      completedNote = null;
      bgPolling = false;
    }
    if (changed) render();
    scheduleBgPoll();
  }

  // Goal mode: a failed plan usually lets its job go. Reading the story tells whether it did, so the
  // reader can offer to write without a plan instead of asking to read again.
  async function planReleased(id, key, reason) {
    try {
      const { view: result, seq } = await call('get', { id });
      const view = viewIn(result);
      if (disposed || state.story?.id !== id || view?.id !== id || jobOf(view)?.key === key) return false;
      completedNote = { kind: 'qrf_plan', ok: false, error: reason };
      applyView(view, seq);
      return true;
    } catch {
      return false;
    }
  }

  function retryBackground() {
    state.bgError = null;
    render();
    void readBackground();
  }

  // Called from applyView once a job is gone; it only sets state, the caller renders.
  // A stop or discard from this reader reports itself; anything else is reported here.
  function jobEnded(job, view, completed, before) {
    const id = view.id;
    const auto = state.autoSend?.storyId === id ? state.autoSend : null;
    const ask = state.qrfAsk?.storyId === id ? state.qrfAsk : null;
    const ours = endingJob === job.key;
    const failed = completed?.ok === false || Boolean(str(completed?.error));
    let text = '';
    let tone = 'info';
    if (job.kind === 'helper_gen') {
      helperGenEnded(job, view, completed);
      if (!ours && (completed?.ok === false || str(completed?.error))) {
        tone = 'error';
        text = `酒馆助手的生成没有完成：${str(completed?.error) || '请在执行日志里查看原因。'}`;
      }
    } else if (job.kind === 'qrf_plan') {
      state.qrfAsk = null;
      const plan = planOf(view);
      // A plan written by this job, whether bg.sync or another read noticed the end first.
      const fresh = plan && (completed?.kind === 'qrf_plan' || planOf(before)?.createdAt !== plan.createdAt
        || Number(plan.createdAt) >= Number(job.startedAt) - 1000);
      if (fresh && !failed) {
        const source = auto ?? ask;
        if (source) state.qrfFor.set(id, { input: source.input, hash: str(plan.inputHash) });
        const codes = planCodes(plan);
        text = `已生成本轮剧情细纲${codes.length ? `，召回 ${codes.length} 条纪要` : ''}。${auto ? '正在交给导演续写。' : ''}`;
        if (auto) queuePlannedSend(id, auto.input);
      } else {
        if (auto) state.autoSend = null;
        if (!ours) {
          tone = failed || (auto && !job.stopping) ? 'error' : 'info';
          const why = str(completed?.error) || str(completed?.summary);
          const keep = !auto ? '' : directNext(view) ? `你的行动还留在输入框里。${GOALS_RETRY}`
            : '你的行动还留在输入框里，可以重新发送，或在「规划与分析」里关闭 QRF 后直接续写。';
          text = job.stopping && !completed ? `已停止剧情细纲规划。${keep}` : `剧情细纲没有生成${why ? `：${why}` : '。'}${keep}`;
        }
      }
    } else if (!ours) {
      const name = jobInfo(job).name;
      const summary = str(completed?.summary);
      if (!completed) {
        // Noticed by another read, without bg.sync's report: say only what is certain.
        text = job.stopping ? `已停止${name}。`
          : `${name}已结束，结果可以在「${job.kind === 'ruby_analyze' ? '规划与分析' : '记忆库'}」的执行日志里查看。`;
      } else if (failed) {
        tone = 'error';
        text = `${name}没有完成：${str(completed?.error) || summary || '请在执行日志里查看原因。'}`;
      } else if (job.kind === 'table_fill') {
        const ops = Number(completed?.appliedOps);
        text = Number.isFinite(ops) ? (ops > 0 ? `表格数据库已更新 ${ops} 项。` : '表格数据库已检查完毕，这次没有需要改动的内容。')
          : summary || '表格数据库已更新。';
      } else if (job.kind === 'ruby_analyze') {
        const cleaned = intOf(completed?.sanitizedCount, 0);
        const what = summary.replace(/^已更新/, '');
        text = `RUBY 周期档案已更新${what ? `：${what}` : '。'}${cleaned ? `过滤了 ${cleaned} 处不合规内容。` : ''}`;
      } else {
        text = summary || `${name}已结束。`;
      }
    }
    if (text) {
      state.notice = { tone, text };
      announce(text);
      if (state.desk.open && (state.desk.tab === 'memory' || state.desk.tab === 'intel')) state.desk.notice = { tone, text };
    }
    // Open detail tabs read again; a closed one reads afresh when it is next opened.
    if (job.kind === 'table_fill' || job.kind === 'qrf_plan') reloadSoon('tdb');
    if (job.kind === 'ruby_analyze') reloadSoon('intel');
    // Automatic upkeep runs one job at a time: tables first, then any archive task due.
    if (upkeepChain === id && job.kind === 'table_fill' && !failed && !ours) armUpkeep(id, { only: 'ruby' });
    else if (upkeepChain === id) upkeepChain = null;
  }

  function reloadSoon(which) {
    win.setTimeout(() => {
      if (disposed || !state.desk.open) return;
      if (which === 'tdb' && state.desk.tab === 'memory') loadTdb();
      else if (which === 'intel' && state.desk.tab === 'intel') loadIntel();
    }, 0);
  }

  // ---------- automatic upkeep after a floor lands: never a notice, never in the way

  function upkeepDue(story, only) {
    if (!story || held(story) || !bgReady(story) || state.view !== 'reader') return null;
    const due = dueOf(story);
    if (only !== 'ruby' && tdbConfigOf(story).enabled && due.tableDbDue === true) return 'table';
    const ruby = rubySettingsOf(story);
    if (ruby.enabled && ruby.autoTrigger && intOf(due.rubyDueCount, 0) > 0) return 'ruby';
    return null;
  }

  function armUpkeep(storyId, { only = null, retried = false, waits = 0 } = {}) {
    win.clearTimeout(upkeepTimer);
    upkeepTimer = win.setTimeout(() => {
      upkeepTimer = 0;
      void runUpkeep(storyId, { only, retried, waits });
    }, UPKEEP_DELAY_MS);
  }

  async function runUpkeep(storyId, { only, retried, waits }) {
    const story = state.story;
    if (disposed || story?.id !== storyId) { upkeepChain = null; return; }
    // The reader is in the middle of something: try again shortly, a few times at most.
    if (state.busy || state.writerSaving || bgPolling) {
      if (waits < 4) armUpkeep(storyId, { only, retried, waits: waits + 1 });
      return;
    }
    const kind = upkeepDue(story, only);
    if (!kind) { upkeepChain = null; return; }
    upkeepChain = storyId;
    state.bgBusy = true;
    let again = null;
    try {
      const { view: result, seq } = kind === 'table'
        ? await call('tabledb.fillStart', { id: story.id, revision: story.revision, mode: 'due' })
        : await call('analyzer.runStart', { id: story.id, revision: story.revision });
      if (disposed || state.story?.id !== storyId) return;
      const view = viewIn(result);
      if (view) applyView(view, seq);
      // Nothing to fill after all: the archive may still be due.
      if (result?.skipped && kind === 'table') again = { only: 'ruby' };
      else if (result?.skipped) upkeepChain = null;
    } catch {
      // Most likely the director is still finishing the floor: one quiet retry, then let it be.
      if (!retried) again = { only, retried: true };
      else upkeepChain = null;
    } finally {
      state.bgBusy = false;
      if (!disposed) render();
    }
    if (again && !disposed) armUpkeep(storyId, again);
  }

  function onVisibility() {
    if (doc.hidden) return;
    if (state.story?.pending && !state.syncError) schedulePoll(200);
    if (jobOf(state.story) && !state.bgError) scheduleBgPoll(200);
  }
  doc.addEventListener('visibilitychange', onVisibility);

  // The approval happens in the writer's own session; coming back to this window or panel
  // re-reads at once rather than waiting out the slow approval interval.
  function onReturn() {
    const pending = state.story?.pending;
    const job = jobOf(state.story);
    const turn = !polling && !state.syncError && isAsking(pending);
    const background = !bgPolling && !state.bgError && isAsking(job);
    if (disposed || doc.hidden || (!turn && !background)) return;
    const now = Date.now();
    if (now - nudgedAt < 2000) return;
    nudgedAt = now;
    if (turn) schedulePoll(200);
    if (background) scheduleBgPoll(200);
  }
  win.addEventListener('focus', onReturn);
  root.addEventListener('pointerenter', onReturn);

  // A sandboxed plate may say its own content height and, on a bridged plate only, ask for the
  // snapshot or one whitelisted action. The token finds the frame, the source must be that exact
  // frame's window, and every other message is dropped.
  function onSandboxMessage(event) {
    if (event.origin !== 'null') return;
    const data = event.data;
    if (!data || typeof data !== 'object' || typeof data.token !== 'string') return;
    const frame = sandboxFrames.get(data.token);
    if (!frame || event.source !== frame.contentWindow) return;
    if (data.type === SANDBOX_BRIDGE || data.type === SANDBOX_READY) {
      onBridgeMessage(data, frame);
      return;
    }
    if (data.type !== SANDBOX_MESSAGE || typeof data.height !== 'number' || !Number.isFinite(data.height)) return;
    const px = Math.round(Math.min(SANDBOX_MAX, Math.max(SANDBOX_MIN, data.height)));
    // The resident assistant and a plate sized by hand keep the size the reader chose. A plate
    // still remembers its content height for the moment its grip is reset.
    if (frame.getAttribute('data-fit') === 'fixed') {
      const key = frame.getAttribute('data-sandbox');
      if (key) sandboxHeights.set(key, px);
      // Not sized by hand, the assistant's stage follows its content up to a modest cap (the stylesheet's).
      if (frame === resident?.frame) helperStage.style.setProperty('--ts-helper-auto', `${px}px`);
      return;
    }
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
    if (settling && scroller.contains(settling.node) && Math.abs(settling.top - scroller.scrollTop) < 2) {
      alignReader(settling.node, settling.offset);
    } else {
      settling = null;
      if (atEnd) scroller.scrollTop = scroller.scrollHeight;
    }
  }
  win.addEventListener('message', onSandboxMessage);

  // ---------- v0.9: the restricted bridge, on the reader's side

  // The assistant lives outside the replaceable manuscript. A late chunk can never
  // attach to a different story, script set or grant.
  function stopAssistant() {
    (resident ?? passive)?.abortTransfer?.();
    passive = null;
    for (const item of confirmations.splice(0)) { win.clearTimeout(item.timer); item.reject(Error('助手已关闭。')); }
    proposal?.finish('助手已关闭。');
    for (const [id, waiting] of helperCalls) if (waiting.token === resident?.token) { helperCalls.delete(id); waiting.reject('助手已关闭。'); }
    if (resident) {
      sandboxFrames.delete(resident.token);
      forgetFrame(resident.token);
    }
    resident = null;
    setHelperMode('dock');
    helperStage.replaceChildren();
    helperStage.style.removeProperty('--ts-helper-auto');
    helperActions.replaceChildren();
    helperPanel.hidden = true;
  }

  function variableKey(story) {
    return JSON.stringify([story.id, story.cardId, story.helperKey, story.helperScriptSummary?.enabledCount,
      story.helperAccess, story.imageHosts, story.presetId, story.personaId]);
  }

  function floorVariables(story) {
    const owner = resident ?? passive;
    if (!bridgeOn(story) || story !== state.story) return null;
    const variables = owner?.key === assistantKey(story) && owner.variables;
    if (!variables && !story.helperCharacter) return null;
    return { ...variables, ...(story.helperCharacter && { character: story.helperCharacter.value }),
      jsonKeys: list(story.helperJsonKeys) };
  }

  function floorVersions() {
    const owner = resident ?? passive;
    const versions = owner?.key === assistantKey(state.story) && owner.versions;
    if (!versions && !state.story?.helperCharacter) return;
    // A freshly rendered plate receives the value and version from the same view.
    // Never rebase the resident's snapshot or another frame's queued draft.
    const copy = new Map([...(versions || [])].filter(([key]) => /^(global$|character$|script:|extension:)/.test(key)));
    if (state.story.helperCharacter) copy.set('character', state.story.helperCharacter.version);
    return copy;
  }

  function sendFloorVariables(token, slot) {
    const story = state.story;
    if (!story || slot.resident || !slot.loaded || slot.variableKey !== variableKey(story)) return;
    const vars = floorVariables(story);
    if (!vars) return;
    const versions = floorVersions();
    if (!slot.versions) slot.versions = versions;
    else if (versions) for (const [key, value] of versions)
      if (!slot.versions.has(key)) slot.versions.set(key, value);
    const send = (key, value) => postFrame(sandboxFrames.get(token), token, 'ts:vars', { key, value });
    if (vars.global) send('global', vars.global);
    // Replaying the initial value cancels a widget's debounced startup write.
    if (vars.character && (!slot.initialCharacter || slot.initialCharacter !== versions?.get('character')))
      send('character', vars.character);
    for (const name of ['message', 'script', 'extension'])
      for (const [id, value] of Object.entries(objOf(vars[name]))) send(name + ':' + id, value);
  }

  function assistantKey(story) {
    return JSON.stringify([variableKey(story), story.helperMessageKey,
      story.player, story.name, story.lorebookIds, story.embeddedLorebook?.enabled]);
  }

  function syncAssistant() {
    const story = state.story;
    if (proposal && !proposal.saving && (proposal.revision !== story?.revision ||
        !sandboxFrames.has(proposal.token))) proposal.finish('周目已更新。');
    const away = state.view !== 'reader';
    if (!story || state.loading || (away && !(accessOf(story).keepAlive && resident?.storyId === story.id)) ||
        !bridgeOn(story) || !story.helperKey) {
      if (resident || passive) stopAssistant();
      return;
    }
    if (!story.helperScriptSummary?.enabledCount) {
      if (resident) stopAssistant();
      if (passive?.key !== assistantKey(story) || (!passive.variables && passive.revision !== story.revision)) {
        const slot = passive = { key: assistantKey(story), revision: story.revision, expanded: false };
        if (story.helperMessageKey === null) slot.variables = story.helperCharacter ? { character: story.helperCharacter.value } : {};
        else void loadAssistant(slot, story).catch(() => { if (passive === slot) passive = null; });
      }
      return;
    }
    // Kept alive while another view is open: out of sight, scripts and timers still running.
    helperPanel.hidden = away;
    if (away) {
      if (resident?.key !== assistantKey(story)) stopAssistant();
      return;
    }
    if (resident?.key !== assistantKey(story)) {
      helperPanel.open = false;
      startAssistant(accessOf(story).compatibility === true);
    } else if (!resident.frame && resident.revision !== story.revision) startAssistant(resident.expanded);
  }

  function startAssistant(expanded) {
    stopAssistant();
    const story = state.story;
    const slot = resident = { token: randomToken(), key: assistantKey(story), expanded, revision: story.revision, storyId: story.id };
    helperPanel.hidden = false;
    helperTitle.textContent = '酒馆助手 · 正在加载…';
    helperActions.append(
      h('button', { type: 'button', class: 'ts-mini', text: expanded ? (accessOf(story).compatibility ? '本次停用资源并重载' : '撤销资源授权并重载') : '允许读取当前资源并重载',
        onclick: () => startAssistant(!expanded) }),
      h('button', { type: 'button', class: 'ts-mini', text: '重新加载', onclick: () => startAssistant(expanded) }),
      h('button', { type: 'button', class: 'ts-mini', text: '弹出窗口', title: '把助手变成浮在阅读器上的窗口，可拖动、调大小，随时收回',
        onclick: () => { if (resident === slot) setHelperMode('float'); } }),
      h('button', { type: 'button', class: 'ts-mini', text: '铺满阅读器', title: '让助手占满整个阅读器，脚本的弹窗和悬浮按钮有足够空间',
        onclick: () => { if (resident === slot) setHelperMode('full'); } }),
      h('button', { type: 'button', class: 'ts-mini', text: '用助手预览当前输入', onclick: () => {
        if (!slot.frame || proposal || resident !== slot || held(state.story) || state.busy) return;
        if (!draftBox.isConnected) return bridgeRefused('请先在书房启用输入框，再预览草稿。');
        slot.input = draftBox.value;
        slot.frame.contentWindow?.postMessage({ type: 'ts:compose', token: slot.token, payload: slot.input }, '*');
      } }),
      h('p', { class: 'ts-hint', text: '预览会把输入框内容交给脚本，不会发送。仅本次打开的周目。授权后，启用的脚本可读取当前预设、角色、人设、正则和世界书。重载会清空脚本临时数据。' }));
    void loadAssistant(slot, story).catch(error => {
      if (resident === slot) helperTitle.textContent = '酒馆助手 · 加载失败 · ' + errorText(error);
    });
  }

  async function loadAssistant(slot, story) {
    let bytes, digest, transferId, offset = 0;
    const request = { id: story.id, revision: story.revision, key: story.helperKey, expanded: slot.expanded };
    const abort = () => {
      delete slot.abortTransfer;
      if (transferId) void Promise.resolve().then(() => invoke('helper.chunk',
        { ...request, offset: 0, transferId, digest, abort: true })).catch(() => {});
    };
    try {
      do {
        const part = await invoke('helper.chunk', { ...request, offset, ...(digest ? { digest, transferId } : {}) });
        if (!offset) {
          transferId = part?.transferId;
          digest = part?.digest;
          slot.abortTransfer = abort;
        }
        if (disposed || (resident ?? passive) !== slot || !bridgeOn(state.story) ||
            state.story.revision !== slot.revision || assistantKey(state.story) !== slot.key) return;
        if (part?.offset !== offset || !Number.isSafeInteger(part.total) || part.total < 1 || part.total > 16 * 1024 * 1024 ||
            !part.digest || (bytes && (part.total !== bytes.length || part.digest !== digest))) throw Error('助手资源过大或分片不一致。');
        if (offset && transferId !== part.transferId) throw Error('助手传输已变更。');
        bytes ??= new Uint8Array(part.total);
        const chunk = atob(part.data);
        if (!chunk.length || chunk.length > 192 * 1024 || offset + chunk.length > bytes.length) throw Error('助手分片损坏。');
        for (let i = 0; i < chunk.length; i++) bytes[offset++] = chunk.charCodeAt(i);
      } while (offset < bytes.length);
      delete slot.abortTransfer;
    } finally { slot.abortTransfer?.(); }
    const { scripts, versions, ...resources } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (scripts.length !== story.helperScriptSummary.enabledCount) throw Error('助手清单已更新。');
    if (versions) slot.versions = new Map(Object.entries(versions));
    slot.presetName = resources.preset?.name;
    const variables = objOf(resources.variables);
    // No resident scripts. Keep global, script and extension scopes out of the plates.
    slot.variables = slot === passive ? { message: variables.message,
      ...(story.helperCharacter && { character: variables.character }) } : variables;
    for (const update of slot.pendingVariables ?? []) update(slot.variables);
    delete slot.pendingVariables;
    for (const [token, plate] of bridgeFrames) sendFloorVariables(token, plate);
    if (slot === passive) return;
    helperGlobals.clear();
    const { token } = slot, floorIndex = lastIndex(state.story);
    const snapshot = { ...bridgeBase(state.story).base, floorIndex };
    // The assistant is a page, not a plate: its document fills the stage and scrolls there, so the
    // scripts' fixed buttons and popups are laid out against the stage rather than their own content.
    const frame = h('iframe', { class: 'ts-sandbox-frame', title: '酒馆助手脚本', sandbox: 'allow-scripts',
      referrerpolicy: 'no-referrer', 'data-fit': 'fixed', srcdoc: buildSandboxDoc('', { token, allowCardScripts: true, ink: root.dataset.ink,
        imageHosts: state.story.imageHosts, bridge: { snapshot, scripts, resources, resident: true }, fixed: true }) });
    slot.sent = bridgeBase(state.story).key;
    slot.frame = frame;
    sandboxFrames.set(token, frame);
    Object.assign(slot, { floorIndex, resident: true });
    bridgeFrames.set(token, slot);
    helperStage.replaceChildren(helperBar, frame, helperCorner);
    helperTitle.textContent = '酒馆助手 · 已载入 ' + scripts.length + ' 条脚本' + (slot.expanded ? ' · 已授权' : '');
  }

  // A review is a proposal, never a call-through. The reader owns the exact method,
  // the affected floor, the revision and both confirmation buttons.
  function reviewRequest({ token, payload }, frame, story) {
    const { request, revision } = payload;
    const reply = error => frame.contentWindow?.postMessage({ type: 'ts:review-result', token, request, error }, '*');
    if (!Number.isSafeInteger(request) || resident?.token !== token) return reply('请从常驻助手面板提交修改。');
    if (byteLength(JSON.stringify(payload)) > BRIDGE_VALUE_CHARS) return reply('修改超过 64 KiB。');
    void confirmInOrder(resident, revision, deadline => new Promise(resolve => {
      showReview(payload, state.story, deadline, error => { resolve(); reply(error); });
    })).catch(error => reply(errorText(error)));
  }

  function showReview({ kind, value, revision }, story, deadline, reply) {
    const token = resident.token;
    if (proposal || held(story) || state.busy || bridgeBusy || revision !== story.revision) return reply('周目忙碌或已更新。');
    let title, method, extra, preview;
    if (kind === 'input' && typeof value === 'string' && value.trim() && value.length <= BRIDGE_INPUT_CHARS &&
        resident.input !== undefined && resident.input === draftBox.value) {
      title = '替换输入框内容（不会发送）';
      preview = value;
      delete resident.input;
    } else if (kind === 'message' && typeof value === 'string' && value.trim() && story.floors.length) {
      const floor = story.floors.at(-1);
      if (floor.userOnly) return reply('最后一楼只有玩家消息，没有可替换的正文。');
      title = '替换最后一楼正文';
      method = 'floor.edit';
      extra = { floorIndex: floor.index, input: floor.input ?? '', text: value };
      preview = value;
    } else if (kind === 'chat' && isPlainObject(value)) {
      const entries = Object.entries(value).filter(([key]) => !guardedKey(key));
      if (entries.some(([key]) => varKeyProblem(key) || key !== key.trim())) return reply('变量名无效。');
      const variables = Object.fromEntries(entries.filter(([key]) => key !== 'stat_data'));
      title = '替换聊天变量（未列出的普通变量将被删除）';
      method = 'helper.store';
      extra = { scope: 'chat', value: variables, reviewed: true };
      preview = JSON.stringify(variables, null, 2);
    } else if (kind === 'state' && isPlainObject(value)) {
      const ops = statDiff(objOf(story.state), value, [], []);
      if (ops.length > BRIDGE_PATCH_OPS || state.stateEdit) return reply('请先结束编辑或减少修改项。');
      const result = applyStatPatch(story.state, ops);
      if (result.error) return reply(result.error);
      if (!ops.length) return reply();
      title = '合并最新状态';
      method = 'state.patch';
      extra = { state: result.state };
      preview = JSON.stringify(ops, null, 2);
    } else return reply('不支持此修改。');
    const originalInput = draftBox.value;
    const item = proposal = { revision, token, saving: false, finish(error) {
      if (proposal !== item) return;
      win.clearTimeout(item.timer);
      proposal = null;
      helperReview.replaceChildren();
      helperTitle.textContent = item.previous;
      reply(error);
    }, previous: helperTitle.textContent };
    item.timer = win.setTimeout(() => item.finish('修改已过期。'), deadline - Date.now());
    helperTitle.textContent = '酒馆助手 · 待确认 · ' + title;
    if (helperMode === 'full') setHelperMode('dock');
    helperReview.replaceChildren(h('strong', { text: title }), h('pre', { text: preview }),
      h('button', { type: 'button', class: 'ts-mini', text: '拒绝修改', onclick: () => {
        if (!item.saving) item.finish('已拒绝修改。');
      } }),
      h('button', { type: 'button', class: 'ts-mini', text: kind === 'input' ? '采用建议' : '确认写入', onclick: async () => {
        if (proposal !== item || item.saving) return;
        if (Date.now() >= deadline) return item.finish('修改已过期。');
        const now = state.story;
        if (!bridgeOn(now) || now.id !== story.id || now.revision !== revision || held(now) ||
            state.busy || bridgeBusy || state.stateEdit || resident?.token !== token) return item.finish('周目已更新或正在编辑。');
        if (kind === 'input') {
          if (originalInput !== draftBox.value || state.autoSend) return item.finish('输入已改变。');
          bridgeInput(now, { text: preview });
          return item.finish();
        }
        item.saving = true;
        win.clearTimeout(item.timer);
        const saved = await bridgeWrite(now, method, extra, '已保存助手修改。');
        item.finish(saved ? undefined : '修改未保存。');
      } }));
  }

  // The snapshot every bridged plate of a view shares; each plate adds its own floor index.
  function bridgeBase(story) {
    let hit = snapshots.get(story);
    if (!hit) {
      const floors = list(story.floors);
      const count = floors.reduce((n, floor) => n + (floor.input && !floor.userOnly ? 2 : 1), 0);
      let id = (story.helperMessageCount ?? count + 1) - count;
      const messages = [{ message_id: 0, role: 'assistant', name: story.name, message: story.opening,
        floor: 0, swipe: greetingAt(story) }];
      for (const f of floors) {
        const hidden = f.hidden === true && { hidden: true };
        if (f.input || f.userOnly) messages.push({ message_id: id++, role: 'user', name: floorPlayer(story, f), message: f.input, floor: f.index, ...hidden });
        if (!f.userOnly) messages.push({ message_id: id++, role: 'assistant', name: story.name,
          message: f.displayText ?? f.text, floor: f.index, swipe: candidateAt(f), swipeCount: candidateTotal(f), ...hidden });
      }
      const base = {
        messages, storyId: story.id, cardId: story.cardId, personaId: story.personaId, revision: story.revision,
        generating: Boolean(story.pending), generationMode: isRedraft(story.pending) ? 'swipe' : 'normal', version: READER_VERSION, presetName: story.helperPresetName ?? '',
        statData: isPlainObject(story.state) ? story.state : {},
        chatVariables: objOf(story.chatVariables),
        charName: str(story.name),
        userName: str(story.player),
        greetingIndex: greetingAt(story),
        greetingCount: greetingTotal(story),
        helperAccess: objOf(story.helperAccess),
        jsonKeys: list(story.helperJsonKeys),
      };
      hit = { base, key: JSON.stringify(base) };
      snapshots.set(story, hit);
    }
    return hit;
  }

  const activeHelpers = (story) => list(story?.activeHelperScripts)
    .filter((s) => isPlainObject(s) && typeof s.content === 'string' && s.content.trim());

  // Plates are rebuilt when a helper script is switched, edited or reordered, never on a timer.
  function helperSignature(story) {
    let key = helperKeys.get(story);
    if (key === undefined) {
      key = activeHelpers(story).map((s) => `${str(s.source)}:${str(s.id)}:${s.content.length}:${textHash(s.content)}`).join('|');
      helperKeys.set(story, key);
    }
    return key;
  }

  function postSnapshot(frame, token, story, slot) {
    try {
      frame.contentWindow?.postMessage({
        type: BRIDGE_SYNC, token, payload: { ...bridgeBase(story).base, floorIndex: slot.floorIndex },
      }, '*');
    } catch { /* the frame is on its way out */ }
  }

  // After each render: plates built in it already hold the snapshot; plates kept from before get
  // the new one, so a state or variable change reaches them without redrawing a single frame.
  function syncBridges(rebuilt) {
    const story = state.story;
    if (!story || state.view !== 'reader' || !bridgeOn(story) || !bridgeFrames.size) {
      bridgeSent = '';
      return;
    }
    const key = bridgeBase(story).key;
    if (resident?.frame && key !== resident.sent) {
      resident.sent = key;
      postSnapshot(resident.frame, resident.token, story, { floorIndex: lastIndex(story) });
    }
    if (rebuilt || key === bridgeSent) {
      bridgeSent = key;
      return;
    }
    bridgeSent = key;
    for (const [token, slot] of bridgeFrames) {
      const frame = sandboxFrames.get(token);
      if (!slot.resident && frame && slot.storyId === story.id) postSnapshot(frame, token, story, slot);
    }
  }

  // The shell already checked the action list and rebuilt its payload; the reader checks
  // again, against the story as it is now, and acts only through paths a reader could take by hand.
  function onBridgeMessage(data, frame) {
    const slot = bridgeFrames.get(data.token);
    const story = state.story;
    if (disposed || !slot || !story || slot.storyId !== story.id || state.view !== 'reader' || !bridgeOn(story)) return;
    if (slot.resident) slot.floorIndex = lastIndex(story);
    if (data.type === SANDBOX_READY) {
      postSnapshot(frame, data.token, story, slot);
      return;
    }
    if (!BRIDGE_ACTIONS.has(data.action) || !isPlainObject(data.payload)) return;
    if (data.action === 'rpc') void helperRpc(data, frame, slot);
    else if (data.action === 'review') reviewRequest(data, frame, story);
    else if (data.action === 'setInput') bridgeInput(story, data.payload);
    else if (data.action === 'selectGreeting') bridgeGreeting(story, data.payload);
    else if (data.action === 'updateStat') bridgeStat(story, data.payload);
    else bridgeVar(story, data.payload);
  }

  // Said where the reader is looking, never silently swallowed. With a reply draft open its notices
  // are drawn inside the manuscript, so there the bridge only speaks rather than redraw every plate.
  function bridgeNote(text, tone = 'info') {
    if (!draftOf(state.story)) state.notice = { tone, text };
    announce(text);
  }

  function bridgeRefused(text) {
    bridgeNote(text, 'error');
    render();
  }

  // Fills the input box and stops there. Sending stays the reader's own click.
  function bridgeInput(story, payload) {
    const text = [...String(payload.text ?? '')].slice(0, BRIDGE_INPUT_CHARS).join('');
    if (!text.trim()) return;
    if (state.busy || state.autoSend?.storyId === story.id) {
      bridgeRefused('书房正在处理上一步，卡片建议的行动没有填入输入框。');
      return;
    }
    state.drafts.set(story.id, text);
    draftBox.value = text;
    bridgeNote('卡片已把建议行动填入输入框，请确认后再发送。');
    render();
    // Motion that answers the click: the box the text went into glows once, then settles.
    draftBox.classList.remove('is-filled');
    void draftBox.offsetWidth;
    draftBox.classList.add('is-filled');
    win.clearTimeout(fillTimer);
    fillTimer = win.setTimeout(() => draftBox.classList.remove('is-filled'), FILL_FLASH_MS);
  }

  // Only before the first floor, the same switch as the opening's own 上一版 / 下一版.
  function bridgeGreeting(story, payload) {
    const index = Number(payload.index);
    if (!Number.isInteger(index) || story.floors.length !== 0 || index < 0 || index >= greetingTotal(story)) return;
    if (index === greetingAt(story)) return;
    if (held(story) || state.busy || bridgeBusy) {
      bridgeRefused('书房正忙，卡片没能切换开场白，请稍后再点一次。');
      return;
    }
    void act(async () => {
      const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, greetingIndex: index });
      applyView(view, seq);
      info(`卡片切换到了第 ${index + 1} 版开场白。`);
    }, { refresh: true });
  }

  function bridgeIdle(story) {
    if (!held(story) && !state.busy && !bridgeBusy) return true;
    bridgeRefused('书房正忙，卡片的改动没有保存，请稍后再点一次。');
    return false;
  }

  // { path, value }, an RFC 6902 patch, or an older script's whole stat_data. Whatever the form,
  // the reader applies it to the state it is showing and the backend validates the result.
  function bridgeStat(story, payload) {
    if (!bridgeIdle(story)) return;
    if (state.stateEdit?.id === story.id) {
      bridgeRefused('你正在手动编辑状态，卡片发来的状态更新没有保存。');
      return;
    }
    const current = isPlainObject(story.state) ? story.state : {};
    let ops = null;
    if (Array.isArray(payload.patch)) ops = payload.patch;
    else if (isPlainObject(payload.statData)) ops = statDiff(current, payload.statData, [], []);
    else if (typeof payload.path === 'string' && payload.value !== undefined) {
      const parts = statPath(payload.path);
      if (parts) ops = pathWrite(current, parts, payload.value);
    }
    if (!ops || ops.length > BRIDGE_PATCH_OPS || JSON.stringify(ops).length > BRIDGE_VALUE_CHARS) {
      bridgeRefused('卡片发来的状态更新格式不对，已忽略。');
      return;
    }
    if (!ops.length) return;
    const result = applyStatPatch(current, ops);
    if (result.error) {
      bridgeRefused(`卡片的状态更新没有保存：${result.error}。`);
      return;
    }
    const json = JSON.stringify(result.state);
    if (json === JSON.stringify(current)) return;
    if (byteLength(json) > MAX_STATE_BYTES) {
      bridgeRefused('卡片更新后的状态超过 128 KiB，没有保存。');
      return;
    }
    void bridgeWrite(story, 'state.patch', { state: result.state }, '卡片已更新状态。');
  }

  function bridgeVar(story, payload) {
    const key = String(payload.key ?? '').trim();
    const value = String(payload.value ?? '');
    const problem = varKeyProblem(key);
    if (problem) {
      bridgeRefused(`卡片想写入的变量名不能用：${problem}`);
      return;
    }
    if (byteLength(value) > 16 * 1024) {
      bridgeRefused('卡片想写入的变量值超过 16 KiB，已忽略。');
      return;
    }
    if (objOf(story.chatVariables)[key] === value && !list(story.helperJsonKeys).includes(key)) return;
    if (!bridgeIdle(story)) return;
    void bridgeWrite(story, 'vars.set', { key, value }, `卡片已写入变量「${key}」。`);
  }

  // A card's write never goes through act(): busy would redraw the manuscript and every plate with
  // it. When the answer draws the same pages, the revision is recorded as quiet, like a writer
  // choice, so the plates stay and only the ledger and the snapshot follow.
  async function bridgeWrite(story, method, extra, message) {
    bridgeBusy = true;
    const base = quietRevision?.id === story.id && quietRevision.to === story.revision ? quietRevision.from : story.revision;
    const before = displayKey(story);
    try {
      const { view: result, seq } = await call(method, { ...extra, id: story.id, revision: story.revision });
      if (disposed || state.story?.id !== story.id) return;
      const view = viewIn(result);
      if (!view) return;
      const quiet = displayKey(view) === before;
      if (!applyView(view, seq)) return false;
      if (quiet) quietRevision = { id: view.id, from: base, to: view.revision };
      bridgeNote(message);
      return true;
    } catch (error) {
      if (disposed || state.story?.id !== story.id) return;
      bridgeNote(`卡片的改动没有保存：${errorText(error)}`, 'error');
      await refreshStory();
    } finally {
      bridgeBusy = false;
      if (!disposed) render();
    }
  }

  // ---------- helper calls (rpc): every call is checked against the story's own helper switches

  const SCOPE_NAMES = { chat: '聊天', message: '消息', preset: '预设' };

  function postFrame(frame, token, type, payload) {
    try { frame?.contentWindow?.postMessage({ type, token, payload }, '*'); } catch { /* the frame is on its way out */ }
  }

  function broadcastHelpers(type, payload, except) {
    for (const [token, slot] of bridgeFrames) {
      if (token !== except && slot.storyId === state.story?.id) postFrame(sandboxFrames.get(token), token, type, payload);
    }
  }

  // The reader's own call into the resident: the request hook and calls on its shared globals.
  function callResident(method, params, timeout = 4000) {
    const slot = resident;
    if (!slot?.frame) return Promise.reject(Error('常驻助手没有载入。'));
    const id = ++helperCallSeq;
    return new Promise((resolve, reject) => {
      const timer = win.setTimeout(() => { helperCalls.delete(id); reject(Error('常驻助手没有及时回应。')); }, timeout);
      helperCalls.set(id, { token: slot.token,
        resolve: (value) => { win.clearTimeout(timer); resolve(value); },
        reject: (error) => { win.clearTimeout(timer); reject(Error(error)); } });
      postFrame(slot.frame, slot.token, 'ts:call', { id, method, params });
    });
  }

  // Serialize backend writes. Recheck the caller and its captured revision inside the queue.
  function helperSerial(fn) {
    const run = helperQueue.then(fn, fn);
    helperQueue = run.catch(() => {});
    return run;
  }

  // IDs are positional in the iframe, while the archive keys variables by stable floor identity.
  function rotateVariables(owner, { begin, middle, end }) {
    // Identical text and empty variable tables can hide a positional change from statSync.
    broadcastHelpers('ts:vars', { resetMessages: true });
    const old = objOf(owner.variables.message), next = {};
    for (const [id, value] of Object.entries(old)) {
      const n = Number(id);
      const dest = n < begin || n >= end ? n : n < middle ? n + (end - middle) : n - (middle - begin);
      next[dest] = value;
    }
    owner.variables.message = next;
    for (const id of new Set([...Object.keys(old), ...Object.keys(next)])) {
      if (old[id] !== next[id]) broadcastHelpers('ts:vars', { key: 'message:' + id, value: next[id] ?? {} });
    }
  }

  function helperSave(method, extra, slot, onSaved, reviewedRevision, deadline) {
    return helperSerial(async () => {
      if (deadline !== undefined && Date.now() >= deadline) throw Error('修改已过期。');
      const story = state.story;
      if (!story || !bridgeOn(story)) throw Error('本故事没有启用酒馆助手。');
      if (slot && !currentHelper(slot)) throw Error('这个脚本属于另一个故事，改动没有保存。');
      if (held(story) || state.busy || state.stateEdit) throw Error('书房正忙，脚本的改动没有保存。');
      // Only this frame's consecutive direct variable saves preserve positional targets.
      const direct = method === 'helper.store' && !extra.reviewed && ['message','chat'].includes(extra.scope);
      const chain = direct && slot?.variableReceipts;
      const continuous = chain && chain.to === story.revision && Number.isSafeInteger(reviewedRevision) &&
        reviewedRevision >= chain.from && reviewedRevision <= chain.to;
      if (reviewedRevision !== undefined && story.revision !== reviewedRevision && !continuous)
        throw Error('周目已更新，请重新提交。');
      const base = quietRevision?.id === story.id && quietRevision.to === story.revision ? quietRevision.from : story.revision;
      const before = displayKey(story);
      bridgeBusy = true;
      try {
        // Host validates before serialization. Omit only absent helper metadata,
        // preserving message 0, actual baselines and the payload as supplied.
        const params = { ...extra, id: story.id, revision: story.revision };
        for (const key of ['scopeId', 'messageId', 'baseline']) {
          if (params[key] === undefined) delete params[key];
        }
        let { view: result, seq } = await call(method, params);
        // Older backends only returned the persona id, even when a binding changed.
        if (method === 'helper.library' && extra.op === 'persona' && result?.stored && !result.view) {
          const fresh = await call('get', { id: story.id });
          result = { ...result, view: fresh.view };
          seq = fresh.seq;
        }
        const view = viewIn(result);
        if ((view && view.id !== story.id) || (!view && (result?.view || method === 'helper.generate' ||
            (method === 'helper.library' && extra.op === 'persona')))) throw Error('助手返回的故事视图无效。');
        if (disposed || state.story?.id !== story.id || !bridgeOn(state.story) ||
            (slot && bridgeFrames.get(slot.token) !== slot)) return result;
        if (view) {
          const quiet = displayKey(view) === before;
          if (applyView(view, seq)) {
            if (direct && view.revision === story.revision + 1)
              slot.variableReceipts = { from: continuous ? chain.from : story.revision, to: view.revision };
            if (quiet) quietRevision = { id: view.id, from: base, to: view.revision };
            // Keep the requesting frame alive for the reply and subsequent append. Only
            // accept the specific binding/variable change made by this write.
            const owner = resident ?? passive;
            const rotate = method === 'helper.messages' && extra.change?.op === 'rotate';
            const expected = method === 'helper.library' && extra.op === 'chatBook'
              ? { ...story, lorebookIds: view.lorebookIds }
              : rotate || (method === 'helper.store' && extra.scope === 'message')
                ? { ...story, helperMessageKey: view.helperMessageKey } : null;
            if (expected && owner?.variables && owner.key === assistantKey(story) &&
                assistantKey(expected) === assistantKey(view) && bridgeOn(view)) {
              owner.key = assistantKey(view);
              if (rotate) rotateVariables(owner, extra.change);
            }
          } else return result;
        }
        onSaved?.(view);
        return result;
      } finally {
        bridgeBusy = false;
        if (!disposed) render();
      }
    });
  }

  // A write the story did not allow directly waits for the reader's own confirmation in the assistant panel.
  function helperConfirm(token, title, detail, deadline) {
    if (resident?.token !== token) return Promise.reject(Error('请在「酒馆助手权限」里允许脚本直接写入，或从常驻助手提交。'));
    if (proposal) return Promise.reject(Error('已有一项修改等待确认。'));
    return new Promise((resolve, reject) => {
      const item = proposal = { revision: state.story.revision, token, saving: false, previous: helperTitle.textContent,
        finish(error) {
          if (proposal !== item) return;
          win.clearTimeout(item.timer);
          proposal = null;
          helperReview.replaceChildren();
          helperTitle.textContent = item.previous;
          if (error) reject(Error(error));
          else resolve(true);
        } };
      item.timer = win.setTimeout(() => item.finish('修改已过期。'), deadline - Date.now());
      helperTitle.textContent = '酒馆助手 · 待确认 · ' + title;
      if (helperMode === 'full') setHelperMode('dock');
      helperPanel.open = true;
      helperReview.replaceChildren(h('strong', { text: title }), h('pre', { text: [...detail].slice(0, REVIEW_CHARS).join('') }),
        h('button', { type: 'button', class: 'ts-mini', text: '拒绝修改', onclick: () => item.finish('已拒绝修改。') }),
        h('button', { type: 'button', class: 'ts-mini', text: '确认写入', onclick: () => item.finish(Date.now() >= deadline ? '修改已过期。' : undefined) }));
    });
  }



  function messageTitle(change) {
    const c = objOf(change);
    if (c.op === 'rotate') return `将第 ${c.middle} 至 ${c.end - 1} 条消息移到第 ${c.begin} 条之前（整楼移动）`;
    if (c.op === 'delete') return `删除 ${list(c.ids).length} 条消息`;
    if (c.op === 'create') return `新建 ${list(c.messages).length} 条消息`;
    return `修改第 ${intOf(c.id, 0)} 条消息`;
  }

  async function helperRpc({ token, payload }, frame, slot) {
    const { id, method, params } = payload;
    if (method === 'callResult') {
      const waiting = helperCalls.get(params?.id);
      if (waiting && waiting.token === token) {
        helperCalls.delete(params.id);
        if (params.error) waiting.reject(String(params.error));
        else waiting.resolve(params.result);
      }
      return;
    }
    if (byteLength(JSON.stringify(payload)) > BRIDGE_RPC_CHARS) return;
    let result, error;
    try {
      result = await helperDo(String(method), objOf(params), token, slot, payload.sourceRevision);
    } catch (failure) {
      error = errorText(failure);
    }
    if (Number.isSafeInteger(id) && id > 0 && currentHelper(slot)) postFrame(frame, token, 'ts:rpc-result', { id, result, error });
    // Library writes do not advance a story revision. Fetch rendered EJS after the receipt.
    if (!error && method === 'store' && params?.scope === 'character' && currentHelper(slot)) {
      const story = state.story;
      try {
        const { view, seq } = await call('get', { id: story.id });
        if (!currentHelper(slot) || state.story !== story || view?.id !== story.id) return;
        if (!applyView(view, seq)) return;
        if (displayKey(view) !== displayKey(story)) bodyKey = '';
        render();
      } catch { /* The write succeeded. The next story read retries the display refresh. */ }
    }
  }

  async function helperDo(method, p, token, slot, sourceRevision) {
    const story = state.story;
    if (!slot || slot.token !== token || !currentHelper(slot)) throw Error('助手帧已失效。');
    const access = accessOf(story);
    const write = resourceWrite(slot, method, p);
    const libraryStore = method === 'store' && ['global', 'character', 'script', 'extension'].includes(p.scope);
    const review = (method === 'library' && p.op === 'scripts') || (!access.directWrite &&
      (['messages', 'worldbook', 'preset', 'library'].includes(method) || (method === 'store' && !libraryStore)));
    const revision = sourceRevision ?? story.revision;
    if (!Number.isSafeInteger(revision) || revision > story.revision) throw Error('周目已更新，请重新提交。');
    const run = deadline => performHelper(method, p, token, slot, story, access, write, revision, deadline);
    return review ? confirmInOrder(slot, revision, run) : run();
  }

  async function performHelper(method, p, token, slot, story, access, write, revision, deadline) {
    const reviewedUnless = async (token, title, detail) =>
      access.directWrite ? {} : (await helperConfirm(token, title, detail, deadline), { reviewed: true });
    switch (method) {
      case 'emit':
        if (typeof p.name === 'string' && p.name.length <= 200) broadcastHelpers('ts:event', { name: p.name, args: list(p.args) }, token);
        return true;
      case 'global':
        if (slot.resident && typeof p.name === 'string' && p.name.length <= 120) {
          helperGlobals.add(p.name);
          broadcastHelpers('ts:event', { global: p.name }, token);
        }
        return true;
      case 'globalReady':
        return !slot.resident && helperGlobals.has(p.name);
      case 'resident':
        if (slot.resident || !helperGlobals.has(p.name)) throw Error('常驻助手没有提供这个全局对象。');
        return callResident('global', { name: p.name, path: list(p.path), args: list(p.args) }, 15000);
      case 'request': {
        if (!access.requestHook && !access.generate) throw Error('本故事没有允许脚本读取请求。');
        const params = turnParams(story, currentHand(), {});
        return invoke('helper.request', { ...params, input: str(p.input) });
      }
      case 'generate': {
        if (!access.generate) throw Error('本故事没有允许脚本发起生成。');
        if (held(story) || state.busy) throw Error('书房正忙，稍后再试。');
        if (jobOf(story)) throw Error('已有后台任务在运行，稍后再试。');
        const request = str(p.request), claim = randomToken();
        let registered;
        const rememberJob = view => {
          const job = jobOf(view);
          if (job?.kind !== 'helper_gen' || job.helperRequest !== request || !currentHelper(slot))
            throw Error('生成请求已失效。');
          helperGens.set(job.key, { slot, request, claim });
          registered = job;
        };
        // Register before render so a requesting floor survives the job's start.
        const result = await helperSave('helper.generate', { messages: p.messages, request, claim }, slot, rememberJob);
        if (!registered) rememberJob(viewIn(result));
        const job = registered;
        // A newer read may already have observed completion while dispatch was awaiting its reply.
        if (jobOf(state.story)?.key !== job.key) helperGenEnded(job, state.story);
        else scheduleBgPoll(400);
        return { key: job.key };
      }
      case 'stopGenerate': {
        const job = jobOf(story);
        if (!job || job.kind !== 'helper_gen' || helperGens.get(job.key)?.slot !== slot ||
            (p.request && job.helperRequest !== p.request)) return false;
        const { view: result, seq } = await call('bg.stop', { id: story.id, key: job.key });
        const view = viewIn(result);
        if (view?.id !== story.id || state.story?.id !== story.id) return false;
        if (jobOf(view)?.key !== job.key) helperGenEnded({ ...job, stopping: true }, view);
        applyView(view, seq);
        render();
        return true;
      }
      case 'store': {
        const scope = str(p.scope);
        const library = ['global', 'character', 'script', 'extension'].includes(scope);
        if (!library && !SCOPE_NAMES[scope]) throw Error('变量作用域无效。');
        const reviewing = !library && !access.directWrite;
        if (!library && p.revision !== undefined && (!reviewing || p.revision !== story.revision)) throw Error('周目已更新，请重新提交。');
        if (scope === 'message' && !Number.isSafeInteger(p.messageId)) throw Error('消息编号无效。');
        if (reviewing && scope === 'message' && Object.hasOwn(objOf(p.value), 'stat_data'))
          throw Error('请通过「提交状态」确认 MVU 修改。');
        const target = scope === 'message' ? `消息 #${p.messageId}`
          : scope === 'preset' ? `预设「${story.helperPresetName}」` : SCOPE_NAMES[scope];
        if (reviewing) {
          const detail = JSON.stringify(p.value, null, 2);
          if (!detail || detail.length > REVIEW_CHARS) throw Error('无法完整显示变量，改动没有保存。');
          await helperConfirm(token, `替换${target}变量（未列出的普通变量将被删除）`, detail, deadline);
        }
        const extra = reviewing ? { reviewed: true } : {};
        const owner = resident ?? passive;
        const saved = await helperSave('helper.store', { scope, scopeId: p.scopeId, messageId: p.messageId, value: p.value, ...extra, baseline: write.baseline }, slot, () => {
          if ((!library && scope !== 'message') || owner !== (resident ?? passive) || bridgeFrames.get(token) !== slot) return;
          const key = scope === 'message' ? `message:${intOf(p.messageId, -1)}`
            : scope === 'script' || scope === 'extension' ? `${scope}:${str(p.scopeId)}` : scope;
          const value = { ...objOf(p.value) };
          if (scope === 'message') delete value.stat_data;
          if (!owner || owner.key !== assistantKey(state.story)) return;
          const update = vars => {
            const [name, sub] = key.split(/:(.*)/s);
            vars[name] = sub === undefined ? value : { ...objOf(vars[name]), [sub]: value };
          };
          if (owner.variables) update(owner.variables);
          else (owner.pendingVariables ??= []).push(update);
          broadcastHelpers('ts:vars', { key, value }, token);
        }, library ? undefined : revision, deadline);
        write.accept?.(saved);
        return reviewing ? { revision: viewIn(saved)?.revision ?? story.revision } : true;
      }
      case 'messages': {
        const extra = await reviewedUnless(token, messageTitle(p.change), JSON.stringify(p.change, null, 2));
        await helperSave('helper.messages', { change: p.change, ...extra }, slot, undefined, revision, deadline);
        return true;
      }
      case 'worldbook': {
        const op = str(p.op);
        const title = op === 'bind' ? '更换本故事绑定的世界书' : op === 'delete' ? `删除世界书「${str(p.name)}」`
          : `${op === 'create' ? '新建' : op === 'append' ? '追加条目到' : '改写'}世界书「${str(p.name)}」`;
        const extra = await reviewedUnless(token, title, JSON.stringify(op === 'bind' ? { primary: p.primary, additional: p.additional }
          : list(p.entries).map((e) => {
            const entry = objOf(e), strategy = objOf(entry.strategy);
            return { name: entry.name, enabled: entry.enabled, strategy: { type: strategy.type, keys: strategy.keys, keys_secondary: strategy.keys_secondary },
              position: entry.position, content: entry.content };
          }), null, 2));
        const result = await helperSave('helper.worldbook', { ...frameFields(p), ...extra, baseline: write.baseline }, slot, undefined, revision, deadline);
        write.accept?.(result);
        if (op === 'append') return { uids: list(result?.uids) };
        return true;
      }
      case 'preset': {
        const op = str(p.op);
        const title = op === 'load' ? `改用预设「${str(p.name)}」` : op === 'delete' ? `删除预设「${str(p.name)}」`
          : op === 'rename' ? `把预设「${str(p.name)}」改名为「${str(p.newName)}」`
          : `${op === 'create' ? '新建' : '改写'}预设「${str(p.name)}」`;
        const extra = await reviewedUnless(token, title, JSON.stringify(p.preset ?? { name: p.name }, null, 2));
        const result = await helperSave('helper.preset', { ...frameFields(p), ...extra, baseline: write.baseline }, slot, undefined, revision, deadline);
        write.accept?.(result);
        return true;
      }
      case 'library': {
        const op = str(p.op);
        const fields = frameFields(p);
        // Never let a frame label a deletion with a different name. Older backends
        // also matched by name even when an ID was supplied.
        const byPersonaId = op === 'persona' && p.remove === true && p.personaId !== undefined;
        if (byPersonaId) {
          if (!str(p.personaId)) throw Error('人设编号无效。');
          delete fields.name;
        }
        const titles = {
          chatBook: p.create === true ? '复用或新建并绑定本周目的聊天世界书' : p.name === null ? '解除本周目的聊天世界书' : `把「${str(p.name)}」设为本周目的聊天世界书`,
          globalBooks: '更换全局世界书', loreSettings: '修改世界书设置',
          regex: `替换${{ global: '全局', preset: '预设', character: '角色卡' }[str(p.type)] ?? ''}正则`,
          character: '修改当前角色卡', createCharacter: '导入新角色卡（会新建一个故事）',
          persona: byPersonaId ? `删除人设（编号 ${p.personaId}）` : p.remove === true ? `删除人设「${str(p.name)}」` : `保存人设「${str(p.name)}」`,
          scripts: `替换${{ global: '全局', preset: '预设', character: '角色卡' }[str(p.type)] ?? ''}助手脚本`,
          import: `导入${{ preset: '预设', worldbook: '世界书', regex: '正则', chat: '聊天记录（会新建一个周目）' }[str(p.kind)] ?? ''}`,
        };
        if (!titles[op]) throw Error('助手操作无效。');
        const detail = op === 'scripts' ? scriptReview(fields.scripts)
          : JSON.stringify(op === 'import' || op === 'createCharacter'
            ? { name: p.name, bytes: byteLength(str(p.content ?? p.json ?? p.png)),
              note: op === 'createCharacter' || p.kind === 'preset' ? '卡片或预设里自带的助手脚本不会导入。' : undefined }
            : fields, null, 2);
        // A script that rewrites the script library could widen its own reach: always the player's call,
        // and only when the whole of what it writes fits on the review panel.
        if (op === 'scripts' && [...detail].length > REVIEW_CHARS) throw Error('脚本内容太长，无法完整显示供确认，改动没有保存。');
        const extra = op === 'scripts' ? (await helperConfirm(token, titles[op], detail, deadline), { reviewed: true })
          : await reviewedUnless(token, titles[op], detail);
        const result = await helperSave('helper.library', { ...fields, ...extra, baseline: write.baseline }, slot, undefined, revision, deadline);
        write.accept?.(result);
        return { stored: true, ...(op === 'chatBook' && { created: result?.created === true }),
          ...(typeof objOf(result).name === 'string' && { name: result.name }) };
      }
      case 'chatHistory':
        if (slot !== resident || !slot.expanded) throw Error('请先在「酒馆助手权限」里允许读取当前资源。');
        return invoke('helper.chatHistory', { id: story.id, op: p.op, name: p.name, files: p.files });
      case 'ejs':
        if (slot !== resident || !slot.expanded) throw Error('请先在「酒馆助手权限」里允许读取当前资源。');
        return invoke('helper.ejs', { id: story.id, template: p.template, context: p.context ?? {},
          ...(p.checkSyntax === true && { checkSyntax: true }) });
      case 'reload':
        if (!slot.resident || resident !== slot) throw Error('只有常驻助手可以重新加载。');
        win.setTimeout(() => { if (resident === slot && currentHelper(slot)) startAssistant(slot.expanded); }, 0);
        return true;
      case 'refresh':
        render();
        return true;
      default:
        throw Error('不支持的助手调用。');
    }
  }

  function currentHelper(slot) {
    return !disposed && bridgeOn(state.story) && slot.storyId === state.story.id &&
      bridgeFrames.get(slot.token) === slot && sandboxFrames.has(slot.token) &&
      (slot.resident ? resident === slot && slot.key === assistantKey(state.story) : slot.variableKey === variableKey(state.story));
  }

  function forgetFrame(token) {
    bridgeFrames.delete(token);
    for (const [key, asked] of helperGens) if (asked.slot.token === token) helperGens.delete(key);
  }

  function helperGenEnded(job, view, completed) {
    const asked = helperGens.get(job.key);
    if (!asked) return;
    helperGens.delete(job.key);
    const { slot, request, claim } = asked;
    if (slot.storyId !== view.id || !currentHelper(slot)) return;
    const send = (text, error) => {
      if (currentHelper(slot)) postFrame(sandboxFrames.get(slot.token), slot.token, 'ts:gen-result', { request, text, error });
    };
    const failed = completed?.ok === false || Boolean(str(completed?.error));
    if (failed || job.stopping) {
      send(undefined, str(completed?.error) || (job.stopping ? '生成已停止。' : '生成没有完成。'));
      return;
    }
    invoke('helper.generateResult', { id: view.id, key: job.key, claim })
      .then((answer) => send(str(answer?.text)), (error) => send(undefined, errorText(error)));
  }

  // Before a turn is sent: the resident's hooks see the real request and may rewrite it. Any failure or a
  // slow script sends the request as it was, and says so.
  async function hookedParams(story, params, regenerate) {
    if (!accessOf(story).requestHook || !resident?.frame || !bridgeOn(story)) return params;
    try {
      const request = await invoke('helper.request', { ...params, ...(regenerate ? { regenerate: true } : {}) });
      const parts = await callResident('hookRequest', { parts: request.parts, regenerate }, 5000);
      if (!Array.isArray(parts) || !parts.length) return params;
      const same = parts.length === request.parts.length
        && parts.every((part, i) => part?.role === request.parts[i].role && part?.content === request.parts[i].content);
      return same ? params : { ...params, promptParts: parts };
    } catch (error) {
      announce('酒馆助手没有改写这次请求：' + errorText(error));
      return params;
    }
  }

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
        await restorePages(view, seq, storedPosition(view));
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
      await restorePages(view, seq, storedPosition(view));
      if (disposed || !applyView(view, seq)) return;
      state.view = 'reader';
      pendingScroll ??= storedPosition(view) ?? 'bottom';
    });
  }

  // ---------- uploads: whole when a file fits one Host message, in chunks when it does not

  // A stage-eight backend takes chunked uploads; an older one keeps its single-shot ceilings.
  const stage8Ready = () => state.lib.stage8 || isStage8(state.story);
  const uploadMax = (kind) => (stage8Ready() ? UPLOADS[kind].max : UPLOADS[kind].legacy);
  const uploadNote = (kind) => (stage8Ready()
    ? `最大 ${sizeText(UPLOADS[kind].max)}，较大的文件会自动分片上传`
    : `${sizeText(UPLOADS[kind].legacy)} 以内`);
  const willChunk = (kind, bytes) => stage8Ready() && bytes > UPLOADS[kind].direct;

  // upload.begin → upload.chunk… → upload.commit; commit answers like the import RPC itself.
  // Any failure after begin asks the backend to drop the half-received file.
  async function chunkedUpload(kind, source, params, onProgress, previewFor) {
    const binary = kind === 'card_png' || kind === 'avatar';
    const bytes = binary ? source.bytes : utf8.encode(source.text);
    let begun;
    try {
      // The backend falls back to this name for a lorebook or template, so only the name the
      // single-shot import would have sent goes with it, never the raw file name.
      begun = await invoke('upload.begin', { kind, totalBytes: bytes.length, ...(str(params.name) ? { name: str(params.name) } : {}) });
    } catch (error) {
      if (!state.lib.stage8) {
        throw new Error(`这个文件有 ${sizeText(bytes.length)}，超过单次导入的 ${sizeText(UPLOADS[kind].legacy)}；当前后端还不支持分片上传。`);
      }
      throw error;
    }
    const uploadId = str(begun?.uploadId);
    if (!uploadId) throw new Error('没有收到上传编号，请重试。');
    const asked = Math.floor(Number(begun.chunkBytes));
    const size = asked >= 16 * 1024 && asked <= UPLOAD_CHUNK ? asked : UPLOAD_CHUNK;
    try {
      const pieces = uploadPieces(bytes, size, binary);
      for (let index = 0; index < pieces.length; index += 1) {
        if (disposed) throw new Error('页面已关闭，上传已取消。');
        onProgress({ sent: index, total: pieces.length, committing: false });
        await invoke('upload.chunk', { uploadId, index, data: pieces[index]() });
      }
      onProgress({ sent: pieces.length, total: pieces.length, committing: true });
      if (previewFor) return await invoke('card.replacePreview', { uploadId, id: previewFor });
      return await invoke('upload.commit', { uploadId, ...(Object.keys(params).length ? { params } : {}) });
    } catch (error) {
      invoke('upload.abort', { uploadId }).catch(() => { /* the backend lets it expire */ });
      throw error;
    }
  }

  // One import. Answers like call(): { view, seq }, where view is the import RPC's own result.
  async function sendUpload(kind, source, { method, field, params = {}, scope = 'desk' }) {
    let seq = ++reqSeq;
    const binary = kind === 'card_png' || kind === 'avatar';
    const size = binary ? source.bytes.length : byteLength(source.text);
    if (size > uploadMax(kind)) throw new Error(`这个文件有 ${sizeText(size)}，超过 ${sizeText(uploadMax(kind))} 的上限。`);
    if (!willChunk(kind, size)) {
      return { view: await invoke(method, { ...params, [field]: binary ? toBase64(source.bytes) : source.text }), seq };
    }
    try {
      const view = await chunkedUpload(kind, source, params, (progress) => {
        // The answer reflects the story as of the commit, not as of the first chunk: a read
        // answered while the chunks were on their way must not outrank it.
        if (progress.committing) seq = ++reqSeq;
        state.upload = { scope, ...progress };
        if (!disposed) render();
      });
      return { view, seq };
    } finally {
      state.upload = null;
    }
  }

  async function pickFile(file) {
    if (!file || state.busy) return;
    state.importFile = null;
    const isPng = file.type === 'image/png' || /\.png$/i.test(file.name);
    const isJson = file.type === 'application/json' || /\.json$/i.test(file.name);
    const kind = isPng ? 'card_png' : 'card_json';
    state.notice = null;
    if (!isPng && !isJson) {
      state.notice = { tone: 'error', text: '只支持 PNG 或 JSON 格式的角色卡。' };
    } else if (file.size > uploadMax(kind)) {
      state.notice = {
        tone: 'error',
        text: isPng ? `PNG 卡片超过 ${sizeText(uploadMax(kind))}。请压缩图片，或改用 JSON 卡。`
          : `JSON 卡片超过 ${sizeText(uploadMax(kind))}，请确认选的是角色卡文件。`,
      };
    } else {
      try {
        // The PNG stays as bytes: it is encoded only when it goes out, whole or chunk by chunk.
        if (isPng) {
          state.importFile = { name: file.name, kind: 'png', bytes: new Uint8Array(await file.arrayBuffer()), size: file.size };
        } else {
          const text = await file.text();
          const data = JSON.parse(text);
          if (Array.isArray(data?.prompts) && Array.isArray(data.prompt_order) && !data.data?.name) {
            state.notice = { tone: 'error', text: '这是 SillyTavern 预设。请到「设定 → 预设 → 导入预设」中选择这个文件。' };
          } else {
            state.importFile = { name: file.name, kind: 'json', text, size: byteLength(text) };
          }
        }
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
      const params = {};
      if (personaId) {
        params.personaId = personaId;
      } else {
        const player = state.importPlayer.trim();
        if (player) params.player = player;
      }
      const png = file.kind === 'png';
      const { view: result, seq } = await sendUpload(png ? 'card_png' : 'card_json', png ? { bytes: file.bytes } : { text: file.text }, {
        method: 'create', field: png ? 'png' : 'json', params, scope: 'main',
      });
      // A chunked create answers { view, stories }; the single-shot one answers the view.
      const view = viewIn(result);
      if (!view) throw new Error('没有收到新故事，请刷新后再试。');
      adoptStories(result?.stories);
      state.importFile = null;
      state.importPlayer = '';
      applyView(view, seq);
      state.view = 'reader';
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
    if (!story || sendHeld(story) || !text || !canDispatch(story, hand)) return;
    // QRF: an action without a matching plan is planned first, then sent on its own. In goal mode
    // only while the goals are due.
    if (qrfOn(story) && !directNext(story) && !planFits(story, text)) return planFirst(story, text, true);
    return startTurn(story, hand, text);
  }

  // The input box is cleared only once start() has taken the turn.
  function startTurn(story, hand, text) {
    const floor = lastIndex(story) + 1;
    const directed = isDirectorMode(story);
    const planned = directed && planOf(story) && (!goalsOn(story) || planFits(story, text)) ? '，带着本轮细纲' : '';
    return act(async () => {
      const plain = turnParams(story, hand, { input: text });
      const params = await hookedParams(story, plain, false);
      const { view, seq } = await call('start', params);
      draftBox.value = '';
      state.drafts.delete(story.id);
      state.qrfFor.delete(story.id);
      applyView(view, seq);
      pendingScroll = 'bottom';
      announce(sentText(story, hand, `写第 ${floor} 楼${planned}`));
    }, { refresh: true });
  }

  // ---------- QRF: a plot plan written before the turn

  // Planning belongs to director-mode stories. The plan itself is written by the story's background
  // executor: the director, or the external API, which plans without a director on hand.
  const qrfOn = (story) => qrfConfigOf(story).enabled && isDirectorMode(story) && bgReady(story);

  // A plan this reader saw being made fits only its own action. One made before this page
  // opened (or in another window) is trusted: the backend matches it against the input itself.
  function planFits(story, text) {
    const plan = planOf(story);
    if (!plan) return false;
    const known = state.qrfFor.get(story.id);
    if (known && known.hash === str(plan.inputHash)) return known.input === text;
    return true;
  }

  // thenSend: the send button's path. The action stays in the box and the box stays still
  // until the plan is back and start() has taken it.
  function planFirst(story, text, thenSend) {
    if (thenSend) state.autoSend = { storyId: story.id, input: text };
    state.qrfAsk = { storyId: story.id, input: text };
    let sendNow = false;
    let refused = false;
    return act(async () => {
      try {
        const { view: result, seq } = await call('qrf.planStart', { id: story.id, revision: story.revision, input: text });
        const view = viewIn(result);
        if (view) applyView(view, seq);
        const current = state.story?.id === story.id ? state.story : null;
        if (current && jobOf(current)) {
          announce(thenSend
            ? `正在规划第 ${lastIndex(current) + 1} 楼的剧情细纲，写好后会自动交给导演续写。`
            : '正在生成本轮剧情细纲，不会自动续写。');
          return;
        }
        // Nothing went to the background: the plan is already here, or planning was skipped.
        state.qrfAsk = null;
        const plan = current ? planOf(current) : null;
        if (plan && !result?.skipped) {
          state.qrfFor.set(story.id, { input: text, hash: str(plan.inputHash) });
          if (thenSend) sendNow = true;
          else info('本轮剧情细纲已经写好，在输入框上方。');
        } else {
          state.autoSend = null;
          const reason = str(result?.reason);
          info(`这次没有生成细纲${reason ? `：${reason}` : '。'}${thenSend ? '你的行动还留在输入框里。' : ''}`);
        }
      } catch (error) {
        state.autoSend = null;
        state.qrfAsk = null;
        refused = thenSend;
        throw error;
      }
    }, { refresh: true }).then(() => {
      // The attempt is on record even when the call was refused: say what the next send does.
      if (refused && !disposed && state.story?.id === story.id && directNext(state.story) && state.notice) {
        state.notice = { ...state.notice, text: `${state.notice.text} ${GOALS_RETRY}` };
        announce(state.notice.text);
        render();
      }
      if (!sendNow || disposed) return;
      state.autoSend = null;
      const now = state.story;
      if (now?.id === story.id && !sendHeld(now) && canDispatch(now, currentHand())) return startTurn(now, currentHand(), text);
    });
  }

  function planOnly() {
    const story = state.story;
    const text = draftBox.value.trim();
    if (!story || sendHeld(story) || !qrfOn(story)) return;
    if (!text) {
      info('先写下你的行动，才能为这一轮生成细纲。');
      focusNext = 'draft';
      render();
      return;
    }
    focusNext = 'qrf-plan';
    void planFirst(story, text, false);
  }

  // The plan is back: send the very action it was planned for, once nothing else is running.
  function queuePlannedSend(storyId, input, tries = 0) {
    win.clearTimeout(followTimer);
    followTimer = win.setTimeout(() => {
      followTimer = 0;
      if (disposed || state.autoSend?.storyId !== storyId || state.autoSend.input !== input) return;
      const story = state.story;
      if (story?.id !== storyId) { state.autoSend = null; return; }
      if (state.busy || state.writerSaving) {
        if (tries < 40) queuePlannedSend(storyId, input, tries + 1);
        else state.autoSend = null;
        return;
      }
      state.autoSend = null;
      const hand = currentHand();
      if (sendHeld(story) || !canDispatch(story, hand)) {
        info('本轮细纲已经写好，但现在还不能续写。你的行动还留在输入框里，稍后再点发送。');
        render();
        return;
      }
      if (draftBox.value.trim() !== input) {
        info('本轮细纲已经写好。输入框里的行动改过了，确认之后再点发送。');
        render();
        return;
      }
      void startTurn(story, hand, input);
    }, tries ? 300 : 0);
  }

  function clearPlan(scope = 'main') {
    const story = state.story;
    if (!story || !planOf(story) || held(story) || state.busy) return;
    void act(async () => {
      const { view: result, seq } = await call('qrf.clear', { id: story.id, revision: story.revision });
      const view = viewIn(result);
      if (view) applyView(view, seq);
      state.qrfFor.delete(story.id);
      const text = qrfOn(state.story) && !directNext(state.story) ? '已清除本轮细纲，下次发送前会重新规划。' : '已清除本轮细纲。';
      if (scope === 'desk') say(text);
      else info(text);
      focusNext = scope === 'desk' ? 'qrf-enabled' : 'draft';
    }, { refresh: true, scope });
  }

  // ---------- background job controls

  function endJob(how) {
    const story = state.story;
    const job = jobOf(story);
    if (!story || !job || state.busy) return;
    const auto = state.autoSend?.storyId === story.id && job.kind === 'qrf_plan';
    endingJob = job.key;
    void act(async () => {
      const { view: result, seq } = await call(how === 'stop' ? 'bg.stop' : 'bg.discard', { id: story.id, key: job.key });
      const view = viewIn(result);
      if (view) applyView(view, seq);
      else await refreshStory();
      if (state.story?.id === story.id && !jobOf(state.story)) {
        state.autoSend = null;
        state.qrfAsk = null;
      }
      const verb = how === 'stop' ? '已停止' : '已放弃';
      const still = jobOf(state.story)?.key === job.key;
      const keep = !auto ? '' : directNext(state.story) ? `你的行动还留在输入框里。${GOALS_RETRY}`
        : '你的行动还留在输入框里，可以重新发送，或关闭 QRF 后直接续写。';
      info(still ? `正在停止${jobInfo(job).name}，结果尚未确认。可以稍后重试，或直接放弃。`
        : `${verb}${jobInfo(job).name}。${keep}`);
      focusNext = still ? `bg-${how}` : 'draft';
    }, { refresh: true }).finally(() => { endingJob = null; });
  }

  // A stopped redraw leaves the original last floor exactly as it was; say so.
  // A director sends a fresh writer next time, so only the direct flow asks for a new session.
  function endedText(pending, verb) {
    const rebind = viaBinding(pending) ? `${handName(pending.harness)} 要重新绑定一个新会话后才能继续执笔。` : '';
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
    if (!state.story || held(state.story)) return;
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
    if (!story || sendHeld(story) || !last || last.userOnly || !canDispatch(story, hand)) return;
    const directed = isDirectorMode(story) || isWriterOnly(hand);
    void act(async () => {
      let params;
      if (directed) {
        params = directorParams(story, hand);
      } else {
        const { id, revision, harness, thread } = selection();
        params = { id, revision, harness, thread };
      }
      params = await hookedParams(story, params, true);
      const { view, seq } = await call('regenerate', params);
      if (!atReaderEnd()) await restorePages(view, seq, visibleFloor());
      if (disposed || !applyView(view, seq)) return;
      if (atReaderEnd()) pendingScroll = 'bottom';
      announce(sentText(story, hand, `重抽第 ${last.index} 楼`));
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
      info(`第 ${index} 楼换成了第 ${to + 1} 稿（${writerName(floor)}${str(floor?.model) ? `，${shortModel(floor.model)}` : ''}${floor?.imported === true ? '' : ' 执笔'}）。`
        + (wasBound ? '各后端的专用会话已解除绑定，接着写之前要换一个新会话。' : ''));
      focusNext = back === 'draft' && wasBound && dockFocus() !== 'draft' ? 'manuscript'
        : back === 'draft' || back === 'manuscript' ? back : to <= 0 ? `cand-next-${index}` : to >= total - 1 ? `cand-prev-${index}` : back;
    }, { refresh: true });
  }

  // A hidden floor stays on the page; it only leaves what writers and planners are told. `floors`
  // is a number or a range like 1-10，12, so floors not loaded here can be reached too.
  function setFloorsHidden(floors, hidden, scope = 'main') {
    const story = state.story;
    if (!story || held(story) || state.busy || !canHide(story)) return;
    void act(async () => {
      const oldest = earlierOf(story)[0]?.index;
      const { view, seq } = await call('floors.setHidden', { id: story.id, revision: story.revision, floors, hidden });
      // Keep the older pages already opened, so nothing above the reader moves away.
      if (oldest) await restorePages(view, seq, { floor: oldest });
      if (!applyView(view, seq)) return;
      const changed = Math.abs(view.hiddenFloorCount - story.hiddenFloorCount);
      const done = !changed ? '没有变化，这些楼层本来就是这样。'
        : (scope === 'desk' ? `已${hidden ? '隐藏' : '恢复'} ${changed} 楼` : `第 ${floors} 楼已${hidden ? '隐藏' : '恢复'}`)
          + (hidden ? '，之后的续写和规划不再带入。' : '，重新进入上下文。')
          + (hidden && hasBindings(story) ? '直连会话要换绑新会话才会彻底忘掉。' : '');
      if (scope === 'desk') {
        state.desk.hideRange = null;
        say(done);
      } else info(done);
    }, { refresh: true, scope });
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

  function openEdit(floor, replay = false) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const input = typeof floor.input === 'string' ? floor.input : '';
    const text = typeof floor.text === 'string' ? floor.text : '';
    state.floorAsk = null;
    state.edit = { id: story.id, index: floor.index, input, text, baseInput: input, baseText: text, userOnly: !!floor.userOnly || replay, replay, revision: story.revision };
    focusNext = state.edit.userOnly ? `floor-input-${floor.index}` : `floor-text-${floor.index}`;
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
    if (edit.userOnly ? !edit.input.trim() : !edit.text.trim()) {
      state.notice = { tone: 'error', text: edit.userOnly ? '玩家消息不能为空。' : '正文不能为空。想删掉这一楼，可以用「回滚至此」或「撤回上一楼」。' };
      announce(state.notice.text);
      focusNext = edit.userOnly ? `floor-input-${edit.index}` : `floor-text-${edit.index}`;
      render();
      return;
    }
    if (edit.replay) return replayAction(story, edit);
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

  async function replayAction(story, edit) {
    const text = edit.input.trim(), hand = currentHand();
    let branch;
    await act(async () => {
      const { view: result, seq } = await call('story.branch', {
        id: story.id, revision: edit.revision, fromFloor: edit.index - 1, replay: true,
      });
      if (!result?.story) throw Error('没有收到新周目，请刷新后再试。');
      const id = result.story.id;
      if (!str(id) || id === story.id || lastIndex(result.story) !== edit.index - 1)
        throw Error('返回的分支与重演位置不符，未发送行动。请刷新后检查周目。');
      adoptStories(result.stories);
      state.drafts.set(id, text);
      if (!applyView(result.story, seq)) return;
      branch = id;
      state.view = 'reader';
      info('已分出新周目，原周目和输入框草稿保留。若写手尚未就绪，可在这里选择写手后发送。');
      focusNext = dockFocus();
    }, { refresh: true });
    if (branch && !disposed && state.story?.id === branch && draftBox.value === text &&
        currentHand() === hand && canDispatch(state.story, hand)) return send();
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
      pendingScroll = !redraft && reading.replyStart ? 'reply' : 'bottom';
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
    const rebind = isDirectorMode(story) || !viaBinding(draft) ? '' : `${name} 要重新绑定一个新会话后才能继续执笔。`;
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
      const params = turnParams(story, currentHand(), { input: text });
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
          filteredHits: Math.max(0, intOf(detail.filteredHitCount, 0)),
          padded: detail.paddingApplied === true,
          breakdown: isPlainObject(detail.breakdown) ? detail.breakdown : null,
        };
      } catch {
        // Older backends only know preview(); its errors are the ones worth showing.
        const prompt = String(await invoke('preview', params));
        result = {
          detailed: false, prompt, bytes: byteLength(prompt), truncatedFloors: 0, matchedLore: [], presetName: '', ejsEvaluated: false,
          filteredHits: 0, padded: false, breakdown: null,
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

  function switchGreeting(step, back) {
    const story = state.story;
    if (!story || held(story) || story.floors.length) return;
    const count = greetingTotal(story);
    const next = greetingAt(story) + step;
    if (next < 0 || next >= count) return;
    void act(async () => {
      const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, greetingIndex: next });
      applyView(view, seq);
      announce(`已换成第 ${next + 1} 版开场白`);
      focusNext = back ?? (next === 0 ? 'greet-next' : next === count - 1 ? 'greet-prev' : step < 0 ? 'greet-prev' : 'greet-next');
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
      const result = await requestDirectorSetup(invoke, mode, extra, state.director?.thread);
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

  function toggleDirectorBind(scope = 'main') {
    state.directorBindOpen = !state.directorBindOpen;
    setNotice(scope, null);
    const prefix = scope === 'desk' ? 'desk-' : '';
    focusNext = prefix + (state.directorBindOpen ? 'director-thread' : 'director-bind-toggle');
    render();
  }

  function bindDirector(scope) {
    // Sent as pasted, like a writer binding: the backend parses links and rejects other hosts.
    const thread = state.directorBindDraft.trim();
    if (!thread) {
      const text = '请粘贴导演会话的链接或 ID。';
      setNotice(scope, { tone: 'error', text });
      announce(text);
      focusNext = scope === 'desk' ? 'desk-director-thread' : 'director-thread';
      render();
      return;
    }
    runDirector('bind', { thread }, scope);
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

  // 记忆库 and 规划与分析 belong to the open story, and only a stage-seven backend has them.
  function visibleTabs() {
    const inStory = state.view === 'reader' && Boolean(state.story);
    const stage7 = inStory && isStage7(state.story);
    return TABS.filter((tab) => (tab.id === 'cards' ? state.lib.cardLibrary : tab.id === 'story' ? inStory : tab.id === 'memory' || tab.id === 'intel' ? stage7 : true));
  }

  const tabFocus = (id) => TABS.find((tab) => tab.id === id)?.focus ?? `tab-${id}`;

  // Tables and the archive are read each time their tab is entered, never on a timer.
  function loadTabData(id) {
    if (id === 'memory') loadTdb();
    else if (id === 'intel') loadIntel();
    else if (id === 'cards') requestCards();
  }

  function openDesk() {
    const tabs = visibleTabs();
    if (!tabs.some((tab) => tab.id === state.desk.tab)) state.desk.tab = tabs[0].id;
    state.desk.open = true;
    state.desk.notice = null;
    state.desk.confirm = null;
    deskScrollReset = true;
    focusNext = tabFocus(state.desk.tab);
    loadTabData(state.desk.tab);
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
    cancelCards();
    state.desk.open = false;
    state.desk.confirm = null;
    state.desk.ask = null;
    state.desk.notice = null;
    focusNext = 'desk-open';
    render();
  }

  function switchTab(id) {
    if (state.desk.tab === id) return;
    cancelCards();
    state.desk.tab = id;
    state.desk.confirm = null;
    state.desk.notice = null;
    state.desk.ask = null;
    deskScrollReset = true;
    focusNext = tabFocus(id);
    loadTabData(id);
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
      focusNext = tabFocus(tab);
      loadTabData(tab);
      render();
    }
  }

  // Resolves once the call has settled either way, so a tab can read its details again after it.
  function configure(patch, message) {
    const story = state.story;
    if (!story || held(story)) return Promise.resolve();
    return act(async () => {
      const { view, seq } = await call('story.configure', { id: story.id, revision: story.revision, ...patch });
      applyView(view, seq);
      if (message) say(message);
    }, { refresh: true, scope: 'desk', savingPermissions: 'imageHosts' in patch || 'helperAccess' in patch });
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

  // The persona a card's new playthroughs start with, while it is still in the library.
  function cardPersona(cardId) {
    const map = state.lib.cardPersonas;
    return map && Object.hasOwn(map, cardId) ? state.lib.personas.find((p) => p.id === map[cardId]) ?? null : null;
  }

  function bindPersona(personaId, focus) {
    const story = state.story;
    if (!story || held(story) || state.busy || !state.lib.cardPersonas) return;
    void act(async () => {
      const seq = ++reqSeq;
      const result = await invoke('persona.bind', { id: story.id, revision: story.revision, personaId });
      applyLibrary(result);
      applyView(result?.view, seq);
      say(personaId === null ? '已解除绑定，本周目的玩家不变。' : '这张卡新开周目时会默认用这个人设。');
      focusNext = focus;
    }, { refresh: true, scope: 'desk' });
  }

  function personaBinding(story, selected) {
    if (!state.lib.cardPersonas) return null;
    const cardId = story.cardId || story.id;
    const bound = cardPersona(cardId);
    return [
      selected ? toggleRow({
        focus: 'persona-bind', checked: bound?.id === selected.id, title: '这张卡新开周目时默认用这个人设',
        meta: '用于以后新建的空白周目和导入的记录、存档。已有周目不变，分叉和复制沿用来源周目。',
        onchange: (on) => bindPersona(on ? selected.id : null, 'persona-bind'),
      }) : null,
      bound && bound.id !== selected?.id ? h('p', { class: 'ts-hint ts-bound-cards' }, `这张卡新开周目时默认用「${bound.name}」。`,
        h('button', {
          class: 'ts-link', type: 'button', 'data-focus': 'persona-unbind', disabled: state.busy,
          onclick: () => bindPersona(null, 'story-persona'), text: '解除绑定',
        })) : null,
    ];
  }

  // Which cards start new playthroughs with this persona: a few by name, the rest counted.
  function boundCards(personaId) {
    const names = Object.entries(state.lib.cardPersonas ?? {})
      .filter(([, id]) => id === personaId)
      .map(([cardId]) => state.stories.find((x) => x.cardId === cardId)?.name)
      .filter(Boolean);
    if (!names.length) return null;
    const more = names.length - 3;
    return h('p', { class: 'ts-hint ts-bound-cards', text: `新开周目默认用于：${names.slice(0, 3).map((n) => `《${n}》`).join('')}`
      + (more > 0 ? `，另有 ${more} 张卡` : '') });
  }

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

  function syncSummaryAsk(story) {
    const saved = typeof story.summaryPrompt === 'string' ? story.summaryPrompt : '';
    let ask = state.desk.summaryAsk;
    if (!ask || ask.id !== story.id) {
      ask = state.desk.summaryAsk = { id: story.id, base: saved, text: saved };
    } else if (ask.base !== saved) {
      if (ask.text.trim() === ask.base || ask.text.trim() === saved) ask.text = saved;
      ask.base = saved;
    }
    return ask;
  }

  function saveSummaryAsk() {
    const ask = state.desk.summaryAsk;
    if (!ask || ask.text.trim() === ask.base || state.busy) return;
    configure({ summaryPrompt: ask.text }, !ask.text.trim() ? '已清空摘要的额外要求。'
      : presetAsksSummary(state.story) ? '摘要要求已保存。本故事由预设提供摘要，暂不生效。' : '摘要要求已保存，从下一楼起生效。');
  }

  // False too for a backend that reports no presetSummary, and with no preset selected.
  const presetAsksSummary = (story) => story?.presetSummary === true && !!story.presetId;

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

  // A full copy of this playthrough. The reader stays where it is; the title switches to the copy.
  function copyRun() {
    const story = state.story;
    if (!story || held(story) || state.busy || !state.lib.storyCopy) return;
    void act(async () => {
      const result = await invoke('story.branch', { id: story.id, revision: story.revision, copy: true });
      if (!result?.story) throw new Error('没有收到复制结果，请刷新后再试。');
      adoptStories(result.stories);
      say(`已复制为「${runName(result.story)}」。现在仍在原周目，点标题可以切换过去。`);
      focusNext = 'run-copy';
    }, { refresh: true, scope: 'desk' });
  }

  function importChat(file) {
    const story = state.story;
    if (!file || !story || held(story) || state.busy) return;
    const isArchive = /\.json$/i.test(file.name) || file.type === 'application/json';
    void act(async () => {
      const kind = isArchive ? 'story_archive' : 'chat_jsonl';
      const picked = isArchive ? await readArchiveFile(file, uploadMax(kind)) : await readChatFile(file, uploadMax(kind));
      const params = { id: story.id, revision: story.revision };
      if (picked.base) params.playthroughName = picked.base;
      const { view: result, seq } = await sendUpload(kind, { text: picked.text }, isArchive
        ? { method: 'story.importArchive', field: 'json', params }
        : { method: 'story.importChat', field: 'jsonl', params });
      if (!result?.story) throw new Error('没有收到导入结果，请刷新后再试。');
      adoptStories(result.stories);
      applyView(result.story, seq);
      state.view = 'reader';
      const floors = Math.max(0, Number(result.importedFloors) || 0);
      const skipped = Math.max(0, Number(result.skippedLines) || 0);
      const other = str(result.archiveCardName);
      say(`已${isArchive ? '还原' : '导入'} ${floors} 楼，现在打开的是新周目「${runName(result.story)}」。`
        + (skipped ? `有 ${skipped} 行无法识别，已跳过。` : '')
        + chaptersFound(result.story)
        + (result.chaptersDropped === true ? '聊天里带有章节总结，但没有通过核对，这次没有采用，较早楼层仍用逐楼摘要。'
          + '常见原因是正文或开场对不上、聊天里夹着系统消息或无法读取的行，或记录超出上限。' : '')
        + (other ? `这份存档原本属于《${other}》，已按当前角色卡续接。` : ''));
      focusNext = 'chat-import';
    }, { scope: 'desk' });
  }

  function chaptersFound(story) {
    const info = story.pairedHistoryInfo;
    if (!info) return '';
    return `带有 ${info.chapters} 段章节总结，当前可用 ${info.usable} 段`
      + (story.layeredSummary ? '。' : '，可在「本故事」里开启「复用章节总结」。');
  }

  // Both formats leave in chunks, so an archive is never capped by one Host message.
  function exportStory(format = 'archive') {
    const story = state.story;
    if (!story || state.busy) return;
    const focus = format === 'jsonl' ? 'story-export-jsonl' : 'story-export';
    void act(async () => {
      const begun = await invoke('export.begin', { id: story.id, format });
      const id = typeof begun?.downloadId === 'string' ? begun.downloadId : '';
      const count = Number(begun?.chunkCount);
      if (!id || !Number.isInteger(count) || count < 1) throw new Error('没有收到导出内容，请重试。');
      const parts = [];
      try {
        for (let index = 0; index < count; index++) {
          const piece = await invoke('export.chunk', { downloadId: id, index });
          if (typeof piece?.data !== 'string') throw new Error('导出中断，请重试。');
          parts.push(fromBase64(piece.data));
          if (count > 1) say(`正在导出… ${index + 1} / ${count}`);
        }
      } catch (error) {
        void invoke('export.abort', { downloadId: id }).catch(() => {});
        throw error;
      }
      const filename = str(begun.filename) || `${story.name}.${format === 'jsonl' ? 'jsonl' : 'json'}`;
      const type = format === 'jsonl' ? 'application/jsonl' : 'application/json';
      const url = win.URL.createObjectURL(new win.Blob(parts, { type }));
      const link = h('a', { href: url, download: filename, class: 'ts-sr' });
      root.append(link);
      link.click();
      link.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 4000);
      say(`已导出 ${filename}（${kib(Number(begun.bytes) || 0)}）。`);
      focusNext = focus;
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
      storePositions(positions().filter(p => p?.id !== story.id));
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
    const upload = KINDS[kind].upload;
    void act(async () => {
      const picked = await readJsonFile(file, label, uploadMax(upload));
      const params = {};
      // Presets carry no name of their own; a lorebook keeps its embedded name when it has one.
      if (kind === 'preset' && picked.base) params.name = picked.base;
      if (kind === 'lorebook' && picked.base && typeof picked.data?.name !== 'string') params.name = picked.base;
      const { view: result } = await sendUpload(upload, { text: picked.text }, { method: KINDS[kind].import, field: 'json', params });
      applyLibrary(result);
      if (kind === 'preset') say(`已导入预设「${result?.preset?.name ?? picked.base}」。`);
      else if (kind === 'lorebook') say(`已导入世界书「${result?.lorebook?.name ?? picked.base}」。`);
      else say(Number(result?.added) > 0 ? `已导入 ${result.added} 条正则。` : '这个文件里没有可导入的新正则。');
      focusNext = `${kind}-import`;
    }, { scope: 'desk' });
  }

  async function readChunkedJson(value, current) {
    if (!value?.chunked) return value;
    const id = typeof value.downloadId === 'string' ? value.downloadId : '';
    const count = Number(value.chunkCount);
    if (!id || !Number.isInteger(count) || count < 1) throw new Error('没有收到完整数据，请重试。');
    const parts = [];
    try {
      for (let index = 0; index < count; index++) {
        if (current && !current()) throw new Error('cancelled');
        const piece = await invoke('export.chunk', { downloadId: id, index });
        if (typeof piece?.data !== 'string') throw new Error('数据读取中断，请重试。');
        parts.push(fromBase64(piece.data));
      }
      const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
      let at = 0;
      for (const part of parts) { bytes.set(part, at); at += part.length; }
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (error) {
      void invoke('export.abort', { downloadId: id }).catch(() => {});
      throw error;
    }
  }

  function loadDetail(kind, id) {
    void act(async () => {
      const detail = await readChunkedJson(await invoke(KINDS[kind].get, { id }));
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
        const detail = await readChunkedJson(await invoke('lorebook.toggleEntry', { id: bookId, uid: entry.uid, enabled }));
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
      if (kind === 'lorebook' && desk.loreForm?.scope === 'book' && desk.loreForm.bookId === id) desk.loreForm = null;
      if (kind === 'preset' && desk.promptForm?.presetId === id) desk.promptForm = null;
      if (kind === 'regex' && desk.regexForm?.id === id) desk.regexForm = null;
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

  // ---------- 记忆库 and 规划与分析: details read on demand, every write through the story revision

  function tdbSlot(story) {
    let slot = state.desk.tdb;
    if (!slot || slot.id !== story.id) {
      slot = state.desk.tdb = {
        id: story.id, data: null, loading: false, error: '', sheet: '', edit: null, add: null, filter: '', snapshot: null, logOpen: false,
      };
    }
    return slot;
  }

  function intelSlot(story) {
    let slot = state.desk.intel;
    if (!slot || slot.id !== story.id) {
      slot = state.desk.intel = { id: story.id, data: null, loading: false, error: '', open: new Set(), snapshot: null, logOpen: false };
    }
    return slot;
  }

  // Never renders on the way in, so a render may call it; the answer renders once it arrives.
  function loadTdb() {
    const story = state.story;
    if (!story || !isStage7(story)) return;
    const slot = tdbSlot(story);
    slot.loading = true;
    slot.error = '';
    const mine = ++tdbSeq;
    invoke('tabledb.get', { id: story.id }).then((result) => {
      if (disposed || mine !== tdbSeq || state.desk.tdb !== slot) return;
      slot.loading = false;
      const data = tableDbData(result);
      if (data) slot.data = data;
      else slot.error = '没有收到表格数据。';
      render();
    }, (error) => {
      if (disposed || mine !== tdbSeq || state.desk.tdb !== slot) return;
      slot.loading = false;
      slot.error = errorText(error);
      render();
    });
  }

  function loadIntel() {
    const story = state.story;
    if (!story || !isStage7(story)) return;
    const slot = intelSlot(story);
    slot.loading = true;
    slot.error = '';
    const mine = ++intelSeq;
    invoke('analyzer.get', { id: story.id }).then((result) => {
      if (disposed || mine !== intelSeq || state.desk.intel !== slot) return;
      slot.loading = false;
      const data = analyzerData(result);
      if (data) slot.data = data;
      else slot.error = '没有收到分析器数据。';
      render();
    }, (error) => {
      if (disposed || mine !== intelSeq || state.desk.intel !== slot) return;
      slot.loading = false;
      slot.error = errorText(error);
      render();
    });
  }

  // tabledb.* writes answer { view, tabledb } and analyzer.* writes { view, analyzer }; a write
  // that does not carry the details reads them again. A newer answer outranks a read in flight.
  function applyDetail(method, result, seq, storyId) {
    const view = viewIn(result);
    if (view) applyView(view, seq);
    const story = state.story;
    if (!story || story.id !== storyId) return;
    if (method.startsWith('tabledb.')) {
      const data = tableDbData(result?.tabledb);
      if (!data) { loadTdb(); return; }
      const slot = tdbSlot(story);
      tdbSeq += 1;
      slot.data = data;
      slot.loading = false;
      slot.error = '';
    } else if (method.startsWith('analyzer.')) {
      const data = analyzerData(result?.analyzer);
      if (!data) { loadIntel(); return; }
      const slot = intelSlot(story);
      intelSeq += 1;
      slot.data = data;
      slot.loading = false;
      slot.error = '';
    }
  }

  function deskWrite(method, extra, { message, focus, after } = {}) {
    const story = state.story;
    if (!story || held(story) || state.busy) return Promise.resolve();
    return act(async () => {
      const { view: result, seq } = await call(method, { id: story.id, revision: story.revision, ...extra });
      applyDetail(method, result, seq, story.id);
      after?.(result);
      if (message) say(typeof message === 'function' ? message(result) : message);
      if (focus) focusNext = focus;
    }, { refresh: true, scope: 'desk' });
  }

  // Drafts of the knob forms: a saved value flows in unless the reader is editing that field.
  function syncDraft(name, id, base) {
    let draft = state.desk[name];
    if (!draft || draft.id !== id) {
      draft = state.desk[name] = { id, base: { ...base }, values: { ...base } };
      return draft;
    }
    for (const [key, value] of Object.entries(base)) {
      if (draft.base[key] === value) continue;
      if (draft.values[key] === draft.base[key]) draft.values[key] = value;
      draft.base[key] = value;
    }
    return draft;
  }

  const draftDirty = (draft) => Object.keys(draft.base).some((key) => draft.values[key] !== draft.base[key]);
  const inRange = (text, min, max) => /^\d+$/.test(String(text).trim()) && Number(text) >= min && Number(text) <= max;

  function tdbDraft(story) {
    const config = tdbConfigOf(story);
    const base = { specialIndexLockEnabled: config.specialIndexLockEnabled };
    for (const knob of TDB_KNOBS) base[knob.key] = String(config[knob.key]);
    if (config.externalModelOverride !== null) base.externalModelOverride = config.externalModelOverride;
    return syncDraft('tdbCfg', story.id, base);
  }

  // The per-job model for the external API; empty falls back to the shared default model.
  const overrideProblem = (draft) => 'externalModelOverride' in draft.values
    && chars(draft.values.externalModelOverride.trim()) > EXT_MODEL_CHARS;

  const knobProblem = (draft) => TDB_KNOBS.find((knob) => !inRange(draft.values[knob.key], knob.min, knob.max)) ?? null;

  function saveTdbConfig() {
    const story = state.story;
    const draft = state.desk.tdbCfg;
    if (!story || !draft || draft.id !== story.id || held(story) || state.busy || !draftDirty(draft)) return;
    const bad = knobProblem(draft);
    if (bad) {
      deskError(`「${bad.label}」要填 ${bad.min} 到 ${bad.max} 之间的整数。`);
      focusNext = `tdb-knob-${bad.key}`;
      render();
      return;
    }
    const patch = {};
    for (const knob of TDB_KNOBS) {
      if (draft.values[knob.key] !== draft.base[knob.key]) patch[knob.key] = Number(draft.values[knob.key]);
    }
    if (draft.values.specialIndexLockEnabled !== draft.base.specialIndexLockEnabled) {
      patch.specialIndexLockEnabled = draft.values.specialIndexLockEnabled;
    }
    if (overrideProblem(draft)) {
      blocked({ text: `外部 API 模型名最多 ${EXT_MODEL_CHARS} 个字。`, focus: 'tdb-model' });
      return;
    }
    if ('externalModelOverride' in draft.base && draft.values.externalModelOverride !== draft.base.externalModelOverride) {
      patch.externalModelOverride = draft.values.externalModelOverride.trim();
    }
    focusNext = 'tabledb-save';
    configure({ tableDbConfig: patch }, '表格设定已保存，从下一次整理起生效。');
  }

  function toggleTableDb(on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = 'tabledb-enabled';
    void configure({ tableDbConfig: { enabled: on } }, on
      ? '表格数据库已启用。每写好一楼，书房会在后台按需整理表格。'
      : '表格数据库已关闭：不再读取、写入或注入表格，也不会派出填表任务。').then(() => {
      if (!disposed && state.desk.tab === 'memory') loadTdb();
    });
  }

  function pickLongTerm(mode) {
    const picked = LONG_TERM_MODES.find((m) => m.id === mode);
    if (!picked || !state.story || mode === longTermMode(state.story)) return;
    focusNext = 'memory-long-term';
    configure({ memoryLongTermMode: mode }, `长程记忆改为「${picked.label.replace('（默认）', '')}」，从下一楼起生效。`);
  }

  function fillTables(mode, sheetUid) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    if (!bgReady(story)) {
      deskError(`${bgWait(story, '整理表格')}。`);
      render();
      return;
    }
    void act(async () => {
      const params = { id: story.id, revision: story.revision, mode, ...(sheetUid ? { sheetUid } : {}) };
      const { view: result, seq } = await call('tabledb.fillStart', params);
      const view = viewIn(result);
      if (view) applyView(view, seq);
      upkeepChain = null;
      if (result?.skipped) {
        say(`这次没有整理表格：${str(result.reason) || '没有需要整理的新楼层。'}`);
      } else {
        say(`已开始${mode === 'full' ? '全量补齐' : sheetUid ? '整理这张表' : '整理新楼层'}。进度显示在底栏，完成后这里会自动刷新。`);
      }
      focusNext = sheetUid ? 'tdb-fill-sheet' : mode === 'full' ? 'tabledb-fill-full' : 'tabledb-fill';
    }, { refresh: true, scope: 'desk' });
  }

  function importTemplate(file) {
    const story = state.story;
    if (!file || !story || held(story) || state.busy) return;
    void act(async () => {
      const picked = await readJsonFile(file, '表格模板', uploadMax('tabledb_template'));
      const params = { id: story.id, revision: story.revision, ...(picked.base ? { name: picked.base } : {}) };
      const { view: result, seq } = await sendUpload('tabledb_template', { text: picked.text }, {
        method: 'tabledb.importTemplate', field: 'json', params,
      });
      if (result?.needsConfirm) {
        // Keep the file's text for the confirmed call; nothing has been written yet.
        state.desk.ask = {
          kind: 'tdb-import', id: story.id, back: 'tabledb-import', json: picked.text, name: picked.base,
          stats: objOf(result.stats), templateName: str(result.templateName) || picked.base, sheetCount: intOf(result.sheetCount, 0),
        };
        focusNext = 'desk-ask-cancel';
        revealFocus = true;
        return;
      }
      applyDetail('tabledb.importTemplate', result, seq, story.id);
      say(`已导入表格模板「${str(result?.templateName) || picked.base || '未命名'}」。`);
      focusNext = 'tabledb-import';
    }, { refresh: true, scope: 'desk' });
  }

  function resetTables(useDefault, confirmed) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    void act(async () => {
      const params = { id: story.id, revision: story.revision, useDefault, ...(confirmed ? { confirmOverwrite: true } : {}) };
      const { view: result, seq } = await call('tabledb.reset', params);
      if (result?.needsConfirm) {
        state.desk.ask = { kind: 'tdb-reset', id: story.id, back: 'tabledb-reset', stats: objOf(result.stats), useDefault };
        focusNext = 'desk-ask-cancel';
        revealFocus = true;
        return;
      }
      state.desk.ask = null;
      applyDetail('tabledb.reset', result, seq, story.id);
      say(useDefault ? '已恢复内置默认模板，表格内容已清空。' : '表格数据库已清空，模板保持不变。');
      focusNext = 'tabledb-reset';
    }, { refresh: true, scope: 'desk' });
  }

  function exportTemplate() {
    const story = state.story;
    if (!story || state.busy) return;
    void act(async () => {
      const result = await invoke('tabledb.exportTemplate', { id: story.id });
      const json = typeof result?.json === 'string' ? result.json : '';
      if (!json.trim()) throw new Error('没有收到模板内容，请重试。');
      const filename = str(result?.filename) || `${story.name}-表格模板.json`;
      const url = win.URL.createObjectURL(new win.Blob([json], { type: 'application/json' }));
      const link = h('a', { href: url, download: filename, class: 'ts-sr' });
      root.append(link);
      link.click();
      link.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 4000);
      say(`已导出 ${filename}（${kib(Number.isFinite(result?.bytes) ? result.bytes : byteLength(json))}）。`);
      focusNext = 'tabledb-export';
    }, { scope: 'desk' });
  }

  // Asks about shared settings need no open story; they are keyed '*' instead of a story id.
  const GLOBAL_ASKS = new Set(['extapi-clear-key']);
  const askKey = (kind) => (GLOBAL_ASKS.has(kind) ? '*' : state.story?.id);
  function askDesk(ask, focus = 'desk-ask-cancel') {
    if (state.busy || (!state.story && !GLOBAL_ASKS.has(ask.kind))) return;
    state.desk.ask = { id: askKey(ask.kind), ...ask };
    focusNext = focus;
    revealFocus = true;
    render();
  }

  function cancelDeskAsk() {
    const back = state.desk.ask?.back ?? null;
    state.desk.ask = null;
    focusNext = back;
    render();
  }

  function confirmDeskAsk() {
    const ask = state.desk.ask;
    if (!ask || ask.id !== askKey(ask.kind)) return;
    const done = () => { state.desk.ask = null; };
    if (ask.kind === 'tdb-import') {
      const story = state.story;
      if (held(story) || state.busy) return;
      void act(async () => {
        // A chunked upload is consumed by its commit, so the confirmed import sends the text again.
        const params = { id: story.id, revision: story.revision, confirmOverwrite: true, ...(ask.name ? { name: ask.name } : {}) };
        const { view: result, seq } = await sendUpload('tabledb_template', { text: ask.json }, {
          method: 'tabledb.importTemplate', field: 'json', params,
        });
        done();
        applyDetail('tabledb.importTemplate', result, seq, story.id);
        say(`已导入表格模板「${str(result?.templateName) || ask.templateName || '未命名'}」，原有内容已覆盖。`);
        focusNext = 'tabledb-import';
      }, { refresh: true, scope: 'desk' });
    } else if (ask.kind === 'tdb-reset') {
      resetTables(Boolean(ask.useDefault), true);
    } else if (ask.kind === 'tdb-rollback') {
      deskWrite('tabledb.rollback', { ordinal: ask.ordinal }, {
        message: `表格数据库已回滚到第 ${ask.ordinal} 楼的快照。`, focus: 'tdb-rollback', after: done,
      });
    } else if (ask.kind === 'tdb-row') {
      deskWrite('tabledb.deleteRow', { sheetUid: ask.sheet, rowIndex: ask.row }, {
        message: `已删除 ${ask.rowId}。`, focus: 'tdb-add', after: done,
      });
    } else if (ask.kind === 'ruby-entry') {
      deskWrite('analyzer.deleteEntry', { uid: ask.uid }, {
        message: `已删除档案条目「${ask.name}」。`, focus: 'ruby-import', after: () => { done(); state.desk.intel?.open.delete(String(ask.uid)); },
      });
    } else if (ask.kind === 'ruby-rollback') {
      deskWrite('analyzer.rollback', { snapshotId: ask.snapshotId }, {
        message: '周期档案已回滚到所选快照。', focus: 'ruby-rollback', after: done,
      });
    } else if (ask.kind === 'var-delete') {
      deskWrite('vars.delete', { key: ask.key }, {
        message: `已删除变量「${ask.key}」。`, focus: 'var-add',
        after: () => { done(); if (state.desk.vars?.edit?.key === ask.key) state.desk.vars.edit = null; },
      });
    } else if (ask.kind === 'var-clear') {
      deskWrite('vars.clear', {}, {
        message: '本故事的作用域变量已全部清空。', focus: 'var-add',
        after: () => { done(); if (state.desk.vars) state.desk.vars.edit = null; },
      });
    } else if (ask.kind === 'extapi-clear-key') {
      if (state.busy) return;
      void act(async () => {
        adoptExternal(await invoke('externalApi.save', { clearApiKey: true }));
        done();
        extSlot().key = '';
        say('已清除保存的外部 API 密钥。');
        focusNext = 'extapi-key';
      }, { scope: 'desk' });
    }
  }

  // ----- table cells, rows and locks

  function openCell(sheetUid, row, col, text) {
    const slot = state.desk.tdb;
    if (!slot || !state.story || held(state.story) || state.busy) return;
    slot.edit = { sheet: sheetUid, row, col, text, base: text };
    slot.add = null;
    state.desk.ask = null;
    focusNext = 'tdb-cell-text';
    render();
  }

  function cancelCell() {
    const slot = state.desk.tdb;
    const edit = slot?.edit;
    if (!edit) return;
    slot.edit = null;
    focusNext = `tdb-cell-${edit.sheet}-${edit.row}-${edit.col}`;
    render();
  }

  function saveCell() {
    const slot = state.desk.tdb;
    const edit = slot?.edit;
    if (!edit) return;
    if (edit.text === edit.base) { cancelCell(); return; }
    deskWrite('tabledb.updateCell', { sheetUid: edit.sheet, rowIndex: edit.row, colIndex: edit.col, value: edit.text }, {
      message: '单元格已保存。', focus: `tdb-cell-${edit.sheet}-${edit.row}-${edit.col}`, after: () => { slot.edit = null; },
    });
  }

  function toggleRowLock(sheetUid, rowId, locked) {
    deskWrite('tabledb.toggleRowLock', { sheetUid, rowId, locked }, {
      message: locked ? `已锁定 ${rowId}：自动整理不会改动或删除这一行。` : `已解锁 ${rowId}。`,
      focus: `tdb-lock-${sheetUid}-${rowId}`,
    });
  }

  // first: the first field the reader can type in (a numbered code column comes first in 纪要表).
  function openAddRow(sheetUid, width, first = 0) {
    const slot = state.desk.tdb;
    if (!slot || !state.story || held(state.story) || state.busy) return;
    slot.add = { sheet: sheetUid, cells: Array.from({ length: width }, () => ''), first };
    slot.edit = null;
    focusNext = `tdb-add-${first}`;
    render();
  }

  function cancelAddRow() {
    const slot = state.desk.tdb;
    if (!slot?.add) return;
    slot.add = null;
    focusNext = 'tdb-add';
    render();
  }

  function saveAddRow() {
    const slot = state.desk.tdb;
    const add = slot?.add;
    if (!add) return;
    if (!add.cells.some((cell) => cell.trim())) {
      deskError('至少填写一格，才能新增这一行。');
      focusNext = `tdb-add-${add.first ?? 0}`;
      render();
      return;
    }
    deskWrite('tabledb.addRow', { sheetUid: add.sheet, cells: add.cells }, {
      message: '已新增一行。', focus: 'tdb-add', after: () => { slot.add = null; },
    });
  }

  // ----- plot planner settings

  function qrfDraft(story) {
    const config = qrfConfigOf(story);
    return syncDraft('qrfCfg', story.id, {
      contextTurns: String(config.contextTurns),
      includeTableDbContext: config.includeTableDbContext,
      enableChronicleRecall: config.enableChronicleRecall,
      customPrompt: config.customPrompt,
      ...(config.externalModelOverride === null ? {} : { externalModelOverride: config.externalModelOverride }),
    });
  }

  function toggleQrf(on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = 'qrf-enabled';
    configure({ plotPlannerConfig: { enabled: on } }, on
      ? goalsOf(story)?.config.enabled ? '剧情规划已启用：剧情目标到期时，续写前先写一份细纲。'
        : '剧情规划已启用：每轮续写前，导演会先写一份细纲。'
      : '剧情规划已关闭：发送后直接续写，不再先写细纲。');
  }

  function saveQrfConfig() {
    const story = state.story;
    const draft = state.desk.qrfCfg;
    if (!story || !draft || draft.id !== story.id || held(story) || state.busy || !draftDirty(draft)) return;
    if (!inRange(draft.values.contextTurns, QRF_TURNS_MIN, QRF_TURNS_MAX)) {
      deskError(`读取近期轮数要填 ${QRF_TURNS_MIN} 到 ${QRF_TURNS_MAX} 之间的整数。`);
      focusNext = 'qrf-turns';
      render();
      return;
    }
    if (overrideProblem(draft)) {
      blocked({ text: `外部 API 模型名最多 ${EXT_MODEL_CHARS} 个字。`, focus: 'qrf-model' });
      return;
    }
    const patch = {};
    for (const key of Object.keys(draft.base)) {
      if (draft.values[key] === draft.base[key]) continue;
      patch[key] = key === 'contextTurns' ? Number(draft.values[key])
        : key === 'externalModelOverride' ? draft.values[key].trim() : draft.values[key];
    }
    focusNext = 'qrf-save';
    configure({ plotPlannerConfig: patch }, '规划设定已保存，从下一轮起生效。');
  }

  // ----- QRF goal mode: its settings, and the goals the next turn would read

  function toggleGoals(story, on) {
    if (held(story) || state.busy) return;
    story.plotGoals = { ...story.plotGoals, config: { ...story.plotGoals.config, enabled: on } };
    focusNext = 'goals-enabled';
    configure({ plotGoalsConfig: { enabled: on } }, on
      ? '跨轮目标已开启：目标到期时才规划，其余轮次带着目标直接续写。'
      : '跨轮目标已关闭：每轮续写前照旧先写细纲，记下的目标会保留。');
  }

  function saveGoalsConfig() {
    const story = state.story;
    const draft = state.desk.goalsCfg;
    if (!story || !draft || draft.id !== story.id || held(story) || state.busy || !draftDirty(draft)
      || GOAL_KNOBS.some((knob) => !inRange(draft.values[knob.key], knob.min, knob.max))) return;
    const patch = {};
    for (const key of Object.keys(draft.base)) {
      if (draft.values[key] !== draft.base[key]) patch[key] = Number(draft.values[key]);
    }
    focusNext = 'goals-config-save';
    configure({ plotGoalsConfig: patch }, '跨轮目标设定已保存。');
  }

  function writeGoals(method, params, message, focus) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = focus;
    void act(async () => {
      const { view: result, seq } = await call(method, { id: story.id, revision: story.revision, ...params });
      const view = viewIn(result);
      state.desk.goalsEdit = null;
      if (view) applyView(view, seq);
      say(message);
    }, { refresh: true, scope: 'desk' });
  }

  function goalsRows(story) {
    const { config } = story.plotGoals;
    const toggle = h('div', { class: 'ts-entries' }, toggleRow({
      focus: 'goals-enabled', checked: config.enabled, title: '跨轮目标',
      meta: '把长期、中期、短期目标带到之后的轮次，到期时才重新规划。',
      onchange: (on) => toggleGoals(story, on),
    }));
    return config.enabled ? [toggle, goalSettings(story), goalLedger(story)] : [toggle];
  }

  function goalSettings(story) {
    const { config } = story.plotGoals;
    const draft = syncDraft('goalsCfg', story.id,
      { minInterval: String(config.minInterval), stallFloors: String(config.stallFloors) });
    const status = h('span', { class: 'ts-size is-over' });
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'goals-config-save', onclick: saveGoalsConfig, text: '保存目标设定',
    });
    const sync = () => {
      const bad = GOAL_KNOBS.find((knob) => !inRange(draft.values[knob.key], knob.min, knob.max));
      status.textContent = bad ? `${bad.label}填 ${bad.min} 到 ${bad.max} 之间的整数` : '';
      save.disabled = state.busy || Boolean(bad) || !draftDirty(draft);
    };
    const rows = GOAL_KNOBS.map((knob) => {
      const id = `ts-goals-${knob.key}-${uid}`;
      return h('div', { class: 'ts-memory-row' },
        h('label', { class: 'ts-label', for: id, text: knob.label }),
        h('input', {
          id, class: 'ts-field ts-number', type: 'number', min: String(knob.min), max: String(knob.max), step: '1',
          inputmode: 'numeric', value: draft.values[knob.key], 'data-focus': `goals-${knob.key}`,
          oninput: (event) => { draft.values[knob.key] = event.target.value; sync(); },
          onkeydown: (event) => {
            if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) saveGoalsConfig();
          },
        }));
    });
    sync();
    return [rows, h('div', { class: 'ts-row ts-row-end' }, status, save)];
  }

  function goalStatus(story) {
    const { current, due, stalled, age } = story.plotGoals;
    const lines = [];
    if (current) {
      const when = current.floor ? `写完第 ${current.floor} 楼时` : '开场时';
      lines.push(`设定于${when}${current.source === 'user' ? '（手动编辑）' : ''}。`);
      if (stalled) lines.push(`停滞：短期目标已 ${age} 楼没有改写，下次规划会提醒改写。`);
      lines.push(due ? '下次发送时先刷新目标。'
        : current.refreshAt > lastIndex(story) ? `下次刷新：写完第 ${current.refreshAt} 楼后。`
          : '这一楼已经规划过一次，写完下一楼后再刷新。');
    } else {
      lines.push(due ? '还没有目标，下次发送时先规划。' : '还没有目标。这一楼已经规划过一次，可以用「仅生成细纲」再试，或直接填写。');
    }
    return lines.map((text) => h('p', { class: 'ts-hint', text }));
  }

  function goalLedger(story) {
    const current = isPlainObject(story.plotGoals.current) ? story.plotGoals.current : null;
    const draft = syncDraft('goalsEdit', story.id,
      Object.fromEntries(GOAL_FIELDS.map(([key]) => [key, str(current?.[key])])));
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'goals-save', text: '保存目标',
      onclick: () => writeGoals('goals.save', { goals: { ...draft.values } }, '剧情目标已保存。', 'goals-save'),
    });
    const clear = h('button', {
      class: 'ts-mini is-danger', type: 'button', 'data-focus': 'goals-clear', disabled: state.busy || !current,
      onclick: () => writeGoals('goals.clear', {}, '剧情目标已清空。', 'goal-long'), text: '清空目标',
    });
    const sync = () => { save.disabled = state.busy || !draftDirty(draft); };
    const fields = GOAL_FIELDS.map(([key, label]) => {
      const id = `ts-goal-${key}-${uid}`;
      return fieldRow(label, id, h('textarea', {
        id, class: 'ts-field ts-goal-box', rows: '2', maxlength: '500', value: draft.values[key], 'data-focus': `goal-${key}`,
        oninput: (event) => { draft.values[key] = event.target.value; sync(); },
      }));
    });
    sync();
    return [goalStatus(story), fields, h('div', { class: 'ts-row ts-row-end' }, clear, save)];
  }

  // ----- RUBY

  function setRuby(patch, message, focus) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = focus;
    void configure({ analyzerSettings: patch }, message).then(() => {
      if (!disposed && state.desk.tab === 'intel') loadIntel();
    });
  }

  function importRuby(file) {
    const story = state.story;
    if (!file || !story || held(story) || state.busy) return;
    void act(async () => {
      const picked = await readJsonFile(file, 'RUBY 配置', uploadMax('ruby_config'));
      const { view: result, seq } = await sendUpload('ruby_config', { text: picked.text }, {
        method: 'analyzer.importConfig', field: 'json', params: { id: story.id, revision: story.revision },
      });
      applyDetail('analyzer.importConfig', result, seq, story.id);
      say(`已导入 RUBY 配置「${picked.base || '未命名'}」。`);
      focusNext = 'ruby-import';
    }, { refresh: true, scope: 'desk' });
  }

  function runRuby(taskId) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    if (!bgReady(story)) {
      deskError(`${bgWait(story, '运行分析任务')}。`);
      render();
      return;
    }
    void act(async () => {
      const params = { id: story.id, revision: story.revision, ...(taskId == null ? {} : { taskId, force: true }) };
      const { view: result, seq } = await call('analyzer.runStart', params);
      const view = viewIn(result);
      if (view) applyView(view, seq);
      upkeepChain = null;
      if (result?.skipped) say(`这次没有运行：${str(result.reason) || '当前没有到期任务。'}`);
      else say('已开始整理周期档案。进度显示在底栏，完成后这里会自动刷新。');
      focusNext = taskId == null ? 'ruby-run-due' : `ruby-run-${taskId}`;
    }, { refresh: true, scope: 'desk' });
  }

  // Flips locally first, like lorebook entries, so the box does not flicker while the call runs.
  function toggleRubyEntry(entry, on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    entry.enabled = on;
    void act(async () => {
      try {
        const params = { id: story.id, revision: story.revision, uid: entry.uid, enabled: on };
        const { view: result, seq } = await call('analyzer.toggleEntry', params);
        applyDetail('analyzer.toggleEntry', result, seq, story.id);
      } catch (error) {
        entry.enabled = !on;
        throw error;
      }
    }, { refresh: true, scope: 'desk' });
  }

  // ----- v0.9: the story's background executor and the shared external API

  function pickExecutor(value) {
    const story = state.story;
    if (!story || held(story) || state.busy || value === story.backgroundExecutor) return;
    if (!EXECUTOR_CHOICES.some(([id]) => id === value)) return;
    const external = value === 'external_api';
    const ready = external ? externalReady() : directorReady();
    focusNext = 'bg-executor';
    configure({ backgroundExecutor: value }, external
      ? `本故事的后台任务改由外部 API 执行。${ready ? '' : '外部 API 还没有启用，或缺少地址与默认模型；填好之后才能运行。'}`
      : `本故事的后台任务改由导演子代理执行。${ready ? '' : '酒馆导演就位之后才能运行。'}`);
  }

  function extSlot() {
    if (!state.desk.ext) state.desk.ext = { open: null, key: '', models: [], testing: false, test: null };
    return state.desk.ext;
  }

  const numText = (value) => (value === null || value === undefined ? '' : String(value));

  // The saved settings flow into every field the reader has not touched; the key never does.
  function extDraft() {
    const s = (state.lib.externalApi ?? externalApiOf(null)).settings;
    return syncDraft('extCfg', 'global', {
      enabled: s.enabled, url: s.url, model: s.model,
      temperature: numText(s.temperature), topP: numText(s.topP), maxTokens: numText(s.maxTokens),
      reasoningEffort: s.reasoningEffort, thinkingEnabled: s.thinkingEnabled,
    });
  }

  // The backend's own rules, in the same order, so the reason arrives before the round trip.
  function extProblem(draft, slot) {
    const v = draft.values;
    const url = v.url.trim();
    if (url && !/^https?:$/.test((() => { try { return new URL(url).protocol; } catch { return ''; } })())) {
      return { text: '接口地址要以 http:// 或 https:// 开头。', focus: 'extapi-url' };
    }
    if (chars(v.model.trim()) > EXT_MODEL_CHARS) return { text: `默认模型名最多 ${EXT_MODEL_CHARS} 个字。`, focus: 'extapi-model' };
    for (const n of EXT_NUMBERS) {
      const text = String(v[n.key]).trim();
      if (!text) {
        // The backend merges settings, so a saved value can be changed but not emptied.
        if (draft.base[n.key] !== '') return { text: `「${n.label}」保存过之后不能清空，可以改成别的数值。`, focus: `extapi-${n.key}` };
        continue;
      }
      const num = Number(text);
      const ok = Number.isFinite(num) && (!n.int || Number.isInteger(num)) && num <= n.max && (n.open ? num > n.min : num >= n.min);
      if (!ok) return { text: `「${n.label}」${n.rule}。`, focus: `extapi-${n.key}` };
    }
    // A saved key belongs to its site: moving to another one needs a new key, or none.
    const saved = state.lib.externalApi;
    if (saved?.hasApiKey && saved.settings.url && !slot.key.trim() && (!url || originOf(url) !== originOf(saved.settings.url))) {
      return { text: '更换或清空接口地址时，请重新填写密钥，或先清除已保存的密钥。', focus: 'extapi-key' };
    }
    return null;
  }

  function adoptExternal(result) {
    if (!isPlainObject(result) || !isPlainObject(result.settings)) return;
    state.lib.externalApi = externalApiOf(result);
    state.libRev += 1;
  }

  function saveExternalApi() {
    const draft = state.desk.extCfg;
    const slot = extSlot();
    if (!draft || state.busy) return;
    const problem = extProblem(draft, slot);
    if (problem) { blocked(problem); return; }
    const key = slot.key.trim();
    const settings = {};
    for (const [name, value] of Object.entries(draft.values)) {
      if (value === draft.base[name]) continue;
      if (EXT_NUMBERS.some((n) => n.key === name)) settings[name] = Number(String(value).trim());
      else settings[name] = typeof value === 'string' ? value.trim() : value;
    }
    const changed = Object.keys(settings).length > 0;
    if (!changed && !key) return;
    focusNext = 'extapi-save';
    void act(async () => {
      adoptExternal(await invoke('externalApi.save', { ...(changed ? { settings } : {}), ...(key ? { apiKey: key } : {}) }));
      // Saved as typed: the form starts again from what the backend kept ("0.70" comes back as "0.7").
      state.desk.extCfg = null;
      slot.key = '';
      const s = state.lib.externalApi?.settings;
      say(`外部 API 设置已保存${key ? '，密钥只存在后端的本机文件里' : ''}。${!s?.enabled ? '总开关关闭时，任何故事都不会调用它。'
        : externalReady() ? '' : '还要填好接口地址和默认模型，后台任务才能用它。'}`);
    }, { scope: 'desk' });
  }

  // Runs beside other actions: a slow endpoint holds only its own button for up to a few seconds.
  function testModels() {
    const draft = state.desk.extCfg;
    const slot = extSlot();
    if (!draft || state.busy || slot.testing) return;
    const url = draft.values.url.trim();
    if (!url) { blocked({ text: '先填写接口地址，才能拉取模型列表。', focus: 'extapi-url' }); return; }
    const key = slot.key.trim();
    const keep = activeElement()?.getAttribute('data-focus') ?? null;
    slot.testing = true;
    slot.test = null;
    render();
    invoke('externalApi.testModels', { url, ...(key ? { apiKey: key } : {}) }).then((result) => {
      if (disposed) return;
      const models = [...new Set(list(result?.models).filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim()))];
      const ok = result?.ok === true;
      slot.models = ok ? models : [];
      slot.test = ok
        ? { tone: 'info', text: models.length ? `拉取到 ${models.length} 个模型，可以在下面直接选用。` : '接口可以连通，但没有列出任何模型，请手动填写。' }
        : { tone: 'error', text: str(result?.error) || `没能拉取模型列表（HTTP ${intOf(result?.status, 0)}）。` };
    }, (error) => {
      if (disposed) return;
      slot.models = [];
      slot.test = { tone: 'error', text: errorText(error) };
    }).finally(() => {
      if (disposed) return;
      slot.testing = false;
      if (slot.test) announce(slot.test.text);
      // Back to the button only if its own disabling pushed the focus away, never from a field being typed in.
      const now = activeElement()?.getAttribute('data-focus') ?? null;
      if (!focusNext && keep && (!now || now === 'desk-close')) focusNext = slot.models.length && keep === 'extapi-test' ? 'extapi-models' : keep;
      render();
    });
  }

  function pickModel(model) {
    const draft = state.desk.extCfg;
    if (!draft || !model) return;
    draft.values.model = model;
    focusNext = 'extapi-model';
    render();
  }

  // ----- v0.9: global helper scripts. The list comes with library(); the code only when it is edited.

  function helperSlot() {
    if (!state.desk.helpers) state.desk.helpers = { items: null, loading: false, error: '', form: null };
    return state.desk.helpers;
  }

  // helper.list and every helper.* write answer with the whole list, code included.
  function adoptHelpers(result) {
    if (!Array.isArray(result?.helperScripts)) return false;
    const rows = helperRows(result.helperScripts);
    helperSlot().items = rows;
    state.lib.helperScripts = rows.map((row) => ({ ...row, content: null }));
    return true;
  }

  function loadHelpers() {
    const slot = helperSlot();
    slot.loading = true;
    slot.error = '';
    const mine = ++helperSeq;
    return invoke('helper.list').then((result) => {
      if (disposed || mine !== helperSeq) return false;
      slot.loading = false;
      if (!adoptHelpers(result)) slot.error = '没有收到助手脚本。';
      return !slot.error;
    }, (error) => {
      if (disposed || mine !== helperSeq) return false;
      slot.loading = false;
      slot.error = errorText(error);
      return false;
    });
  }

  // A story showing bridged plates reads itself again, so their helper scripts follow the change.
  async function refreshBridged() {
    if (bridgeOn(state.story)) await refreshStory();
  }

  async function openHelperForm(row) {
    if (state.busy) return;
    const slot = helperSlot();
    let values = { name: '', info: '', content: '', enabled: false };
    if (row) {
      let full = slot.items?.find((item) => item.id === row.id);
      if (!full || full.content === null) {
        const loading = loadHelpers();
        render(); // shows 正在读取 while the code comes in
        await loading;
        if (disposed) return;
        full = slot.items?.find((item) => item.id === row.id);
      }
      if (!full || full.content === null) {
        deskError(slot.error || '没有读到这条脚本的代码，暂时不能编辑。');
        render();
        return;
      }
      values = { name: full.name, info: full.info, content: full.content, enabled: full.enabled };
    }
    slot.form = { id: row ? row.id : null, base: { ...values }, values };
    state.desk.confirm = null;
    focusNext = row ? 'helper-f-code' : 'helper-f-name';
    revealFocus = true;
    render();
  }

  function cancelHelperForm() {
    const slot = state.desk.helpers;
    const form = slot?.form;
    if (!form) return;
    slot.form = null;
    focusNext = form.id ? `helper-edit-${form.id}` : 'helper-new';
    render();
  }

  function helperProblem(v) {
    const name = v.name.trim();
    if (!name) return { text: '先给脚本起个名字。', focus: 'helper-f-name' };
    if (chars(name) > HELPER_NAME_CHARS) return { text: `脚本名称最多 ${HELPER_NAME_CHARS} 个字。`, focus: 'helper-f-name' };
    if (byteLength(v.info.trim()) > HELPER_INFO_BYTES) return { text: '备注超过 2 KiB。', focus: 'helper-f-info' };
    if (!v.content.trim()) return { text: '脚本代码还是空的。', focus: 'helper-f-code' };
    if (byteLength(v.content) > HELPER_CODE_BYTES) return { text: '脚本代码超过 512 KiB。', focus: 'helper-f-code' };
    return null;
  }

  function saveHelperForm() {
    const slot = state.desk.helpers;
    const form = slot?.form;
    if (!form || state.busy) return;
    const problem = helperProblem(form.values);
    if (problem) { blocked(problem); return; }
    const v = form.values;
    const name = v.name.trim();
    const params = { ...(form.id ? { id: form.id } : {}), name, content: v.content, info: v.info.trim(), enabled: v.enabled };
    void act(async () => {
      const result = await invoke('helper.save', params);
      adoptHelpers(result);
      slot.form = null;
      const saved = helperRow(result?.script);
      say(form.id ? `助手脚本「${name}」已保存。` : `已新建助手脚本「${name}」${v.enabled ? '并启用' : ''}。`);
      focusNext = saved ? `helper-edit-${saved.id}` : 'helper-new';
      await refreshBridged();
    }, { scope: 'desk' });
  }

  // Flips locally first, like lorebook entries, so the box does not flicker while the call runs.
  function toggleHelper(row, on) {
    if (state.busy) return;
    row.enabled = on;
    focusNext = `helper-on-${row.id}`;
    void act(async () => {
      try {
        adoptHelpers(await invoke('helper.toggle', { id: row.id, enabled: on }));
      } catch (error) {
        row.enabled = !on;
        throw error;
      }
      say(on ? `已启用助手脚本「${row.name}」。` : `已停用助手脚本「${row.name}」。`);
      await refreshBridged();
    }, { scope: 'desk' });
  }

  function deleteHelper(row) {
    if (state.busy) return;
    void act(async () => {
      adoptHelpers(await invoke('helper.delete', { id: row.id }));
      state.desk.confirm = null;
      if (state.desk.helpers?.form?.id === row.id) state.desk.helpers.form = null;
      say(`已删除助手脚本「${row.name}」。`);
      focusNext = 'helper-new';
      await refreshBridged();
    }, { scope: 'desk' });
  }

  // ---------- stage eight: context preprocessing, chat variables and the asset editors

  const changedOf = (draft) => Object.fromEntries(Object.keys(draft.base)
    .filter((key) => draft.values[key] !== draft.base[key]).map((key) => [key, draft.values[key]]));

  function blocked(problem) {
    deskError(problem.text);
    focusNext = problem.focus;
    revealFocus = true;
    render();
  }

  // ----- 注音过滤 and 前置校准语料: the switches save at once, the rest with their own save button

  function filterDraft(story) {
    const c = filterConfigOf(story);
    return syncDraft('filterCfg', story.id, {
      useBuiltInWords: c.useBuiltInWords, injectHint: c.injectHint,
      customWordsText: c.customWordsText, excludeWordsText: c.excludeWordsText,
    });
  }

  function padDraft(story) {
    const c = paddingConfigOf(story);
    return syncDraft('padCfg', story.id, {
      mode: c.mode, fixedEntryId: c.fixedEntryId, useBuiltInPool: c.useBuiltInPool,
      customCorpusText: c.customCorpusText, customIgnoreInstruction: c.customIgnoreInstruction,
    });
  }

  function toggleFilter(on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = 'filter-enabled';
    configure({ sensitiveFilterConfig: { enabled: on } }, on
      ? '敏感词注音过滤已开启：发送前，命中的词会改写成台湾注音。'
      : '敏感词注音过滤已关闭，上下文按原文发送。');
  }

  function filterProblem(values) {
    if (byteLength(values.customWordsText) > 64 * 1024) return { text: '自定义词条超过 64 KiB。', focus: 'filter-words' };
    if (byteLength(values.excludeWordsText) > 32 * 1024) return { text: '豁免词超过 32 KiB。', focus: 'filter-exclude' };
    return null;
  }

  function saveFilterConfig() {
    const story = state.story;
    const draft = state.desk.filterCfg;
    if (!story || !draft || draft.id !== story.id || held(story) || state.busy || !draftDirty(draft)) return;
    const bad = filterProblem(draft.values);
    if (bad) { blocked(bad); return; }
    focusNext = 'filter-save';
    configure({ sensitiveFilterConfig: changedOf(draft) }, '过滤设定已保存，从下一轮起生效。');
  }

  function togglePadding(on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    focusNext = 'padding-enabled';
    configure({ promptPaddingConfig: { enabled: on } }, on
      ? '前置校准语料已开启：每轮上下文的最前面会先放一段校准语料。'
      : '前置校准语料已关闭。');
  }

  function paddingProblem(values) {
    const builtin = state.lib.paddingCorpus.some((c) => c.id === values.fixedEntryId);
    if (values.mode === 'fixed' && !values.fixedEntryId) return { text: '固定条目模式要先选一段语料。', focus: 'pad-entry' };
    if (values.mode === 'fixed' && builtin && !values.useBuiltInPool) {
      return { text: '选中的固定条目来自内置语料池：启用内置语料池，或改选一段自定义语料。', focus: 'pad-builtin' };
    }
    if (values.mode === 'random' && !values.useBuiltInPool && !customCorpus(values.customCorpusText).length) {
      return { text: '随机抽取需要内置语料池，或至少一段自定义语料。', focus: 'pad-builtin' };
    }
    if (byteLength(values.customCorpusText) > 128 * 1024) return { text: '自定义语料超过 128 KiB。', focus: 'pad-corpus' };
    if (byteLength(values.customIgnoreInstruction) > 2 * 1024) return { text: '忽略提示超过 2 KiB。', focus: 'pad-ignore' };
    return null;
  }

  function savePaddingConfig() {
    const story = state.story;
    const draft = state.desk.padCfg;
    if (!story || !draft || draft.id !== story.id || held(story) || state.busy || !draftDirty(draft)) return;
    const bad = paddingProblem(draft.values);
    if (bad) { blocked(bad); return; }
    focusNext = 'pad-save';
    configure({ promptPaddingConfig: changedOf(draft) }, '语料设定已保存，从下一轮起生效。');
  }

  function trialOf(story) {
    let trial = state.desk.trial;
    if (!trial || trial.id !== story.id) trial = state.desk.trial = { id: story.id, text: '', result: null };
    return trial;
  }

  // A read-only check: it tries the settings as they stand in the form, saved or not.
  function runTrial() {
    const story = state.story;
    if (!story || state.busy) return;
    const trial = trialOf(story);
    const text = trial.text;
    if (!text.trim()) { blocked({ text: '先写一段要试算的文字。', focus: 'filter-try-text' }); return; }
    const draft = state.desk.filterCfg?.id === story.id ? state.desk.filterCfg : null;
    void act(async () => {
      const result = await invoke('filter.preview', { id: story.id, text, ...(draft ? { config: { ...draft.values } } : {}) });
      if (!isPlainObject(result) || typeof result.text !== 'string') throw new Error('没有收到试算结果，请重试。');
      trial.result = {
        text: result.text,
        hits: Math.max(0, intOf(result.hitCount, 0)),
        words: [...new Set(list(result.matchedWords).map(String).filter(Boolean))],
        active: Math.max(0, intOf(result.activeWordCount, 0)),
      };
      focusNext = 'filter-try';
    }, { scope: 'desk' });
  }

  // ----- chat_variables

  function varsSlot(story) {
    let slot = state.desk.vars;
    if (!slot || slot.id !== story.id) slot = state.desk.vars = { id: story.id, edit: null, add: null, filter: '' };
    return slot;
  }

  const varText = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');

  function openVarEdit(key, value) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const slot = varsSlot(story);
    slot.edit = { key, text: value, base: value };
    slot.add = null;
    state.desk.ask = null;
    focusNext = 'var-text';
    render();
  }

  function cancelVarEdit() {
    const slot = state.desk.vars;
    const edit = slot?.edit;
    if (!edit) return;
    slot.edit = null;
    focusNext = `var-edit-${edit.key}`;
    render();
  }

  function saveVarEdit() {
    const slot = state.desk.vars;
    const edit = slot?.edit;
    if (!edit || state.busy) return;
    if (edit.text === edit.base && !list(state.story?.helperJsonKeys).includes(edit.key)) { cancelVarEdit(); return; }
    if (byteLength(edit.text) > 16 * 1024) { blocked({ text: '变量值超过 16 KiB。', focus: 'var-text' }); return; }
    deskWrite('vars.set', { key: edit.key, value: edit.text }, {
      message: `变量「${edit.key}」已保存。`, focus: `var-edit-${edit.key}`, after: () => { slot.edit = null; },
    });
  }

  function openVarAdd() {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const slot = varsSlot(story);
    slot.add = { key: '', value: '' };
    slot.edit = null;
    state.desk.ask = null;
    focusNext = 'var-new-key';
    render();
  }

  function cancelVarAdd() {
    const slot = state.desk.vars;
    if (!slot?.add) return;
    slot.add = null;
    focusNext = 'var-add';
    render();
  }

  // A name the {{getvar::…}} macro could not read back is refused here, before the backend sees it.
  function varKeyProblem(key) {
    if (!key) return '先写下变量名。';
    if (chars(key) > MAX_VAR_KEY_CHARS) return `变量名最多 ${MAX_VAR_KEY_CHARS} 个字。`;
    if (/[{}\n]|::/.test(key)) return '变量名里不能有花括号、换行或「::」，否则宏读不到它。';
    if (['__proto__', 'constructor', 'prototype'].includes(key)) return '这个名字是保留字，换一个吧。';
    return '';
  }

  function saveVarAdd() {
    const story = state.story;
    const slot = state.desk.vars;
    const add = slot?.add;
    if (!story || !add || state.busy) return;
    const key = add.key.trim();
    const problem = varKeyProblem(key);
    if (problem) { blocked({ text: problem, focus: 'var-new-key' }); return; }
    if (byteLength(add.value) > 16 * 1024) { blocked({ text: '变量值超过 16 KiB。', focus: 'var-new-value' }); return; }
    const exists = Object.hasOwn(objOf(story.chatVariables), key);
    deskWrite('vars.set', { key, value: add.value }, {
      message: exists ? `已覆盖变量「${key}」的值。` : `已新增变量「${key}」。`,
      focus: `var-edit-${key}`, after: () => { slot.add = null; },
    });
  }

  // ----- the card and its greetings

  function cardSlot(story) {
    let slot = state.desk.card;
    if (!slot || slot.id !== story.id) {
      slot = state.desk.card = { id: story.id, open: false, loading: false, error: '', base: null, values: null };
    }
    return slot;
  }

  const copyCard = (card) => ({ ...card, alternateGreetings: [...card.alternateGreetings] });
  const cardDirty = (slot) => Boolean(slot?.values && slot.base)
    && (CARD_TEXT_KEYS.some((key) => slot.values[key] !== slot.base[key])
      || !sameList(slot.values.alternateGreetings, slot.base.alternateGreetings));

  // Like loadTdb: never renders on the way in; the answer renders once it arrives.
  function loadCard() {
    const story = state.story;
    if (!story) return;
    const slot = cardSlot(story);
    slot.loading = true;
    slot.error = '';
    const mine = ++cardSeq;
    invoke('card.get', { id: story.id }).then((result) => {
      if (disposed || mine !== cardSeq || state.desk.card !== slot) return;
      slot.loading = false;
      const card = cardData(result);
      if (card) {
        slot.base = card;
        slot.values = copyCard(card);
      } else {
        slot.error = '没有收到角色卡内容。';
      }
      render();
    }, (error) => {
      if (disposed || mine !== cardSeq || state.desk.card !== slot) return;
      slot.loading = false;
      slot.error = errorText(error);
      render();
    });
  }

  // Folding the editor keeps an unsaved draft; it is still there when the editor opens again.
  function toggleCardEdit() {
    const story = state.story;
    if (!story || state.busy) return;
    const slot = cardSlot(story);
    slot.open = !slot.open;
    focusNext = 'card-edit';
    if (slot.open && !slot.values) loadCard();
    render();
  }

  function resetCard() {
    const slot = state.desk.card;
    if (!slot?.base || state.busy) return;
    slot.values = copyCard(slot.base);
    focusNext = 'card-save';
    say('已放弃未保存的改动。');
    render();
  }

  function addGreeting() {
    const slot = state.desk.card;
    if (!slot?.values || state.busy) return;
    if (slot.values.alternateGreetings.length >= 32) { blocked({ text: '备用开场白最多 32 条。', focus: 'card-f-greet-add' }); return; }
    slot.values.alternateGreetings.push('');
    focusNext = `card-f-greet-${slot.values.alternateGreetings.length - 1}`;
    revealFocus = true;
    render();
  }

  function removeGreeting(index) {
    const slot = state.desk.card;
    if (!slot?.values || state.busy) return;
    slot.values.alternateGreetings.splice(index, 1);
    const left = slot.values.alternateGreetings.length;
    focusNext = left ? `card-f-greet-del-${Math.min(index, left - 1)}` : 'card-f-greet-add';
    announce(`已移除第 ${index + 1} 条备用开场白，保存后生效。`);
    render();
  }

  function saveCard() {
    const story = state.story;
    const slot = state.desk.card;
    if (!story || !slot?.values || slot.id !== story.id || held(story) || state.busy || !cardDirty(slot)) return;
    const values = slot.values;
    const name = values.name.trim();
    if (!name) { blocked({ text: '角色名不能为空。', focus: 'card-f-name' }); return; }
    if (chars(name) > 120) { blocked({ text: '角色名最多 120 个字。', focus: 'card-f-name' }); return; }
    // A blank greeting would open a story on nothing; it is left out rather than saved.
    const greetings = values.alternateGreetings.filter((g) => g.trim());
    const dropped = values.alternateGreetings.length - greetings.length;
    const patch = {};
    for (const key of CARD_TEXT_KEYS) if (values[key] !== slot.base[key]) patch[key] = key === 'name' ? name : values[key];
    if (!sameList(greetings, slot.base.alternateGreetings)) patch.alternateGreetings = greetings;
    if (!Object.keys(patch).length) {
      values.alternateGreetings = greetings;
      render();
      return;
    }
    deskWrite('card.update', { patch }, {
      message: `角色卡已保存，从下一楼起生效；已经写好的楼层不会改写。${dropped ? `空白的备用开场白（${dropped} 条）没有保存。` : ''}`,
      focus: 'card-save',
      after: (result) => {
        const card = cardData(result?.card) ?? { ...values, name, alternateGreetings: greetings };
        slot.base = card;
        slot.values = copyCard(card);
      },
    });
  }

  // ----- the card's own lorebook

  function cardBookSlot(story) {
    let slot = state.desk.cardBook;
    if (!slot || slot.id !== story.id) slot = state.desk.cardBook = { id: story.id, open: false, loading: false, error: '', data: null };
    return slot;
  }

  const bookData = (raw) => (isPlainObject(raw) && Array.isArray(raw.entries)
    ? { name: str(raw.name), entries: raw.entries.filter((e) => isPlainObject(e) && e.uid != null) }
    : null);

  function loadCardBook() {
    const story = state.story;
    if (!story) return;
    const slot = cardBookSlot(story);
    slot.loading = true;
    slot.error = '';
    const mine = ++cardBookSeq;
    invoke('card.lorebook.get', { id: story.id })
      .then((raw) => readChunkedJson(raw, () => !disposed && mine === cardBookSeq && state.desk.cardBook === slot))
      .then((result) => {
      if (disposed || mine !== cardBookSeq || state.desk.cardBook !== slot) return;
      slot.loading = false;
      const data = bookData(result);
      if (data) slot.data = data;
      else slot.error = '没有收到内置世界书。';
      render();
    }, (error) => {
      if (disposed || mine !== cardBookSeq || state.desk.cardBook !== slot) return;
      slot.loading = false;
      slot.error = errorText(error);
      render();
    });
  }

  function toggleCardBook() {
    const story = state.story;
    if (!story || state.busy) return;
    const slot = cardBookSlot(story);
    slot.open = !slot.open;
    focusNext = 'cardlore-open';
    const form = state.desk.loreForm;
    if (!slot.open && form?.scope === 'card' && !draftDirty(form)) state.desk.loreForm = null;
    if (slot.open && !slot.data) loadCardBook();
    render();
  }

  // A card without a lorebook of its own: the editor opens straight on its first entry.
  function newCardBook() {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const slot = cardBookSlot(story);
    slot.open = true;
    if (!slot.data) loadCardBook();
    openLoreForm('card', 'embedded', null);
  }

  // card.lorebook.* answer { view, lorebook? }; without the book, it is read again.
  function cardBookWrite(method, extra, { message, focus, after } = {}) {
    const story = state.story;
    const slot = story ? cardBookSlot(story) : null;
    return deskWrite(method, extra, {
      message, focus,
      after: (result) => {
        const data = bookData(result?.lorebook);
        if (data && slot) slot.data = data;
        else loadCardBook();
        after?.(result);
      },
    });
  }

  function toggleCardEntry(entry, on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const slot = cardBookSlot(story);
    entry.enabled = on;
    void act(async () => {
      try {
        const params = { id: story.id, revision: story.revision, uid: String(entry.uid), enabled: on };
        const { view: result, seq } = await call('card.lorebook.toggleEntry', params);
        const view = viewIn(result);
        if (view) applyView(view, seq);
        const data = bookData(result?.lorebook);
        if (data) slot.data = data;
      } catch (error) {
        entry.enabled = !on;
        throw error;
      }
    }, { refresh: true, scope: 'desk' });
  }

  // ----- lorebook entries: one form serves the library's books and the card's own

  const loreBack = (scope, bookId, uid) => (scope === 'card'
    ? uid == null ? 'cardlore-new' : `cardlore-edit-${uid}`
    : uid == null ? `lore-new-${bookId}` : `lore-edit-${bookId}:${uid}`);

  function openLoreForm(scope, bookId, entry) {
    if (state.busy) return;
    const base = loreDraft(entry);
    state.desk.loreForm = { scope, bookId, uid: entry ? String(entry.uid) : null, base, values: { ...base }, keep: loreKeep(entry) };
    state.desk.confirm = null;
    focusNext = 'lf-comment';
    revealFocus = true;
    render();
  }

  function cancelLoreForm() {
    const form = state.desk.loreForm;
    if (!form) return;
    state.desk.loreForm = null;
    focusNext = loreBack(form.scope, form.bookId, form.uid);
    render();
  }

  function loreProblem(v) {
    if (!v.constant && !splitKeys(v.keysText).length) {
      return { text: '绿灯词条至少要一个关键词；不需要关键词的话，改成蓝灯常驻。', focus: 'lf-keys' };
    }
    if (!v.content.trim()) return { text: '词条内容不能为空。', focus: 'lf-content' };
    if (byteLength(v.content) > 128 * 1024) return { text: '词条内容超过 128 KiB。', focus: 'lf-content' };
    if (v.position === 'in_chat' && !inRange(v.depth, 0, 99)) return { text: '深度要填 0 到 99 之间的整数。', focus: 'lf-depth' };
    if (v.position === 'outlet' && !v.outletName.trim()) return { text: '放进出口的词条要写出口名称。', focus: 'lf-outlet' };
    if (!isInt(v.order) || Number(v.order) < -10000 || Number(v.order) > 100000) {
      return { text: '顺序要填 -10000 到 100000 之间的整数。', focus: 'lf-order' };
    }
    return null;
  }

  // Only the fields the backend's entry schema knows go out; anything else would be refused.
  function saveLoreForm() {
    const form = state.desk.loreForm;
    if (!form || state.busy) return;
    const v = form.values;
    const bad = loreProblem(v);
    if (bad) { blocked(bad); return; }
    const entry = {
      ...form.keep,
      ...(form.uid == null ? {} : { uid: form.uid }),
      comment: v.comment.trim(), keys: splitKeys(v.keysText), constant: v.constant, content: v.content,
      order: Number(v.order), position: v.position,
      ...(v.position === 'outlet' ? { outletName: v.outletName.trim() } : {}),
      depth: inRange(v.depth, 0, 99) ? Number(v.depth) : Number(form.base.depth), role: v.role,
      preventRecursion: v.preventRecursion, excludeRecursion: v.excludeRecursion,
    };
    const name = entry.comment || entry.keys[0] || '未命名词条';
    const message = form.uid == null ? `已新增词条「${name}」。` : `词条「${name}」已保存。`;
    const back = loreBack(form.scope, form.bookId, form.uid);
    if (form.scope === 'card') {
      cardBookWrite('card.lorebook.saveEntry', { entry }, {
        message: `${message}内置世界书改动从下一楼起生效。`, focus: back, after: () => { state.desk.loreForm = null; },
      });
      return;
    }
    void act(async () => {
      await keepDetail('lorebook', form.bookId, await invoke('lorebook.saveEntry', { id: form.bookId, entry }));
      state.desk.loreForm = null;
      say(message);
      focusNext = back;
      refreshLibrarySoon();
    }, { scope: 'desk' });
  }

  function deleteLoreEntry(scope, bookId, entry, name) {
    const uid = String(entry.uid);
    const dropForm = () => {
      const form = state.desk.loreForm;
      if (form?.scope === scope && form.bookId === bookId && form.uid === uid) state.desk.loreForm = null;
    };
    if (scope === 'card') {
      cardBookWrite('card.lorebook.deleteEntry', { uid }, {
        message: `已删除内置词条「${name}」。`, focus: 'cardlore-new', after: () => { state.desk.confirm = null; dropForm(); },
      });
      return;
    }
    void act(async () => {
      await keepDetail('lorebook', bookId, await invoke('lorebook.deleteEntry', { id: bookId, uid }));
      state.desk.confirm = null;
      dropForm();
      say(`已删除词条「${name}」。`);
      focusNext = `lore-new-${bookId}`;
      refreshLibrarySoon();
    }, { scope: 'desk' });
  }

  // A write that answers without the detail reads it again, so the open shelf never goes stale.
  async function keepDetail(kind, id, detail) {
    const key = kind === 'preset' ? 'prompts' : 'entries';
    const parsed = await readChunkedJson(detail);
    const fresh = Array.isArray(parsed?.[key]) ? parsed : await readChunkedJson(await invoke(KINDS[kind].get, { id }));
    if (Array.isArray(fresh?.[key])) state.desk.details.set(detailKey(kind, id), fresh);
  }

  function openBookNew() {
    if (state.busy) return;
    state.desk.bookNew = { name: '' };
    focusNext = 'book-new-name';
    render();
  }

  function cancelBookNew() {
    state.desk.bookNew = null;
    focusNext = 'book-new';
    render();
  }

  function createBook() {
    const draft = state.desk.bookNew;
    if (!draft || state.busy) return;
    const name = draft.name.trim();
    const problem = !name ? '先给世界书起个名字。' : chars(name) > 120 ? '世界书名称最多 120 个字。' : '';
    if (problem) { blocked({ text: problem, focus: 'book-new-name' }); return; }
    void act(async () => {
      const result = await invoke('lorebook.create', { name });
      applyLibrary(result);
      state.desk.bookNew = null;
      const id = str(result?.lorebook?.id);
      say(`已新建世界书「${name}」。在下面添加第一条词条，再到「本故事」里挂上它。`);
      if (!id) { focusNext = 'book-new'; return; }
      state.desk.expanded = { kind: 'lorebook', id };
      state.desk.filter = '';
      state.desk.confirm = null;
      await keepDetail('lorebook', id, result.lorebook);
      focusNext = `lore-new-${id}`;
      revealFocus = true;
    }, { scope: 'desk' });
  }

  // ----- global regex

  function openRegexForm(script) {
    if (state.busy) return;
    const base = regexDraft(script);
    const s = objOf(script);
    state.desk.regexForm = {
      id: script ? script.id : null, base, values: { ...base },
      // Places beyond 玩家输入 and AI 输出, and switches the form does not show, go back unchanged.
      keep: {
        extra: list(s.placement).map(Number).filter((p) => Number.isInteger(p) && p !== 1 && p !== 2),
        ...(typeof s.disabled === 'boolean' ? { disabled: s.disabled } : {}),
        ...(Number.isInteger(s.substituteRegex) ? { substituteRegex: s.substituteRegex } : {}),
        ...(Array.isArray(s.trimStrings) ? { trimStrings: s.trimStrings.map(String) } : {}),
      },
    };
    state.desk.confirm = null;
    focusNext = 'rf-name';
    revealFocus = true;
    render();
  }

  function cancelRegexForm() {
    const form = state.desk.regexForm;
    if (!form) return;
    state.desk.regexForm = null;
    focusNext = form.id ? `regex-edit-${form.id}` : 'regex-new';
    render();
  }

  function regexFormProblem(form) {
    const v = form.values;
    const name = v.scriptName.trim();
    const depthBad = (text) => text.trim() !== '' && !isInt(text);
    if (!name) return { text: '先给这条正则起个名字。', focus: 'rf-name' };
    if (chars(name) > 120) return { text: '规则名称最多 120 个字。', focus: 'rf-name' };
    const find = regexProblem(v.findRegex);
    if (find) return { text: find, focus: 'rf-find' };
    if (byteLength(v.replaceString) > 512 * 1024) return { text: '替换文本超过 512 KiB。', focus: 'rf-replace' };
    if (!v.user && !v.ai && !form.keep.extra.length) return { text: '至少勾选一个作用位置。', focus: 'rf-user' };
    if (depthBad(v.minDepth)) return { text: '最小深度要填整数，或者留空。', focus: 'rf-min' };
    if (depthBad(v.maxDepth)) return { text: '最大深度要填整数，或者留空。', focus: 'rf-max' };
    if (v.minDepth.trim() && v.maxDepth.trim() && Number(v.minDepth) > Number(v.maxDepth)) {
      return { text: '最小深度不能大于最大深度。', focus: 'rf-min' };
    }
    return null;
  }

  function saveRegexForm() {
    const form = state.desk.regexForm;
    if (!form || state.busy) return;
    const bad = regexFormProblem(form);
    if (bad) { blocked(bad); return; }
    const v = form.values;
    const name = v.scriptName.trim();
    const { extra, ...keep } = form.keep;
    const depth = (text) => (text.trim() === '' ? null : Number(text));
    const params = {
      ...keep,
      ...(form.id ? { id: form.id } : {}),
      scriptName: name, findRegex: v.findRegex, replaceString: v.replaceString,
      placement: [...new Set([...(v.user ? [1] : []), ...(v.ai ? [2] : []), ...extra])].sort((a, b) => a - b),
      markdownOnly: v.scope === 'display', promptOnly: v.scope === 'prompt',
      minDepth: depth(v.minDepth), maxDepth: depth(v.maxDepth),
    };
    void act(async () => {
      const result = await invoke('regex.save', params);
      applyLibrary(result);
      state.desk.regexForm = null;
      const id = str(result?.rule?.id) || form.id;
      say(form.id ? `已更新正则「${name}」。` : `已新建正则「${name}」，对所有故事生效。`);
      focusNext = id ? `regex-edit-${id}` : 'regex-new';
    }, { scope: 'desk' });
  }

  // ----- preset prompts

  const promptBack = (presetId, identifier) => (identifier == null ? `prompt-new-${presetId}` : `prompt-edit-${presetId}:${identifier}`);

  function openPromptForm(presetId, prompt) {
    if (state.busy) return;
    const base = promptDraft(prompt);
    state.desk.promptForm = {
      presetId, identifier: prompt ? prompt.identifier : null, marker: prompt?.marker === true,
      base, values: { ...base }, keepContent: textOf(prompt?.content),
    };
    state.desk.confirm = null;
    focusNext = 'pf-name';
    revealFocus = true;
    render();
  }

  function cancelPromptForm() {
    const form = state.desk.promptForm;
    if (!form) return;
    state.desk.promptForm = null;
    focusNext = promptBack(form.presetId, form.identifier);
    render();
  }

  function promptProblem(form) {
    const v = form.values;
    if (!v.name.trim()) return { text: '先给这条提示词起个名字。', focus: 'pf-name' };
    if (!form.marker && !v.content.trim()) return { text: '提示词内容不能为空。', focus: 'pf-content' };
    if (byteLength(v.content) > 128 * 1024) return { text: '提示词内容超过 128 KiB。', focus: 'pf-content' };
    if (v.position === '1' && !inRange(v.depth, 0, 9999)) return { text: '深度要填 0 到 9999 之间的整数。', focus: 'pf-depth' };
    if (!isInt(v.order)) return { text: '顺序要填整数。', focus: 'pf-order' };
    return null;
  }

  function savePromptForm() {
    const form = state.desk.promptForm;
    if (!form || state.busy) return;
    const bad = promptProblem(form);
    if (bad) { blocked(bad); return; }
    const v = form.values;
    const name = v.name.trim();
    // A placeholder's text is filled in at send time; its stored text goes back untouched.
    const params = {
      id: form.presetId, ...(form.identifier ? { identifier: form.identifier } : { enabled: true }),
      name, role: v.role, content: form.marker ? form.keepContent : v.content,
      injectionPosition: Number(v.position),
      injectionDepth: inRange(v.depth, 0, 9999) ? Number(v.depth) : Number(form.base.depth),
      injectionOrder: Number(v.order),
    };
    void act(async () => {
      await keepDetail('preset', form.presetId, await invoke('preset.savePrompt', params));
      state.desk.promptForm = null;
      say(form.identifier ? `提示词「${name}」已保存。` : `已新增提示词「${name}」，排在这份预设的末尾。`);
      focusNext = promptBack(form.presetId, form.identifier);
      refreshLibrarySoon();
    }, { scope: 'desk' });
  }

  function deletePrompt(presetId, prompt, name) {
    void act(async () => {
      await keepDetail('preset', presetId, await invoke('preset.deletePrompt', { id: presetId, identifier: prompt.identifier }));
      state.desk.confirm = null;
      const form = state.desk.promptForm;
      if (form?.presetId === presetId && form.identifier === prompt.identifier) state.desk.promptForm = null;
      say(`已删除提示词「${name}」。`);
      focusNext = `prompt-new-${presetId}`;
      refreshLibrarySoon();
    }, { scope: 'desk' });
  }

  // Escape closes an untouched editor; a changed one is never thrown away by a stray key.
  function editorEscape(focus) {
    const desk = state.desk;
    const editors = [
      [desk.loreForm, 'lf-', () => draftDirty(desk.loreForm), cancelLoreForm],
      [desk.regexForm, 'rf-', () => draftDirty(desk.regexForm), cancelRegexForm],
      [desk.promptForm, 'pf-', () => draftDirty(desk.promptForm), cancelPromptForm],
      [desk.bookNew, 'book-new-', () => Boolean(desk.bookNew.name.trim()), cancelBookNew],
      [desk.vars?.edit, 'var-text', () => desk.vars.edit.text !== desk.vars.edit.base, cancelVarEdit],
      [desk.vars?.add, 'var-new-', () => Boolean(desk.vars.add.key.trim() || desk.vars.add.value), cancelVarAdd],
      [desk.card?.open && desk.card.values, 'card-f-', () => cardDirty(desk.card), toggleCardEdit],
      [desk.helpers?.form, 'helper-f-', () => draftDirty(desk.helpers.form), cancelHelperForm],
    ];
    const hit = editors.find(([open, prefix]) => open && focus.startsWith(prefix));
    if (!hit) return false;
    if (!hit[2]()) hit[3]();
    return true;
  }

  // Handle only keys originating in this reader. Other Host tabs, overlays, selections and
  // IME composition retain the arrows. Reaching the last saved candidate never calls regenerate.
  function readerArrow(event) {
    const story = state.story;
    if (!story || state.view !== 'reader' || state.loading || state.preview || state.desk.open || helperMode === 'full' ||
        state.edit || state.stateEdit || state.confirmUndo || state.floorAsk || state.draftAsk ||
        state.qrfAsk || state.autoSend || proposal || confirmations.length || sendHeld(story)) return;
    if (!event.isTrusted || event.defaultPrevented || event.repeat || composingAction ||
        event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey ||
        event.shiftKey || draftBox.value || doc.getSelection()?.isCollapsed === false ||
        container.getSelection?.()?.isCollapsed === false) return;
    const modal = 'dialog[open], [aria-modal="true"]';
    if ([...doc.querySelectorAll(modal)].some(node => !node.contains(root) && node.getClientRects().length)) return;
    const back = event.target === draftBox ? 'draft' : event.target === scroller ? 'manuscript' : null;
    if (!back) return;
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    const last = story.floors.at(-1);
    if (!last && greetingTotal(story) > 1) {
      event.preventDefault();
      const next = (greetingAt(story) + greetingTotal(story) + step) % greetingTotal(story);
      switchGreeting(next - greetingAt(story), back);
    } else if (last && !last.userOnly && candidateTotal(last) > 1) {
      const next = candidateAt(last) + step;
      if (next < 0 || next >= candidateTotal(last)) return;
      event.preventDefault();
      pickCandidate(last, next, back);
    }
  }

  root.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return readerArrow(event);
    if (event.key !== 'Escape') return;
    if (state.preview) {
      event.stopPropagation();
      closePreview();
    } else if (state.desk.open) {
      // A search field clears itself first.
      if (event.target?.type === 'search' && event.target.value) return;
      event.stopPropagation();
      const confirm = state.desk.confirm;
      const focus = event.target?.getAttribute?.('data-focus') ?? '';
      const cell = state.desk.tdb?.edit;
      const add = state.desk.tdb?.add;
      if (state.desk.ask) cancelDeskAsk();
      else if (confirm) cancelDelete(confirm.kind, confirm.id);
      // A changed cell or a half-filled new row is never thrown away by a stray Escape.
      else if (cell && focus === 'tdb-cell-text') { if (cell.text === cell.base) cancelCell(); }
      else if (add && focus.startsWith('tdb-add-')) { if (!add.cells.some((c) => c.trim())) cancelAddRow(); }
      else if (!editorEscape(focus)) closeDesk();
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

  // A chunked upload under way: which chunk is going out, as text and as an ink level.
  function uploadLine(scope) {
    const up = state.upload;
    if (!up || up.scope !== scope) return null;
    const text = up.committing ? '分片已全部送达，正在导入…' : `正在分片上传（${Math.min(up.sent + 1, up.total)}/${up.total}）…`;
    const fill = h('span');
    fill.style.width = `${((up.total ? up.sent / up.total : 0) * 100).toFixed(1)}%`;
    return h('div', { class: 'ts-upload' },
      h('p', { class: 'ts-hint', 'aria-hidden': 'true', text }),
      h('div', {
        class: 'ts-meter', role: 'progressbar', 'aria-label': '上传进度',
        'aria-valuemin': '0', 'aria-valuemax': String(up.total), 'aria-valuenow': String(up.sent), 'aria-valuetext': text,
      }, fill));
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

  // Delay srcdoc construction too. Native loading="lazy" still constructs both sandbox documents.
  // Observe only after the initial jump to the end, never while the manuscript is being assembled.
  const deferredPlates = new Map();
  const plateObserver = typeof win.IntersectionObserver === 'function' ? new win.IntersectionObserver(entries => {
    for (const entry of entries) {
      if (disposed || !entry.isIntersecting || !scroller.contains(entry.target)) continue;
      deferredPlates.get(entry.target)?.();
    }
  }, { root: scroller, rootMargin: '400px 0px' }) : null;
  let plateFrame = 0;
  function resetDeferredPlates() {
    if (plateFrame) win.cancelAnimationFrame(plateFrame);
    plateFrame = 0;
    plateObserver?.disconnect();
    deferredPlates.clear();
  }
  function observePlates() {
    if (!deferredPlates.size) return;
    const attach = () => {
      plateFrame = 0;
      for (const plate of deferredPlates.keys()) plateObserver.observe(plate);
    };
    if (!win.requestAnimationFrame) return attach();
    plateFrame = win.requestAnimationFrame(() => { plateFrame = win.requestAnimationFrame(attach); });
  }

  // Switching to source redraws only this plate so other panels retain their script state.
  function sandboxPlate(story, place, index, seg) {
    const widget = seg.kind === 'widget';
    // Only a panel whose scripts already run gets the bridge; a static plate stays script-free.
    const bridged = widget && bridgeOn(story);
    const key = `${story.id}:${place}:${index}`;
    const sizeKey = `${key}:${seg.html.length}`;
    const handKey = `${story.cardId ?? story.id}:${widget ? 'widget' : 'html'}:${typeof seg.title === 'string' ? seg.title.trim().slice(0, 120) : ''}`;
    const focus = `sandbox-${place}-${index}`;
    const title = (typeof seg.title === 'string' && seg.title.trim()) || (widget ? '美化面板' : '排版块');
    const seal = bridged ? '交互沙箱' : widget ? '空源沙箱' : '静态沙箱';
    const sealTip = bridged
      ? '面板脚本在空源沙箱里运行，只能访问已授权的网络资源。点按面板后，它可以把建议填进输入框、更新状态与变量。'
      : widget ? '面板只能加载已授权的外部图片，读不到书房数据。' : '只显示排版和许可的图片，卡片里的脚本一律不运行。';
    const plate = h('figure', {
      class: `ts-sandbox${widget ? ' is-widget' : ''}${bridged ? ' is-bridge' : ''}`, 'aria-label': `${title}，${seal}`,
    });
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

    function draw(defer = false, reservedHeight = '') {
      if (deferredPlates.delete(plate)) plateObserver.unobserve(plate);
      if (token) {
        sandboxFrames.delete(token);
        forgetFrame(token);
      }
      token = '';
      const source = state.sandboxSource.has(key);
      let body;
      if (source) {
        body = h('pre', { class: 'ts-sandbox-src', tabindex: '0', 'aria-label': `${title}的源码`, text: seg.html });
      } else if (defer) {
        body = h('div', { class: 'ts-sandbox-stage ts-plate-wait', 'aria-hidden': 'true' });
        body.style.height = (plateSizesNow().get(handKey)?.height ?? sandboxHeights.get(sizeKey) ?? SANDBOX_START) + 'px';
        deferredPlates.set(plate, () => draw(false, body.style.height));
      } else {
        token = randomToken();
        // A plate redrawn alone after a quiet revision bakes in the story as it is now.
        const now = state.story?.id === story.id ? state.story : story;
        const size = plateSizesNow().get(handKey) ?? null;
        const frame = sandboxFrame(token, seg.html, widget, `${title}（${seal}）`, sizeKey, bridged ? { story: now, place } : null, now.imageHosts,
          bridgeOn(now) && accessOf(now).openHttps !== false, Boolean(size));
        body = plateStage(frame, token, sizeKey, handKey, size, title);
        if (reservedHeight && !size) frame.style.height = reservedHeight;
      }
      plate.replaceChildren(
        h('figcaption', { class: 'ts-sandbox-head' },
          h('span', { class: 'ts-sandbox-title', text: title }),
          h('span', { class: 'ts-sandbox-seal', title: sealTip, text: seal }),
          h('button', {
            class: 'ts-mini ts-sandbox-toggle', type: 'button', 'data-focus': focus, onclick: toggle,
            title: source ? '回到沙箱里的显示效果' : '以纯文本查看这段 HTML，不会运行其中的任何代码',
            text: source ? '返回视图' : '查看源码',
          })),
        body);
    }

    const floor = place === 'open' ? 0 : Number(String(place).replace(/^input-/, ''));
    // Several panels in one long reply must not bypass lazy loading as a group.
    const eager = floor >= lastIndex(story) - 1 && index === 0 && pendingScroll?.floor == null;
    draw(Boolean(plateObserver) && !eager);
    return plate;
  }

  // The frame's mount on its plate, with a grip on the bottom edge (height) and one in the corner
  // (height and width). A size set by hand fixes the frame: the card's document fills it and scrolls
  // inside. Double-click or Escape on a grip goes back to the content's own height and the full width.
  function plateStage(frame, token, sizeKey, handKey, size, title) {
    const stage = h('div', { class: 'ts-sandbox-stage' });
    let current = size, start = null;
    const widthLimit = () => {
      const plate = stage.parentElement;
      if (!plate || typeof win.getComputedStyle !== 'function') return Infinity;
      const style = win.getComputedStyle(stage);
      const free = plate.clientWidth - (parseFloat(style.marginLeft) || 0) - (parseFloat(style.marginRight) || 0);
      return free > 0 ? Math.max(PLATE_MIN_W, Math.floor(free)) : Infinity;
    };
    function apply(next, persist) {
      const wasFixed = current !== null;
      if (next) {
        const height = Math.round(Math.min(Math.max(next.height, PLATE_MIN_H), SANDBOX_MAX));
        const limit = widthLimit();
        const width = next.width === null || next.width >= limit - 1 ? null : Math.round(Math.max(PLATE_MIN_W, next.width));
        current = { height, width };
        frame.setAttribute('data-fit', 'fixed');
        frame.style.height = `${height}px`;
        if (width === null) stage.style.removeProperty('width');
        else stage.style.setProperty('width', `${width}px`);
      } else {
        current = null;
        frame.removeAttribute('data-fit');
        stage.style.removeProperty('width');
        frame.style.height = `${sandboxHeights.get(sizeKey) ?? SANDBOX_START}px`;
      }
      stage.classList.toggle('is-sized', current !== null);
      const text = current === null ? '自动高度' : `${current.height} 像素高${current.width === null ? '' : `，${current.width} 像素宽`}`;
      heightGrip.setAttribute('aria-valuetext', text);
      cornerGrip.setAttribute('aria-valuetext', text);
      // The shell learns the new mode only on a change; a fixed frame built that way already knows.
      if (wasFixed !== (current !== null)) frame.contentWindow?.postMessage({ type: SANDBOX_FIT, token, fixed: current !== null }, '*');
      if (persist) rememberPlate(handKey, current);
    }
    const measure = () => {
      const rect = frame.getBoundingClientRect();
      start = { height: rect.height, width: current?.width ?? null, box: stage.getBoundingClientRect().width };
    };
    const heightGrip = h('div', {
      class: 'ts-plate-grip ts-frame-grip', role: 'separator', 'aria-orientation': 'horizontal', tabindex: '0',
      'aria-label': `${title}的高度`, title: '拖动调整面板高度，双击恢复自动',
      'aria-description': '上下方向键调整高度，按住 Shift 调得更快，Esc 恢复自动高度',
      onpointerdown: (event) => gripDrag(heightGrip, event, (dx, dy) => apply({ height: start.height + dy, width: start.width }, false),
        () => apply(current, true), measure),
      onkeydown: (event) => {
        const next = gripStep(event, frame.getBoundingClientRect().height, PLATE_MIN_H, SANDBOX_MAX);
        if (next === undefined) return;
        apply(next === null ? null : { height: next, width: current?.width ?? null }, true);
        announce(next === null ? '面板恢复自动高度' : `面板高度 ${current.height} 像素`);
      },
      ondblclick: () => apply(null, true),
    });
    const cornerGrip = h('div', {
      class: 'ts-plate-corner ts-frame-grip', role: 'separator', tabindex: '0',
      'aria-label': `${title}的大小`, title: '拖动调整面板宽度和高度，双击恢复自动',
      'aria-description': '左右方向键调整宽度，按住 Shift 调得更快，Esc 恢复自动大小',
      onpointerdown: (event) => gripDrag(cornerGrip, event,
        (dx, dy) => apply({ height: start.height + dy, width: start.box + dx }, false), () => apply(current, true), measure),
      onkeydown: (event) => {
        const box = stage.getBoundingClientRect().width;
        const next = gripStep(event, box, PLATE_MIN_W, widthLimit(), ['ArrowRight', 'ArrowLeft']);
        if (next === undefined) return;
        apply(next === null ? null : { height: frame.getBoundingClientRect().height, width: next }, true);
        announce(next === null ? '面板恢复自动大小' : current.width === null ? '面板宽度铺满' : `面板宽度 ${current.width} 像素`);
      },
      ondblclick: () => apply(null, true),
    });
    stage.append(frame, heightGrip, cornerGrip);
    if (size) apply(size, false);
    else stage.classList.toggle('is-sized', false);
    return stage;
  }

  // sandbox="allow-scripts" and nothing else: no same-origin, forms, popups, modals, downloads
  // or top navigation. The shell inside holds no card markup, so this frame never navigates.
  // `bridge` bakes in the current snapshot and a fallback for older backends. The
  // opening is floor 0, like SillyTavern's first message.
  function sandboxFrame(token, html, widget, label, sizeKey, bridge = null, imageHosts = [], httpsImages = false, fixed = false) {
    const floorIndex = bridge ? (bridge.place === 'open' ? 0 : Math.max(0, intOf(bridge.place, 0))) : 0;
    const frame = h('iframe', {
      class: 'ts-sandbox-frame', sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', loading: 'lazy',
      title: label, 'data-sandbox': sizeKey, ...(fixed ? { 'data-fit': 'fixed' } : {}),
      srcdoc: buildSandboxDoc(html, {
        token, allowCardScripts: widget, ink: root.dataset.ink, imageHosts, httpsImages, fixed,
        bridge: bridge ? {
          snapshot: { ...bridgeBase(bridge.story).base, floorIndex },
          scripts: bridge.story.helperKey ? [] : activeHelpers(bridge.story),
          resources: { variables: floorVariables(bridge.story) ?? {} },
        } : null,
      }),
    });
    frame.style.height = `${sandboxHeights.get(sizeKey) ?? SANDBOX_START}px`;
    sandboxFrames.set(token, frame);
    if (bridge) {
      const slot = { token, storyId: bridge.story.id, variableKey: variableKey(bridge.story), floorIndex,
        initialCharacter: bridge.story.helperCharacter?.version,
        versions: floorVariables(bridge.story) ? floorVersions() : undefined };
      bridgeFrames.set(token, slot);
      // Both the resource fetch and the nested sandbox load can finish first.
      frame.addEventListener('load', () => {
        if (bridgeFrames.get(token) !== slot) return;
        slot.loaded = true;
        sendFloorVariables(token, slot);
      }, { once: true });
    }
    return frame;
  }

  // Keep the search control mounted while results and covers arrive (including during IME input).
  const shelf = { query: '', page: 0, favorites: false, writing: false, seq: 0, timer: 0, result: null, error: '' };
  const chosenRuns = new Map();
  const covers = new Map();
  const shelfOpen = () => !disposed && state.desk.open && state.desk.tab === 'cards';
  const shelfResults = h('div', { class: 'ts-card-results' });
  const search = h('input', {
    type: 'search', class: 'ts-field', maxlength: '256', autocomplete: 'off', placeholder: '搜索角色名或标签',
    'aria-label': '搜索角色卡', 'data-focus': 'card-search',
    oncompositionstart: () => { composing = true; },
    oncompositionend: () => { composing = false; searchCards(); },
    oninput: (event) => { if (!composing && !event.isComposing) searchCards(); },
  });
  let composing = false;
  function searchCards() {
    shelf.query = search.value;
    requestCards(0, 120);
  }
  let replacing = null;
  function cancelCards() {
    replacing = null;
    win.clearTimeout(shelf.timer);
    shelf.seq++;
  }
  function requestCards(page = shelf.page, delay = 0, focusPage = false) {
    cancelCards();
    shelf.page = page;
    shelf.error = '';
    shelf.result = null;
    deskBody.scrollTop = 0;
    const seq = shelf.seq;
    paintCards();
    shelf.timer = win.setTimeout(async () => {
      if (!shelfOpen() || seq !== shelf.seq) return;
      try {
        const data = await invoke('card.page', {
          query: shelf.query, page, favorites: shelf.favorites, ...(state.story && { storyId: state.story.id }),
        });
        if (!shelfOpen() || seq !== shelf.seq) return;
        shelf.result = data;
        shelf.page = data.page;
        paintCards();
        if (focusPage && !activeElement() && (!doc.activeElement || doc.activeElement === doc.body || doc.activeElement === hostEl))
          shelfResults.querySelector('.ts-page-number')?.focus({ preventScroll: true });
        void loadCovers(data.cards, seq);
      } catch (err) {
        if (!shelfOpen() || seq !== shelf.seq) return;
        shelf.error = errorText(err);
        paintCards();
      }
    }, delay);
  }

  // Only one thumbnail transfer at a time. The Host has four shared download slots.
  let coverQueue = Promise.resolve();
  function loadCovers(cards, seq) {
    coverQueue = coverQueue.then(async () => {
      for (const { avatar, cover } of cards) {
        if (!shelfOpen() || seq !== shelf.seq) return;
        if (!avatar || cover || covers.has(avatar)) continue;
        try {
          const current = () => shelfOpen() && seq === shelf.seq;
          const original = pictures.get(avatar)?.url ?? await readPicture(avatar, current);
          if (!current()) return;
          const img = h('img', { src: original });
          await img.decode();
          if (!current()) return;
          const canvas = h('canvas', { width: 112, height: 112 });
          const side = Math.min(img.naturalWidth, img.naturalHeight);
          canvas.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2,
            (img.naturalHeight - side) / 2, side, side, 0, 0, 112, 112);
          const url = canvas.toDataURL('image/webp', 0.82);
          covers.set(avatar, url);
          if (covers.size > 120) covers.delete(covers.keys().next().value);
          for (const node of shelfResults.querySelectorAll('[data-cover]')) {
            if (node.dataset.cover === avatar) node.replaceChildren(h('img', { src: covers.get(avatar), alt: '' }));
          }
          if (url.startsWith('data:image/webp;base64,')) {
            await invoke('card.cover', { imageId: avatar, data: url.split(',')[1] });
          }
        } catch { /* A missing or undecodable cover keeps its initial. */ }
      }
    });
    return coverQueue;
  }

  async function starCard(card) {
    if (shelf.writing) return;
    shelf.writing = true;
    paintCards();
    try {
      await invoke('card.favorite', { id: card.id, favorite: !card.favorite });
      if (shelfOpen()) requestCards();
    } catch (err) {
      if (shelfOpen()) shelf.error = '收藏未保存。' + errorText(err);
    } finally {
      shelf.writing = false;
      if (shelfOpen()) paintCards();
    }
  }

  function cardRow(card) {
    const runs = state.stories.filter((item) => item.cardId === card.id);
    const chooser = h('select', { class: 'ts-choice', 'aria-label': card.name + '的周目', 'data-focus': 'runs-' + card.id,
      onchange: (event) => chosenRuns.set(card.id, event.target.value) },
      runs.map((run) => h('option', { value: run.id, text: runName(run) + ' · ' + run.count + ' 楼' })));
    chooser.value = runs.find(run => run.id === chosenRuns.get(card.id))?.id ?? card.storyId;
    const cover = card.cover || covers.get(card.avatar);
    return h('li', { class: 'ts-card-row', 'aria-current': card.active ? 'true' : null },
      h('span', { class: 'ts-card-cover', 'data-cover': card.avatar, 'aria-hidden': 'true' },
        cover ? h('img', { src: cover, alt: '' }) : Array.from(card.name.trim())[0] || '·'),
      h('div', { class: 'ts-card-info' },
        h('strong', { title: card.name, text: card.name }),
        card.active ? h('span', { class: 'ts-card-here', text: '当前' }) : null,
        h('small', { text: card.scenario || (card.embedded ? '内嵌世界书 ' + card.embedded + ' 条' : '无内嵌世界书') }),
        runs.length > 1 ? chooser : null,
        state.lib.cardReplacement ? h('button', { type: 'button', class: 'ts-mini', text: '更新角色卡',
          'aria-label': '更新角色卡 ' + card.name, onclick: () => {
            if (state.busy || shelf.writing) return;
            replacing = { id: chooser.value || card.storyId, name: card.name, selections: new Map() };
            deskBody.scrollTop = 0;
            paintCards();
          } }) : null),
      h('button', { type: 'button', class: 'ts-btn ts-card-star', disabled: shelf.writing,
        'data-focus': 'star-' + card.id, 'aria-label': (card.favorite ? '取消收藏 ' : '收藏 ') + card.name,
        'aria-pressed': String(card.favorite), text: card.favorite ? '★' : '☆', onclick: () => starCard(card) }),
      h('button', { type: 'button', class: 'ts-btn', disabled: state.busy, 'data-focus': 'read-' + card.id,
        text: '打开', 'aria-label': '打开 ' + card.name, onclick: () => {
          if (state.busy) return;
          closeDesk();
          openStory(chooser.value || card.storyId);
        } }));
  }

  function previewReplacement(file, update) {
    if (!file || state.busy || update !== replacing) return;
    update.preview = null;
    update.selections.clear();
    update.avatar = update.confirmScripts = false;
    update.filename = file.name;
    paintCards();
    shelfResults.querySelector('input[type="file"]').disabled = true;
    void act(async () => {
      const png = file.type === 'image/png' || /[.]png$/i.test(file.name);
      const kind = png ? 'card_png' : 'card_json';
      if (file.size > uploadMax(kind)) throw Error('文件超过 ' + sizeText(uploadMax(kind)) + ' 的上限。');
      const source = png ? { bytes: new Uint8Array(await file.arrayBuffer()) }
        : await readJsonFile(file, '角色卡', uploadMax(kind));
      if (update !== replacing) return;
      const preview = await chunkedUpload(kind, source, {}, ({ sent, total, committing }) => {
        if (update === replacing) update.status.textContent = committing ? '正在对比各周目…' : '正在上传 ' + sent + ' / ' + total;
      }, update.id);
      if (update !== replacing || !shelfOpen()) return;
      update.preview = preview;
      update.selections = new Map(preview.runs.map(run => [run.id, new Set()]));
      update.avatar = update.confirmScripts = false;
    }, { scope: 'desk' }).finally(() => { if (update === replacing) paintCards(); });
  }

  function commitReplacement(update) {
    if (state.busy || update !== replacing || !update.preview) return;
    const targets = Array.from(update.selections, ([id, fields]) => ({ id, fields: [...fields] })).filter(t => t.fields.length);
    void act(async () => {
      const desk = state.desk, active = state.story?.id;
      const editing = targets.some(t => t.id === active);
      if (editing && (cardDirty(desk.card) || (desk.loreForm?.scope === 'card' && draftDirty(desk.loreForm))))
        throw Error('请先保存或取消当前角色卡和内嵌世界书的修改。');
      const result = await invoke('card.replace', { token: update.preview.token, targets,
        avatar: update.avatar, confirmScripts: update.confirmScripts });
      adoptStories(result.stories);
      if (editing) {
        desk.card = desk.cardBook = null;
        if (desk.loreForm?.scope === 'card') desk.loreForm = null;
        state.preview = null;
        state.qrfFor.delete(active);
        if (state.story?.id === active) {
          stopAssistant();
          state.story = { ...state.story, richBridgeEnabled: false, richDisplayEnabled: false,
            helperAccess: {}, imageHosts: [], ejsEnabled: false, activeHelperScripts: [] };
          render();
        }
      }
      if (shelfOpen() && update === replacing) requestCards();
      if (result.updated.includes(active) && state.story?.id === active) {
        try {
          const { view, seq } = await call('get', { id: active });
          if (state.story?.id === active) applyView(view, seq);
        } catch {
          throw Error('角色卡已保存，重新读取失败。请刷新页面以载入新内容。');
        }
      }
      if (shelfOpen()) desk.notice = { tone: 'info', text: '已更新 ' + result.updated.length + ' 个周目，已写楼层保留。' };
    }, { scope: 'desk', savingPermissions: true });
  }

  function replacementPanel(update) {
    const preview = update.preview;
    const cancel = h('button', { class: 'ts-btn', type: 'button', text: '返回卡库',
      onclick: () => { if (!state.busy) { replacing = null; paintCards(); } } });
    const file = h('input', { type: 'file', accept: '.json,.png', 'aria-label': '选择新版角色卡',
      onchange: () => previewReplacement(file.files?.[0], update) });
    update.status = h('span', { role: 'status', class: 'ts-hint',
      text: preview ? '当前预览文件　' + update.filename : '选择 JSON 或 PNG，先对比再保存。' });
    const panel = h('section', { class: 'ts-replace' },
      h('div', { class: 'ts-row' }, cancel, h('strong', { text: '更新「' + update.name + '」' })),
      file, update.status);
    if (!preview) return panel;
    const apply = h('button', { type: 'button', class: 'ts-btn', onclick: () => commitReplacement(update) });
    const scriptCheck = h('input', { type: 'checkbox', checked: update.confirmScripts,
      onchange: () => { update.confirmScripts = scriptCheck.checked; sync(); } });
    const warning = h('label', {}, scriptCheck, ' 我已核对来源，确认替换助手脚本');
    function sync() {
      const chosen = [...update.selections.values()].filter(set => set.size);
      const scripts = chosen.some(set => set.has('tavernHelperScripts'));
      warning.hidden = !scripts;
      if (!scripts) update.confirmScripts = scriptCheck.checked = false;
      apply.disabled = (!chosen.length && !update.avatar) || (scripts && !update.confirmScripts);
      apply.textContent = '确认更新 ' + (update.avatar ? preview.runs.length : chosen.length) + ' 个周目';
    }
    panel.append(h('p', { class: 'ts-hint', text: '下方仅显示首处差异附近的节选。勾选各周目要替换的字段，未勾选的保留。已写楼层和聊天变量保留。更新卡片内容会清除待用提纲，关闭该周目的美化、助手、EJS 和网络授权，信任新版后可重新开启。预览 5 分钟内有效。' }));
    if (preview.avatar) panel.append(h('label', {},
      h('input', { type: 'checkbox', checked: update.avatar, onchange: e => { update.avatar = e.target.checked; sync(); } }),
      ' 用 PNG 更新同卡全部周目的共享头像'));
    if (preview.oversizedAvatar) panel.append(h('p', { class: 'ts-hint', text: 'PNG 超过头像上限，将保留原头像。' }));
    const runs = [...preview.runs].sort((a, b) => Number(b.id === update.id) - Number(a.id === update.id));
    for (const run of runs) {
      const selected = update.selections.get(run.id);
      const box = h('fieldset', {}, h('legend', { text: (run.name || '初始周目') + ' · ' + run.count + ' 楼' +
        (run.id === state.story?.id ? ' · 当前' : '') }));
      if (!run.changes.length) box.append('卡片内容相同');
      for (const change of run.changes) {
        const check = h('input', { type: 'checkbox', checked: selected.has(change.field), 'aria-label': change.label,
          onchange: () => { if (check.checked) selected.add(change.field); else selected.delete(change.field); sync(); } });
        box.append(h('label', { class: 'ts-replace-field' }, check, h('strong', { text: change.label }),
          h('span', { text: '原　' + change.before }), h('span', { text: '新　' + change.after })));
      }
      panel.append(box);
    }
    panel.append(warning, apply);
    sync();
    return panel;
  }

  function paintCards() {
    if (!shelfOpen()) return;
    if (replacing) {
      shelfResults.replaceChildren(replacementPanel(replacing));
      return;
    }
    const data = shelf.result;
    const button = (text, onclick, attrs = {}) => h('button', { type: 'button', class: 'ts-btn', text, onclick, ...attrs });
    if (!data) {
      shelfResults.replaceChildren(shelf.error
        ? h('p', { role: 'alert' }, shelf.error, button('重试', () => requestCards()))
        : h('p', { role: 'status', class: 'ts-hint', text: '读取中…' }));
      return;
    }
    const { page, pageCount, cards, count, total, favoriteCount } = data;
    const pagination = (where) => {
      if (pageCount <= 1) return null;
      const jump = () => {
        const raw = input.value.normalize('NFKC').trim();
        if (!/^[0-9]+$/.test(raw)) {
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          input.select();
          return;
        }
        const number = Math.max(1, Math.min(pageCount, Number(raw)));
        input.value = String(number);
        input.removeAttribute('aria-invalid');
        if (number !== page + 1) requestCards(number - 1, 0, true);
      };
      const input = h('input', { class: 'ts-field ts-page-number', inputmode: 'numeric', type: 'text',
        value: String(page + 1), maxlength: '8', 'aria-label': '跳转页码', title: '输入 1 至 ' + pageCount + ' 的页码，回车跳转',
        oninput: e => e.target.removeAttribute('aria-invalid'),
        onkeydown: e => {
          if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          jump();
        } });
      return h('nav', { class: 'ts-card-nav ts-pager', 'aria-label': '角色卡分页' + where },
        button('上一页', () => requestCards(page - 1), { disabled: page === 0 }),
        h('span', { class: 'ts-jump' }, input, ' / ' + pageCount, button('跳转', jump)),
        button('下一页', () => requestCards(page + 1), { disabled: page + 1 === pageCount }));
    };
    const tab = (label, favorites) => button(label, () => {
      shelf.favorites = favorites;
      requestCards(0);
    }, { 'aria-pressed': String(shelf.favorites === favorites) });
    shelfResults.replaceChildren(
      h('div', { class: 'ts-card-nav' }, tab('全部 · ' + total, false), tab('收藏 · ' + favoriteCount, true),
        h('span', { role: 'status', text: shelf.query.trim() ? '找到 ' + count + ' 张' : '共 ' + count + ' 张' })),
      ...(shelf.error ? [h('p', { role: 'alert', text: shelf.error })] : []),
      ...[pagination('顶部')].filter(Boolean),
      cards.length ? h('ul', { class: 'ts-card-list', 'aria-label': '角色卡列表' }, cards.map(cardRow))
        : h('p', { class: 'ts-hint', text: !total ? '从「新故事」导入角色卡。'
          : shelf.favorites && !shelf.query.trim() ? '在「全部」中点 ☆ 收藏角色卡。' : '没有匹配的角色卡。' }),
      ...[pagination('底部')].filter(Boolean));
  }

  const cardPanel = h('section', { class: 'ts-card-library' },
    h('div', { class: 'ts-card-search' }, search,
      h('button', { type: 'button', class: 'ts-btn', text: '清除', onclick: () => {
        search.value = '';
        searchCards();
        search.focus();
      } })), shelfResults);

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
    if (state.lib.cardLibrary && switching) tools.append(h('button', {
      class: 'ts-btn', type: 'button', disabled: state.busy, 'data-focus': 'card-library',
      'aria-haspopup': 'dialog', text: '卡库', onclick: () => {
        state.desk.tab = 'cards';
        openDesk();
        search.focus();
      },
    }));
    if (state.view === 'reader') {
      tools.append(h('button', {
        class: 'ts-btn', type: 'button', disabled: state.busy, 'data-focus': 'new',
        onclick: () => { savePosition(); state.view = 'import'; state.notice = null; focusNext = 'file'; render(); },
        text: '新故事',
      }));
    }
    tools.append(h('button', {
      class: 'ts-btn', type: 'button', disabled: state.loading, 'data-focus': 'desk-open',
      'aria-haspopup': 'dialog', 'aria-expanded': String(state.desk.open),
      onclick: openDesk, text: '设定',
    }));
    const full = isFullscreen();
    tools.append(h('button', {
      class: 'ts-btn ts-full', type: 'button', 'data-focus': 'fullscreen', 'aria-pressed': String(full),
      title: full ? '退出全屏' : '全屏阅读：盖住浏览器和侧栏的其他部分',
      onclick: () => { void toggleFullscreen(); }, text: full ? '退出全屏' : '全屏',
    }));
    header.replaceChildren(h('div', { class: 'ts-measure ts-head-row' }, title, tools));
    if (state.lib.versionWarning) header.append(h('div', { class: 'ts-measure ts-hint', role: 'status', text: state.lib.versionWarning }));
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
    h('span', {
      text: file
        ? `${sizeText(file.size)}${willChunk(file.kind === 'png' ? 'card_png' : 'card_json', file.size) ? '，文件较大，会分片上传' : ''}。点按或拖入可以更换。`
        : stage8Ready()
          ? `也可以把文件拖到这里。支持 PNG（V2/V3，最大 ${sizeText(UPLOADS.card_png.max)}）和 JSON 角色卡（最大 ${sizeText(UPLOADS.card_json.max)}），较大的文件会自动分片上传。`
          : `也可以把文件拖到这里。支持 PNG（V2/V3）和 JSON 角色卡，${sizeText(UPLOADS.card_png.legacy)} 以内。`,
    }));

    return h('section', { class: 'ts-import ts-measure' },
      warningSlip(),
      h('h2', { text: first ? '从一张角色卡开始' : '开始新故事' }),
      h('p', { class: 'ts-lede', text: '从电脑上的任意文件夹选择角色卡，导入后保存在本机。查看开场白无需启动导演。预设、世界书和正则 JSON 请在「设定」中分别导入。' }),
      fileInput, zone,
      identityFields(),
      uploadLine('main') ?? noticeLine(),
      h('div', { class: 'ts-row ts-row-end' },
        first ? null : h('button', {
          class: 'ts-btn', type: 'button', disabled: state.busy || !state.story, 'data-focus': 'cancel',
          onclick: () => {
            state.view = 'reader';
            pendingScroll = storedPosition(state.story) ?? 'bottom';
            state.notice = null;
            focusNext = 'new';
            render();
          },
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
    const action = richOn(story) ? richSegments(floor.inputSegments) : null;
    const segments = richOn(story) ? richSegments(floor.displaySegments) : null;
    const thinking = typeof floor.thinking === 'string' ? floor.thinking.trim() : '';
    const summary = typeof floor.memorySummary === 'string' ? floor.memorySummary.trim() : '';
    const key = `${story.id}:${floor.index}`;
    const editing = state.edit?.id === story.id && state.edit.index === floor.index;
    const ask = state.floorAsk?.id === story.id && state.floorAsk.index === floor.index ? state.floorAsk : null;
    const notes = [];
    if (Number(floor.matchedLoreCount) > 0) notes.push(`世界书 ${floor.matchedLoreCount} 条`);
    if (Number(floor.durationMs) > 0) notes.push(formatDuration(Number(floor.durationMs)));
    const hidden = floor.hidden === true;
    return h('article', {
      class: `ts-floor${editing ? ' is-editing' : ''}${hidden ? ' is-hidden' : ''}`, 'data-hand': writerOf(floor),
      'data-floor': floor.index, 'aria-label': `第 ${floor.index} 楼，${writerName(floor)}${floor.imported === true ? '' : ' 执笔'}${hidden ? '，不进上下文' : ''}`,
    },
    editing ? floorEditor(story, floor) : [
      floor.input || floor.userOnly ? h(action ? 'div' : 'p', { class: 'ts-action' },
        floorPlayer(story, floor) === story.player ? face(story.personaAvatar, story.player, 'is-mini') : null,
        h('span', { class: 'ts-who', text: `${floorPlayer(story, floor)}：` }),
        action ? segmentsView(story, 'input-' + floor.index, action) : floor.inputDisplayText ?? floor.input) : null,
      thinking ? foldable(state.thoughts, key, 'ts-thought', '思考过程', thinking) : null,
      floor.userOnly ? null : segments ? segmentsView(story, floor.index, segments) : prose(body),
      floor.image ? plate(story, floor) : null,
      summary ? foldable(state.summaries, key, 'ts-summary', '剧情摘要', summary) : null,
    ],
    h('div', { class: 'ts-colophon' },
      floor.userOnly ? null : face(story.avatarImage, story.name, 'is-mini'),
      h('span', { class: 'ts-floor-no', text: `第 ${floor.index} 楼` }),
      hidden ? h('span', { class: 'ts-tag', text: '不进上下文' }) : null,
      h('span', { class: 'ts-hand-tag', text: writerName(floor) }),
      modelNote(floor),
      notes.map((note) => h('span', { class: 'ts-floor-note', text: note })),
      floorTools(story, floor, editing)),
    ask ? floorConfirm(story, floor, ask) : null);
  }

  // The model a floor was written with, set beside its writer like a diluted seal of the same ink.
  function modelNote(item) {
    const model = shortModel(item?.model);
    if (!model) return null;
    const role = str(item.writerRole);
    const title = [...modelFacts(item, model), role ? `写手子体 ${roleName(role)}` : ''].filter(Boolean).join('，');
    return h('span', { class: 'ts-model-note', title, text: model });
  }

  // What the tooltip may claim. Only a backend reporting modelCheck tells a name read back from the writer's
  // session apart from the one asked for; an older one keeps the plain wording.
  function modelFacts(item, model) {
    const thinking = str(item.thinking) ? thinkingName(str(item.thinking)) : '';
    if (str(item.model).startsWith(SUBAGENT_PREFIX)) return [model, '书房无法核实子代理实际用的模型'];
    if (item.modelVerified === true) {
      const asked = bareModel(item.requestedModel);
      const askedThinking = str(item.requestedThinking) ? thinkingName(str(item.requestedThinking)) : '';
      return [asked ? `请求 ${asked}，实际 ${model}` : `实际模型 ${model}`,
        askedThinking ? `请求思考 ${askedThinking}${thinking ? `，实际 ${thinking}` : ''}` : thinking && `思考 ${thinking}`];
    }
    if (state.story?.modelCheck === true) return [`请求的模型 ${model}`, thinking && `请求思考 ${thinking}`];
    return [`模型 ${model}`, thinking && `思考 ${thinking}`];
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
        canHide(story) ? h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-hide-${n}`, disabled: locked,
          'aria-label': `${floor.hidden ? '恢复' : '隐藏'}第 ${n} 楼`,
          title: floor.hidden ? '让这一楼重新进入续写和规划的上下文'
            : '这一楼不再进入续写和规划的上下文，正文和状态照常保留',
          onclick: () => setFloorsHidden(String(n), floor.hidden !== true), text: floor.hidden ? '恢复' : '隐藏',
        }) : null,
        state.lib.branchReplay ? h('button', { class: 'ts-mini', type: 'button', disabled: locked, 'data-focus': 'floor-replay-' + n,
          'aria-label': '重演第 ' + n + ' 楼', title: '修改这一楼的行动，从上一楼分出新周目再写',
          onclick: () => openEdit(floor, true), text: '重演' }) : null,
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-branch-${n}`, disabled: locked,
          'aria-label': `从第 ${n} 楼分叉出新周目`, title: '以这一楼为结尾另开一个周目，原来的周目不变',
          onclick: () => branchFrom(floor), text: '分叉',
        }),
        !floor.userOnly && imageReady() ? h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-image-${n}`, disabled: locked || !state.director,
          'aria-label': `为第 ${n} 楼配图`, title: state.director ? '请配图助手按这一楼的正文画一张插画' : '要先启动酒馆导演',
          onclick: () => startImage('floor', n), text: floor.image ? '重画配图' : '配图',
        }) : null,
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
      return `第 ${i + 1} 稿：${meta ? writerName(meta) : i === at ? writerName(floor) : handName(null)}`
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
        class: `ts-cand-dot${i === at ? ' is-on' : ''}`, 'data-hand': writerOf(meta) ?? writerOf(floor),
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
      text: state.busy ? '正在保存…' : edit.replay ? '新建分支并重演' : '保存修改',
    });
    const sync = () => {
      save.disabled = state.busy || held(story) || !(edit.userOnly ? edit.input : edit.text).trim() || !editDirty(edit);
    };
    const onkeydown = (event) => {
      if (!event.isComposing && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        saveEdit();
      }
    };
    const lines = edit.text.split('\n').length + Math.ceil(edit.text.length / 36);
    const hint = edit.replay ? '修改行动后，从这楼之前分出新周目。确认后将提交给就绪的写手，直连会话需要重新绑定。原周目和草稿保留。'
      : story.pending ? '等这一轮写完，才能保存修改。'
      : draftOf(story) ? '先处理正文末尾的草稿，才能保存修改。'
      : jobOf(story) ? `等${jobInfo(jobOf(story)).name}结束，才能保存修改。`
      : boundDirect(story) ? '保存后，各后端的专用会话都会解除绑定，接着写之前要换一个新会话。'
        : '保存后，下一楼会按修改后的内容接着写。';
    const node = h('div', { class: 'ts-redact', role: 'group', 'aria-label': `修改第 ${n} 楼` },
      h('label', { class: 'ts-label', for: inputId, text: `${floorPlayer(story, floor)}的行动` }),
      h('textarea', {
        id: inputId, class: 'ts-field ts-redact-input', rows: '2', value: edit.input, 'data-focus': `floor-input-${n}`,
        placeholder: '这一楼没有记录行动', disabled: state.busy,
        oninput: (event) => { edit.input = event.target.value; sync(); }, onkeydown,
      }),
      edit.userOnly ? null : h('label', { class: 'ts-label', for: textId, text: '正文' }),
      edit.userOnly ? null : h('textarea', {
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
    return h('article', { class: 'ts-floor ts-opening', 'data-floor': '0', 'data-hand': 'card', 'aria-label': '开场白' },
      segments ? segmentsView(story, 'open', segments) : prose(story.opening),
      h('div', { class: 'ts-colophon' },
        face(story.avatarImage, story.name, 'is-mini'),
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
    else if (viaGemini(pending)) {
      working = pending.stage !== 'writing' ? '酒馆导演正在后台唤醒 Gemini App…'
        : redraft ? `Gemini App 正在后台任务里重抽第 ${n} 楼…` : 'Gemini App 正在后台任务里执笔…';
    } else if (viaSubagent(pending)) {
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
            + (isDirectorMode(story) ? '，下一轮导演会派新的写手接着写。'
              : viaBinding(draft) ? `，${name} 的专用会话会解除绑定，之后要重新绑定一个新会话。` : '。'),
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

  const earlierOf = (story) => (state.earlier?.id === story.id && state.earlier.revision === story.revision
    ? state.earlier.floors : []);

  // ----- pictures: avatars and floor illustrations, by image id

  const imageReady = () => isPlainObject(state.lib.imageGen);
  // A picture as a data: URL, which the Host page allows. Fetched once in chunks, then kept for the session.
  const pictures = new Map();
  async function readPicture(id, current) {
    const begun = await invoke('image.open', { imageId: id });
    try {
      const count = Number(begun?.chunkCount);
      if (!PICTURE_MIMES.has(begun?.mime) || !Number.isInteger(count) || count < 1) throw new Error('bad picture');
      const parts = [];
      for (let index = 0; index < count; index++) {
        if (!current()) throw new Error('cancelled');
        const piece = await invoke('export.chunk', { downloadId: begun.downloadId, index });
        parts.push(fromBase64(String(piece?.data ?? '')));
      }
      const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
      let at = 0;
      for (const part of parts) { bytes.set(part, at); at += part.length; }
      return `data:${begun.mime};base64,${toBase64(bytes)}`;
    } catch (err) {
      if (begun?.downloadId) await invoke('export.abort', { downloadId: begun.downloadId }).catch(() => {});
      throw err;
    }
  }

  function pictureSrc(id) {
    if (typeof id !== 'string' || !id) return null;
    const known = pictures.get(id);
    if (known) return known.url;
    pictures.set(id, { url: null });
    void (async () => {
      try {
        pictures.set(id, { url: await readPicture(id, () => !disposed) });
      } catch {
        pictures.set(id, { url: null, failed: true });
      }
      if (disposed) return;
      // Pictures can finish long after the story changed. Patch only matching placeholders:
      // rebuilding the manuscript would restart unrelated scripts and wipe their forms.
      const { url } = pictures.get(id);
      for (const slot of scroller.querySelectorAll('[data-picture]')) {
        if (slot.dataset.picture !== id) continue;
        if (url) slot.replaceWith(h('img', { src: url, alt: slot.dataset.alt,
          class: slot.classList.contains('ts-face') ? 'ts-face is-mini' : null }));
        else if (slot.classList.contains('ts-face')) slot.remove();
        else slot.textContent = '这张配图读不出来，可能已被移除。';
      }
      if (state.desk.open) renderDesk();
    })();
    return null;
  }

  function face(id, name, extra = '') {
    const src = pictureSrc(id);
    if (id && !src && extra === 'is-mini' && !pictures.get(id)?.failed)
      return h('span', { class: 'ts-face is-mini', 'aria-hidden': 'true', 'data-picture': id, 'data-alt': name + '的头像' });
    return src ? h('img', { class: `ts-face ${extra}`.trim(), src, alt: `${name}的头像` }) : null;
  }

  function plate(story, floor) {
    const n = floor.index;
    const src = pictureSrc(floor.image);
    const failed = pictures.get(floor.image)?.failed;
    return h('figure', { class: 'ts-plate-image' },
      src ? h('img', { src, alt: `第 ${n} 楼的配图` })
        : h('p', { class: 'ts-hint', 'data-picture': floor.image, 'data-alt': '第 ' + n + ' 楼的配图',
          text: failed ? '这张配图读不出来，可能已被移除。' : '正在取出配图…' }),
      held(story) ? null : h('figcaption', null,
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `floor-image-clear-${n}`, disabled: state.busy,
          onclick: () => clearImage('floor', n), text: '移除配图',
        })));
  }

  function startImage(target, floorIndex) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    void act(async () => {
      const { view, seq } = await call('image.start', {
        id: story.id, revision: story.revision, target, ...(floorIndex ? { floorIndex } : {}),
      });
      applyView(view, seq);
      const what = target === 'floor' ? `第 ${floorIndex} 楼的配图` : target === 'card' ? '角色头像' : '玩家头像';
      say(`已请配图助手画${what}。进度显示在底栏，画完前不能续写。`);
    }, { refresh: true, scope: target === 'floor' ? 'main' : 'desk' });
  }

  function clearImage(target, floorIndex) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    void act(async () => {
      const { view, seq } = await call('image.clear', {
        id: story.id, revision: story.revision, target, ...(floorIndex ? { floorIndex } : {}),
      });
      applyView(view, seq);
      say(target === 'floor' ? `已移除第 ${floorIndex} 楼的配图。` : '头像已移除。');
    }, { refresh: true, scope: target === 'floor' ? 'main' : 'desk' });
  }

  function uploadAvatar(target, file) {
    const story = state.story;
    if (!file || !story || held(story) || state.busy) return;
    void act(async () => {
      if (!/^image\/(png|jpeg|webp)$/.test(file.type) && !/\.(png|jpe?g|webp)$/i.test(file.name))
        throw new Error('只支持 PNG、JPEG 或 WebP 图片。');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const params = target === 'persona'
        ? { target, personaId: story.personaId } : { target, id: story.id, revision: story.revision };
      const { view: result, seq } = await sendUpload('avatar', { bytes }, { method: 'image.attach', field: 'data', params });
      if (target === 'persona') {
        applyLibrary(result);
        const fresh = await call('get', { id: story.id });
        applyView(fresh.view, fresh.seq);
      } else applyView(result, seq);
      say('头像已更新。');
    }, { refresh: true, scope: 'desk' });
  }

  // A face beside its three ways in: generate (through the director), upload, remove.
  function avatarRow({ id, name, target, focus }) {
    const story = state.story;
    const locked = state.busy || held(story);
    const fileId = `ts-face-${uid}-${target}`;
    return h('div', { class: 'ts-face-row' },
      face(id, name, 'is-large') ?? h('span', { class: 'ts-face is-large is-empty', 'aria-hidden': 'true', text: [...name][0] ?? '?' }),
      h('div', { class: 'ts-row-tools' },
        imageReady() ? h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': `${focus}-gen`, disabled: locked || !state.director,
          title: state.director ? '另开一个子会话，用它自带的生图工具来画' : '要先在「调度」里启动酒馆导演',
          onclick: () => startImage(target), text: id ? '重新生成' : '生成头像',
        }) : null,
        h('span', { class: 'ts-pick' },
          h('input', {
            type: 'file', id: fileId, class: 'ts-file', accept: 'image/png,image/jpeg,image/webp',
            'data-focus': `${focus}-upload`, disabled: locked,
            onchange: (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              uploadAvatar(target, file);
            },
          }),
          h('label', { class: 'ts-ghost', for: fileId, text: '上传图片' })),
        id ? h('button', {
          class: 'ts-btn', type: 'button', 'data-focus': `${focus}-clear`, disabled: locked,
          onclick: () => clearImage(target), text: '移除',
        }) : null));
  }

  function syncImageForm() {
    const cfg = state.lib.imageGen;
    const base = JSON.stringify(cfg);
    if (state.desk.image?.base !== base) {
      state.desk.image = { base, harness: str(cfg.harness) || 'antigravity', model: str(cfg.model),
        thinking: str(cfg.thinking), style: textOf(cfg.style) };
    }
    return state.desk.image;
  }

  function saveImageSettings() {
    const v = state.desk.image;
    if (!v || state.busy) return;
    void act(async () => {
      const result = await invoke('imageGen.save', { harness: v.harness, model: v.model.trim(), thinking: v.thinking.trim(), style: v.style });
      applyLibrary(result);
      say('配图设置已保存，下一次作画起生效。');
      focusNext = 'image-save';
    }, { scope: 'desk' });
  }

  function imagePart() {
    if (!imageReady()) return null;
    const cfg = state.lib.imageGen;
    const v = syncImageForm();
    const id = (key) => `ts-img-${uid}-${key}`;
    const dirty = () => v.harness !== str(cfg.harness) || v.model.trim() !== str(cfg.model)
      || v.thinking.trim() !== str(cfg.thinking) || v.style !== textOf(cfg.style);
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'image-save', disabled: state.busy || !dirty(),
      onclick: saveImageSettings, text: '保存配图设置',
    });
    const sync = () => { save.disabled = state.busy || !dirty(); };
    const models = list(state.models.get(v.harness)).filter(isPlainObject);
    return part('配图与头像',
      h('p', { class: 'ts-hint', text: '头像和楼层插画由酒馆导演另开一个子会话来画，它用所选后端自带的生图工具作图。作画期间这个故事暂停续写。' }),
      fieldRow('作画后端', id('hand'), choice(id('hand'), 'image-hand', IMAGE_HANDS, v.harness, (value) => {
        const fallback = objOf(objOf(cfg.defaults)[value]);
        v.harness = value;
        v.model = str(fallback.model);
        v.thinking = str(fallback.thinking);
        render();
      })),
      fieldRow('作画模型', id('model'), h('input', {
        id: id('model'), class: 'ts-field', value: v.model, autocomplete: 'off', 'data-focus': 'image-model',
        list: models.length ? id('models') : null, placeholder: `留空用内置默认 ${str(objOf(objOf(cfg.defaults)[v.harness]).model) || '模型'}`,
        oninput: (event) => { v.model = event.target.value; sync(); },
      }), '没填时 Antigravity 用 gemini-4-carbon（低思考），Codex 用 gpt-6-luna。想换更省的模型，从列表里选或直接填模型 ID。'),
      models.length ? h('datalist', { id: id('models') }, models.map((m) => h('option', { value: str(m.id), text: str(m.label) || str(m.id) }))) : null,
      fieldRow('思考强度', id('thinking'), h('input', {
        id: id('thinking'), class: 'ts-field', value: v.thinking, autocomplete: 'off', 'data-focus': 'image-thinking',
        placeholder: '留空用后端默认', oninput: (event) => { v.thinking = event.target.value; sync(); },
      })),
      fieldRow('画风', id('style'), h('textarea', {
        id: id('style'), class: 'ts-field ts-note-box', rows: '2', value: v.style, maxlength: '300', 'data-focus': 'image-style',
        placeholder: '例如：水彩插画，柔和光线，东方幻想', oninput: (event) => { v.style = event.target.value; sync(); },
      })),
      h('div', { class: 'ts-row ts-row-end' }, save));
  }

  // The initial IPC window may no longer include the saved floor. Request only the missing
  // pages, and never splice rows from a different story or revision into this response.
  async function restorePages(view, seq, pos) {
    if (!pos || !view?.floors?.length) return;
    let before = view.floors[0].index;
    const first = Math.max(1, pos.floor);
    if (first >= before || earlierOf(view)[0]?.index <= first) return;
    const pages = [];
    try {
      while (first < before) {
        const page = await invoke('floors.page', { id: view.id, before });
        if (disposed || seq < appliedSeq || page?.id !== view.id || page.revision !== view.revision ||
            !Array.isArray(page.floors) || !page.floors.length || page.floors.length >= before ||
            !page.floors.every((f, i) => f.index === before - page.floors.length + i)) return;
        pages.push(page.floors);
        before = page.floors[0].index;
      }
      state.earlier = { id: view.id, revision: view.revision, floors: pages.reverse().flat() };
    } catch { /* An older backend or missing page still allows reading the latest window. */ }
  }

  function loadEarlier(story, before) {
    if (state.busy) return;
    void act(async () => {
      const page = await invoke('floors.page', { id: story.id, before });
      const current = state.story;
      if (!current || current.id !== story.id || page?.revision !== current.revision || !Array.isArray(page.floors))
        throw new Error('剧情刚刚更新过，请再点一次。');
      state.earlier = { id: story.id, revision: current.revision, floors: [...page.floors, ...earlierOf(current)] };
      const from = page.floors[0]?.index ?? before;
      say(`已载入第 ${from}–${before - 1} 楼。`);
      focusNext = from > 1 ? 'load-earlier' : null;
    });
  }

  function readerView(story) {
    const shown = [...earlierOf(story), ...story.floors];
    const first = shown[0]?.index ?? 1;
    const items = [warningSlip(), richHint(story)];
    if (first > 1) {
      items.push(h('div', { class: 'ts-gap' },
        h('span', { text: `更早还有 ${first - 1} 楼没有载入。` }),
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': 'load-earlier', disabled: state.busy,
          onclick: () => loadEarlier(story, first), text: '载入更早的楼层',
        })));
    } else if (story.opening || (richOn(story) && richSegments(story.openingSegments))) {
      items.push(openingBlock(story));
    }
    for (const floor of shown) items.push(floorBlock(story, floor));
    const draft = draftOf(story);
    if (draft) items.push(salvageBlock(story, draft));
    if (story.pending) items.push(pendingBlock(story));
    else if (!story.floors.length && !draft) {
      items.push(h('p', { class: 'ts-empty', text: `写下${story.player}的第一个行动，再选一位执笔者，故事就从第 1 楼开始。` }));
    }
    // The ledger keeps a slot of its own (display: contents, so the manuscript's gaps are unchanged):
    // a quiet revision redraws it alone and leaves the pages and their sandboxed plates as they are.
    ledgerSlot = h('div', { class: 'ts-ledger-slot' }, ledger(story));
    ledgerRev = `${story.id}:${story.revision}`;
    items.push(ledgerSlot);
    return h('div', { class: 'ts-manuscript ts-measure' }, items);
  }

  // The manuscript is rebuilt only when this changes. Floor tools and inline editors
  // depend on busy; a stage-two story only needs it for the greeting switcher.
  function bodySignature(ignoreJob = false, ignoreBusy = false) {
    if (state.loading) return 'loading';
    const warn = showWarnings() ? warnSignature() : '';
    if (state.view === 'import' || !state.story) {
      // A chunked card upload redraws its progress line chunk by chunk.
      const up = state.upload?.scope === 'main' ? [state.upload.sent, state.upload.total, state.upload.committing] : null;
      return JSON.stringify(['import', state.importFile?.name, state.busy, state.notice?.text, state.stories.length,
        Boolean(state.story), state.importPersona, state.libRev, warn, up]);
    }
    const s = state.story;
    const ask = state.floorAsk;
    const draft = draftOf(s);
    // A revision that only saved writer choices changes nothing in the manuscript.
    const quiet = quietRevision?.id === s.id && quietRevision.to === s.revision;
    // With a draft open, its notices and busy labels are drawn inside the draft card.
    const earlier = earlierOf(s);
    return JSON.stringify([s.id, quiet ? quietRevision.from : s.revision, lastIndex(s), s.floors.length,
      earlier.length ? earlier[0].index : null, s.avatarImage ?? null, s.personaAvatar ?? null,
      s.pending?.key, s.pending?.turnId,
      s.pending?.mode ?? null, Boolean(s.pending?.stopping), s.pending?.blockedReason ?? null,
      // Director turns change stage and writer without a new revision; the mode rewords the confirmations.
      s.dispatchMode ?? null, s.pending?.stage ?? null, s.pending?.writerThread ?? null, s.pending?.model ?? null,
      s.pending?.directorMode ?? null,
      // A background job holds the floor tools like a turn does, without touching the floors.
      !ignoreJob && Boolean(jobOf(s)),
      state.writerRoles.length,
      Boolean(state.syncError), greetingAt(s), greetingTotal(s),
      isStage3(s) || !s.floors.length || draft ? !ignoreBusy && state.busy : false, hasBindings(s),
      state.edit ? [state.edit.id, state.edit.index] : null,
      ask ? [ask.id, ask.kind, ask.index, ask.to ?? null] : null,
      state.stateEdit?.id ?? null,
      draft ? [draftKey(draft), draft.mode ?? null, draft.reason ?? null, state.draftAsk?.id === s.id,
        state.notice?.tone ?? null, state.notice?.text ?? null, state.salvaging] : null,
      warn,
      // Sandboxed plates bake their ink into srcdoc, and each one may be showing its source instead.
      Boolean(s.richDisplayEnabled), Boolean(s.ejsEnabled), Boolean(s.hasRichDisplay),
      // v0.9: the bridge switch and the helper scripts are baked into srcdoc too. The snapshot is
      // not: it reaches standing plates as a statSync message instead of a redraw.
      richOn(s) ? [root.dataset.ink, [...state.sandboxSource].filter((k) => k.startsWith(`${s.id}:`)).sort(),
        s.imageHosts, bridgeOn(s), bridgeOn(s) ? [helperSignature(s), variableKey(s)] : null] : null]);
  }

  // A quiet revision (writer choices, a card's own state or variable write) leaves the manuscript
  // and its plates alone; only the state ledger beneath them is redrawn.
  function refreshLedger() {
    const s = state.story;
    if (!ledgerSlot?.isConnected || !s || state.view !== 'reader') return;
    const rev = `${s.id}:${s.revision}`;
    if (rev === ledgerRev) return;
    ledgerRev = rev;
    ledgerSlot.replaceChildren(...[ledger(s)].filter(Boolean));
  }

  // Returns true when the manuscript was rebuilt.
  const heldControls = new Set();
  function renderBody(key = bodySignature()) {
    // Rebuilding just to lock the tools would destroy a floor's pending generate() promise.
    const job = jobOf(state.story);
    const caller = job && helperGens.get(job.key)?.slot;
    if ((caller && !caller.resident && currentHelper(caller) && bodySignature(true) === bodyKey) ||
        (state.busy && key !== bodyKey && bodySignature(false, true) === bodyKey)) {
      for (const control of scroller.querySelectorAll('button, input, select, textarea')) {
        if (!control.disabled) {
          heldControls.add(control);
          control.disabled = true;
        }
      }
      return false;
    }
    for (const control of heldControls) control.disabled = false;
    heldControls.clear();
    if (key === bodyKey) {
      refreshLedger();
      return false;
    }
    bodyKey = key;
    resetDeferredPlates();
    for (const token of sandboxFrames.keys()) {
      if (token === resident?.token) continue;
      sandboxFrames.delete(token);
      forgetFrame(token);
    }
    ledgerSlot = null;
    let content;
    if (state.loading) content = h('p', { class: 'ts-loading ts-measure', text: '正在打开书房…' });
    else if (state.view === 'import' || !state.story) content = importView();
    else content = readerView(state.story);
    scroller.replaceChildren(content);
    observePlates();
    return true;
  }

  // Store only the story identity and layout measurements. A different revision may have
  // replaced the text at the same index, so never reuse its position.
  const positionsKey = 'tavern-studio:positions:' + (api.rightSidebar ? 'sidebar' : 'page');
  const atReaderEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  scroller.addEventListener('scroll', () => {
    if (settling && Math.abs(settling.top - scroller.scrollTop) >= 2) settling = null;
  });
  function positions() {
    try {
      const entries = JSON.parse(win.sessionStorage?.getItem(positionsKey) ?? '[]');
      return Array.isArray(entries) ? entries.slice(-32) : [];
    } catch { return []; }
  }
  function storePositions(entries) {
    try { win.sessionStorage?.setItem(positionsKey, JSON.stringify(entries.slice(-32))); } catch { /* storage blocked */ }
  }
  function storedPosition(story) {
    if (!reading.rememberPosition || story.pending || draftOf(story)) return null;
    const saved = positions().find(p => p?.id === story.id && p.revision === story.revision);
    return Number.isSafeInteger(saved?.floor) && saved.floor >= 0 && Number.isFinite(saved.offset) ? saved : null;
  }
  function visibleFloor() {
    if (!scroller.clientHeight) return null;
    const top = scroller.getBoundingClientRect().top;
    const scale = scroller.getBoundingClientRect().height / scroller.offsetHeight || 1;
    for (const node of scroller.querySelectorAll('[data-floor]')) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom < top) continue;
      // A placeholder may be shorter than the distance already read inside this floor.
      // Reserve that height before scrolling so the panel itself enters the observer's range.
      const heights = Array.from(node.querySelectorAll('.ts-sandbox-stage')).slice(0, 32).map(stage => stage.clientHeight);
      return { floor: Number(node.dataset.floor), offset: (rect.top - top) / scale, heights };
    }
    return null;
  }
  function savePosition() {
    const story = state.story;
    if (!reading.rememberPosition || !story || state.view !== 'reader' || !scroller.clientHeight) return;
    const entries = positions().filter(p => p?.id !== story.id);
    const pos = !atReaderEnd() && visibleFloor();
    if (pos) entries.push({ id: story.id, revision: story.revision, ...pos });
    storePositions(entries);
  }
  win.addEventListener('pagehide', savePosition);
  function alignReader(node, offset) {
    const box = scroller.getBoundingClientRect();
    const scale = box.height / scroller.offsetHeight || 1;
    const desired = scroller.scrollTop + (node.getBoundingClientRect().top - box.top) / scale - offset;
    scroller.scrollTop = desired;
    settling = desired > scroller.scrollTop + 1 ? { node, offset, top: scroller.scrollTop } : null;
  }

  // Scroll this pane only. In the sidebar scrollIntoView could also move the enclosing Host.
  function placeScroll(rebuilt, wasAtBottom, previousTop, anchor) {
    if (state.view === 'reader' && !state.loading && !scroller.clientHeight) return;
    const request = pendingScroll;
    pendingScroll = null;
    if (request || rebuilt) settling = null;
    if (state.loading || state.view !== 'reader' || !state.story) {
      if (rebuilt) scroller.scrollTop = 0;
      return;
    }
    if (request === 'reply') {
      const last = scroller.querySelector('[data-floor="' + lastIndex(state.story) + '"]');
      const body = last?.querySelector(':scope > .ts-prose, :scope > .ts-segments');
      if (body) return alignReader(body, 16);
    }
    const pos = request?.floor != null ? request : rebuilt && anchor;
    if (pos) {
      const node = scroller.querySelector('[data-floor="' + pos.floor + '"]');
      if (node) {
        if (Array.isArray(pos.heights)) {
          const stages = node.querySelectorAll('.ts-sandbox-stage');
          pos.heights.slice(0, 32).forEach((height, index) => {
            const stage = stages[index];
            if (!stage || !Number.isInteger(height) || height < SANDBOX_MIN || height > SANDBOX_MAX) return;
            const target = stage.classList.contains('ts-plate-wait') ? stage : stage.querySelector('iframe:not([data-fit="fixed"])');
            if (target) target.style.height = height + 'px';
          });
        }
        return alignReader(node, pos.offset);
      }
    }
    if (request || wasAtBottom) scroller.scrollTop = scroller.scrollHeight;
    else if (rebuilt) scroller.scrollTop = previousTop;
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
    const set = h('fieldset', { class: 'ts-hands', disabled: locked || state.busy || Boolean(jobOf(story)) },
      // With the mode switch beside it, the visible heading moves into that row; the legend still names the group.
      h('legend', { class: modes ? 'ts-sr' : null, text: heading }),
      h('div', { class: 'ts-hand-row' }, handsFor(story).map((x) => {
        const gemini = x.id === GEMINI_HAND;
        const external = x.id === EXTERNAL_HAND;
        // Gemini is woken by the director, which a direct-mode story may not have started.
        const waiting = gemini && usable(x.id) && !directed && !directorReady();
        const off = !usable(x.id) || waiting;
        const pinned = Boolean(native) && x.id !== native && !isWriterOnly(x.id);
        // With a director every ready writer can be sent at once; the pill names its chosen model.
        const model = !off && directed && !native && !isWriterOnly(x.id) ? shortModel(writerPick(story, x.id).model) : '';
        let status;
        let title = model ? `${x.name}，模型 ${model}` : x.name;
        if (waiting) {
          status = h('span', { class: 'ts-hand-state', text: '需要导演' });
          title = 'Gemini App 由酒馆导演唤醒。先在「通用设定 → 酒馆导演」里启动导演，直连模式的故事也能选它。';
        } else if (off) {
          status = h('span', { class: 'ts-hand-state', text: gemini ? '未安装' : external ? '未启用' : '不可用' });
          if (gemini) title = '先在「通用设定 → Gemini App」里安装，并在 Gemini 里关联 tavern-studio 本地 MCP。';
          if (external) title = '先在「规划与分析 → 后台执行器与外部 API」里启用外部 API，并填好接口地址和默认模型。';
        } else if (external) {
          const name = str(state.lib.externalApi?.settings?.model);
          status = h('span', { class: 'ts-hand-state', text: shortModel(name) || '已启用' });
          title = `书房后端直接调用外部 API（${name}，${hostOf(state.lib.externalApi?.settings?.url)}）写这一楼，不经过导演。`;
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
        } else if (gemini) {
          status = h('span', { class: 'ts-hand-state', text: '后台任务' });
          title = '酒馆导演在 Gemini App 里后台新建一个任务对话写这一楼，用 Gemini 的额度。Gemini 可以最小化或隐藏，但不要放在前台。';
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
          h('span', { class: 'ts-hand-short', 'aria-hidden': 'true', text: x.short }),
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
        disabled: state.busy || state.writerSaving || Boolean(jobOf(story)) || off,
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
    // Gemini App and the external API write without a bound thread in either mode.
    const fresh = directed || isWriterOnly(hand);
    const binding = fresh ? null : story.bindings[hand];
    const job = jobOf(story);
    // A send waiting on its plan keeps the very action it was planned for.
    const planning = state.autoSend?.storyId === story.id;
    const qrf = qrfOn(story);
    const plan = directed ? planOf(story) : null;
    draftBox.placeholder = `${story.player}接下来做什么？`;
    draftBox.disabled = state.busy || planning;
    sendBtn = h('button', {
      class: 'ts-primary', type: 'button', 'data-hand': hand, 'data-focus': 'send',
      disabled: sendHeld(story) || !draftBox.value.trim() || !canDispatch(story, hand),
      onclick: () => { void send(); },
      title: qrf && !plan && !directNext(story) ? '先规划本轮细纲，再交给导演续写（⌘/Ctrl + Enter）' : '⌘/Ctrl + Enter',
      text: state.busy ? '正在发送…' : planning ? '细纲规划中…' : `交给 ${name} 续写`,
    });
    planBtn = null;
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
          h('button', {
            class: 'ts-danger', type: 'button', 'data-focus': 'undo-confirm', disabled: state.busy || Boolean(job),
            onclick: undo, text: `撤回第 ${total} 楼`,
          })))
      : h('div', { class: 'ts-row ts-actions' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'preview', disabled: state.busy, onclick: preview, text: '预览上下文' }),
        total ? h('button', {
          class: 'ts-btn', type: 'button', 'data-focus': 'undo', disabled: sendHeld(story),
          onclick: () => { state.confirmUndo = true; focusNext = 'undo-cancel'; render(); }, text: '撤回上一楼',
        }) : null,
        redraftButton(story, hand),
        sendBtn);
    return h('div', { class: 'ts-write' },
      fresh ? writerBar(story, hand) : h('p', { class: 'ts-thread' },
        h('span', { text: `写作会话 ${binding.thread.slice(0, 8)}` }),
        threadButton(binding.thread, '打开')),
      fresh ? rolesTip() : null,
      plan ? planSlip(story, plan) : null,
      draftBox,
      qrf ? qrfLine(story, plan, planning) : null,
      noticeLine(), actions);
  }

  // QRF is on: a quiet mark under the input and a way to only write the plan.
  function qrfLine(story, plan, planning) {
    planBtn = h('button', {
      class: 'ts-mini ts-qrf-only', type: 'button', 'data-focus': 'qrf-plan',
      disabled: sendHeld(story) || !draftBox.value.trim(),
      title: '只为输入框里的行动写一份细纲，不续写；满意后再点发送',
      onclick: planOnly, text: '仅生成细纲',
    });
    return h('div', { class: 'ts-qrf-line' },
      h('span', { class: 'ts-qrf-mark', text: 'QRF 规划已开' }),
      h('span', {
        class: 'ts-qrf-note',
        text: planning ? '细纲写好后会自动续写' : plan ? '发送时带上方细纲'
          : directNext(story) ? '目标还没到期，发送后直接续写' : '发送前先规划细纲',
      }),
      planBtn);
  }

  // The plan waiting for the next turn: a slip tucked between the pages, folded by default.
  function planSlip(story, plan, scope = 'main') {
    const codes = planCodes(plan);
    const text = plan.planText.trim();
    const gist = text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
    const when = clockText(plan.createdAt);
    const clear = h('button', {
      class: 'ts-mini is-danger', type: 'button', 'data-focus': scope === 'desk' ? 'qrf-clear-desk' : 'qrf-clear',
      disabled: state.busy || held(story), onclick: () => clearPlan(scope), text: '清除细纲',
    });
    const body = [
      h('div', { class: 'ts-qrf-text', tabindex: '0', 'aria-label': '本轮剧情细纲全文', text }),
      codes.length ? h('p', { class: 'ts-qrf-codes' },
        h('span', { class: 'ts-qrf-codes-label', text: '召回纪要' }),
        codes.map((code) => h('span', { class: 'ts-seal', text: code }))) : null,
      h('div', { class: 'ts-row' },
        h('span', { class: 'ts-hint', text: when ? `写于 ${when}，下一轮续写时使用。` : '下一轮续写时使用。' }),
        clear),
    ];
    if (scope === 'desk') return h('div', { class: 'ts-qrf-card is-flat' }, h('p', { class: 'ts-qrf-title', text: '待用细纲' }), body);
    return h('details', {
      class: 'ts-qrf-card', open: state.qrfOpen,
      ontoggle: (event) => { state.qrfOpen = event.currentTarget.open; },
    },
    h('summary', { 'data-focus': 'qrf-card' },
      h('span', { class: 'ts-qrf-title', text: '本轮细纲' }),
      h('span', { class: 'ts-qrf-gist', text: gist }),
      codes.length ? h('span', { class: 'ts-qrf-count', text: `召回 ${codes.length}` }) : null),
    h('div', { class: 'ts-qrf-body' }, body));
  }

  // Above the writer row while a background job runs: what it is doing and the ways out.
  // An external-API job has no session to open: it is a direct call, stopped or discarded from here.
  function jobBar(story, job) {
    const asking = isAsking(job);
    const meta = jobInfo(job);
    const external = job.executor === 'external_api';
    const auto = job.kind === 'qrf_plan' && state.autoSend?.storyId === story.id;
    const thread = external ? '' : str(job.writerThread) || str(job.directorThread);
    const sessionLabel = str(job.writerThread) ? '打开分析会话' : '打开导演会话';
    let lead;
    let note;
    if (state.bgError) {
      lead = state.bgError;
      note = '后台任务可能还在进行。可以重新读取，或停止它。';
    } else if (asking) {
      lead = '酒馆导演会话正在等待你的确认';
      note = `${meta.name}暂停中。在会话里处理之后，书房会自动接着读取。`;
    } else if (job.stopping) {
      lead = `正在停止${meta.name}…`;
      note = '停止结果尚未确认。可以重试停止，或直接放弃。';
    } else {
      lead = external ? meta.api ?? meta.doing : meta.doing;
      const label = str(job.label);
      note = [label && label !== meta.name ? label : '', auto ? '细纲写好后会自动交给导演续写这一轮。' : ''].filter(Boolean).join('。');
    }
    return h('section', {
      class: `ts-bg-bar${asking ? ' is-asking' : ''}${state.bgError ? ' is-error' : ''}${job.stopping ? ' is-stopping' : ''}${external ? ' is-external' : ''}`,
      // No engine of the studio does this work, so its stripe is the card's plain ink.
      'data-hand': !external && HANDS.some((x) => x.id === job.harness) ? job.harness : 'card',
      'aria-label': '后台任务',
    },
    h('div', { class: 'ts-bg-text' },
      h('p', { class: 'ts-bg-lead', text: lead }),
      note ? h('p', { class: 'ts-bg-note', text: note }) : null),
    h('div', { class: 'ts-bg-actions' },
      state.bgError ? h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': 'bg-retry', disabled: state.busy, onclick: retryBackground, text: '重新读取',
      }) : null,
      openThread && thread ? h('button', {
        class: `ts-mini${asking ? ' is-lead' : ''}`, type: 'button', 'data-focus': 'bg-open',
        title: `在 CodexHost 打开这个会话（${thread.slice(0, 8)}）`, onclick: () => openThread(thread), text: sessionLabel,
      }) : null,
      h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': 'bg-stop', disabled: state.busy, onclick: () => endJob('stop'),
        text: job.stopping ? '重试停止' : '停止',
      }),
      h('button', {
        class: 'ts-mini is-danger', type: 'button', 'data-focus': 'bg-discard', disabled: state.busy,
        title: '不再等待这个后台任务，直接丢弃它的结果', onclick: () => endJob('discard'), text: '放弃',
      })));
  }

  // Gemini picks its model in its own window and the external API uses the default model set in
  // 规划与分析: either reads as a fixed value where the model select would be.
  function fixedModel(hand) {
    const external = hand === EXTERNAL_HAND;
    const model = str(state.lib.externalApi?.settings?.model);
    const text = external ? `外部 API：${model || '未设置模型'}` : '模型：在 Gemini 里选';
    return h('select', {
      class: 'ts-choice ts-writer-model ts-writer-tier is-fixed', 'aria-label': '写手模型', 'data-focus': 'writer-model', disabled: true,
      title: external ? '用「规划与分析 → 全局外部 API 设置」里的默认模型，在那里更换' : 'Gemini App 用它自己窗口里选中的模型',
    }, h('option', { value: '', text }));
  }

  // Native-subagent mode: one tier select takes the place of model and thinking. An Antigravity
  // director offers four tiers; any other engine's subagent inherits, shown fixed rather than as a choice.
  function tierSelect(story) {
    const director = state.director;
    const tiered = director?.harness === 'antigravity';
    const select = h('select', {
      class: `ts-choice ts-writer-model ts-writer-tier${tiered ? '' : ' is-fixed'}`,
      'aria-label': '子代理模型档位', 'data-focus': 'subagent-tier',
      disabled: state.busy || state.writerSaving || Boolean(jobOf(story)) || !tiered,
      title: (tiered
        ? '档位只是向导演引擎提出的请求，书房无法核实子代理实际用的模型；「继承导演」请求与导演用同一个模型。'
        : `${handName(director?.harness)} 的原生子代理只能继承导演，书房无法核实它实际用的模型。`)
        + '要指定具体模型，请用子会话模式。',
      onchange: (event) => pickTier(event.target.value),
    },
    (tiered ? SUBAGENT_TIERS : SUBAGENT_TIERS.slice(0, 1)).map((t) => h('option', { value: t.id, text: t.label })));
    select.value = subagentTier(story);
    return select;
  }

  // Director mode: model, thinking depth and writer role for the next turn, one compact line.
  function writerBar(story, hand) {
    if (isWriterOnly(hand)) return writerRow(story, hand, fixedModel(hand), null);
    if (isSubagentMode(story)) return writerRow(story, hand, tierSelect(story), null);
    const pick = writerPick(story, hand);
    const models = modelsOf(hand);
    const thinking = pick.meta?.thinkingOptions ?? [];
    const model = h('select', {
      class: 'ts-choice ts-writer-model', 'aria-label': '写手模型', 'data-focus': 'writer-model', disabled: state.busy || state.writerSaving || Boolean(jobOf(story)),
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
        class: 'ts-choice ts-writer-think', 'aria-label': '思考深度', 'data-focus': 'writer-thinking', disabled: state.busy || state.writerSaving || Boolean(jobOf(story)),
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
      class: 'ts-choice ts-writer-role', 'aria-label': '写手子体', 'data-focus': 'writer-role', disabled: state.busy || state.writerSaving || Boolean(jobOf(story)),
      title: known?.description ? `写手子体：${known.description}` : '写手子体：每轮派出的写手按这个角色写作',
      onchange: (event) => pickRole(event.target.value),
    },
    roles.map((r) => h('option', { value: r.slug, text: roleLabel(r) })),
    known ? null : h('option', { value: current, text: `${current}（未安装）`, disabled: true }));
    role.value = current;

    const thread = state.director?.thread;
    return h('div', {
      class: `ts-writer-bar${depth ? '' : ' is-plain'}`, role: 'group',
      'aria-label': isSubagentMode(story) && !isWriterOnly(hand) ? `${handName(hand)} 原生子代理设置` : `${handName(hand)} 写手设置`,
    },
    model, depth, role,
    // The external API never goes through the director, so its session has nothing to show for it.
    openThread && thread && hand !== EXTERNAL_HAND ? h('button', {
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

  function directorBinding(scope) {
    const formId = `ts-director-bind-${scope}-${uid}`;
    const working = (mode) => state.busy && state.directorBusy === mode;
    const prefix = scope === 'desk' ? 'desk-' : '';
    const toggle = h('button', {
      class: 'ts-btn', type: 'button', 'data-focus': prefix + 'director-bind-toggle', disabled: state.busy,
      'aria-expanded': String(state.directorBindOpen), 'aria-controls': state.directorBindOpen ? formId : null,
      onclick: () => toggleDirectorBind(scope), text: '绑定已有导演会话',
    });
    let form = null;
    if (state.directorBindOpen) {
      const bindBtn = h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': prefix + 'director-bind',
        disabled: state.busy || !state.directorBindDraft.trim(), onclick: () => bindDirector(scope),
        text: working('bind') ? '正在核对…' : '绑定',
      });
      form = h('div', { class: 'ts-inline ts-director-bind', id: formId },
        h('input', {
          class: 'ts-field', value: state.directorBindDraft, autocomplete: 'off', spellcheck: 'false',
          placeholder: '导演会话的链接或 ID', 'aria-label': '导演会话的链接或 ID', 'data-focus': prefix + 'director-thread',
          disabled: state.busy,
          oninput: (event) => {
            state.directorBindDraft = event.target.value;
            bindBtn.disabled = state.busy || !state.directorBindDraft.trim();
          },
          onkeydown: (event) => { if (event.key === 'Enter') bindDirector(scope); },
        }),
        bindBtn);
    }
    return { toggle, form };
  }

  // Director mode before a director exists: the one step left, in place of three binding guides.
  function directorSetupPanel() {
    const d = state.defaultDirector;
    const titleId = `ts-director-title-${uid}`;
    const { toggle, form } = directorBinding('main');
    const working = (mode) => state.busy && state.directorBusy === mode;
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
        toggle),
      form,
      noticeLine());
  }

  // Redraws the last floor with the selected, bound writer; the result joins it as another draft.
  function redraftButton(story, hand) {
    const last = story.floors.at(-1);
    if (!isStage3(story) || !last || last.userOnly) return null;
    const same = last.harness === hand;
    return h('button', {
      class: 'ts-btn', type: 'button', 'data-focus': 'redraft', disabled: sendHeld(story), onclick: regenerate,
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
    const after = directed || pending.dispatchKind === 'external' ? `放弃${round}后可以直接重新发送。`
      : `放弃${round}后，要为 ${name} 重新绑定一个新会话。`;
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
        : viaGemini(pending) ? '如果 Gemini App 侧边栏里这一轮的任务还在写，可以稍后重新读取。'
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
    if (pending.dispatchKind === 'external') {
      waiting = redraft
        ? `外部 API${model} 正在重抽第 ${n} 楼，写好后会作为新候选出现在上方。${safe}`
        : `外部 API${model} 正在写第 ${n + 1} 楼，写完后会自动出现在上方。最长等 3 分钟，超时会报错。`;
    } else if (!directed) {
      waiting = redraft
        ? `${name} 正在重抽第 ${n} 楼，写好后会作为新候选出现在上方。${safe}`
        : `${name} 正在写第 ${n + 1} 楼。写完后会自动出现在上方。`;
    } else if (viaGemini(pending)) {
      // Gemini writes in its own window; the session button below still leads to the director.
      const where = `Gemini 侧边栏里名为「酒馆 · ${story.name ?? story.card?.name ?? '角色'} · 第 ${redraft ? n : n + 1} 层」的任务`;
      waiting = pending.stage !== 'writing'
        ? `酒馆导演正在后台唤醒 Gemini App。唤醒时 Gemini 不能在前台，也不要在它的输入框里留草稿。${redraft ? safe : ''}`
        : redraft
          ? `Gemini App 正在${where}里重抽，写好后会作为新候选出现在上方。${safe}`
          : `Gemini App 正在${where}里执笔，写完后会自动出现在上方。`;
      if (geminiSlow(pending)) {
        waiting += ' 已经超过 3 分钟，比平时久。Gemini 可能在等你允许 tavern-studio 的工具，'
          + '或者在等别的确认：请打开 Gemini 看一下这个任务。停止本轮会一并停下 Gemini 里的任务。';
      }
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
    planBtn = null;
    if (dock.hidden) { dock.replaceChildren(); return; }
    applyDock();
    const hand = currentHand();
    const directed = isDirectorMode(story);
    // Until a director exists its card is the only thing to do here, so the writer row waits, unless the
    // external API, which needs no director, is there to pick instead.
    const setup = directed && hand !== EXTERNAL_HAND && !held(story) && !directorReady();
    let panel;
    if (story.pending) panel = pendingPanel(story);
    else if (draftOf(story)) panel = heldPanel(story);
    else if (setup) panel = directorSetupPanel();
    else if (!directed && !isWriterOnly(hand) && !story.bindings?.[hand]) panel = bindPanel(hand);
    else panel = writePanel(story, hand);
    // A fork has no bound thread. Keep the edited action visible until a writer is ready.
    if (draftBox.value && !held(story) && !panel.contains(draftBox)) {
      draftBox.disabled = state.busy;
      draftBox.placeholder = '待发送的行动';
      panel.append(h('label', { class: 'ts-label' }, '待发送的行动', draftBox));
    }
    dock.dataset.hand = setup ? state.defaultDirector.harness : hand;
    const job = jobOf(story);
    // The body scrolls inside a dock set shorter than its content; the grip stays on the top edge.
    dockBody.replaceChildren(h('div', { class: 'ts-measure' },
      job ? jobBar(story, job) : null,
      setup && !externalReady() ? null : handPicker(story, hand, turnHeld(story)), panel));
    if (dock.firstChild !== dockGrip || dock.lastChild !== dockBody) dock.replaceChildren(dockGrip, dockBody);
    keepDockEnd();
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

  const amount = (value) => Math.max(0, intOf(value, 0));
  const tokenText = (value) => `约 ${amount(value).toLocaleString('zh-CN')} tokens`;
  const explainFold = (focus, title, ...kids) => h('details', { class: 'ts-explain' },
    h('summary', { 'data-focus': focus, text: title }), kids);

  function tokenParts(tokens) {
    const parts = list(tokens?.parts);
    return parts.length ? explainFold('explain-tokens', '分段估算',
      h('p', { class: 'ts-hint', text: '按字数估算，各模型的分词不同，实际用量会有出入。' }),
      h('ul', { class: 'ts-explain-list' }, parts.map((part) => h('li', { class: 'ts-explain-pair' },
        h('span', { text: SEGMENT_NAMES.get(part?.key) ?? '其他' }),
        h('span', { text: tokenText(part?.tokens) }))))) : null;
  }

  function historyRanges(history) {
    const ranges = list(history?.ranges);
    if (!ranges.length) return null;
    const shown = ranges.slice(-200);
    return h('section', { class: 'ts-explain', 'data-part': 'history' }, h('h3', { text: '历史范围' }),
      ranges.length > shown.length || amount(history.older)
        ? h('p', { class: 'ts-hint', text: '更早的楼层没有列出。' }) : null,
      h('ul', { class: 'ts-explain-list' }, shown.map((range) => {
        const from = amount(range?.from), to = amount(range?.to);
        const reason = range?.reason ? `：${HISTORY_REASONS.get(range.reason) ?? '原因未知'}` : '';
        return h('li', {
          class: range?.mode === 'omitted' ? 'is-out' : null,
          text: `${from === to ? `第 ${from} 楼` : `第 ${from}–${to} 楼`} · ${HISTORY_MODES.get(range?.mode) ?? '其他'}${reason}`,
        });
      })));
  }

  function loreRow(row) {
    const trigger = LORE_TRIGGERS.get(row.trigger) ?? '';
    const place = row.position === 'template' ? '模板插入' : row.position === 'supplement' ? '补充世界书'
      : row.position ? lorePosition(row.position, row.depth) : '';
    const facts = [
      row.status === 'sent' ? '' : LORE_REASONS.get(row.reason) ?? '原因未知',
      trigger && row.keyword ? `${trigger}「${row.keyword}」` : trigger,
      place,
      row.outlet ? `出口「${row.outlet}」` : '',
      LORE_FIXES.get(row.fixed) ?? '',
    ].filter(Boolean).join(' · ');
    return h('li', null,
      h('span', { class: 'ts-hit-book', text: `${row.book || '世界书'} · ` }),
      h('span', { text: row.comment || '未命名词条' }),
      h('span', { class: 'ts-explain-why', text: facts }));
  }

  // Hit entries with nowhere to go come first: they are the ones that only look as if they work.
  function loreSection(lore) {
    const rows = list(lore?.rows).filter(isPlainObject);
    const group = (status) => {
      const found = rows.filter((row) => row.status === status);
      return found.length ? h('ul', { class: 'ts-explain-list', 'data-group': status }, found.map(loreRow)) : null;
    };
    const unplaced = amount(lore?.unplaced), sent = amount(lore?.sent), missed = amount(lore?.missed);
    const more = unplaced + sent + missed - rows.length;
    return h('section', { class: 'ts-explain', 'data-part': 'lore' }, h('h3', { text: '世界书' }),
      lore ? null : h('p', { class: 'ts-hint', text: '没有启用中的世界书词条。' }),
      unplaced ? [h('h4', { class: 'is-warn', text: `命中了，但没有位置可放（${unplaced}）` }), group('unplaced')] : null,
      lore ? h('h4', { text: `已送出（${sent}）` }) : null,
      group('sent'),
      missed ? explainFold('explain-missed', `未送出（${missed}）`, group('missed')) : null,
      more > 0 ? h('p', { class: 'ts-hint', text: `另有 ${more} 条没有列出。` }) : null,
      amount(lore?.disabled) ? h('p', { class: 'ts-hint', text: `另有 ${amount(lore.disabled)} 条已停用。` }) : null);
  }

  function presetSlots(breakdown) {
    const slots = list(breakdown.slots).filter(isPlainObject);
    if (!slots.length) return null;
    return explainFold('explain-slots', `预设槽位（${slots.length}）`,
      h('ul', { class: 'ts-explain-list' }, slots.map((slot, index) => {
        const history = slot.position === 'history';
        const facts = history ? '聊天历史放在这里，见「历史范围」' : [
          slot.marker ? '插槽' : '',
          SLOT_ROLES.get(slot.role) ?? '',
          slot.position === 'depth' ? `深度 ${intOf(slot.depth, 0)}` : SLOT_PLACES.get(slot.position) ?? '',
          slot.empty ? '为空，未送出' : slot.unsent ? '深度无效，未送出' : tokenText(slot.tokens),
        ].filter(Boolean).join(' · ');
        const head = [
          h('span', { text: slot.name || slot.identifier || '未命名条目' }),
          h('span', { class: 'ts-explain-why', text: facts }),
        ];
        return h('li', null, typeof slot.text === 'string' && slot.text
          ? h('details', null,
            h('summary', { 'data-focus': `explain-slot-${index}` }, head),
            h('pre', { class: 'ts-prompt', tabindex: '0', text: slot.text }))
          : [head, slot.textOmitted ? h('span', { class: 'ts-explain-why', text: '内容太长，这里只列出估算。' }) : null]);
      })),
      amount(breakdown.moreSlots)
        ? h('p', { class: 'ts-hint', text: `另有 ${amount(breakdown.moreSlots)} 个条目没有列出。` }) : null);
  }

  let sheetPreview = null;
  function renderSheet() {
    const preview = state.preview;
    sheet.hidden = !preview;
    // Kept as built while it shows the same preview, so open folds and the scroll position stay.
    if (preview === sheetPreview) return;
    sheetPreview = preview;
    if (!preview) { sheet.replaceChildren(); return; }
    const { breakdown } = preview;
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
        breakdown ? h('span', { class: 'ts-gauge-size', text: `${tokenText(breakdown.tokens?.total)}（估算）` }) : null,
        preview.detailed ? h('span', { text: preview.presetName ? `预设「${preview.presetName}」` : '未使用预设' }) : null,
        h('span', { text: `共 ${preview.prompt.length.toLocaleString('zh-CN')} 字` }),
        preview.ejsEvaluated ? h('span', { class: 'ts-tag', text: '已执行 EJS 沙箱' }) : null,
        preview.filteredHits > 0 ? h('span', { class: 'ts-tag', text: `注音替换 ${preview.filteredHits} 处` }) : null,
        preview.padded ? h('span', { class: 'ts-tag', text: '已加前置语料' }) : null),
      breakdown ? tokenParts(breakdown.tokens) : null,
      preview.truncatedFloors > 0
        ? h('p', { class: 'ts-notice', text: `历史较长，最早的 ${preview.truncatedFloors} 楼没有放进这一轮的上下文。` })
        : null,
      breakdown ? [historyRanges(breakdown.history), loreSection(breakdown.lore), presetSlots(breakdown)]
        : preview.detailed ? loreHits(preview.matchedLore) : null,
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

  function toggleRow({ focus, checked, title, tags = [], meta, onchange, disabled = false }) {
    return h('label', { class: 'ts-entry' },
      h('input', {
        type: 'checkbox', class: 'ts-check', checked: Boolean(checked), disabled: state.busy || disabled, 'data-focus': focus,
        onchange: (event) => onchange(event.target.checked),
      }),
      h('span', { class: 'ts-entry-main' },
        h('span', { class: 'ts-entry-head' },
          h('span', { class: 'ts-entry-name', text: title }),
          tags.filter(Boolean).map((tag) => h('span', { class: 'ts-tag', text: tag }))),
        meta ? h('span', { class: 'ts-entry-meta', text: meta }) : null));
  }

  // ----- stage eight: the pieces every editor is made of

  // A labelled control on its own line, with an optional hint beneath it.
  function fieldRow(label, id, control, hint) {
    return h('div', { class: 'ts-slip-field' },
      h('label', { class: 'ts-label', for: id, text: label }),
      control,
      hint ? h('p', { class: 'ts-hint', text: hint }) : null);
  }

  // A short field in the editor grid: position, depth, order, role.
  function fieldCell(label, id, control) {
    return h('div', { class: 'ts-slip-cell' }, h('label', { class: 'ts-label', for: id, text: label }), control);
  }

  function choice(id, focus, options, value, onchange) {
    const select = h('select', { id, class: 'ts-choice', 'data-focus': focus, onchange: (event) => onchange(event.target.value) },
      options.map(([key, text]) => h('option', { value: key, text })));
    select.value = value;
    return select;
  }

  function numberField(id, focus, value, { min, max, placeholder } = {}, oninput) {
    return h('input', {
      id, class: 'ts-field ts-number', type: 'number', step: '1', inputmode: 'numeric', value, placeholder,
      min: min == null ? null : String(min), max: max == null ? null : String(max), 'data-focus': focus,
      oninput: (event) => oninput(event.target.value),
    });
  }

  // The question before something saved is deleted; 保留 is first and takes the focus.
  function inlineAsk(text, onCancel, onConfirm, confirmText) {
    return h('div', { class: 'ts-confirm', role: 'group', 'aria-label': text },
      h('p', { text }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'delete-cancel', onclick: onCancel, text: '保留' }),
        h('button', {
          class: 'ts-danger', type: 'button', 'data-focus': 'delete-confirm', disabled: state.busy, onclick: onConfirm, text: confirmText,
        })));
  }

  // An editor slip: what is being written, its fields, then 取消 and the save that closes it.
  function slip({ label, title, kids, cancel, save, saveText, saveFocus, cancelFocus, status = null }) {
    return h('div', { class: 'ts-slip', role: 'group', 'aria-label': label },
      title ? h('p', { class: 'ts-slip-title', text: title }) : null,
      kids,
      h('div', { class: 'ts-row ts-slip-foot' },
        status ?? h('span'),
        h('div', { class: 'ts-row-tools' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': cancelFocus, onclick: cancel, text: '取消' }),
          h('button', { class: 'ts-primary', type: 'button', 'data-focus': saveFocus, disabled: state.busy, onclick: save, text: saveText }))));
  }

  // The entry form, for a library book and the card's own alike. Depth and role only
  // mean something inside the chat, so they show only there; the switch never rebuilds the form.
  function loreFormView(form) {
    const v = form.values;
    const id = (key) => `ts-lf-${uid}-${key}`;
    const keysField = fieldRow('关键词', id('keys'), h('input', {
      id: id('keys'), class: 'ts-field', value: v.keysText, autocomplete: 'off', 'data-focus': 'lf-keys',
      placeholder: '用逗号分隔，例如：城门, 守卫',
      oninput: (event) => { v.keysText = event.target.value; },
    }), '对话里出现其中任意一个词，这条就会写进上下文。');
    keysField.hidden = v.constant;
    const depthCell = fieldCell('深度', id('depth'), numberField(id('depth'), 'lf-depth', v.depth, { min: 0, max: 99 }, (value) => { v.depth = value; }));
    const roleCell = fieldCell('角色', id('role'), choice(id('role'), 'lf-role', ROLES, v.role, (value) => { v.role = value; }));
    const outletCell = fieldCell('出口名称', id('outlet'), h('input', {
      id: id('outlet'), class: 'ts-field', value: v.outletName, autocomplete: 'off', 'data-focus': 'lf-outlet',
      placeholder: '例如：天气', oninput: (event) => { v.outletName = event.target.value; },
    }));
    const syncPlace = () => {
      depthCell.hidden = v.position !== 'in_chat';
      roleCell.hidden = v.position !== 'in_chat';
      outletCell.hidden = v.position !== 'outlet';
    };
    syncPlace();
    const name = form.base.comment.trim() || splitKeys(form.base.keysText)[0] || '';
    return slip({
      label: form.uid == null ? '新增词条' : '编辑词条',
      title: form.uid == null ? (form.scope === 'card' ? '新增内置词条' : '新增词条') : `编辑「${name || '未命名词条'}」`,
      kids: [
        fieldRow('标题', id('comment'), h('input', {
          id: id('comment'), class: 'ts-field', value: v.comment, autocomplete: 'off', 'data-focus': 'lf-comment',
          placeholder: '只给自己看的备注，例如：王都的城门',
          oninput: (event) => { v.comment = event.target.value; },
        })),
        fieldRow('触发方式', id('mode'), choice(id('mode'), 'lf-mode', [
          ['keyword', '绿灯：对话提到关键词时写入'],
          ['constant', '蓝灯：始终常驻上下文'],
        ], v.constant ? 'constant' : 'keyword', (value) => {
          v.constant = value === 'constant';
          keysField.hidden = v.constant;
        })),
        keysField,
        fieldRow('内容', id('content'), h('textarea', {
          id: id('content'), class: 'ts-field ts-note-box', rows: '6', value: v.content, 'data-focus': 'lf-content',
          placeholder: '写进上下文的设定正文。',
          oninput: (event) => { v.content = event.target.value; },
        })),
        h('div', { class: 'ts-slip-grid' },
          fieldCell('注入位置', id('position'), choice(id('position'), 'lf-position', LORE_PLACES, v.position, (value) => {
            v.position = value;
            syncPlace();
          })),
          depthCell,
          roleCell,
          outletCell,
          fieldCell('顺序', id('order'), numberField(id('order'), 'lf-order', v.order, { min: -10000, max: 100000 }, (value) => { v.order = value; }))),
        h('div', { class: 'ts-entries' },
          toggleRow({
            focus: 'lf-prevent', checked: v.preventRecursion, title: '防止递归',
            meta: '这条的内容不会再触发其他词条。', onchange: (on) => { v.preventRecursion = on; },
          }),
          toggleRow({
            focus: 'lf-exclude', checked: v.excludeRecursion, title: '排除递归',
            meta: '其他词条的内容不会触发这一条。', onchange: (on) => { v.excludeRecursion = on; },
          })),
      ],
      cancel: cancelLoreForm, save: saveLoreForm, saveText: '保存词条', saveFocus: 'lf-save', cancelFocus: 'lf-cancel',
    });
  }

  // One entry: its switch, then 编辑 and 删除; the delete question or the form opens beneath it.
  function loreItem(entry, { scope, bookId, focus, onToggle }) {
    const entryId = String(entry.uid);
    const keys = list(entry.keys).map(String).filter(Boolean);
    const name = str(entry.comment) || keys[0] || `词条 ${entryId}`;
    const form = state.desk.loreForm;
    const editing = Boolean(form) && form.scope === scope && form.bookId === bookId && form.uid === entryId;
    const kind = scope === 'card' ? 'cardlore' : 'lore';
    const key = scope === 'card' ? entryId : `${bookId}:${entryId}`;
    const editable = typeof entry.content === 'string';
    const tools = stage8Ready() ? h('span', { class: 'ts-entry-tools' },
      h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': `${kind}-edit-${key}`, disabled: state.busy || editing || !editable,
        title: editable ? null : '当前后端没有提供这条词条的全文，暂时不能编辑', 'aria-expanded': String(editing),
        onclick: () => openLoreForm(scope, bookId, entry), text: '编辑',
      }),
      h('button', {
        class: 'ts-mini is-danger', type: 'button', 'data-focus': `${kind}-delete-${key}`, disabled: state.busy,
        onclick: () => askDelete(kind, key), text: '删除',
      })) : null;
    return h('div', { class: `ts-entry-item${editing ? ' is-editing' : ''}` },
      h('div', { class: 'ts-entry-line' },
        toggleRow({
          focus, checked: entry.enabled !== false, title: name,
          tags: [entry.constant ? '常驻' : '', lorePosition(entry.position, entry.depth)],
          meta: keys.length ? `关键词：${keys.join('、')}` : entry.constant ? '常驻词条，不需要关键词。' : '没有关键词。',
          onchange: onToggle,
        }),
        tools),
      isConfirming(kind, key)
        ? inlineAsk(`删除${scope === 'card' ? '内置' : ''}词条「${name}」？删除后无法恢复。`, () => cancelDelete(kind, key),
          () => deleteLoreEntry(scope, bookId, entry, name), '删除词条')
        : null,
      editing ? loreFormView(form) : null);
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
        h('p', { class: 'ts-hint', text: '每个后端要各自绑定一个专用会话；回滚、编辑或换稿之后，要重新绑定新会话。'
          + '模型和思考深度由绑定的会话自己决定，书房不传模型。' }));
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
      const tierNote = execution === 'thread' ? '' : '子代理的档位只是请求，书房无法核实实际用的模型；要指定具体模型，请用子会话模式。';
      modeField = [
        h('label', { class: 'ts-label', for: modeId, text: '导演派发方式' }),
        modeSelect,
        h('p', { class: 'ts-hint', text: (harness || execution === 'subagent' ? explain : `${explain}原生子代理要等导演就位后才能选用。`)
          + tierNote }),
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
          title: `用默认配置（${handName(state.defaultDirector.harness)}，${state.defaultDirector.model || '后端默认模型'}）新建一个导演会话`,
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
    const editable = stage8Ready();
    const cardBook = editable ? cardBookSlot(story) : null;
    const rows = [];
    if (embedded) {
      const row = toggleRow({
        focus: 'story-embedded', checked: embedded.enabled, title: embedded.name || '角色卡自带的世界书',
        tags: ['卡内'], meta: `${embedded.entryCount ?? 0} 条词条`,
        onchange: (on) => {
          if (state.busy) return;
          embedded.enabled = on;
          configure({ embeddedLorebookEnabled: on }, on ? '已启用卡内世界书。' : '已停用卡内世界书。');
        },
      });
      rows.push(cardBook ? h('div', { class: 'ts-entry-line' }, row, h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': 'cardlore-open', 'aria-expanded': String(cardBook.open),
        'aria-controls': cardBook.open ? `ts-cardlore-${uid}` : null, onclick: toggleCardBook,
        text: cardBook.open ? '收起词条' : '编辑内置词条',
      })) : row);
    }
    for (const book of books) {
      const tags = [...(book.id === story.helperChatLorebookId ? ['聊天'] : []), ...(book.global ? ['全局'] : [])];
      const row = toggleRow({
        focus: `story-book-${book.id}`, checked: chosen.has(book.id), title: book.name || '未命名',
        ...(tags.length && { tags }), meta: `${book.entryCount ?? 0} 条词条${book.global ? ' · 所有故事都在用' : ''}`,
        onchange: (on) => {
          if (state.busy) return;
          const next = books.map((b) => b.id).filter((id) => (id === book.id ? on : chosen.has(id)));
          story.lorebookIds = next;
          configure({ lorebookIds: next }, on ? `已为本故事启用世界书「${book.name}」。` : `已停用世界书「${book.name}」。`);
        },
      });
      // A script can make a worldbook global; the player can always take that back here.
      rows.push(book.global ? h('div', { class: 'ts-entry-line' }, row, h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': `story-book-global-${book.id}`, text: '取消全局',
        onclick: () => void act(async () => {
          const result = await invoke('lorebook.setGlobal', { id: book.id, global: false });
          if (Array.isArray(result?.lorebooks)) state.lib.lorebooks = result.lorebooks;
        }),
      })) : row);
    }
    // A card without a lorebook of its own can start one here; its entries live in the card.
    const startOwn = cardBook && !embedded ? h('p', { class: 'ts-hint' }, '这张卡没有自带世界书。',
      h('button', {
        class: 'ts-link', type: 'button', 'data-focus': 'cardlore-open', 'aria-expanded': String(cardBook.open),
        onclick: () => (cardBook.open ? toggleCardBook() : newCardBook()), text: cardBook.open ? '收起' : '新建内置词条',
      })) : null;
    return part('世界书',
      rows.length ? h('div', { class: 'ts-entries' }, rows) : null,
      startOwn,
      cardBook?.open ? cardBookView(story, cardBook) : null,
      books.length ? null : goLink(embedded ? '世界书库里还没有外部世界书。' : '世界书库还是空的。', 'lorebooks', editable ? '去新建或导入' : '去导入世界书'));
  }

  function cardBookView(story, slot) {
    const data = slot.data;
    const form = state.desk.loreForm?.scope === 'card' ? state.desk.loreForm : null;
    const adding = Boolean(form) && form.uid == null;
    const kids = [];
    if (!data && !adding) {
      kids.push(detailMissing(slot, '内置世界书', loadCardBook));
    } else {
      kids.push(h('div', { class: 'ts-detail-tools' },
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': 'cardlore-new', disabled: state.busy || adding,
          onclick: () => openLoreForm('card', 'embedded', null), text: '+ 新增词条',
        })));
      if (adding) kids.push(loreFormView(form));
      const entries = list(data?.entries);
      kids.push(entries.map((entry) => loreItem(entry, {
        scope: 'card', bookId: 'embedded', focus: `cardlore-entry-${entry.uid}`, onToggle: (on) => toggleCardEntry(entry, on),
      })));
      if (data && !entries.length && !adding) kids.push(h('p', { class: 'ts-hint', text: '还没有内置词条。' }));
    }
    kids.push(h('p', { class: 'ts-hint', text: '内置词条保存在本故事的角色卡里，从下一楼起生效。' }));
    return h('div', { class: 'ts-subdesk', id: `ts-cardlore-${uid}`, role: 'group', 'aria-label': '内置世界书词条' }, kids);
  }

  function playerPart(story) {
    const personas = state.lib.personas;
    const desk = state.desk;
    // A draft opened only because no persona was set must not outlive that: picking one shows the persona.
    const customMode = (desk.custom?.id === story.id && !desk.custom.auto) || !story.personaId || !personas.length;
    if (customMode && desk.custom?.id !== story.id) desk.custom = { id: story.id, text: story.player ?? '', auto: true };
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
      if (persona && imageReady()) kids.push(avatarRow({ id: persona.avatar, name: persona.name, target: 'persona', focus: 'persona-face' }));
    }
    kids.push(personaBinding(story, customMode ? null : personas.find((p) => p.id === story.personaId)));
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
      h('div', { class: 'ts-row ts-row-end' }, save),
      notePlacement(story));
  }

  // Where the note goes, as in SillyTavern's Author's Note panel. A story from before these settings
  // reports none and keeps the note beside the action.
  function notePlacement(story) {
    if (!('authorsNoteInterval' in story)) return null;
    const depth = Number.isInteger(story.authorsNoteDepth) ? story.authorsNoteDepth : null;
    const number = (focus, label, value, min, max, apply) => h('label', { class: 'ts-note-num' },
      h('span', { text: label }),
      h('input', {
        class: 'ts-field ts-number', type: 'number', step: '1', min: String(min), max: String(max), value: String(value),
        'data-focus': focus, disabled: state.busy,
        onchange: (event) => {
          const n = Number(event.target.value);
          if (Number.isInteger(n) && n >= min && n <= max) apply(n);
          else event.target.value = String(value);
        },
      }));
    const where = h('select', {
      class: 'ts-field', 'data-focus': 'note-where', disabled: state.busy, 'aria-label': '作者注释的位置',
      onchange: (event) => configure({ authorsNoteDepth: event.target.value === 'depth' ? 4 : null },
        event.target.value === 'depth' ? '作者注释改为按聊天深度插入。' : '作者注释改回放在本轮行动旁。'),
    },
    h('option', { value: 'action', text: '放在本轮行动旁' }),
    h('option', { value: 'depth', text: '按聊天深度插入' }));
    where.value = depth === null ? 'action' : 'depth';
    const role = h('select', {
      class: 'ts-field', 'data-focus': 'note-role', disabled: state.busy || depth === null, 'aria-label': '作者注释的身份',
      onchange: (event) => configure({ authorsNoteRole: event.target.value }, '作者注释的身份已更新。'),
    },
    [['system', '系统'], ['user', '玩家'], ['assistant', '角色']].map(([value, text]) => h('option', { value, text })));
    role.value = story.authorsNoteRole || 'system';
    return h('div', { class: 'ts-note-place' },
      where,
      depth === null ? null : number('note-depth', '深度', depth, 0, 99,
        (n) => configure({ authorsNoteDepth: n }, `作者注释改为插在倒数第 ${n} 条消息处。`)),
      depth === null ? null : role,
      number('note-interval', '每几轮', story.authorsNoteInterval ?? 1, 0, 99,
        (n) => configure({ authorsNoteInterval: n }, n ? `作者注释改为每 ${n} 轮插入一次。` : '作者注释暂停插入。')),
      h('p', { class: 'ts-hint', text: '深度 0 在本轮行动之后，1 在行动之前，数字越大越靠前。世界书里放在「作者注释前后」的条目会随它一起插入；每几轮填 0 时都不插入。' }));
  }

  // A number that saves on change and puts back the saved value when the entry is out of range.
  function savedNumber(focus, label, value, min, max, apply, step = '1') {
    return h('label', { class: 'ts-note-num' },
      h('span', { text: label }),
      h('input', {
        class: 'ts-field ts-number', type: 'number', step, min: String(min), max: String(max), value: String(value),
        'data-focus': focus, disabled: state.busy,
        onchange: (event) => {
          const n = Number(event.target.value);
          if (Number.isFinite(n) && (step !== '1' || Number.isInteger(n)) && n >= min && n <= max) apply(n);
          else event.target.value = String(value);
        },
      }));
  }

  // Hiding by range: long stories are trimmed a stretch at a time.
  function hiddenRangePart(story) {
    if (!canHide(story)) return null;
    let draft = state.desk.hideRange;
    if (!draft || draft.id !== story.id) draft = state.desk.hideRange = { id: story.id, text: '' };
    const locked = () => state.busy || held(story) || !draft.text.trim();
    const apply = (hidden) => {
      if (!locked()) setFloorsHidden(draft.text.trim(), hidden, 'desk');
    };
    const buttons = [true, false].map((hidden) => h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': hidden ? 'hide-range-apply' : 'hide-range-restore',
      disabled: locked(), onclick: () => apply(hidden), text: hidden ? '隐藏' : '恢复',
    }));
    const id = `ts-hide-range-${uid}`;
    return h('div', { class: 'ts-slip-field' },
      h('label', { class: 'ts-label', for: id, text: '按楼层隐藏或恢复' }),
      h('div', { class: 'ts-range-row' },
        h('input', {
          id, class: 'ts-field', type: 'text', maxlength: '256', value: draft.text, placeholder: '例如 1-10，12',
          'data-focus': 'hide-range', autocomplete: 'off',
          oninput: (event) => {
            draft.text = event.target.value;
            for (const button of buttons) button.disabled = locked();
          },
          onkeydown: (event) => {
            if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            apply(true);
          },
        }),
        buttons),
      h('p', { class: 'ts-hint', text: `当前隐藏 ${story.hiddenFloorCount} 楼。隐藏的楼层不进入续写和规划的上下文，正文、状态和存档照常保留，随时可以恢复。`
        + '表格和档案仍读取全部楼层，已经写进去的内容不会回退。直连会话要换绑新会话才会彻底忘掉。' }));
  }

  // v0.9.2: history depth, summaries, world info scanning and leftover tags used to be fixed.
  // Only a backend that reports them gets their controls, so an older one never receives them.
  function contextPart(story) {
    if (!('historyFloors' in story)) return null;
    const memory = story.memoryEnabled === true;
    const ask = syncSummaryAsk(story);
    const save = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'summary-ask-save',
      disabled: state.busy || ask.text.trim() === ask.base, onclick: saveSummaryAsk, text: '保存摘要要求',
    });
    const tags = choice(`ts-tags-${uid}`, 'story-unknown-tags', UNKNOWN_TAG_MODES, story.unknownTagMode || 'fold', (value) => {
      const label = UNKNOWN_TAG_MODES.find(([key]) => key === value)?.[1].replace('（默认）', '') ?? value;
      configure({ unknownTagMode: value }, `没被正则处理的自定义标签改为「${label}」。`);
    });
    tags.disabled = state.busy;
    return part('上下文与世界书',
      h('div', { class: 'ts-note-place' },
        savedNumber('ctx-history', '不开记忆时带入最近几楼', story.historyFloors ?? 16, 1, 100,
          (n) => configure({ historyFloors: n }, `不开记忆摘要时，改为带入最近 ${n} 楼全文。`)),
        savedNumber('ctx-summaries', '摘要最多几条', story.summaryFloors ?? 40, 0, 200,
          (n) => configure({ summaryFloors: n }, n ? `记忆摘要最多带入 ${n} 条。` : '不再带入较早楼层的摘要。')),
        savedNumber('ctx-summary-length', '每条摘要约几字', story.summaryLength ?? 200, 50, 1000,
          (n) => configure({ summaryLength: n }, presetAsksSummary(story)
            ? `已记下每楼约 ${n} 字。本故事由预设提供摘要，暂不生效。` : `每楼摘要改为约 ${n} 字。`))),
      h('p', { class: 'ts-hint', text: memory
        ? '开着记忆摘要时，最近几楼用上面「保留全文的最近楼数」，再往前按摘要条数带入。上下文超过 256 KiB 时仍会先去掉最早的楼层。'
        : '摘要条数和长度在开启记忆摘要后生效。上下文超过 256 KiB 时仍会先去掉最早的楼层。' }),
      hiddenRangePart(story),
      h('label', { class: 'ts-label', for: `ts-summary-ask-${uid}`, text: '摘要的额外要求（可留空）' }),
      h('textarea', {
        id: `ts-summary-ask-${uid}`, class: 'ts-field ts-note-box', rows: '3', value: ask.text,
        placeholder: '例如：记下人物关系的变化和未解决的悬念。', 'data-focus': 'summary-ask',
        oninput: (event) => {
          ask.text = event.target.value;
          save.disabled = state.busy || ask.text.trim() === ask.base;
        },
      }),
      h('div', { class: 'ts-row ts-row-end' }, save),
      h('div', { class: 'ts-entries' },
        'presetSummary' in story ? toggleRow({
          focus: 'preset-summary', checked: story.presetSummary === true, title: '由预设提供摘要', meta: presetSummaryHint('上面'),
          onchange: (on) => configure({ presetSummary: on }, !on ? '摘要改回内置要求。'
            : story.presetId ? '摘要改为只按预设的要求输出。' : '已开启。本故事还没选预设，暂时仍用内置要求。'),
        }) : null,
        'layeredSummary' in story ? toggleRow({
          focus: 'layered-summary', checked: story.layeredSummary === true, title: '复用章节总结',
          meta: chapterSummaryHint(story.pairedHistoryInfo ?? { chapters: 0, usable: 0 }),
          onchange: (on) => configure({ layeredSummary: on }, !on ? '不再复用章节总结，改回逐楼摘要。'
            : story.pairedHistoryInfo?.usable ? `已开启，当前可用 ${story.pairedHistoryInfo.usable} 段章节总结。`
              : '已开启。本周目暂时没有可用的章节总结，仍用逐楼摘要。'),
        }) : null,
        toggleRow({
          focus: 'lore-recursion', checked: story.loreRecursion !== false, title: '世界书递归扫描',
          meta: '被触发的词条内容也参与扫描，可以再触发别的词条。',
          onchange: (on) => configure({ loreRecursion: on }, on ? '已开启世界书递归扫描。' : '已关闭世界书递归扫描。'),
        }),
        toggleRow({
          focus: 'lore-whole-words', checked: story.loreWholeWords !== false, title: '世界书整词匹配',
          meta: '英文关键词只匹配完整单词，例如 cat 不会命中 catalog。',
          onchange: (on) => configure({ loreWholeWords: on }, on ? '已开启世界书整词匹配。' : '已关闭世界书整词匹配。'),
        })),
      fieldRow('没被正则处理的自定义标签', `ts-tags-${uid}`, tags, '开启美化卡片视图时生效，纯文本视图不受影响。'));
  }

  function readingPart() {
    const [sizeMin, sizeMax] = READING_LIMITS.size;
    const [leadMin, leadMax] = READING_LIMITS.leading;
    const [zoomMin, zoomMax] = READING_LIMITS.zoom;
    const change = (patch, message) => {
      reading = readingOf({ ...reading, ...patch });
      try { win.localStorage?.setItem(READING_KEY, JSON.stringify(reading)); } catch { /* storage may be blocked */ }
      applyReading(root, reading);
      say(message);
      render();
    };
    const blank = (n) => (n == null ? '' : n);
    const number = (focus, label, value, min, max, step, key, unit) => h('label', { class: 'ts-note-num' },
      h('span', { text: label }),
      h('input', {
        class: 'ts-field ts-number', type: 'number', step, min: String(min), max: String(max), value: String(blank(value)),
        placeholder: '默认', 'data-focus': focus,
        onchange: (event) => {
          const raw = event.target.value.trim();
          const n = Number(raw);
          if (!raw && key !== 'zoom') change({ [key]: null }, `${label}恢复默认。`);
          else if (raw && Number.isFinite(n) && n >= min && n <= max) change({ [key]: n }, `${label}改为 ${n}${unit}。`);
          else event.target.value = String(blank(value));
        },
      }));
    const width = choice(`ts-measure-${uid}`, 'reading-width', READING_WIDTHS, reading.width, (value) => {
      const label = READING_WIDTHS.find(([key]) => key === value)?.[1] ?? value;
      change({ width: value }, `版心宽度改为「${label}」。`);
    });
    const changed = JSON.stringify(reading) !== JSON.stringify(READING_DEFAULT);
    return part('阅读显示',
      h('div', { class: 'ts-note-place' },
        number('reading-size', '正文字号', reading.size, sizeMin, sizeMax, '0.5', 'size', ' px'),
        number('reading-leading', '行距', reading.leading, leadMin, leadMax, '0.05', 'leading', ' 倍'),
        number('reading-zoom', '页面缩放', reading.zoom, zoomMin, zoomMax, '5', 'zoom', '%')),
      fieldRow('版心宽度', `ts-measure-${uid}`, width),
      h('p', { class: 'ts-hint', text: '行动框为空时，在输入框或正文按 ← / → 可循环切换开场白，或切换末楼已有候选。到最后一稿时不会重抽。' }),
      toggleRow({ focus: 'reading-reply-start', title: '从新回复首行开始阅读', checked: reading.replyStart,
        meta: '收到长回复时定位到正文开头。回看前文时保持原位。',
        onchange: replyStart => change({ replyStart }, replyStart ? '新回复从首行开始。' : '新回复跟随文末。') }),
      toggleRow({ focus: 'reading-position', title: '记住各周目的阅读位置', checked: reading.rememberPosition,
        meta: '在本标签页内切换周目或刷新时，回到上次读到的楼层。存档有改动时打开文末。',
        onchange: rememberPosition => {
          if (!rememberPosition) storePositions([]);
          change({ rememberPosition }, rememberPosition ? '已开启位置记忆。' : '已清除本页的位置记忆。');
        } }),
      h('p', { class: 'ts-hint', text: `字号 ${sizeMin}–${sizeMax}，行距 ${leadMin}–${leadMax}，缩放 ${zoomMin}%–${zoomMax}%。留空用默认值。只保存在这台电脑的这个浏览器里，所有故事共用。` }),
      changed ? h('div', { class: 'ts-row ts-row-end' }, h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': 'reading-reset',
        onclick: () => change({ ...READING_DEFAULT }, '阅读显示已恢复默认。'), text: '恢复默认',
      })) : null);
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
    return part(stage8Ready() ? '角色卡与开场白' : '角色卡',
      h('dl', { class: 'ts-facts' }, rows.map(([key, value]) => [h('dt', { text: key }), h('dd', { text: value })])),
      'avatarImage' in story || imageReady() ? avatarRow({ id: story.avatarImage, name: story.name, target: 'card', focus: 'card-face' }) : null,
      count > 1 && !story.floors.length ? h('p', { class: 'ts-hint', text: '尚未开篇时，可以在开场白下方切换版本。' }) : null,
      stage8Ready() ? cardEditor(story) : null);
  }

  // The card is read only when the editor opens; folding it keeps an unsaved draft.
  function cardEditor(story) {
    const slot = cardSlot(story);
    const bodyId = `ts-card-edit-${uid}`;
    const dirty = cardDirty(slot);
    const head = h('div', { class: 'ts-row' },
      h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': 'card-edit', 'aria-expanded': String(slot.open),
        'aria-controls': slot.open ? bodyId : null, onclick: toggleCardEdit,
        text: slot.open ? '收起编辑' : '编辑角色卡与开场白',
      }),
      !slot.open && dirty ? h('span', { class: 'ts-tag is-ink', text: '有未保存的改动' }) : null);
    if (!slot.open) return head;
    if (!slot.values) return [head, h('div', { id: bodyId }, detailMissing(slot, '角色卡', loadCard))];
    const v = slot.values;
    const id = (key) => `ts-card-${uid}-${key}`;
    const save = h('button', { class: 'ts-primary', type: 'button', 'data-focus': 'card-save', onclick: saveCard, text: '保存角色卡改动' });
    const reset = h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'card-reset', onclick: resetCard, text: '放弃改动' });
    const sync = () => {
      const changed = cardDirty(slot);
      save.disabled = state.busy || !changed;
      reset.disabled = state.busy || !changed;
    };
    const textField = ({ key, label, rows, hint }) => fieldRow(label, id(key), h('textarea', {
      id: id(key), class: 'ts-field ts-note-box', rows: String(rows), value: v[key], 'data-focus': `card-f-${key}`,
      oninput: (event) => { v[key] = event.target.value; sync(); },
    }), hint);
    const greetings = v.alternateGreetings.map((text, i) => h('div', { class: 'ts-greeting' },
      h('div', { class: 'ts-greeting-head' },
        h('label', { class: 'ts-label', for: id(`greet-${i}`), text: `备用开场白 ${i + 1}` }),
        h('button', {
          class: 'ts-mini is-danger', type: 'button', 'data-focus': `card-f-greet-del-${i}`,
          'aria-label': `删除备用开场白 ${i + 1}`, onclick: () => removeGreeting(i), text: '删除',
        })),
      h('textarea', {
        id: id(`greet-${i}`), class: 'ts-field ts-note-box', rows: '4', value: text, 'data-focus': `card-f-greet-${i}`,
        oninput: (event) => { v.alternateGreetings[i] = event.target.value; sync(); },
      })));
    const node = h('div', { class: 'ts-slip', id: bodyId, role: 'group', 'aria-label': '编辑角色卡与开场白' },
      h('p', { class: 'ts-hint', text: '只改本周目保存的角色卡：从下一楼起生效，已经写好的楼层不会改写。' }),
      fieldRow('角色名', id('name'), h('input', {
        id: id('name'), class: 'ts-field', value: v.name, maxlength: '120', autocomplete: 'off', 'data-focus': 'card-f-name',
        oninput: (event) => { v.name = event.target.value; sync(); },
      })),
      h('p', { class: 'ts-sub', text: CARD_GROUPS[0].title }),
      CARD_GROUPS[0].fields.map(textField),
      h('p', { class: 'ts-sub', text: '开场白' }),
      textField({ key: 'firstMessage', label: '主开场白', rows: 5, hint: '开篇时默认用这一版；备用开场白可以在正文开头切换。' }),
      greetings,
      h('div', { class: 'ts-detail-tools' },
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': 'card-f-greet-add', onclick: addGreeting, text: '+ 新增备用开场白',
        })),
      h('p', { class: 'ts-sub', text: CARD_GROUPS[1].title }),
      CARD_GROUPS[1].fields.map(textField),
      h('div', { class: 'ts-row ts-slip-foot' }, reset, save));
    sync();
    return [head, node];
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
        focus: 'story-ejs', checked: story.ejsEnabled !== false, title: 'EJS 动态模板（提示词模板语法）',
        tags: story.cardMeta?.hasEjs ? ['检测到模板'] : [],
        meta: '支持卡片、预设、世界书中的 EJS 变量、异步查询、GENERATE、RENDER 和 @INJECT。',
        onchange: (on) => {
          if (state.busy) return;
          story.ejsEnabled = on;
          configure({ ejsEnabled: on }, on ? '已启用 EJS 动态模板。' : '已停用 EJS 动态模板。');
        },
      }) : null,
      richKnown ? toggleRow({
        focus: 'story-rich', checked: rich, title: '美化卡片沙箱视图',
        tags: [rich ? null : '默认关闭', story.hasRichDisplay ? '检测到美化内容' : null],
        meta: '在独立空源沙箱内渲染美化排版与面板。未开启交互桥接时，可单独指定图片域名。',
        onchange: (on) => {
          if (state.busy) return;
          story.richDisplayEnabled = on;
          configure({ richDisplayEnabled: on }, on ? '已开启美化卡片沙箱视图。' : '已关闭美化卡片沙箱视图，恢复纯文本显示。');
        },
      }) : null),
      rich && (!bridgeOn(story) || accessOf(story).openHttps === false) && Array.isArray(story.imageHosts) ? imageHostsPart(story) : null,
      rich && typeof story.richBridgeEnabled === 'boolean' ? bridgePart(story) : null);
  }

  function imageHostsPart(story) {
    const input = h('input', { type: 'text', class: 'ts-field', maxlength: '8192', 'data-focus': 'image-hosts',
      'aria-label': '图片域名', placeholder: 'img.example.com', value: story.imageHosts.join(', ') });
    return h('div', { class: 'ts-subdesk' },
      h('p', { class: 'ts-sub', text: '图片域名（仅本周目）' }),
      h('p', { class: 'ts-hint', text: '只允许从这些 HTTPS 域名加载图片，无需开启交互桥接。图片请求可携带数据，请只填写信任的域名。最多 32 个，用逗号分隔，清空后保存可撤销。' }),
      h('div', { class: 'ts-row' }, input,
        h('button', { type: 'button', class: 'ts-mini', text: '保存图片域名', onclick: () => {
          if (state.busy || story !== state.story) return;
          const imageHosts = input.value.split(/[\s,，]+/).filter(Boolean);
          focusNext = 'image-hosts';
          configure({ imageHosts }, imageHosts.length ? '已更新图片域名。' : '已清空图片域名。');
        } })));
  }

  // The second switch, its terms in two plain lines, then the card's own helper scripts.
  function bridgePart(story) {
    const on = story.richBridgeEnabled === true;
    const scripts = list(story.cardHelperScripts).filter((s) => isPlainObject(s) && str(s.id));
    const summary = objOf(story.helperScriptSummary);
    const counts = isPlainObject(story.helperScriptSummary)
      ? `全局 ${intOf(summary.globalCount, 0)} 条、预设 ${intOf(summary.presetCount, 0)} 条、角色卡 ${intOf(summary.cardCount, 0)} 条助手脚本，已启用 ${intOf(summary.enabledCount, 0)} 条。`
      : '';
    return h('div', { class: 'ts-subdesk ts-bridge', role: 'group', 'aria-label': '受限卡片交互桥接' },
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'story-rich-bridge', checked: on, title: '启用受限卡片交互桥接（默认关闭）',
          tags: [on ? '已开启' : null],
          meta: '开启后，助手和交互面板默认可从任意 HTTPS 地址加载脚本和资源，并可将已读到的内容发送到外部。',
          onchange: (next) => {
            if (state.busy) return;
            story.richBridgeEnabled = next;
            focusNext = 'story-rich-bridge';
            configure({ richBridgeEnabled: next }, next
              ? '已开启受限交互桥接：点按面板后，它可以填写输入框、更新状态与变量。'
              : '已关闭受限交互桥接，面板恢复为只显示、不交互。');
          },
        })),
      h('dl', { class: 'ts-bridge-terms' },
        h('dt', { text: '可以' }),
        h('dd', { text: '读取当前已载入的对话、状态与变量。助手脚本在独立面板运行，可申请修改最新正文。点击面板可填写输入框、更新状态与变量或切换开场白。' }),
        h('dt', { text: '不能' }),
        h('dd', { text: '读取其他周目、自动发送或续写。读取当前预设、人设、角色资料、正则与世界书需要资源授权或兼容模式。' })),
      scripts.length ? [
        h('p', { class: 'ts-sub', text: '角色卡内置助手脚本' }),
        h('div', { class: 'ts-entries' }, scripts.map((script) => toggleRow({
          focus: `card-helper-${script.id}`, checked: script.enabled === true, title: str(script.name) || '未命名脚本',
          tags: [kib(Math.max(0, intOf(script.bytes, 0)))],
          meta: str(script.info) || '没有备注。',
          onchange: (next) => toggleCardHelper(script, next),
        }))),
        h('p', { class: 'ts-hint', text: on ? '启用的脚本会在每个美化面板载入前依次运行，单条出错不影响面板显示。' : '开启受限交互桥接之后，勾选的脚本才会在美化面板里运行。' }),
      ] : null,
      counts ? h('p', { class: 'ts-hint', text: counts }) : null,
      on && isPlainObject(story.helperAccess) ? accessPart(story) : null);
  }

  // Network access and expanded story resources are independent.
  const ACCESS_ROWS = [
    ['openHttps', '允许任意 HTTPS 脚本和资源', '开启助手后默认启用。脚本可加载外部模块、图片、样式和字体并发起请求。关闭后恢复本周目原有的联网与图片域名设置。'],
    ['compatibility', '酒馆插件兼容模式', '自动读取当前绑定的资源，提供酒馆页面挂载点和 Vue 动态模板编译。联网、写入和生成开关独立生效。'],
    ['generate', '允许脚本发起生成', '脚本的 generate() / generateRaw() 会作为后台任务交给本故事的后台执行方（导演或外部 API），结果交还脚本，不写入楼层。'],
    ['requestHook', '允许脚本改写发送前的请求', '每次续写或重抽前，常驻助手的钩子会拿到真实请求并可增删改；5 秒内没有回应就按原样发送。'],
    ['directWrite', '允许脚本直接写入', '聊天变量、消息变量、消息增删改、世界书和预设的写入不再逐条弹出确认。全局、角色和脚本变量总是直接保存。'],
    ['toolCalls', '允许脚本注册的工具被调用', '脚本发起的生成里，模型可以按文本协议调用脚本注册的函数工具，最多 5 轮。主线续写不经过工具。'],
    ['keepAlive', '离开书房时保持常驻助手运行', '切到其他页面时不关闭常驻助手；整个阅读器关闭后脚本仍会停止。'],
    ['hostDom', '仿照原版酒馆的页面结构', '在脚本的页面里放一份只读的 #chat .mes 结构和 #send_textarea，供按原版选择器查找的脚本使用。'],
    ['network', '允许从下列网址加载模块和资源', '脚本可以从列出的 https 网址加载 ES 模块、样式、字体、图片并发起请求。宿主页面自身的安全策略仍可能拦截。'],
  ];

  function accessPart(story) {
    const access = { generate: false, directWrite: false, requestHook: false, toolCalls: false, network: false,
      openHttps: true, networkHosts: [], hostDom: false, compatibility: false, keepAlive: false, ...story.helperAccess };
    const save = (patch, message, focus) => {
      if (state.busy) return;
      story.helperAccess = { ...access, ...patch };
      focusNext = focus;
      configure({ helperAccess: story.helperAccess }, message);
    };
    const hosts = h('input', { type: 'text', class: 'ts-field', maxlength: '2000', 'data-focus': 'helper-hosts',
      'aria-label': '允许的网址', placeholder: 'cdn.jsdelivr.net, esm.sh, *.example.com',
      value: list(access.networkHosts).join(', ') });
    return h('div', { class: 'ts-subdesk', role: 'group', 'aria-label': '酒馆助手权限' },
      h('p', { class: 'ts-sub', text: '酒馆助手权限（仅本周目，默认允许 HTTPS）' }),
      h('div', { class: 'ts-entries' }, ACCESS_ROWS.filter(([key]) =>
        !(access.openHttps && key === 'network') && !(access.compatibility && key === 'hostDom')).map(([key, title, meta]) => toggleRow({
        focus: `helper-access-${key}`, checked: access[key] === true, title, meta,
        tags: [access[key] === true ? '已开启' : null],
        onchange: (next) => save({ [key]: next }, `已${next ? '开启' : '关闭'}「${title}」，常驻助手会重新载入。`, `helper-access-${key}`),
      }))),
      !access.openHttps && access.network ? h('div', { class: 'ts-row' }, hosts,
        h('button', { type: 'button', class: 'ts-mini', text: '保存网址', onclick: () => {
          const list = hosts.value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
          save({ networkHosts: list }, list.length ? `已允许 ${list.length} 个网址。` : '已清空允许的网址。', 'helper-hosts');
        } })) : null);
  }

  // Flips locally first, like lorebook entries, so the box does not flicker while the call runs.
  function toggleCardHelper(script, on) {
    const story = state.story;
    if (!story || held(story) || state.busy) return;
    const name = str(script.name) || '未命名脚本';
    script.enabled = on;
    focusNext = `card-helper-${script.id}`;
    void act(async () => {
      try {
        const params = { id: story.id, revision: story.revision, scriptId: script.id, enabled: on };
        const { view: result, seq } = await call('story.toggleCardHelper', params);
        const view = viewIn(result);
        if (view) applyView(view, seq);
        say(on ? `已启用卡片脚本「${name}」。` : `已停用卡片脚本「${name}」。`);
      } catch (error) {
        script.enabled = !on;
        throw error;
      }
    }, { refresh: true, scope: 'desk' });
  }

  function memoryPart(story) {
    return part('长期记忆', memoryFields(story));
  }

  // The per-floor summary switch: in 本故事, and again under 记忆分层 in 记忆库; one draft serves both.
  function memoryFields(story) {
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
    const nodes = [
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
      h('div', { class: 'ts-row ts-row-end' }, save)];
    sync();
    return nodes;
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
        state.lib.storyCopy
          ? h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'run-copy', onclick: copyRun, text: '复制这个周目' })
          : null,
        h('span', { class: 'ts-pick' },
          h('input', {
            type: 'file', id: fileId, class: 'ts-file', accept: '.jsonl,.json,application/jsonl,application/x-ndjson,application/json',
            'data-focus': 'chat-import',
            onchange: (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              importChat(file);
            },
          }),
          h('label', { class: 'ts-ghost', for: fileId, text: '导入记录或存档' })),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'story-export', onclick: () => exportStory('archive'), text: '导出存档' }),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'story-export-jsonl', onclick: () => exportStory('jsonl'), text: '导出为 ST 记录' })),
      h('p', { class: 'ts-hint', text: `SillyTavern 的聊天记录（.jsonl，${uploadNote('chat_jsonl')}）和本插件导出的存档（.json）都会导入成这张卡的一个新周目。ST 记录保留聊天变量、独立玩家消息、候选稿和逐稿摘要。完整备份请选书房存档。` }),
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

  // Why the drawer's settings are read-only right now: a turn, a draft or a background job.
  function lockedText(story) {
    const pending = story.pending;
    const job = jobOf(story);
    if (!pending && !draftOf(story) && job) {
      return isAsking(job)
        ? `${jobInfo(job).name}正在等待你在酒馆导演会话里确认。它结束之后，才能调整设定。`
        : `${jobInfo(job).name}正在后台进行。等它结束，才能调整设定；正文照常可读。`;
    }
    const writer = viaDirector(pending) ? `${handName(pending?.harness)} 写手` : handName(pending?.harness);
    return !pending
      ? '正文末尾有一份待处理的草稿。提交或放弃之后，才能调整设定。'
      : isAsking(pending)
        ? viaDirector(pending)
          ? `${pendingSession(pending).who}正在等待你的确认。这一轮结束后，才能调整设定。`
          : `${handName(pending.harness)} 正在写作会话里等待你的确认。这一轮结束后，才能调整设定。`
        : viaGemini(pending)
          ? `Gemini App 正在后台任务里${isRedraft(pending) ? '重抽' : '执笔'}。等这一轮写完，才能调整设定。`
        : viaSubagent(pending)
          ? `酒馆导演正通过 ${handName(pending.harness)} 原生子代理${isRedraft(pending) ? '重抽' : '执笔'}。等这一轮写完，才能调整设定。`
          : viaDirector(pending) && pending.stage !== 'writing'
            ? '酒馆导演正在派发写手。等这一轮结束，才能调整设定。'
            : isRedraft(pending)
              ? `${writer} 正在重抽第 ${lastIndex(story)} 楼。等重抽结束，才能调整设定。`
              : `${writer} 正在执笔。等这一轮写完，才能调整设定。`;
  }

  function lockNote(story, idle = '选项改动会立即保存，从下一楼起生效。') {
    const locked = held(story);
    return h('p', { class: locked ? 'ts-notice' : 'ts-hint', text: locked ? lockedText(story) : idle });
  }

  function storyPanel(story) {
    const locked = held(story);
    const stage3 = isStage3(story);
    return h('div', { class: 'ts-panel' },
      lockNote(story),
      h('fieldset', { class: 'ts-fields', disabled: locked || state.busy },
        h('legend', { class: 'ts-sr', text: `《${story.name}》的设定` }),
        dispatchPart(story),
        presetPart(story), lorePart(story), playerPart(story), notePart(story),
        stage3 ? memoryPart(story) : null,
        contextPart(story),
        templatePart(story),
        cardPart(story),
        imagePart(),
        stage3 ? archivePart(story) : null));
  }

  // How the page looks is this browser's own choice: it has its own tab, open with or without a story,
  // and stays usable while a turn runs.
  function readingPanel() {
    return h('div', { class: 'ts-panel' }, readingPart());
  }

  // ----- 通用设定: everything that needs no open story.

  function saveDefaults(patch, message, focus) {
    if (state.busy) return;
    void act(async () => {
      applyLibrary(await invoke('defaults.save', patch));
      say(message);
      if (focus) focusNext = focus;
    }, { scope: 'desk' });
  }

  // ----- v0.11: Gemini App as a writer — install, check and test the wake path without sending

  function loadGemini() {
    const g = state.gemini;
    if (g.loading || disposed) return;
    g.loading = true;
    invoke('gemini.status').then(
      (status) => { g.status = isPlainObject(status) ? status : null; g.error = ''; },
      (error) => { g.error = errorText(error); },
    ).finally(() => {
      g.loading = false;
      if (disposed) return;
      // The helper builds in the background; keep looking while the tab stays open.
      if (g.status?.helper === 'compiling' && state.desk.open && state.desk.tab === 'general') win.setTimeout(loadGemini, 2000);
      render();
    });
  }

  function geminiAction(method, params, done) {
    const g = state.gemini;
    void act(async () => {
      const result = await invoke(method, params);
      done(result);
      focusNext = `gemini-${method.split('.')[1]}`;
    }, { scope: 'desk' }).then(() => {
      if (method !== 'gemini.probe') loadWriters();
      if (g.status?.helper === 'compiling') win.setTimeout(loadGemini, 2000);
    });
  }

  async function copyGemini(which) {
    const g = state.gemini;
    try {
      await win.navigator.clipboard.writeText(str(which === 'command' ? g.status?.command : g.status?.mcpConfig));
      g.copied = which;
      win.setTimeout(() => { g.copied = false; if (!disposed) render(); }, 1800);
      announce(which === 'command' ? '启动命令已复制' : 'MCP 配置已复制');
    } catch {
      deskError('无法写入剪贴板，请手动选中复制。');
    }
    focusNext = `gemini-copy-${which}`;
    render();
  }

  function geminiPart() {
    const g = state.gemini;
    if (!g.status && !g.loading && !g.error) loadGemini();
    const s = g.status;
    const id = (key) => `ts-gemini-${uid}-${key}`;
    const intro = h('p', { class: 'ts-hint', text: '让 Gemini App 的任务模式写正文，用的是 Gemini 的额度。'
      + '写手选「Gemini App」后，酒馆导演会在 Gemini 里后台新建一个任务对话、发出本轮的全部材料，Gemini 写完通过本地 MCP 交回正文。'
      + '每一轮都是新的任务对话。Gemini 可以最小化或隐藏，但发送时不要放在前台，也不要在它的输入框里留草稿。'
      + '在书房里停止一轮时，会顺带在 Gemini 里停下这一轮的任务。' });
    if (!s) {
      return part('Gemini App', intro, g.error
        ? h('div', { class: 'ts-row' }, h('p', { class: 'ts-notice is-error', text: `读不到 Gemini App 后端状态：${g.error}` }),
          h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'gemini-status', disabled: g.loading,
            onclick: () => { g.error = ''; loadGemini(); }, text: '重试' }))
        : h('p', { class: 'ts-hint', text: '正在检查…' }));
    }
    if (s.platform !== 'darwin') return part('Gemini App', intro, h('p', { class: 'ts-hint', text: '这个后端只支持 macOS。' }));
    const helperText = { current: '已编译', compiling: '正在后台编译…', failed: '编译失败', outdated: '需要重新编译', missing: '未编译' };
    const bridgeText = { current: '已安装', outdated: '需要更新', missing: '未安装' };
    const when = (stamp) => {
      const date = stamp ? new Date(stamp) : null;
      return date && !Number.isNaN(date.getTime()) ? date.toLocaleString() : '';
    };
    const rows = [
      ['状态', s.ready ? '可以使用' : '还没装好'],
      ['Node.js', str(s.node) || '未找到，需要 Node.js 18 或更高版本（例如 brew install node）'],
      ['交稿通道（本地 MCP）', s.bridge === 'current' && s.launcher && s.launcher !== 'current' ? '需要更新' : bridgeText[s.bridge] ?? str(s.bridge)],
      ['唤醒助手', (helperText[s.helper] ?? str(s.helper)) + (s.swiftc ? '' : '（没找到 swiftc，请先运行 xcode-select --install）')],
      ['辅助功能权限', s.accessibility === true ? '已授权'
        : s.accessibility === false ? '未授权：在系统设置的辅助功能权限里为 codexhost 打开' : '编译好唤醒助手后才能检测'],
      ['Gemini App', s.geminiRunning === true ? '正在运行' : s.geminiRunning === false ? '没有运行' : '—'],
      ['Gemini 最近连接', when(s.connectedAt) || '还没有连接过：请在 Gemini 里关联下面的 MCP 配置'],
      ['最近一次交稿', when(s.submittedAt) || '—'],
    ];
    // Each sent Task spends the Gemini App's own quota, so the count is of Tasks, not of floors kept.
    const tally = (u) => {
      const n = (key) => (Number.isSafeInteger(u?.[key]) && u[key] > 0 ? u[key] : 0);
      if (!n('sent')) return '还没有发出任务';
      return `发出 ${n('sent')} 个任务，交稿 ${n('submitted')} 次${n('failed') ? `，失败 ${n('failed')} 次` : ''}`;
    };
    if (isPlainObject(s.usage)) rows.push(['今天的用量', tally(s.usage.today)], ['近 7 天', tally(s.usage.week)]);
    const busy = state.busy || g.loading;
    return part('Gemini App',
      intro,
      h('dl', { class: 'ts-facts' }, rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
      s.helper === 'failed' && s.compileError ? h('p', { class: 'ts-notice is-error', text: `编译输出：${s.compileError}` }) : null,
      fieldRow('Node 路径', id('node'), h('input', {
        id: id('node'), class: 'ts-field', value: g.nodePath, autocomplete: 'off', spellcheck: 'false', 'data-focus': 'gemini-node',
        placeholder: str(s.node) || '留空自动查找，例如 /opt/homebrew/bin/node', disabled: state.busy,
        oninput: (event) => { g.nodePath = event.target.value; },
      }), '用系统里安装的 Node.js 运行交稿通道。自动找不到时再填 node 的绝对路径。'),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'gemini-status', disabled: busy,
          onclick: () => loadGemini(), text: g.loading ? '正在检测…' : '重新检测' }),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'gemini-probe', disabled: busy || !s.ready,
          title: '在 Gemini 里后台新建任务对话、写入一行测试文字再清空，不会发送', text: '测试唤醒（不发送）',
          onclick: () => geminiAction('gemini.probe', undefined, (result) => {
            g.probe = result;
            if (result?.ok) say(str(result.message) || '唤醒路径正常。');
            else deskError(str(result?.message) || '唤醒测试没有通过。');
          }) }),
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'gemini-setup', disabled: busy,
          text: s.bridge === 'missing' ? '安装' : '安装或更新',
          onclick: () => geminiAction('gemini.setup', g.nodePath.trim() ? { nodePath: g.nodePath.trim() } : {}, (status) => {
            if (isPlainObject(status)) g.status = status;
            say(status?.helper === 'compiling' ? '已安装交稿通道，唤醒助手正在后台编译，十几秒后会自动刷新。' : '已安装 Gemini App 后端。');
          }) })),
      fieldRow('在 Gemini 里填的命令', id('command'), h('input', {
        id: id('command'), class: 'ts-field', readonly: true, spellcheck: 'false', value: str(s.command), 'data-focus': 'gemini-command',
      }), '在 Gemini App 的设置里添加自定义本地 MCP 服务器：名称填 tavern-studio，命令只填这一行，不要加参数。'
        + '它只有提交正文和报告失败两个工具，第一次使用时 Gemini 可能会请你允许它们。'),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'gemini-copy-command', disabled: !str(s.command),
          onclick: () => copyGemini('command'), text: g.copied === 'command' ? '已复制' : '复制命令' })),
      fieldRow('或者导入 JSON 配置', id('mcp'), h('textarea', {
        id: id('mcp'), class: 'ts-field ts-note-box', rows: '5', readonly: true, spellcheck: 'false', value: str(s.mcpConfig),
        'data-focus': 'gemini-mcp',
      }), `也保存在 ${str(s.mcpConfigFile)}。`),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'gemini-copy-json', disabled: !str(s.mcpConfig),
          onclick: () => copyGemini('json'), text: g.copied === 'json' ? '已复制' : '复制 JSON' })));
  }

  function generalPanel() {
    const d = state.lib.defaults;
    const hasExternal = Boolean(state.lib.externalApi);
    return h('div', { class: 'ts-panel' },
      h('p', { class: 'ts-hint', text: d
        ? '这里的设定不用打开故事就能改。写手模型对还没在底栏选过模型的故事生效；「新故事的初始设定」只影响之后新建的故事，已有的故事在「本故事」里改。'
        : '当前后端还不支持在这里设定模型和新故事默认值，请更新酒馆书房后重新加载页面。' }),
      d ? writerDefaultsPart(d) : null,
      d ? directorDefaultsPart(d) : null,
      d && isPlainObject(d.builtInBackground) ? backgroundPart(d) : null,
      d ? newStoryPart(d) : null,
      imagePart(),
      geminiPart(),
      hasExternal ? h('section', { class: 'ts-part ts-exec' },
        h('h3', { text: '外部 API' }),
        h('p', { class: 'ts-hint', text: '所有故事共用。哪个故事用它跑后台任务，在那个故事的「规划与分析」里选。' }),
        externalPanel(state.story ?? null)) : null,
      Array.isArray(state.lib.helperScripts) ? helpersPart() : null);
  }

  // A model picker for one engine: the catalog's models, plus the saved one if the catalog lacks it.
  // fallback names what an empty choice means: { model, text } where model is the one it resolves to, if known.
  function modelSelect(hand, value, focus, label, onchange, fallback) {
    const models = modelsOf(hand);
    const builtIn = fallback ?? (hand === 'antigravity' ? { model: DEFAULT_DIRECTOR.model } : { text: '后端默认模型' });
    if (!models.length) {
      return h('input', {
        class: 'ts-field', value, autocomplete: 'off', spellcheck: 'false', 'aria-label': label, 'data-focus': focus,
        placeholder: builtIn.model ? `留空用 ${builtIn.model}` : `留空用${builtIn.text}`, disabled: state.busy,
        onchange: (event) => onchange(event.target.value.trim()),
      });
    }
    const select = h('select', {
      class: 'ts-choice', 'aria-label': label, 'data-focus': focus, disabled: state.busy,
      onchange: (event) => onchange(event.target.value),
    },
    h('option', { value: '', text: builtIn.model ? `内置默认（${modelLabel(hand, builtIn.model)}）` : builtIn.text }),
    models.map((m) => h('option', { value: m.id, text: m.label })),
    value && !findModel(hand, value) ? h('option', { value, text: `${shortModel(value)}（不在模型目录中）` }) : null);
    select.value = findModel(hand, value)?.id ?? value;
    return select;
  }

  function thinkingSelect(hand, model, value, focus, onchange, fallbackModel) {
    const empty = fallbackModel ?? (hand === 'antigravity' ? DEFAULT_DIRECTOR.model : '');
    const options = findModel(hand, model || empty)?.thinkingOptions ?? [];
    if (!options.length) return null;
    const select = h('select', {
      class: 'ts-choice', 'aria-label': '思考深度', 'data-focus': focus, disabled: state.busy,
      onchange: (event) => onchange(event.target.value),
    },
    h('option', { value: '', text: '思考：默认' }),
    options.map((id) => h('option', { value: id, text: `思考：${thinkingName(id)}` })));
    select.value = options.includes(value) ? value : '';
    return select;
  }

  function writerDefaultsPart(d) {
    const writers = isPlainObject(d.writers) ? d.writers : {};
    const rows = THREAD_HANDS.map(({ id: hand, name }) => {
      const saved = isPlainObject(writers[hand]) ? writers[hand] : {};
      const model = str(saved.model);
      const thinking = str(saved.thinking);
      const save = (next, message) => saveDefaults({ writers: { [hand]: next } }, message, `default-model-${hand}`);
      return h('div', { class: 'ts-slip-field' },
        h('span', { class: 'ts-label', text: `${name} 写手` }),
        h('div', { class: 'ts-inline' },
          modelSelect(hand, model, `default-model-${hand}`, `${name} 写手模型`, (value) => {
            // A thinking level only carries over when the new model offers it too.
            const keeps = findModel(hand, value)?.thinkingOptions?.includes(thinking);
            save({ model: value, thinking: keeps ? thinking : '' },
              `${name} 写手默认改用${value ? ` ${modelLabel(hand, value)}` : '后端默认模型'}。`);
          }),
          thinkingSelect(hand, model, thinking, `default-thinking-${hand}`, (value) => save({ model, thinking: value },
            `${name} 写手默认思考深度改为${value ? thinkingName(value) : '默认'}。`))));
    });
    return part('写手模型',
      h('p', { class: 'ts-hint', text: '每一轮由酒馆导演派出的写手用这里的模型。还没在底栏选过模型的故事（包括新故事）都用它；在底栏为某个故事换了模型、或已经用这个后端写过一轮的故事，会记住自己的选择。直连专用线程的故事由绑定的会话决定模型，不用这里的设定。' }),
      rows);
  }

  function directorDefaultsPart(d) {
    const config = isPlainObject(d.director) ? d.director : DEFAULT_DIRECTOR;
    const hand = str(config.harness) || DEFAULT_DIRECTOR.harness;
    const model = str(config.model);
    const thinking = str(config.thinking);
    const working = (mode) => state.busy && state.directorBusy === mode;
    const save = (next, message) => saveDefaults({ director: { harness: hand, model, thinking, ...next } }, message, 'default-director-hand');
    const hands = choice(`ts-director-hand-${uid}`, 'default-director-hand', THREAD_HANDS.map((x) => [x.id, x.name]), hand, (value) => {
      saveDefaults({ director: { harness: value } }, `默认导演改用 ${handName(value)}。`, 'default-director-hand');
    });
    hands.disabled = state.busy;
    const director = state.director;
    const binding = directorBinding('desk');
    return part('酒馆导演',
      fieldRow('默认导演后端', `ts-director-hand-${uid}`, hands),
      h('div', { class: 'ts-inline' },
        modelSelect(hand, model, 'default-director-model', '默认导演模型', (value) => {
          const keeps = findModel(hand, value)?.thinkingOptions?.includes(thinking);
          save({ model: value, thinking: keeps ? thinking : '' }, `默认导演改用${value ? ` ${modelLabel(hand, value)}` : '后端默认模型'}。`);
        }),
        thinkingSelect(hand, model, thinking, 'default-director-thinking', (value) => save({ thinking: value },
          `默认导演思考深度改为${value ? thinkingName(value) : '默认'}。`))),
      h('p', { class: 'ts-hint', text: director
        ? `现在的导演会话：${handName(director.harness)}${director.model ? `，${shortModel(director.model)}` : ''}。改了上面的配置后，点「重建默认导演」才会用上。`
        : '还没有导演会话。点「启动默认导演」会按上面的配置新建一个，所有故事共用。' }),
      // Only a backend that reports the setting can save it.
      typeof d.skipWriterNotice === 'boolean' ? h('div', { class: 'ts-entries' }, toggleRow({
        focus: 'director-skip-notice', checked: d.skipWriterNotice, title: '写手完稿后不再唤醒导演',
        meta: '默认关闭：写手写完会再唤醒一次导演报信。开启后导演派出写手就结束，每轮少唤醒它一次，下一轮不用等它收尾；'
          + '代价是导演窗口里不再出现「写手已完成」，书房照常自己读取结果。只对子会话派发（含后台任务）有效，原生子代理和 Gemini App 不受影响。',
        onchange: (on) => saveDefaults({ skipWriterNotice: on },
          on ? '写手完稿后不再唤醒导演。' : '写手完稿后照旧唤醒导演。', 'director-skip-notice'),
      })) : null,
      h('div', { class: 'ts-archive' },
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'general-director-create', disabled: state.busy,
          onclick: () => createDirector('desk'),
          text: working('create') ? '正在启动导演…' : director ? '重建默认导演' : '启动默认导演',
        }),
        d.director && (d.director.harness !== DEFAULT_DIRECTOR.harness || str(d.director.model) !== DEFAULT_DIRECTOR.model
          || str(d.director.thinking) !== DEFAULT_DIRECTOR.thinking) ? h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'general-director-reset', disabled: state.busy,
          onclick: () => saveDefaults({ director: null }, '默认导演配置已恢复内置值。', 'default-director-hand'),
          text: '恢复内置导演配置',
        }) : null, binding.toggle),
      binding.form);
  }

  // Background jobs (planning, table filling, archive analysis) run on the director's harness.
  function backgroundPart(d) {
    const saved = isPlainObject(d.background) ? d.background : {};
    const builtIn = isPlainObject(d.builtInBackground) ? d.builtInBackground : {};
    const rows = THREAD_HANDS.map(({ id: hand, name }) => {
      const mine = isPlainObject(saved[hand]) ? saved[hand] : {};
      const model = str(mine.model);
      const thinking = str(mine.thinking);
      const fallbackModel = str(objOf(builtIn[hand]).model);
      const fallback = fallbackModel ? { model: fallbackModel } : { text: '沿用导演的模型' };
      const save = (next, message) => saveDefaults({ background: { [hand]: next } }, message, `background-model-${hand}`);
      return h('div', { class: 'ts-slip-field' },
        h('span', { class: 'ts-label', text: `导演在 ${name} 时` }),
        h('div', { class: 'ts-inline' },
          modelSelect(hand, model, `background-model-${hand}`, `${name} 后台任务模型`, (value) => {
            const keeps = findModel(hand, value)?.thinkingOptions?.includes(thinking);
            save({ model: value, thinking: keeps ? thinking : '' },
              `${name} 后台任务改用${value ? ` ${modelLabel(hand, value)}` : fallbackModel ? `内置默认 ${modelLabel(hand, fallbackModel)}` : '导演的模型'}。`);
          }, fallback),
          thinkingSelect(hand, model, thinking, `background-thinking-${hand}`, (value) => save({ model, thinking: value },
            `${name} 后台任务思考深度改为${value ? thinkingName(value) : '默认'}。`), fallbackModel)));
    });
    const tier = SUBAGENT_TIERS.some((t) => t.id === d.backgroundTier) ? d.backgroundTier : str(d.builtInBackgroundTier);
    const tierPick = choice(`ts-bg-tier-${uid}`, 'background-tier', SUBAGENT_TIERS.map((t) => [t.id, t.id === d.builtInBackgroundTier ? `${t.short}（内置默认）` : t.short]), tier, (value) => {
      saveDefaults({ backgroundTier: value }, `后台原生子代理档位改为${SUBAGENT_TIERS.find((t) => t.id === value)?.short ?? value}。`, 'background-tier');
    });
    tierPick.disabled = state.busy;
    return part('后台任务模型',
      h('p', { class: 'ts-hint', text: '剧情规划、填表、档案分析这些后台任务由导演另开会话去跑，用这里的模型。按导演所在的后端分别设定。' }),
      rows,
      fieldRow('Antigravity 原生子代理档位', `ts-bg-tier-${uid}`, tierPick,
        '故事选了「原生子代理」方式、导演又在 Antigravity 上时，后台任务按这个档位请求子代理。书房无法核实它实际用的模型；要指定具体模型，请用子会话模式。'));
  }

  function newStoryPart(d) {
    const v = isPlainObject(d.story) ? d.story : {};
    const builtIn = isPlainObject(d.builtIn) ? d.builtIn : {};
    const set = (patch, message, focus) => saveDefaults({ story: patch }, `新故事默认：${message}`, focus);
    const id = (key) => `ts-new-${uid}-${key}`;
    const ask = syncDefaultAsk(str(v.summaryPrompt));
    const saveAsk = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'new-summary-ask-save',
      disabled: state.busy || ask.text.trim() === ask.base, text: '保存摘要要求',
      onclick: () => set({ summaryPrompt: ask.text }, ask.text.trim() ? '摘要要求已保存。' : '已清空摘要要求。', 'new-summary-ask-save'),
    });
    const select = (key, options, label, focus) => {
      const el = choice(id(key), focus, options, String(v[key] ?? builtIn[key] ?? ''), (value) => {
        set({ [key]: value }, `${label}改为「${options.find(([k]) => k === value)?.[1] ?? value}」。`, focus);
      });
      el.disabled = state.busy;
      return el;
    };
    const flagRow = (key, title, meta) => toggleRow({
      focus: `new-${key}`, checked: v[key] === true, title, meta,
      onchange: (on) => set({ [key]: on }, `${on ? '开启' : '关闭'}${title}。`, `new-${key}`),
    });
    const roles = writerRoles();
    const role = str(v.writerRole) || DEFAULT_WRITER_ROLE;
    const roleOptions = roles.map((r) => [r.slug, roleLabel(r)]);
    if (!roles.some((r) => r.slug === role)) roleOptions.push([role, `${role}（未安装）`]);
    const depth = v.authorsNoteDepth;
    const changed = Object.keys(builtIn).some((key) => JSON.stringify(v[key]) !== JSON.stringify(builtIn[key]));
    return part('新故事的初始设定',
      h('p', { class: 'ts-hint', text: '之后导入角色卡、新开周目时，故事从这些值开始；已有的故事不变，在「本故事」里单独改。' }),
      fieldRow('调度方式', id('dispatchMode'), select('dispatchMode', [
        ['director', '导演派写手（每轮全新子会话）'], ['direct', '直连专用线程（每个后端手动绑定）'],
      ], '调度方式', 'new-dispatch')),
      fieldRow('写手子体', id('writerRole'), select('writerRole', roleOptions, '写手子体', 'new-role')),
      h('div', { class: 'ts-entries' },
        flagRow('memoryEnabled', '长期记忆摘要', '每楼附一段小总结，较早的楼层只带摘要，省上下文。'),
        'presetSummary' in v ? flagRow('presetSummary', '由预设提供摘要', presetSummaryHint('下面')) : null,
        'layeredSummary' in v ? flagRow('layeredSummary', '复用章节总结', chapterSummaryHint()) : null),
      h('div', { class: 'ts-note-place' },
        savedNumber('new-recent', '开记忆时保留全文的最近楼数', v.recentFullFloors ?? 10, 1, 50,
          (n) => set({ recentFullFloors: n }, `开记忆时保留最近 ${n} 楼全文。`, 'new-recent')),
        savedNumber('new-history', '不开记忆时带入最近几楼', v.historyFloors ?? 16, 1, 100,
          (n) => set({ historyFloors: n }, `不开记忆时带入最近 ${n} 楼。`, 'new-history')),
        savedNumber('new-summaries', '摘要最多几条', v.summaryFloors ?? 40, 0, 200,
          (n) => set({ summaryFloors: n }, `摘要最多 ${n} 条。`, 'new-summaries')),
        savedNumber('new-summary-length', '每条摘要约几字', v.summaryLength ?? 200, 50, 1000,
          (n) => set({ summaryLength: n }, `每条摘要约 ${n} 字。`, 'new-summary-length'))),
      h('label', { class: 'ts-label', for: id('summaryPrompt'), text: '摘要的额外要求（可留空）' }),
      h('textarea', {
        id: id('summaryPrompt'), class: 'ts-field ts-note-box', rows: '3', value: ask.text, 'data-focus': 'new-summary-ask',
        placeholder: '例如：记下人物关系的变化和未解决的悬念。',
        oninput: (event) => {
          ask.text = event.target.value;
          saveAsk.disabled = state.busy || ask.text.trim() === ask.base;
        },
      }),
      h('div', { class: 'ts-row ts-row-end' }, saveAsk),
      h('div', { class: 'ts-entries' },
        flagRow('loreRecursion', '世界书递归扫描', '被触发的词条内容也参与扫描，可以再触发别的词条。'),
        flagRow('loreWholeWords', '世界书整词匹配', '英文关键词只匹配完整单词。'),
        flagRow('ejsEnabled', 'EJS 模板', '运行角色卡、世界书和预设里的 EJS 模板。'),
        flagRow('richDisplayEnabled', '美化卡片沙箱视图', '在沙箱里显示角色卡自带的美化界面。')),
      fieldRow('没被正则处理的自定义标签', id('unknownTagMode'),
        select('unknownTagMode', UNKNOWN_TAG_MODES, '自定义标签', 'new-tags'), '开启美化卡片视图时生效。'),
      h('div', { class: 'ts-note-place' },
        h('label', { class: 'ts-note-num' },
          h('span', { text: '作者注释深度' }),
          h('input', {
            class: 'ts-field ts-number', type: 'number', step: '1', min: '0', max: '99', value: depth == null ? '' : String(depth),
            placeholder: '放在行动旁', 'data-focus': 'new-note-depth', disabled: state.busy,
            onchange: (event) => {
              const raw = event.target.value.trim();
              const n = Number(raw);
              if (!raw) set({ authorsNoteDepth: null }, '作者注释放在本轮行动旁。', 'new-note-depth');
              else if (Number.isInteger(n) && n >= 0 && n <= 99) set({ authorsNoteDepth: n }, `作者注释按深度 ${n} 插入。`, 'new-note-depth');
              else event.target.value = depth == null ? '' : String(depth);
            },
          })),
        savedNumber('new-note-interval', '作者注释每几轮插入', v.authorsNoteInterval ?? 1, 0, 99,
          (n) => set({ authorsNoteInterval: n }, n ? `作者注释每 ${n} 轮插入一次。` : '作者注释不插入。', 'new-note-interval'))),
      fieldRow('作者注释角色', id('authorsNoteRole'), select('authorsNoteRole',
        [['system', '系统'], ['user', '玩家'], ['assistant', '角色']], '作者注释角色', 'new-note-role'),
      '深度留空时放在本轮行动旁；每几轮填 0 时不插入。作者注释的内容仍在每个故事里单独写。'),
      changed ? h('div', { class: 'ts-row ts-row-end' }, h('button', {
        class: 'ts-ghost', type: 'button', 'data-focus': 'new-reset', disabled: state.busy,
        onclick: () => saveDefaults({ story: null }, '新故事的初始设定已恢复内置值。', 'new-reset'), text: '全部恢复内置值',
      })) : null);
  }

  function syncDefaultAsk(saved) {
    let ask = state.desk.defaultAsk;
    if (!ask) ask = state.desk.defaultAsk = { base: saved, text: saved };
    else if (ask.base !== saved) {
      if (ask.text.trim() === ask.base || ask.text.trim() === saved) ask.text = saved;
      ask.base = saved;
    }
    return ask;
  }

  // ----- 记忆库: memory tiers, the TableDB switch and knobs, its tables, snapshots and log

  function memoryPanel(story) {
    const locked = held(story) || state.busy;
    const config = tdbConfigOf(story);
    return h('div', { class: 'ts-panel' },
      lockNote(story, '这里的设定只对本故事生效，从下一楼起用上。'),
      h('fieldset', { class: 'ts-fields', disabled: locked },
        h('legend', { class: 'ts-sr', text: `《${story.name}》的记忆库` }),
        layersPart(story, config),
        tableDbPart(story, config)),
      config.enabled ? tablesPart(story, locked) : null,
      config.enabled ? tdbHistoryPart(story, locked) : null,
      isPlainObject(story.chatVariables)
        ? h('fieldset', { class: 'ts-fields', disabled: locked },
          h('legend', { class: 'ts-sr', text: `《${story.name}》的作用域变量` }),
          varsPart(story))
        : null);
  }

  // ----- 记忆库: chat_variables, the template-side companion of the MVU state

  function varsPart(story) {
    const slot = varsSlot(story);
    const entries = Object.entries(objOf(story.chatVariables)).map(([key, value]) => [key, varText(value)]);
    const ask = state.desk.ask?.id === story.id && (state.desk.ask.kind === 'var-delete' || state.desk.ask.kind === 'var-clear')
      ? state.desk.ask : null;
    const askBox = (text, confirmText) => h('div', { class: 'ts-confirm', role: 'group', 'aria-label': text },
      h('p', { text }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
        h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', onclick: confirmDeskAsk, text: confirmText })));
    const rows = entries.map(([key, value]) => {
      const edit = slot.edit?.key === key ? slot.edit : null;
      const node = h('li', { class: `ts-var${edit ? ' is-editing' : ''}` },
        h('div', { class: 'ts-var-line' },
          h('span', { class: 'ts-var-key', text: key }),
          h('span', { class: 'ts-entry-tools' },
            h('button', {
              class: 'ts-mini', type: 'button', 'data-focus': `var-edit-${key}`, disabled: Boolean(edit),
              'aria-label': `编辑变量「${key}」`, onclick: () => openVarEdit(key, value), text: '编辑',
            }),
            h('button', {
              class: 'ts-mini is-danger', type: 'button', 'data-focus': `var-del-${key}`, 'aria-label': `删除变量「${key}」`,
              onclick: () => askDesk({ kind: 'var-delete', key, back: `var-del-${key}` }), text: '删除',
            }))),
        edit ? varEditor(edit) : h('p', { class: `ts-var-value${value === '' ? ' is-empty' : ''}`, text: value === '' ? '（空）' : value }),
        ask?.kind === 'var-delete' && ask.key === key ? askBox(`删除变量「${key}」？读取它的宏会变成空值。`, '删除变量') : null);
      return [node, `${key} ${value}`.toLowerCase()];
    });
    const kids = [
      h('p', {
        class: 'ts-hint',
        text: '供 {{getvar::变量名}} 宏和 EJS 的 vars 读取，只属于本故事。它与 MVU 状态栏互补：状态栏记录剧情里的人物与数值，这里放模板和脚本要用的开关与计数。',
      }),
      h('div', { class: 'ts-archive' },
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'var-add', disabled: Boolean(slot.add), onclick: openVarAdd, text: '+ 新增变量',
        }),
        entries.length ? h('button', {
          class: 'ts-btn is-danger ts-var-clear', type: 'button', 'data-focus': 'var-clear',
          onclick: () => askDesk({ kind: 'var-clear', back: 'var-clear' }), text: '清空全部',
        }) : null),
      ask?.kind === 'var-clear'
        ? askBox(`清空本故事的全部 ${entries.length} 个作用域变量？读取它们的宏和脚本都会拿到空值。`, '全部清空')
        : null,
      slot.add ? varAddForm(story, slot.add) : null,
    ];
    if (!entries.length) {
      if (!slot.add) kids.push(h('p', { class: 'ts-hint', text: '还没有变量。卡片脚本写入的变量也会出现在这里。' }));
      return part('作用域变量（chat_variables）', kids);
    }
    if (entries.length > ROW_FILTER_AT) {
      // Filtering hides rows in place, so typing never rebuilds the drawer.
      const count = h('span', { class: 'ts-hint' });
      const apply = (query) => {
        let shown = 0;
        for (const [node, text] of rows) {
          const hit = !query || text.includes(query) || node.classList.contains('is-editing');
          node.hidden = !hit;
          if (hit) shown += 1;
        }
        count.textContent = query ? `${shown} / ${rows.length} 个` : `共 ${rows.length} 个`;
      };
      kids.push(h('div', { class: 'ts-filter' },
        h('input', {
          class: 'ts-field', type: 'search', value: slot.filter, placeholder: '按变量名或值筛选',
          'aria-label': '筛选变量', 'data-focus': 'var-filter',
          oninput: (event) => { slot.filter = event.target.value; apply(event.target.value.trim().toLowerCase()); },
        }),
        count));
      apply(slot.filter.trim().toLowerCase());
    }
    kids.push(h('ul', { class: 'ts-vars', 'aria-label': '作用域变量' }, rows.map(([node]) => node)));
    return part('作用域变量（chat_variables）', kids);
  }

  function varEditor(edit) {
    const id = `ts-var-text-${uid}`;
    return h('div', { class: 'ts-var-edit' },
      h('label', { class: 'ts-sr', for: id, text: `变量「${edit.key}」的值` }),
      h('textarea', {
        id, class: 'ts-field ts-list-box', rows: '3', value: edit.text, 'data-focus': 'var-text',
        oninput: (event) => { edit.text = event.target.value; },
        onkeydown: (event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); saveVarEdit(); }
        },
      }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'var-text-cancel', onclick: cancelVarEdit, text: '取消' }),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'var-text-save', onclick: saveVarEdit, text: '保存' })));
  }

  function varAddForm(story, add) {
    const keyId = `ts-var-key-${uid}`;
    const valueId = `ts-var-value-${uid}`;
    const status = h('span', { class: 'ts-hint' });
    const sync = () => {
      const key = add.key.trim();
      status.textContent = key && Object.hasOwn(objOf(story.chatVariables), key) ? '已有同名变量，保存会覆盖它的值。' : '';
    };
    const node = slip({
      label: '新增变量', title: null,
      kids: [
        fieldRow('变量名', keyId, h('input', {
          id: keyId, class: 'ts-field', value: add.key, maxlength: String(MAX_VAR_KEY_CHARS), autocomplete: 'off',
          spellcheck: 'false', placeholder: '例如：好感度', 'data-focus': 'var-new-key',
          oninput: (event) => { add.key = event.target.value; sync(); },
        })),
        fieldRow('值', valueId, h('textarea', {
          id: valueId, class: 'ts-field ts-list-box', rows: '2', value: add.value, placeholder: '可以留空', 'data-focus': 'var-new-value',
          oninput: (event) => { add.value = event.target.value; },
        }), '值一律按文字保存；宏读到的就是这里写的内容。'),
      ],
      status, cancel: cancelVarAdd, save: saveVarAdd, saveText: '添加变量', saveFocus: 'var-new-save', cancelFocus: 'var-new-cancel',
    });
    sync();
    return node;
  }

  function layersPart(story, config) {
    const mode = longTermMode(story);
    const picked = LONG_TERM_MODES.find((m) => m.id === mode);
    const selectId = `ts-longterm-${uid}`;
    const select = h('select', {
      id: selectId, class: 'ts-choice', 'data-focus': 'memory-long-term',
      onchange: (event) => pickLongTerm(event.target.value),
    }, LONG_TERM_MODES.map((m) => h('option', { value: m.id, text: m.label })));
    select.value = mode;
    return part('记忆分层',
      h('label', { class: 'ts-label', for: selectId, text: '长程记忆模式' }),
      select,
      h('p', { class: 'ts-hint', text: picked.hint }),
      mode !== 'light_summary' && !config.enabled
        ? h('p', { class: 'ts-tip', text: '表格数据库还没有启用。在下方打开之后，这个模式才会用上表格。' })
        : null,
      isStage3(story) ? [h('p', { class: 'ts-sub', text: '每楼摘要' }), memoryFields(story)] : null);
  }

  function tableDbPart(story, config) {
    const toggle = toggleRow({
      focus: 'tabledb-enabled', checked: config.enabled, title: '启用结构化表格数据库（TableDB）',
      meta: `把人物、物品、地点和大事纪要整理成表格，按需写进上下文；整理由${usesExternal(story) ? '外部 API' : '酒馆导演'}在后台完成。`,
      onchange: (on) => {
        story.tableDbConfig = { ...objOf(story.tableDbConfig), enabled: on };
        toggleTableDb(on);
      },
    });
    if (!config.enabled) {
      return part('表格数据库', toggle,
        h('p', { class: 'ts-hint', text: '关闭时不读取、不写入、不注入，也不会派出任何填表任务。' }));
    }
    const ask = state.desk.ask?.id === story.id && (state.desk.ask.kind === 'tdb-import' || state.desk.ask.kind === 'tdb-reset')
      ? state.desk.ask : null;
    return part('表格数据库', toggle, tdbFacts(story, config), tdbKnobs(story), tdbActions(story),
      ask ? overwriteAsk(ask, config) : null);
  }

  function ordinalLabel(story, ordinal) {
    const n = intOf(ordinal, 0);
    if (n <= 0) return '开局';
    if (str(story?.opening)) return n === 1 ? '开场白' : `第 ${n - 1} 楼`;
    return `第 ${n} 楼`;
  }

  function tdbFacts(story, config) {
    const slot = state.desk.tdb?.id === story.id ? state.desk.tdb : null;
    // Every view carries a fresh summary; the loaded tables only stand in for a backend without one.
    const summary = objOf(story.tableDbSummary);
    const stats = isPlainObject(story.tableDbSummary) ? {
      sheetCount: intOf(summary.sheetCount, 0), totalRows: intOf(summary.totalRows, 0), lockedRows: intOf(summary.lockedRows, 0),
      snapshotCount: intOf(summary.snapshotCount, 0), boundaryOrdinal: intOf(summary.boundaryOrdinal, 0),
    } : slot?.data?.stats ?? { sheetCount: 0, totalRows: 0, lockedRows: 0, snapshotCount: 0, boundaryOrdinal: 0 };
    const name = slot?.data?.templateName || str(summary.templateName) || config.customTemplateName || '内置默认模板';
    const due = dueOf(story).tableDbDue === true;
    const reach = stats.boundaryOrdinal > 0
      ? `已整理到${ordinalLabel(story, stats.boundaryOrdinal)}${due ? '，新写的楼层等待整理' : ''}。`
      : due ? '有楼层等待整理。' : '还没有整理过楼层。';
    return h('div', { class: 'ts-db-card' },
      h('p', { class: 'ts-db-name', text: name }),
      h('p', {
        class: 'ts-db-stats',
        text: `${stats.sheetCount} 张表 · ${stats.totalRows} 行 · 已锁 ${stats.lockedRows} 行 · ${stats.snapshotCount} 个快照`,
      }),
      h('p', { class: 'ts-hint', text: reach }));
  }

  function tdbKnobs(story) {
    const draft = tdbDraft(story);
    const status = h('span', { class: 'ts-size is-over' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'tabledb-save', onclick: saveTdbConfig, text: '保存表格设定' });
    const sync = () => {
      const bad = knobProblem(draft);
      status.textContent = bad ? `「${bad.label}」填 ${bad.min} 到 ${bad.max}` : '';
      save.disabled = state.busy || Boolean(bad) || !draftDirty(draft);
    };
    const grid = h('div', { class: 'ts-knobs' }, TDB_KNOBS.map((knob) => {
      const id = `ts-knob-${uid}-${knob.key}`;
      return h('div', { class: 'ts-knob', title: knob.title },
        h('label', { class: 'ts-knob-name', for: id, text: knob.label }),
        h('span', { class: 'ts-knob-field' },
          h('input', {
            id, class: 'ts-field ts-number', type: 'number', min: String(knob.min), max: String(knob.max), step: '1',
            inputmode: 'numeric', value: draft.values[knob.key], 'data-focus': `tdb-knob-${knob.key}`,
            oninput: (event) => { draft.values[knob.key] = event.target.value; sync(); },
            onkeydown: (event) => { if (event.key === 'Enter') saveTdbConfig(); },
          }),
          h('span', { class: 'ts-knob-unit', text: knob.unit })));
    }));
    const nodes = [
      grid,
      toggleRow({
        focus: 'tdb-index-lock', checked: draft.values.specialIndexLockEnabled, title: '纪要编码锁（AM0001）',
        meta: '大事纪要按 AM0001、AM0002 依次编号；自动整理不会改号、跳号或重复编号。',
        onchange: (on) => { draft.values.specialIndexLockEnabled = on; sync(); },
      }),
      modelOverrideRow(story, draft, `ts-tdb-model-${uid}`, 'tdb-model', '整理表格', () => sync()),
      h('div', { class: 'ts-row' }, status, save),
    ];
    sync();
    return nodes;
  }

  // Shown only while this story's background work goes to the external API and the backend knows the field.
  function modelOverrideRow(story, draft, id, focus, what, sync) {
    if (!usesExternal(story) || !('externalModelOverride' in draft.values)) return null;
    const fallback = state.lib.externalApi?.settings.model;
    return fieldRow('外部 API 模型', id, h('input', {
      id, class: 'ts-field', value: draft.values.externalModelOverride, maxlength: String(EXT_MODEL_CHARS),
      autocomplete: 'off', spellcheck: 'false', 'data-focus': focus,
      placeholder: fallback ? `留空沿用默认模型 ${fallback}` : '留空沿用全局默认模型',
      oninput: (event) => { draft.values.externalModelOverride = event.target.value; sync(); },
    }), `${what}时改用这个模型；留空就用「外部 API」里设定的默认模型。`);
  }

  function tdbActions(story) {
    const fileId = `ts-tdb-file-${uid}`;
    const ready = bgReady(story);
    const wait = bgWait(story, '整理表格');
    return h('div', { class: 'ts-db-actions' },
      h('div', { class: 'ts-archive' },
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'tabledb-fill', disabled: !ready,
          title: wait ?? '只整理还没整理过的新楼层', onclick: () => fillTables('due'), text: '立即填表（增量）',
        }),
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'tabledb-fill-full', disabled: !ready,
          title: wait ?? '从第一楼起把整个故事重新整理一遍，耗时较长', onclick: () => fillTables('full'), text: '全量补齐',
        })),
      h('div', { class: 'ts-archive' },
        h('span', { class: 'ts-pick' },
          h('input', {
            type: 'file', id: fileId, class: 'ts-file', accept: '.json,application/json', 'data-focus': 'tabledb-import',
            onchange: (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              importTemplate(file);
            },
          }),
          h('label', { class: 'ts-ghost', for: fileId, text: '导入模板 JSON' })),
        h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'tabledb-export', onclick: exportTemplate, text: '导出模板' }),
        h('button', {
          class: 'ts-btn is-danger ts-db-reset', type: 'button', 'data-focus': 'tabledb-reset',
          onclick: () => resetTables(false, false), text: '重置数据库',
        })),
      h('p', {
        class: 'ts-hint',
        text: `模板沿用 SillyTavern 数据库插件的 JSON 格式（${uploadNote('tabledb_template')}）。库里已有内容时，导入和重置都会先请你确认。`,
      }));
  }

  // The overwrite question: what is in the library now, in numbers, before anything is replaced.
  function overwriteAsk(ask, config) {
    const stats = objOf(ask.stats);
    const importing = ask.kind === 'tdb-import';
    const title = importing
      ? `导入表格模板「${ask.templateName || '未命名'}」${ask.sheetCount ? `（${ask.sheetCount} 张表）` : ''}？`
      : '重置表格数据库？';
    return h('div', { class: 'ts-confirm-box', role: 'group', 'aria-label': importing ? '确认导入并覆盖' : '确认重置' },
      h('p', { class: 'ts-confirm-title', text: title }),
      h('p', {
        text: `当前库中共有 ${intOf(stats.totalRows, 0)} 条记录、${intOf(stats.lockedRows, 0)} 条锁定行、${intOf(stats.snapshotCount, 0)} 个楼层快照，继续将覆盖清空。`,
      }),
      !importing && config.customTemplateName ? toggleRow({
        focus: 'tdb-reset-default', checked: ask.useDefault, title: '同时改回内置默认模板',
        meta: `不勾选时保留当前模板「${config.customTemplateName}」，只清空内容。`,
        onchange: (on) => { ask.useDefault = on; },
      }) : null,
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '取消' }),
        h('button', {
          class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', disabled: state.busy,
          onclick: confirmDeskAsk, text: '确认覆盖',
        })));
  }

  function detailMissing(slot, what, retry) {
    if (slot.loading || !slot.error) return h('p', { class: 'ts-hint', text: `正在读取${what}…` });
    return h('p', { class: 'ts-hint' }, `没能读取${what}：${slot.error}`,
      h('button', { class: 'ts-link', type: 'button', 'data-focus': `${what}-retry`, onclick: () => { retry(); render(); }, text: '重试' }));
  }

  function pickSheet(sheetUid) {
    const slot = state.desk.tdb;
    if (!slot || slot.sheet === sheetUid) return;
    slot.sheet = sheetUid;
    slot.edit = null;
    slot.add = null;
    slot.filter = '';
    if (state.desk.ask?.kind === 'tdb-row') state.desk.ask = null;
    focusNext = `tdb-sheet-${sheetUid}`;
    render();
  }

  function tablesPart(story, locked) {
    const slot = tdbSlot(story);
    const data = slot.data;
    if (!data) return part('表格内容', detailMissing(slot, '表格', loadTdb));
    if (!data.order.length) {
      return part('表格内容', h('p', { class: 'ts-hint', text: '数据库里还没有表。导入一个模板，或重置为内置默认模板。' }));
    }
    const current = data.sheets.has(slot.sheet) ? slot.sheet : data.order[0];
    slot.sheet = current;
    return part('表格内容',
      h('div', { class: 'ts-db-tabs', role: 'group', 'aria-label': '选择表格' }, data.order.map((sheetUid) => {
        const sheet = data.sheets.get(sheetUid);
        return h('button', {
          class: 'ts-db-tab', type: 'button', 'aria-pressed': String(sheetUid === current), 'data-focus': `tdb-sheet-${sheetUid}`,
          onclick: () => pickSheet(sheetUid), text: `${sheet.name} (${sheet.rows.length})`,
        });
      })),
      sheetView(data, data.sheets.get(current), locked, tdbConfigOf(story).specialIndexLockEnabled));
  }

  function sheetView(data, sheet, locked, indexLock) {
    const slot = state.desk.tdb;
    const headers = sheet.head.slice(1);
    // Under the code lock the chronicle's AM column is the backend's to number.
    const codeCol = indexLock ? codeColumn(sheet) : -1;
    const lockedIds = data.locked.get(sheet.uid) ?? new Set();
    const edit = slot.edit?.sheet === sheet.uid && slot.edit.row <= sheet.rows.length && slot.edit.col <= headers.length ? slot.edit : null;
    const ask = state.desk.ask?.kind === 'tdb-row' && state.desk.ask.sheet === sheet.uid ? state.desk.ask : null;
    const shown = sheet.rows.slice(0, TABLE_ROWS);
    const lockedCount = sheet.rows.filter((row) => lockedIds.has(String(row[0] ?? ''))).length;
    const rows = shown.map((row, i) => {
      const rowIndex = i + 1;
      const rawId = String(row[0] ?? '').trim();
      const rowId = rawId || `第 ${rowIndex} 行`;
      const isLocked = Boolean(rawId) && lockedIds.has(rawId);
      const tr = h('tr', { class: `${isLocked ? 'is-locked' : ''}${ask?.row === rowIndex ? ' is-asking' : ''}`.trim() || null },
        h('th', { scope: 'row', class: 'ts-db-key' },
          h('span', { class: 'ts-db-id', text: rowId }),
          h('span', { class: 'ts-db-ops' },
            h('button', {
              class: `ts-mini ts-db-lock${isLocked ? ' is-on' : ''}`, type: 'button', 'aria-pressed': String(isLocked),
              'data-focus': `tdb-lock-${sheet.uid}-${rowId}`, disabled: locked || !rawId,
              title: isLocked ? '已锁定：自动整理不会改动或删除这一行。点一下解锁' : '锁定后，自动整理不会改动或删除这一行',
              onclick: () => toggleRowLock(sheet.uid, rawId, !isLocked), text: isLocked ? '已锁' : '锁定',
            }),
            h('button', {
              class: 'ts-mini is-danger', type: 'button', 'data-focus': `tdb-del-${sheet.uid}-${rowIndex}`, disabled: locked || isLocked,
              title: isLocked ? '已锁定的行不能删除，先解锁' : '删除这一行',
              onclick: () => askDesk({ kind: 'tdb-row', sheet: sheet.uid, row: rowIndex, rowId, back: `tdb-del-${sheet.uid}-${rowIndex}` }),
              text: '删除',
            }))),
        headers.map((name, k) => {
          const col = k + 1;
          const value = row[col] ?? '';
          if (edit && edit.row === rowIndex && edit.col === col && col !== codeCol) {
            return h('td', { class: 'ts-db-cell is-editing' }, cellEditor(edit, name || `第 ${col} 列`));
          }
          if (col === codeCol) {
            return h('td', { class: 'ts-db-cell is-code', title: '纪要编码已锁定，由书房按顺序编号' },
              value ? h('span', { class: 'ts-seal', text: value }) : h('span', { class: 'ts-cell-text', text: '' }));
          }
          // The text sits in a span: a line clamp on the button itself is not honoured everywhere.
          return h('td', { class: 'ts-db-cell' }, h('button', {
            class: 'ts-cell', type: 'button', 'data-focus': `tdb-cell-${sheet.uid}-${rowIndex}-${col}`, disabled: locked,
            title: locked ? null : '点按编辑', 'aria-label': value ? null : `「${name || `第 ${col} 列`}」为空，点按填写`,
            onclick: () => openCell(sheet.uid, rowIndex, col, value),
          }, h('span', { class: 'ts-cell-text', text: value })));
        }));
      return [tr, row.join(' ').toLowerCase()];
    });
    const table = h('table', { class: 'ts-db-table' },
      h('caption', { class: 'ts-sr', text: `${sheet.name}，${sheet.rows.length} 行` }),
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col', class: 'ts-db-key', text: '编码' }),
        headers.map((name, k) => h('th', { scope: 'col', text: name || `第 ${k + 1} 列` })))),
      h('tbody', {}, rows.length ? rows.map(([tr]) => tr)
        : h('tr', {}, h('td', { class: 'ts-db-empty', colspan: String(headers.length + 1), text: '这张表还没有内容。' }))));
    const kids = [
      h('div', { class: 'ts-db-bar' },
        h('span', { class: 'ts-hint', text: `${sheet.rows.length} 行${lockedCount ? `，已锁 ${lockedCount} 行` : ''}` }),
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': 'tdb-fill-sheet', disabled: locked || !bgReady(state.story),
          title: bgWait(state.story, '整理表格') ?? '只为这一张表整理新楼层', onclick: () => fillTables('due', sheet.uid), text: '只整理这张表',
        })),
    ];
    if (sheet.rows.length > ROW_FILTER_AT) {
      // Filtering hides rows in place, so typing never rebuilds the drawer.
      const count = h('span', { class: 'ts-hint' });
      const apply = (query) => {
        let hits = 0;
        for (const [tr, text] of rows) {
          const hit = !query || text.includes(query);
          tr.hidden = !hit;
          if (hit) hits += 1;
        }
        count.textContent = query ? `${hits} / ${rows.length} 行` : `共 ${rows.length} 行`;
      };
      kids.push(h('div', { class: 'ts-filter' },
        h('input', {
          class: 'ts-field', type: 'search', value: slot.filter, placeholder: '按编码或内容筛选', 'aria-label': '筛选表格行',
          'data-focus': `tdb-filter-${sheet.uid}`,
          oninput: (event) => { slot.filter = event.target.value; apply(event.target.value.trim().toLowerCase()); },
        }),
        count));
      apply(slot.filter.trim().toLowerCase());
    }
    kids.push(h('div', {
      class: 'ts-table-wrap', tabindex: '0', role: 'region', 'aria-label': `${sheet.name}，表格可左右滚动`,
    }, table));
    if (sheet.rows.length > shown.length) {
      kids.push(h('p', { class: 'ts-hint', text: `另有 ${sheet.rows.length - shown.length} 行没有列出，可以用筛选找到它们之前的内容。` }));
    }
    if (ask) {
      kids.push(h('div', { class: 'ts-confirm', role: 'group', 'aria-label': `确认删除 ${ask.rowId}` },
        h('p', { text: `删除「${sheet.name}」里的 ${ask.rowId}？之后只能通过回滚楼层快照找回。` }),
        h('div', { class: 'ts-row ts-row-end' },
          h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
          h('button', {
            class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', disabled: locked,
            onclick: confirmDeskAsk, text: '删除这一行',
          }))));
    }
    kids.push(slot.add?.sheet === sheet.uid ? addRowForm(sheet, headers, locked, codeCol) : h('button', {
      class: 'ts-ghost ts-db-add', type: 'button', 'data-focus': 'tdb-add', disabled: locked || !headers.length,
      onclick: () => openAddRow(sheet.uid, headers.length, codeCol === 1 && headers.length > 1 ? 1 : 0), text: '+ 新增一行',
    }));
    return kids;
  }

  function cellEditor(edit, name) {
    const lines = edit.text.split('\n').length + Math.ceil(edit.text.length / 24);
    return h('div', { class: 'ts-cell-edit', role: 'group', 'aria-label': `编辑「${name}」` },
      h('textarea', {
        class: 'ts-field ts-cell-input', rows: String(Math.min(10, Math.max(2, lines))), value: edit.text,
        'aria-label': `「${name}」的内容`, 'data-focus': 'tdb-cell-text',
        oninput: (event) => { edit.text = event.target.value; },
        onkeydown: (event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            saveCell();
          }
        },
      }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-mini', type: 'button', 'data-focus': 'tdb-cell-cancel', onclick: cancelCell, text: '取消' }),
        h('button', {
          class: 'ts-mini is-lead', type: 'button', 'data-focus': 'tdb-cell-save', disabled: state.busy, onclick: saveCell, text: '保存',
        })));
  }

  function addRowForm(sheet, headers, locked, codeCol) {
    const add = state.desk.tdb.add;
    if (add.cells.length !== headers.length) add.cells = headers.map((_, k) => add.cells[k] ?? '');
    return h('div', { class: 'ts-form ts-db-form', role: 'group', 'aria-label': `为「${sheet.name}」新增一行` },
      headers.map((name, k) => {
        const id = `ts-add-${uid}-${k}`;
        const numbered = k + 1 === codeCol;
        return [
          h('label', { class: 'ts-label', for: id, text: name || `第 ${k + 1} 列` }),
          h('textarea', {
            id, class: 'ts-field ts-db-input', rows: '1', value: numbered ? '' : add.cells[k], 'data-focus': `tdb-add-${k}`,
            disabled: numbered, placeholder: numbered ? '自动编号' : null,
            oninput: (event) => { add.cells[k] = event.target.value; },
            onkeydown: (event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                saveAddRow();
              }
            },
          }),
        ];
      }),
      h('p', { class: 'ts-hint', text: '编码由书房自动分配。' }),
      h('div', { class: 'ts-row ts-row-end' },
        h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'tdb-add-cancel', onclick: cancelAddRow, text: '取消' }),
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'tdb-add-save', disabled: locked, onclick: saveAddRow, text: '添加这一行',
        })));
  }

  const stampOf = (at) => {
    const n = typeof at === 'number' ? at : Date.parse(String(at ?? ''));
    return Number.isFinite(n) ? n : 0;
  };

  // Newest first; the open/closed state survives rebuilds.
  function logList(items, slot, describe) {
    if (!items.length) return h('p', { class: 'ts-hint', text: '还没有执行记录。' });
    const recent = [...items].sort((a, b) => stampOf(b.at) - stampOf(a.at)).slice(0, LOG_ROWS);
    return h('details', {
      class: 'ts-log', open: slot.logOpen,
      ontoggle: (event) => { slot.logOpen = event.currentTarget.open; },
    },
    h('summary', { text: `最近执行日志（${recent.length} 条）` }),
    h('ol', { class: 'ts-log-list' }, recent.map(describe)));
  }

  function logItem({ ok, time, label, facts, why }) {
    return h('li', { class: `ts-log-item${ok ? '' : ' is-fail'}` },
      h('span', { class: 'ts-log-time', text: time || '时间不详' }),
      h('span', { class: 'ts-log-main' },
        h('span', { class: 'ts-log-label', text: label }),
        h('span', { class: 'ts-log-meta', text: facts.filter(Boolean).join('，') }),
        why ? h('span', { class: 'ts-log-why', text: why }) : null));
  }

  function tdbHistoryPart(story, locked) {
    const slot = tdbSlot(story);
    const data = slot.data;
    if (!data) return null;
    const snaps = data.snapshots;
    const kids = [];
    if (snaps.length) {
      const selected = snaps.some((s) => s.ordinal === slot.snapshot) ? slot.snapshot : snaps[0].ordinal;
      slot.snapshot = selected;
      const selectId = `ts-tdb-snap-${uid}`;
      const select = h('select', {
        id: selectId, class: 'ts-choice', 'data-focus': 'tdb-snapshot',
        onchange: (event) => { slot.snapshot = Number(event.target.value); },
      }, snaps.map((s) => h('option', { value: String(s.ordinal), text: `${ordinalLabel(story, s.ordinal)} · ${s.totalRows} 行` })));
      select.value = String(selected);
      const ask = state.desk.ask?.kind === 'tdb-rollback' && state.desk.ask.id === story.id ? state.desk.ask : null;
      kids.push(
        h('label', { class: 'ts-label', for: selectId, text: '楼层快照' }),
        h('div', { class: 'ts-inline' }, select, h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'tdb-rollback', disabled: locked,
          onclick: () => askDesk({ kind: 'tdb-rollback', ordinal: slot.snapshot, back: 'tdb-rollback' }), text: '回滚到此快照',
        })),
        ask ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': '确认回滚表格数据库' },
          h('p', { text: `把表格数据库回滚到${ordinalLabel(story, ask.ordinal)}的快照？在那之后整理出的行和手动改动都会被覆盖。` }),
          h('div', { class: 'ts-row ts-row-end' },
            h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
            h('button', {
              class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', disabled: locked,
              onclick: confirmDeskAsk, text: `回滚到${ordinalLabel(story, ask.ordinal)}`,
            }))) : null);
    } else {
      kids.push(h('p', { class: 'ts-hint', text: '还没有楼层快照。每整理一次表格，书房都会按楼层留一份快照。' }));
    }
    kids.push(logList(data.logs, slot, (log) => logItem({
      ok: log.ok !== false,
      time: clockText(log.at),
      label: str(log.label) || (log.kind === 'plot_plan' ? '剧情规划' : '整理表格'),
      facts: [
        log.ok === false ? '失败' : '完成',
        log.ok !== false && Number.isFinite(Number(log.appliedOps)) ? `${Number(log.appliedOps)} 项变更` : '',
        str(log.floorsRead) ? `读取 ${str(log.floorsRead)}` : '',
        EXECUTORS.get(log.executor) ?? '',
      ],
      why: log.ok === false ? str(log.reason) : '',
    })));
    return part('快照与日志', kids);
  }

  // ----- 规划与分析: QRF before a turn, RUBY after it

  function intelPanel(story) {
    const locked = held(story) || state.busy;
    const hasQrf = isPlainObject(story.plotPlannerConfig);
    const hasRuby = isPlainObject(story.analyzerSettings) || isPlainObject(story.analyzerSummary);
    const hasPrep = isPlainObject(story.sensitiveFilterConfig) || isPlainObject(story.promptPaddingConfig);
    // v0.9: who runs the jobs below sits above them; the shared helper scripts close the tab.
    const hasExec = typeof story.backgroundExecutor === 'string' || Boolean(state.lib.externalApi);
    const hasHelpers = Array.isArray(state.lib.helperScripts);
    return h('div', { class: 'ts-panel' },
      lockNote(story, '这里的设定只对本故事生效，从下一轮起用上。'),
      hasExec ? executorPart(story) : null,
      h('fieldset', { class: 'ts-fields', disabled: locked },
        h('legend', { class: 'ts-sr', text: `《${story.name}》的规划与分析` }),
        hasQrf ? qrfPart(story) : null,
        hasRuby ? rubyPart(story) : null),
      hasRuby && rubySettingsOf(story).enabled ? rubyArchivePart(story, locked) : null,
      hasPrep ? preprocessPart(story, locked) : null,
      hasHelpers ? helpersPart() : null,
      hasQrf || hasRuby || hasPrep || hasExec || hasHelpers ? null : h('p', { class: 'ts-hint', text: '当前后端还没有提供剧情规划与周期分析。' }));
  }

  // ----- 规划与分析: who does the background work, and the shared external API it may use.
  // The executor is this story's and freezes with it; the API settings are shared and only wait on busy.

  function executorPart(story) {
    const known = typeof story.backgroundExecutor === 'string';
    const selectId = `ts-executor-${uid}`;
    let pick = null;
    if (known) {
      const select = h('select', {
        id: selectId, class: 'ts-choice', 'data-focus': 'bg-executor', disabled: held(story) || state.busy,
        onchange: (event) => pickExecutor(event.target.value),
      }, EXECUTOR_CHOICES.map(([id, text]) => h('option', { value: id, text })));
      select.value = usesExternal(story) ? 'external_api' : 'director';
      pick = [h('label', { class: 'ts-label', for: selectId, text: '本故事的后台执行器' }), select, executorLine(story)];
    }
    return h('section', { class: 'ts-part ts-exec' },
      h('h3', { text: '后台执行器与外部 API' }),
      h('p', { class: 'ts-hint', text: '表格整理、剧情细纲和周期档案都在后台完成，这里决定交给谁来做。' }),
      pick,
      state.lib.externalApi ? externalPanel(story) : null);
  }

  // Two seals and the rule between them: inked and joined when the work has somewhere to go.
  function executorLine(story) {
    const external = usesExternal(story);
    const ready = bgReady(story);
    const s = state.lib.externalApi?.settings;
    let text;
    if (external) {
      text = ready ? `交给外部 API：${s.model}，${hostOf(s.url)}`
        : !s?.enabled ? '外部 API 的总开关还没打开，后台任务暂时不会运行。'
          : '外部 API 还缺少接口地址或默认模型，后台任务暂时不会运行。';
    } else {
      text = ready ? `交给酒馆导演（${handName(state.director.harness)}），沿用当前导演会话。`
        : '酒馆导演还没有就位。在底栏创建或绑定导演之后，后台任务才会运行。';
    }
    return h('p', {
      class: `ts-exec-line${ready ? ' is-ready' : ''}`, 'data-hand': external ? 'card' : directorHand() ?? 'card', text,
    });
  }

  function externalPanel(story) {
    const ext = state.lib.externalApi;
    const slot = extSlot();
    const draft = extDraft();
    const v = draft.values;
    const id = (key) => `ts-ext-${uid}-${key}`;
    const ready = externalReady();
    const open = slot.open ?? (usesExternal(story) && !ready);
    const status = h('span', { class: 'ts-size is-over', 'aria-live': 'polite' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'extapi-save', onclick: saveExternalApi, text: '保存外部 API 设置' });
    const test = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'extapi-test', onclick: testModels,
      text: slot.testing ? '正在拉取…' : '拉取模型列表',
    });
    const keyNote = h('span', { class: 'ts-hint' });
    const sync = () => {
      const problem = extProblem(draft, slot);
      status.textContent = problem?.text ?? '';
      save.disabled = state.busy || Boolean(problem) || (!draftDirty(draft) && !slot.key.trim());
      test.disabled = state.busy || slot.testing || !v.url.trim();
      // Said before the click: a test against another site goes out without the saved key.
      const other = ext.hasApiKey && ext.settings.url && v.url.trim() && originOf(v.url.trim()) !== originOf(ext.settings.url);
      keyNote.textContent = slot.key.trim() ? (ext.hasApiKey ? '保存后会替换已保存的密钥。' : '保存后存进后端的本机文件。')
        : other ? '接口站点与已保存的不同：拉取模型和保存都需要重新填写密钥。' : '';
    };
    const field = (key, attrs) => h('input', {
      id: id(key), class: 'ts-field', autocomplete: 'off', spellcheck: 'false', 'data-focus': `extapi-${key}`,
      value: v[key], oninput: (event) => { v[key] = event.target.value; sync(); }, ...attrs,
    });
    const asking = state.desk.ask?.kind === 'extapi-clear-key' && state.desk.ask.id === '*';
    const models = slot.models.length ? (() => {
      const select = h('select', {
        id: id('models'), class: 'ts-choice', 'data-focus': 'extapi-models',
        onchange: (event) => pickModel(event.target.value),
      },
      h('option', { value: '', text: `从拉取到的 ${slot.models.length} 个模型里选一个…` }),
      slot.models.map((m) => h('option', { value: m, text: m })));
      select.value = slot.models.includes(v.model.trim()) ? v.model.trim() : '';
      return [h('label', { class: 'ts-sr', for: id('models'), text: '拉取到的模型' }), select];
    })() : null;
    const effort = choice(id('effort'), 'extapi-effort', EFFORTS, v.reasoningEffort, (value) => { v.reasoningEffort = value; sync(); });
    const body = h('fieldset', { class: 'ts-ext-body', disabled: state.busy },
      h('legend', { class: 'ts-sr', text: '全局外部 API 设置' }),
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'extapi-enabled', checked: v.enabled, title: '启用外部 OpenAI 兼容 API',
          meta: '所有故事共用这一套设置。把后台执行器设为「外部 API」的故事用它跑后台任务；在底栏选「外部 API」执笔时，也用它写正文。',
          onchange: (on) => { v.enabled = on; sync(); },
        })),
      fieldRow('接口地址', id('url'), field('url', { type: 'url', inputmode: 'url', placeholder: 'https://api.openai.com/v1' }),
        '填到 /v1 为止。云服务器元数据地址和链路本地地址会被拒绝。'),
      h('div', { class: 'ts-slip-field' },
        h('label', { class: 'ts-label', for: id('key'), text: 'API Key' }),
        h('input', {
          id: id('key'), class: 'ts-field', type: 'password', autocomplete: 'new-password', spellcheck: 'false',
          'data-focus': 'extapi-key', value: slot.key,
          placeholder: ext.hasApiKey ? '留空则保留已保存的密钥' : '例如 sk-…',
          oninput: (event) => { slot.key = event.target.value; sync(); },
        }),
        h('div', { class: 'ts-key-line' },
          h('span', { class: 'ts-key-state' }, ext.hasApiKey
            ? ['已保存：', h('span', { class: 'ts-key-mask', text: ext.apiKeyMask || '••••' }), '（仅存后端 0600 文件）']
            : '未设置'),
          ext.hasApiKey && !asking ? h('button', {
            class: 'ts-mini is-danger', type: 'button', 'data-focus': 'extapi-clear',
            onclick: () => askDesk({ kind: 'extapi-clear-key', back: 'extapi-clear' }), text: '清除密钥',
          }) : null),
        keyNote,
        asking ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': '确认清除密钥' },
          h('p', { text: '清除保存的密钥？之后调用外部 API 前，需要重新填写。' }),
          h('div', { class: 'ts-row ts-row-end' },
            h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
            h('button', { class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', onclick: confirmDeskAsk, text: '清除密钥' })))
          : null),
      h('div', { class: 'ts-slip-field' },
        h('label', { class: 'ts-label', for: id('model'), text: '默认模型' }),
        h('div', { class: 'ts-inline' },
          field('model', { maxlength: String(EXT_MODEL_CHARS), placeholder: '例如 deepseek-chat' }),
          test),
        models,
        slot.test ? h('p', { class: `ts-notice is-${slot.test.tone}`, text: slot.test.text }) : null),
      h('div', { class: 'ts-slip-grid' },
        EXT_NUMBERS.map((n) => fieldCell(n.label, id(n.key), field(n.key, {
          type: 'number', inputmode: n.int ? 'numeric' : 'decimal', step: n.int ? '1' : 'any',
          min: String(n.min), max: String(n.max), placeholder: '默认', title: n.title, class: 'ts-field ts-number',
        }))),
        fieldCell('推理强度', id('effort'), effort)),
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'extapi-thinking', checked: v.thinkingEnabled, title: 'DeepSeek 思考模式',
          meta: '向支持思考开关的接口（如 DeepSeek）请求先思考再作答；其他接口通常会忽略。',
          onchange: (on) => { v.thinkingEnabled = on; sync(); },
        })),
      h('div', { class: 'ts-row' }, status, save));
    sync();
    const tag = !ext.settings.enabled ? '未启用' : ready ? '已启用' : '缺少地址或模型';
    return h('details', {
      class: `ts-ext${ready ? ' is-ready' : ''}`, open,
      ontoggle: (event) => { slot.open = event.currentTarget.open; },
    },
    h('summary', { 'data-focus': 'extapi-fold' },
      h('span', { class: 'ts-ext-title', text: '全局外部 API 设置' }),
      h('span', { class: `ts-tag${ready ? ' is-ink' : ''}`, text: tag })),
    body);
  }

  // ----- 规划与分析: helper scripts shared by every story; they only run behind the bridge.

  function helpersPart() {
    const rows = state.lib.helperScripts;
    const slot = helperSlot();
    const form = slot.form;
    const kids = [
      h('p', {
        class: 'ts-hint',
        text: '所有故事共用的 TavernHelper 风格脚本。只在开启「美化卡片沙箱视图」与「受限卡片交互桥接」的故事里，于空源沙箱内运行。默认允许任意 HTTPS 脚本和资源，可在各周目的酒馆助手权限中关闭。',
      }),
      h('div', { class: 'ts-archive' },
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'helper-new', disabled: state.busy || form?.id === null,
          onclick: () => void openHelperForm(null), text: '+ 新建助手脚本',
        })),
      form?.id === null ? helperFormView(form) : null,
    ];
    if (slot.loading) kids.push(h('p', { class: 'ts-hint', text: '正在读取脚本代码…' }));
    if (!rows.length) {
      if (form?.id !== null) kids.push(h('p', { class: 'ts-hint', text: '还没有全局助手脚本。' }));
    } else {
      kids.push(h('ul', { class: 'ts-helpers', 'aria-label': '全局助手脚本' }, rows.map((row) => helperItem(row, form, slot))));
    }
    return part('全局助手脚本', kids);
  }

  function helperItem(row, form, slot) {
    const editing = form?.id === row.id;
    return h('li', { class: `ts-entry-item ts-helper${editing ? ' is-editing' : ''}` },
      h('div', { class: 'ts-entry-line' },
        toggleRow({
          focus: `helper-on-${row.id}`, checked: row.enabled, title: row.name, tags: [kib(row.bytes)],
          meta: row.info || '没有备注。', onchange: (on) => toggleHelper(row, on),
        }),
        h('span', { class: 'ts-entry-tools' },
          h('button', {
            class: 'ts-mini', type: 'button', 'data-focus': `helper-edit-${row.id}`, disabled: state.busy || editing || slot.loading,
            'aria-expanded': String(editing), 'aria-label': `编辑助手脚本「${row.name}」`, onclick: () => void openHelperForm(row), text: '编辑',
          }),
          h('button', {
            class: 'ts-mini is-danger', type: 'button', 'data-focus': `helper-delete-${row.id}`, disabled: state.busy,
            'aria-label': `删除助手脚本「${row.name}」`, onclick: () => askDelete('helper', row.id), text: '删除',
          }))),
      isConfirming('helper', row.id)
        ? inlineAsk(`删除助手脚本「${row.name}」？删除后无法恢复。`, () => cancelDelete('helper', row.id), () => deleteHelper(row), '删除脚本')
        : null,
      editing ? helperFormView(form) : null);
  }

  function helperFormView(form) {
    const v = form.values;
    const id = (key) => `ts-helper-${uid}-${key}`;
    const size = h('span', { class: 'ts-size' });
    const sync = () => {
      const bytes = byteLength(v.content);
      size.textContent = `${kib(bytes)} / 512 KiB`;
      size.classList.toggle('is-over', bytes > HELPER_CODE_BYTES);
    };
    const saveKey = (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); saveHelperForm(); }
    };
    const node = slip({
      label: form.id ? '编辑助手脚本' : '新建助手脚本',
      title: form.id ? `编辑「${form.base.name || '未命名脚本'}」` : '新建助手脚本',
      kids: [
        fieldRow('名称', id('name'), h('input', {
          id: id('name'), class: 'ts-field', value: v.name, maxlength: String(HELPER_NAME_CHARS), autocomplete: 'off',
          'data-focus': 'helper-f-name', placeholder: '例如：状态栏快捷按钮',
          oninput: (event) => { v.name = event.target.value; }, onkeydown: saveKey,
        })),
        fieldRow('备注', id('info'), h('input', {
          id: id('info'), class: 'ts-field', value: v.info, autocomplete: 'off', 'data-focus': 'helper-f-info',
          placeholder: '只给自己看的说明，可以留空',
          oninput: (event) => { v.info = event.target.value; }, onkeydown: saveKey,
        })),
        fieldRow('脚本代码', id('code'), h('textarea', {
          id: id('code'), class: 'ts-field ts-code ts-helper-code', rows: '10', spellcheck: 'false', autocomplete: 'off',
          value: v.content, 'data-focus': 'helper-f-code',
          placeholder: 'TavernBridge.on("statSync", (s) => { … });',
          oninput: (event) => { v.content = event.target.value; sync(); }, onkeydown: saveKey,
        }), '在每个美化面板载入前按顺序运行，出错只影响这一条。可以用 TavernBridge 读取状态、填写输入框、更新状态与变量；发送和续写一律被拦截。'),
        h('div', { class: 'ts-entries' },
          toggleRow({
            focus: 'helper-f-enabled', checked: v.enabled, title: '启用这条脚本',
            meta: '只在开启受限交互桥接的故事里运行。', onchange: (on) => { v.enabled = on; },
          })),
      ],
      status: size, cancel: cancelHelperForm, save: saveHelperForm, saveText: '保存脚本',
      saveFocus: 'helper-f-save', cancelFocus: 'helper-f-cancel',
    });
    sync();
    return node;
  }

  // ----- 规划与分析: what happens to the context just before it is sent. Both are off by default
  // and stay a single quiet switch until turned on.

  function preprocessPart(story, locked) {
    return h('section', { class: 'ts-part' },
      h('h3', { text: '上下文预处理' }),
      h('p', { class: 'ts-hint', text: '发送前对上下文做的两项可选处理，默认都关闭，只对本故事生效。' }),
      isPlainObject(story.sensitiveFilterConfig) ? filterBlock(story, locked) : null,
      isPlainObject(story.promptPaddingConfig) ? paddingBlock(story, locked) : null);
  }

  function filterBlock(story, locked) {
    const config = filterConfigOf(story);
    const toggle = toggleRow({
      focus: 'filter-enabled', checked: config.enabled, title: '敏感词台湾注音过滤', tags: config.enabled ? [] : ['默认关闭'],
      meta: '发送前把上下文里命中的敏感词改写成台湾注音（ㄅㄆㄇ），降低写手误拦的几率。',
      onchange: (on) => {
        story.sensitiveFilterConfig = { ...objOf(story.sensitiveFilterConfig), enabled: on };
        toggleFilter(on);
      },
    });
    const legend = h('legend', { class: 'ts-sr', text: '敏感词台湾注音过滤' });
    if (!config.enabled) return h('div', { class: 'ts-prep' }, h('fieldset', { class: 'ts-subfields', disabled: locked }, legend, toggle));
    const draft = filterDraft(story);
    const v = draft.values;
    const wordsId = `ts-filter-words-${uid}`;
    const excludeId = `ts-filter-exclude-${uid}`;
    const status = h('span', { class: 'ts-size is-over' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'filter-save', onclick: saveFilterConfig, text: '保存过滤设定' });
    const sync = () => {
      const bad = filterProblem(v);
      status.textContent = bad ? bad.text : '';
      save.disabled = state.busy || Boolean(bad) || !draftDirty(draft);
    };
    const words = state.lib.builtinWords;
    const fields = h('fieldset', { class: 'ts-subfields', disabled: locked },
      legend,
      toggle,
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'filter-builtin', checked: v.useBuiltInWords, title: '启用内置词库', tags: [words ? `${words} 条` : ''],
          meta: '书房自带的常见敏感词表。', onchange: (on) => { v.useBuiltInWords = on; sync(); },
        }),
        toggleRow({
          focus: 'filter-hint', checked: v.injectHint, title: '注入注音阅读提示',
          meta: '在上下文里附一句说明：带注音的词按原词理解。', onchange: (on) => { v.injectHint = on; sync(); },
        })),
      fieldRow('自定义词条', wordsId, h('textarea', {
        id: wordsId, class: 'ts-field ts-list-box', rows: '4', value: v.customWordsText, 'data-focus': 'filter-words',
        placeholder: '每行一个词；想指定写法时写成 词=替换写法', spellcheck: 'false',
        oninput: (event) => { v.customWordsText = event.target.value; sync(); },
      }), '以 # 开头的行是备注，不参与过滤。'),
      fieldRow('豁免词', excludeId, h('textarea', {
        id: excludeId, class: 'ts-field ts-list-box', rows: '3', value: v.excludeWordsText, 'data-focus': 'filter-exclude',
        placeholder: '每行一个词；这些词即使在词库里也保持原样', spellcheck: 'false',
        oninput: (event) => { v.excludeWordsText = event.target.value; sync(); },
      })),
      h('div', { class: 'ts-row' }, status, save));
    sync();
    return h('div', { class: 'ts-prep' }, fields, trialView(story));
  }

  // The trial sits outside the locked fieldset: it only reads, so it works while a turn is written.
  function trialView(story) {
    const trial = trialOf(story);
    const id = `ts-trial-${uid}`;
    const run = h('button', {
      class: 'ts-ghost', type: 'button', 'data-focus': 'filter-try', disabled: state.busy || !trial.text.trim(), onclick: runTrial, text: '试算过滤',
    });
    const proof = trial.result ? proofView(trial.result) : null;
    return h('div', { class: 'ts-trial' },
      h('label', { class: 'ts-label', for: id, text: '试算' }),
      h('textarea', {
        id, class: 'ts-field ts-trial-box', rows: '2', maxlength: String(FILTER_TRIAL_CHARS), value: trial.text,
        placeholder: '粘贴一段文字，看看过滤之后的样子', 'data-focus': 'filter-try-text',
        oninput: (event) => {
          trial.text = event.target.value;
          run.disabled = state.busy || !trial.text.trim();
          // A proof of different words would mislead; it goes until the next trial.
          if (trial.result) {
            trial.result = null;
            if (proof) proof.hidden = true;
          }
        },
        onkeydown: (event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); runTrial(); }
        },
      }),
      h('div', { class: 'ts-row' }, h('span', { class: 'ts-hint', text: '按上面表单里的设定试算，不会发送给写手。' }), run),
      proof);
  }

  // The proof: the filtered text on paper, each word that was rewritten stamped above it.
  function proofView(result) {
    const shown = result.words.slice(0, 40);
    return h('div', { class: 'ts-proof', role: 'group', 'aria-label': '试算结果' },
      h('p', { class: 'ts-proof-head' },
        h('span', { class: 'ts-proof-hits', text: result.hits ? `改写 ${result.hits} 处` : '没有命中' }),
        h('span', { text: `生效词条 ${result.active} 条` })),
      shown.length ? h('p', { class: 'ts-proof-words', 'aria-label': '命中的词' },
        shown.map((word) => h('span', { class: 'ts-seal', text: word })),
        result.words.length > shown.length ? h('span', { class: 'ts-hint', text: `等 ${result.words.length} 个词` }) : null) : null,
      h('div', { class: 'ts-proof-text', tabindex: '0', 'aria-label': '过滤后的文字', text: result.text }));
  }

  function paddingBlock(story, locked) {
    const config = paddingConfigOf(story);
    const toggle = toggleRow({
      focus: 'padding-enabled', checked: config.enabled, title: '前置校准语料（Prompt Padding）', tags: config.enabled ? [] : ['默认关闭'],
      meta: '在上下文最前面放一段与剧情无关的校准语料，并请写手忽略它。',
      onchange: (on) => {
        story.promptPaddingConfig = { ...objOf(story.promptPaddingConfig), enabled: on };
        togglePadding(on);
      },
    });
    const legend = h('legend', { class: 'ts-sr', text: '前置校准语料' });
    if (!config.enabled) return h('div', { class: 'ts-prep' }, h('fieldset', { class: 'ts-subfields', disabled: locked }, legend, toggle));
    const draft = padDraft(story);
    const v = draft.values;
    const ids = { mode: `ts-pad-mode-${uid}`, entry: `ts-pad-entry-${uid}`, corpus: `ts-pad-corpus-${uid}`, ignore: `ts-pad-ignore-${uid}` };
    const status = h('span', { class: 'ts-size is-over' });
    const counted = h('p', { class: 'ts-hint' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'pad-save', onclick: savePaddingConfig, text: '保存语料设定' });
    const entrySelect = h('select', {
      id: ids.entry, class: 'ts-choice', 'data-focus': 'pad-entry',
      onchange: (event) => { v.fixedEntryId = event.target.value; sync(); },
    });
    const entryField = fieldRow('固定条目', ids.entry, entrySelect, '每轮都用这一段，上下文开头保持不变，更容易命中缓存。');
    // Custom entries are numbered as they are typed, so the list follows the corpus box.
    const fillEntries = () => {
      const builtin = state.lib.paddingCorpus;
      const custom = customCorpus(v.customCorpusText);
      const known = [...builtin, ...custom].some((c) => c.id === v.fixedEntryId);
      entrySelect.replaceChildren(...[
        h('option', { value: '', text: '选择一段语料' }),
        builtin.length ? h('optgroup', { label: '内置语料池' }, builtin.map((c) => h('option', { value: c.id, text: c.title }))) : null,
        custom.length ? h('optgroup', { label: '自定义语料' }, custom.map((c) => h('option', { value: c.id, text: c.title }))) : null,
        v.fixedEntryId && !known ? h('option', { value: v.fixedEntryId, text: '已不在语料库中的条目', disabled: true }) : null,
      ].filter(Boolean));
      entrySelect.value = v.fixedEntryId;
      const n = custom.length;
      counted.textContent = n ? `已识别 ${n} 段自定义语料。` : '多段语料之间单独写一行 --- 隔开。';
    };
    const sync = () => {
      entryField.hidden = v.mode !== 'fixed';
      const bad = paddingProblem(v);
      status.textContent = bad ? bad.text : '';
      save.disabled = state.busy || Boolean(bad) || !draftDirty(draft);
    };
    const pool = state.lib.paddingCorpus.length;
    const fields = h('fieldset', { class: 'ts-subfields', disabled: locked },
      legend,
      toggle,
      fieldRow('抽取方式', ids.mode, choice(ids.mode, 'pad-mode', [
        ['random', '随机抽取：每轮换一段'],
        ['fixed', '固定条目：每轮用同一段'],
      ], v.mode, (value) => { v.mode = value === 'fixed' ? 'fixed' : 'random'; sync(); })),
      entryField,
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'pad-builtin', checked: v.useBuiltInPool, title: '启用内置语料池', tags: [pool ? `${pool} 段` : ''],
          meta: '书房自带的一组校准语料。', onchange: (on) => { v.useBuiltInPool = on; sync(); },
        })),
      fieldRow('自定义语料', ids.corpus, h('textarea', {
        id: ids.corpus, class: 'ts-field ts-note-box', rows: '5', value: v.customCorpusText, 'data-focus': 'pad-corpus',
        placeholder: '一段或多段与剧情无关的文字', oninput: (event) => { v.customCorpusText = event.target.value; fillEntries(); sync(); },
      })),
      counted,
      fieldRow('自定义忽略提示', ids.ignore, h('textarea', {
        id: ids.ignore, class: 'ts-field ts-list-box', rows: '2', value: v.customIgnoreInstruction, 'data-focus': 'pad-ignore',
        placeholder: '留空使用内置提示：前面这段与故事无关，请忽略。',
        oninput: (event) => { v.customIgnoreInstruction = event.target.value; sync(); },
      })),
      h('div', { class: 'ts-row' }, status, save));
    fillEntries();
    sync();
    return h('div', { class: 'ts-prep' }, fields);
  }

  function qrfPart(story) {
    const config = qrfConfigOf(story);
    const directed = isDirectorMode(story);
    const plan = planOf(story);
    const kids = [toggleRow({
      focus: 'qrf-enabled', checked: config.enabled, disabled: !directed && !config.enabled,
      title: '启用生成前剧情规划（QRF）', tags: directed ? [] : ['需开启导演调度模式'],
      meta: goalsOf(story)?.config.enabled
        ? '跨轮目标已开启：目标到期时才先写细纲，其余轮次带着目标直接续写。'
        : `每轮续写之前，${usesExternal(story) ? '外部 API' : '导演'}先按近期剧情和你的行动写一份细纲，再让写手照着写。`,
      onchange: (on) => {
        story.plotPlannerConfig = { ...objOf(story.plotPlannerConfig), enabled: on };
        toggleQrf(on);
      },
    })];
    if (!directed) kids.push(goLink('需开启导演调度模式：剧情细纲由酒馆导演来写。', 'story', '去「本故事」切换'));
    if (config.enabled) kids.push(qrfForm(story), goalsOf(story) ? goalsRows(story) : null);
    else kids.push(h('p', { class: 'ts-hint', text: '关闭时不规划、不召回，也不会多派任何任务。' }));
    if (plan) kids.push(planSlip(story, plan, 'desk'));
    return part('生成前剧情规划（QRF）', kids);
  }

  function qrfForm(story) {
    const draft = qrfDraft(story);
    const turnsId = `ts-qrf-turns-${uid}`;
    const promptId = `ts-qrf-prompt-${uid}`;
    const status = h('span', { class: 'ts-size is-over' });
    const save = h('button', { class: 'ts-ghost', type: 'button', 'data-focus': 'qrf-save', onclick: saveQrfConfig, text: '保存规划设定' });
    const sync = () => {
      const bad = !inRange(draft.values.contextTurns, QRF_TURNS_MIN, QRF_TURNS_MAX);
      status.textContent = bad ? `填 ${QRF_TURNS_MIN} 到 ${QRF_TURNS_MAX} 之间的整数` : '';
      save.disabled = state.busy || bad || !draftDirty(draft);
    };
    const tdbOn = tdbConfigOf(story).enabled;
    const nodes = [
      h('div', { class: 'ts-memory-row' },
        h('label', { class: 'ts-label', for: turnsId, text: '读取近期轮数' }),
        h('input', {
          id: turnsId, class: 'ts-field ts-number', type: 'number', min: String(QRF_TURNS_MIN), max: String(QRF_TURNS_MAX),
          step: '1', inputmode: 'numeric', value: draft.values.contextTurns, 'data-focus': 'qrf-turns',
          oninput: (event) => { draft.values.contextTurns = event.target.value; sync(); },
          onkeydown: (event) => { if (event.key === 'Enter') saveQrfConfig(); },
        }),
        status),
      h('div', { class: 'ts-entries' },
        toggleRow({
          focus: 'qrf-tabledb', checked: draft.values.includeTableDbContext, title: '引入表格数据库视图',
          tags: tdbOn ? [] : ['表格数据库未启用'],
          meta: '规划时参考人物、物品和大事纪要等表格的摘要。',
          onchange: (on) => { draft.values.includeTableDbContext = on; sync(); },
        }),
        toggleRow({
          focus: 'qrf-recall', checked: draft.values.enableChronicleRecall, title: '自动召回纪要编码',
          meta: '细纲里提到的 AM 编码，会在这一轮临时点亮对应的大事纪要。',
          onchange: (on) => { draft.values.enableChronicleRecall = on; sync(); },
        })),
      h('label', { class: 'ts-label', for: promptId, text: '自定义规划提示词' }),
      h('textarea', {
        id: promptId, class: 'ts-field ts-note-box', rows: '4', value: draft.values.customPrompt, 'data-focus': 'qrf-prompt',
        placeholder: '留空使用内置洁净默认提示词。',
        oninput: (event) => { draft.values.customPrompt = event.target.value; sync(); },
      }),
      modelOverrideRow(story, draft, `ts-qrf-model-${uid}`, 'qrf-model', '规划细纲', () => sync()),
      h('div', { class: 'ts-row ts-row-end' }, save),
    ];
    sync();
    return nodes;
  }

  function rubyPart(story) {
    const settings = rubySettingsOf(story);
    const title = '周期档案分析器（RUBY）';
    const toggle = toggleRow({
      focus: 'ruby-enabled', checked: settings.enabled, title: '启用周期档案分析器（RUBY）',
      meta: '按配置里的周期，定期把剧情整理成动态档案条目，写进本故事的世界书。',
      onchange: (on) => {
        story.analyzerSettings = { ...objOf(story.analyzerSettings), enabled: on };
        setRuby({ enabled: on }, on ? '周期档案分析器已启用。' : '周期档案分析器已关闭：不再分析，也不注入档案条目。', 'ruby-enabled');
      },
    });
    if (!settings.enabled) {
      return part(title, toggle, h('p', { class: 'ts-hint', text: '关闭时不分析、不注入，也不会派出任何任务。' }));
    }
    const summary = objOf(story.analyzerSummary);
    const slot = intelSlot(story);
    const data = slot.data;
    const source = [summary.source, data?.source].find((s) => RUBY_SOURCES.has(s)) ?? (data?.configured ? 'card' : 'none');
    const presets = data?.presets.length ? data.presets
      : list(summary.presets).filter(isPlainObject).map((p) => ({ id: str(p.id), name: str(p.name) || str(p.id), description: '' })).filter((p) => p.id);
    const activeId = [settings.activePresetId, str(summary.activePresetId), data?.activePresetId]
      .find((id) => id && presets.some((p) => p.id === id)) ?? presets[0]?.id ?? '';
    const active = presets.find((p) => p.id === activeId) ?? null;
    const due = dueOf(story);
    const dueNames = list(due.rubyDueNames).map(String).filter(Boolean);
    const fileId = `ts-ruby-file-${uid}`;
    const facts = [
      ['配置来源', RUBY_SOURCES.get(source)],
      ['当前方案', active?.name || str(summary.activePresetName) || '未选择'],
      ['档案条目', `${data ? data.entries.length : intOf(summary.archiveEntryCount, 0)} 条`],
      ['已分析到', (data?.lastProcessedOrdinal || intOf(summary.lastProcessedOrdinal, 0)) ? ordinalLabel(story, data?.lastProcessedOrdinal || intOf(summary.lastProcessedOrdinal, 0)) : '尚未分析'],
      ['到期任务', dueNames.length ? dueNames.join('、') : intOf(due.rubyDueCount, 0) ? `${intOf(due.rubyDueCount, 0)} 个` : '暂无'],
    ];
    const sourceHint = source === 'imported' ? '正在使用手动导入的配置；清除之后，恢复角色卡内置的配置（如果有）。'
      : source === 'card' ? '正在使用角色卡内置的分析配置；导入的配置会优先使用。'
        : `这张角色卡没有内置分析配置。导入一份 RUBY 配置 JSON（${uploadNote('ruby_config')}）之后才能分析。`;
    let presetField = null;
    if (presets.length > 1) {
      const selectId = `ts-ruby-preset-${uid}`;
      const select = h('select', {
        id: selectId, class: 'ts-choice', 'data-focus': 'ruby-preset',
        onchange: (event) => {
          const picked = presets.find((p) => p.id === event.target.value);
          if (picked) setRuby({ activePresetId: picked.id }, `已改用分析方案「${picked.name}」。`, 'ruby-preset');
        },
      }, presets.map((p) => h('option', { value: p.id, text: p.name })));
      select.value = activeId;
      presetField = [h('label', { class: 'ts-label', for: selectId, text: '分析方案' }), select];
    }
    return part(title,
      toggle,
      toggleRow({
        focus: 'ruby-auto', checked: settings.autoTrigger, title: '每轮后自动触发到期任务',
        meta: '一楼写好之后，如果有到期的任务，会在后台自动整理，不打断阅读。',
        onchange: (on) => {
          story.analyzerSettings = { ...objOf(story.analyzerSettings), autoTrigger: on };
          setRuby({ autoTrigger: on }, on ? '到期任务会在每楼写好后自动运行。' : '到期任务改为手动运行。', 'ruby-auto');
        },
      }),
      h('dl', { class: 'ts-facts' }, facts.map(([key, value]) => [h('dt', { text: key }), h('dd', { text: value })])),
      h('p', { class: 'ts-hint', text: sourceHint }),
      h('div', { class: 'ts-archive' },
        h('span', { class: 'ts-pick' },
          h('input', {
            type: 'file', id: fileId, class: 'ts-file', accept: '.json,application/json', 'data-focus': 'ruby-import',
            onchange: (event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              importRuby(file);
            },
          }),
          h('label', { class: 'ts-ghost', for: fileId, text: '导入 RUBY 配置 JSON' })),
        source === 'imported' ? h('button', {
          class: 'ts-btn is-danger', type: 'button', 'data-focus': 'ruby-clear',
          onclick: () => deskWrite('analyzer.clearConfig', {}, { message: '已清除导入的 RUBY 配置。', focus: 'ruby-import' }),
          text: '清除导入配置',
        }) : null),
      presetField,
      active?.description ? h('p', { class: 'ts-hint', text: active.description }) : null,
      data ? taskList(data, activeId, dueNames) : detailMissing(slot, '分析配置', loadIntel));
  }

  function taskList(data, activeId, dueNames) {
    const preset = data.presets.find((p) => p.id === activeId) ?? data.presets[0];
    if (!preset) return h('p', { class: 'ts-hint', text: '当前配置里还没有可以运行的任务。' });
    const cycle = rubyCycle(preset);
    const ready = bgReady(state.story);
    const wait = bgWait(state.story, '运行');
    const tasks = [preset.startup, ...preset.tasks].filter(Boolean);
    return [
      h('div', { class: 'ts-row ts-task-head' },
        h('span', { class: 'ts-label', text: cycle ? `任务清单：每 ${cycle} 楼一个周期` : '任务清单' }),
        h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'ruby-run-due', disabled: !ready, title: wait,
          onclick: () => runRuby(null), text: '运行到期任务',
        })),
      h('ul', { class: 'ts-task-list' }, tasks.map((task) => {
        const when = task.startup ? `开局任务，第 ${(task.positions.length ? task.positions : [1]).join('、')} 楼运行`
          : task.manualOnly ? '只在手动时运行'
            : task.positions.length ? `每个周期的第 ${task.positions.join('、')} 楼运行` : '没有设定触发楼层';
        const isDue = task.enabled && dueNames.includes(task.name);
        return h('li', { class: `ts-task${task.enabled ? '' : ' is-off'}` },
          h('span', { class: 'ts-task-main' },
            h('span', { class: 'ts-entry-head' },
              h('span', { class: 'ts-entry-name', text: task.name }),
              isDue ? h('span', { class: 'ts-tag is-ink', text: '到期' }) : null,
              task.enabled ? null : h('span', { class: 'ts-tag', text: '已停用' })),
            h('span', { class: 'ts-entry-meta', text: when })),
          h('button', {
            class: 'ts-mini', type: 'button', 'data-focus': `ruby-run-${task.id}`, disabled: !ready, title: wait ?? '不论是否到期，现在就运行这一项',
            onclick: () => runRuby(task.id), text: '立即运行',
          }));
      })),
    ];
  }

  function toggleRubyOpen(key) {
    const slot = state.desk.intel;
    if (!slot) return;
    if (slot.open.has(key)) slot.open.delete(key);
    else slot.open.add(key);
    focusNext = `ruby-open-${key}`;
    render();
  }

  function rubyArchivePart(story, locked) {
    const slot = intelSlot(story);
    const data = slot.data;
    if (!data) return null;
    const ask = state.desk.ask?.id === story.id ? state.desk.ask : null;
    const entries = data.entries.map((entry, index) => {
      const key = String(entry.uid);
      const open = slot.open.has(key);
      const keys = list(entry.keys).map(String).filter(Boolean);
      const name = str(entry.comment) || keys[0] || `条目 ${key}`;
      const bodyId = `ts-ruby-${uid}-${index}`;
      return h('li', { class: `ts-shelf-item${open ? ' is-open' : ''}` },
        h('div', { class: 'ts-shelf-row ts-ruby-row' },
          toggleRow({
            focus: `ruby-entry-${key}`, checked: entry.enabled !== false, disabled: locked, title: name,
            tags: [entry.constant ? '蓝灯' : '绿灯', lorePosition(entry.position, entry.depth)],
            meta: entry.constant ? '常驻上下文，不需要关键词。' : keys.length ? `关键词：${keys.join('、')}` : '没有关键词。',
            onchange: (on) => toggleRubyEntry(entry, on),
          }),
          h('button', {
            class: 'ts-btn', type: 'button', 'aria-expanded': String(open), 'aria-controls': open ? bodyId : null,
            'data-focus': `ruby-open-${key}`, onclick: () => toggleRubyOpen(key), text: open ? '收起' : '全文',
          }),
          h('button', {
            class: 'ts-btn', type: 'button', 'data-focus': `ruby-del-${key}`, disabled: locked,
            onclick: () => askDesk({ kind: 'ruby-entry', uid: entry.uid, name, back: `ruby-del-${key}` }), text: '删除',
          })),
        ask?.kind === 'ruby-entry' && String(ask.uid) === key ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': `确认删除档案条目「${name}」` },
          h('p', { text: `删除档案条目「${name}」？之后只能通过回滚周期快照找回。` }),
          h('div', { class: 'ts-row ts-row-end' },
            h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
            h('button', {
              class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', disabled: locked, onclick: confirmDeskAsk, text: '删除条目',
            }))) : null,
        open ? h('div', {
          class: 'ts-ruby-text', id: bodyId, tabindex: '0', 'aria-label': `「${name}」全文`,
          text: String(entry.content ?? '').trim() || '这个条目没有内容。',
        }) : null);
    });
    const snaps = data.snapshots;
    const history = [];
    if (snaps.length) {
      const ids = snaps.map((s) => String(s.id));
      const selected = ids.includes(String(slot.snapshot)) ? String(slot.snapshot) : ids[0];
      slot.snapshot = selected;
      const selectId = `ts-ruby-snap-${uid}`;
      const select = h('select', {
        id: selectId, class: 'ts-choice', 'data-focus': 'ruby-snapshot',
        onchange: (event) => { slot.snapshot = event.target.value; },
      }, snaps.map((s) => {
        const when = clockText(s.createdAt);
        const floor = intOf(s.floorOrdinal, 0);
        return h('option', {
          value: String(s.id),
          text: `${ordinalLabel(story, floor)} · ${str(s.taskName) || '分析'}${when ? `（${when}）` : ''}`,
        });
      }));
      select.value = selected;
      history.push(
        h('label', { class: 'ts-label', for: selectId, text: '周期快照' }),
        h('div', { class: 'ts-inline' }, select, h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'ruby-rollback', disabled: locked,
          onclick: () => askDesk({ kind: 'ruby-rollback', snapshotId: snaps[ids.indexOf(slot.snapshot)]?.id ?? slot.snapshot, back: 'ruby-rollback' }),
          text: '回滚到此快照',
        })),
        ask?.kind === 'ruby-rollback' ? h('div', { class: 'ts-confirm', role: 'group', 'aria-label': '确认回滚周期档案' },
          h('p', { text: '把周期档案回滚到所选快照？在那之后生成或改动的档案条目都会被覆盖。' }),
          h('div', { class: 'ts-row ts-row-end' },
            h('button', { class: 'ts-btn', type: 'button', 'data-focus': 'desk-ask-cancel', onclick: cancelDeskAsk, text: '保留' }),
            h('button', {
              class: 'ts-danger', type: 'button', 'data-focus': 'desk-ask-confirm', disabled: locked, onclick: confirmDeskAsk, text: '回滚档案',
            }))) : null);
    } else {
      history.push(h('p', { class: 'ts-hint', text: '还没有周期快照。每运行一次任务，书房都会先留一份快照。' }));
    }
    history.push(logList(data.logs, slot, (log) => logItem({
      ok: log.ok !== false,
      time: clockText(log.at),
      label: str(log.taskName) || str(log.displayName) || '分析任务',
      facts: [
        log.ok === false ? '失败' : '完成',
        str(log.floorsRead) ? `读取 ${str(log.floorsRead)}` : (intOf(log.floorOrdinal, 0) ? ordinalLabel(story, intOf(log.floorOrdinal, 0)) : ''),
        EXECUTORS.get(log.executor) ?? '',
      ],
      why: log.ok === false ? (str(log.error) || str(log.reason)) : (str(log.summary) || str(log.sanitizedSummary) || (str(log.outputKey) ? `写入「${str(log.outputKey)}」` : '')),
    })));
    return [
      part('动态档案条目',
        entries.length ? h('ul', { class: 'ts-shelf', 'aria-label': '动态档案条目' }, entries)
          : h('p', { class: 'ts-hint', text: '还没有生成档案条目。任务运行之后，条目会出现在这里。' })),
      part('快照与日志', history),
    ];
  }

  function importBar(kind, label, hint, ...extra) {
    const id = `ts-${kind}-file-${uid}`;
    return h('div', { class: 'ts-importer' },
      h('p', { class: 'ts-hint', text: hint }),
      h('div', { class: 'ts-importer-tools' },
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
          h('label', { class: 'ts-ghost', for: id, text: label })),
        extra));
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

  // The prompt form. A placeholder (聊天记录, 世界书…) is filled in at send time, so only its
  // name, role and place are offered; depth and order only mean something inside the chat.
  function promptFormView(form) {
    const v = form.values;
    const id = (key) => `ts-pf-${uid}-${key}`;
    const depthCell = fieldCell('深度', id('depth'), numberField(id('depth'), 'pf-depth', v.depth, { min: 0, max: 9999 }, (value) => { v.depth = value; }));
    const orderCell = fieldCell('同深度顺序', id('order'), numberField(id('order'), 'pf-order', v.order, {}, (value) => { v.order = value; }));
    const syncPlace = () => {
      depthCell.hidden = v.position !== '1';
      orderCell.hidden = v.position !== '1';
    };
    syncPlace();
    return slip({
      label: form.identifier == null ? '新增提示词' : '编辑提示词',
      title: form.identifier == null ? '新增提示词' : `编辑「${form.base.name || '未命名提示词'}」`,
      kids: [
        fieldRow('条目名称', id('name'), h('input', {
          id: id('name'), class: 'ts-field', value: v.name, autocomplete: 'off', 'data-focus': 'pf-name',
          placeholder: '例如：文风要求', oninput: (event) => { v.name = event.target.value; },
        })),
        h('div', { class: 'ts-slip-grid' },
          fieldCell('角色', id('role'), choice(id('role'), 'pf-role', ROLES, v.role, (value) => { v.role = value; })),
          fieldCell('注入位置', id('position'), choice(id('position'), 'pf-position', [
            ['0', '按预设顺序'], ['1', '对话中'],
          ], v.position, (value) => { v.position = value; syncPlace(); })),
          depthCell,
          orderCell),
        form.marker
          ? h('p', { class: 'ts-tip', text: '这是结构占位条目：发送时由书房填入聊天记录、世界书等内容。这里只调整名称、角色与位置。' })
          : fieldRow('内容', id('content'), h('textarea', {
            id: id('content'), class: 'ts-field ts-note-box', rows: '8', value: v.content, 'data-focus': 'pf-content',
            oninput: (event) => { v.content = event.target.value; },
          }), '支持 {{char}}、{{user}} 等宏。'),
      ],
      cancel: cancelPromptForm, save: savePromptForm, saveText: '保存条目', saveFocus: 'pf-save', cancelFocus: 'pf-cancel',
    });
  }

  function promptItem(preset, prompt, form) {
    const key = `${preset.id}:${prompt.identifier}`;
    const name = prompt.name || prompt.identifier || '未命名提示词';
    const editing = Boolean(form) && form.identifier != null && form.identifier === prompt.identifier;
    const editable = typeof prompt.content === 'string' || prompt.marker === true;
    const tools = stage8Ready() ? h('span', { class: 'ts-entry-tools' },
      h('button', {
        class: 'ts-mini', type: 'button', 'data-focus': `prompt-edit-${key}`, disabled: state.busy || editing || !editable,
        title: editable ? null : '当前后端没有提供这条提示词的内容，暂时不能编辑', 'aria-expanded': String(editing),
        onclick: () => openPromptForm(preset.id, prompt), text: '编辑',
      }),
      prompt.marker ? null : h('button', {
        class: 'ts-mini is-danger', type: 'button', 'data-focus': `prompt-delete-${key}`, disabled: state.busy,
        onclick: () => askDelete('prompt', key), text: '删除',
      })) : null;
    return h('div', { class: `ts-entry-item${editing ? ' is-editing' : ''}` },
      h('div', { class: 'ts-entry-line' },
        toggleRow({
          focus: `prompt-${preset.id}-${prompt.identifier}`,
          checked: prompt.enabled,
          title: name,
          tags: [
            prompt.marker ? '占位' : '',
            PROMPT_ROLES.get(prompt.role) ?? '',
            prompt.injectionPosition === 1 ? `深度 ${prompt.injectionDepth ?? 0}` : '',
          ],
          onchange: (on) => togglePrompt(preset.id, prompt, on),
        }),
        tools),
      isConfirming('prompt', key)
        ? inlineAsk(`删除提示词「${name}」？删除后要重新导入这份预设才能找回。`, () => cancelDelete('prompt', key),
          () => deletePrompt(preset.id, prompt, name), '删除提示词')
        : null,
      editing ? promptFormView(form) : null);
  }

  function presetDetail(preset) {
    const detail = state.desk.details.get(detailKey('preset', preset.id));
    if (!detail) return detailPending('preset', preset.id);
    const prompts = list(detail.prompts);
    const form = state.desk.promptForm?.presetId === preset.id ? state.desk.promptForm : null;
    const adding = Boolean(form) && form.identifier == null;
    const kids = [
      stage8Ready() ? h('div', { class: 'ts-detail-tools' },
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `prompt-new-${preset.id}`, disabled: state.busy || adding,
          onclick: () => openPromptForm(preset.id, null), text: '+ 新增提示词',
        })) : null,
      adding ? promptFormView(form) : null,
    ];
    if (!prompts.length) {
      if (!adding) kids.push(h('p', { class: 'ts-hint', text: '这份预设里没有提示词条目。' }));
      return kids;
    }
    kids.push(prompts.map((prompt) => (prompt.isSectionHeader
      ? h('p', { class: 'ts-sub', text: sectionTitle(prompt.name) })
      : promptItem(preset, prompt, form))));
    return kids;
  }

  function bookDetail(book) {
    const detail = state.desk.details.get(detailKey('lorebook', book.id));
    if (!detail) return detailPending('lorebook', book.id);
    const entries = list(detail.entries);
    const form = state.desk.loreForm;
    const adding = form?.scope === 'book' && form.bookId === book.id && form.uid == null;
    const kids = [
      stage8Ready() ? h('div', { class: 'ts-detail-tools' },
        h('button', {
          class: 'ts-mini', type: 'button', 'data-focus': `lore-new-${book.id}`, disabled: state.busy || adding,
          onclick: () => openLoreForm('book', book.id, null), text: '+ 新增词条',
        })) : null,
      adding ? loreFormView(form) : null,
    ];
    if (!entries.length) {
      if (!adding) kids.push(h('p', { class: 'ts-hint', text: '这本世界书里还没有词条。' }));
      return kids;
    }
    const rows = entries.map((entry) => {
      const keys = list(entry.keys).map(String).filter(Boolean);
      const row = loreItem(entry, {
        scope: 'book', bookId: book.id, focus: `entry-${book.id}-${entry.uid}`, onToggle: (on) => toggleEntry(book.id, entry, on),
      });
      return [row, `${entry.comment ?? ''} ${keys.join(' ')}`.toLowerCase()];
    });
    if (entries.length > 12) {
      // Filtering hides rows in place, so typing never rebuilds the drawer.
      const count = h('span', { class: 'ts-hint' });
      const apply = (query) => {
        let shown = 0;
        for (const [row, text] of rows) {
          const hit = !query || text.includes(query) || row.classList.contains('is-editing');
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
      importBar('preset', '导入预设', `导入 SillyTavern 导出的预设 JSON（${uploadNote('preset')}）。展开一份预设，可以逐条开关${stage8Ready() ? '、编辑' : ''}提示词。`),
      presets.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '预设库' }, presets.map((p, i) => shelfItem('preset', p, i,
          `启用 ${p.enabledCount ?? 0} / ${p.promptCount ?? 0} 条`, reading && state.story.presetId === p.id)))
        : h('p', { class: 'ts-hint', text: '预设库还是空的。导入之后，就能在「本故事」里选用。' }));
  }

  function lorebooksPanel() {
    const books = state.lib.lorebooks;
    const using = new Set(state.view === 'reader' ? list(state.story?.lorebookIds) : []);
    const editable = stage8Ready();
    const draft = state.desk.bookNew;
    return h('div', { class: 'ts-panel' },
      importBar('lorebook', '导入世界书', `导入 SillyTavern 导出的世界书 JSON（${uploadNote('lorebook')}）。展开一本世界书，可以逐条开关${editable ? '、编辑' : ''}词条。`,
        editable ? h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'book-new', disabled: state.busy || Boolean(draft), onclick: openBookNew, text: '+ 新建世界书',
        }) : null),
      draft ? bookNewForm(draft) : null,
      books.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '世界书库' }, books.map((b, i) => shelfItem('lorebook', b, i,
          `${b.entryCount ?? 0} 条词条`, using.has(b.id))))
        : draft ? null : h('p', { class: 'ts-hint', text: `世界书库还是空的。${editable ? '新建或' : ''}导入之后，就能在「本故事」里挂上。` }));
  }

  function bookNewForm(draft) {
    const id = `ts-book-new-${uid}`;
    return slip({
      label: '新建世界书', title: null,
      kids: fieldRow('名称', id, h('input', {
        id, class: 'ts-field', value: draft.name, maxlength: '120', autocomplete: 'off', placeholder: '例如：王都风物志',
        'data-focus': 'book-new-name',
        oninput: (event) => { draft.name = event.target.value; },
        onkeydown: (event) => { if (event.key === 'Enter') createBook(); },
      }), '先建一本空书，再逐条添加词条。'),
      cancel: cancelBookNew, save: createBook, saveText: '创建', saveFocus: 'book-new-save', cancelFocus: 'book-new-cancel',
    });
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
        boundCards(persona.id),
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

  // The regex form. Places beyond 玩家输入 and AI 输出 that a rule already had are kept as they are.
  function regexFormView(form) {
    const v = form.values;
    const id = (key) => `ts-rf-${uid}-${key}`;
    const status = h('span', { class: 'ts-size is-over', 'aria-live': 'polite' });
    const check = () => { status.textContent = v.findRegex.trim() ? regexProblem(v.findRegex) : ''; };
    const extra = form.keep.extra.map((p) => REGEX_PLACES.get(p)).filter(Boolean);
    check();
    return slip({
      label: form.id ? '编辑正则' : '新建正则',
      title: form.id ? `编辑「${form.base.scriptName || '未命名正则'}」` : '新建正则',
      kids: [
        fieldRow('规则名称', id('name'), h('input', {
          id: id('name'), class: 'ts-field', value: v.scriptName, maxlength: '120', autocomplete: 'off', 'data-focus': 'rf-name',
          placeholder: '例如：隐藏状态栏', oninput: (event) => { v.scriptName = event.target.value; },
        })),
        fieldRow('查找正则', id('find'), h('input', {
          id: id('find'), class: 'ts-field ts-code', value: v.findRegex, autocomplete: 'off', spellcheck: 'false', 'data-focus': 'rf-find',
          placeholder: '/<status>[\\s\\S]*?<\\/status>/g', oninput: (event) => { v.findRegex = event.target.value; check(); },
        }), '可以写成 /正则/标志，标志可用 g i m s u y d；也可以只写正则本身。'),
        fieldRow('替换为', id('replace'), h('textarea', {
          id: id('replace'), class: 'ts-field ts-code', rows: '3', value: v.replaceString, spellcheck: 'false', 'data-focus': 'rf-replace',
          placeholder: '留空表示删掉匹配到的内容', oninput: (event) => { v.replaceString = event.target.value; },
        }), '用 $1、$2 引用分组，{{match}} 代表整段匹配。'),
        h('div', { class: 'ts-entries', role: 'group', 'aria-label': '作用位置' },
          toggleRow({ focus: 'rf-user', checked: v.user, title: REGEX_PLACES.get(1), meta: '玩家写下的行动。', onchange: (on) => { v.user = on; } }),
          toggleRow({ focus: 'rf-ai', checked: v.ai, title: REGEX_PLACES.get(2), meta: '写手写出的正文。', onchange: (on) => { v.ai = on; } })),
        extra.length ? h('p', { class: 'ts-hint', text: `这条规则原本还作用于${extra.join('、')}，保存后保持不变。` }) : null,
        fieldRow('作用域', id('scope'), choice(id('scope'), 'rf-scope', REGEX_SCOPES, v.scope, (value) => { v.scope = value; })),
        h('div', { class: 'ts-slip-grid' },
          fieldCell('最小深度', id('min'), numberField(id('min'), 'rf-min', v.minDepth, { min: -1, placeholder: '不限' }, (value) => { v.minDepth = value; })),
          fieldCell('最大深度', id('max'), numberField(id('max'), 'rf-max', v.maxDepth, { min: -1, placeholder: '不限' }, (value) => { v.maxDepth = value; }))),
      ],
      status, cancel: cancelRegexForm, save: saveRegexForm, saveText: '保存规则', saveFocus: 'rf-save', cancelFocus: 'rf-cancel',
    });
  }

  function regexPanel() {
    const scripts = state.lib.regexScripts;
    const editable = stage8Ready();
    const form = state.desk.regexForm;
    const adding = Boolean(form) && !form.id;
    return h('div', { class: 'ts-panel' },
      importBar('regex', '导入正则', `导入 SillyTavern 导出的正则 JSON（${uploadNote('regex')}）。这里的正则对所有故事生效；角色卡自带的正则跟着卡片走。`,
        editable ? h('button', {
          class: 'ts-ghost', type: 'button', 'data-focus': 'regex-new', disabled: state.busy || adding,
          onclick: () => openRegexForm(null), text: '+ 新建正则',
        }) : null),
      adding ? regexFormView(form) : null,
      scripts.length
        ? h('ul', { class: 'ts-shelf', 'aria-label': '全局正则' }, scripts.map((script) => {
          const places = list(script.placement).map((p) => REGEX_PLACES.get(Number(p))).filter(Boolean);
          const editing = Boolean(form) && form.id === script.id;
          const canEdit = typeof script.findRegex === 'string';
          return h('li', { class: `ts-shelf-item${editing ? ' is-open' : ''}` },
            h('div', { class: 'ts-shelf-row' },
              toggleRow({
                focus: `regex-${script.id}`, checked: !script.disabled, title: script.scriptName || '未命名正则',
                tags: [regexScope(script)], meta: places.length ? `作用范围：${places.join('、')}` : '',
                onchange: (on) => toggleRegex(script, on),
              }),
              h('span', { class: 'ts-entry-tools' },
                editable ? h('button', {
                  class: 'ts-btn', type: 'button', 'data-focus': `regex-edit-${script.id}`, disabled: state.busy || editing || !canEdit,
                  title: canEdit ? null : '当前后端没有提供这条正则的原文，暂时不能编辑', 'aria-expanded': String(editing),
                  onclick: () => openRegexForm(script), text: '编辑',
                }) : null,
                h('button', {
                  class: 'ts-btn', type: 'button', 'data-focus': `regex-delete-${script.id}`, disabled: state.busy,
                  onclick: () => askDelete('regex', script.id), text: '删除',
                }))),
            isConfirming('regex', script.id) ? deleteConfirm('regex', script) : null,
            editing ? regexFormView(form) : null);
        }))
        : adding ? null : h('p', { class: 'ts-hint', text: editable ? '还没有全局正则。可以导入，也可以新建一条。' : '还没有全局正则。' }));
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
      tabindex: tab.id === desk.tab ? '0' : '-1', 'data-focus': tabFocus(tab.id),
      onclick: () => switchTab(tab.id), text: tab.name,
    })));
    revealTab();
    deskBody.setAttribute('aria-labelledby', `ts-tab-${uid}-${desk.tab}`);
    // A story opened while one of its detail tabs is showing reads that story's details.
    if (desk.tab === 'memory' && state.desk.tdb?.id !== state.story?.id) loadTdb();
    if (desk.tab === 'intel' && state.desk.intel?.id !== state.story?.id) loadIntel();
    const panel = desk.tab === 'cards' ? cardPanel
      : desk.tab === 'story' ? storyPanel(state.story)
      : desk.tab === 'memory' ? memoryPanel(state.story)
        : desk.tab === 'intel' ? intelPanel(state.story)
          : desk.tab === 'reading' ? readingPanel()
          : desk.tab === 'general' ? generalPanel()
          : desk.tab === 'presets' ? presetsPanel()
            : desk.tab === 'lorebooks' ? lorebooksPanel()
              : desk.tab === 'personas' ? personasPanel()
                : regexPanel();
    if (deskBody.firstChild !== panel) deskBody.replaceChildren(panel);
    deskBody.scrollTop = deskScrollReset ? 0 : top;
    deskScrollReset = false;
    // A chunked upload shows its progress where its result will be reported.
    const notice = desk.notice;
    const progress = uploadLine('desk');
    deskStatus.hidden = !notice && !progress;
    if (progress) deskStatus.replaceChildren(progress);
    else if (notice) deskStatus.replaceChildren(h('p', { class: `ts-notice is-${notice.tone}`, text: notice.text }));
    else deskStatus.replaceChildren();
  }

  // The tabs do not fit a 360px sidebar: the strip scrolls sideways, keeps the chosen tab in
  // view, and fades whichever edge has more tabs beyond it.
  function revealTab() {
    const tab = deskTabs.querySelector('[aria-selected="true"]');
    if (tab) {
      const start = tab.offsetLeft - 16;
      const end = tab.offsetLeft + tab.offsetWidth + 16;
      if (start < deskTabs.scrollLeft) deskTabs.scrollLeft = Math.max(0, start);
      else if (end > deskTabs.scrollLeft + deskTabs.clientWidth) deskTabs.scrollLeft = end - deskTabs.clientWidth;
    }
    markTabEdges();
  }

  function markTabEdges() {
    const max = deskTabs.scrollWidth - deskTabs.clientWidth;
    const before = deskTabs.scrollLeft > 2;
    const after = deskTabs.scrollLeft < max - 2;
    const fade = before && after ? 'both' : before ? 'start' : after ? 'end' : '';
    if ((deskTabs.dataset.fade ?? '') !== fade) deskTabs.dataset.fade = fade;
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
    const wasAtBottom = atReaderEnd();
    const nextBody = bodySignature();
    const anchor = !wasAtBottom && !pendingScroll && bodyKey !== nextBody ? visibleFloor() : null;
    const previousTop = scroller.scrollTop;
    renderHeader();
    const rebuilt = renderBody(nextBody);
    syncAssistant();
    syncBridges(rebuilt);
    renderDock();
    renderSheet();
    renderDesk();
    const overlay = Boolean(state.preview) || state.desk.open;
    for (const region of [header, scroller, helperPanel, dock]) region.inert = overlay;
    placeScroll(rebuilt, wasAtBottom, previousTop, anchor);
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
    const job = jobOf(state.story);
    context?.setTitle?.(pending
      ? isAsking(pending) ? '酒馆书房（等待确认）'
        : viaDirector(pending) && pending.stage !== 'writing' ? '酒馆书房（派发中）'
          : isRedraft(pending) ? '酒馆书房（重抽中）' : '酒馆书房（执笔中）'
      : draftOf(state.story) ? '酒馆书房（草稿待处理）'
        : job ? isAsking(job) ? '酒馆书房（等待确认）' : '酒馆书房（后台整理中）' : null);
  }

  // ---------- lifecycle

  function dispose() {
    if (disposed) return;
    savePosition();
    win.removeEventListener('pagehide', savePosition);
    resetDeferredPlates();
    disposed = true;
    cancelCards();
    covers.clear();
    win.clearTimeout(pollTimer);
    win.clearTimeout(copyTimer);
    win.clearTimeout(libTimer);
    win.clearTimeout(bgTimer);
    win.clearTimeout(upkeepTimer);
    win.clearTimeout(followTimer);
    win.clearTimeout(fillTimer);
    state.autoSend = null;
    themeObserver.disconnect();
    dockObserver?.disconnect();
    setImmersive(false);
    doc.removeEventListener('fullscreenchange', onFullscreenChange);
    doc.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    if (nativeFull()) void (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.())?.catch?.(() => {});
    schemeQuery?.removeEventListener?.('change', syncInk);
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('focus', onReturn);
    win.removeEventListener('message', onSandboxMessage);
    root.removeEventListener('pointerenter', onReturn);
    sandboxFrames.clear();
    bridgeFrames.clear();
    helperGens.clear();
    context?.setTitle?.(null);
    stopAssistant();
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
