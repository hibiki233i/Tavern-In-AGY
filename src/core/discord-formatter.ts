import {
  extractThinkingBlocks,
  extractTurnOptions,
  formatImTurnOutput,
  splitImMessageChunks,
  stripCustomXmlTags,
  stripHtmlWidgetsFromText,
  type ExtractedTurnOption,
} from './im-formatter.js';
import {
  buildMvuStatusSections,
  formatMvuScalar,
  formatMvuSectionsAsMarkdown,
  type MvuStatusSection,
} from './mvu-status-formatter.js';
import {
  createDefaultImBridgeConfig,
  createDefaultImOutputFormat,
  type ImDiscordConfig,
  type ImDiscordDisplayStyle,
  type ImOutputFormatConfig,
  type LiveCharacterState,
  type StoryTurn,
} from './types.js';

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  thumbnail?: { url: string };
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 1 | 2 | 3 | 4;
  label: string;
  custom_id: string;
}

export interface DiscordActionRow {
  type: 1;
  components: DiscordButtonComponent[];
}

export interface DiscordAttachment {
  filename: string;
  bytes: Buffer;
  mimeType: string;
}

export interface DiscordOutboundPayload {
  content?: string;
  embeds?: DiscordEmbed[];
  components?: DiscordActionRow[];
  attachment?: DiscordAttachment;
}

export interface BuildDiscordTurnInput {
  turn: Pick<
    StoryTurn,
    | 'turnId'
    | 'index'
    | 'userMessage'
    | 'narrative'
    | 'displayNarrative'
    | 'thought'
    | 'memorySummary'
    | 'statsSnapshot'
    | 'statData'
    | 'options'
    | 'createdAt'
  >;
  charName?: string;
  userName?: string;
  avatarDataUrl?: string;
  format?: Partial<ImOutputFormatConfig>;
  discord?: Partial<ImDiscordConfig>;
}

const DEFAULT_EMBED_COLOR = 0xc9a26b;
const STATUS_EMBED_COLOR = 0x5b7c99;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MAX_EMBED_FIELDS = 22;
const MAX_EMBED_CHARS = 5200;
const MAX_EMBED_UTF8_BYTES = 6400;

function truncateLabel(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

function truncateMultiline(text: string, maxLen: number): string {
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function decodeAvatarDataUrl(dataUrl?: string): DiscordAttachment | undefined {
  if (!dataUrl || typeof dataUrl !== 'string') return undefined;
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return undefined;
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const ext = mimeType.split('/')[1] === 'jpeg' ? 'jpg' : mimeType.split('/')[1];
  try {
    const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (bytes.length === 0 || bytes.length > MAX_AVATAR_BYTES) return undefined;
    return {
      filename: `avatar.${ext}`,
      bytes,
      mimeType,
    };
  } catch {
    return undefined;
  }
}

/**
 * Formats story prose for Discord Markdown while strictly preserving fenced code blocks.
 * When `quoteDialogue` is enabled, standalone dialogue paragraphs (「...」/『...』/“...”)
 * are prefixed with `> ` for clear novel-style visual hierarchy.
 */
export function formatProseForDiscord(text: string, opts: { quoteDialogue?: boolean } = {}): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized || !opts.quoteDialogue) return normalized;

  const lines = normalized.split('\n');
  let inFence = false;
  const out: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence || !trimmed || trimmed.startsWith('>') || trimmed.startsWith('#') || trimmed.startsWith('||')) {
      out.push(line);
      continue;
    }
    const isDialogue =
      (trimmed.startsWith('「') && trimmed.endsWith('」')) ||
      (trimmed.startsWith('『') && trimmed.endsWith('』')) ||
      (trimmed.startsWith('“') && trimmed.endsWith('”'));
    out.push(isDialogue ? `> ${trimmed}` : line);
  }
  return out.join('\n');
}

