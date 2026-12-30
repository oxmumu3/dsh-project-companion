import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  runDshHeadlessTurn,
  runDshLiveOrHeadlessTurn,
} from '../src/mobile-bridge/lib/dsh-runtime-runner.mjs';

const sessionId = 'dot-butler-proactive-synthetic';
const session = { type: 'session', sessionId, cwd: '/private/synthetic' };
const final = { type: 'final', sessionId, reason: 'completed', text: 'private result' };
const start = (step) => ({ type: 'status', phase: 'step_start', turn: 1, step });
const end = (step, usage) => ({ type: 'status', phase: 'step_end', turn: 1, step, usage });
const sample = {
  inputTokens: 1000,
  cacheReadTokens: 2000,
  cacheWriteTokens: 0,
  outputTokens: 300,
  reasoningTokens: 180,
};
const tool = (id) => ({
  type: 'tool_call',
  callId: id,
  tool: 'read',
  input: { path: '/private/synthetic/file' },
});
const clock = () => Date.parse('2026-12-25T10:00:00+08:00');

function fixture(t, frames, { code = 0, close, options = {}, limits = {} } = {}) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-usage-'));
  t.after(() => fs.rmSync(dshHome, { recursive: true, force: true }));
  const receipts = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    closed: false,
    kill() {
      this.killed = true;
    },
  });
  const run = () =>
    runDshLiveOrHeadlessTurn({
      dshHome,
      sessionId,
      prompt: 'private input',
      fallbackHeadless: true,
      usageGuard: {
        clock,
        onUsage: async (r) => {
          receipts.push(r);
        },
        ...limits,
      },
      spawnImpl() {
        setImmediate(() => {
          for (const frame of frames)
            child.stdout.write((typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n');
          child.stdout.end();
          setImmediate(() => {
            close?.(dshHome);
            child.closed = true;
            child.emit('close', child.killed ? null : code);
          });
        });
        return child;
      },
      ...options,
    });
  return { run, receipts, child };
}

test('one receipt per opt-in run, deduplicating step and tool records with no raw identifiers or reasoning double count', async (t) => {
  const { run, receipts } = fixture(t, [
    session,
    start(1),
    tool('one'),
    tool('one'),
    end(1, sample),
    end(1, sample),
    start(2),
    end(2, sample),
    final,
  ]);
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(receipts.length, 1);
  assert.deepEqual(result.usageReceipt, receipts[0]);
  const r = result.usageReceipt;
  assert.equal(r.status, 'complete');
  assert.equal(r.steps, 2);
  assert.equal(r.toolCalls, 1);
  assert.equal(r.uncachedInputTokens, 2000);
  assert.equal(r.outputTokens, 600);
  assert.equal(r.cacheReadTokens, 4000);
  assert.equal(r.estimatedCny, 0.00896);
  assert.doesNotMatch(JSON.stringify(r), /private|synthetic|file|prompt|cwd|sessionId|callId/);
});

test('missing attempt usage suppresses the full-step sample, preserving known spend even on error', async (t) => {
  const { run, receipts } = fixture(t, [session, start(1), end(1, sample), start(2), end(2)], { code: 1 });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(receipts[0].status, 'partial');
  assert.equal(receipts[0].estimatedCny, 0.00448);
  assert.equal(receipts[0].steps, 2);
});

test('partial projections at child close help on interruption, without adding the same step twice', async (t) => {
  const { run, receipts, child } = fixture(t, [session, start(1), end(1, sample), start(2)], {
    code: 1,
    close(home) {
      const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, sessionId + '.json'),
        JSON.stringify({
          record: {
            identity: { createdAt: clock(), isSeeded: false },
            rows: {
              tokenUsage: {
                val: {
                  totals: {
                    uncachedInputTokens: 1500,
                    cacheReadTokens: 2500,
                    cacheWriteTokens: 0,
                    outputTokens: 400,
                  },
                  last: { turn: 1, step: 2 },
                },
              },
              modelSelection: {
                val: { lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' } },
              },
            },
          },
        }),
      );
    },
  });
  await run();
  assert.equal(child.closed, true);
  assert.equal(receipts[0].status, 'partial');
  assert.equal(receipts[0].provider, 'deepseek-account');
  assert.equal(receipts[0].uncachedInputTokens, 1500);
  assert.equal(receipts[0].estimatedCny, 0.0063);
});

