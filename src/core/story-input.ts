import { promptOptionBody, stripPromptOptionBlocks, stripPromptSummaries } from './regex-engine.js';
import { blankSpans, findProtectedSpans } from './text-ranges.js';

export function cleanAssistantHistory(text: string): string {
  return stripPromptOptionBlocks(stripPromptSummaries(text));
}

// Only an entire, explicit selection is actionable. Numbers inside prose, quantities and
// ambiguous menus must not silently become player actions.
export function choiceNumber(input: string): number | undefined {
  if (/^[1-9]\d?$/.test(input.trim())) return Number(input);
  const match = /^(?:(?:我)?(?:选择?|选项)\s*(?:第\s*)?|第\s*)([1-9]\d?|[一二三四五六七八九十两])\s*(?:个|项|条|种)?[。.!！]?$/.exec(input.trim());
  if (!match) return undefined;
  return match[1] === '两' ? 2 : Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]) + 1;
}

function numberedActions(text: string): string[] {
  const menu = promptOptionBody(text);
  const scannable = blankSpans(menu, findProtectedSpans(menu, { inlineCode: true, fencedCode: true }));
  const labels = [...scannable.matchAll(/(?:^|\s)([1-9]\d?)[.、．)）:：](?!\d)/g)];
  if (labels.some((m, i) => Number(m[1]) !== i + 1)) return [];
  const actions = labels.map((label, i) => menu.slice(label.index + label[0].length, labels[i + 1]?.index).trim());
  return actions.every(Boolean) ? actions : [];
}

/** Only look at the active greeting or the immediately preceding active candidate. */
export function withSelectedAction(input: string, previous: string): string {
  const number = choiceNumber(input);
  if (!number) return input;
  const actions = numberedActions(stripPromptSummaries(previous));
  if (/^\d+$/.test(input.trim()) && actions.length < 2) return input;
  const action = actions[number - 1];
  return action ? input + '\n【已选行动】' + action : input;
}
