import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EntityDossierWiki } from '../src/mobile-bridge/lib/entity-dossier-wiki.mjs';
import { syncEntityWikiFromLocalState } from '../src/mobile-bridge/lib/entity-wiki-sync.mjs';

const now = new Date('2026-12-19T01:00:00Z');
const dossier = {
  id: 'quote', title: '样本', workspaceTitle: 'lab', status: 'run', statusLabel: '进行中', summary: '等待发送',
  checklist: [{ text: '发送报价', checked: false }], updatedAt: now.toISOString(),
};
const finished = {
  ...dossier, status: 'done', statusLabel: '已完成', summary: '已发出',
  checklist: [{ text: '发送报价', checked: true }],
};
const key = 'session/ses-quote';
const ref = '[[ref:dos:quote]]';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wiki = new EntityDossierWiki(dir);
  const upsert = wiki.upsertPage.bind(wiki);
  wiki.upsertPage = (payload, opts) => upsert(payload, { ...opts, gitCheckpoint: false });
  const sync = (dossiers, fields = {}) => syncEntityWikiFromLocalState({ entityWiki: wiki, now, dossiers, ...fields });
  return { wiki, sync, read: (path = key) => wiki.readPage(path) };
}

test('closing and reopening replace generated facts, summary, decisions and project tasks without stale duplicates', t => {
  const { sync, read } = fixture(t);
  const opts = { workspaces: [{ label: 'lab', root: '/tmp/lab' }] };
  assert.equal(sync([dossier], opts).created, 2);
  assert.equal(read().openItems.length, 1);
  assert.equal(read('project/lab').openItems.length, 1);
  assert.equal(sync([finished], opts).updated, 2);
  const result = read();
  assert.equal(result.openItems.length, 0);
  assert.equal(read('project/lab').openItems.length, 0);
  assert.match(result.decisions[0].text, /已完成：发送报价/);
  assert.match(result.summary, /已发出/);
  assert.doesNotMatch(result.summary, /等待发送/);
  assert.deepEqual(result.facts.map(f => f.text), ['进展摘要：已发出 ' + ref]);
  assert.ok(result.changeLog.some(entry => entry.includes('Retracted') && entry.includes('等待发送')));
  assert.equal(sync([finished], opts).updated, 0);
  assert.equal(read().contentHash, result.contentHash);
  sync([dossier], opts);
  assert.equal(read().decisions.length, 0);
  assert.equal(read().openItems.length, 1);
});

test('the 19th and later changes survive a saturated legacy auto page while unrelated notes remain', t => {
  const { sync, read, wiki } = fixture(t);
  wiki.upsertPage({
    type: 'session', slug: 'ses-quote', title: '样本', sources: { 'dos:quote': '本地工作会话 样本 (lab)' },
    summary: { text: '工作区「lab」会话「样本」（状态：进行中）。等待发送 ' + ref, reason: 'legacy' },
    facts: [...Array.from({length:18}, (_, i) => ({ text: '进展摘要：旧记录' + i + ' ' + ref })), { text: '独立备忘' }],
    openItems: [{ text: '发送报价 ' + ref }, { text: '人工备注 ' + ref }],
  });
  for (let i = 19; i <= 28; i++) {
    const summary = '样本已发出' + i;
    assert.deepEqual(sync([{ ...finished, summary }]).skipped, []);
    assert.ok(read().facts.some(f => f.text.includes(summary)));
  }
  assert.deepEqual(read().openItems.map(item => item.text), ['人工备注 ' + ref]);
  assert.equal(read().facts.length, 2);
  assert.ok(read().facts.some(f => f.text === '独立备忘'));
});

test('human summary, title, and list edits survive synchronization, including a manually withdrawn row', t => {
  const { sync, read, wiki } = fixture(t);
  sync([dossier]);
  const before = read();
  wiki.upsertPage({
    type: before.type, slug: before.slug, title: '自订标题', expectedHash: before.contentHash,
    summary: { text: '人工确认过的导语 ' + ref, reason: '用户编辑' },
    facts: [{ id: before.facts[0].id, retracted: '手工撤回' }],
    openItems: [{ id: before.openItems[0].id, text: '留作人工核对 ' + ref }],
  });
  sync([dossier]);
  assert.equal(read().facts.length, 0);
  assert.equal(read().openItems.length, 1);
  sync([finished]);
  assert.equal(read().title, '自订标题');
  assert.equal(read().summary, '人工确认过的导语 ' + ref);
  assert.deepEqual(read().openItems.map(row => row.text), ['留作人工核对 ' + ref]);
});