test('an unmetered attempt is unknown, not free; explicit spawn failure is distinguishable', async (t) => {
  for (const frames of [
    [session, start(1), end(1), final],
    [session, start(1), end(1, { inputTokens: -4, outputTokens: 0 }), final],
    [session, final],
  ]) {
    const { run, receipts } = fixture(t, frames);
    await run();
    assert.equal(receipts[0].status, 'unknown');
    assert.equal(receipts[0].estimatedCny, null);
  }
  const { run, receipts } = fixture(t, [], {
    options: {
      spawnImpl: () => {
        throw new Error('synthetic');
      },
    },
  });
  assert.equal((await run()).ok, false);
  assert.equal(receipts[0].status, 'not_started');
});

for (const [reason, limits, frames] of [
  ['max_steps', { maxSteps: 1 }, [start(1), end(1, sample), start(2)]],
  ['max_tool_calls', { maxToolCalls: 1 }, [start(1), tool('one'), tool('two')]],
  ['max_cost', { maxCny: 0.001 }, [start(1), tool('one'), end(1, sample), start(2)]],
]) {
  test(reason + ' stops a running child and never hides a partially metered attempt', async (t) => {
    const { run, receipts, child } = fixture(t, [session, ...frames], { limits });
    const result = await run();
    assert.equal(child.killed, true);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'usage_guard_stopped');
    assert.equal(receipts[0].stopReason, reason);
    assert.equal(receipts[0].status, reason === 'max_tool_calls' ? 'unknown' : 'partial');
  });
}

test('a final reply exactly at the step limit is preserved, and unguarded ordinary tasks keep their result shape', async (t) => {
  const frames = [session, start(1), end(1, sample), final];
  const { run, child } = fixture(t, frames, { limits: { maxSteps: 1 } });
  assert.equal((await run()).ok, true);
  assert.equal(child.killed, false);
  const ordinary = fixture(t, frames, { options: { usageGuard: undefined } });
  assert.equal('usageReceipt' in (await ordinary.run()), false);
});

test('a consumer exception closes the child, settles once and propagates the original failure with its receipt', async (t) => {
  const { run, receipts, child } = fixture(t, [session, start(1), end(1, sample), start(2), tool('one')], {
    options: {
      onEvent: () => {
        throw new Error('synthetic event');
      },
    },
  });
  await assert.rejects(
    run(),
    (err) => err.message === 'synthetic event' && err.usageReceipt?.status === 'partial',
  );
  assert.equal(child.closed, true);
  assert.equal(receipts.length, 1);
});

test('settlement errors cannot cause duplicate callbacks', async (t) => {
  let called = 0;
  const { run } = fixture(t, [session, start(1), end(1, sample), final], {
    limits: {
      onUsage: async () => {
        called++;
        throw new Error('synthetic settlement');
      },
    },
  });
  await assert.rejects(
    run(),
    (err) => err.message === 'synthetic settlement' && err.usageReceipt?.status === 'complete',
  );
  assert.equal(called, 1);
});

test('an aborted request before spawn releases its reservation', async () => {
  const receipts = [];
  const result = await runDshLiveOrHeadlessTurn({
    sessionId,
    signal: AbortSignal.abort(),
    fallbackHeadless: true,
    usageGuard: { onUsage: (r) => receipts.push(r) },
    spawnImpl: () => assert.fail('must not start'),
  });
  assert.equal(result.ok, false);
  assert.equal(receipts[0].status, 'not_started');
});

test('each observed step is priced in its own Beijing time window; missing samples stay null', async (t) => {
  let now = Date.parse('2026-12-25T08:59:50+08:00');
  const { run, receipts } = fixture(
    t,
    [session, start(1), end(1, sample), start(2), tool('second'), end(2, sample), start(3), end(3), final],
    {
      limits: { clock: () => now },
      options: {
        onEvent: (event) => {
          if (event.type === 'tool_start') now = clock();
        },
      },
    },
  );
  await run();
  const r = receipts[0];
  assert.equal(r.status, 'partial');
  assert.equal(r.measuredSteps, 2);
  assert.equal(r.estimatedCny, 0.00672);
  assert.deepEqual(
    r.stepUsage.map((s) => [s.step, s.toolCalls, s.estimatedCny, s.outputTokens]),
    [
      [1, 0, 0.00224, 300],
      [2, 1, 0.00448, 300],
      [3, 0, null, null],
    ],
  );
});

