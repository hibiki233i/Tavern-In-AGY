import {
  buildDiscordMvuEmbed,
  buildDiscordThinkingEmbed,
  extractAllThinkingFromTurn,
  resolveDiscordDisplayStyle,
  type DiscordEmbed,
} from '../core/discord-formatter.js';
import { extractTurnOptions } from '../core/im-formatter.js';
import { readableMvuData } from '../core/mvu-data.js';
import { buildMvuStatusSections, formatMvuSectionsAsMarkdown } from '../core/mvu-status-formatter.js';
import {
  applyMvuUpdates,
  extractInitVarFromLorebooks,
  extractInitVarFromText,
  mergeInitVarDefaults,
} from '../core/mvu-engine.js';
import type { TavernStorage } from '../core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import {
  createDefaultState,
  resolveImBridgeConfig,
  type ImBridgeConfig,
  type ImQueuedInboundMessage,
  type Lorebook,
  type TavernConfig,
} from '../core/types.js';
import {
  addDiscordReaction,
  respondDiscordInteraction,
  sendDiscordOutboundPayloads,
  sendImTextChunks,
  triggerDiscordTyping,
  type DiscordComponentInteraction,
} from './im-channels.js';
import { dispatchImTurnOutput, enqueueInboundImMessage } from './im-dispatcher.js';

function getActiveStoryKey(config: TavernConfig): string {
  const cardId = config.activeCardId || 'default';
  const slotId = config.activeChatSlots?.[cardId] || 'default';
  return resolveStoryKey(cardId, slotId);
}

function syncSessionAfterStoryChange(storage: TavernStorage, storyLog: StoryLogStore, config: TavernConfig, storyKey: string): void {
  const session = storage.getSession('default');
  const turns = storyLog.readTurns(storyKey);
  const lastTurn = turns[turns.length - 1];
  const lastTurnWithStat = [...turns]
    .reverse()
    .find((t) => t.statData && (t.statDataReplaced || Object.keys(t.statData).length > 0));

  if (lastTurnWithStat?.statData) {
    session.statData = lastTurnWithStat.statData;
  } else if (config.activeCardId) {
    const card = storage.getCard(config.activeCardId);
    if (card) {
      const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
      const activeLorebooks = (config.activeLorebookIds ?? [])
        .map((id) => storage.getLorebook(id))
        .filter((b): b is Lorebook => b !== null);
      const books = [...(card.embeddedLorebook ? [card.embeddedLorebook] : []), ...activeLorebooks];
      const fromBooks = extractInitVarFromLorebooks(books, config.userName || 'User', card.name);
      const greetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
      const selectedGreeting = greetings[Math.max(0, Math.min(greetings.length - 1, greetingIdx))] ?? '';
      const fromGreeting = selectedGreeting
        ? extractInitVarFromText(selectedGreeting, config.userName || 'User', card.name)
        : null;
      const base =
        fromBooks && fromGreeting
          ? mergeInitVarDefaults(fromBooks, fromGreeting)
          : (fromBooks ?? fromGreeting ?? {});
      session.statData =
        selectedGreeting && /<update(?:variable)?>/i.test(selectedGreeting)
          ? applyMvuUpdates(base, selectedGreeting, { userName: config.userName || 'User', charName: card.name }).statData
          : base;
    } else {
      session.statData = {};
    }
  } else {
    session.statData = {};
  }

  if (lastTurn?.statsSnapshot) {
    session.state = {
      ...createDefaultState(),
      location: lastTurn.statsSnapshot.location ?? '',
      timeOfDay: lastTurn.statsSnapshot.timeOfDay ?? '',
      mood: lastTurn.statsSnapshot.mood ?? '',
      outfit: lastTurn.statsSnapshot.outfit ?? '',
      affection: lastTurn.statsSnapshot.affection ?? 0,
    };
  } else {
    session.state = createDefaultState();
  }
  session.latestOptions = lastTurn?.options ?? [];
  session.directorTurnState = 'idle';
  storage.saveSession(session);
}

