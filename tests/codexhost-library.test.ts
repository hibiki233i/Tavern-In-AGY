import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activate, HOST_VERSION, Studio } from '../src/codexhost/backend.js';
import { READER_VERSION, versionWarning } from '../src/codexhost/page.mjs';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tavern-card-library-'));
  vi.stubEnv('CODEXHOST_DATA_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function connect() {
  const handlers = new Map<string, (params: unknown) => unknown>();
  activate({ dataDir: dir, handle: (method, handler) => handlers.set(method, handler) });
  return async (method: string, params?: unknown): Promise<any> => handlers.get(method)!(params);
}
const card = (i: number) => ({ json: JSON.stringify({
  name: '云岚 ' + i, first_mes: '你好', tags: ['Lake', i % 2 ? '远山' : '近水'], description: '不应传到卡库',
}) });

it('pages and searches 100 cards without sending card bodies or images, with the current run pinned', async () => {
  const studio = new Studio(dir);
  const ids = Array.from({ length: 100 }, (_, i) => studio.create(card(i)).id);
  const rpc = connect();
  const storyId = ids[0];
  const first = await rpc('card.page', { storyId });
  expect(first).toMatchObject({ total: 100, favoriteCount: 0, count: 100, page: 0, pageCount: 9 });
  expect(first.cards).toHaveLength(12);
  expect(first.cards[0]).toMatchObject({ id: storyId, active: true });
  expect(JSON.stringify(first)).not.toMatch(/不应传到卡库|base64|firstMessage|avatarDataUrl/);
  expect((await rpc('card.page', { page: 99, storyId })).cards).toHaveLength(4);
  const match = await rpc('card.page', { query: '云岚 ９９ ＬＡＫＥ 远山', storyId, page: 4 });
  expect(match).toMatchObject({ page: 0, count: 1, cards: [{ id: ids[99], active: false }] });
  expect((await rpc('card.page', { query: '没有匹配' })).count).toBe(0);
  await expect(rpc('card.page', { query: '字'.repeat(257) })).rejects.toThrow(/256/);
});

it('shares one favorite across renamed runs and removes it only after the final run is gone', async () => {
  const rpc = connect();
  const original = await rpc('create', card(1));
  const { story: other } = await rpc('story.branch', original);
  await rpc('card.update', { id: other.id, revision: other.revision, patch: { name: '别名' } });
  const id = original.id;
  for (let i = 0; i < 2; i++) await rpc('card.favorite', { id, favorite: true });
  const fresh = connect();
  expect(await fresh('card.page', { favorites: true, storyId: id, query: '别名' })).toMatchObject({
    count: 1, total: 1, favoriteCount: 1, cards: [{ id, storyId: id, name: '云岚 1', favorite: true }],
  });
  await fresh('story.delete', { id });
  expect(await fresh('card.page', { favorites: true })).toMatchObject({ count: 1, cards: [{ id, storyId: other.id }] });
  await fresh('card.favorite', { id, favorite: false });
  expect((await fresh('card.page', { favorites: true })).count).toBe(0);
  await fresh('card.favorite', { id, favorite: true });
  await fresh('story.delete', { id: other.id });
  expect(JSON.parse(readFileSync(join(dir, 'library-v1.json'), 'utf8')).favoriteCardIds).toEqual([]);
  await expect(fresh('card.favorite', { id, favorite: true })).rejects.toThrow(/已有/);
});

it('clamps filtered pages and tolerates legacy cards and stale favorite ids on reload', async () => {
  const studio = new Studio(dir);
  for (let i = 0; i < 13; i++) studio.setCardFavorite({ id: studio.create(card(i)).id, favorite: true });
  const last = studio.cardPage({ favorites: true, page: 1 }).cards[0];
  studio.setCardFavorite({ id: last.id, favorite: false });
  expect(studio.cardPage({ favorites: true, page: 1 })).toMatchObject({ count: 12, page: 0, pageCount: 1 });
  const file = join(dir, 'stories-v1.json');
  const stories = JSON.parse(readFileSync(file, 'utf8'));
  delete stories[0].card.tags;
  delete stories[0].card.importedAt;
  delete stories[0].cardId;
  writeFileSync(file, JSON.stringify(stories));
  const lib = join(dir, 'library-v1.json');
  writeFileSync(lib, JSON.stringify({ ...JSON.parse(readFileSync(lib, 'utf8')),
    favoriteCardIds: [stories[0].id, stories[0].id, 'stale', null] }));
  const rpc = connect();
  expect(await rpc('card.page', { favorites: true, query: '云岚' })).toMatchObject({ favoriteCount: 1, count: 1 });
  await expect(rpc('card.favorite', { id: stories[0].id, favorite: 'false' })).rejects.toThrow(/状态/);
});

it('detects stale frontend, backend and manifest versions, including an older backend', async () => {
  const { versions } = await connect()('library');
  const version = JSON.parse(readFileSync('src/codexhost/manifest.json', 'utf8')).version;
  expect(HOST_VERSION).toBe(version);
  expect(READER_VERSION).toBe(version);
  expect(versions).toEqual({ runtime: version, manifest: version });
  expect(versionWarning(versions)).toBe('');
  expect(versionWarning({ runtime: version })).toBe('');
  expect(versionWarning({ ...versions, runtime: '0.0.1' })).toContain('版本不一致');
  expect(versionWarning({ ...versions, manifest: '0.0.1' })).toContain('版本不一致');
  expect(versionWarning(undefined)).toContain('更新');
});

it('keeps cover bytes off bootstrap, loads only the requested page and collects derivatives with originals', async () => {
  const studio = new Studio(dir);
  const story = studio.create(card(0));
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  studio.attachAvatar({ id: story.id, revision: story.revision, target: 'card' }, data);
  const imageId = studio.cardPage().cards[0].avatar!;
  for (let i = 1; i <= 12; i++) studio.create(card(i));
  const rpc = connect();
  const thumb = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
  for (const bad of [{ imageId, data }, { imageId: '../other', data: thumb },
    { imageId, data: thumb + 'A'.repeat(65536) }]) {
    expect(await rpc('card.cover', bad)).toEqual({ saved: false });
  }
  expect(await rpc('card.cover', { imageId, data: thumb })).toEqual({ saved: true });
  const fresh = connect();
  expect(JSON.stringify(await fresh('library'))).not.toContain(thumb);
  expect(JSON.stringify(await fresh('card.page'))).not.toContain(thumb);
  expect((await fresh('card.page', { page: 1 })).cards[0].cover).toBe('data:image/webp;base64,' + thumb);
  studio.images.collect(new Set(), -1);
  expect(studio.images.cover(imageId)).toBeUndefined();
});
