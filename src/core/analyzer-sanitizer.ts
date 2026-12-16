/**
 * Clean-room post-filter & fallback writing-constraint reference for periodic character analysis.
 * Applied strictly to analyzer outputs (never story prose), ensuring idempotent cleanup of
 * overused AI cliché phrasing while keeping YAML structure and indentation intact.
 */

export interface SanitizeHit {
  category: string;
  count: number;
}

export interface SanitizeResult {
  text: string;
  removed: SanitizeHit[];
}

const CLICHE_WORD_GROUPS: Array<{ category: string; terms: string[] }> = [
  { category: '审查词', terms: ['共犯'] },
  { category: '模糊词', terms: ['似乎', '几乎', '仿佛', '如同', '宛如', '好像', '近乎'] },
  {
    category: '陈旧比喻',
    terms: [
      '像受惊的小鹿', '投石入湖', '心湖泛起涟漪', '心湖荡漾',
      '像小兽', '像小兔子', '像小猫', '像精灵', '像天使', '像人偶',
      '如春风拂面', '如沐春风',
    ],
  },
  {
    category: '过度微表情',
    terms: [
      '嘴角微微上扬', '嘴角勾起弧度', '眼里闪过光芒', '眼中闪过一丝', '手指无意识颤抖',
      '嘴角上扬', '眼眸微动', '眼波流转', '指尖泛白', '睫毛轻颤', '眸光微闪',
    ],
  },
  { category: '语气声线', terms: ['轻声说道', '低声呢喃', '不容置疑', '斩钉截铁地'] },
  {
    category: '极端程度',
    terms: [
      '从来不曾', '从来不', '从来没',
      '非常', '极其', '彻底', '完全', '绝对', '从不', '总是', '永远',
      '过度', '极度', '万分', '无比', '深深的', '极是', '极为',
    ],
  },
  {
    category: '极端情绪',
    terms: ['歇斯底里', '如临大敌', '生无可恋', '万念俱灰', '崩溃', '绝望', '狂喜', '恐惧', '幼稚地', '痛苦'],
  },
  { category: '极端对比', terms: ['完全相反', '判若两人', '天差地别', '截然不同'] },
  {
    category: '情绪标签',
    terms: [
      '她感到', '她内心', '她觉得', '她心想', '他感到', '他内心', '他觉得', '他心想',
      '涌起', '泛起', '下意识', '无意识', '不由自主',
    ],
  },
  { category: '心理描写', terms: ['大段内心活动', '长篇内心独白', '此子绝非常人', '啊你是我的神'] },
  {
    category: '算账·砝码·金钱意象',
    terms: [
      '打算盘', '小算盘', '一笔账', '这笔账', '情感账本', '心理账户', '情感账户', '信任账户',
      '算账', '计算', '盘算', '算盘', '账本', '心账', '清算', '核算', '结算', '核账', '对账',
      '砝码', '天平', '筹码', '加码', '秤砣', '秤杆', '法码',
      '回报率', '情感成本', '信任成本', '关系成本',
      '成本', '收益', '利息', '利润', '估值', '定价', '抵押', '赤字', '回本', '亏本', '账单', '交易', '买卖',
    ],
  },
];

const CLICHE_PATTERNS: Array<{ category: string; pattern: RegExp }> = [
  { category: '语气声线', pattern: /带着[^，。！？\n]{0,8}口吻/g },
  { category: '语气声线', pattern: /用[^，。！？\n]{0,8}语气/g },
  { category: '语气声线', pattern: /充满[^，。！？\n]{0,8}味道/g },
  { category: '语气声线', pattern: /声音透着[^，。！？\n]{0,8}/g },
  {
    category: '情绪标签',
    pattern: /(?:心中|心里|心底|心头|眼底|眼里|眼中|胸口|胸间)(?:闪过|掠过|升起|泛起|涌起|浮起)/g,
  },
];

const CONTRAST_TAIL_RULES: Array<{ pattern: RegExp; replace: string }> = [
  { pattern: /不是[^，。！？\n]{1,24}，而是([^，。！？\n]{1,40})/g, replace: '$1' },
  { pattern: /不是[^，。！？\n]{1,24}而是([^，。！？\n]{1,40})/g, replace: '$1' },
  { pattern: /不是[^，。！？\n]{1,24}，是([^，。！？\n]{1,40})/g, replace: '是$1' },
  { pattern: /与其说[^，。！？\n]{1,24}，不如说([^，。！？\n]{1,40})/g, replace: '$1' },
  { pattern: /与其说[^，。！？\n]{1,24}不如说([^，。！？\n]{1,40})/g, replace: '$1' },
  { pattern: /并非[^，。！？\n]{1,24}，?只是([^，。！？\n]{1,40})/g, replace: '$1' },
  { pattern: /不是[^，。！？\n]{1,24}，?倒是([^，。！？\n]{1,40})/g, replace: '$1' },
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED_WORD_GROUPS = CLICHE_WORD_GROUPS.map((group) => ({
  category: group.category,
  regex: new RegExp(
    [...group.terms].sort((a, b) => b.length - a.length).map(escapeRegex).join('|'),
    'g',
  ),
}));

export function sanitizeAnalyzerOutput(text: string): SanitizeResult {
  const src = String(text ?? '');
  if (!src.trim()) return { text: src, removed: [] };

  let out = src;
  const counts = new Map<string, number>();
  const addCount = (category: string, n: number) => {
    if (n > 0) counts.set(category, (counts.get(category) ?? 0) + n);
  };

  for (const group of COMPILED_WORD_GROUPS) {
    const matches = out.match(group.regex);
    if (matches && matches.length > 0) {
      addCount(group.category, matches.length);
      out = out.replace(group.regex, '');
    }
  }

  for (const rule of CLICHE_PATTERNS) {
    const matches = out.match(rule.pattern);
    if (matches && matches.length > 0) {
      addCount(rule.category, matches.length);
      out = out.replace(rule.pattern, '');
    }
  }

  for (const rule of CONTRAST_TAIL_RULES) {
    const matches = out.match(rule.pattern);
    if (matches && matches.length > 0) {
      addCount('否定转折', matches.length);
      out = out.replace(rule.pattern, rule.replace);
    }
  }

  if (counts.size > 0) {
    out = out
      .replace(/([，。！？、；：])\1+/g, '$1')
      .replace(/^([ \t]*)[，、。！？；：]+/gm, '$1');
  }

  const removed: SanitizeHit[] = Array.from(counts.entries()).map(([category, count]) => ({
    category,
    count,
  }));
  return { text: out, removed };
}

export function formatSanitizeSummary(removed: SanitizeHit[]): string {
  return removed.map((r) => `${r.category}×${r.count}`).join(', ');
}

/**
 * Clean-room fallback writing-constraint guide used only when a task references
 * `constraintLibrary` and the active character/chat lorebook does not define its own `约束库` entry.
 */
export const FALLBACK_CONSTRAINT_GUIDELINE = [
  '[分析写作约束基线]',
  '1. 事实取材：仅依据本次增量正文与既有档案更新，无新进展则保守维持上次状态，禁止凭空跳级或杜撰未发生事件。',
  '2. 具体可观察：用具体行为、言语与细节替代抽象标签、极端程度副词（非常/极其/彻底/永远/绝对）与空洞微表情。',
  '3. 禁用比喻与算账意象：避免陈旧动物比喻、否定转折句式（不是…而是…）以及把情感/关系写成算账、天平、砝码、成本、交易等金钱隐喻。',
  '4. 保持结构清晰：严格遵守当前任务要求的输出格式与字数限制，避免多余开场白或解释。',
].join('\n');
