import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPersonalProfile } from '../src/personal-profile.js';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { TrackingItemsStore } from '../src/mobile-bridge/lib/tracking-items.mjs';
import { runNightlyDreaming } from '../src/mobile-bridge/lib/living-memory.mjs';
import { runProactivePulseTick } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { computeNextRunAt } from '../src/mobile-bridge/lib/routines-engine.mjs';

const now = new Date('2026-12-19T00:00:00Z');
const due = new Date(+now + 3_600_000).toISOString();
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-memory-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bridge(t, modelStep) {
  t.mock.timers.enable({ apis: ['Date'], now: +now });
  const root = temp(t);
  const dshHome = join(root, 'dsh');
  mkdirSync(dshHome);
  return new DotBridgeStore({
    stateDir: join(root, 'state'), dshHome, dotMemoryHome: null, codexHome: null,
    modelStep, fetchImpl: async () => { throw new Error('unexpected network'); },
    execOverrides: { sendWeChatImpl: assert.fail },
  });
}

async function exhaust(items, scope) {
  const params = { scope, now };
  const input = { id: 'a', content: '等待样本回执', followUpAt: +now };
  items.upsert(input, params);
  for (let i = 0; i < 6; i++) {
    const selected = items.dueFollowUps(now, { scope });
    assert.equal(selected.length, 1);
    await items.withDueFollowUps(selected, params, async () => ({ action: 'silent' }));
    const { item } = items.upsert(input, params);
    assert.equal(item.followUpState, i === 5 ? 'paused' : 'scheduled');
    assert.equal(item.checkCount, i + 1);
  }
}

for (const scope of ['local', 'google_isolated']) {
  test('six checks pause without a false next appointment; only an authorized new time restores ' + scope, async t => {
    const file = join(temp(t), 'items.json');
    let items = new TrackingItemsStore(file);
    await exhaust(items, scope);
    items = new TrackingItemsStore(file);
    const input = { id: 'a', followUpAt: due, userReschedule: true };
    const params = { scope, now };
    const { item: paused } = items.upsert(input, params);
    assert.equal(paused.followUpAt, null);
    assert.match(paused.pauseReason, /上限/);
    assert.deepEqual(items.dueFollowUps(due, { scope }), []);
    assert.throws(() => items.upsert({ id: 'a', followUpAt: 'bad' }, params));
    assert.equal(items.upsert(input, { ...params, userReschedule: true }).item.checkCount, 0);
    assert.equal(items.dueFollowUps(due, { scope })[0].id, 'a');
    assert.equal(items.list({ scope: scope === 'local' ? 'google_isolated' : 'local' }).length, 0);
    assert.equal(items.claimDueFollowUp('a', { scope, now: due }).followUpState, 'waiting_event');
    assert.equal(items.markDone('a', params).item.followUpState, 'done');
    assert.equal(items.upsert(input, { ...params, userReschedule: true }).item.followUpState, 'done');
  });
}

test('sixth reschedule from a running wake cannot authorize itself', async t => {
  const items = new TrackingItemsStore(join(temp(t), 'items.json'));
  const input = { id: 'a', content: '等待反馈', followUpAt: +now };
  for (let n = 0; n < 5; n++) {
    items.upsert(input, { now });
    items.claimDueFollowUp('a', { now });
  }
  items.upsert(input, { now });
  await items.withDueFollowUps(items.dueFollowUps(now), { now }, async () => {
    const { item } = items.upsert({ id: 'a', followUpAt: due }, { now });
    assert.equal(item.followUpState, 'paused');
    assert.equal(item.followUpAt, null);
    return { action: 'silent' };
  });
  assert.equal(items.list()[0].checkCount, 6);
});

test('a current quoted request can resume a paused item through the actual agent tool, unlike a background call', async t => {
  const text = '请把样本回执改到一小时后再查';
  const args = { id: 'a', action: 'upsert', followUpAt: due, quote: text };
  let rounds = 0;
  const store = bridge(t, async () => ++rounds === 1 ? {
    tool_calls: [{ id: 't1', type: 'function', function: { name: 'manage_tracking_item', arguments: JSON.stringify(args) } }],
  } : { content: '收到。' });
  await exhaust(store.trackingItems, 'local');
  const untrusted = await store.handleButlerToolCall({ tool: 'track', args });
  assert.equal(untrusted.item.followUpState, 'paused');
  await store.streamCommand({ text });
  assert.equal(rounds, 2);
  assert.equal(store.trackingItems.list()[0].followUpAt, due);
});

