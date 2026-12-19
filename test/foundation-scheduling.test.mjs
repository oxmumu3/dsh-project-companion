import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { MAX_SETTLE_WAIT_MS } from '../src/mobile-bridge/lib/proactive-watermark.mjs';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';

const chat = { clientId: 'phone-a', surface: 'chat', active: true };
const instant = new Date(2026, 11, 18, 9, 0);
const success = { ok: true, replyText: 'Done' };

function fixture(t, { http = false, runner = async () => success } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-warm-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const stateDir = path.join(base, 'state');
  const dshHome = path.join(base, 'dsh');
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  const id = 'project_' + createHash('sha256').update(root).digest('hex').slice(0, 24);
  const grant = { id, workspaceId: id, root, grantedAt: instant.toISOString() };
  function domain(name, row) {
    fs.writeFileSync(path.join(dshHome, 'storages', name + '.json'), JSON.stringify({
      unit: { name, version: 1 }, tables: { state: { profile: row } },
    }));
  }
  function access(contextMode = 'full_local', grants = [grant]) {
    domain('project_companion_workspace_access', {
      version: 1, revision: 'access-1', grants, updatedAt: instant.toISOString(), contextMode,
    });
  }
  access();
  const calls = [];
  const options = {
    dshHome, stateDir,
    dshRunner: async opts => { calls.push(opts); return runner(opts); },
    fetchImpl: async () => { throw new Error('no transport in fixture'); },
    proactive: { paidGemini: {}, powerGuardSpawnImpl: () => { throw new Error('no host power changes'); } },
  };
  const server = http && createDotMobileServer({ ...options, port: 0,
    enableBonjour: false, enableTunnel: false, enableRendezvous: false, enableNotifications: false });
  const store = server ? server.store : new DotBridgeStore(options);
  t.after(() => server ? server.stop() : store.stopWatchingDsh());
  const key = 'dot-butler-primary';
  store.state.butlerSessionId = key;
  function seed({ compressed = false } = {}) {
    const dir = path.join(dshHome, 'sessions', '--' + root.slice(1).replaceAll('/', '-') + '--', key);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
    const write = seq => {
      const events = [
        { type: 'session', version: 4, id: key, cwd: root, createdAt: +instant },
        { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'seed' }] } },
        { type: 'compaction/summary', seq },
      ];
      const bytes = Buffer.from(events.map(row => JSON.stringify(row)).join('\n') + '\n');
      fs.writeFileSync(file + '.tmp', compressed ? zlib.zstdCompressSync(bytes) : bytes);
      fs.renameSync(file + '.tmp', file);
    };
    write(12);
    let reads = 0;
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (target, ...args) => {
      if (target === file) reads++;
      return open(target, ...args);
    });
    return { write, reads: () => reads };
  }
  return { store, server, calls, seed, root, key, access, domain };
}

for (const compressed of [false, true]) {
  test('warm chat consumes one validated log read, rechecks replacements and grants: ' + (compressed ? 'zstd' : 'plain'),
    { skip: compressed && typeof zlib.zstdCompressSync !== 'function' }, async t => {
      const { store, calls, seed, root, key, access } = fixture(t);
      const { reads, write } = seed({ compressed });
      const before = JSON.stringify(store.state);
      store.recordClientPresence(chat);
      store.recordClientPresence({ ...chat, clientId: 'phone-b' });
      assert.equal(reads(), 0);
      await nextTurn();
      assert.equal(reads(), 1);
      assert.equal(calls.length, 0);
      assert.equal(JSON.stringify(store.state), before);
      const ensured = store.sessionAdapter.ensureButlerSession(key, root);
      assert.equal(ensured.hasConversation, true);
      assert.deepEqual(ensured.compaction, { count: 1, lastSeq: 12 });
      assert.equal(reads(), 1);
      write(13);
      store.recordClientPresence(chat);
      await nextTurn();
      assert.equal(reads(), 1, 'heartbeat does not rewarm');
      assert.equal(store.sessionAdapter.ensureButlerSession(key, root).compaction.lastSeq, 13);
      assert.equal(reads(), 2);
      access('full_local', []);
      assert.throws(() => store.sessionAdapter.ensureButlerSession(key, root), { code: 'WORKSPACE_NOT_AUTHORIZED' });
    });
}

test('real presence route primes the main command, while a cold command reads once and delivers the same text', async t => {
  const { store, server, calls, seed, key } = fixture(t, { http: true });
  const { reads } = seed();
  const { port, config } = await server.start({ host: '127.0.0.1' });
  const post = (route, data) => fetch('http://127.0.0.1:' + port + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + config.bearerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const warmed = t.mock.method(store.sessionAdapter, 'warmButlerSession');
  assert.equal((await post('/api/presence', chat)).status, 200);
  await nextTurn();
  assert.equal(warmed.mock.calls[0].result, true);
  assert.equal(calls.length, 0);
  const before = reads();
  const result = await post('/api/command', { text: 'check progress' });
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, key);
  assert.equal(reads(), before);
  const cold = fixture(t);
  const coldLog = cold.seed();
  await cold.store.handleCommand({ text: 'check progress' });
  assert.equal(coldLog.reads(), 1);
  assert.equal(cold.calls.length, 1);
  for (const call of [cold.calls[0], calls[0]]) assert.match(call.prompt, /check progress/);
});

