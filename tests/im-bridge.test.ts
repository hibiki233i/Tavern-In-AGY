import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractTurnOptions, formatImTurnOutput, splitImMessageChunks } from '../src/core/im-formatter.js';
import {
  buildDiscordMvuEmbed,
  buildDiscordTurnPayloads,
  formatProseForDiscord,
} from '../src/core/discord-formatter.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { TavernStorage } from '../src/core/storage.js';
import { resolveImBridgeConfig } from '../src/core/types.js';
import {
  extractFeishuTextContent,
  ImInboundListener,
  isImChatAllowed,
  resolveDiscordGatewayUrl,
  resolveMatrixHomeserverUrl,
  resolveTelegramBaseUrl,
  stripDiscordBotMention,
} from '../src/agy/im-channels.js';
import {
  handleDiscordComponentInteraction,
  tryHandleImSlashCommand,
} from '../src/agy/im-commands.js';
import {
  buildSanitizedImBridgeStatus,
  dispatchImTurnOutput,
  enqueueInboundImMessage,
  popNextReadyInboundMessage,
  sendImTestMessage,
} from '../src/agy/im-dispatcher.js';
import {
  ImBridgeSidecarRunner,
  resolveAgentApiCommand,
  unwrapAgentApiBatchShim,
} from '../src/agy/im-bridge-sidecar.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];

function createTempStorage(): TavernStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-im-bridge-'));
  tempDirs.push(dir);
  return new TavernStorage(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('IM output formatter', () => {
  const sampleTurn = {
    index: 3,
    userMessage: '推开门走进酒馆',
    narrative: [
      '<think>需要先描写壁炉火光，再展示老板娘的表情变化。</think>',
      '<story>暖黄的炉火映在橡木吧台上，她抬眼朝你微微一笑。</story>',
      '<details><summary>状态栏</summary><div class="hud"><style>.hud{color:red}</style><script>alert(1)</script>HP: 100</div></details>',
      '<StatusPlaceHolderImpl/>',
      '<custom_meta>hidden</custom_meta>',
    ].join('\n'),
    displayNarrative: [
      '<think>需要先描写壁炉火光，再展示老板娘的表情变化。</think>',
      '<story>暖黄的炉火映在橡木吧台上，她抬眼朝你微微一笑。</story>',
      '<update>_.set("好感", 15)</update>',
      '<StatusPlaceHolderImpl/>',
    ].join('\n'),
    memorySummary: '玩家走进酒馆，老板娘在炉火旁微笑迎接。',
    statsSnapshot: {
      timeOfDay: '黄昏',
      location: '橡木酒馆',
      mood: '愉快',
      outfit: '亚麻围裙',
      affection: 15,
    },
    options: [
      { label: '寒暄', category: '对话', text: '坐到吧台前点一杯麦酒' },
      { label: '观察', category: '探索', text: '打量角落里的陌生旅人' },
    ],
  };

  it('strips thinking, HTML widgets, MVU placeholders, and custom tags in clean mode', () => {
    const res = formatImTurnOutput({
      turn: sampleTurn,
      charName: '林晚',
      format: {
        mode: 'clean',
        includeThinking: false,
        includeHeader: true,
        includeStats: true,
        includeOptions: true,
        includeSummary: true,
        stripHtmlWidgets: true,
        stripCustomTags: true,
      },
    });

    expect(res.text).toContain('✦ 林晚 · 第 #3 楼');
    expect(res.text).toContain('暖黄的炉火映在橡木吧台上，她抬眼朝你微微一笑。');
    expect(res.text).toContain('【状态】时辰：黄昏 · 地点：橡木酒馆 · 情绪：愉快 · 衣着：亚麻围裙 · 好感：15');
    expect(res.text).toContain('1. [寒暄] 坐到吧台前点一杯麦酒');
    expect(res.text).toContain('【本轮摘要】玩家走进酒馆，老板娘在炉火旁微笑迎接。');
    expect(res.text).not.toContain('需要先描写壁炉火光');
    expect(res.text).not.toContain('alert(1)');
    expect(res.text).not.toContain('StatusPlaceHolderImpl');
    expect(res.text).not.toContain('_.set');
  });

  it('includes thinking blocks when includeThinking is enabled in clean mode', () => {
    const res = formatImTurnOutput({
      turn: sampleTurn,
      charName: '林晚',
      format: { mode: 'clean', includeThinking: true, includeHeader: false },
    });

    expect(res.thinkingExtracted).toEqual(['需要先描写壁炉火光，再展示老板娘的表情变化。']);
    expect(res.text).toContain('【思考过程】');
    expect(res.text).toContain('需要先描写壁炉火光，再展示老板娘的表情变化。');
    expect(res.text).toContain('暖黄的炉火映在橡木吧台上');
  });

  it('preserves full original text including tags in raw mode', () => {
    const res = formatImTurnOutput({
      turn: sampleTurn,
      charName: '林晚',
      format: { mode: 'raw', includeHeader: false, includeOptions: false },
    });

    expect(res.text).toContain('<think>需要先描写壁炉火光');
    expect(res.text).toContain('<update>_.set("好感", 15)</update>');
    expect(res.text).toContain('<StatusPlaceHolderImpl/>');
  });

  it('outputs only memory summary in summary mode', () => {
    const res = formatImTurnOutput({
      turn: sampleTurn,
      charName: '林晚',
      format: { mode: 'summary', includeHeader: true, includeOptions: false, includeStats: false },
    });

    expect(res.text).toBe('✦ 林晚 · 第 #3 楼\n\n玩家走进酒馆，老板娘在炉火旁微笑迎接。');
  });

  it('splits long text cleanly into chunks within maxChunkChars without pagination markers', () => {
    const paragraph = '这是一段足够长的剧情正文内容，用于验证按段落边界分段的能力。'.repeat(12);
    const longText = [paragraph, paragraph, paragraph, paragraph].join('\n\n');
    const chunks = splitImMessageChunks(longText, 600);

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(600);
      expect(chunk).not.toMatch(/\[\d+\/\d+\]$/);
    }
  });
});

