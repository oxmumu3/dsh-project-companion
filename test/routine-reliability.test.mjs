import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { TrackingItemsStore } from '../src/mobile-bridge/lib/tracking-items.mjs';
import { runProactivePulseTick } from '../src/mobile-bridge/lib/proactive-pulse.mjs';

const at = (day, h, m = 0, s = 0) => new Date(2026, 11, day, h, m, s);
const now = at(25, 18, 30);
const later = min => new Date(+now + min * 60_000);
const silent = '[[PROACTIVE_SILENT]]';

function fixture(t, run, online = false) {
  t.mock.timers.enable({ apis: ['Date'], now: +now });
  const root = mkdtempSync(join(tmpdir(), 'bridge-reliability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dshHome = join(root, 'dsh');
  mkdirSync(dshHome);
  const sends = [];
  function load() {
    const store = new DotBridgeStore({
      dshHome, stateDir: join(root, 'state'), hasActiveMobileClients: () => online,
      fetchImpl: async () => { throw Error('unexpected network request'); },
      dshRunner: run,
      execOverrides: {
        sendWeChatImpl: async payload => {
          sends.push(payload);
          return { ok: false, outcome: 'not_running', retrySafe: true, error: 'test only' };
        },
      },
    });
    const original = store.getConnectors.bind(store);
    store.getConnectors = () => {
      const state = original();
      return { ...state, contextMode: 'full_local', connectors: [
        ...state.connectors.filter(c => c.id !== 'wechat'),
        { id: 'wechat', enabled: true, connected: true },
      ] };
    };
    return store;
  }
  return { load, sends, root };
}

function seed(items, id, checks = 0, scope = 'local') {
  const input = { id, content: 'probe-' + id, followUpAt: +now };
  items.upsert(input, { now, scope });
  for (let i = 0; i < checks; i++) {
    items.claimDueFollowUp(id, { now, scope });
    items.upsert(input, { now, scope });
  }
}

for (const counts of [[5], [25, 14, 12, 2, 1].flatMap((n, i) => Array(n).fill(i))]) {
  test('failed wake preserves ' + counts.length + ' checks through restart and only charges success', async t => {
    const calls = [];
    const { load, sends } = fixture(t, async ({ prompt }) => {
      const due = prompt.split('<due_follow_ups>')[1].split('</due_follow_ups>')[0];
      assert.doesNotMatch(due, /followUpLease/);
      calls.push((due.match(/probe-/g) || []).length);
      return calls.length === 1 ? { ok: false, error: 'test interrupt' } : { ok: true, replyText: silent };
    });
    const before = load();
    counts.forEach((n, i) => seed(before.trackingItems, 'p' + i, n));
    before.trackingItems.upsert({ id: 'future', content: 'control', followUpAt: +later(60) }, { now });
    await before.pulse.tick({ now });
    const after = load();
    assert.deepEqual(after.trackingItems.dueFollowUps(later(14)), []);
    const due = after.trackingItems.dueFollowUps(later(15));
    assert.equal(due.length, counts.length);
    for (const row of due) assert.equal(row.checkCount, counts[Number(row.id.slice(1))]);
    await after.pulse.tick({ now: later(30) });
    const final = load();
    await final.pulse.tick({ now: later(45) });
    assert.deepEqual(calls, [counts.length, counts.length]);
    for (const row of final.trackingItems.list().filter(i => i.id !== 'future')) {
      assert.equal(row.checkCount, 1 + counts[Number(row.id.slice(1))]);
      assert.equal(row.followUpAt, null);
    }
    assert.deepEqual(final.trackingItems.dueFollowUps(later(60)).map(i => i.id), ['future']);
    assert.deepEqual(sends, []);
  });
}

test('partial failure preserves completion, reschedule, removal and cancellation', async t => {
  let store;
  const calls = [];
  const { load } = fixture(t, async ({ prompt }) => {
    calls.push(prompt.split('<due_follow_ups>')[1].split('</due_follow_ups>')[0]);
    if (calls.length === 1) {
      store.trackingItems.markDone('closed', { now });
      store.trackingItems.upsert({ id: 'moved', followUpAt: +later(60) }, { now });
      store.trackingItems.remove('removed');
      store.trackingItems.upsert({ id: 'cancelled', followUpAt: null }, { now });
      store.trackingItems.upsert({ id: 'pending', note: 'started' }, { now });
      throw Error('interrupted');
    }
    return { ok: true, replyText: silent };
  });
  store = load();
  for (const id of ['closed', 'moved', 'removed', 'cancelled', 'pending']) seed(store.trackingItems, id);
  await store.pulse.tick({ now });
  store = load();
  await store.pulse.tick({ now: later(30) });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /probe-pending/);
  assert.doesNotMatch(calls[1], /probe-(closed|moved|removed|cancelled)/);
  const after = load().trackingItems;
  assert.deepEqual(after.dueFollowUps(later(60)).map(i => i.id), ['moved']);
  assert.equal(after.list({ includeDone: true }).find(i => i.id === 'closed').status, 'done');
  assert.equal(after.list().find(i => i.id === 'pending').checkCount, 1);
});

test('crash before a result leaves a recoverable disk reservation in the original scope', async t => {
  const { root } = fixture(t);
  const file = join(root, 'items.json');
  const scope = 'google_isolated';
  const store = new TrackingItemsStore(file);
  seed(store, 'same');
  seed(store, 'same', 0, scope);
  const initial = store.dueFollowUps(now, { scope });
  void store.withDueFollowUps(initial, { scope, now }, () => new Promise(() => {}));
  const restarted = new TrackingItemsStore(file);
  assert.equal(restarted.dueFollowUps(now).length, 1);
  assert.equal(restarted.dueFollowUps(later(14), { scope }).length, 0);
  const due = restarted.dueFollowUps(later(15), { scope });
  assert.equal(due.length, 1);
  const result = await restarted.withDueFollowUps(due, { scope, now: later(15) }, async () => ({ action: 'notify' }));
  result.settleFollowUps();
  assert.deepEqual(new TrackingItemsStore(file).dueFollowUps(later(60), { scope }), []);
  assert.equal(restarted.dueFollowUps(later(60)).length, 1);
});

test('a stale completion cannot consume an active replacement lease', async t => {
  const { root } = fixture(t);
  const store = new TrackingItemsStore(join(root, 'items.json'));
  seed(store, 'p');
  const due = store.dueFollowUps(now);
  let release;
  const old = store.withDueFollowUps(due, { now }, () => new Promise(r => { release = r; }));
  await store.withDueFollowUps(due, { now: later(1) }, async items => {
    assert.deepEqual(items, []);
    return { action: 'silent' };
  });
  await store.withDueFollowUps(due, { now: later(15) }, async () => ({ action: 'failed' }));
  release({ action: 'notify', text: 'outdated' });
  assert.equal((await old).action, 'failed');
  assert.equal(store.dueFollowUps(later(30))[0].checkCount, 0);
});

async function routine(store, options = {}) {
  return (await store.manageRoutine({
    title: '定时检查', triggerKind: 'daily', timeOfDay: '09:00',
    instruction: '只核查状态', now: at(24, 8), ...options,
  })).routine;
}

for (const [label, args, text, cards, approve] of [
  ['default', {}, '成功', 1, false],
  ['explicitly disabled', { notifyWeChat: false }, '成功', 1, false],
  ['silent token wins', { notifyWeChat: true }, silent, 0, false],
  ['receipt only overrides proposed action', { silent: true, notifyWeChat: true }, '已更新', 0, false],
  ['approval required', { notifyWeChat: true }, '成功', 1, true],
]) {
  test('offline routine ' + label + ' never bypasses explicit confirmation', async t => {
    let runs = 0;
    const { load, sends } = fixture(t, async () => { runs++; return { ok: true, replyText: text }; });
    const store = load();
    const r = await routine(store, args);
    const options = { now, source: 'scheduled_pulse', execKey: 'rtn:' + r.id + ':2026-12-25:09:00' };
    const result = await store.executeRoutineNow(r.id, options);
    const again = await load().executeRoutineNow(r.id, options);
    assert.equal(again.skipped, 'already_ran');
    assert.equal(runs, 1);
    const messages = result.snapshot.messages.filter(m => m.proactive);
    assert.equal(messages.length, cards);
    const approvals = messages.flatMap(m => m.widgets || []).filter(w => w.kind === 'action_confirm');
    assert.equal(approvals.length, Number(approve));
    if (text !== silent) assert.equal(again.routine.lastReceipt, text);
    assert.deepEqual(sends, []);
    if (approve) {
      assert.equal(approvals[0].status, 'pending');
      const actionId = approvals[0].actionId;
      await store.confirmPendingAction({ actionId, decision: 'approve' });
      await store.confirmPendingAction({ actionId, decision: 'approve' });
      assert.equal(sends.length, 1);
    }
  });
}

test('no text pattern grants permission and explicit disable replaces approval preference', async t => {
  const { load } = fixture(t);
  const store = load();
  const a = await store.manageRoutine({ rawText: '每天上午9点检查，不发我微信', now });
  assert.equal(a.routine.notifyWeChat, false);
  const b = await store.manageRoutine({ id: a.routine.id, notifyWeChat: true, now });
  assert.equal(b.routine.notifyWeChat, true);
  const c = await store.manageRoutine({ id: a.routine.id, notifyWeChat: false, now });
  assert.equal(c.routine.notifyWeChat, false);
  await assert.rejects(store.manageRoutine({ id: a.routine.id, notifyWeChat: 'true', now }));
});

for (const online of [false, true]) {
  test('inbox requires explicit opt-in, phone ' + (online ? 'online' : 'offline'), async t => {
    const { load, sends } = fixture(t, undefined, online);
    const store = load();
    await store.deliverProactiveOutreach({ title: '自动核查', text: '进度有变化', strongPush: true, now });
    for (const value of [undefined, null, 0, 'false', true]) {
      const res = await store.pushInboxDelivery({ text: '控制组 ' + String(value), skipWeChatFallback: value });
      assert.equal(res.skipWeChatFallback, true);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sends, []);
    const input = { text: '明确要求微信兜底', skipWeChatFallback: false };
    await store.pushInboxDelivery(input);
    await store.pushInboxDelivery(input);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sends.length, online ? 0 : 1);
  });
}

