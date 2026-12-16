import {
  buildDiscordTurnPayloads,
  decodeAvatarDataUrl,
  resolveDiscordDisplayStyle,
} from '../core/discord-formatter.js';
import { formatImTurnOutput } from '../core/im-formatter.js';
import type { TavernStorage } from '../core/storage.js';
import {
  resolveImBridgeConfig,
  type ImBridgeConfig,
  type ImBridgeRuntimeState,
  type ImBridgeSecrets,
  type ImProvider,
  type ImQueuedInboundMessage,
  type ImTargetRef,
  type StoryTurn,
} from '../core/types.js';
import {
  addDiscordReaction,
  ImInboundListener,
  removeDiscordOwnReaction,
  sendDiscordOutboundPayloads,
  sendImTextChunks,
  type ImSendResult,
} from './im-channels.js';
import {
  handleDiscordComponentInteraction,
  markDiscordInboundAccepted,
  tryHandleImSlashCommand,
} from './im-commands.js';

export function hasImProviderCredentials(config: ImBridgeConfig, secrets: ImBridgeSecrets): boolean {
  if (config.provider === 'feishu') {
    return Boolean(config.feishu.appId?.trim() && secrets.feishuAppSecret?.trim());
  }
  if (config.provider === 'discord') {
    return Boolean(secrets.discordBotToken?.trim());
  }
  if (config.provider === 'matrix') {
    return Boolean(config.matrix.homeserverUrl?.trim() && secrets.matrixAccessToken?.trim());
  }
  return Boolean(secrets.telegramBotToken?.trim());
}

export function resolveDefaultImTarget(config: ImBridgeConfig): ImTargetRef | null {
  if (config.provider === 'feishu') {
    return config.feishu.defaultChatId
      ? {
          provider: 'feishu',
          chatId: config.feishu.defaultChatId,
          receiveIdType: config.feishu.defaultReceiveIdType ?? 'chat_id',
        }
      : null;
  }
  if (config.provider === 'discord') {
    return config.discord.defaultChannelId
      ? { provider: 'discord', chatId: config.discord.defaultChannelId }
      : null;
  }
  if (config.provider === 'matrix') {
    return config.matrix.defaultRoomId
      ? { provider: 'matrix', chatId: config.matrix.defaultRoomId }
      : null;
  }
  return config.telegram.defaultChatId
    ? { provider: 'telegram', chatId: config.telegram.defaultChatId }
    : null;
}

function providerDisplayLabel(provider: ImProvider): string {
  switch (provider) {
    case 'feishu':
      return '飞书 WebSocket 长连接';
    case 'discord':
      return 'Discord Gateway WebSocket';
    case 'matrix':
      return 'Matrix /sync 长轮询（隐私/自托管）';
    default:
      return 'Telegram 长轮询';
  }
}

export const SIDECAR_HEARTBEAT_TTL_MS = 18_000;
export const RELAY_HEARTBEAT_TTL_MS = 20_000;
export const DIRECTOR_DISPATCH_STALE_MS = 300_000;
const MAX_DEDUPE_IDS = 200;
const MAX_PENDING_QUEUE = 50;

export function isSidecarAlive(runtime: ImBridgeRuntimeState, now = Date.now()): boolean {
  return Boolean(runtime.sidecarHeartbeatAt && now - runtime.sidecarHeartbeatAt <= SIDECAR_HEARTBEAT_TTL_MS);
}

export function isRelayAlive(runtime: ImBridgeRuntimeState, now = Date.now()): boolean {
  return Boolean(runtime.relayHeartbeatAt && now - runtime.relayHeartbeatAt <= RELAY_HEARTBEAT_TTL_MS);
}

export function isDirectorBusy(storage: TavernStorage, now = Date.now()): boolean {
  const shared = storage.getSession('default');
  const startedAt = shared.lastTurnPersona?.startedAt ??
    (shared.directorTurnState === 'dispatched' ? shared.pendingDirectorInputAt : undefined) ??
    shared.stagedSidePaneInputAt ?? 0;
  if (!startedAt) return false;
  return now - startedAt < DIRECTOR_DISPATCH_STALE_MS;
}

