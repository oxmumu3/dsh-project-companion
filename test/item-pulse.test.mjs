import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { TrackingItemsStore } from '../src/mobile-bridge/lib/tracking-items.mjs';

const noon = new Date(2026, 11, 26, 12);
const night = new Date(2026, 11, 26, 23);
const morning = new Date(2026, 11, 27, 8, 1);
const after = (date, minutes) => new Date(+date + minutes * 60_000);
const google = 'google_isolated';

function item(id, disposition = 'decision', options = {}) {
  return {
    action: 'notify', text: '已检查服务，详情见原始记录。', title: '新进展',
    quickReplies: [id], surface: 'card', strong: true,
    advisorItem: { id, revision: 1, disposition, priority: 'normal', summary: '外部访问异常' },
    ...options,
  };
}

function harness(t, { now = noon, ledger = {}, beforeSend, onSave, run, cap = 10, readers, lastChatActivity } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-item-pulse-'));
  const file = join(dir, 'tracking.json');
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const delivered = [];
  const failures = [];
  let tracking = new TrackingItemsStore(file);
  function mount() {
    tracking = new TrackingItemsStore(file);
    const wake = scope => ({ dueFollowUps, now, events }) =>
      tracking.withDueFollowUps(dueFollowUps, { scope, now }, async due => ({
        action: 'notify', wakeId: 'same-wake',
        items: await run({ due, now, events, scope, tracking }),
      }));
    return createStage4ProactivePulse({
      ledger, readers, lastChatActivity, save: () => onSave?.(ledger, tracking),
      readSettings: () => ({ cadence: '10m', dailyPushCap: cap, quietHours: { start: '22:30', end: '08:00' } }),
      paidGemini: { provider: 'gemini', tier: 'paid', model: 'gemini-test', apiKey: 'test' },
      runLocalWake: wake('local'), runGoogleWake: wake(google),
      readDueFollowUps: (scope, now) => tracking.dueFollowUps(now, { scope }),
      validateDeliveryItems: ({ notifyItems, privacyScope, wakeId }) =>
        tracking.validateNotifyItems(notifyItems, { scope: privacyScope, wakeId }),
      onProactiveMessageDelivered: ({ notifyItems, messageId, privacyScope, wakeId, now }) =>
        tracking.recordNotifiedMessages(notifyItems, messageId, { scope: privacyScope, wakeId, now }),
      onStageFailure: (...args) => failures.push(args),
      deliverProactiveMessage: async msg => {
        const override = await beforeSend?.(msg, tracking);
        if (override) return override;
        delivered.push(msg);
        return { ok: true, messageId: msg.id };
      },
    });
  }
  let pulse = mount();
  return {
    delivered, failures, get ledger() { return ledger; }, get tracking() { return tracking; },
    seed(id, endpointKind = 'outcome', scope = 'local') {
      return tracking.upsert({ id, endpointKind, content: id, followUpAt: +now }, { scope, now }).item;
    },
    restart() { ledger = JSON.parse(JSON.stringify(ledger)); pulse = mount(); },
    tick: (date = now) => pulse.tick({ now: date }),
  };
}

test('one wake retains distinct item IDs, replies and receipts, only decisions can spend push budget', async t => {
  const f = harness(t, { cap: 1, run: () => [
    item('notice', 'brief'), item('waiting', 'progress'), item('alarm', 'reminder'),
    item('fixed', 'resolved'), item('first'), item('second'), item('skip', 'progress', { action: 'silent' }),
  ] });
  for (const id of ['notice', 'waiting', 'alarm', 'fixed', 'first', 'second', 'skip']) {
    f.seed(id, id === 'alarm' ? 'reminder' : 'outcome');
  }
  await f.tick();
  assert.equal(f.delivered.length, 6);
  assert.equal(new Set(f.delivered.map(m => m.runId)).size, 6);
  assert.equal(new Set(f.delivered.map(m => m.id)).size, 6);
  assert.equal(f.ledger.daily.pushes, 1);
  assert.deepEqual(f.delivered.filter(m => m.strongPush).map(m => m.advisorItem.id), ['first']);
  for (const m of f.delivered) {
    assert.equal(m.advisorItem.revision, '1');
    assert.deepEqual(m.quickReplies, [m.advisorItem.id]);
    assert.deepEqual(m.notifyItems.map(s => s.id), [m.advisorItem.id]);
    assert.deepEqual(f.tracking.get(m.advisorItem.id).notifiedMessageIds, [m.id]);
  }
  assert.equal(f.tracking.get('alarm').status, 'done');
  assert.equal(f.tracking.get('skip').checkCount, 1);
  assert.equal(f.tracking.get('skip').followUpAt, null);
  assert.deepEqual(f.tracking.dueFollowUps(after(noon, 20)), []);
});

