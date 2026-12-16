import { cleanAnalyzerBodyText, extractAnalyzerBodyContent } from './analyzer-engine.js';
import { stripThinkingBlocks } from './table-db-engine.js';
import type { PlotPlannerConfig } from './table-db-types.js';
import type { CharacterCard, LiveCharacterState, Lorebook, StoryTurn } from './types.js';

export interface PlotPlannerPromptBundle {
  systemPrompt: string;
  userPrompt: string;
}

export interface ParsedPlotPlanOutput {
  planText: string;
  recalledCodes: string[];
}

const CHRONICLE_CODE_RE = /\bAM\d{4}\b/gi;

export function extractRecalledChronicleCodes(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();

  // Prefer explicit <recall>...</recall> block when present, else scan full output
  const recallMatch = text.match(/<\s*recall\b[^>]*>([\s\S]*?)<\/\s*recall\s*>/i);
  const scanTarget = recallMatch ? recallMatch[1] : text;
  for (const m of scanTarget.matchAll(CHRONICLE_CODE_RE)) {
    found.add(m[0].toUpperCase());
  }
  return Array.from(found);
}

export function parsePlotPlanOutput(
  rawText: string,
  enableChronicleRecall = true,
): ParsedPlotPlanOutput {
  const cleaned = stripThinkingBlocks(rawText);
  if (!cleaned) return { planText: '', recalledCodes: [] };

  const recalledCodes = enableChronicleRecall ? extractRecalledChronicleCodes(cleaned) : [];

  // Extract <plot>...</plot> when present; strip <recall> wrapper from final directive text
  const plotMatch = cleaned.match(/<\s*plot\b[^>]*>([\s\S]*?)<\/\s*plot\s*>/i);
  let planText = plotMatch ? plotMatch[1].trim() : cleaned;
  planText = planText.replace(/<\s*recall\b[^>]*>[\s\S]*?<\/\s*recall\s*>/gi, '').trim();

  return { planText, recalledCodes };
}

export function buildPlotPlannerPrompt(params: {
  config: PlotPlannerConfig;
  userInput: string;
  card: CharacterCard | null;
  userName: string;
  turns: ReadonlyArray<StoryTurn>;
  liveState?: LiveCharacterState;
  tableDbOverview?: string;
  hasChronicleCodes?: boolean;
  rubyArchiveLorebook?: Lorebook | null;
}): PlotPlannerPromptBundle {
  const {
    config,
    userInput,
    card,
    userName,
    turns,
    liveState,
    tableDbOverview,
    hasChronicleCodes,
    rubyArchiveLorebook,
  } = params;

  const charName = card?.name || '角色';
  const defaultSystem = [
    '你是互动小说前置剧情规划导演（QRF Plot Planner）。你的职责是在正文写手落笔之前，先结合当前状态、近期剧情与本轮玩家行动，拟定一份简洁、高信息密度的本轮剧情推进提纲。',
    '输出规范：',
    '1. 将本轮推进提纲完整包裹在 `<plot>...</plot>` 标签内（建议 180-450 字），包含：',
    '   - 本轮场景承接与即时反应（承接玩家输入，不越权替玩家做新决定）',
    '   - 关键角色情绪/潜台词与互动张力点',
    '   - 场景细节、节奏推进方向与可自然带出的伏笔/线索',
    '   - 需严格避免的 OOC 或设定冲突点',
    hasChronicleCodes && config.enableChronicleRecall
      ? '2. 如本轮剧情需要回溯【纪要索引】中某几条较早的完整历史细节，请额外输出 `<recall>AM0001, AM0003</recall>`（仅列出确有必要回溯的 1-4 个编码；无需回溯则不要输出 `<recall>`）。'
      : '2. 不要输出正文小说段落，不要替写手写对话全文，仅输出结构化导演提纲。',
  ].join('\n');

  const systemPrompt = config.customPrompt.trim() || defaultSystem;

  const recentSlice = turns.slice(-config.contextTurns);
  const recentLines: string[] = [];
  for (const t of recentSlice) {
    const parts: string[] = [];
    if (t.userMessage?.trim()) {
      parts.push(`【${userName || 'User'}】${cleanAnalyzerBodyText(t.userMessage)}`);
    }
    const ai = cleanAnalyzerBodyText(extractAnalyzerBodyContent(t.narrative || ''));
    if (ai) {
      parts.push(`【${charName}】${ai.slice(0, 1200)}`);
    }
    if (parts.length > 0) {
      recentLines.push(`--- Turn #${t.index} ---\n${parts.join('\n')}`);
    }
  }

  const userParts: string[] = [];
  if (card) {
    const cardBrief = [
      `角色名: ${card.name}`,
      card.scenario ? `当前情景: ${card.scenario.slice(0, 600)}` : '',
      card.personality ? `核心性格: ${card.personality.slice(0, 500)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    if (cardBrief) userParts.push(`【角色基础信息】\n${cardBrief}`);
  }

  if (liveState) {
    const stLines = [
      liveState.timeOfDay ? `时间: ${liveState.timeOfDay}` : '',
      liveState.location ? `地点: ${liveState.location}` : '',
      liveState.mood ? `情绪: ${liveState.mood}` : '',
      liveState.outfit ? `着装: ${liveState.outfit}` : '',
      liveState.activeGoals?.length ? `目标: ${liveState.activeGoals.join('；')}` : '',
    ].filter(Boolean);
    if (stLines.length > 0) {
      userParts.push(`【实时状态】\n${stLines.join(' | ')}`);
    }
  }

  if (tableDbOverview && config.includeTableDbContext) {
    userParts.push(`【结构化记忆数据库视图】\n${tableDbOverview}`);
  }

  if (rubyArchiveLorebook && rubyArchiveLorebook.entries.length > 0) {
    const archiveLines = rubyArchiveLorebook.entries
      .filter((e) => e.enabled && e.content.trim())
      .slice(0, 8)
      .map((e) => `### ${e.comment}\n${e.content.slice(0, 800)}`);
    if (archiveLines.length > 0) {
      userParts.push(`【动态角色/剧情档案】\n${archiveLines.join('\n\n')}`);
    }
  }

  if (recentLines.length > 0) {
    userParts.push(`【近期剧情（最近 ${recentLines.length} 轮）】\n${recentLines.join('\n\n')}`);
  }

  userParts.push(`【本轮玩家输入】\n${userInput}`);
  userParts.push('请输出本轮 `<plot>...</plot>` 推进提纲（及必要时的 `<recall>...</recall>`）：');

  return {
    systemPrompt,
    userPrompt: userParts.join('\n\n'),
  };
}