export function formatThinkingAsDiscordSpoiler(thinkingBlocks: string[], maxChars = 1200): string {
  const joined = thinkingBlocks.map((b) => b.trim()).filter(Boolean).join('\n\n');
  if (!joined) return '';
  const clipped =
    joined.length > maxChars
      ? `${joined.slice(0, maxChars).trim()}…（点击下方「💭 思考过程」查看完整内容）`
      : joined;
  // Discord spoiler `||...||` cannot span across blank lines reliably in all clients,
  // so wrap each non-empty paragraph individually while escaping any literal `||`.
  const wrapped = clipped
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `||${line.replace(/\|\|/g, '｜|')}||`)
    .join('\n');
  return `**💭 思考过程（点击展开）**\n${wrapped}`;
}

export function buildDiscordStatsFields(turn: BuildDiscordTurnInput['turn']): DiscordEmbedField[] {
  const statsLines = buildMarkdownStatsLines(turn);
  if (!statsLines) return [];
  return [
    {
      name: '📊 当前状态',
      value: truncateMultiline(statsLines, 1020),
      inline: false,
    },
  ];
}

export function buildDiscordTurnComponents(params: {
  turn: BuildDiscordTurnInput['turn'];
  options?: ExtractedTurnOption[];
  includeOptions: boolean;
  hasThinking: boolean;
}): DiscordActionRow[] {
  const { turn, includeOptions, hasThinking } = params;
  const resolvedOptions = params.options ?? extractTurnOptions(turn);
  const rows: DiscordActionRow[] = [];

  if (includeOptions && resolvedOptions.length > 0) {
    const optionButtons: DiscordButtonComponent[] = resolvedOptions.slice(0, 5).map((opt, idx) => {
      // Keep button label concise so 5 buttons stay crisp on both desktop & mobile,
      // while the full option description is displayed cleanly in the message right above.
      const shortTitle =
        opt.label && !/^选项\s*\d+$/i.test(opt.label)
          ? opt.label.replace(/^\d+[.、)\s]+/, '').trim()
          : opt.text;
      return {
        type: 2,
        style: 1,
        label: truncateLabel(`${idx + 1}. ${shortTitle}`, 24),
        custom_id: `tavern:opt:${turn.turnId}:${idx}`,
      };
    });
    if (optionButtons.length > 0) {
      rows.push({ type: 1, components: optionButtons });
    }
  }

  const utilityButtons: DiscordButtonComponent[] = [
    {
      type: 2,
      style: 2,
      label: '📊 MVU 状态',
      custom_id: `tavern:mvu:${turn.turnId}`,
    },
  ];
  if (hasThinking) {
    utilityButtons.push({
      type: 2,
      style: 2,
      label: '💭 思考过程',
      custom_id: `tavern:think:${turn.turnId}`,
    });
  }
  utilityButtons.push({
    type: 2,
    style: 4,
    label: '↻ 撤回本楼',
    custom_id: `tavern:rollback:${turn.turnId}`,
  });
  rows.push({ type: 1, components: utilityButtons });

  return rows;
}

function buildMarkdownStatsLines(turn: BuildDiscordTurnInput['turn']): string {
  const s = turn.statsSnapshot;
  if (!s) return '';
  const lines: string[] = [];
  if (s.timeOfDay?.trim()) lines.push(`- **时辰**：${s.timeOfDay.trim()}`);
  if (s.location?.trim()) lines.push(`- **地点**：${s.location.trim()}`);
  if (s.mood?.trim()) lines.push(`- **情绪**：${s.mood.trim()}`);
  if (typeof s.affection === 'number' && Number.isFinite(s.affection)) {
    lines.push(`- **好感**：${s.affection}`);
  }
  if (s.outfit?.trim()) lines.push(`- **衣着**：${s.outfit.trim()}`);
  return lines.join('\n');
}

function buildMarkdownStatsSection(turn: BuildDiscordTurnInput['turn']): string {
  const lines = buildMarkdownStatsLines(turn);
  return lines ? `**📊 当前状态**\n${lines}` : '';
}

function buildMarkdownOptionLineArray(options: ExtractedTurnOption[]): string[] {
  return options.slice(0, 5).map((opt, idx) => {
    const cleanLabel = opt.label.replace(/^\d+[.、)\s]+/, '').trim();
    if (cleanLabel && !/^选项\s*\d+$/i.test(cleanLabel) && cleanLabel !== opt.text) {
      return `${idx + 1}. **${cleanLabel}**：${opt.text}`;
    }
    return `${idx + 1}. ${opt.text}`;
  });
}