test('leaving, changing target, curated mode, isolated conversations and shutdown do not read a log', async t => {
  const { store, seed, key, access, domain, calls } = fixture(t);
  const { reads } = seed();
  store.recordClientPresence(chat);
  store.recordClientPresence({ ...chat, active: false });
  await nextTurn();
  store.recordClientPresence({ ...chat, sessionId: 'dot-butler-other' });
  await nextTurn();
  store.recordClientPresence(chat);
  store.state.butlerSessionId = 'dot-butler-other';
  await nextTurn();
  store.state.butlerSessionId = key;
  access('curated_only');
  store.recordClientPresence({ ...chat, clientId: 'phone-c' });
  await nextTurn();
  access();
  domain('project_companion_google_isolation', { id: 'profile', version: 1,
    sessions: [{ sessionId: key, sources: ['calendar'], taintedAt: instant.toISOString() }] });
  store.recordClientPresence({ ...chat, clientId: 'phone-d' });
  await nextTurn();
  domain('project_companion_google_isolation', { id: 'profile', version: 1, sessions: [] });
  store.recordClientPresence({ ...chat, clientId: 'phone-e' });
  store.stopWatchingDsh();
  await nextTurn();
  assert.equal(reads(), 0);
  assert.equal(calls.length, 0);
  assert.equal((await store.runProactivePulseTick()).skipped, 'stopped');
});

test('foreground starts during a slow background run, pending work yields without consuming or repeating slots', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +instant });
  const slow = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { store } = fixture(t);
  const rows = ['one', 'two'].map(id => ({ id, active: true, triggerKind: 'daily', timeOfDay: '09:00', nextRunAt: +instant }));
  store.state.routines = rows;
  const order = [];
  store.executeRoutineNow = async id => {
    order.push(id);
    if (id === 'one') { started.resolve(); await slow.promise; }
    return { ok: true };
  };
  store.pulse.tick = async () => { order.push('wake'); return { events: [] }; };
  const running = store.runProactivePulseTick();
  await started.promise;
  const warm = t.mock.method(store.sessionAdapter, 'warmButlerSession');
  store.recordClientPresence(chat);
  await nextTurn();
  assert.equal(warm.mock.callCount(), 0);
  const reply = await store.handleCommand({ text: 'quick question' });
  assert.equal(reply.reply, 'Done');
  slow.resolve();
  const part = await running;
  assert.equal(part.yielded, true);
  assert.deepEqual(order, ['one']);
  assert.equal(store.state.routines[1].nextRunAt, +instant);
  assert.equal(store.state.proactiveLedger.categoryCooldownUntil['rtn_retry:two'], undefined);
  t.mock.timers.tick(30_000);
  await store.runProactivePulseTick();
  assert.deepEqual(order, ['one', 'two', 'wake']);
});

test('continuous foreground work cannot starve the scheduler and shutdown cancels an older generation', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { store } = fixture(t, { runner: async () => { started.resolve(); return gate.promise; } });
  let wakes = 0;
  store.pulse.tick = async () => { wakes++; return { events: [] }; };
  const turn = store.handleCommand({ text: 'slow question' });
  await started.promise;
  assert.equal((await store.runProactivePulseTick({ now: instant })).skipped, 'foreground_quiet_window');
  await store.runProactivePulseTick({ now: new Date(+instant + MAX_SETTLE_WAIT_MS) });
  assert.equal(wakes, 1);
  gate.resolve(success);
  await turn;
  store.state.routines = ['a', 'b'].map(id => ({ id, active: true, triggerKind: 'daily', timeOfDay: '09:00', nextRunAt: +instant }));
  const ids = [];
  store.executeRoutineNow = async id => { ids.push(id); store.startWatchingDsh(); return { ok: true }; };
  const stopped = await store.runProactivePulseTick({ now: instant, force: true });
  assert.equal(stopped.yielded, true);
  assert.deepEqual(ids, ['a']);
  assert.equal(wakes, 1);
});

test('a foreground arrival during source collection leaves the delta unclaimed for exactly one subsequent evaluation', async () => {
  let busy = false;
  let wakes = 0;
  const pulse = createStage4ProactivePulse({
    ledger: {}, readers: { flomo: {
      includeInitial: true, readCursor: async () => ({ token: 'ticket' }),
      readDelta: async () => { busy = true; return [{ id: 'note', state: 'changed', kind: 'note', text: 'new' }]; },
    } },
    readSettings: () => ({ cadence: '10m' }),
    runLocalWake: async () => { wakes++; return { action: 'silent' }; },
  });
  await pulse.tick({ now: instant });
  const deferred = await pulse.tick({ now: new Date(+instant + 95_000), shouldYield: () => busy });
  assert.equal(deferred.yielded, true);
  assert.equal(wakes, 0);
  await pulse.tick({ now: new Date(+instant + 125_000) });
  await pulse.tick({ now: new Date(+instant + 155_000) });
  assert.equal(wakes, 1);
});