test('cost calculation accepts normalized buckets and recognizes price windows, with no estimate on malformed data', async () => {
  const { estimateCny } = await import('../src/mobile-bridge/lib/headless-usage-guard.mjs');
  assert.equal(
    estimateCny({ uncachedInputTokens: 1000, outputTokens: 10 }, 'deepseek-v4-flash', clock()),
    0.00208,
  );
  assert.equal(estimateCny(sample, 'deepseek-pro', '2026-12-26T11:59:00+08:00'), 0.00885);
  assert.equal(estimateCny(sample, 'deepseek-flash', '2026-12-25T12:00:00+08:00'), 0.00224);
  assert.equal(estimateCny(sample, 'deepseek-flash', new Date('2026-10-01T09:00:00+08:00')), 0.00224);
  assert.equal(estimateCny(sample, 'other', clock()), null);
  assert.equal(estimateCny({ ...sample, outputTokens: null }, 'deepseek-pro', clock()), null);
  assert.equal(estimateCny({ ...sample, cacheReadTokens: NaN }, 'deepseek-pro', clock()), null);
});

test('SDK errors and interrupted streams never report completion even if the child exits with zero', async (t) => {
  for (const tail of [[], [{ ...final, reason: { kind: 'error' } }], [{ ...final, ok: false }]]) {
    const { run, receipts } = fixture(t, [session, start(1), end(1, sample), ...tail]);
    assert.equal((await run()).ok, false);
    assert.equal(receipts[0].status, 'partial');
    assert.equal(receipts[0].estimatedCny, 0.00448);
  }
});

test('a nested model tool cannot prove total spend from the parent model sample alone', async (t) => {
  const { run, receipts } = fixture(t, [
    session,
    start(1),
    { ...tool('nested'), tool: 'subagent_fork' },
    end(1, sample),
    final,
  ]);
  await run();
  assert.equal(receipts[0].status, 'partial');
  assert.equal(receipts[0].estimatedCny, 0.00448);
});

test('an explicit zero cost or step allowance never dispatches a model', async (t) => {
  for (const limits of [{ maxCny: 0 }, { maxSteps: 0 }]) {
    let dispatched = false;
    const { run, receipts } = fixture(t, [], {
      limits,
      options: {
        spawnImpl() {
          dispatched = true;
          throw new Error('unexpected run');
        },
      },
    });
    const result = await run();
    assert.equal(dispatched, false);
    assert.equal(result.ok, false);
    assert.equal(receipts[0].status, 'not_started');
  }
});

test('a successful projection never leaks a non-public route and never assigns a Flash price to it', async (t) => {
  const { run, receipts } = fixture(t, [session, start(1), end(1, sample), final], {
    close(home) {
      const dir = path.join(home, 'storages', 'session_projcache', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, sessionId + '.json'),
        JSON.stringify({
          record: {
            identity: { createdAt: clock() },
            rows: {
              tokenUsage: {
                val: {
                  totals: {
                    uncachedInputTokens: 1000,
                    cacheReadTokens: 2000,
                    cacheWriteTokens: 0,
                    outputTokens: 300,
                  },
                  last: { turn: 1, step: 1 },
                },
              },
              modelSelection: { val: { lastUsed: { provider: 'private', model: 'private/route' } } },
            },
          },
        }),
      );
    },
  });
  await run();
  assert.doesNotMatch(JSON.stringify(receipts), /private/);
  assert.equal(receipts[0].status, 'partial');
  assert.equal(receipts[0].estimatedCny, null);
});

test('real node spawn failure settles as not started without running a provider', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-spawn-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = await runDshHeadlessTurn({
    dshHome: home,
    sessionId,
    dshCliPath: path.join(home, 'does-not-exist'),
    prompt: 'synthetic',
    usageGuard: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.usageReceipt.status, 'not_started');
});
