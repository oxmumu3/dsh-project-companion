import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectionBudget } from '../src/mobile-bridge/lib/inspection-budget.mjs';
const complete = (estimatedCny) => ({
  status: 'complete',
  estimatedCny,
  outputTokens: 321,
  raw: 'DO_NOT_KEEP',
  model: 'deepseek-flash',
});
function clients(t) {
  let time = Date.parse('2026-11-10T12:45:00Z');
  function node(role, peer) {
    const dir = mkdtempSync(join(tmpdir(), 'inspection-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return inspectionBudget({ dir, clock: () => time, topology: () => ({ role, peer }) });
  }
  return {
    solo: node('solo'),
    a: node('primary', 'b'),
    b: node('standby', 'a'),
    midnight: () => {
      time = Date.parse('2026-11-10T16:00:01Z');
    },
  };
}
test('reserves before calling and keeps incomplete charges, no sensitive data', async (t) => {
  const { solo } = clients(t);
  const one = solo.reserve('patrol', 'delta', { limit: 0.4 });
  assert.equal(solo.summary().reserved, 0.4);
  one.settle(complete(0.0825));
  one.settle(complete(0.2));
  assert.equal(solo.summary().charged, 0.0825);
  const two = solo.reserve('patrol', 'delta');
  two.settle({ status: 'partial', estimatedCny: 0.001 });
  assert.equal(solo.summary().reserved, two.limit);
  assert.doesNotMatch(JSON.stringify(solo.summary()), /DO_NOT_KEEP/);
  assert.equal(solo.summary().recent.at(0).status, 'partial');
});
test('simultaneous offline devices cannot allocate the other half. Transfers are cumulative, not additive', (t) => {
  const { a, b, midnight } = clients(t);
  assert.equal(a.summary().available + b.summary().available, 2);
  a.carry(0.88);
  const request = a.share();
  const reply = b.accept(request);
  a.accept(reply);
  a.accept(reply);
  b.accept(request);
  assert.ok(a.summary().available > 0.12);
  assert.equal(a.summary().available + b.summary().available, 1.12);
  assert.ok(b.summary().available >= 0.35);
  midnight();
  a.accept(reply);
  assert.equal(a.summary().available, 1);
});
test('multiple reservations never spend an in-flight hold, unknown stays reserved across restart, Beijing midnight resets', (t) => {
  const { solo, midnight } = clients(t);
  solo.carry(1.68);
  solo.carry(1.68);
  assert.equal(solo.reserve('patrol', 'delta'), null);
  const due = solo.reserve('patrol', 'follow_up', { priority: true });
  assert.ok(due);
  assert.equal(solo.reserve('patrol', 'follow_up', { priority: true }), null);
  due.settle({ status: 'unknown' });
  assert.equal(solo.summary().reserved, 0.32);
  midnight();
  assert.equal(solo.summary().available, 2);
});
test('runner failures never release a hold, zero-cost rejection releases, exceptions never leak text', async (t) => {
  const { solo } = clients(t);
  const entry = { kind: 'patrol', reason: 'delta' };
  const run = solo.runner(async ({ usageGuard }) => {
    await usageGuard.onUsage({ status: 'not_started' });
    return { ok: false };
  }, entry);
  await run({});
  assert.equal(solo.summary().available, 2);
  await assert.rejects(
    solo.runner(async () => {
      throw Error('private-content');
    }, entry)({}),
  );
  assert.ok(solo.summary().reserved > 0);
  assert.doesNotMatch(JSON.stringify(solo.summary()), /private-content/);
});
test('budget exhaustion queues non-critical work without invoking the model', async (t) => {
  const { solo } = clients(t);
  solo.carry(2.5);
  const r = await solo.runner(() => assert.fail('unexpected call'), { kind: 'patrol', reason: 'delta' })({});
  assert.equal(r.code, 'inspection_budget');
  assert.equal(solo.summary().available, 0);
});
test('desktop budget deferral leaves its watermark pending without blocking isolated Google work', async (t) => {
  const { createProactiveWatermark } = await import('../src/proactive-watermark.js');
  let now = Date.parse('2026-11-10T01:00:00Z'),
    open = false,
    local = 0,
    google = 0;
  const service = createProactiveWatermark({
    clock: () => new Date(now),
    reserveLocal: () => (open ? { settle() {} } : null),
    readSettings: () => ({ cadence: '10m' }),
    readWatermarks: () =>
      ['workspace', 'gmail'].map((source) => ({
        source,
        watermark: 1,
        events: [{ externalId: 'id', state: 'active', text: 'test' }],
      })),
    classifyLocal: () => {
      local++;
      return [];
    },
    classifyGoogle: () => {
      google++;
      return [];
    },
  });
  t.after(() => service.close());
  await service.scan();
  now += 92_000;
  await service.flush();
  assert.equal(local, 0);
  assert.equal(google, 1);
  open = true;
  await service.scan();
  now += 92_000;
  await service.flush();
  assert.equal(local, 1);
  assert.equal(google, 1);
});
test('fallback charges the exact uncached and cached totals once, blocks requests after carry-in', async (t) => {
  const { solo } = clients(t);
  let calls = 0;
  await solo.apiStep('routine', 'scheduled_pulse', async (onUsage) => {
    calls++;
    onUsage({
      prompt_tokens: 17000,
      prompt_cache_hit_tokens: 16000,
      prompt_cache_miss_tokens: 1000,
      completion_tokens: 25,
    });
  });
  assert.equal(solo.summary().charged, 0.00142);
  solo.carry(2);
  await assert.rejects(() => solo.apiStep('routine', 'scheduled_pulse', () => calls++), /inspection_budget/);
  assert.equal(calls, 1);
});
test('a new pairing needs a same-day exchange, an unreadable configuration cannot mint solo rights', async (t) => {
  const { inspectionTopology } = await import('../src/mobile-bridge/lib/inspection-budget.mjs');
  const { createPeerMesh } = await import('../src/mobile-bridge/lib/peer-mesh.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'inspection-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'peer-mesh.json'), '{', { mode: 0o600 });
  const mesh = createPeerMesh({ stateDir: dir, store: {} });
  assert.equal(inspectionTopology(mesh.inspectionBinding()).role, 'unsupported');
  const now = Date.parse('2026-11-10T12:45:00Z');
  const account = inspectionBudget({
    dir,
    clock: () => now,
    topology: () => inspectionTopology({ pairedHub: { hubId: 'b', pairedAt: new Date(now).toISOString() } }),
  });
  assert.equal(account.reserve('patrol', 'delta'), null);
  const { b } = clients(t);
  account.accept(b.share());
  assert.equal(account.summary().available, 1);
});
test('watch checks preserve priority capacity and explicit closure does not forge spending', async (t) => {
  const { solo, midnight } = clients(t);
  solo.carry(1.7);
  await assert.rejects(
    solo.apiStep('routine', 'watch_pulse', () => assert.fail('reserved for priority tasks')),
    /inspection_budget/,
  );
  assert.ok(solo.summary().available > 0);
  solo.closeDay();
  assert.equal(solo.summary().available, 0);
  assert.equal(solo.summary().charged, 0);
  assert.equal(solo.summary().carried, 1.7);
  assert.equal(solo.reserve('patrol', 'follow_up', { priority: true }), null);
  midnight();
  assert.equal(solo.summary().available, 2);
});