export function enqueueInboundImMessage(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
): { accepted: boolean; reason?: string } {
  const dedupeKey = `${msg.provider}:${msg.messageId}`;
  let accepted = false;

  storage.updateImRuntime((cur) => {
    const seen = cur.processedMessageIds ?? [];
    if (seen.includes(dedupeKey)) {
      return cur;
    }
    accepted = true;
    const nextSeen = [...seen, dedupeKey].slice(-MAX_DEDUPE_IDS);
    const nextQueue = [...(cur.pendingQueue ?? []), msg].slice(-MAX_PENDING_QUEUE);
    return {
      ...cur,
      processedMessageIds: nextSeen,
      pendingQueue: nextQueue,
      lastInboundAt: msg.receivedAt,
      lastInboundPreview: msg.text.length > 80 ? `${msg.text.slice(0, 80)}…` : msg.text,
    };
  });

  return accepted ? { accepted: true } : { accepted: false, reason: 'duplicate' };
}

export function popNextReadyInboundMessage(
  storage: TavernStorage,
  now = Date.now(),
): ImQueuedInboundMessage | null {
  if (isDirectorBusy(storage, now)) return null;
  let popped: ImQueuedInboundMessage | null = null;
  storage.updateImRuntime((cur) => {
    const queue = cur.pendingQueue ?? [];
    if (queue.length === 0) return cur;
    popped = queue[0];
    return {
      ...cur,
      pendingQueue: queue.slice(1),
    };
  });
  return popped;
}

export function stageImInboundTurn(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
  nextFloorNumber: number,
): string {
  const shared = storage.getSession('default');
  const now = Date.now();
  shared.stagedSidePaneInput = msg.text.trim();
  shared.stagedSidePaneInputAt = now;
  shared.stagedSubmissionId = undefined;
  shared.lastTurnSource = 'im';
  shared.lastTurnImTarget = {
    provider: msg.provider,
    chatId: msg.chatId,
    receiveIdType: msg.receiveIdType,
    replyToMessageId: msg.messageId,
  };
  storage.saveSession(shared);
  return `第 #${Math.max(1, nextFloorNumber)} 楼 · 开始演绎`;
}

export function buildSanitizedImBridgeStatus(storage: TavernStorage) {
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  const secrets = storage.getImSecrets();
  const runtime = storage.getImRuntime();
  const shared = storage.getSession('default');
  const now = Date.now();
  const sidecarOnline = isSidecarAlive(runtime, now);
  const relayOnline = isRelayAlive(runtime, now);

  let effectiveOwner: 'sidecar' | 'relay' | 'none' = 'none';
  if (config.enabled && config.inboundEnabled && config.inboundMode !== 'outbound_only') {
    if ((config.inboundMode === 'auto' || config.inboundMode === 'sidecar') && sidecarOnline) {
      effectiveOwner = 'sidecar';
    } else if ((config.inboundMode === 'auto' || config.inboundMode === 'relay') && relayOnline) {
      effectiveOwner = 'relay';
    }
  }

  return {
    hasTelegramToken: Boolean(secrets.telegramBotToken?.trim()),
    hasFeishuSecret: Boolean(secrets.feishuAppSecret?.trim()),
    hasDiscordToken: Boolean(secrets.discordBotToken?.trim()),
    hasMatrixToken: Boolean(secrets.matrixAccessToken?.trim()),
    activeRpConversationId: shared.activeRpConversationId ?? null,
    sidecarOnline,
    relayOnline,
    effectiveOwner,
    pendingQueueLength: runtime.pendingQueue?.length ?? 0,
    connectionState: runtime.connectionState ?? 'idle',
    connectionError: runtime.connectionError,
    lastInboundAt: runtime.lastInboundAt,
    lastInboundPreview: runtime.lastInboundPreview,
    lastOutboundAt: runtime.lastOutboundAt,
    lastOutboundStatus: runtime.lastOutboundStatus,
    lastOutboundDetail: runtime.lastOutboundDetail,
    lastOutboundTurnId: runtime.lastOutboundTurnId,
    lastOutboundChunks: runtime.lastOutboundChunks,
  };
}

