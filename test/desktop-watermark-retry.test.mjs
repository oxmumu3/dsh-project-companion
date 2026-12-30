import test from 'node:test';
import assert from 'node:assert/strict';
import { createProactiveWatermark } from '../src/proactive-watermark.js';

function replay(t, overrides = {}) {
  let now = Date.parse('2026-11-10T12:00:00Z'),
    saved,
    engine;
  const runs = [],
    google = [],
    holds = [],
    errors = [];
  const observation = (source, n) => ({
    source,
    watermark: 1,
    events: Array.from({ length: n }, (_, i) => ({
      externalId: source + '-' + i,
      state: 'needs_user_input',
      text: source + '-PRIVATE',
    })),
  });
  const options = {
    clock: () => new Date(now),
    timeZone: () => 'UTC',
    store: {
      get: () => saved,
      put: (_, value) => {
        saved = structuredClone(value);
      },
    },
    readSettings: () => ({ cadence: '10m', dailyPushCap: 3 }),
    readWatermarks: () => [observation('workspace', 1), observation('gmail', 1)],
    reserveLocal: (n) => {
      holds.push(n);
      return { settle() {} };
    },
    classifyLocal: ({ events }) => {
      runs.push(events);
      return [];
    },
    classifyGoogle: ({ events, ticket }) => {
      google.push({ events, ticket });
      return [];
    },
    onError: (error) => errors.push(error.message),
  };
  async function restart() {
    await engine?.close();
    engine = createProactiveWatermark({ ...options, ...overrides });
  }
  async function tick() {
    if (!engine) await restart();
    await engine.scan();
    now += 91_000;
    return engine.flush();
  }
  t.after(() => engine?.close());
  return {
    runs,
    google,
    holds,
    errors,
    options,
    observation,
    tick,
    restart,
    saved: () => saved,
    tomorrow: () => {
      now += 86_400_000;
    },
  };
}

test('failed classification retries after restart while Google completes once in isolation', async (t) => {
  const r = replay(t);
  const run = r.options.classifyLocal;
  let failed = false;
  r.options.classifyLocal = (input) => {
    if (!failed) {
      failed = true;
      throw Error('offline');
    }
    return run(input);
  };
  await r.tick();
  assert.equal(r.saved().watermarks.workspace, undefined);
  assert.ok(r.saved().watermarks.gmail);
  await r.restart();
  await r.tick();
  await r.tick();
  assert.deepEqual(r.errors, ['offline']);
  assert.equal(r.google.length, 1);
  assert.equal(r.google[0].ticket, undefined);
  assert.doesNotMatch(r.google[0].events.join(''), /workspace-PRIVATE/);
  assert.equal(r.runs.length, 1);
  assert.doesNotMatch(r.runs[0].join(''), /gmail-PRIVATE/);
});

test('resume after a partial page, budget deferral and midnight without repeating accepted evidence', async (t) => {
  const r = replay(t);
  let open = true,
    pushed = 0;
  r.options.readWatermarks = () => [r.observation('workspace', 45)];
  const reserve = r.options.reserveLocal;
  r.options.reserveLocal = (n) => (open ? reserve(n) : null);
  r.options.classifyLocal = ({ events }) => {
    r.runs.push(events);
    return {
      decision: 'Notify',
      evidence: ['workspace-0'],
      title: 'approval',
      prompt: 'review',
      strong: true,
    };
  };
  r.options.strongPush = () => {
    pushed++;
  };
  await r.tick();
  assert.equal(r.saved().watermarks.workspace, undefined);
  assert.equal(pushed, 1);
  open = false;
  await r.tick();
  assert.equal(r.runs.length, 1);
  r.tomorrow();
  open = true;
  await r.restart();
  for (let i = 0; i < 5; i++) await r.tick();
  assert.deepEqual(
    r.runs.map((page) => page.length),
    [12, 12, 12, 9],
  );
  assert.deepEqual(r.holds, [12, 12, 12, 9]);
  assert.equal(new Set(r.runs.flat()).size, 45);
  r.options.readWatermarks = () => [{ ...r.observation('workspace', 46), watermark: 2 }];
  await r.restart();
  await r.tick();
  assert.deepEqual(
    r.runs.map((page) => page.length),
    [12, 12, 12, 9, 1],
  );
  assert.match(r.runs.at(-1)[0], /workspace-45/);
  assert.ok(r.saved().watermarks.workspace);
  assert.equal(pushed, 1);
  assert.doesNotMatch(JSON.stringify(r.saved()), /workspace-PRIVATE/);
});

test('permission loss during classification leaves unconfirmed rows retryable and preserves accepted ones', async (t) => {
  const r = replay(t);
  let blocked = false;
  r.options.readWatermarks = () => [r.observation('dsh', 2)];
  r.options.authorizeEvents = (rows) => rows.filter((row) => !blocked || row.externalId !== 'dsh-0');
  r.options.classifyLocal = ({ events }) => {
    r.runs.push(events);
    blocked = true;
    return [];
  };
  await r.tick();
  blocked = false;
  r.options.classifyLocal = ({ events }) => {
    r.runs.push(events);
    return [];
  };
  await r.restart();
  await r.tick();
  await r.tick();
  assert.deepEqual(
    r.runs.map((page) => page.length),
    [2, 1],
  );
  assert.match(r.runs[1][0], /dsh-0/);
});

test('overlapping scans and flushes cannot charge or push an in-flight page twice', async (t) => {
  let ready,
    finish,
    now = Date.parse('2026-11-10T12:00:00Z'),
    reserved = 0,
    pushed = 0;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const engine = createProactiveWatermark({
    clock: () => new Date(now),
    timeZone: () => 'UTC',
    readSettings: () => ({ cadence: '10m', dailyPushCap: 3 }),
    readWatermarks: () => [
      { source: 'dsh', watermark: 1, events: [{ externalId: 'item', state: 'needs_user_input' }] },
    ],
    reserveLocal: () => {
      reserved++;
      return { settle() {} };
    },
    classifyLocal: async () => {
      ready();
      await gate;
      return { decision: 'Notify', evidence: ['item'], title: 'action', prompt: 'review', strong: true };
    },
    strongPush: () => {
      pushed++;
    },
  });
  t.after(() => engine.close());
  await engine.scan();
  now += 91_000;
  const first = engine.flush();
  await started;
  const second = engine.flush(),
    overlap = engine.scan();
  finish();
  await Promise.all([first, second, overlap]);
  now += 91_000;
  await engine.flush();
  assert.deepEqual({ reserved, pushed }, { reserved: 1, pushed: 1 });
});
