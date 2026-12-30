import { it, expect } from 'vitest';
import { cleanAssistantHistory, withSelectedAction } from '../src/core/story-input.js';
import { parsePlotPlanOutput } from '../src/core/plot-planner.js';

const menu = '<wave_options>1. 离开 2、带上 2.5 升水 3）休息</wave_options>';

it('only expands a whole selection from one consecutive menu', () => {
  for (const input of ['2', '选2', '选项二', '第二个', '我选择第 2 项！'])
    expect(withSelectedAction(input, menu)).toBe(input + '\n【已选行动】带上 2.5 升水');
  for (const input of ['拿2个', '0', '4', '02', '2.5', '2 和 3', '二'])
    expect(withSelectedAction(input, menu)).toBe(input);
  expect(withSelectedAction('选1', '<options>1.\n2. 回家</options>')).toBe('选1');
  expect(withSelectedAction('选1', '<options>1. `甲` 2. 乙</options>')).toBe('选1\n【已选行动】`甲`');
  for (const text of ['<script>' + menu + '</script>', '<think>' + menu + '</think>', menu + menu, '`' + menu + '`', '```html\n' + menu + '\n```',
    '<options>1. 单条</options>', '<choices>1. 甲 3. 乙</choices>', '<options>1. 甲 2. </options>',
    '<options-extra>1. 甲 2. 乙</options-extra>', '<actions/>1. 甲 2. 乙</actions>'])
    expect(withSelectedAction('1', text)).toBe('1');
});

it('keeps code, details headings, unrelated and unclosed tags in prompt history', () => {
  const literal = ['<details><summary>标题</summary>内容</details>', '`' + menu + '`', '```html', menu, '```',
    '<actions-note>说明</actions-note>', '<actions/>', '<actions>未结束'].join('\n');
  expect(cleanAssistantHistory(menu + '<memory_summary>摘要</memory_summary><wave_summary>摘要</wave_summary>' +
    '<summary>摘要</summary>' + literal)).toBe(literal);
});

it('accepts only explicit QRF lore requests and keeps their codes out of the directive', () => {
  const parsed = parsePlotPlanOutput('<thinking><lore>L008</lore></thinking>提到 L009<lore>l003,L003</lore>\n<lore>L007');
  expect(parsed.planText).toBe('提到 L009');
  expect(parsed.promotedLoreCodes).toEqual(['L003', 'L007']);
});
