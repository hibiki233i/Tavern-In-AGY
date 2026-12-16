import React, { useEffect, useState } from 'react';
import {
  resolveImBridgeConfig,
  type ImBridgeConfig,
  type ImDiscordDisplayStyle,
  type ImInboundMode,
  type ImOutputContentMode,
  type ImProvider,
  type ImStatsDetailLevel,
} from '../core/types';

export interface ImBridgeStatusSummary {
  hasTelegramToken: boolean;
  hasFeishuSecret: boolean;
  hasDiscordToken: boolean;
  hasMatrixToken: boolean;
  activeRpConversationId: string | null;
  sidecarOnline: boolean;
  relayOnline: boolean;
  effectiveOwner: 'sidecar' | 'relay' | 'none';
  pendingQueueLength: number;
  connectionState: 'idle' | 'connecting' | 'connected' | 'error';
  connectionError?: string;
  lastInboundAt?: number;
  lastInboundPreview?: string;
  lastOutboundAt?: number;
  lastOutboundStatus?: 'ok' | 'error' | 'skipped';
  lastOutboundDetail?: string;
  lastOutboundTurnId?: string;
  lastOutboundChunks?: number;
}

interface ImBridgeSettingsProps {
  config?: ImBridgeConfig;
  status?: ImBridgeStatusSummary;
  onSave: (payload: {
    imBridge?: Partial<ImBridgeConfig>;
    telegramBotToken?: string;
    clearTelegramBotToken?: boolean;
    feishuAppSecret?: string;
    clearFeishuAppSecret?: boolean;
    discordBotToken?: string;
    clearDiscordBotToken?: boolean;
    matrixAccessToken?: string;
    clearMatrixAccessToken?: boolean;
  }) => Promise<void>;
  onTestSend: () => Promise<void>;
}

const SIDECAR_CONFIG_SNIPPET = `{
  "sidecars": {
    "tavern-in-agy/im-bridge": {
      "enabled": true
    }
  }
}`;

function formatTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return '';
  }
}

