import { randomUUID } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { CharacterCard, Lorebook, Preset, RegexScript } from '../core/types.js';

export const harnesses = ['claude-code', 'antigravity', 'codex'] as const;
export type Harness = typeof harnesses[number];
export type Pending = {
  mode?: 'append' | 'regenerate';
  key: string; harness: Harness; thread: string; input: string;
  turnId?: string; stopping?: boolean; startedAt?: number; matchedLoreCount?: number;
  blockedReason?: 'approval';
};
export type Draft = {
  key: string; mode: 'append' | 'regenerate'; harness: Harness;
  thread: string; turnId: string; input: string;
  rawText: string; proseText: string; reason: string;
  matchedLoreCount?: number; durationMs?: number;
};
export type Candidate = {
  harness: Harness; text: string; state: Record<string, unknown>;
  memorySummary?: string; matchedLoreCount?: number; durationMs?: number;
};
export type Floor = Omit<Pending, 'mode' | 'stopping' | 'blockedReason'> & Candidate & {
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
  ejsEnabled: boolean; richDisplayEnabled: boolean;
  id: string; revision: number; card: Card; player: string; floors: Floor[];
  bindings: Partial<Record<Harness, { thread: string; cursor: string }>>;
  pending?: Pending;
  draft?: Draft;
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

function readJson<T>(file: string, warnings: string[], fallback: T, valid: (value: T) => boolean): T {
  if (existsSync(file)) {
    // A filesystem read error is not evidence of corruption.
    const raw = readFileSync(file, 'utf8');
    try {
      const value = JSON.parse(raw);
      if (valid(value)) return value;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const backup = file.replace(/\.json$/, '') + '.corrupt-' + Date.now() + '-' + randomUUID().slice(0, 8) + '.json';
    chmodSync(file, 0o600);
    try {
      renameSync(file, backup);
    } catch {
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      chmodSync(backup, 0o600);
    }
    warnings.push(`检测到 ${basename(file)} 损坏，已自动备份为 ${basename(backup)} 并恢复空白启动。`);
  }
  writeJson(file, fallback);
  return fallback;
}

export function readLibrary(file: string, warnings: string[] = []): Library {
  const library = readJson<Library>(file, warnings, {
    presets: [], lorebooks: [], regexScripts: [],
    personas: [{ id: 'default', name: '旅人', description: '' }], activePersonaId: 'default',
  }, data => !!data && Array.isArray(data.personas) && data.personas.length > 0 &&
    data.personas.every(p => typeof p?.id === 'string' && typeof p.name === 'string' && typeof p.description === 'string') &&
    [data.presets, data.lorebooks, data.regexScripts].every(list => list === undefined || Array.isArray(list)));
  library.presets ??= [];
  library.lorebooks ??= [];
  library.regexScripts ??= [];
  if (!library.personas.some(p => p.id === library.activePersonaId)) library.activePersonaId = library.personas[0].id;
  return library;
}

export function storyDefaults() {
  return {
    playthroughName: '周目 1', preferredHarness: null, memoryEnabled: false, recentFullFloors: 10,
    ejsEnabled: true, richDisplayEnabled: false,
    greetingIndex: 0, presetId: null, lorebookIds: [], embeddedLorebookEnabled: true,
    personaId: null, authorsNote: '', authorsNoteEnabled: false, initState: {},
  };
}

export function readStories(file: string, warnings: string[] = []): Story[] {
  const stories = readJson<Story[]>(file, warnings, [], Array.isArray);
  return stories.map(s => ({
    ...storyDefaults(), ...s, cardId: s.cardId || s.id,
    recentFullFloors: Number.isInteger(s.recentFullFloors)
      ? Math.max(1, Math.min(50, s.recentFullFloors)) : 10,
    card: { ...s.card, systemPrompt: s.card.systemPrompt ?? '',
      postHistoryInstructions: s.card.postHistoryInstructions ?? '', messageExample: s.card.messageExample ?? '' },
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