function buildMarkdownOptionsSection(options: ExtractedTurnOption[]): string {
  const lines = buildMarkdownOptionLineArray(options);
  return lines.length > 0 ? `**🧭 可选行动**\n${lines.join('\n')}` : '';
}

function buildDiscordOptionsFields(options: ExtractedTurnOption[]): DiscordEmbedField[] {
  const lines = buildMarkdownOptionLineArray(options);
  if (lines.length === 0) return [];
  const fields: DiscordEmbedField[] = [];
  let buf = '';
  for (const line of lines) {
    const candidate = buf ? `${buf}\n${line}` : line;
    if (candidate.length > 1020 && buf) {
      fields.push({
        name: fields.length === 0 ? '🧭 可选行动' : '\u200b',
        value: truncateMultiline(buf, 1020),
        inline: false,
      });
      buf = line;
    } else {
      buf = candidate;
    }
  }
  if (buf) {
    fields.push({
      name: fields.length === 0 ? '🧭 可选行动' : '\u200b',
      value: truncateMultiline(buf, 1020),
      inline: false,
    });
  }
  return fields;
}

export function resolveDiscordDisplayStyle(discord?: Partial<ImDiscordConfig>): ImDiscordDisplayStyle {
  if (discord?.displayStyle === 'prose' || discord?.displayStyle === 'embed' || discord?.displayStyle === 'plain') {
    return discord.displayStyle;
  }
  if (discord?.useEmbeds === true) return 'embed';
  if (discord?.useEmbeds === false) return 'plain';
  return 'prose';
}

export function extractAllThinkingFromTurn(turn: BuildDiscordTurnInput['turn']): string[] {
  const rawSource = (turn.displayNarrative ?? turn.narrative ?? '').trim();
  const { thinking } = extractThinkingBlocks(rawSource);
  return [...(turn.thought?.trim() ? [turn.thought.trim()] : []), ...thinking].filter(Boolean);
}