async function sendCommandReply(
  storage: TavernStorage,
  msg: Pick<ImQueuedInboundMessage, 'provider' | 'chatId' | 'receiveIdType'>,
  payload: { text: string; discordEmbed?: DiscordEmbed },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const imCfg = resolveImBridgeConfig(storage.getConfig().imBridge);
  const secrets = storage.getImSecrets();
  if (msg.provider === 'discord' && payload.discordEmbed && resolveDiscordDisplayStyle(imCfg.discord) !== 'plain') {
    await sendDiscordOutboundPayloads(
      {
        config: imCfg,
        secrets,
        channelId: msg.chatId,
        payloads: [{ embeds: [payload.discordEmbed] }],
      },
      fetchImpl,
    ).catch(() => {});
    return;
  }
  await sendImTextChunks(
    {
      config: imCfg,
      secrets,
      target: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
      chunks: [payload.text],
    },
    fetchImpl,
  ).catch(() => {});
}

export function rollbackLatestTurn(
  storage: TavernStorage,
  expectedTurnId?: string,
): { ok: true; rolledBackIndex: number; previousUserMessage?: string } | { ok: false; reason: string } {
  const config = storage.getConfig();
  const storyLog = new StoryLogStore(storage.rootDir);
  const storyKey = getActiveStoryKey(config);
  const turns = storyLog.readTurns(storyKey);
  if (turns.length === 0) {
    return { ok: false, reason: '当前存档暂无可撤回的楼层。' };
  }
  const latest = turns[turns.length - 1];
  if (expectedTurnId && latest.turnId !== expectedTurnId) {
    return {
      ok: false,
      reason: `仅支持快捷撤回最新一楼（当前最新为第 #${latest.index} 楼），如需回溯更早楼层请在侧边栏操作。`,
    };
  }
  storyLog.rollbackToTurn(storyKey, latest.turnId, false);
  syncSessionAfterStoryChange(storage, storyLog, config, storyKey);
  return {
    ok: true,
    rolledBackIndex: latest.index,
    previousUserMessage: latest.userMessage,
  };
}

/**
 * Handles lightweight mobile management commands (zero LLM tokens, instant reply).
 * Returns `true` when the message was consumed as a command and should NOT trigger a story turn.
 */