for (const retry of [false, true]) {
  test('catch-up preserves today through ' + (retry ? 'failure and restart' : 'a near-slot start'), async t => {
    let runs = 0;
    const { load, sends } = fixture(t, async () => {
      runs++;
      return retry && runs === 1 ? { ok: false, error: 'interrupt' } : { ok: true, replyText: '更新' };
    });
    let store = load();
    const r = await routine(store, { silent: true });
    const tick = async time => runProactivePulseTick({ store, now: time });
    if (retry) {
      const insightBefore = store.state.liveInsight;
      await tick(at(25, 0, 41));
      assert.deepEqual(store.state.liveInsight, insightBefore);
      store = load();
      await tick(at(25, 0, 48));
      assert.equal(runs, 1);
      await tick(at(25, 0, 56));
    } else {
      await tick(at(25, 8, 59, 52));
    }
    assert.equal(store.state.routines.find(i => i.id === r.id).nextRunAt, +at(25, 9));
    store = load();
    await tick(at(25, 9));
    await tick(at(25, 9, 1));
    const history = store.state.proactiveLedger.history;
    for (const day of [24, 25]) assert.ok(history['rtn:' + r.id + ':2026-12-' + day + ':09:00']);
    assert.equal(runs, retry ? 3 : 2);
    assert.deepEqual(sends, []);
  });
}