test('routine tool keeps a fixed zone across unrelated edits, resets retry slots, rejects typos, and supports device time', async t => {
  const store = bridge(t);
  const args = { action: 'add', cadence: 'daily', instruction: '整理样本', timeOfDay: '09:00', timeZone: 'Asia/Tokyo' };
  const first = await store.handleButlerToolCall({ tool: 'routine', args });
  assert.equal(first.ok, true);
  const { id } = first.routine;
  assert.equal(first.routine.timeZone, 'Asia/Tokyo');
  assert.equal(first.routine.nextRunAt, Date.parse('2026-12-20T00:00:00Z'));
  assert.match(first.routine.nextRunLabel, /明日 09:00.*Asia\/Tokyo/);
  const edited = await store.manageRoutine({ id, title: '样本' });
  assert.equal(edited.routine.timeZone, 'Asia/Tokyo');
  edited.routine.retrySlotAt = +now;
  for (const timeZone of ['Local', 'America/NotReal', '+03:00', '', 8]) {
    assert.throws(() => computeNextRunAt({ ...edited.routine, timeZone }, now), /时区/);
    await assert.rejects(store.manageRoutine({ id, timeZone }), /时区/);
  }
  const moved = await store.manageRoutine({ id, timeZone: 'Europe/London' });
  assert.equal(moved.routine.nextRunAt, Date.parse('2026-12-19T09:00:00Z'));
  assert.equal(moved.routine.retrySlotAt, null);
  assert.equal((await store.manageRoutine({ id, timeZone: 'device' })).routine.timeZone, null);
});

test('invalid legacy zone never executes in host time and does not block another valid routine', async () => {
  const row = { triggerKind: 'daily', timeOfDay: '08:00', nextRunAt: +now };
  const calls = [];
  const store = {
    state: { routines: [{ ...row, id: 'broken', timeZone: 'Local' }, { ...row, id: 'ok', timeZone: 'UTC' }] },
    executeRoutineNow: async id => { calls.push(id); return { ok: true }; },
  };
  await runProactivePulseTick({ store, now });
  assert.deepEqual(calls, ['ok']);
  assert.equal(store.state.routines[0].nextRunAt, null);
  assert.match(store.state.routines[0].nextRunLabel, /时区无效/);
});

const quote = '晚上九点之后不要催我开会';
const correction = scope => ({
  id: 'rule1', kind: 'explicit', patternKey: 'meeting', summary: '九点后静音', quote,
  quoteSource: 'chat-1', sourceText: quote, at: now.toISOString(), correction: { scope, quietHours: { start: '21:00' } },
});

test('topic and unspecified corrections retain the user boundary on both engines', async () => {
  for (const scope of [undefined, 'topic']) {
    const event = correction(scope);
    const result = runNightlyDreaming({ observations: [event], now });
    assert.equal(result.memory.items[0].text, quote);
    assert.equal(result.quietHours.start, '22:30');
    const profile = createPersonalProfile({ clock: () => now });
    await profile.runDreaming({ feedback: [event] }, { readEvidence: () => quote });
    const snapshot = await profile.stage4Snapshot();
    assert.equal(snapshot.proactiveSettings.quietHours.start, '22:30');
    assert.equal(snapshot.stage4Memory.items[0].text, quote);
  }
});

test('global change needs verified words and a valid quiet interval', () => {
  const event = { ...correction('global'), quote: '所有主动提醒晚上九点后都静音', sourceText: '所有主动提醒晚上九点后都静音' };
  const result = observations => runNightlyDreaming({ observations, now }).quietHours.start;
  assert.equal(result([event]), '21:00');
  assert.equal(result([{ ...event, sourceText: '另一件事' }]), '22:30');
  assert.equal(result([{ ...event, correction: { scope: 'global', quietHours: { start: '25:00' } } }]), '22:30');
});

test('an explicit new time while the sixth wake is running survives its late settlement', async t => {
  const file = join(temp(t), 'items.json');
  const items = new TrackingItemsStore(file);
  const input = {id:'a', content:'等待反馈', followUpAt:+now};
  for (let n=0;n<5;n++) {
    items.upsert(input,{now});
    items.claimDueFollowUp('a',{now});
  }
  items.upsert(input,{now});
  await items.withDueFollowUps(items.dueFollowUps(now),{now},async()=>{
    const {item}=items.upsert({id:'a',followUpAt:due},{now,userReschedule:true});
    assert.equal(item.followUpState,'scheduled');
    return {action:'silent'};
  });
  const reopened = new TrackingItemsStore(file);
  assert.equal(reopened.list()[0].checkCount,0);
  assert.equal(reopened.list()[0].followUpAt,due);
  assert.equal(reopened.dueFollowUps(due).length,1);
});
