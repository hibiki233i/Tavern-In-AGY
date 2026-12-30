import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSillyTavernChatJsonl } from '../src/core/st-chat-importer.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';

describe('parseSillyTavernChatJsonl', () => {
  it('parses standard ST jsonl, deduplicates matched alternate greeting, and extracts stat_data & reasoning', () => {
    const greetings = [
      'Opening zero text that is long enough to be distinct from others.',
      'Opening one text in the bamboo courtyard under warm afternoon sun.',
    ];
    const lines = [
      JSON.stringify({ user_name: 'Alice', character_name: 'Bob', chat_metadata: {} }),
      JSON.stringify({
        name: 'Bob',
        is_user: false,
        is_system: false,
        swipe_id: 1,
        mes: 'Opening one text in the bamboo courtyard under warm afternoon sun.',
        send_date: '2026-11-25T10:00:00.000Z',
      }),
      JSON.stringify({
        name: 'System',
        is_user: false,
        is_system: true,
        mes: 'Hidden system note',
      }),
      JSON.stringify({
        name: 'Alice',
        is_user: true,
        is_system: false,
        mes: 'Hello Bob!',
        send_date: '2026-11-25T10:01:00.000Z',
      }),
      JSON.stringify({
        name: 'Bob',
        is_user: false,
        is_system: false,
        swipe_id: 1,
        mes: 'Nice to see you.<memory_summary>Met Alice in the courtyard.</memory_summary>',
        send_date: '2026-11-25T10:02:00.000Z',
        extra: { reasoning: 'Check mood and reply warmly.' },
        variables: [
          { stat_data: { affection: 1 } },
          { stat_data: { affection: 10, __proto__: { polluted: true }, mood: 'happy' } },
        ],
      }),
    ];

    const res = parseSillyTavernChatJsonl(lines.join('\n'), { greetings });
    expect(res.greetingIndex).toBe(1);
    expect(res.characterName).toBe('Bob');
    expect(res.userName).toBe('Alice');
    expect(res.skippedSystemCount).toBe(1);
    expect(res.skippedInvalidLines).toBe(0);
    expect(res.statDataTurnCount).toBe(1);
    expect(res.turns).toHaveLength(1);

    const turn = res.turns[0];
    expect(turn.index).toBe(1);
    expect(turn.userMessage).toBe('Hello Bob!');
    expect(turn.narrative).toBe('Nice to see you.');
    expect(turn.memorySummary).toBe('Met Alice in the courtyard.');
    expect(turn.thought).toBe('Check mood and reply warmly.');
    expect(turn.statData).toEqual({ affection: 10, mood: 'happy' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(turn.createdAt).toBe('2026-11-25T10:02:00.000Z');
  });

  it('preserves first AI message as turn #1 when it does not match any card greeting', () => {
    const lines = [
      JSON.stringify({ user_name: 'unused', character_name: 'unused' }),
      JSON.stringify({
        is_user: false,
        mes: 'A completely custom opening rewritten by the player.',
        send_date: '2026-11-26T08:00:00.000Z',
      }),
      JSON.stringify({
        is_user: true,
        mes: 'First reply',
      }),
      JSON.stringify({
        is_user: false,
        mes: 'Second AI message',
      }),
    ];

    const res = parseSillyTavernChatJsonl(lines.join('\n'), {
      greetings: ['Unrelated default opening text on the card.'],
    });
    expect(res.greetingIndex).toBeUndefined();
    expect(res.turns).toHaveLength(2);
    expect(res.turns[0].userMessage).toBeUndefined();
    expect(res.turns[0].narrative).toBe('A completely custom opening rewritten by the player.');
    expect(res.turns[1].userMessage).toBe('First reply');
    expect(res.turns[1].narrative).toBe('Second AI message');
  });

  it('merges consecutive user messages and tolerates malformed lines', () => {
    const lines = [
      'not valid json',
      JSON.stringify({ is_user: true, mes: 'Part one' }),
      JSON.stringify({ is_user: true, mes: 'Part two' }),
      JSON.stringify({ is_user: false, mes: 'Combined answer' }),
    ];

    const res = parseSillyTavernChatJsonl(lines.join('\n'));
    expect(res.skippedInvalidLines).toBe(1);
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0].userMessage).toBe('Part one\n\nPart two');
    expect(res.turns[0].narrative).toBe('Combined answer');
  });

  it('rejects empty, non-JSONL, and oversized inputs', () => {
    expect(() => parseSillyTavernChatJsonl('   ')).toThrow(/empty/i);
    expect(() => parseSillyTavernChatJsonl('plain text without json')).toThrow(/No valid JSONL/i);
    expect(() => parseSillyTavernChatJsonl('{"is_user":false,"mes":"hi"}', { maxBytes: 5 })).toThrow(
      /size limit/i,
    );
  });

  it('persists imported turns cleanly via StoryLogStore.replaceTurns', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-st-import-'));
    try {
      const store = new StoryLogStore(tmpDir);
      const { slotId, storyKey } = store.createSlot('card-a');
      const parsed = parseSillyTavernChatJsonl(
        [
          JSON.stringify({ is_user: true, mes: 'Hi' }),
          JSON.stringify({ is_user: false, mes: 'Hello there' }),
        ].join('\n'),
      );
      store.replaceTurns(storyKey, parsed.turns);
      const readBack = store.readTurns(resolveStoryKey('card-a', slotId));
      expect(readBack).toHaveLength(1);
      expect(readBack[0].userMessage).toBe('Hi');
      expect(readBack[0].narrative).toBe('Hello there');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('parseSillyTavernChatJsonl swipes', () => {
  const chat = [
    { user_name: 'A', character_name: 'B' },
    { name: 'A', is_user: true, mes: 'go' },
    { name: 'B', is_user: false, mes: 'second (edited)', swipe_id: 1,
      swipes: ['first', 'second', '', 'third<memory_summary>s3</memory_summary>'],
      swipe_info: [{ extra: { reasoning: 'r1' } }, { extra: { reasoning: 'r2' } }, {}, {}],
      variables: [{ stat_data: { hp: 1 } }, { stat_data: { hp: 2 } }, {}, { stat_data: { __proto__: { x: 1 }, hp: 3 } }],
      extra: { reasoning: 'r2' } },
  ].map((line) => JSON.stringify(line)).join('\n');

  it('returns every non-blank swipe only when asked, with the active one taken from mes', () => {
    expect(parseSillyTavernChatJsonl(chat).turns[0]).not.toHaveProperty('swipes');
    const [turn] = parseSillyTavernChatJsonl(chat, { includeSwipes: true }).turns;
    expect(turn).toMatchObject({ narrative: 'second (edited)', thought: 'r2', statData: { hp: 2 }, swipeIndex: 1 });
    expect(turn.swipes).toEqual([
      { narrative: 'first', thought: 'r1', statData: { hp: 1 } },
      { narrative: 'second (edited)', thought: 'r2', statData: { hp: 2 } },
      { narrative: 'third', memorySummary: 's3', statData: { hp: 3 } },
    ]);
  });

  it('ignores a swipe list without a valid active index', () => {
    const line = JSON.stringify({ name: 'B', is_user: false, mes: 'x', swipes: ['x', 'y'], swipe_id: 5 });
    const [turn] = parseSillyTavernChatJsonl(`${JSON.stringify({ name: 'A', is_user: true, mes: 'go' })}\n${line}`,
      { includeSwipes: true }).turns;
    expect(turn).not.toHaveProperty('swipes');
  });
});

describe('AGY and Host chat compatibility', () => {
  it('reads typed metadata safely and separates marked player messages from explicit empty replies', () => {
    const chat = [
      '{"chat_metadata":{"variables":{"clock":0,"choice":"2","data":[{"ok":false,"constructor":7}],"__proto__":{}}}}',
      JSON.stringify({ name: '甲', is_user: true, mes: '独白', extra: { tavern_user_only: true } }),
      JSON.stringify({ name: '甲', is_user: true, mes: '追问' }),
      JSON.stringify({ mes: '', extra: { tavern_memory_summary: '沉默' } }),
      JSON.stringify({ name: '甲', is_user: true, mes: '', extra: { tavern_user_only: true } }),
      JSON.stringify({ mes: '稍后' }),
    ].join('\n');
    const { chatVariables, turns } = parseSillyTavernChatJsonl(chat);
    expect(chatVariables).toEqual({ clock: 0, choice: '2', data: [{ ok: false }] });
    expect(turns).toMatchObject([
      { userOnly: true, userMessage: '独白' }, { userMessage: '追问', narrative: '', memorySummary: '沉默' },
      { userOnly: true, userMessage: '' }, { narrative: '稍后' },
    ]);
    expect(turns[1]).not.toHaveProperty('userOnly');
    expect(turns[3]).not.toHaveProperty('userMessage');
  });

  it('keeps edited mes, resolves summaries per swipe and never borrows state from another candidate', () => {
    const msg = { mes: '手改', swipes: ['甲', '旧稿', '丙'], swipe_id: 1,
      swipe_info: [{ extra: { tavern_memory_summary: '甲摘要' } },
        { extra: { reasoning: '推理', tavern_memory_summary: '乙摘要' } },
        { extra: { memory_summary: '丙摘要' } }], variables: [{ stat_data: { n: 1 } }] };
    const parse = (extra = {}) => parseSillyTavernChatJsonl(JSON.stringify({ ...msg, extra }), { includeSwipes: true }).turns[0];
    expect(parse().swipes).toEqual([{ narrative: '甲', memorySummary: '甲摘要', statData: { n: 1 } },
      { narrative: '手改', memorySummary: '乙摘要', thought: '推理' }, { narrative: '丙', memorySummary: '丙摘要' }]);
    expect(parse({ memory_summary: '改后', reasoning: '新推理' })).toMatchObject({ memorySummary: '改后', thought: '新推理' });
    for (const swipe_id of [undefined, 99, -1]) {
      const [turn] = parseSillyTavernChatJsonl(JSON.stringify({ ...msg, swipe_id }), { includeSwipes: true }).turns;
      expect(turn.narrative).toBe('手改');
      for (const key of ['statData', 'swipes', 'memorySummary', 'thought']) expect(turn).not.toHaveProperty(key);
    }
  });
});

describe('parseSillyTavernChatJsonl opening detection', () => {
  it('recognizes an opening saved with the header names filled in', () => {
    const chat = [
      { user_name: 'Alice', character_name: 'Bob' },
      { name: 'Bob', is_user: false, mes: 'Alice，Bob在等你。' },
      { name: 'Alice', is_user: true, mes: '来了' },
      { name: 'Bob', is_user: false, mes: '好。' },
    ].map((line) => JSON.stringify(line)).join('\n');
    const result = parseSillyTavernChatJsonl(chat, { greetings: ['别的开场', '{{user}}，<BOT>在等你。'] });
    expect(result.greetingIndex).toBe(1);
    expect(result.turns.map((t) => t.userMessage)).toEqual(['来了']);
  });
});