test('delivery exceptions, declined receipts, failed and missing items leave only their own checks for retry', async t => {
  let first = true;
  const f = harness(t, {
    run: ({ due }) => first
      ? [item('throws'), item('declined'), item('bad', 'decision', { action: 'failed' }), item('ok')]
      : due.map(row => item(row.id)),
    beforeSend(msg) {
      if (first && msg.advisorItem.id === 'throws') throw Error('not accepted');
      if (first && msg.advisorItem.id === 'declined') return { ok: false };
    },
  });
  for (const id of ['throws', 'omitted', 'ok', 'bad', 'declined']) f.seed(id);
  await f.tick();
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['ok']);
  assert.equal(f.failures.length, 1);
  assert.equal(f.tracking.get('ok').checkCount, 1);
  first = false;
  f.restart();
  assert.deepEqual(f.tracking.dueFollowUps(after(noon, 14)), []);
  assert.deepEqual(f.tracking.dueFollowUps(after(noon, 15)).map(row => row.id).sort(),
    ['bad', 'declined', 'omitted', 'throws']);
  await f.tick(after(noon, 15));
  assert.equal(f.delivered.length, 5);
  assert.equal(new Set(f.delivered.map(m => m.id)).size, 5);
  assert.ok(f.tracking.list().every(row => row.checkCount === 1));
});

test('quiet items survive restart independently, revisions and closures are rechecked on drain', async t => {
  const f = harness(t, {
    now: night, run: () => [item('urgent', 'decision', { urgent: true }), item('close'), item('move'), item('alarm', 'reminder')],
  });
  for (const id of ['urgent', 'close', 'move', 'alarm']) f.seed(id, id === 'alarm' ? 'reminder' : 'outcome');
  await f.tick();
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['urgent']);
  assert.equal(f.ledger.deferred.length, 3);
  assert.equal(f.tracking.get('alarm').status, 'open');
  f.restart();
  f.tracking.markDone('close', { now: after(night, 15) });
  f.tracking.upsert({ id: 'move', followUpAt: +after(morning, 15) }, { now: after(night, 15) });
  const result = await f.tick(morning);
  assert.equal(result.events.filter(e => e.kind === 'suppressed_stale_tracking').length, 2);
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['urgent', 'alarm']);
  assert.equal(f.ledger.deferred.length, 0);
  assert.equal(f.tracking.get('alarm').status, 'done');
  assert.equal(f.tracking.get('move').followUpAt, after(morning, 15).toISOString());
});

test('same ID across scopes stays isolated and a mismatched link cannot consume either item', async t => {
  const f = harness(t, { run: ({ scope }) => [
    item('shared'), ...(scope === 'local' ? [
      item('wrong', 'decision', { notifyItems: ['shared@1'] }),
      item('foreign', 'decision', { privacyScope: google }),
    ] : []),
  ] });
  f.seed('shared');
  f.seed('shared', 'outcome', google);
  f.seed('wrong');
  f.seed('foreign');
  await f.tick();
  assert.equal(f.delivered.length, 2);
  assert.notEqual(f.delivered[0].id, f.delivered[1].id);
  for (const m of f.delivered) {
    assert.deepEqual(f.tracking.get('shared', { scope: m.privacyScope }).notifiedMessageIds, [m.id]);
  }
  assert.equal(f.tracking.get('wrong').checkCount, 0);
  assert.equal(f.tracking.get('foreign').checkCount, 0);
});

test('identical independent event templates survive de-duplication, retries skip sent revisions', async t => {
  let cursor = 'one';
  let revision = 1;
  const f = harness(t, {
    readers: { flomo: {
      includeInitial: true, readCursor: async () => ({ token: cursor }),
      readDelta: async () => [{ id: 'note', kind: 'note', state: cursor, text: '新动态' }],
    } },
    run: () => [item('one', 'brief'), { ...item('two', 'brief'), advisorItem: { ...item('two', 'brief').advisorItem, revision } }],
  });
  const tick = async start => { await f.tick(start); await f.tick(after(start, 2)); };
  await tick(noon);
  assert.equal(f.delivered.length, 2);
  f.restart();
  cursor = 'two';
  await tick(after(noon, 20));
  assert.equal(f.delivered.length, 2);
  cursor = 'three';
  revision++;
  await tick(after(noon, 40));
  assert.equal(f.delivered.length, 3);
  assert.equal(f.delivered.at(-1).advisorItem.revision, '2');
});

