import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { CharacterCard, Lorebook, Preset, RegexScript } from '../core/types.js';

export const harnesses = ['claude-code', 'antigravity', 'codex'] as const;
export type Harness = typeof harnesses[number];
export type Pending = {
  mode?: 'append' | 'regenerate';
  key: string; harness: Harness; thread: string; input: string;
  turnId?: string; stopping?: boolean; startedAt?: number; matchedLoreCount?: number;
};
export type Candidate = {
  harness: Harness; text: string; state: Record<string, unknown>;
  memorySummary?: string; matchedLoreCount?: number; durationMs?: number;
};
export type Floor = Omit<Pending, 'mode' | 'stopping'> & Candidate & {
  candidates?: Candidate[]; activeCandidate?: number;
};

// Keep single-candidate floors compact on disk, including archives from earlier versions.
export function candidatesOf(floor: Floor): Candidate[] {
  if (floor.candidates?.length) return floor.candidates;
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = floor;
  return [{ harness, text, state, memorySummary, matchedLoreCount, durationMs }];
}

export function activateCandidate(floor: Floor, candidates: Candidate[], index: number): Floor {
  const { harness, text, state, memorySummary, matchedLoreCount, durationMs } = candidates[index];
  return { ...floor, candidates, activeCandidate: index, harness, text, state,
    memorySummary, matchedLoreCount, durationMs };
}
export type Card = Pick<CharacterCard, 'name' | 'description' | 'personality' | 'scenario' |
  'firstMessage' | 'alternateGreetings' | 'systemPrompt' | 'postHistoryInstructions' |
  'messageExample' | 'embeddedLorebook' | 'regexScripts'>;

export type Story = {
  cardId: string; playthroughName: string; preferredHarness: Harness | null;
  memoryEnabled: boolean; recentFullFloors: number;
  id: string; revision: number; card: Card; player: string; floors: Floor[];
  bindings: Partial<Record<Harness, { thread: string; cursor: string }>>;
  pending?: Pending;
  greetingIndex: number; presetId: string | null; lorebookIds: string[];
  embeddedLorebookEnabled: boolean; personaId: string | null;
  authorsNote: string; authorsNoteEnabled: boolean; initState: Record<string, unknown>;
};

export type Persona = { id: string; name: string; description: string };
export type Library = {
  presets: Preset[];
  lorebooks: Lorebook[];
  personas: Persona[];
  activePersonaId: string;
  regexScripts: (RegexScript & { id: string })[];
};

export function writeJson(file: string, data: unknown) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

export function readLibrary(file: string): Library {
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const library = {
    presets: [], lorebooks: [], regexScripts: [],
    personas: [{ id: 'default', name: '旅人', description: '' }], activePersonaId: 'default',
  };
  writeJson(file, library);
  return library;
}

export function storyDefaults() {
  return {
    playthroughName: '周目 1', preferredHarness: null, memoryEnabled: false, recentFullFloors: 10,
    greetingIndex: 0, presetId: null, lorebookIds: [], embeddedLorebookEnabled: true,
    personaId: null, authorsNote: '', authorsNoteEnabled: false, initState: {},
  };
}

export function readStories(file: string): Story[] {
  if (!existsSync(file)) return [];
  const stories = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(stories)) throw Error('存档无法读取。');
  return stories.map(s => ({
    ...storyDefaults(), ...s, cardId: s.cardId || s.id,
    recentFullFloors: Number.isInteger(s.recentFullFloors)
      ? Math.max(1, Math.min(50, s.recentFullFloors)) : 10,
    card: { systemPrompt: '', postHistoryInstructions: '', messageExample: '', ...s.card },
  }));
}

export function checkSize(item: Card | Preset | Lorebook, label: string) {
  if (Buffer.byteLength(JSON.stringify(item)) > 512 * 1024) throw Error(label + '超过 512 KiB。');
}

export function storeCard(parsed: CharacterCard): Card {
  const { name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts } = parsed;
  if (!name || !(description || firstMessage || personality || scenario || alternateGreetings?.length))
    throw Error('角色卡缺少人物或开场信息。');
  const card = { name, description, personality, scenario, firstMessage, alternateGreetings,
    systemPrompt, postHistoryInstructions, messageExample, embeddedLorebook, regexScripts };
  checkSize(card, '卡片文本');
  return card;
}

export function byId<T extends { id: string }>(items: T[], id: string, label: string): T {
  const item = items.find(x => x.id === id);
  if (!item) throw Error(label + '不存在。');
  return item;
}

export function resources(s: Story, library: Library) {
  return {
    preset: s.presetId === null ? null : byId(library.presets, s.presetId, '预设'),
    books: s.lorebookIds.map(id => byId(library.lorebooks, id, '世界书')),
    persona: s.personaId === null ? '' : byId(library.personas, s.personaId, '人设').description,
    globalRegex: library.regexScripts,
  };
}