export function buildDiscordTurnPayloads(input: BuildDiscordTurnInput): DiscordOutboundPayload[] {
  const fmt: ImOutputFormatConfig = { ...createDefaultImOutputFormat(), ...(input.format ?? {}) };
  const dcDefaults = createDefaultImBridgeConfig().discord;
  const dc: ImDiscordConfig = { ...dcDefaults, ...(input.discord ?? {}) };
  const style = resolveDiscordDisplayStyle(input.discord ?? dc);
  const { turn, charName } = input;

  const allThinking = extractAllThinkingFromTurn(turn);
  const extractedOptions = extractTurnOptions(turn);
  const components = dc.enableButtons
    ? buildDiscordTurnComponents({
        turn,
        options: extractedOptions,
        includeOptions: fmt.includeOptions,
        hasThinking: allThinking.length > 0,
      })
    : undefined;

  // Classic plain-text mode
  if (style === 'plain') {
    const formatted = formatImTurnOutput({
      turn,
      charName,
      userName: input.userName,
      format: { ...fmt, maxChunkChars: Math.min(1950, fmt.maxChunkChars) },
    });
    return formatted.chunks.map((chunk, idx) => ({
      content: chunk,
      ...(components && idx === formatted.chunks.length - 1 ? { components } : {}),
    }));
  }

  // Extract clean/raw/summary story body (shared by 'prose' and 'embed')
  const rawSource = (turn.displayNarrative ?? turn.narrative ?? '').trim();
  const narrativeSource = (turn.narrative ?? turn.displayNarrative ?? '').trim();
  const { stripped: withoutThinking } = extractThinkingBlocks(
    fmt.mode === 'raw' ? rawSource : narrativeSource,
  );

  const bodyParts: string[] = [];

  if (fmt.mode === 'raw') {
    if (fmt.includeThinking && turn.thought?.trim() && !rawSource.includes(turn.thought.trim())) {
      bodyParts.push(
        dc.spoilerThinking
          ? formatThinkingAsDiscordSpoiler([turn.thought.trim()])
          : `**💭 思考过程**\n${turn.thought.trim()}`,
      );
    }
    if (rawSource) bodyParts.push(rawSource);
  } else if (fmt.mode === 'summary') {
    const summary = turn.memorySummary?.trim();
    if (summary) {
      bodyParts.push(summary);
    } else {
      let fallback = withoutThinking;
      if (fmt.stripHtmlWidgets) fallback = stripHtmlWidgetsFromText(fallback);
      if (fmt.stripCustomTags) fallback = stripCustomXmlTags(fallback);
      bodyParts.push(fallback.length > 400 ? `${fallback.slice(0, 400).trim()}…` : fallback);
    }
  } else {
    if (fmt.includeThinking && allThinking.length > 0) {
      bodyParts.push(
        dc.spoilerThinking
          ? formatThinkingAsDiscordSpoiler(allThinking)
          : `**💭 思考过程**\n${allThinking.join('\n\n')}`,
      );
    }
    let cleanBody = withoutThinking;
    if (fmt.stripHtmlWidgets) cleanBody = stripHtmlWidgetsFromText(cleanBody);
    if (fmt.stripCustomTags) cleanBody = stripCustomXmlTags(cleanBody);
    if (!cleanBody && withoutThinking) cleanBody = withoutThinking;
    if (cleanBody) {
      bodyParts.push(formatProseForDiscord(cleanBody, { quoteDialogue: dc.quoteDialogue }));
    }
  }

  const combinedBody = bodyParts.filter(Boolean).join('\n\n').trim();
  if (!combinedBody) return [];

  const who = charName?.trim() || '角色';
  const useMvuStats = fmt.includeStats && fmt.statsDetail !== 'basic';
  const mvuSections = useMvuStats
    ? buildMvuStatusSections(turn.statData, {
        userName: input.userName,
        charName,
        useCodeTicks: true,
      })
    : [];

  // Full-width large-font Markdown prose mode (default — 100% chat width + 16px native Discord font + buttons)
  if (style === 'prose') {
    const sections: string[] = [];
    if (fmt.includeHeader) {
      sections.push(`### ✦ ${who} · 第 #${turn.index} 楼`);
    }
    sections.push(combinedBody);

    const tailBlocks: string[] = [];
    if (fmt.includeStats) {
      if (mvuSections.length > 0) {
        tailBlocks.push(formatMvuSectionsAsMarkdown(mvuSections, { heading: '### 📊 实时状态' }));
      } else {
        const statsBlock = buildMarkdownStatsSection(turn);
        if (statsBlock) tailBlocks.push(statsBlock);
      }
    }
    if (fmt.includeSummary && fmt.mode !== 'summary' && turn.memorySummary?.trim()) {
      tailBlocks.push(`-# 📝 摘要：${turn.memorySummary.trim()}`);
    }
    if (fmt.includeOptions && extractedOptions.length > 0) {
      tailBlocks.push(buildMarkdownOptionsSection(extractedOptions));
    }

    const fullText = [...sections, ...tailBlocks].filter(Boolean).join('\n\n');
    const chunks = splitImMessageChunks(fullText, Math.min(1950, fmt.maxChunkChars));
    return chunks.map((chunk, idx) => ({
      content: chunk,
      ...(components && idx === chunks.length - 1 ? { components } : {}),
    }));
  }

  // Embed card mode (compact card with left accent bar + avatar thumbnail)
  const pageLimit = Math.min(3800, Math.max(500, fmt.maxChunkChars));
  const pages = splitImMessageChunks(combinedBody, pageLimit, 6800);
  if (pages.length === 0) return [];

  const accentColor = dc.embedColor ?? DEFAULT_EMBED_COLOR;
  const avatar = dc.attachAvatar ? decodeAvatarDataUrl(input.avatarDataUrl) : undefined;
  const optionsFields =
    fmt.includeOptions && extractedOptions.length > 0
      ? buildDiscordOptionsFields(extractedOptions)
      : [];

  const summaryFooterParts: string[] = [];
  if (fmt.includeSummary && fmt.mode !== 'summary' && turn.memorySummary?.trim()) {
    summaryFooterParts.push(`📝 ${truncateLabel(turn.memorySummary.trim(), 280)}`);
  }
  summaryFooterParts.push('TavernInAGY');
  const finalFooterText = truncateLabel(summaryFooterParts.join(' · '), 2000);

  // When a card provides structured MVU statData (and statsDetail !== 'basic'),
  // send story prose in clean Embed card(s) followed by dedicated structured Status Embed card(s)
  // so large status bars render with clear section headers, inline badges, and zero HTTP 413 risk.
  if (mvuSections.length > 0) {
    const storyPayloads: DiscordOutboundPayload[] = pages.map((pageText, idx) => {
      const isFirst = idx === 0;
      const embed: DiscordEmbed = {
        description: pageText,
        color: accentColor,
      };
      if (isFirst && fmt.includeHeader) {
        embed.title = truncateLabel(`✦ ${who} · 第 #${turn.index} 楼`, 250);
      }
      if (isFirst && avatar) {
        embed.thumbnail = { url: `attachment://${avatar.filename}` };
      }
      return {
        embeds: [embed],
        ...(isFirst && avatar ? { attachment: avatar } : {}),
      };
    });

    const mvuFields = buildDiscordMvuFields(mvuSections);
    const statusFieldGroups = packFieldsIntoEmbedGroups(mvuFields, {
      maxChars: MAX_EMBED_CHARS,
      maxUtf8Bytes: MAX_EMBED_UTF8_BYTES,
      maxFields: MAX_EMBED_FIELDS,
    });

    const statusPayloads: DiscordOutboundPayload[] = statusFieldGroups.map((group, idx) => {
      const embed: DiscordEmbed = {
        ...(idx === 0 ? { title: truncateLabel(`📊 ${who} · 实时状态`, 250) } : {}),
        color: STATUS_EMBED_COLOR,
        fields: group,
      };
      return { embeds: [embed] };
    });

    // Attach optional action list onto the last Status Embed if it fits within Discord's limits;
    // otherwise append a clean dedicated options Embed so nothing is truncated or rejected.
    if (optionsFields.length > 0) {
      const lastStatusEmbed = statusPayloads[statusPayloads.length - 1]?.embeds?.[0];
      if (lastStatusEmbed && canAppendFieldsToEmbed(lastStatusEmbed, optionsFields)) {
        lastStatusEmbed.fields = [...(lastStatusEmbed.fields ?? []), ...optionsFields];
      } else {
        statusPayloads.push({
          embeds: [
            {
              color: accentColor,
              fields: optionsFields,
            },
          ],
        });
      }
    }

    const finalPayload = statusPayloads[statusPayloads.length - 1];
    const finalEmbed = finalPayload.embeds![0];
    finalEmbed.footer = { text: finalFooterText };
    if (turn.createdAt) {
      finalEmbed.timestamp = turn.createdAt;
    }
    if (components) {
      finalPayload.components = components;
    }

    return [...storyPayloads, ...statusPayloads];
  }

  // Basic 5-field statsSnapshot fallback (or stats disabled)
  const statsFields = fmt.includeStats ? buildDiscordStatsFields(turn) : [];

  return pages.map((pageText, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === pages.length - 1;
    const embed: DiscordEmbed = {
      description: pageText,
      color: accentColor,
    };

    if (isFirst && fmt.includeHeader) {
      embed.title = truncateLabel(`✦ ${who} · 第 #${turn.index} 楼`, 250);
    }
    if (isFirst && avatar) {
      embed.thumbnail = { url: `attachment://${avatar.filename}` };
    }

    const fields: DiscordEmbedField[] = [];
    if (isLast && statsFields.length > 0) {
      fields.push(...statsFields);
    }
    if (isLast && optionsFields.length > 0) {
      fields.push(...optionsFields);
    }
    if (fields.length > 0) {
      embed.fields = fields;
    }

    embed.footer = { text: isLast ? finalFooterText : 'TavernInAGY' };

    if (isLast && turn.createdAt) {
      embed.timestamp = turn.createdAt;
    }

    return {
      embeds: [embed],
      ...(isFirst && avatar ? { attachment: avatar } : {}),
      ...(isLast && components ? { components } : {}),
    };
  });
}