describe('IM security, secrets isolation, and whitelist', () => {
  it('isolates secrets into im-secrets.json and never exposes them in config or sanitized status', () => {
    const storage = createTempStorage();
    storage.saveConfig({
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'telegram',
        telegram: { apiBaseUrl: 'https://api.telegram.org', defaultChatId: '10001', allowedChatIds: [] },
      }),
    });
    storage.saveImSecrets({
      telegramBotToken: '999999:SUPER_SECRET_TOKEN',
      feishuAppSecret: 'feishu_super_secret_xyz',
      discordBotToken: 'discord_secret_bot_token_123',
      matrixAccessToken: 'syt_matrix_secret_token_456',
    });

    const rawConfigText = fs.readFileSync(path.join(storage.rootDir, 'config.json'), 'utf8');
    expect(rawConfigText).not.toContain('SUPER_SECRET_TOKEN');
    expect(rawConfigText).not.toContain('feishu_super_secret_xyz');
    expect(rawConfigText).not.toContain('discord_secret_bot_token_123');
    expect(rawConfigText).not.toContain('syt_matrix_secret_token_456');

    const status = buildSanitizedImBridgeStatus(storage);
    const statusJson = JSON.stringify(status);
    expect(status.hasTelegramToken).toBe(true);
    expect(status.hasFeishuSecret).toBe(true);
    expect(status.hasDiscordToken).toBe(true);
    expect(status.hasMatrixToken).toBe(true);
    expect(statusJson).not.toContain('SUPER_SECRET_TOKEN');
    expect(statusJson).not.toContain('feishu_super_secret_xyz');
    expect(statusJson).not.toContain('discord_secret_bot_token_123');
    expect(statusJson).not.toContain('syt_matrix_secret_token_456');
  });

  it('fails closed on inbound whitelist when unconfigured and checks SSRF on Telegram base URL', () => {
    const emptyCfg = resolveImBridgeConfig({ enabled: true, provider: 'telegram' });
    expect(isImChatAllowed('telegram', ['12345'], emptyCfg)).toBe(false);

    const allowedCfg = resolveImBridgeConfig({
      enabled: true,
      provider: 'telegram',
      telegram: { apiBaseUrl: 'https://api.telegram.org', defaultChatId: '10001', allowedChatIds: ['20002'] },
    });
    expect(isImChatAllowed('telegram', ['10001'], allowedCfg)).toBe(true);
    expect(isImChatAllowed('telegram', ['20002'], allowedCfg)).toBe(true);
    expect(isImChatAllowed('telegram', ['99999'], allowedCfg)).toBe(false);

    expect(resolveTelegramBaseUrl('http://169.254.169.254/latest').ok).toBe(false);
    expect(resolveTelegramBaseUrl('https://api.telegram.org').ok).toBe(true);
    expect(extractFeishuTextContent('text', JSON.stringify({ text: '@_user_1 去酒馆看看' }))).toBe('去酒馆看看');
  });
});

describe('IM outbound dispatch & inbound serial queue + Sidecar integration', () => {
  it('dispatches outbound Telegram turn and respects onlyReplyToImTurns filter', async () => {
    const storage = createTempStorage();
    storage.saveConfig({
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'telegram',
        outboundEnabled: true,
        onlyReplyToImTurns: true,
        telegram: { apiBaseUrl: 'https://api.telegram.org', defaultChatId: '10001', allowedChatIds: ['10001'] },
      }),
    });
    storage.saveImSecrets({ telegramBotToken: '12345:TEST_TOKEN' });

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 }),
    );

    // Local UI turn should be skipped when onlyReplyToImTurns = true
    const skipped = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-1', index: 1, narrative: '本地测试正文' },
        charName: '林晚',
        turnSource: 'ui',
      },
      fetchMock as unknown as typeof fetch,
    );
    expect(skipped.skipped).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // IM-triggered turn should be sent back to origin chatId
    const sent = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-2', index: 2, narrative: '<think>思考</think>\n夜色渐深，灯火通明。' },
        charName: '林晚',
        turnSource: 'im',
        turnImTarget: { provider: 'telegram', chatId: '88888' },
      },
      fetchMock as unknown as typeof fetch,
    );
    expect(sent.ok).toBe(true);
    expect(sent.chunksSent).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/bot12345:TEST_TOKEN/sendMessage');
    const body = JSON.parse(String(init.body)) as { chat_id: string; text: string };
    expect(body.chat_id).toBe('88888');
    expect(body.text).toContain('夜色渐深，灯火通明。');
    expect(body.text).not.toContain('思考');

    const testRes = await sendImTestMessage(storage, fetchMock as unknown as typeof fetch);
    expect(testRes.ok).toBe(true);
  });

  it('deduplicates inbound messages, serializes while director is busy, and triggers clean PreInvocation handshake', async () => {
    const storage = createTempStorage();
    storage.saveCard({
      id: 'card-1',
      name: '林晚',
      description: '酒馆老板娘',
      personality: '温和',
      scenario: '雨夜酒馆',
      firstMessage: '欢迎光临。',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({
      enabled: true,
      activeCardId: 'card-1',
      directorMode: true,
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'telegram',
        inboundMode: 'auto',
        inboundEnabled: true,
        outboundEnabled: true,
        telegram: { apiBaseUrl: 'https://api.telegram.org', defaultChatId: '10001', allowedChatIds: ['10001'] },
      }),
    });
    storage.saveImSecrets({ telegramBotToken: '12345:TEST_TOKEN' });

    // 1. Bind `/rp` in conversation 'conv-rp-1' -> records activeRpConversationId
    handlePreInvocation({ conversationId: 'conv-rp-1', lastUserInput: '/rp' }, storage);
    expect(storage.getSession('default').activeRpConversationId).toBe('conv-rp-1');

    // 2. Enqueue inbound IM message + duplicate
    const first = enqueueInboundImMessage(storage, {
      id: 'tg-1-10',
      provider: 'telegram',
      chatId: '10001',
      messageId: '10',
      text: '点一杯热红酒',
      receivedAt: Date.now(),
    });
    const dup = enqueueInboundImMessage(storage, {
      id: 'tg-1-10',
      provider: 'telegram',
      chatId: '10001',
      messageId: '10',
      text: '点一杯热红酒',
      receivedAt: Date.now(),
    });
    expect(first.accepted).toBe(true);
    expect(dup.accepted).toBe(false);

    // 3. While director is busy ('dispatched'), queue must NOT pop (prevents concurrent MVU/JSONL corruption)
    const busyShared = storage.getSession('default');
    busyShared.directorTurnState = 'dispatched';
    busyShared.pendingDirectorInputAt = Date.now();
    storage.saveSession(busyShared);
    expect(popNextReadyInboundMessage(storage)).toBeNull();

    // 4. Once previous turn commits, Sidecar pumps the message via stagedSidePaneInput + agentapi placeholder
    busyShared.directorTurnState = 'committed';
    storage.saveSession(busyShared);

    const invoked: Array<{ convId: string; msg: string }> = [];
    const runner = new ImBridgeSidecarRunner(
      storage,
      async (convId, msg) => {
        invoked.push({ convId, msg });
      },
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
    );

    const pumped = await runner.pumpOnce();
    expect(pumped).toBe(true);
    expect(invoked).toEqual([{ convId: 'conv-rp-1', msg: '第 #1 楼 · 开始演绎' }]);

    // 5. Verify PreInvocation recognizes the placeholder and promotes real IM text cleanly
    const hookOut = handlePreInvocation(
      { conversationId: 'conv-rp-1', lastUserInput: invoked[0].msg },
      storage,
    );
    expect(hookOut.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('[Story Director · Turn Router]');
    const afterHookShared = storage.getSession('default');
    expect(afterHookShared.pendingDirectorInput).toBe('点一杯热红酒');
    expect(afterHookShared.lastUserInputForCommit).toBe('点一杯热红酒');
    expect(afterHookShared.lastTurnSource).toBe('im');
    expect(afterHookShared.lastTurnImTarget?.chatId).toBe('10001');
  });

  it('arbitrates effectiveOwner cleanly between Sidecar heartbeat and Sidebar Relay', () => {
    const storage = createTempStorage();
    storage.saveConfig({
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'feishu',
        inboundMode: 'auto',
        inboundEnabled: true,
      }),
    });

    // Only relay online -> relay owns inbound
    storage.updateImRuntime((cur) => ({ ...cur, relayHeartbeatAt: Date.now(), sidecarHeartbeatAt: undefined }));
    expect(buildSanitizedImBridgeStatus(storage).effectiveOwner).toBe('relay');

    // Sidecar comes online -> sidecar takes over automatically in auto mode
    storage.updateImRuntime((cur) => ({ ...cur, sidecarHeartbeatAt: Date.now() }));
    expect(buildSanitizedImBridgeStatus(storage).effectiveOwner).toBe('sidecar');
  });
});

