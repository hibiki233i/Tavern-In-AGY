import { expect, it } from 'vitest';
import { frameFields, resourceWrite } from '../src/codexhost/helper-protocol.mjs';

it.each([
  ['store', { scope: ' script ', scopeId: ' x ' }, 'script:x'],
  ['store', { scope: 'character' }, 'character'],
  ['library', { op: 'regex', type: 'global' }, 'regex:global'],
  ['worldbook', { op: 'replace', name: 'W' }, 'book:W'],
  ['preset', { op: 'replace', name: 'in_use' }, 'preset:P'],
] as const)('advances only the acknowledged %s resource %j', (method, params, key) => {
  const versions = new Map([[key, 'old'], ['other', 'unchanged']]);
  const slot = { versions, presetName: 'P' };
  const request = frameFields({ ...params, baseline: 'fake', reviewed: true, id: 'other', revision: 99 });
  expect(request).toEqual(params);
  const pending = resourceWrite(slot, method, request);
  pending.accept({ stored: false, version: 'bad' });
  expect(versions.get(key)).toBe('old');
  pending.accept({ stored: true, version: 'new' });
  expect(pending.baseline).toBe('old');
  expect(resourceWrite(slot, method, request).baseline).toBe('new');
  expect(versions.get('other')).toBe('unchanged');
});

it('reusing a chat book grants no overwrite baseline, creating a new one does', () => {
  const slot = { versions: new Map() };
  const create = resourceWrite(slot, 'library', { op: 'chatBook', create: true });
  const replace = () => resourceWrite(slot, 'worldbook', { op: 'replace', name: 'W' });
  create.accept({ name: 'W', created: false, version: 'hidden' });
  expect(replace).toThrow(/允许读取/);
  create.accept({ name: 'W', created: true, version: 'fresh' });
  expect(replace().baseline).toBe('fresh');
});