test('a throw while draining the queue retries just that item and survives another restart', async t => {
  let fail = true;
  const f = harness(t, {
    now: night,
    run: () => [item('broken'), item('sibling')],
    beforeSend(msg) { if (fail && msg.advisorItem.id === 'broken') throw Error('simulated interruption'); },
  });
  f.seed('broken');
  f.seed('sibling');
  await f.tick();
  f.restart();
  await f.tick(morning);
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['sibling']);
  assert.deepEqual(f.ledger.deferred.map(row => row.message.advisorItem.id), ['broken']);
  fail = false;
  f.restart();
  await f.tick(after(morning, 14));
  assert.equal(f.delivered.length, 1);
  await f.tick(after(morning, 15));
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['sibling', 'broken']);
  assert.equal(f.ledger.deferred.length, 0);
  assert.ok(f.tracking.list().every(row => row.checkCount === 1));
});

test('activity starting during drain keeps the remaining message until the conversation is idle', async t => {
  let chat;
  const f = harness(t, {
    now: night,
    run: () => [item('first'), item('second')],
    lastChatActivity: () => chat,
    beforeSend(msg) { if (msg.advisorItem.id === 'first') chat = morning; },
  });
  f.seed('first');
  f.seed('second');
  await f.tick();
  await f.tick(morning);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.ledger.deferred.length, 1);
  await f.tick(after(morning, 2));
  assert.equal(f.delivered.length, 1);
  await f.tick(after(morning, 3));
  assert.equal(f.ledger.deferred.length, 0);
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['first', 'second']);
});

test('a refreshed item cannot be silently settled by its previous revision', async t => {
  const f = harness(t, {
    run: ({ tracking }) => {
      for (const id of ['changed', 'silent']) tracking.upsert({ id, content: '刚更新' }, { now: noon });
      return [item('changed'), item('silent', 'progress', { action: 'silent' }), item('untouched')];
    },
  });
  for (const id of ['changed', 'silent', 'untouched']) f.seed(id);
  await f.tick();
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['untouched']);
  assert.deepEqual(f.tracking.dueFollowUps(after(noon, 15)).map(row => row.id).sort(), ['changed', 'silent']);
});

test('an urgent event does not wake unrelated siblings from quiet hours', async t => {
  const f = harness(t, {
    now: night,
    readers: { flomo: {
      includeInitial: true, readCursor: async () => ({ token: 'events' }),
      readDelta: async () => [
        { id: 'early', kind: 'calendar_cancelled', state: 'x', startAt: after(night, 35).toISOString() },
        { id: 'normal', state: 'y', kind: 'note' },
      ],
    } },
    run: ({ events }) => events.map(row => item(row.id, 'decision', { sourceEventKey: row.key })),
  });
  await f.tick();
  await f.tick(after(night, 2));
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['early']);
  assert.deepEqual(f.ledger.deferred.map(row => row.message.advisorItem.id), ['normal']);
  await f.tick(morning);
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id), ['early', 'normal']);
});

test('reserve one push for the most important valid item, rechecking closures after reservation', async t => {
  const high = id => {
    const result = item(id);
    result.advisorItem.priority = 'high';
    return result;
  };
  const f = harness(t, {
    run: () => [item('normal'), high('revoked'), high('priority'), high('other')],
    onSave(ledger, tracking) {
      if (ledger.daily?.pushes && tracking.get('revoked')?.status === 'open') tracking.markDone('revoked', { now: noon });
    },
  });
  for (const id of ['normal', 'revoked', 'priority', 'other']) f.seed(id);
  await f.tick();
  assert.deepEqual(f.delivered.map(m => m.advisorItem.id).sort(), ['normal', 'other', 'priority']);
  assert.deepEqual(f.delivered.filter(m => m.strongPush).map(m => m.advisorItem.id), ['priority']);
  assert.equal(f.ledger.daily.pushes, 1);
});