export function ImBridgeSettings({
  config: rawConfig,
  status,
  onSave,
  onTestSend,
}: ImBridgeSettingsProps) {
  const cfg = resolveImBridgeConfig(rawConfig);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  // Local text drafts for fields edited by typing
  const [tgBaseUrl, setTgBaseUrl] = useState(cfg.telegram.apiBaseUrl);
  const [tgDefaultChatId, setTgDefaultChatId] = useState(cfg.telegram.defaultChatId);
  const [tgAllowedIds, setTgAllowedIds] = useState(cfg.telegram.allowedChatIds.join(', '));
  const [tgTokenDraft, setTgTokenDraft] = useState('');

  const [fsAppId, setFsAppId] = useState(cfg.feishu.appId);
  const [fsDefaultChatId, setFsDefaultChatId] = useState(cfg.feishu.defaultChatId);
  const [fsAllowedIds, setFsAllowedIds] = useState(cfg.feishu.allowedChatIds.join(', '));
  const [fsSecretDraft, setFsSecretDraft] = useState('');

  const [dcBaseUrl, setDcBaseUrl] = useState(cfg.discord.apiBaseUrl);
  const [dcGatewayUrl, setDcGatewayUrl] = useState(cfg.discord.gatewayUrl ?? '');
  const [dcDefaultChannelId, setDcDefaultChannelId] = useState(cfg.discord.defaultChannelId);
  const [dcAllowedChannels, setDcAllowedChannels] = useState(cfg.discord.allowedChannelIds.join(', '));
  const [dcAllowedUsers, setDcAllowedUsers] = useState(cfg.discord.allowedUserIds.join(', '));
  const [dcTokenDraft, setDcTokenDraft] = useState('');

  const [mxHomeserverUrl, setMxHomeserverUrl] = useState(cfg.matrix.homeserverUrl);
  const [mxBotUserId, setMxBotUserId] = useState(cfg.matrix.botUserId ?? '');
  const [mxDefaultRoomId, setMxDefaultRoomId] = useState(cfg.matrix.defaultRoomId);
  const [mxAllowedRooms, setMxAllowedRooms] = useState(cfg.matrix.allowedRoomIds.join(', '));
  const [mxAllowedSenders, setMxAllowedSenders] = useState(cfg.matrix.allowedSenderIds.join(', '));
  const [mxTokenDraft, setMxTokenDraft] = useState('');

  const [maxChunkDraft, setMaxChunkDraft] = useState(String(cfg.outputFormat.maxChunkChars));

  useEffect(() => {
    setTgBaseUrl(cfg.telegram.apiBaseUrl);
    setTgDefaultChatId(cfg.telegram.defaultChatId);
    setTgAllowedIds(cfg.telegram.allowedChatIds.join(', '));
    setFsAppId(cfg.feishu.appId);
    setFsDefaultChatId(cfg.feishu.defaultChatId);
    setFsAllowedIds(cfg.feishu.allowedChatIds.join(', '));
    setDcBaseUrl(cfg.discord.apiBaseUrl);
    setDcGatewayUrl(cfg.discord.gatewayUrl ?? '');
    setDcDefaultChannelId(cfg.discord.defaultChannelId);
    setDcAllowedChannels(cfg.discord.allowedChannelIds.join(', '));
    setDcAllowedUsers(cfg.discord.allowedUserIds.join(', '));
    setMxHomeserverUrl(cfg.matrix.homeserverUrl);
    setMxBotUserId(cfg.matrix.botUserId ?? '');
    setMxDefaultRoomId(cfg.matrix.defaultRoomId);
    setMxAllowedRooms(cfg.matrix.allowedRoomIds.join(', '));
    setMxAllowedSenders(cfg.matrix.allowedSenderIds.join(', '));
    setMaxChunkDraft(String(cfg.outputFormat.maxChunkChars));
  }, [
    cfg.telegram.apiBaseUrl,
    cfg.telegram.defaultChatId,
    cfg.telegram.allowedChatIds.join(','),
    cfg.feishu.appId,
    cfg.feishu.defaultChatId,
    cfg.feishu.allowedChatIds.join(','),
    cfg.discord.apiBaseUrl,
    cfg.discord.gatewayUrl,
    cfg.discord.defaultChannelId,
    cfg.discord.allowedChannelIds.join(','),
    cfg.discord.allowedUserIds.join(','),
    cfg.matrix.homeserverUrl,
    cfg.matrix.botUserId,
    cfg.matrix.defaultRoomId,
    cfg.matrix.allowedRoomIds.join(','),
    cfg.matrix.allowedSenderIds.join(','),
    cfg.outputFormat.maxChunkChars,
  ]);

  const parseCsvIds = (raw: string): string[] =>
    raw
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  async function savePatch(payload: Parameters<ImBridgeSettingsProps['onSave']>[0]) {
    setBusy(true);
    try {
      await onSave(payload);
    } finally {
      setBusy(false);
    }
  }

  async function saveChannelDetails() {
    const parsedMax = parseInt(maxChunkDraft, 10);
    const maxChunkChars = Number.isFinite(parsedMax)
      ? Math.max(500, Math.min(4096, parsedMax))
      : cfg.outputFormat.maxChunkChars;
    setMaxChunkDraft(String(maxChunkChars));

    await savePatch({
      imBridge: {
        outputFormat: {
          ...cfg.outputFormat,
          maxChunkChars,
        },
        telegram: {
          ...cfg.telegram,
          apiBaseUrl: tgBaseUrl.trim() || 'https://api.telegram.org',
          defaultChatId: tgDefaultChatId.trim(),
          allowedChatIds: parseCsvIds(tgAllowedIds),
        },
        feishu: {
          ...cfg.feishu,
          appId: fsAppId.trim(),
          defaultChatId: fsDefaultChatId.trim(),
          allowedChatIds: parseCsvIds(fsAllowedIds),
        },
        discord: {
          ...cfg.discord,
          apiBaseUrl: dcBaseUrl.trim() || 'https://discord.com/api/v10',
          gatewayUrl: dcGatewayUrl.trim(),
          defaultChannelId: dcDefaultChannelId.trim(),
          allowedChannelIds: parseCsvIds(dcAllowedChannels),
          allowedUserIds: parseCsvIds(dcAllowedUsers),
        },
        matrix: {
          ...cfg.matrix,
          homeserverUrl: mxHomeserverUrl.trim() || 'https://matrix.org',
          botUserId: mxBotUserId.trim(),
          defaultRoomId: mxDefaultRoomId.trim(),
          allowedRoomIds: parseCsvIds(mxAllowedRooms),
          allowedSenderIds: parseCsvIds(mxAllowedSenders),
        },
      },
      ...(tgTokenDraft.trim() ? { telegramBotToken: tgTokenDraft.trim() } : {}),
      ...(fsSecretDraft.trim() ? { feishuAppSecret: fsSecretDraft.trim() } : {}),
      ...(dcTokenDraft.trim() ? { discordBotToken: dcTokenDraft.trim() } : {}),
      ...(mxTokenDraft.trim() ? { matrixAccessToken: mxTokenDraft.trim() } : {}),
    });
    setTgTokenDraft('');
    setFsSecretDraft('');
    setDcTokenDraft('');
    setMxTokenDraft('');
  }

  const ownerBadge =
    status?.effectiveOwner === 'sidecar'
      ? 'Sidecar 后台常驻在线'
      : status?.effectiveOwner === 'relay'
        ? '侧边栏中继接管中'
        : cfg.enabled && cfg.inboundMode === 'outbound_only'
          ? '仅出站推送'
          : cfg.enabled
            ? '待机中'
            : '已关闭';

  return (
    <div className="card-box">
      <div className="row">
        <div>
          <strong>外部 IM 双向通道（Telegram / 飞书 / Discord / Matrix）</strong>
          <div className="muted">
            本地直连（免公网域名）；出站绑定 <code>story_commit_turn</code> 零误推，入站走原生暂存不污染主窗。
          </div>
        </div>
        <label className="st-switch">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={busy}
            onChange={(e) => savePatch({ imBridge: { enabled: e.target.checked } })}
          />
          <span className="st-slider" />
        </label>
      </div>

      <div className="row" style={{ marginTop: 6, flexWrap: 'wrap', gap: 6 }}>
        <span className="badge">{ownerBadge}</span>
        <span className="badge">
          RP 窗口：{status?.activeRpConversationId ? '已绑定' : '未绑定（请发送 /rp）'}
        </span>
        {status?.connectionState && status.connectionState !== 'idle' && (
          <span className="badge">
            连接：{status.connectionState === 'connected' ? '已连通' : status.connectionState === 'connecting' ? '连接中' : '异常'}
          </span>
        )}
        {(status?.pendingQueueLength ?? 0) > 0 && (
          <span className="badge">排队消息：{status?.pendingQueueLength}</span>
        )}
      </div>

      {status?.connectionError && (
        <div className="muted" style={{ marginTop: 4, color: '#e57373', fontSize: 12 }}>
          连接提示：{status.connectionError}
        </div>
      )}
      {status?.lastOutboundDetail && (
        <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>
          最近出站 ({formatTime(status.lastOutboundAt)})：{status.lastOutboundDetail}
        </div>
      )}
      {status?.lastInboundPreview && (
        <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
          最近入站 ({formatTime(status.lastInboundAt)})：{status.lastInboundPreview}
        </div>
      )}

      <div className="row" style={{ marginTop: 8 }}>
        <span className="muted">外部 IM 平台</span>
        <select
          className="input"
          style={{ width: 210 }}
          value={cfg.provider}
          disabled={busy}
          onChange={(e) =>
            savePatch({ imBridge: { provider: e.target.value as ImProvider } })
          }
        >
          <option value="telegram">Telegram（长轮询）</option>
          <option value="feishu">飞书 / Lark（WebSocket）</option>
          <option value="discord">Discord（Gateway WS）</option>
          <option value="matrix">Matrix（隐私/自托管 /sync）</option>
        </select>
      </div>

      <div className="row" style={{ marginTop: 6 }}>
        <span className="muted">入站触发模式</span>
        <select
          className="input"
          style={{ width: 190 }}
          value={cfg.inboundMode}
          disabled={busy}
          onChange={(e) =>
            savePatch({ imBridge: { inboundMode: e.target.value as ImInboundMode } })
          }
        >
          <option value="auto">自动双模式（推荐）</option>
          <option value="sidecar">仅 Sidecar 后台常驻</option>
          <option value="relay">仅侧边栏中继</option>
          <option value="outbound_only">仅出站推送（不接收）</option>
        </select>
      </div>

      <div className="row" style={{ marginTop: 6 }}>
        <span className="muted">启用入站（外部 IM 发消息触发新一轮演绎）</span>
        <label className="st-switch">
          <input
            type="checkbox"
            checked={cfg.inboundEnabled}
            disabled={busy || cfg.inboundMode === 'outbound_only'}
            onChange={(e) => savePatch({ imBridge: { inboundEnabled: e.target.checked } })}
          />
          <span className="st-slider" />
        </label>
      </div>

      <div className="row" style={{ marginTop: 6 }}>
        <span className="muted">启用出站（每轮落笔完成后自动推送至 IM）</span>
        <label className="st-switch">
          <input
            type="checkbox"
            checked={cfg.outboundEnabled}
            disabled={busy}
            onChange={(e) => savePatch({ imBridge: { outboundEnabled: e.target.checked } })}
          />
          <span className="st-slider" />
        </label>
      </div>

      <div className="row" style={{ marginTop: 6 }}>
        <span className="muted">仅回传由外部 IM 触发的回合（本地输入不推送）</span>
        <label className="st-switch">
          <input
            type="checkbox"
            checked={cfg.onlyReplyToImTurns}
            disabled={busy || !cfg.outboundEnabled}
            onChange={(e) => savePatch({ imBridge: { onlyReplyToImTurns: e.target.checked } })}
          />
          <span className="st-slider" />
        </label>
      </div>

      {/* Channel Credentials & Targets */}
      <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid rgba(128,128,128,0.2)' }}>
        <div className="row" style={{ marginBottom: 6 }}>
          <strong style={{ fontSize: 13 }}>
            {cfg.provider === 'telegram'
              ? 'Telegram 通道参数'
              : cfg.provider === 'feishu'
                ? '飞书 / Lark 通道参数'
                : cfg.provider === 'discord'
                  ? 'Discord Bot 通道参数'
                  : 'Matrix 隐私/自托管通道参数'}
          </strong>
          <span className="muted" style={{ fontSize: 11 }}>
            密钥独立存在 im-secrets.json，不暴露给前端沙箱
          </span>
        </div>

        {cfg.provider === 'telegram' ? (
          <>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                type="password"
                className="input"
                style={{ flex: 1 }}
                placeholder={
                  status?.hasTelegramToken
                    ? 'Bot Token 已安全保存（留空保持不变，输入新值可覆盖）'
                    : '输入 Telegram Bot Token（如 123456:ABC...）'
                }
                value={tgTokenDraft}
                onChange={(e) => setTgTokenDraft(e.target.value)}
              />
              {status?.hasTelegramToken && (
                <button
                  className="btn btn-xs btn-danger"
                  disabled={busy}
                  onClick={() => savePatch({ clearTelegramBotToken: true })}
                >
                  清除 Token
                </button>
              )}
            </div>
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="API Base URL（默认 https://api.telegram.org，可填反代地址）"
              value={tgBaseUrl}
              onChange={(e) => setTgBaseUrl(e.target.value)}
            />
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="默认接收 chat_id（例如 123456789 或群 ID -100...）"
              value={tgDefaultChatId}
              onChange={(e) => setTgDefaultChatId(e.target.value)}
            />
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="允许触发入站的白名单 chat_id（逗号分隔；留空默认仅允许上方 chat_id）"
              value={tgAllowedIds}
              onChange={(e) => setTgAllowedIds(e.target.value)}
            />
          </>
        ) : cfg.provider === 'discord' ? (
          <>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                type="password"
                className="input"
                style={{ flex: 1 }}
                placeholder={
                  status?.hasDiscordToken
                    ? 'Discord Bot Token 已安全保存（留空保持不变，输入新值可覆盖）'
                    : '输入 Discord Bot Token'
                }
                value={dcTokenDraft}
                onChange={(e) => setDcTokenDraft(e.target.value)}
              />
              {status?.hasDiscordToken && (
                <button
                  className="btn btn-xs btn-danger"
                  disabled={busy}
                  onClick={() => savePatch({ clearDiscordBotToken: true })}
                >
                  清除 Token
                </button>
              )}
            </div>
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="默认接收 channel_id（私聊 DM Channel ID 或私密服务器频道 ID）"
              value={dcDefaultChannelId}
              onChange={(e) => setDcDefaultChannelId(e.target.value)}
            />
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="允许触发入站的白名单 channel_id（逗号分隔；留空默认仅允许上方频道）"
              value={dcAllowedChannels}
              onChange={(e) => setDcAllowedChannels(e.target.value)}
            />
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="（可选）额外限定允许触发的 Discord user_id（逗号分隔，群频道防他人误触）"
              value={dcAllowedUsers}
              onChange={(e) => setDcAllowedUsers(e.target.value)}
            />
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="API Base URL（默认 https://discord.com/api/v10）"
                value={dcBaseUrl}
                onChange={(e) => setDcBaseUrl(e.target.value)}
              />
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="（可选）自定义 Gateway WSS 地址"
                value={dcGatewayUrl}
                onChange={(e) => setDcGatewayUrl(e.target.value)}
              />
            </div>
            <div className="row" style={{ marginTop: 4, marginBottom: 6 }}>
              <span className="muted">Discord 展示样式</span>
              <select
                className="input"
                style={{ width: 220 }}
                value={cfg.discord.displayStyle ?? 'prose'}
                disabled={busy}
                onChange={(e) => {
                  const style = e.target.value as ImDiscordDisplayStyle;
                  void savePatch({
                    imBridge: {
                      discord: {
                        ...cfg.discord,
                        displayStyle: style,
                        useEmbeds: style === 'embed',
                      },
                    },
                  });
                }}
              >
                <option value="prose">全宽大字正文（推荐 · 满宽阅读）</option>
                <option value="embed">Embed 窄版卡片（带色条与头像）</option>
                <option value="plain">极简纯文本</option>
              </select>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 10px', fontSize: 12, marginTop: 4 }}>
              <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={cfg.discord.quoteDialogue !== false}
                  disabled={busy || cfg.discord.displayStyle === 'plain'}
                  onChange={(e) =>
                    savePatch({
                      imBridge: { discord: { ...cfg.discord, quoteDialogue: e.target.checked } },
                    })
                  }
                />
                <span>对话行引用美化 (&gt; )</span>
              </label>
              <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={cfg.discord.spoilerThinking !== false}
                  disabled={busy || cfg.discord.displayStyle === 'plain'}
                  onChange={(e) =>
                    savePatch({
                      imBridge: { discord: { ...cfg.discord, spoilerThinking: e.target.checked } },
                    })
                  }
                />
                <span>思考块防剧透折叠 (||…||)</span>
              </label>
              <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={cfg.discord.attachAvatar !== false}
                  disabled={busy || cfg.discord.displayStyle !== 'embed'}
                  onChange={(e) =>
                    savePatch({
                      imBridge: { discord: { ...cfg.discord, attachAvatar: e.target.checked } },
                    })
                  }
                />
                <span>Embed 卡片附带角色头像</span>
              </label>
              <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={cfg.discord.enableButtons !== false}
                  disabled={busy}
                  onChange={(e) =>
                    savePatch({
                      imBridge: { discord: { ...cfg.discord, enableButtons: e.target.checked } },
                    })
                  }
                />
                <span>底部交互按钮（选项/MVU/思考/撤回）</span>
              </label>
              <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={cfg.discord.enableTypingFeedback !== false}
                  disabled={busy}
                  onChange={(e) =>
                    savePatch({
                      imBridge: { discord: { ...cfg.discord, enableTypingFeedback: e.target.checked } },
                    })
                  }
                />
                <span>等待期反馈（⏳/✅ + 正在输入）</span>
              </label>
            </div>
          </>
        ) : cfg.provider === 'matrix' ? (
          <>
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="Homeserver 地址（如 https://matrix.org、自建地址或本地 Pantalaimon http://127.0.0.1:8008）"
              value={mxHomeserverUrl}
              onChange={(e) => setMxHomeserverUrl(e.target.value)}
            />
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                type="password"
                className="input"
                style={{ flex: 1 }}
                placeholder={
                  status?.hasMatrixToken
                    ? 'Matrix Access Token 已安全保存（留空保持不变，输入新值可覆盖）'
                    : '输入 Matrix Bot 账号的 Access Token（syt_...）'
                }
                value={mxTokenDraft}
                onChange={(e) => setMxTokenDraft(e.target.value)}
              />
              {status?.hasMatrixToken && (
                <button
                  className="btn btn-xs btn-danger"
                  disabled={busy}
                  onClick={() => savePatch({ clearMatrixAccessToken: true })}
                >
                  清除 Token
                </button>
              )}
            </div>
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="默认接收 Room ID（如 !abc123:example.com，在 Element 房间设置 → 高级中查看）"
              value={mxDefaultRoomId}
              onChange={(e) => setMxDefaultRoomId(e.target.value)}
            />
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="允许触发入站的白名单 Room ID（逗号分隔；留空默认仅允许上方房间）"
              value={mxAllowedRooms}
              onChange={(e) => setMxAllowedRooms(e.target.value)}
            />
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="（可选）白名单发送者 @user:domain（逗号分隔）"
                value={mxAllowedSenders}
                onChange={(e) => setMxAllowedSenders(e.target.value)}
              />
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="（可选）Bot 自身 @bot:domain（留空自动 /whoami）"
                value={mxBotUserId}
                onChange={(e) => setMxBotUserId(e.target.value)}
              />
            </div>
          </>
        ) : (
          <>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <select
                className="input"
                style={{ width: 130 }}
                value={cfg.feishu.domain}
                disabled={busy}
                onChange={(e) =>
                  savePatch({
                    imBridge: {
                      feishu: { ...cfg.feishu, domain: e.target.value === 'lark' ? 'lark' : 'feishu' },
                    },
                  })
                }
              >
                <option value="feishu">中国版飞书</option>
                <option value="lark">国际版 Lark</option>
              </select>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="飞书自建应用 App ID（cli_xxx）"
                value={fsAppId}
                onChange={(e) => setFsAppId(e.target.value)}
              />
            </div>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <input
                type="password"
                className="input"
                style={{ flex: 1 }}
                placeholder={
                  status?.hasFeishuSecret
                    ? 'App Secret 已安全保存（留空保持不变，输入新值可覆盖）'
                    : '输入飞书应用 App Secret'
                }
                value={fsSecretDraft}
                onChange={(e) => setFsSecretDraft(e.target.value)}
              />
              {status?.hasFeishuSecret && (
                <button
                  className="btn btn-xs btn-danger"
                  disabled={busy}
                  onClick={() => savePatch({ clearFeishuAppSecret: true })}
                >
                  清除 Secret
                </button>
              )}
            </div>
            <div className="row" style={{ gap: 6, marginBottom: 6 }}>
              <select
                className="input"
                style={{ width: 110 }}
                value={cfg.feishu.defaultReceiveIdType ?? 'chat_id'}
                disabled={busy}
                onChange={(e) =>
                  savePatch({
                    imBridge: {
                      feishu: {
                        ...cfg.feishu,
                        defaultReceiveIdType: e.target.value === 'open_id' ? 'open_id' : 'chat_id',
                      },
                    },
                  })
                }
              >
                <option value="chat_id">chat_id</option>
                <option value="open_id">open_id</option>
              </select>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="默认接收 ID（oc_xxx 或 ou_xxx）"
                value={fsDefaultChatId}
                onChange={(e) => setFsDefaultChatId(e.target.value)}
              />
            </div>
            <input
              className="input"
              style={{ width: '100%', marginBottom: 6 }}
              placeholder="允许触发入站的白名单 chat_id / open_id（逗号分隔；留空默认仅允许上方 ID）"
              value={fsAllowedIds}
              onChange={(e) => setFsAllowedIds(e.target.value)}
            />
          </>
        )}
      </div>

      {/* Configurable Output Format */}
      <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(128,128,128,0.2)' }}>
        <div className="row" style={{ marginBottom: 6 }}>
          <strong style={{ fontSize: 13 }}>输出内容与清洗格式</strong>
          <select
            className="input"
            style={{ width: 190 }}
            value={cfg.outputFormat.mode}
            disabled={busy}
            onChange={(e) =>
              savePatch({
                imBridge: {
                  outputFormat: {
                    ...cfg.outputFormat,
                    mode: e.target.value as ImOutputContentMode,
                  },
                },
              })
            }
          >
            <option value="clean">纯净正文（推荐）</option>
            <option value="raw">完整原文（含思考块与全部标签）</option>
            <option value="summary">仅本轮记忆摘要</option>
          </select>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 10px', fontSize: 12 }}>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.includeThinking}
              disabled={busy}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, includeThinking: e.target.checked } },
                })
              }
            />
            <span>附带思考块 (&lt;think&gt;)</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.includeHeader}
              disabled={busy}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, includeHeader: e.target.checked } },
                })
              }
            />
            <span>附带角色与楼层标题</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.includeStats}
              disabled={busy}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, includeStats: e.target.checked } },
                })
              }
            />
            <span>附带角色状态栏</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.includeOptions}
              disabled={busy}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, includeOptions: e.target.checked } },
                })
              }
            />
            <span>附带可选行动项</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.includeSummary}
              disabled={busy || cfg.outputFormat.mode === 'summary'}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, includeSummary: e.target.checked } },
                })
              }
            />
            <span>末尾附带记忆摘要</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.stripHtmlWidgets}
              disabled={busy || cfg.outputFormat.mode === 'raw'}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, stripHtmlWidgets: e.target.checked } },
                })
              }
            />
            <span>剥离 HTML/样式美化块</span>
          </label>
          <label className="row" style={{ justifyContent: 'flex-start', gap: 6 }}>
            <input
              type="checkbox"
              checked={cfg.outputFormat.stripCustomTags}
              disabled={busy || cfg.outputFormat.mode === 'raw'}
              onChange={(e) =>
                savePatch({
                  imBridge: { outputFormat: { ...cfg.outputFormat, stripCustomTags: e.target.checked } },
                })
              }
            />
            <span>剥离残留自定义标签</span>
          </label>
        </div>

        <div className="row" style={{ marginTop: 6 }}>
          <span className="muted">状态栏详略度</span>
          <select
            className="input"
            style={{ width: 210 }}
            value={cfg.outputFormat.statsDetail ?? 'mvu'}
            disabled={busy || !cfg.outputFormat.includeStats}
            onChange={(e) =>
              savePatch({
                imBridge: {
                  outputFormat: {
                    ...cfg.outputFormat,
                    statsDetail: e.target.value as ImStatsDetailLevel,
                  },
                },
              })
            }
          >
            <option value="mvu">完整 MVU 状态栏（推荐 · 紧凑分栏）</option>
            <option value="basic">仅 5 项基础摘要（时辰/地点/情绪等）</option>
          </select>
        </div>

        <div className="row" style={{ marginTop: 6 }}>
          <span className="muted">单段最大字数（超长自动按段落切分，500–4096）</span>
          <input
            type="number"
            className="input"
            style={{ width: 80 }}
            min={500}
            max={4096}
            step={100}
            value={maxChunkDraft}
            onChange={(e) => setMaxChunkDraft(e.target.value)}
          />
        </div>
      </div>

      <div className="row" style={{ marginTop: 10, justifyContent: 'flex-end', gap: 6 }}>
        <button
          className="btn btn-xs btn-primary"
          disabled={busy}
          onClick={() => void saveChannelDetails()}
        >
          {busy ? '保存中...' : '保存通道与凭据'}
        </button>
        <button
          className="btn btn-xs"
          disabled={busy || testing}
          onClick={async () => {
            setTesting(true);
            try {
              await onTestSend();
            } finally {
              setTesting(false);
            }
          }}
        >
          {testing ? '发送中...' : '发送测试消息'}
        </button>
      </div>

      <details style={{ marginTop: 8 }}>
        <summary className="muted" style={{ cursor: 'pointer', fontSize: 12 }}>
          启用 Sidecar 后台常驻（关闭侧边栏也能全天候收发）
        </summary>
        <div className="muted" style={{ fontSize: 12, marginTop: 6, lineHeight: 1.55 }}>
          <div>
            1. 在 <code>~/.gemini/config/config.json</code> 中启用插件自带的 Sidecar（重启 Antigravity App 后自动后台常驻并接管入站）：
          </div>
          <pre
            style={{
              margin: '6px 0',
              padding: 8,
              borderRadius: 6,
              background: 'rgba(0,0,0,0.22)',
              overflowX: 'auto',
              fontSize: 11,
            }}
          >
            {SIDECAR_CONFIG_SNIPPET}
          </pre>
          <div>
            2. 若暂不启用 Sidecar，选择「自动双模式」或「仅侧边栏中继」并保持本侧边栏打开，同样支持四平台免域名双向收发。
          </div>
          <div>
            3. <strong>飞书</strong>：开放平台「事件与回调」选<strong>使用长连接接收事件</strong>并订阅 <code>im.message.receive_v1</code>。
          </div>
          <div>
            4. <strong>Discord</strong>：默认全宽大字正文模式，也可切换 Embed 书卷卡片（带头像附件）或极简纯文本；支持 <code>||防剧透思考块||</code>、无序状态栏、有序可选行动 + 原生交互按钮及 <code>⏳/✅</code> 回执（缺权限会自动静默跳过）。手机端快捷指令：<code>/help</code>、<code>/status</code>、<code>/mvu</code>、<code>/last</code>、<code>/rollback</code>、<code>/cards</code>、<code>/slots</code>、<code>/format</code>。
          </div>
          <div>
            5. <strong>Matrix（隐私/自托管）</strong>：推荐使用自建 Synapse / Conduit 的<strong>非加密私密房间</strong>直连；若房间启用了 E2EE 端到端加密，可将 Homeserver 地址指向本地 <code>Pantalaimon</code> E2EE 代理（如 <code>http://127.0.0.1:8008</code>）。
          </div>
        </div>
      </details>
    </div>
  );
}