test('empty reply is not a silent check, and echoing the same time cannot settle the work', async t => {
  let store;
  const { load } = fixture(t, async () => {
    store.trackingItems.upsert({ id: 'open', note: 'checking', followUpAt: +now }, { now });
    return { ok: true, replyText: ' ' };
  });
  store = load();
  seed(store.trackingItems, 'open', 5);
  await store.pulse.tick({ now });
  const after = load().trackingItems;
  assert.equal(after.dueFollowUps(later(14)).length, 0);
  assert.equal(after.dueFollowUps(later(15))[0].checkCount, 5);
  after.upsert({ id: 'open', followUpAt: +later(60) }, { now: later(20) });
  assert.equal(after.dueFollowUps(later(60))[0].checkCount, 5);
});

test('failed card write leaves the due check eligible and successful delivery settles once', async t => {
  let runs = 0;
  const { load, sends } = fixture(t, async () => {
    runs++;
    return { ok: true, replyText: '有进展' };
  });
  const store = load();
  seed(store.trackingItems, 'open');
  store.deliverProactiveOutreach = async () => ({ ok: false });
  await store.pulse.tick({ now });
  const after = load();
  assert.equal(after.trackingItems.dueFollowUps(later(15)).length, 1);
  await after.pulse.tick({ now: later(30) });
  const final = load();
  assert.equal(final.trackingItems.dueFollowUps(later(60)).length, 0);
  assert.equal(final.state.messages.filter(m => m.proactive).length, 1);
  assert.equal(runs, 2);
  assert.deepEqual(sends, []);
});