export async function tryHandleImSlashCommand(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const trimmed = msg.text.trim();
  if (!trimmed.startsWith('/')) return false;

  const [rawCmd, ...restParts] = trimmed.split(/\s+/);
  // Support Telegram-style `/cmd@BotName`
  const cmd = rawCmd.toLowerCase().replace(/@[^\s]+$/, '');
  const argStr = restParts.join(' ').trim();
  const cfg = storage.getConfig();
  const imCfg = resolveImBridgeConfig(cfg.imBridge);
  const storyLog = new StoryLogStore(storage.rootDir);
  const storyKey = getActiveStoryKey(cfg);
  const activeCard = cfg.activeCardId ? storage.getCard(cfg.activeCardId) : null;
  const embedColor = imCfg.discord.embedColor;

  if (cmd === '/help') {
    const lines = [
      '`/status` 或 `/ping` — 查看当前角色、楼层、绑定状态',
      '`/mvu` 或 `/state` — 查看当前完整 MVU 变量与角色状态',
      '`/last` — 重新发送最新一楼正文',
      '`/rollback` — 撤回最新一楼（用于手机端重 Roll）',
      '`/cards` / `/card <序号>` — 查看或切换角色卡',
      '`/slots` / `/slot <序号|new>` — 查看、切换或新建周目存档',
      '`/format [clean|raw|summary] [think=on|off] [stats=mvu|basic|off] [style=prose|embed|plain]` — 查看或切换输出格式',
    ];
    await sendCommandReply(
      storage,
      msg,
      {
        text: `✦ TavernInAGY 手机端快捷指令\n${lines.join('\n')}`,
        discordEmbed: {
          title: '✦ TavernInAGY 快捷指令手册',
          description: lines.join('\n'),
          color: embedColor,
          footer: { text: '以上指令直接读本地存档，不消耗模型额度' },
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/status' || cmd === '/ping') {
    const shared = storage.getSession('default');
    const turnCount = storyLog.countTurns(storyKey);
    const activeSlot = cfg.activeChatSlots?.[cfg.activeCardId || 'default'] || 'default';
    const busyText = shared.directorTurnState === 'dispatched' ? '正在生成中…' : '空闲可接收指令';
    const dcStyle = resolveDiscordDisplayStyle(imCfg.discord);
    const text = [
      '✦ TavernInAGY 通道在线',
      `角色：${activeCard?.name ?? '未选择'} · 存档：${activeSlot} · 当前楼层：#${turnCount}`,
      `RP 绑定窗口：${shared.activeRpConversationId ? '已就绪' : '未绑定（请在 AGY 发送 /rp）'}`,
      `运行状态：${busyText}`,
      `输出模式：${imCfg.outputFormat.mode}（思考块=${imCfg.outputFormat.includeThinking ? '开' : '关'}，样式=${dcStyle}）`,
    ].join('\n');
    await sendCommandReply(
      storage,
      msg,
      {
        text,
        discordEmbed: {
          title: '✦ TavernInAGY 实时状态',
          color: embedColor,
          fields: [
            { name: '🎭 当前角色', value: activeCard?.name ?? '未选择', inline: true },
            { name: '📖 当前楼层', value: `#${turnCount}（${activeSlot}）`, inline: true },
            { name: '⚡ 状态', value: busyText, inline: true },
            {
              name: '🔗 RP 窗口',
              value: shared.activeRpConversationId ? '已绑定就绪' : '未绑定（请发送 /rp）',
              inline: true,
            },
            {
              name: '🎨 输出格式',
              value: `${imCfg.outputFormat.mode} · 思考=${imCfg.outputFormat.includeThinking ? '开' : '关'} · 样式=${dcStyle}`,
              inline: false,
            },
          ],
          footer: { text: '发送 /help 查看全部快捷指令' },
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/mvu' || cmd === '/state') {
    const session = storage.getSession('default');
    const cleanStat = readableMvuData(session.statData ?? {});
    const embed = buildDiscordMvuEmbed({
      charName: activeCard?.name,
      userName: cfg.userName,
      sessionState: session.state,
      statData: cleanStat,
      embedColor,
    });
    const mvuSections = buildMvuStatusSections(cleanStat, {
      userName: cfg.userName,
      charName: activeCard?.name,
      useCodeTicks: false,
    });
    const mvuPlain =
      mvuSections.length > 0
        ? formatMvuSectionsAsMarkdown(mvuSections, { heading: `📊 ${activeCard?.name ?? '角色'} · 实时状态` }).slice(0, 3600)
        : [
            `📊 ${activeCard?.name ?? '角色'} · 实时状态`,
            `- **时辰**：${session.state.timeOfDay || '未记录'}`,
            `- **地点**：${session.state.location || '未记录'}`,
            `- **情绪**：${session.state.mood || '未记录'}`,
            `- **好感**：${session.state.affection}`,
            `- **衣着**：${session.state.outfit || '未记录'}`,
          ].join('\n');
    await sendCommandReply(storage, msg, { text: mvuPlain, discordEmbed: embed }, fetchImpl);
    return true;
  }

  if (cmd === '/last') {
    const turns = storyLog.readTurns(storyKey);
    const latest = turns[turns.length - 1];
    if (!latest) {
      await sendCommandReply(storage, msg, { text: '当前存档还没有已落笔的楼层。' }, fetchImpl);
      return true;
    }
    await dispatchImTurnOutput(
      storage,
      {
        turn: latest,
        charName: activeCard?.name,
        userName: cfg.userName,
        avatarDataUrl: activeCard?.avatarDataUrl,
        turnSource: 'im',
        turnImTarget: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
        forceSend: true,
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/rollback') {
    const res = rollbackLatestTurn(storage);
    if (!res.ok) {
      await sendCommandReply(storage, msg, { text: `⚠️ ${res.reason}` }, fetchImpl);
      return true;
    }
    const prevHint = res.previousUserMessage ? `\n原指令参考：\n> ${res.previousUserMessage}` : '';
    const text = `✅ 已撤回第 #${res.rolledBackIndex} 楼并同步恢复 MVU 状态。你可以直接发送新指令重新演绎。${prevHint}`;
    await sendCommandReply(
      storage,
      msg,
      {
        text,
        discordEmbed: {
          title: `↻ 已撤回第 #${res.rolledBackIndex} 楼`,
          description: `MVU 状态已回滚至上一楼快照，直接发送新消息即可重新演绎。${prevHint}`,
          color: 0xe07a5f,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/cards' || cmd === '/card') {
    const cards = storage.listCards();
    if (cards.length === 0) {
      await sendCommandReply(storage, msg, { text: '当前尚未导入任何角色卡。' }, fetchImpl);
      return true;
    }
    if (cmd === '/card' && argStr) {
      const idx = parseInt(argStr, 10);
      const target =
        Number.isFinite(idx) && idx >= 1 && idx <= cards.length
          ? cards[idx - 1]
          : cards.find((c) => c.name.toLowerCase().includes(argStr.toLowerCase()));
      if (!target) {
        await sendCommandReply(storage, msg, { text: `⚠️ 未找到匹配的角色卡「${argStr}」，发送 /cards 查看列表。` }, fetchImpl);
        return true;
      }
      const nextCfg = storage.saveConfig({ activeCardId: target.id });
      const nextKey = getActiveStoryKey(nextCfg);
      syncSessionAfterStoryChange(storage, storyLog, nextCfg, nextKey);
      const count = storyLog.countTurns(nextKey);
      await sendCommandReply(
        storage,
        msg,
        {
          text: `✅ 已切换角色卡为：**${target.name}**（当前存档共 ${count} 楼）`,
          discordEmbed: {
            title: `🎭 已切换角色：${target.name}`,
            description: `当前周目共 **${count}** 楼，MVU 状态已自动同步。直接发消息即可继续演绎。`,
            color: embedColor,
          },
        },
        fetchImpl,
      );
      return true;
    }
    const listLines = cards.map((c, i) => {
      const activeMark = c.id === cfg.activeCardId ? ' ● 当前' : '';
      return `${i + 1}. **${c.name}**${activeMark}`;
    });
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🎭 角色卡列表（发送 /card <序号> 切换）：\n${listLines.join('\n')}`,
        discordEmbed: {
          title: '🎭 已导入角色卡列表',
          description: `${listLines.join('\n')}\n\n发送 \`/card <序号>\` 切换激活角色。`,
          color: embedColor,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/slots' || cmd === '/slot') {
    if (!cfg.activeCardId) {
      await sendCommandReply(storage, msg, { text: '请先选择一张角色卡（发送 /cards 查看）。' }, fetchImpl);
      return true;
    }
    const currentSlot = cfg.activeChatSlots?.[cfg.activeCardId] || 'default';
    const slots = storyLog.listSlots(cfg.activeCardId, currentSlot);

    if (cmd === '/slot' && argStr) {
      if (argStr.toLowerCase() === 'new') {
        const created = storyLog.createSlot(cfg.activeCardId);
        const nextCfg = storage.saveConfig({
          activeChatSlots: { ...(cfg.activeChatSlots ?? {}), [cfg.activeCardId]: created.slotId },
        });
        syncSessionAfterStoryChange(storage, storyLog, nextCfg, created.storyKey);
        await sendCommandReply(
          storage,
          msg,
          { text: `✅ 已为 **${activeCard?.name ?? '当前角色'}** 开启全新周目存档（旧周目完好保留）。` },
          fetchImpl,
        );
        return true;
      }
      const idx = parseInt(argStr, 10);
      const targetSlot =
        Number.isFinite(idx) && idx >= 1 && idx <= slots.length
          ? slots[idx - 1]
          : slots.find((s) => s.slotId === argStr);
      if (!targetSlot) {
        await sendCommandReply(storage, msg, { text: `⚠️ 未找到存档「${argStr}」，发送 /slots 查看列表。` }, fetchImpl);
        return true;
      }
      const nextCfg = storage.saveConfig({
        activeChatSlots: { ...(cfg.activeChatSlots ?? {}), [cfg.activeCardId]: targetSlot.slotId },
      });
      syncSessionAfterStoryChange(storage, storyLog, nextCfg, targetSlot.storyKey);
      await sendCommandReply(
        storage,
        msg,
        { text: `✅ 已切换至 **${targetSlot.label}**，MVU 状态已同步。` },
        fetchImpl,
      );
      return true;
    }

    const lines = slots.map((s, i) => `${i + 1}. ${s.label}${s.slotId === currentSlot ? ' ● 当前' : ''}`);
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🗂️ ${activeCard?.name ?? '当前角色'} 存档列表：\n${lines.join('\n')}\n发送 /slot <序号> 切换，或 /slot new 新开周目。`,
        discordEmbed: {
          title: `🗂️ ${activeCard?.name ?? '当前角色'} · 多周目存档`,
          description: `${lines.join('\n')}\n\n发送 \`/slot <序号>\` 切换，或 \`/slot new\` 开启新周目。`,
          color: embedColor,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/format') {
    if (!argStr) {
      const f = imCfg.outputFormat;
      const style = resolveDiscordDisplayStyle(imCfg.discord);
      await sendCommandReply(
        storage,
        msg,
        {
          text: [
            `🎨 当前输出配置：mode=${f.mode} | 思考块=${f.includeThinking ? 'on' : 'off'} | 状态=${f.includeStats ? (f.statsDetail ?? 'mvu') : 'off'} | 摘要=${f.includeSummary ? 'on' : 'off'} | 样式=${style}`,
            '示例：/format clean stats=mvu style=embed 或 /format clean stats=basic style=prose',
          ].join('\n'),
        },
        fetchImpl,
      );
      return true;
    }
    const tokens = argStr.toLowerCase().split(/\s+/);
    const nextFormat = { ...imCfg.outputFormat };
    const nextDiscord = { ...imCfg.discord };
    for (const tok of tokens) {
      if (tok === 'clean' || tok === 'raw' || tok === 'summary') nextFormat.mode = tok;
      else if (tok === 'think=on') nextFormat.includeThinking = true;
      else if (tok === 'think=off') nextFormat.includeThinking = false;
      else if (tok === 'stats=on' || tok === 'stats=mvu') {
        nextFormat.includeStats = true;
        nextFormat.statsDetail = 'mvu';
      } else if (tok === 'stats=basic') {
        nextFormat.includeStats = true;
        nextFormat.statsDetail = 'basic';
      } else if (tok === 'stats=off') nextFormat.includeStats = false;
      else if (tok === 'summary=on') nextFormat.includeSummary = true;
      else if (tok === 'summary=off') nextFormat.includeSummary = false;
      else if (tok === 'style=prose') {
        nextDiscord.displayStyle = 'prose';
        nextDiscord.useEmbeds = false;
      } else if (tok === 'style=embed' || tok === 'embed=on') {
        nextDiscord.displayStyle = 'embed';
        nextDiscord.useEmbeds = true;
      } else if (tok === 'style=plain' || tok === 'embed=off') {
        nextDiscord.displayStyle = 'plain';
        nextDiscord.useEmbeds = false;
      }
    }
    const updated: ImBridgeConfig = resolveImBridgeConfig({
      ...imCfg,
      outputFormat: nextFormat,
      discord: nextDiscord,
    });
    storage.saveConfig({ imBridge: updated });
    await sendCommandReply(
      storage,
      msg,
      {
        text: `✅ 已更新输出格式：mode=${updated.outputFormat.mode} | 思考块=${updated.outputFormat.includeThinking ? 'on' : 'off'} | 状态=${updated.outputFormat.includeStats ? (updated.outputFormat.statsDetail ?? 'mvu') : 'off'} | 样式=${resolveDiscordDisplayStyle(updated.discord)}`,
      },
      fetchImpl,
    );
    return true;
  }

  return false;
}

/**
 * Handles Discord Message Component (button) interactions received via Gateway `INTERACTION_CREATE`.
 */
export async function handleDiscordComponentInteraction(
  storage: TavernStorage,
  interaction: DiscordComponentInteraction,
  opts: {
    onEnqueued?: () => void;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const cfg = storage.getConfig();
  const imCfg = resolveImBridgeConfig(cfg.imBridge);
  const secrets = storage.getImSecrets();
  const storyLog = new StoryLogStore(storage.rootDir);
  const storyKey = getActiveStoryKey(cfg);
  const activeCard = cfg.activeCardId ? storage.getCard(cfg.activeCardId) : null;
  const parts = interaction.customId.split(':');
  if (parts[0] !== 'tavern' || parts.length < 3) {
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { content: '未知按钮操作。', ephemeral: true },
      fetchImpl,
    );
    return;
  }

  const action = parts[1];
  const turnId = parts[2];
  const turns = storyLog.readTurns(storyKey);
  const turn = turns.find((t) => t.turnId === turnId);

  if (action === 'mvu') {
    const session = storage.getSession('default');
    const rawStat = turn?.statData ?? session.statData ?? {};
    const stateForDisplay = turn?.statsSnapshot
      ? {
          ...session.state,
          location: turn.statsSnapshot.location ?? session.state.location,
          timeOfDay: turn.statsSnapshot.timeOfDay ?? session.state.timeOfDay,
          mood: turn.statsSnapshot.mood ?? session.state.mood,
          outfit: turn.statsSnapshot.outfit ?? session.state.outfit,
          affection: turn.statsSnapshot.affection ?? session.state.affection,
        }
      : session.state;
    const embed = buildDiscordMvuEmbed({
      charName: activeCard?.name,
      userName: cfg.userName,
      turnIndex: turn?.index,
      sessionState: stateForDisplay,
      statData: readableMvuData(rawStat),
      embedColor: imCfg.discord.embedColor,
    });
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { embeds: [embed], ephemeral: true },
      fetchImpl,
    );
    return;
  }

  if (action === 'think') {
    if (!turn) {
      await respondDiscordInteraction(
        imCfg,
        interaction.id,
        interaction.token,
        { content: '未找到对应楼层记录（可能已切档或已撤回）。', ephemeral: true },
        fetchImpl,
      );
      return;
    }
    const thinkingBlocks = extractAllThinkingFromTurn(turn);
    const embed = buildDiscordThinkingEmbed({
      charName: activeCard?.name,
      turnIndex: turn.index,
      thinkingBlocks,
      embedColor: imCfg.discord.embedColor,
    });
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { embeds: [embed], ephemeral: true },
      fetchImpl,
    );
    return;
  }

  if (action === 'rollback') {
    const res = rollbackLatestTurn(storage, turnId);
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      {
        content: res.ok
          ? `✅ 已撤回第 #${res.rolledBackIndex} 楼并恢复 MVU 状态。${res.previousUserMessage ? `\n原指令参考：> ${res.previousUserMessage}` : ''}`
          : `⚠️ ${res.reason}`,
        ephemeral: true,
      },
      fetchImpl,
    );
    return;
  }

  if (action === 'opt') {
    const optIdx = parseInt(parts[3] ?? '', 10);
    const resolvedOpts = turn ? extractTurnOptions(turn) : [];
    const opt = Number.isFinite(optIdx) ? resolvedOpts[optIdx] : undefined;
    if (!turn || !opt) {
      await respondDiscordInteraction(
        imCfg,
        interaction.id,
        interaction.token,
        { content: '该选项已过期或不存在。', ephemeral: true },
        fetchImpl,
      );
      return;
    }
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { content: `✅ 已选择行动：**${opt.text}**\n正在触发下一轮演绎…`, ephemeral: true },
      fetchImpl,
    );
    const queued = enqueueInboundImMessage(storage, {
      id: `dc-btn-${interaction.id}`,
      provider: 'discord',
      chatId: interaction.channelId,
      senderId: interaction.userId,
      senderName: interaction.userName,
      messageId: interaction.id,
      text: opt.text,
      receivedAt: Date.now(),
    });
    if (queued.accepted) {
      if (imCfg.discord.enableTypingFeedback !== false) {
        void triggerDiscordTyping(imCfg, secrets, interaction.channelId, fetchImpl);
      }
      opts.onEnqueued?.();
    }
    return;
  }

  await respondDiscordInteraction(
    imCfg,
    interaction.id,
    interaction.token,
    { content: '暂不支持的按钮动作。', ephemeral: true },
    fetchImpl,
  );
}

/**
 * Helper invoked when an inbound Discord text message is accepted for generation:
 * attaches a `⏳` reaction and fires an immediate typing indicator.
 */
export async function markDiscordInboundAccepted(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (msg.provider !== 'discord') return;
  const imCfg = resolveImBridgeConfig(storage.getConfig().imBridge);
  if (imCfg.discord.enableTypingFeedback === false) return;
  const secrets = storage.getImSecrets();
  await Promise.all([
    addDiscordReaction(imCfg, secrets, msg.chatId, msg.messageId, '⏳', fetchImpl),
    triggerDiscordTyping(imCfg, secrets, msg.chatId, fetchImpl),
  ]);
}
