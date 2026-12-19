import test from 'node:test';
import assert from 'node:assert/strict';
import { runProactivePulseTick } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { computeNextRunAt } from '../src/mobile-bridge/lib/routines-engine.mjs';

const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);
function fixture({ paid = false, weekly = false } = {}) {
  const row = { id: 'a', timeOfDay: '09:00', active: true, nextRunAt: +at(13, 9),
    triggerKind: weekly ? 'weekly' : 'daily', weekday: 7 };
  const key = 'rtn:a:2026-12-13:09:00';
  const history = paid ? { [key]: at(13, 0, 28).toISOString() } : {};
  const calls = [];
  const store = {
    state: { routines: [row], proactiveLedger: { dateKey: '2026-12-13', history } },
    async executeRoutineNow(id, { execKey, now }) {
      calls.push(execKey);
      row.nextRunAt = computeNextRunAt(row, now);
      return { ok: true };
    },
    saveStateFromPulse() { this.saved = true; },
  };
  return { row, store, calls, tick: (now) => runProactivePulseTick({ store, now }) };
}
test('late run keeps its scheduled date and does not suppress the next slot', async () => {
  const { calls, tick } = fixture();
  await tick(at(14, 0, 2));
  await tick(at(14, 9));
  await tick(at(14, 9, 2));
  assert.deepEqual(calls, ['rtn:a:2026-12-13:09:00', 'rtn:a:2026-12-14:09:00']);
});
for (const day of [13, 14]) test('repair stale paid slot before or after ledger rollover ' + day, async () => {
  const { store, calls, tick } = fixture({ paid: true });
  await tick(day === 13 ? at(13, 23) : at(14, 0, 2));
  assert.equal(store.state.routines[0].nextRunAt, +at(14, 9));
  assert.ok(store.saved);
  store.state = structuredClone(store.state);
  await tick(at(14, 9, 2));
  assert.deepEqual(calls, ['rtn:a:2026-12-14:09:00']);
});
test('sleep through next slot coalesces overdue work once', async () => {
  const { calls, tick } = fixture({ paid: true });
  await tick(at(14, 10));
  await tick(at(14, 10, 2));
  assert.deepEqual(calls, ['rtn:a:2026-12-14:09:00']);
});
test('weekly catch-up and paused tasks', async () => {
  const { calls, row, tick } = fixture({ weekly: true });
  row.active = false;
  await tick(at(14, 0));
  assert.deepEqual(calls, []);
  row.active = true;
  await tick(at(14, 1));
  assert.deepEqual(calls, ['rtn:a:2026-12-13:09:00']);
  assert.equal(row.nextRunAt, +at(20, 9));
});