describe('Discord & Matrix channel adapters', () => {
  it('enforces Discord 2000-char limit by auto-rechunking, validates whitelist & gateway SSRF', async () => {
    const storage = createTempStorage();
    const cfg = resolveImBridgeConfig({
      enabled: true,
      provider: 'discord',
      outboundEnabled: true,
      outputFormat: {
        mode: 'clean',
        includeThinking: false,
        includeHeader: false,
        includeStats: false,
        includeOptions: false,
        includeSummary: false,
        stripHtmlWidgets: true,
        stripCustomTags: true,
        maxChunkChars: 3800,
      },
      discord: {
        apiBaseUrl: 'https://discord.com/api/v10',
        defaultChannelId: 'chan-123',
        allowedChannelIds: ['chan-123'],
        allowedUserIds: ['user-42'],
        useEmbeds: false,
        enableButtons: false,
        enableTypingFeedback: false,
      },
    });
    storage.saveConfig({ imBridge: cfg });
    storage.saveImSecrets({ discordBotToken: 'DC_TOKEN_XYZ' });

    expect(isImChatAllowed('discord', ['chan-123'], cfg, 'user-42')).toBe(true);
    expect(isImChatAllowed('discord', ['chan-123'], cfg, 'stranger-99')).toBe(false);
    expect(isImChatAllowed('discord', ['other-chan'], cfg, 'user-42')).toBe(false);
    expect(stripDiscordBotMention('<@!777> 去吧台点一杯酒', '777')).toBe('去吧台点一杯酒');
    expect(resolveDiscordGatewayUrl('wss://gateway.discord.gg').ok).toBe(true);
    expect(resolveDiscordGatewayUrl('ws://169.254.169.254/gw').ok).toBe(false);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));
    const longProse = '微雨敲打着橡木酒馆的窗棂，炉火噼啪作响。'.repeat(160); // > 3000 chars
    const res = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-dc-1', index: 1, narrative: longProse },
        charName: '林晚',
        turnSource: 'im',
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(res.ok).toBe(true);
    expect(res.chunksSent).toBeGreaterThanOrEqual(2);
    for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      const [url, init] = call;
      expect(url).toBe('https://discord.com/api/v10/channels/chan-123/messages');
      expect((init.headers as Record<string, string>).Authorization).toBe('Bot DC_TOKEN_XYZ');
      const body = JSON.parse(String(init.body)) as { content: string };
      expect(body.content.length).toBeLessThanOrEqual(2000);
    }
  });

  it('supports self-hosted Matrix outbound PUT and /sync baseline + live message intake', async () => {
    const storage = createTempStorage();
    const cfg = resolveImBridgeConfig({
      enabled: true,
      provider: 'matrix',
      outboundEnabled: true,
      inboundEnabled: true,
      matrix: {
        homeserverUrl: 'http://127.0.0.1:8008',
        botUserId: '@bot:local.matrix',
        defaultRoomId: '!room1:local.matrix',
        allowedRoomIds: ['!room1:local.matrix'],
        allowedSenderIds: ['@me:local.matrix'],
        syncTimeoutMs: 5000,
      },
    });
    storage.saveConfig({ imBridge: cfg });
    storage.saveImSecrets({ matrixAccessToken: 'syt_local_token' });

    // Local self-hosted Matrix / Pantalaimon proxy is allowed; cloud metadata SSRF is blocked
    expect(resolveMatrixHomeserverUrl('http://127.0.0.1:8008').ok).toBe(true);
    expect(resolveMatrixHomeserverUrl('http://169.254.169.254').ok).toBe(false);
    expect(isImChatAllowed('matrix', ['!room1:local.matrix'], cfg, '@me:local.matrix')).toBe(true);
    expect(isImChatAllowed('matrix', ['!room1:local.matrix'], cfg, '@other:local.matrix')).toBe(false);

    // 1. Test outbound Matrix PUT
    const outboundFetch = vi.fn(async () => new Response(JSON.stringify({ event_id: '$ev1' }), { status: 200 }));
    const sendRes = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-mx-1', index: 1, narrative: '你好，欢迎来到私密自托管酒馆。' },
        charName: '林晚',
        turnSource: 'im',
      },
      outboundFetch as unknown as typeof fetch,
    );
    expect(sendRes.ok).toBe(true);
    const [putUrl, putInit] = outboundFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(putUrl).toContain('http://127.0.0.1:8008/_matrix/client/v3/rooms/!room1%3Alocal.matrix/send/m.room.message/');
    expect(putInit.method).toBe('PUT');
    expect((putInit.headers as Record<string, string>).Authorization).toBe('Bearer syt_local_token');

    // 2. Test Matrix /sync: baseline sync skips old history, second sync delivers new user message & ignores self echo
    const received: Array<{ text: string; messageId: string }> = [];
    const batches: string[] = [];
    let syncCall = 0;
    let stopListener: (() => void) | null = null;

    const syncFetch = vi.fn(async (url: string) => {
      syncCall += 1;
      if (syncCall === 1) {
        expect(url).toContain('timeout=0');
        return new Response(
          JSON.stringify({
            next_batch: 'batch_1',
            rooms: {
              join: {
                '!room1:local.matrix': {
                  timeline: {
                    events: [
                      {
                        type: 'm.room.message',
                        event_id: '$old_history',
                        sender: '@me:local.matrix',
                        content: { msgtype: 'm.text', body: '旧历史消息不应重放' },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (syncCall === 2) {
        expect(url).toContain('since=batch_1');
        return new Response(
          JSON.stringify({
            next_batch: 'batch_2',
            rooms: {
              join: {
                '!room1:local.matrix': {
                  timeline: {
                    events: [
                      {
                        type: 'm.room.message',
                        event_id: '$self_echo',
                        sender: '@bot:local.matrix',
                        content: { msgtype: 'm.text', body: 'Bot 自己的回声应忽略' },
                      },
                      {
                        type: 'm.room.message',
                        event_id: '$new_user_msg',
                        sender: '@me:local.matrix',
                        content: { msgtype: 'm.text', body: '推开地窖暗门' },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      stopListener?.();
      return new Response(JSON.stringify({ next_batch: 'batch_2' }), { status: 200 });
    });

    const listener = new ImInboundListener(
      {
        onMessage: (msg) => {
          received.push({ text: msg.text, messageId: msg.messageId });
        },
        onMatrixNextBatch: (b) => batches.push(b),
      },
      syncFetch as unknown as typeof fetch,
    );
    stopListener = () => listener.stop();
    listener.start(cfg, storage.getImSecrets());

    await vi.waitFor(() => {
      expect(received).toHaveLength(1);
    }, { timeout: 2000 });
    listener.stop();

    expect(received).toEqual([{ text: '推开地窖暗门', messageId: '$new_user_msg' }]);
    expect(batches).toContain('batch_1');
    expect(batches).toContain('batch_2');
  });

  it('unwraps Windows agentapi.bat shim directly to native language_server.exe', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-agentapi-shim-'));
    tempDirs.push(dir);
    const fakeExe = path.join(dir, 'language_server.exe');
    const fakeBat = path.join(dir, 'agentapi.bat');
    fs.writeFileSync(fakeExe, '');
    fs.writeFileSync(fakeBat, `@echo off\r\n"${fakeExe}" agentapi %*\r\n`, 'utf8');

    expect(unwrapAgentApiBatchShim(fakeBat)).toEqual({
      command: fakeExe,
      prefixArgs: ['agentapi'],
    });

    const resolved = resolveAgentApiCommand({ PATH: dir }, 'win32');
    expect(resolved).toEqual({
      command: fakeExe,
      prefixArgs: ['agentapi'],
    });
  });

  it('builds Discord Embed cards with dialogue quoting, spoiler thinking, avatar attachment, stats, and buttons', () => {
    const quoted = formatProseForDiscord(
      '她抬头看了一眼。\n「晚安，旅人。」\n```\n「代码块内不应加引用」\n```',
      { quoteDialogue: true },
    );
    expect(quoted).toContain('> 「晚安，旅人。」');
    expect(quoted).toContain('\n「代码块内不应加引用」\n');

    const tinyPngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const longParagraph = '细雨落在玻璃窗上，远处的园区灯火温柔地亮着。'.repeat(130); // ~2860 chars
    const payloads = buildDiscordTurnPayloads({
      turn: {
        turnId: 'turn-rich-1',
        index: 5,
        narrative: `<think>先铺垫氛围。\n再推进关系。</think>\n「你来了。」\n\n${longParagraph}\n\n${longParagraph}`,
        memorySummary: '雨夜在园区外重逢。',
        statsSnapshot: { location: '科技园区', timeOfDay: '傍晚', mood: '欣喜', affection: 62 },
        options: [
          { label: '递花', category: '行动', text: '把玫瑰花递给她' },
          { label: '微笑', category: '对话', text: '远远朝她挥手' },
        ],
        createdAt: '2026-12-12T10:00:00.000Z',
      },
      charName: '苏澄',
      avatarDataUrl: tinyPngBase64,
      format: {
        mode: 'clean',
        includeThinking: true,
        includeHeader: true,
        includeStats: true,
        includeOptions: true,
        includeSummary: true,
        maxChunkChars: 3800,
      },
      discord: {
        useEmbeds: true,
        quoteDialogue: true,
        spoilerThinking: true,
        attachAvatar: true,
        enableButtons: true,
      },
    });

    // Multi-page continuity: >= 2 Embed cards
    expect(payloads.length).toBeGreaterThanOrEqual(2);
    // First card has title, spoiler thinking, quoted dialogue, avatar thumbnail & attachment, NO buttons/stats
    const first = payloads[0];
    expect(first.embeds?.[0]?.title).toContain('苏澄 · 第 #5 楼');
    expect(first.embeds?.[0]?.description).toContain('||先铺垫氛围。||');
    expect(first.embeds?.[0]?.description).toContain('> 「你来了。」');
    expect(first.embeds?.[0]?.thumbnail?.url).toBe('attachment://avatar.png');
    expect(first.attachment?.filename).toBe('avatar.png');
    expect(first.components).toBeUndefined();

    // Last card has unordered-list stats field, ordered-list options field (preserving newlines), summary footer, timestamp, and 2 Action Rows
    const last = payloads[payloads.length - 1];
    expect(last.embeds?.[0]?.title).toBeUndefined();
    expect(last.attachment).toBeUndefined();
    const statsField = last.embeds?.[0]?.fields?.find((f) => f.name === '📊 当前状态');
    expect(statsField?.inline).toBe(false);
    expect(statsField?.value).toBe(
      '- **时辰**：傍晚\n- **地点**：科技园区\n- **情绪**：欣喜\n- **好感**：62',
    );
    const optionsField = last.embeds?.[0]?.fields?.find((f) => f.name === '🧭 可选行动');
    expect(optionsField?.inline).toBe(false);
    expect(optionsField?.value).toBe(
      '1. **递花**：把玫瑰花递给她\n2. **微笑**：远远朝她挥手',
    );
    expect(last.embeds?.[0]?.footer?.text).toContain('雨夜在园区外重逢');
    expect(last.components?.length).toBe(2);
    expect(last.components?.[0]?.components[0]?.custom_id).toBe('tavern:opt:turn-rich-1:0');
    expect(last.components?.[1]?.components.map((b) => b.custom_id)).toEqual([
      'tavern:mvu:turn-rich-1',
      'tavern:think:turn-rich-1',
      'tavern:rollback:turn-rich-1',
    ]);
  });

  it('sends multipart avatar Embed + swaps ⏳ to ✅ reaction and handles mobile commands & button interactions', async () => {
    const storage = createTempStorage();
    const tinyPngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    storage.saveCard({
      id: 'card-a',
      name: '苏澄',
      description: '测试角色',
      personality: '温柔',
      scenario: '园区',
      firstMessage: '你好。',
      systemPrompt: '',
      postHistoryInstructions: '',
      avatarDataUrl: tinyPngBase64,
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveCard({
      id: 'card-b',
      name: '林晚',
      description: '测试角色2',
      personality: '开朗',
      scenario: '酒馆',
      firstMessage: '欢迎光临。',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({
      enabled: true,
      activeCardId: 'card-a',
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'discord',
        outboundEnabled: true,
        inboundEnabled: true,
        discord: {
          apiBaseUrl: 'https://discord.com/api/v10',
          defaultChannelId: 'chan-1',
          allowedChannelIds: ['chan-1'],
          allowedUserIds: ['u-1'],
          useEmbeds: true,
          attachAvatar: true,
          enableButtons: true,
          enableTypingFeedback: true,
        },
      }),
    });
    storage.saveImSecrets({ discordBotToken: 'DC_SECRET' });

    const storyLog = new StoryLogStore(storage.rootDir);
    const turn = storyLog.appendTurn('card-a', {
      userMessage: '去花店买花',
      narrative: '<think>内心欣喜</think>\n「这束花真好看。」',
      statsSnapshot: { location: '花店', affection: 20 },
      statData: { 好感度: 20 },
      options: [{ label: '回应', category: '对话', text: '笑着说送给你的' }],
    });

    // 1. Outbound multipart Embed + reaction swap
    const calls: Array<{ url: string; method: string; isForm: boolean }> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', isForm: init?.body instanceof FormData });
      return new Response(JSON.stringify({ id: 'm-100' }), { status: 200 });
    });

    const outRes = await dispatchImTurnOutput(
      storage,
      {
        turn,
        charName: '苏澄',
        avatarDataUrl: tinyPngBase64,
        turnSource: 'im',
        turnImTarget: { provider: 'discord', chatId: 'chan-1', replyToMessageId: 'user-msg-9' },
      },
      mockFetch as unknown as typeof fetch,
    );
    expect(outRes.ok).toBe(true);
    await vi.waitFor(() => {
      expect(calls.length).toBeGreaterThanOrEqual(3);
    });
    expect(calls[0]).toMatchObject({
      url: 'https://discord.com/api/v10/channels/chan-1/messages',
      method: 'POST',
      isForm: true,
    });
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/reactions/%E2%8F%B3/@me'))).toBe(true);
    expect(calls.some((c) => c.method === 'PUT' && c.url.includes('/reactions/%E2%9C%85/@me'))).toBe(true);

    // 2. Discord button interactions: MVU ephemeral, Option click enqueues next turn, Rollback
    const interactionReplies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const interFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        interactionReplies.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await handleDiscordComponentInteraction(
      storage,
      { id: 'int-1', token: 'tok-1', channelId: 'chan-1', userId: 'u-1', customId: `tavern:mvu:${turn.turnId}` },
      { fetchImpl: interFetch as unknown as typeof fetch },
    );
    expect(interactionReplies[0]?.body).toMatchObject({ type: 4 });
    expect((interactionReplies[0]?.body.data as { flags?: number }).flags).toBe(64);

    let enqueuedFlag = false;
    await handleDiscordComponentInteraction(
      storage,
      { id: 'int-2', token: 'tok-2', channelId: 'chan-1', userId: 'u-1', customId: `tavern:opt:${turn.turnId}:0` },
      {
        onEnqueued: () => {
          enqueuedFlag = true;
        },
        fetchImpl: interFetch as unknown as typeof fetch,
      },
    );
    expect(enqueuedFlag).toBe(true);
    expect(popNextReadyInboundMessage(storage)?.text).toBe('笑着说送给你的');

    // 3. Mobile slash commands: /format & /card & /rollback
    const cmdHandledFormat = await tryHandleImSlashCommand(
      storage,
      { id: 'cmd-1', provider: 'discord', chatId: 'chan-1', messageId: 'm1', text: '/format raw think=on embed=off', receivedAt: Date.now() },
      interFetch as unknown as typeof fetch,
    );
    expect(cmdHandledFormat).toBe(true);
    expect(storage.getConfig().imBridge?.outputFormat.mode).toBe('raw');
    expect(storage.getConfig().imBridge?.outputFormat.includeThinking).toBe(true);
    expect(storage.getConfig().imBridge?.discord.useEmbeds).toBe(false);

    const cmdHandledRollback = await tryHandleImSlashCommand(
      storage,
      { id: 'cmd-2', provider: 'discord', chatId: 'chan-1', messageId: 'm2', text: '/rollback', receivedAt: Date.now() },
      interFetch as unknown as typeof fetch,
    );
    expect(cmdHandledRollback).toBe(true);
    expect(storyLog.countTurns('card-a')).toBe(0);

    const cmdHandledCard = await tryHandleImSlashCommand(
      storage,
      { id: 'cmd-3', provider: 'discord', chatId: 'chan-1', messageId: 'm3', text: '/card 林晚', receivedAt: Date.now() },
      interFetch as unknown as typeof fetch,
    );
    expect(cmdHandledCard).toBe(true);
    expect(storage.getConfig().activeCardId).toBe('card-b');
  });

  it('caps Discord Embed UTF-8 byte length and falls back cleanly on HTTP 413 Request entity too large', async () => {
    const chineseProse = '夹菜喂给她吃，窗外的霓虹灯光映在她微红的耳尖上。'.repeat(200); // ~4800 chars, ~14400 UTF-8 bytes
    const payloads = buildDiscordTurnPayloads({
      turn: {
        turnId: 'turn-413-1',
        index: 34,
        narrative: chineseProse,
      },
      charName: '苏澄',
      format: { mode: 'clean', maxChunkChars: 3800 },
      discord: { useEmbeds: true },
    });

    expect(payloads.length).toBeGreaterThanOrEqual(3);
    for (const p of payloads) {
      const bytes = Buffer.byteLength(p.embeds?.[0]?.description ?? '', 'utf8');
      expect(bytes).toBeLessThanOrEqual(6800);
    }

    // Simulate HTTP 413 on multipart upload -> automatic fallback to pure JSON without attachment succeeds
    const storage = createTempStorage();
    storage.saveConfig({
      enabled: true,
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'discord',
        outboundEnabled: true,
        discord: {
          apiBaseUrl: 'https://discord.com/api/v10',
          defaultChannelId: 'chan-413',
          allowedChannelIds: ['chan-413'],
          allowedUserIds: [],
          useEmbeds: true,
          attachAvatar: true,
          enableTypingFeedback: false,
        },
      }),
    });
    storage.saveImSecrets({ discordBotToken: 'DC_TOKEN' });

    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let attempts = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      attempts += 1;
      if (init?.body instanceof FormData) {
        return new Response(JSON.stringify({ code: 40005, message: 'Request entity too large' }), { status: 413 });
      }
      return new Response(JSON.stringify({ id: `ok-${attempts}` }), { status: 200 });
    });

    const res = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-413-2', index: 35, narrative: '测试 413 降级重发。' },
        charName: '苏澄',
        avatarDataUrl: tinyPng,
        turnSource: 'im',
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(res.ok).toBe(true);
    expect(attempts).toBe(2); // Attempt 1 (multipart 413) -> Attempt 2 (pure JSON 200)
  });

  it('extracts <wave_options> into Discord buttons, strips <wave_plan>/<wave_weather>, and renders full-width prose mode by default', async () => {
    const storage = createTempStorage();
    storage.saveConfig({
      enabled: true,
      activeCardId: 'card-wave',
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'discord',
        outboundEnabled: true,
        inboundEnabled: true,
        discord: {
          apiBaseUrl: 'https://discord.com/api/v10',
          defaultChannelId: 'chan-wave',
          allowedChannelIds: ['chan-wave'],
          allowedUserIds: ['u-1'],
        },
      }),
    });
    storage.saveImSecrets({ discordBotToken: 'DC_TOKEN' });

    const waveNarrative = [
      '<!--wave-clock:2|2|东南沿海城市|常态|常规-->',
      '<wave_plan>内部剧情规划，不应泄露到纯净正文里。</wave_plan>',
      '<content>包间里的灯光温柔地垂落。\n「吃完饭你想去哪儿？」</content>',
      '<wave_weather>阵雨转阴，微风</wave_weather>',
      '<wave_physiology>心跳略微加快</wave_physiology>',
      '<wave_options>',
      '1. **稳步推进**：结账离开粤菜馆，先送她回家休息。',
      '2. **积极行动**：提议顺着滨海路绕去海边散步吹风。',
      '3. **暧昧挑逗**：轻轻帮她拂去发梢的雨珠。',
      '</wave_options>',
      '<UpdateVariable><Analysis>更新天气变量</Analysis><JSONPatch>[{"op":"replace","path":"/weather","value":"阴"}]</JSONPatch></UpdateVariable>',
    ].join('\n');

    const storyLog = new StoryLogStore(storage.rootDir);
    const turn = storyLog.appendTurn('card-wave', {
      userMessage: '问她吃完饭有什么安排',
      narrative: waveNarrative,
      displayNarrative: waveNarrative,
      statsSnapshot: { timeOfDay: '夜晚', location: '粤菜馆', mood: '温柔', affection: 66 },
    });

    // 1. Verify option extraction from <wave_options> even when turn.options is undefined
    const opts = extractTurnOptions(turn);
    expect(opts).toHaveLength(3);
    expect(opts[0]).toEqual({
      label: '稳步推进',
      category: '稳步推进',
      text: '结账离开粤菜馆，先送她回家休息。',
    });

    // 2. Default Discord displayStyle is full-width 'prose' (content, NOT narrow Embed)
    const payloads = buildDiscordTurnPayloads({
      turn,
      charName: '苏澄',
      format: {
        mode: 'clean',
        includeThinking: false,
        includeHeader: true,
        includeStats: true,
        includeOptions: true,
      },
    });

    expect(payloads).toHaveLength(1);
    const msg = payloads[0];
    expect(msg.embeds).toBeUndefined();
    expect(msg.content).toContain('### ✦ 苏澄 · 第 #1 楼');
    expect(msg.content).toContain('> 「吃完饭你想去哪儿？」');
    expect(msg.content).toContain('**📊 当前状态**\n- **时辰**：夜晚\n- **地点**：粤菜馆');
    expect(msg.content).toContain('**🧭 可选行动**\n1. **稳步推进**：结账离开粤菜馆，先送她回家休息。');
    expect(msg.content).not.toContain('wave-clock');
    expect(msg.content).not.toContain('内部剧情规划');
    expect(msg.content).not.toContain('阵雨转阴');
    expect(msg.content).not.toContain('心跳略微加快');
    expect(msg.content).not.toContain('更新天气变量');

    // Verify MVU Embed uses structured fields with compact badges (not raw JSON code block)
    const mvuEmbed = buildDiscordMvuEmbed({
      charName: '苏澄',
      turnIndex: 1,
      sessionState: {
        location: '粤菜馆',
        timeOfDay: '夜晚',
        mood: '温柔',
        outfit: '米色风衣',
        affection: 66,
        inventory: ['玫瑰花'],
        activeGoals: [],
        customFields: {},
        summary: '',
        updatedAt: '2026-12-12T12:00:00.000Z',
      },
      statData: { 角色状态: { 好感度: 66, 心情: '温柔' }, 物品: ['玫瑰花', '雨伞'] },
    });
    expect(mvuEmbed.fields?.some((f) => f.name === '▸ 角色状态' && f.value.includes('`好感度 66`'))).toBe(true);
    expect(mvuEmbed.fields?.some((f) => f.name === '▸ 基础变量' && f.value.includes('- **物品**：玫瑰花、雨伞'))).toBe(true);
    expect(mvuEmbed.description).toContain('- **背包**：玫瑰花');
    expect(JSON.stringify(mvuEmbed)).not.toContain('```json');

    // Compact clickable option buttons + utility buttons (including 💭 思考过程 from <wave_plan>)
    expect(msg.components).toHaveLength(2);
    expect(msg.components?.[0]?.components.map((b) => b.label)).toEqual([
      '1. 稳步推进',
      '2. 积极行动',
      '3. 暧昧挑逗',
    ]);
    expect(msg.components?.[1]?.components.map((b) => b.custom_id)).toEqual([
      `tavern:mvu:${turn.turnId}`,
      `tavern:think:${turn.turnId}`,
      `tavern:rollback:${turn.turnId}`,
    ]);

    // 3. Clicking button #2 enqueues the FULL extracted option text!
    const interFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await handleDiscordComponentInteraction(
      storage,
      { id: 'int-wave-1', token: 'tok', channelId: 'chan-wave', userId: 'u-1', customId: `tavern:opt:${turn.turnId}:1` },
      { fetchImpl: interFetch as unknown as typeof fetch },
    );
    expect(popNextReadyInboundMessage(storage)?.text).toBe('提议顺着滨海路绕去海边散步吹风。');
  });

  it('keeps zero disk writes to im-runtime.json when disabled and activates heartbeat once enabled', () => {
    const storage = createTempStorage();
    const runtimePath = path.join(storage.rootDir, 'im-runtime.json');
    const runner = new ImBridgeSidecarRunner(storage);

    // Default config has imBridge.enabled === false: sync & stop must not create im-runtime.json
    runner.syncConfigAndHeartbeat();
    expect(fs.existsSync(runtimePath)).toBe(false);
    runner.stop();
    expect(fs.existsSync(runtimePath)).toBe(false);

    // Once user enables IM bridge, heartbeat is published normally
    storage.saveConfig({
      imBridge: {
        ...resolveImBridgeConfig(undefined),
        enabled: true,
        inboundEnabled: false,
      },
    });
    runner.syncConfigAndHeartbeat();
    expect(fs.existsSync(runtimePath)).toBe(true);
    expect(storage.getImRuntime().sidecarHeartbeatAt).toBeTypeOf('number');

    // Turning it back off clears the active heartbeat cleanly
    storage.saveConfig({
      imBridge: {
        ...resolveImBridgeConfig(undefined),
        enabled: false,
      },
    });
    runner.syncConfigAndHeartbeat();
    expect(storage.getImRuntime().sidecarHeartbeatAt).toBeUndefined();
  });

  it('renders large nested MVU status bars as compact sectioned Status Embeds and Prose blocks with {{user}} dedupe and paired metric folding', async () => {
    const largeStatData = {
      $meta: { extensible: true },
      剧情: {
        当前时间: '2026年5月1日 20:30',
        情景描述: '海滨观测站二层露台，海风吹拂，星图仪缓缓转动。',
      },
      苏澄: {
        信赖值: 85,
        位置: '海滨观测站二层露台',
        活动: '扶着栏杆仰望猎户座星云，手里端着温热的红茶。',
        想法: '今晚的能见度真好，希望能把这组数据顺利记录完。',
        装束: {
          发型: '低马尾，几缕碎发被海风吹到耳侧',
          外套: '深蓝色长款防风外套，袖口微微挽起',
          内搭: '米白色高领针织衫',
          下装: '深灰百褶长裙',
          鞋子: '棕色低跟短靴',
        },
        观测统计: {
          光学镜: { 次数: 3, 曝光_本次: 12, 曝光_累计: 48, 描述: '焦距清晰，无云层遮挡' },
          射电阵: { 次数: 1, 信号_本次: 0, 信号_累计: 5, 描述: '背景噪声偏低，接收稳定' },
          汇总: { 发现_本次: 1, 发现_累计: 9, 连续观测_当前: 4, 连续观测_最大: 10 },
        },
      },
      '{{user}}': {
        位置: '旧玄关位置（应被去重）',
        活动: '旧活动',
      },
      旅人: {
        位置: '海滨观测站二层露台',
        活动: '站在她身旁调试双筒望远镜',
      },
    };

    const largeTurn = {
      turnId: 'turn-mvu-large-1',
      index: 8,
      narrative: '<content>夜风掠过露台栏杆。\n「你看，猎户座的星云已经升起来了。」</content>',
      statsSnapshot: {
        timeOfDay: '2026年5月1日 20:30',
        location: '海滨观测站二层露台',
        mood: '专注',
        affection: 85,
      },
      statData: largeStatData,
      options: [
        { label: '协助校准', category: '行动', text: '上前帮她微调赤道仪角度' },
        { label: '递上披肩', category: '关怀', text: '把备用的羊毛披肩搭在她肩上' },
      ],
      createdAt: '2026-12-14T02:00:00.000Z',
    };

    // 1. Embed mode with statsDetail='mvu' -> dedicated Status Embed after story Embed
    const embedPayloads = buildDiscordTurnPayloads({
      turn: largeTurn,
      charName: '苏澄',
      userName: '旅人',
      format: {
        mode: 'clean',
        includeHeader: true,
        includeStats: true,
        statsDetail: 'mvu',
        includeOptions: true,
      },
      discord: {
        displayStyle: 'embed',
        enableButtons: true,
      },
    });

    expect(embedPayloads.length).toBeGreaterThanOrEqual(2);
    // First payload: clean story prose without status clutter
    expect(embedPayloads[0].embeds?.[0]?.title).toBe('✦ 苏澄 · 第 #8 楼');
    expect(embedPayloads[0].embeds?.[0]?.description).toContain('> 「你看，猎户座的星云已经升起来了。」');
    expect(embedPayloads[0].embeds?.[0]?.fields).toBeUndefined();

    // Second payload: dedicated Status Embed with promoted sections, inline badges, and deduped {{user}}
    const statusEmbed = embedPayloads[1].embeds?.[0];
    expect(statusEmbed?.title).toBe('📊 苏澄 · 实时状态');
    const fieldNames = statusEmbed?.fields?.map((f) => f.name) ?? [];
    expect(fieldNames).toContain('▸ 剧情');
    expect(fieldNames).toContain('▸ 苏澄');
    expect(fieldNames).toContain('▸ 苏澄 · 装束');
    expect(fieldNames).toContain('▸ 苏澄 · 观测统计');
    expect(fieldNames).toContain('▸ 旅人');
    expect(fieldNames).not.toContain('▸ {{user}}');

    const statSectionField = statusEmbed?.fields?.find((f) => f.name === '▸ 苏澄 · 观测统计');
    expect(statSectionField?.value).toContain('`曝光 12/48`');
    expect(statSectionField?.value).toContain('— 焦距清晰，无云层遮挡');
    expect(statSectionField?.value).toContain('`发现 1/9`');
    expect(statSectionField?.value).toContain('`连续观测 4/10`');

    // Final payload carries ordered options and buttons, and every field respects Discord's 1024-char limit
    const finalPayload = embedPayloads[embedPayloads.length - 1];
    const optField = finalPayload.embeds?.[0]?.fields?.find((f) => f.name === '🧭 可选行动');
    expect(optField?.value).toBe('1. **协助校准**：上前帮她微调赤道仪角度\n2. **递上披肩**：把备用的羊毛披肩搭在她肩上');
    expect(finalPayload.components?.length).toBe(2);
    for (const p of embedPayloads) {
      for (const f of p.embeds?.[0]?.fields ?? []) {
        expect(f.value.length).toBeLessThanOrEqual(1024);
      }
    }

    // 2. Prose mode with statsDetail='mvu' -> renders compact sectioned Markdown MVU block
    const prosePayloads = buildDiscordTurnPayloads({
      turn: largeTurn,
      charName: '苏澄',
      userName: '旅人',
      format: { mode: 'clean', includeHeader: true, includeStats: true, statsDetail: 'mvu', includeOptions: true },
      discord: { displayStyle: 'prose', enableButtons: false },
    });
    const proseCombined = prosePayloads.map((p) => p.content ?? '').join('\n\n');
    expect(proseCombined).toContain('### 📊 实时状态');
    expect(proseCombined).toContain('**▸ 苏澄 · 观测统计**');
    expect(proseCombined).toContain('`曝光 12/48`');
    expect(proseCombined).not.toContain('旧玄关位置');

    // 3. statsDetail='basic' -> stays in single Embed with compact 5-field statsSnapshot
    const basicPayloads = buildDiscordTurnPayloads({
      turn: largeTurn,
      charName: '苏澄',
      userName: '旅人',
      format: { mode: 'clean', includeHeader: true, includeStats: true, statsDetail: 'basic', includeOptions: true },
      discord: { displayStyle: 'embed', enableButtons: false },
    });
    expect(basicPayloads).toHaveLength(1);
    expect(basicPayloads[0].embeds?.[0]?.fields?.some((f) => f.name === '📊 当前状态')).toBe(true);
    expect(basicPayloads[0].embeds?.[0]?.fields?.some((f) => f.name === '▸ 苏澄 · 观测统计')).toBe(false);

    // 4. Mobile /format stats=basic & stats=mvu commands persist statsDetail
    const storage = createTempStorage();
    storage.saveConfig({
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'discord',
        discord: { apiBaseUrl: 'https://discord.com/api/v10', defaultChannelId: 'c1', allowedChannelIds: ['c1'], allowedUserIds: [] },
      }),
    });
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ id: 'm1' }), { status: 200 }));
    await tryHandleImSlashCommand(
      storage,
      { id: 'c-basic', provider: 'discord', chatId: 'c1', messageId: 'm1', text: '/format stats=basic', receivedAt: Date.now() },
      mockFetch as unknown as typeof fetch,
    );
    expect(storage.getConfig().imBridge?.outputFormat.includeStats).toBe(true);
    expect(storage.getConfig().imBridge?.outputFormat.statsDetail).toBe('basic');

    await tryHandleImSlashCommand(
      storage,
      { id: 'c-mvu', provider: 'discord', chatId: 'c1', messageId: 'm2', text: '/format stats=mvu', receivedAt: Date.now() },
      mockFetch as unknown as typeof fetch,
    );
    expect(storage.getConfig().imBridge?.outputFormat.statsDetail).toBe('mvu');
  });
});