test('fully manual lists report capacity without preventing an independent summary or closing update', t => {
  const { sync, read, wiki } = fixture(t);
  sync([{ ...dossier, summary: '' }]);
  wiki.upsertPage({ type: 'session', slug: 'ses-quote', facts: Array.from({length:20}, (_, i) => ({ text: '手工' + i })) });
  assert.equal(sync([finished]).skipped[0].code, 'LIST_LIMIT_EXCEEDED');
  assert.equal(read().facts.length, 20);
  assert.equal(read().openItems.length, 0);
  assert.match(read().summary, /已发出/);
});

test('hash conflicts cannot overwrite a newer edit', t => {
  const { sync, read, wiki } = fixture(t);
  sync([dossier]);
  const upsert = wiki.upsertPage;
  wiki.upsertPage = (payload, opts) => {
    upsert({ type: payload.type, slug: payload.slug, summary: { text: '并发修订 ' + ref, reason: '测试' } });
    return upsert(payload, opts);
  };
  assert.equal(sync([finished]).skipped[0].code, 'HASH_MISMATCH');
  assert.equal(read().summary, '并发修订 ' + ref);
});

test('identical source texts are distinct, only explicit completion or a complete inventory retracts records', t => {
  const { sync, read } = fixture(t);
  const topic = 'topic/active-focus';
  const a = { id: 'a', status: 'open', scope: 'local', content: '待复核' };
  const b = { ...a, id: 'b' };
  const focus = { id: 'f', text: '旧版', category: 'active_focus', sourceKind: 'manual' };
  sync([], { trackingItems: [a, b], memoryItems: [focus] });
  assert.equal(read(topic).openItems.length, 2);
  sync([], { trackingItems: [{ ...a, status: 'done' }], memoryItems: [{ ...focus, text: '新版' }] });
  assert.deepEqual(read(topic).openItems.map(row => row.text), ['待复核 [[ref:trk:b]]']);
  assert.deepEqual(read(topic).facts.map(row => row.text), ['新版 [[ref:mem:f]]']);
  sync([], { trackingItemsComplete: true, memoryItemsComplete: true });
  assert.deepEqual(read(topic).openItems, []);
  assert.deepEqual(read(topic).facts, []);
});

test('all Google-protected fields stay out of local wiki, as do denied sessions and protected fallback triggers', t => {
  const { sync, wiki } = fixture(t);
  const denied = { ...dossier, id: 'denied' };
  const reported = sync([
    { ...dossier, privacyScope: 'google_isolated' },
    { ...dossier, id: 'isolated', scope: 'google_isolated' },
    { ...dossier, id: 'source', source: 'GMAIL' },
    { ...dossier, id: 'trigger', prebakeTrigger: { source: 'drive' } }, denied,
  ], {
    isAllowedSession: id => id !== denied.id,
    workspaces: [{ root: '/tmp/lab', privacyScope: 'google_isolated' }],
    trackingItems: [{ id: 'a', content: 'test', scope: 'local', privacyScope: 'google_isolated' }],
    memoryItems: [{ id: 'f', text: 'test', category: 'active_focus', sourceKind: 'manual', scope: 'google_isolated' }],
    trackingItemsComplete: true, memoryItemsComplete: true,
  });
  assert.equal(reported.created, 0);
  assert.deepEqual(wiki.listPages(), []);
});

test('an older source cannot reopen either the session or the project after completion', t => {
  const { sync, read } = fixture(t);
  const fields = { workspaces: [{ label: 'lab', root: '/tmp/lab' }] };
  sync([dossier], fields);
  sync([{ ...finished, updatedAt: new Date(+now + 60_000).toISOString() }], fields);
  assert.equal(sync([dossier], fields).skipped[0].code, 'STALE_SOURCE');
  assert.equal(read().openItems.length, 0);
  assert.equal(read('project/lab').openItems.length, 0);
});