function measureFieldsChars(fields: DiscordEmbedField[]): number {
  return fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
}

function measureFieldsUtf8Bytes(fields: DiscordEmbedField[]): number {
  return fields.reduce(
    (sum, f) => sum + Buffer.byteLength(f.name, 'utf8') + Buffer.byteLength(f.value, 'utf8'),
    0,
  );
}

function canAppendFieldsToEmbed(embed: DiscordEmbed, extraFields: DiscordEmbedField[]): boolean {
  const existing = embed.fields ?? [];
  if (existing.length + extraFields.length > 24) return false;
  const totalChars =
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    measureFieldsChars(existing) +
    measureFieldsChars(extraFields) +
    320;
  if (totalChars > MAX_EMBED_CHARS) return false;
  const totalBytes =
    Buffer.byteLength(embed.title ?? '', 'utf8') +
    Buffer.byteLength(embed.description ?? '', 'utf8') +
    measureFieldsUtf8Bytes(existing) +
    measureFieldsUtf8Bytes(extraFields) +
    480;
  return totalBytes <= MAX_EMBED_UTF8_BYTES;
}

export function buildDiscordMvuFields(sections: MvuStatusSection[]): DiscordEmbedField[] {
  const fields: DiscordEmbedField[] = [];
  for (const sec of sections) {
    if (sec.lines.length === 0) continue;
    let buf = '';
    let chunkIdx = 0;
    const pushChunk = (value: string) => {
      fields.push({
        name: chunkIdx === 0 ? truncateLabel(`▸ ${sec.title}`, 250) : '\u200b',
        value: truncateMultiline(value, 1020),
        inline: false,
      });
      chunkIdx += 1;
    };
    for (const rawLine of sec.lines) {
      const line = rawLine.length > 1018 ? `${rawLine.slice(0, 1017)}…` : rawLine;
      const candidate = buf ? `${buf}\n${line}` : line;
      if (candidate.length > 1020 && buf) {
        pushChunk(buf);
        buf = line;
      } else {
        buf = candidate;
      }
    }
    if (buf) pushChunk(buf);
  }
  return fields;
}

