import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createMicroCardsStore, sanitizeHttpsUrl, sanitizeMicroCardOverview, sanitizeMicroCardSections,
} from '../src/mobile-bridge/lib/micro-cards.mjs';

const link = 'https://example.org/Users/demo/release?q=v2#notes';
const figure = { label: '版本', value: '1.0.0-beta.2', unit: '', note: '默认安装版' };
const blocks = [{ type: 'metric_strip', items: [{ label: '读数', value: '12' }] }];

test('overview requires figures, limits both readings and event text, and accepts explicit zeroes', () => {
  assert.equal(sanitizeMicroCardOverview({ event: '没有读数', figures: [{}] }), null);
  const overview = sanitizeMicroCardOverview({
    figures: [null, figure, { label: '计数', value: 0 }, figure],
    event: 'a'.repeat(130),
  });
  assert.deepEqual(overview.figures, [figure, { label: '计数', value: '0', unit: '', note: '' }]);
  assert.equal(overview.event.length, 96);
  const unicode = sanitizeMicroCardOverview({ figures: [figure], event: '𠮷'.repeat(100) });
  assert.equal(unicode.event, '𠮷'.repeat(95) + '…');
  assert.equal(sanitizeMicroCardOverview({ figures: [figure] }).event, null);
});

test('all five section payloads are bounded, allowlisted and stable on repeated reads', () => {
  const sections = sanitizeMicroCardSections([
    { kind: 'unknown', data: 'drop' },
    { kind: 'source_links', title: '链接', entries: [{ title: '文档', url: link }, { title: '历史', url: 'http://example.org' }], script: 'drop' },
    { kind: 'notes', statusRow: { dot: 'unknown', text: 'OK' }, paragraphs: ['', 'first', '过长'.repeat(150)], columns: ['drop'] },
    { kind: 'rank_lists', lists: [{ title: '排名', metricKey: 'stars', items: [{ rank: 1, name: '示例', value: '★ 12', url: 'javascript:void(0)' }] }] },
    { kind: 'metric_trend', figures: [figure], sparkline: { label: '趋势', points: [0, null, '3', Infinity, 8], labels: ['A', 'B', 'C', 'D', 'E'] } },
    { kind: 'table', columns: ['项目', '数量'], tableRows: [['a', 0], ['b', '']] },
  ]);
  assert.deepEqual(sections.map(s => s.id), ['sec-0-source_links', 'sec-1-notes', 'sec-2-rank_lists', 'sec-3-metric_trend', 'sec-4-table']);
  assert.equal(sections[0].entries[0].url, link);
  assert.equal(sections[0].entries[1].url, null);
  assert.equal('script' in sections[0], false);
  assert.equal('columns' in sections[1], false);
  assert.deepEqual(sections[1].statusRow, { dot: 'quiet', text: 'OK' });
  assert.equal(sections[1].paragraphs.length, 2);
  assert.equal(sections[1].paragraphs[1].length, 220);
  assert.equal(sections[2].lists[0].items[0].url, null);
  assert.deepEqual(sections[3].sparkline.points, [0, 8]);
  assert.deepEqual(sections[3].sparkline.labels, ['A', 'E']);
  assert.deepEqual(sections[4].tableRows, [['a', '0'], ['b', '—']]);
  assert.deepEqual(sanitizeMicroCardSections(sections), sections);
});

test('empty payloads disappear and oversized collections have bounded display sizes', () => {
  assert.deepEqual(sanitizeMicroCardSections([
    { kind: 'source_links', entries: [] }, { kind: 'notes', statusRow: {}, paragraphs: ['  '] },
    { kind: 'rank_lists', lists: [{ items: [] }] }, { kind: 'metric_trend', figures: [] },
    { kind: 'table', columns: ['one'], tableRows: [['a']] },
  ]), []);
  const many = value => Array(40).fill(value);
  const section = (kind, data) => sanitizeMicroCardSections([{ kind, ...data }])[0];
  assert.equal(section('source_links', { entries: many({ title: 'a' }) }).entries.length, 10);
  assert.equal(section('notes', { paragraphs: many('a') }).paragraphs.length, 6);
  const ranks = section('rank_lists', { lists: many({ title: 'list', items: many({ name: 'item', value: '1' }) }) });
  assert.equal(ranks.lists.length, 2);
  assert.deepEqual(ranks.lists[0].items.map(item => item.rank), [1, 2, 3, 4, 5]);
  const trend = section('metric_trend', { figures: many(figure), sparkline: { points: many(0) } });
  assert.equal(trend.figures.length, 3);
  assert.equal(trend.sparkline.points.length, 30);
  const table = section('table', { columns: many('column'), tableRows: many(many('cell')) });
  assert.equal(table.columns.length, 4);
  assert.equal(table.tableRows.length, 20);
  assert.ok(table.tableRows.every(row => row.length === 4));
  assert.equal(sanitizeMicroCardSections(many({ kind: 'notes', paragraphs: ['a'] })).length, 8);
});

test('only absolute HTTPS URLs of at most 300 characters survive, without text redaction', () => {
  const limit = 'https://example.org/'.padEnd(300, 'a');
  assert.equal(sanitizeHttpsUrl('  ' + link + '  '), link);
  assert.equal(sanitizeHttpsUrl(limit), limit);
  for (const raw of [undefined, '', '/relative', 'javascript:alert(1)', 'http://example.org', 'file:///etc/hosts', limit + 'a']) {
    assert.equal(sanitizeHttpsUrl(raw), null);
  }
});

test('workspace refresh replaces a snapshot atomically and old blocks-only data clears optional fields', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-v2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, 'state.json');
  const file = path.join(root, 'card.json');
  const open = () => createMicroCardsStore({ statePath, getAuthorizedWorkspaces: () => [{ root }] });
  const previous = { sourceCheckedAt: '2026-12-01T00:00:00Z', overview: { figures: [figure] }, sections: [{ kind: 'notes', paragraphs: ['first'] }] };
  const store = open();
  const seeded = store.proposeCard({ id: 'sample', collector: { kind: 'workspace_json', relativePath: 'card.json' }, blocks, ...previous });
  assert.equal(seeded.sourceCheckedAt, previous.sourceCheckedAt);
  assert.equal(seeded.overview.figures[0].value, figure.value);
  assert.deepEqual(store.proposeCard({ id: 'sample', title: 'new' }).sections, seeded.sections);
  fs.writeFileSync(file, '{}');
  const failed = await store.refreshCard('sample');
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.card.overview, seeded.overview);
  fs.writeFileSync(file, JSON.stringify({ blocks }));
  const refreshed = await store.refreshCard('sample');
  assert.equal(refreshed.ok, true);
  const card = open().getCard('sample');
  assert.equal(card.sourceCheckedAt, null);
  assert.equal(card.overview, null);
  assert.deepEqual(card.sections, []);
  assert.deepEqual(card.blocks, seeded.blocks);
});

test('static snapshots retain their source timestamp through refresh and reject invalid calendar dates', async () => {
  const store = createMicroCardsStore();
  const stamp = '2026-12-06T19:20:00.123456+08:00';
  store.proposeCard({ id: 'static', sourceCheckedAt: stamp, overview: { figures: [figure] }, blocks });
  assert.equal((await store.refreshCard('static')).card.sourceCheckedAt, stamp);
  for (const invalid of ['today', '12/05/2026', '1', '2026-02-30T12:00:00Z', 1765000000000]) {
    assert.equal(store.proposeCard({ id: 'static', sourceCheckedAt: invalid }).sourceCheckedAt, null);
  }
});