export async function dispatchImTurnOutput(
  storage: TavernStorage,
  params: {
    turn: Pick<
      StoryTurn,
      'turnId' | 'index' | 'userMessage' | 'narrative' | 'displayNarrative' | 'thought' | 'memorySummary' | 'statsSnapshot' | 'statData' | 'options' | 'createdAt'
    >;
    charName?: string;
    userName?: string;
    avatarDataUrl?: string;
    turnSource?: 'im' | 'ui' | 'chat';
    turnImTarget?: ImTargetRef;
    forceSend?: boolean;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ImSendResult & { skipped?: boolean }> {
  const rootConfig = storage.getConfig();
  const config = resolveImBridgeConfig(rootConfig.imBridge);
  const resolvedUserName = params.userName ?? rootConfig.userName;
  if (!params.forceSend && (!config.enabled || !config.outboundEnabled)) {
    return { ok: true, chunksSent: 0, detail: '外部 IM 出站推送未开启', skipped: true };
  }

  if (!params.forceSend && config.onlyReplyToImTurns && params.turnSource !== 'im') {
    storage.updateImRuntime((cur) => ({
      ...cur,
      lastOutboundAt: Date.now(),
      lastOutboundStatus: 'skipped',
      lastOutboundDetail: '已开启「仅回传 IM 触发回合」，本轮为本地触发，已跳过',
      lastOutboundTurnId: params.turn.turnId,
      lastOutboundChunks: 0,
    }));
    return { ok: true, chunksSent: 0, detail: '仅回传 IM 触发回合，已跳过', skipped: true };
  }

  const target: ImTargetRef | null =
    params.turnImTarget && params.turnImTarget.provider === config.provider && params.turnImTarget.chatId
      ? params.turnImTarget
      : resolveDefaultImTarget(config);

  if (!target) {
    const detail = '未配置默认接收会话 ID，且本轮非 IM 触发，无法发送';
    storage.updateImRuntime((cur) => ({
      ...cur,
      lastOutboundAt: Date.now(),
      lastOutboundStatus: 'error',
      lastOutboundDetail: detail,
      lastOutboundTurnId: params.turn.turnId,
      lastOutboundChunks: 0,
    }));
    return { ok: false, chunksSent: 0, detail };
  }

  const secrets = storage.getImSecrets();
  let result: ImSendResult;

  if (target.provider === 'discord') {
    const payloads = buildDiscordTurnPayloads({
      turn: params.turn,
      charName: params.charName,
      userName: resolvedUserName,
      avatarDataUrl: params.avatarDataUrl,
      format: config.outputFormat,
      discord: config.discord,
    });
    if (payloads.length === 0) {
      const detail = '本轮格式化后正文为空，已跳过发送';
      storage.updateImRuntime((cur) => ({
        ...cur,
        lastOutboundAt: Date.now(),
        lastOutboundStatus: 'skipped',
        lastOutboundDetail: detail,
        lastOutboundTurnId: params.turn.turnId,
        lastOutboundChunks: 0,
      }));
      return { ok: true, chunksSent: 0, detail, skipped: true };
    }
    try {
      result = await sendDiscordOutboundPayloads(
        { config, secrets, channelId: target.chatId, payloads },
        fetchImpl,
      );
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      result = {
        ok: false,
        chunksSent: 0,
        detail: raw.replace(/\/bot[^/\s?]+/gi, '/bot***'),
      };
    }

    // Swap ⏳ -> ✅ / ❌ on the originating user message when typing feedback is enabled
    if (config.discord.enableTypingFeedback !== false && target.replyToMessageId) {
      void (async () => {
        await removeDiscordOwnReaction(config, secrets, target.chatId, target.replyToMessageId!, '⏳', fetchImpl);
        await addDiscordReaction(
          config,
          secrets,
          target.chatId,
          target.replyToMessageId!,
          result.ok ? '✅' : '❌',
          fetchImpl,
        );
      })();
    }
  } else {
    const formatted = formatImTurnOutput({
      turn: params.turn,
      charName: params.charName,
      userName: resolvedUserName,
      format: config.outputFormat,
    });

    if (formatted.chunks.length === 0) {
      const detail = '本轮格式化后正文为空，已跳过发送';
      storage.updateImRuntime((cur) => ({
        ...cur,
        lastOutboundAt: Date.now(),
        lastOutboundStatus: 'skipped',
        lastOutboundDetail: detail,
        lastOutboundTurnId: params.turn.turnId,
        lastOutboundChunks: 0,
      }));
      return { ok: true, chunksSent: 0, detail, skipped: true };
    }

    try {
      result = await sendImTextChunks(
        { config, secrets, target, chunks: formatted.chunks },
        fetchImpl,
      );
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      result = {
        ok: false,
        chunksSent: 0,
        detail: raw.replace(/\/bot[^/\s?]+/gi, '/bot***'),
      };
    }
  }

  storage.updateImRuntime((cur) => ({
    ...cur,
    lastOutboundAt: Date.now(),
    lastOutboundStatus: result.ok ? 'ok' : 'error',
    lastOutboundDetail: result.detail,
    lastOutboundTurnId: params.turn.turnId,
    lastOutboundChunks: result.chunksSent,
  }));

  return result;
}

export async function sendImTestMessage(
  storage: TavernStorage,
  fetchImpl: typeof fetch = fetch,
): Promise<ImSendResult> {
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  const secrets = storage.getImSecrets();
  const target: ImTargetRef | null = resolveDefaultImTarget(config);

  if (!target) {
    return { ok: false, chunksSent: 0, detail: '请先填写默认接收目标 ID（chat_id / channel_id / room_id）' };
  }

  const shared = storage.getSession('default');
  const activeCard = storage.getConfig().activeCardId
    ? storage.getCard(storage.getConfig().activeCardId!)
    : null;
  const text = [
    '✦ TavernInAGY 外部 IM 通道连通测试成功',
    `通道：${providerDisplayLabel(config.provider)}`,
    `当前激活角色：${activeCard?.name ?? '未选择'}`,
    `已绑定 RP 会话：${shared.activeRpConversationId ? '已绑定' : '未绑定（请在 AGY 发送 /rp）'}`,
    `输出模式：${config.outputFormat.mode}（思考块=${config.outputFormat.includeThinking ? '开' : '关'}）`,
  ].join('\n');

  let result: ImSendResult;
  try {
    const dcStyle = resolveDiscordDisplayStyle(config.discord);
    if (target.provider === 'discord' && dcStyle === 'embed') {
      const avatar = config.discord.attachAvatar ? decodeAvatarDataUrl(activeCard?.avatarDataUrl) : undefined;
      result = await sendDiscordOutboundPayloads(
        {
          config,
          secrets,
          channelId: target.chatId,
          payloads: [
            {
              embeds: [
                {
                  title: '✦ TavernInAGY 外部 IM 通道连通测试成功',
                  description: `> 通道已就绪，直接在本频道发送消息即可开始演绎，或发送 \`/help\` 查看手机端快捷指令。`,
                  color: config.discord.embedColor ?? 0xc9a26b,
                  ...(avatar ? { thumbnail: { url: `attachment://${avatar.filename}` } } : {}),
                  fields: [
                    { name: '📡 通道', value: providerDisplayLabel(config.provider), inline: true },
                    { name: '🎭 激活角色', value: activeCard?.name ?? '未选择', inline: true },
                    {
                      name: '🔗 RP 窗口',
                      value: shared.activeRpConversationId ? '已绑定' : '未绑定（请发送 /rp）',
                      inline: true,
                    },
                    {
                      name: '🎨 输出格式',
                      value: `${config.outputFormat.mode} · 思考块=${config.outputFormat.includeThinking ? '开' : '关'} · 按钮=${config.discord.enableButtons !== false ? '开' : '关'}`,
                      inline: false,
                    },
                  ],
                  footer: { text: 'TavernInAGY · Embed 书卷卡片模式' },
                },
              ],
              ...(avatar ? { attachment: avatar } : {}),
            },
          ],
        },
        fetchImpl,
      );
    } else if (target.provider === 'discord' && dcStyle === 'prose') {
      const proseTest = [
        '### ✦ TavernInAGY 外部 IM 通道连通测试成功',
        '> 全宽大字正文模式已就绪，直接在本频道发送消息即可开始演绎，或发送 `/help` 查看快捷指令。',
        `-# 📡 ${providerDisplayLabel(config.provider)} · 🎭 ${activeCard?.name ?? '未选择'} · 🔗 ${shared.activeRpConversationId ? 'RP 窗口已绑定' : '未绑定（请发送 /rp）'} · 🎨 ${config.outputFormat.mode}`,
      ].join('\n\n');
      result = await sendDiscordOutboundPayloads(
        { config, secrets, channelId: target.chatId, payloads: [{ content: proseTest }] },
        fetchImpl,
      );
    } else {
      result = await sendImTextChunks({ config, secrets, target, chunks: [text] }, fetchImpl);
    }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    result = { ok: false, chunksSent: 0, detail: raw.replace(/\/bot[^/\s?]+/gi, '/bot***') };
  }

  storage.updateImRuntime((cur) => ({
    ...cur,
    lastOutboundAt: Date.now(),
    lastOutboundStatus: result.ok ? 'ok' : 'error',
    lastOutboundDetail: `[测试] ${result.detail}`,
    lastOutboundChunks: result.chunksSent,
  }));

  return result;
}

/**
 * Manages the in-process IM inbound listener inside mcp-server.ts as the Sidebar Relay fallback.
 * Automatically yields to the external Sidecar whenever a fresh sidecar heartbeat is detected in `auto` mode.
 */
export class ImRelayManager {
  private readonly listener: ImInboundListener;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly storage: TavernStorage) {
    this.listener = new ImInboundListener({
      onMessage: async (msg) => {
        if (await tryHandleImSlashCommand(this.storage, msg)) return;
        const res = enqueueInboundImMessage(this.storage, msg);
        if (res.accepted) {
          void markDiscordInboundAccepted(this.storage, msg);
        }
      },
      onDiscordInteraction: async (interaction) => {
        await handleDiscordComponentInteraction(this.storage, interaction);
      },
      onStateChange: (state, error) => {
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          activeInboundOwner: state === 'idle' ? (isSidecarAlive(cur) ? 'sidecar' : 'none') : 'relay',
          connectionState: state,
          connectionError: error,
        }));
      },
      onTelegramOffset: (updateId) => {
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          telegramLastUpdateId: Math.max(cur.telegramLastUpdateId ?? 0, updateId),
        }));
      },
      onMatrixNextBatch: (nextBatch) => {
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          matrixNextBatch: nextBatch,
        }));
      },
    });
  }

  startWatchLoop(): void {
    if (this.syncTimer) return;
    this.syncNow();
    this.syncTimer = setInterval(() => this.syncNow(), 5_000);
    this.syncTimer.unref?.();
  }

  stop(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.listener.isRunning()) {
      this.listener.stop();
    }
  }

  syncNow(): void {
    const config = resolveImBridgeConfig(this.storage.getConfig().imBridge);
    if (!config.enabled || !config.inboundEnabled || config.inboundMode === 'outbound_only') {
      if (this.listener.isRunning()) {
        this.listener.stop();
      }
      return;
    }

    const runtime = this.storage.getImRuntime();
    const secrets = this.storage.getImSecrets();
    const sidecarOnline = isSidecarAlive(runtime);

    const shouldRunRelay =
      config.inboundMode === 'relay' || (config.inboundMode === 'auto' && !sidecarOnline);

    if (!shouldRunRelay) {
      if (this.listener.isRunning()) {
        this.listener.stop();
      }
      return;
    }

    if (!hasImProviderCredentials(config, secrets)) {
      if (this.listener.isRunning()) this.listener.stop();
      return;
    }

    this.listener.start(config, secrets, {
      telegramLastUpdateId: runtime.telegramLastUpdateId ?? 0,
      matrixNextBatch: runtime.matrixNextBatch,
    });
  }
}