test('watch failure preserves the cursor and only counts a successful retry', async t => {
  let runs = 0;
  const { load } = fixture(t, async () => {
    runs++;
    return runs === 1 ? { ok: false } : { ok: true, replyText: silent };
  });
  let store = load();
  const r = await routine(store, { triggerKind: 'watch_workspace', watchQuery: 'example' });
  const cursor = r.lastCheckedAt;
  const tick = async time => {
    store.canUseSessionInModel = () => true;
    store.dshProjection.desktopDossiers = [{ id: 'd', title: 'example', updatedAt: later(-1).toISOString() }];
    return (await runProactivePulseTick({ store, now: time })).triggered;
  };
  assert.equal(await tick(now), 0);
  store = load();
  assert.equal(store.state.routines.find(i => i.id === r.id).lastCheckedAt, cursor);
  assert.equal(await tick(later(10)), 0);
  assert.equal(await tick(later(15)), 1);
  assert.equal(await tick(later(60)), 0);
  assert.equal(runs, 2);
});

test('an explicit schedule timezone distinguishes both occurrences across DST', async () => {
  const first = new Date('2026-03-08T06:30:00Z');
  const second = new Date('2026-03-09T05:30:00Z');
  const r = { id: 'tz', triggerKind: 'daily', timeZone: 'America/Los_Angeles', timeOfDay: '22:30', nextRunAt: +first };
  const calls = [];
  const store = { state: { routines: [r] }, async executeRoutineNow(id, opts) {
    calls.push(opts.execKey);
    r.nextRunAt = +second;
    return { ok: true };
  } };
  for (const time of [first, second]) await runProactivePulseTick({ store, now: time });
  assert.deepEqual(calls, ['rtn:tz:2026-03-07:22:30', 'rtn:tz:2026-03-08:22:30']);
});

test('a deferred card survives restart and a rejected write without running the model again', async t => {
  let runs = 0;
  const { load, sends } = fixture(t, async () => {
    runs++;
    return { ok: true, replyText: '有进展' };
  });
  let store = load();
  seed(store.trackingItems, 'night');
  await store.pulse.tick({ now: at(25, 23) });
  store = load();
  assert.equal(store.state.proactiveLedger.deferred.length, 1);
  assert.equal(store.trackingItems.dueFollowUps(at(26, 8)).length, 0);
  store.deliverProactiveOutreach = async () => ({ ok: false });
  await store.pulse.tick({ now: at(26, 8, 1) });
  store = load();
  assert.equal(store.state.proactiveLedger.deferred.length, 1);
  await store.pulse.tick({ now: at(26, 8, 17) });
  store = load();
  assert.equal(store.state.proactiveLedger.deferred.length, 0);
  assert.equal(store.state.messages.filter(m => m.proactive).length, 1);
  assert.equal(runs, 1);
  assert.deepEqual(sends, []);
});

test('a persisted card remains unique if acknowledgement fails after writing it', async t => {
  let runs = 0;
  const { load, sends } = fixture(t, async () => {
    runs++;
    return { ok: true, replyText: '进展 ' + runs };
  });
  const store = load();
  seed(store.trackingItems, 'open');
  const deliver = store.deliverProactiveOutreach.bind(store);
  store.deliverProactiveOutreach = async payload => {
    await deliver(payload);
    throw Error('lost acknowledgement');
  };
  await assert.rejects(store.pulse.tick({ now }), /lost acknowledgement/);
  const after = load();
  await after.pulse.tick({ now: later(30) });
  assert.equal(after.state.messages.filter(m => m.proactive).length, 1);
  assert.equal(runs, 1);
  assert.equal(after.trackingItems.dueFollowUps(later(60)).length, 0);
  assert.deepEqual(sends, []);
});

test('a full overnight queue keeps all accepted follow-ups and leaves the next one recoverable', async t => {
  const { load, sends } = fixture(t, async () => ({ ok: true, replyText: '额外的事项有结果' }));
  const store = load();
  for (let i = 0; i < 12; i++) {
    store.state.proactiveLedger.deferred.push({
      followUp: true, deliverAt: +at(26, 8), message: { id: 'reserved-' + i, text: '保留的待办 ' + i },
    });
  }
  seed(store.trackingItems, 'next');
  await store.pulse.tick({ now: at(25, 23) });
  const after = load();
  assert.deepEqual(after.state.proactiveLedger.deferred.map(row => row.message.id),
    Array.from({ length: 12 }, (_, i) => 'reserved-' + i));
  assert.equal(after.trackingItems.dueFollowUps(at(25, 23, 15))[0].checkCount, 0);
  assert.deepEqual(sends, []);
});
