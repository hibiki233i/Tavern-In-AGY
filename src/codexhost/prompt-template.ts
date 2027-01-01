import { load as parseYaml } from 'js-yaml';
import type { Lorebook, LorebookEntry } from '../core/types.js';
import type { PromptPart } from './composer.js';

type Role = PromptPart['role'];
type Directive = { kind: 'before' | 'after'; index?: number }
  | { kind: 'inject'; role: Role; pos?: number; target?: Role; index: number; after: boolean; pattern?: RegExp };

const role = (s: string): s is Role => ['user', 'assistant', 'system'].includes(s);
export const renderTag = /^\[RENDER:(BEFORE|AFTER)\]/i;
const initialTag = /^\[InitialVariables\]/i;
const aliases = { generate_before: '[GENERATE:BEFORE]', generate_after: '[GENERATE:AFTER]',
  render_before: '[RENDER:BEFORE]', render_after: '[RENDER:AFTER]', initial_variables: '[InitialVariables]' } as const;

// Convert the content decorators before scanning, without changing the library.
export function templateBooks(books: Lorebook[]) {
  return books.map(book => ({ ...book, entries: book.entries.map(entry => {
    const match = /^\s*@@(generate_before|generate_after|render_before|render_after|initial_variables)\s*(?:\r?\n|$)/i.exec(entry.content);
    if (!match) return entry;
    return { ...entry, comment: aliases[match[1].toLowerCase() as keyof typeof aliases] + entry.comment,
      content: entry.content.slice(match[0].length) };
  }) }));
}

export function initialVariables(books: Lorebook[]) {
  const defaults: Record<string, unknown> = Object.create(null);
  for (const book of books) for (const entry of book.entries) {
    if (!entry.enabled || !initialTag.test(entry.comment.trim())) continue;
    try {
      const source = entry.content.trim().replace(/^```(?:json|yaml)?\s*/i, '').replace(/\s*```$/, '');
      const data = parseYaml(source);
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      const seen = new Set();
      const json = JSON.stringify(data, (key, value) => {
        if (['__proto__','constructor','prototype'].includes(key)) return;
        if (value && typeof value === 'object') {
          if (seen.has(value)) throw Error('Expected a variable tree');
          seen.add(value);
        }
        return value;
      });
      Object.assign(defaults, JSON.parse(json));
    } catch { /* Ignore an invalid variable tree without injecting its source into the prompt. */ }
  }
  return defaults;
}

export function promptEntry(entry: LorebookEntry) {
  return !renderTag.test(entry.comment.trim()) && !initialTag.test(entry.comment.trim());
}

export function ordinaryLore(entry: LorebookEntry) {
  return promptEntry(entry) && !parseDirective(entry.comment);
}

function parseDirective(raw: string): Directive | undefined {
  const title = raw.trim();
  const tag = /^\[GENERATE:(?:(\d+):)?(BEFORE|AFTER)\]/i.exec(title);
  if (tag) return { kind: tag[2].toLowerCase() === 'before' ? 'before' : 'after',
    index: tag[1] === undefined ? undefined : Number(tag[1]) };
  if (!/^@INJECT\s/i.test(title)) return;
  const args: Record<string, string> = Object.create(null);
  for (const m of title.slice(7).matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^,]+))/g))
    args[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4]).trim();
  const as = args.role ?? 'system';
  if (!role(as)) return;
  const op = { kind: 'inject' as const, role: as, index: Number(args.index ?? 1), after: args.at === 'after' };
  if (/^-?\d+$/.test(args.pos)) return { ...op, pos: Number(args.pos) };
  if (role(args.target) && Number.isSafeInteger(op.index)) return { ...op, target: args.target };
  if (args.regex) {
    try { return { ...op, pattern: new RegExp(args.regex, 'i') }; } catch { return; }
  }
}

// Resolve all targets against the unmodified list. Trimming history recalculates
// positions, but must never run a template, roll probability or mutate variables twice.
export type InjectionOutcome = 'sent' | 'probability' | 'emptyRender' | 'noTarget';

// `report` may be told again about an entry; the last word stands, as trimming applies the list anew.
export function templateInjections(entries: LorebookEntry[], expand: (raw: string) => string,
  report?: (entry: LorebookEntry, outcome: InjectionOutcome) => void) {
  const before: string[] = [];
  const pending: { rule: Directive; content: string; entry: LorebookEntry }[] = [];
  const deferred: { rule: Directive; raw: string; entry: LorebookEntry }[] = [];
  const ordinary = new Set<LorebookEntry>();
  for (const entry of [...entries].sort((a, b) => a.order - b.order)) {
    const rule = parseDirective(entry.comment);
    if (!rule) { ordinary.add(entry); continue; }
    const chance = entry.nativeFields?.probability;
    if (entry.nativeFields?.useProbability !== false && typeof chance === 'number' && Math.random() * 100 >= chance) {
      report?.(entry, 'probability');
      continue;
    }
    if (rule.kind === 'before' && rule.index === undefined) {
      const text = expand(entry.content);
      if (text) before.push(text);
      report?.(entry, text ? 'sent' : 'emptyRender');
    } else deferred.push({ rule, raw: entry.content, entry });
  }
  function finish() {
    const after: string[] = [];
    for (const { rule, raw, entry } of deferred) {
      const content = expand(raw);
      if (!content) report?.(entry, 'emptyRender');
      else if (rule.kind === 'after' && rule.index === undefined) {
        after.push(content);
        report?.(entry, 'sent');
      } else pending.push({ rule, content, entry });
    }
    return after;
  }
  function apply(parts: PromptPart[]) {
    if (!pending.length) return parts;
    const slots = new Map<number, PromptPart[]>();
    const prefixes = new Map<number, string[]>();
    const edited = parts.map(p => ({ ...p }));
    for (const { rule, content, entry } of pending) {
      if (rule.kind !== 'inject') {
        const part = edited[rule.index!];
        report?.(entry, part ? 'sent' : 'noTarget');
        if (!part) continue;
        if (rule.kind === 'before') {
          const group = prefixes.get(rule.index!) ?? [];
          group.push(content);
          prefixes.set(rule.index!, group);
        } else part.content += '\n' + content;
        continue;
      }
      let index: number;
      if (rule.pos !== undefined) index = rule.pos < 0 ? parts.length + rule.pos + 1 : Math.max(0, rule.pos - 1);
      else {
        const targets = parts.flatMap((p, i) => (rule.target ? p.role === rule.target : rule.pattern?.test(p.content)) ? [i] : []);
        const target = targets.at(rule.index > 0 ? rule.index - 1 : rule.index);
        if (target === undefined) {
          report?.(entry, 'noTarget');
          continue;
        }
        index = target + Number(rule.after);
      }
      report?.(entry, 'sent');
      index = Math.min(parts.length, Math.max(0, index));
      const group = slots.get(index) ?? [];
      group.push({ role: rule.role, content });
      slots.set(index, group);
    }
    for (const [index, texts] of prefixes) edited[index].content = [...texts, edited[index].content].join('\n');
    return edited.flatMap((part, i) => [...(slots.get(i) ?? []), part]).concat(slots.get(parts.length) ?? []);
  }
  return { ordinary, before, finish, apply };
}