function packFieldsIntoEmbedGroups(
  fields: DiscordEmbedField[],
  limits: { maxChars: number; maxUtf8Bytes: number; maxFields: number },
): DiscordEmbedField[][] {
  if (fields.length === 0) return [];
  const groups: DiscordEmbedField[][] = [];
  let cur: DiscordEmbedField[] = [];
  let curChars = 120;
  let curBytes = 200;

  for (const field of fields) {
    const fChars = field.name.length + field.value.length;
    const fBytes = Buffer.byteLength(field.name, 'utf8') + Buffer.byteLength(field.value, 'utf8');
    if (
      cur.length > 0 &&
      (cur.length + 1 > limits.maxFields ||
        curChars + fChars > limits.maxChars ||
        curBytes + fBytes > limits.maxUtf8Bytes)
    ) {
      groups.push(cur);
      cur = [field];
      curChars = 120 + fChars;
      curBytes = 200 + fBytes;
    } else {
      cur.push(field);
      curChars += fChars;
      curBytes += fBytes;
    }
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

export function formatMvuAsBulletList(
  data: Record<string, unknown>,
  depth = 0,
  maxDepth = 4,
): string[] {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('$') || value === undefined) continue;
    if (value === null || typeof value !== 'object') {
      lines.push(`${indent}- **${key}**：${formatMvuScalar(value)}`);
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${indent}- **${key}**：无`);
        continue;
      }
      const allPrimitives = value.every(
        (item) => item === null || (typeof item !== 'object' && typeof item !== 'function'),
      );
      if (allPrimitives) {
        lines.push(`${indent}- **${key}**：${value.map(formatMvuScalar).join('、')}`);
      } else if (depth >= maxDepth) {
        lines.push(`${indent}- **${key}**：${truncateLabel(JSON.stringify(value), 160)}`);
      } else {
        lines.push(`${indent}- **${key}**`);
        for (const item of value) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const subLines = formatMvuAsBulletList(item as Record<string, unknown>, depth + 1, maxDepth);
            lines.push(...subLines);
          } else {
            lines.push(`${indent}  - ${formatMvuScalar(item)}`);
          }
        }
      }
      continue;
    }
    const obj = value as Record<string, unknown>;
    const entries = Object.entries(obj).filter(([k, v]) => !k.startsWith('$') && v !== undefined);
    if (entries.length === 0) {
      lines.push(`${indent}- **${key}**：（空）`);
      continue;
    }
    if (depth >= maxDepth) {
      lines.push(`${indent}- **${key}**：${truncateLabel(JSON.stringify(obj), 160)}`);
      continue;
    }
    lines.push(`${indent}- **${key}**`);
    lines.push(...formatMvuAsBulletList(obj, depth + 1, maxDepth));
  }
  return lines;
}

export function buildDiscordMvuEmbed(params: {
  charName?: string;
  userName?: string;
  turnIndex?: number;
  sessionState: LiveCharacterState;
  statData: Record<string, unknown>;
  embedColor?: number;
}): DiscordEmbed {
  const { charName, userName, turnIndex, sessionState, statData, embedColor } = params;
  const titleSuffix = turnIndex !== undefined ? ` · 第 #${turnIndex} 楼快照` : ' · 当前实时状态';
  const title = truncateLabel(`📊 ${charName?.trim() || '角色'}${titleSuffix}`, 250);

  const mvuSections = buildMvuStatusSections(statData, {
    userName,
    charName,
    useCodeTicks: true,
  });

  if (mvuSections.length > 0) {
    const allFields = buildDiscordMvuFields(mvuSections);
    const groups = packFieldsIntoEmbedGroups(allFields, {
      maxChars: MAX_EMBED_CHARS,
      maxUtf8Bytes: MAX_EMBED_UTF8_BYTES,
      maxFields: 24,
    });
    const fields = groups[0] ?? [];
    const extraNotes: string[] = [];
    if (sessionState.inventory?.length) extraNotes.push(`- **背包**：${sessionState.inventory.join('、')}`);
    if (sessionState.activeGoals?.length) extraNotes.push(`- **目标**：${sessionState.activeGoals.join('；')}`);
    if (groups.length > 1) {
      extraNotes.push(`-# 另有 ${groups.slice(1).reduce((n, g) => n + g.length, 0)} 个分区超出单卡片上限已省略`);
    }
    return {
      title,
      ...(extraNotes.length > 0 ? { description: extraNotes.join('\n') } : {}),
      color: embedColor ?? STATUS_EMBED_COLOR,
      fields,
      footer: { text: 'TavernInAGY · MVU 状态面板' },
    };
  }

  const baseLines: string[] = [];
  if (sessionState.timeOfDay) baseLines.push(`- **时辰**：${sessionState.timeOfDay}`);
  if (sessionState.location) baseLines.push(`- **地点**：${sessionState.location}`);
  if (sessionState.mood) baseLines.push(`- **情绪**：${sessionState.mood}`);
  if (sessionState.affection || baseLines.length > 0) baseLines.push(`- **好感**：${sessionState.affection ?? 0}`);
  if (sessionState.outfit) baseLines.push(`- **衣着**：${sessionState.outfit}`);
  if (sessionState.inventory?.length) baseLines.push(`- **背包**：${sessionState.inventory.join('、')}`);
  if (sessionState.activeGoals?.length) baseLines.push(`- **目标**：${sessionState.activeGoals.join('；')}`);

  let description = baseLines.length > 0 ? baseLines.join('\n') : '- （当前无 MVU 变量与状态记录）';
  if (description.length > 3850) {
    description = `${description.slice(0, 3850).trim()}\n- …（内容过长已截断）`;
  }

  return {
    title,
    description,
    color: embedColor ?? STATUS_EMBED_COLOR,
    footer: { text: 'TavernInAGY · MVU 状态面板' },
  };
}

export function buildDiscordThinkingEmbed(params: {
  charName?: string;
  turnIndex: number;
  thinkingBlocks: string[];
  embedColor?: number;
}): DiscordEmbed {
  const joined = params.thinkingBlocks.join('\n\n').trim() || '（本楼未记录思考块）';
  const clipped = joined.length > 3900 ? `${joined.slice(0, 3900)}…` : joined;
  return {
    title: truncateLabel(`💭 ${params.charName?.trim() || '角色'} · 第 #${params.turnIndex} 楼思考过程`, 250),
    description: clipped,
    color: params.embedColor ?? DEFAULT_EMBED_COLOR,
    footer: { text: 'TavernInAGY · 仅你自己可见' },
  };
}
