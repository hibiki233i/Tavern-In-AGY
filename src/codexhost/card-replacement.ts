import type { Card, Story } from './store.js';
import { helperAccessOf } from './helper-host.js';

// A field picked by the reader can only address a member of this list. Imported dates,
// identities and shared avatars are deliberately outside it.
const fields = {
  name: '角色名', description: '描述', personality: '性格', scenario: '情景', tags: '标签',
  opening: '开场及备选开场', messageExample: '对话示例', systemPrompt: '系统提示',
  postHistoryInstructions: '历史后指令', depthPrompt: '深度提示', embeddedLorebook: '内嵌世界书',
  regexScripts: '正则脚本', tavernHelperScripts: '助手脚本', tavernHelperVariables: '默认变量', analyzerConfig: '分析配置',
};
type Field = keyof typeof fields;
const keys = Object.keys(fields) as Field[];

function comparable(card: Card, field: Field) {
  if (field === 'opening') return [card.firstMessage, ...(card.alternateGreetings ?? [])];
  if (field === 'embeddedLorebook' && card.embeddedLorebook) {
    const { importedAt, id, name, ...book } = card.embeddedLorebook;
    return { ...book, name: name === card.name + ' - Character Book' ? '' : name };
  }
  return card[field];
}

export function replacementChanges(before: Card, after: Card) {
  return keys.flatMap(field => {
    const a = comparable(before, field), b = comparable(after, field);
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    const format = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value) ?? '';
    const left = format(a), right = format(b);
    let i = 0;
    while (i < left.length && left[i] === right[i]) i++;
    const start = Math.max(0, i - 28);
    const excerpt = (text: string) => text ? (start ? '…' : '') + text.slice(start, start + 140) +
      (text.length > start + 140 ? '…' : '') : '（空）';
    return [{ field, label: fields[field], before: excerpt(left), after: excerpt(right) }];
  });
}

export type Replacement = {
  expires: number; cardId: string; incoming: Card; png?: Buffer;
  runs: Map<string, { revision: number; avatar?: string; changes: ReturnType<typeof replacementChanges> }>;
};
export type ReplacementSelection = { token: string; targets: { id: string; fields: string[] }[]; avatar?: boolean; confirmScripts?: boolean };

export function replaceFields(s: Story, preview: Replacement, selected: string[], confirmScripts: boolean): Story {
  const allowed = preview.runs.get(s.id)!.changes;
  if (!Array.isArray(selected) || !selected.length || selected.length > keys.length ||
      selected.some(key => !allowed.some(c => c.field === key))) throw Error('请只选择预览中有变化的字段。');
  if (selected.includes('tavernHelperScripts') && !confirmScripts) throw Error('请单独确认更新助手脚本。');
  const card = { ...s.card }, incoming = preview.incoming;
  for (const field of keys) {
    if (!selected.includes(field)) continue;
    const names = field === 'opening' ? ['firstMessage', 'alternateGreetings'] as const : [field];
    for (const name of names) {
      if (incoming[name] === undefined) delete card[name];
      else Object.assign(card, { [name]: incoming[name] });
    }
  }
  if (!(card.description || card.personality || card.scenario || card.firstMessage || card.alternateGreetings?.length))
    throw Error('所选更新会清空所有人物和开场信息，请重新选择。');
  // Even ordinary text can feed a template, a rich panel or a pre-existing helper.
  return { ...s, card, greetingIndex: Math.min(s.greetingIndex, card.alternateGreetings?.length ?? 0),
    pendingPlotPlan: undefined, richDisplayEnabled: false, richBridgeEnabled: false, ejsEnabled: false, imageHosts: [],
    helperAccess: helperAccessOf({ openHttps: false }) };
}
