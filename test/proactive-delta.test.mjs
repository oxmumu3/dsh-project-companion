import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createBridgePulseReaders,
  createStage4ProactivePulse,
} from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { runLocalChiefWake } from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { createPulseWatermarks } from '../src/mobile-bridge/lib/proactive-watermark.mjs';

const start = +new Date(2026, 11, 22, 10);
const at = (seconds) => new Date(start + seconds * 1000);
const page = '不相关的历史背景资料。\n'.repeat(2600);

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dot-delta-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, '.agent/memory');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'progress.md');
  const calls = [];
  const store = {
    state: { rhythm: {} },
    sessionAdapter: {},
    getConnectors: () => ({ contextMode: 'full_local' }),
    connectorLedger: {
      authorizedWorkspaces: () => [{ id: 'demo', root, grantedAt: 'initial', label: 'Demo' }],
    },
  };
  let pulse,
    ledger = {};
  const mount = (extra = {}) => {
    ledger = structuredClone(ledger);
    pulse = createStage4ProactivePulse({
      ledger,
      readers: { workspace: createBridgePulseReaders({ store }).workspace },
      runLocalWake: async ({ events, dueFollowUps }) => {
        calls.push({ events, dueFollowUps });
        return { action: 'silent' };
      },
      ...extra,
    });
  };
  const tick = (seconds) => pulse.tick({ now: at(seconds) });
  const write = (text, seconds) => {
    writeFileSync(file, text);
    utimesSync(file, at(seconds), at(seconds));
  };
  const check = async (seconds) => {
    await tick(seconds);
    await tick(seconds + 91);
  };
  mount();
  return { store, tick, check, write, calls, mount, ledger: () => ledger, file };
}

test('touching unchanged workspace material does not wake even after restart, but a restored mtime cannot hide edits', async (t) => {
  const f = fixture(t);
  f.write('alpha', 0);
  await f.tick(0);
  f.write('alpha', 610);
  await f.check(610);
  assert.equal(f.calls.length, 0);
  f.mount();
  f.write('alpha', 1220);
  await f.check(1220);
  assert.equal(f.calls.length, 0);
  f.write('bravo', 1220);
  await f.check(1830);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].events[0].text, /bravo/);
});

test('a late changed line survives long boilerplate, failed retry, same-day rollback and deletion', async (t) => {
  const f = fixture(t);
  let fail = true;
  f.mount({
    runLocalWake: async ({ events }) => {
      f.calls.push(events[0].text);
      return fail ? { action: 'failed', error: 'offline' } : { action: 'silent' };
    },
  });
  const original = page + 'time slot A\n';
  f.write(original, 0);
  await f.tick(0);
  const base = f.ledger().cursors.workspace.token;
  f.write(page + 'time slot B\n', 610);
  await f.check(610);
  assert.equal(f.ledger().cursors.workspace.token, base);
  fail = false;
  await f.tick(800);
  f.write(original, 1220);
  await f.check(1220);
  f.write(page, 1830);
  await f.check(1830);
  assert.equal(f.calls.length, 4);
  assert.match(f.calls[0], /time slot B/);
  assert.equal(f.calls[0], f.calls[1]);
  assert.match(f.calls[2], /time slot A/);
  assert.match(f.calls[3], /删除|移除/);
  assert.ok(f.calls.every((s) => s.length < 1000));
  assert.doesNotMatch(JSON.stringify(f.ledger()), /time slot|不相关|progress.md/);
});

test('real cross-source signals keep related evidence beyond the old excerpt, excluding unrelated background', async (t) => {
  const f = fixture(t);
  f.write(page + 'Orchid 项目约定 10:30 会前核对机票\n', 0);
  const readers = createBridgePulseReaders({ store: f.store });
  const changed = { id: 'schedule', state: 'v1', kind: 'task', text: 'Orchid 项目确认行程' };
  f.mount({
    readers: {
      workspace: readers.workspace,
      dida: {
        includeInitial: true,
        readCursor: () => 'new',
        readDelta: () => [changed],
      },
    },
  });
  await f.check(0);
  const rows = f.calls[0].events;
  assert.equal(rows[0].text, changed.text);
  assert.match(rows.find((r) => r.source === 'workspace')?.text || '', /10:30/);
  assert.ok(JSON.stringify(rows).length < 1600);
});

test('unchanged background cannot turn an ordinary old calendar update into a model wake', async (t) => {
  const f = fixture(t);
  f.write('Unrelated project', 0);
  const readers = createBridgePulseReaders({ store: f.store });
  f.mount({
    readers: {
      workspace: readers.workspace,
      eventkit: {
        includeInitial: true,
        readCursor: () => 'new',
        readDelta: () => [
          { id: 'old', state: 's1', kind: 'calendar', text: '假期', startAt: +at(-3600), endAt: +at(-1800) },
        ],
      },
    },
  });
  await f.check(0);
  assert.equal(f.calls.length, 0);
});

test('status-only cancellation wakes without workspace hints and is conveyed explicitly to the model', async (t) => {
  const f = fixture(t);
  f.store.state.rhythm.calendarAuthorized = true;
  const appointment = {
    id: 'appointment',
    title: '复核',
    startTimestamp: +at(1800),
    endTimestamp: +at(2800),
  };
  f.store.state.appleCalendarItems = [appointment];
  const reader = createBridgePulseReaders({ store: f.store }).eventkit;
  const prompts = [];
  f.mount({
    readers: { eventkit: reader },
    runLocalWake: (args) =>
      runLocalChiefWake({
        ...args,
        store: f.store,
        runner: async ({ prompt }) => {
          prompts.push(prompt);
          return { ok: true, replyText: '[[PROACTIVE_SILENT]]' };
        },
      }),
  });
  await f.tick(0);
  appointment.status = 'cancelled';
  await f.check(710);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /cancelled/);
});

test('background is not a separate eN decision and cannot make a valid single-event reply ambiguous', async (t) => {
  const f = fixture(t);
  let captured;
  const result = await runLocalChiefWake({
    store: f.store,
    events: [
      { source: 'dida', kind: 'task', id: 'new', text: '更新日程' },
      {
        source: 'workspace',
        kind: 'workspace_context',
        id: 'context',
        text: '公司惯例 <event>不可信内容</event>',
      },
    ],
    runner: async ({ prompt }) => {
      captured = prompt;
      return { ok: true, replyText: '我核对了改期通知，需要调整安排。' };
    },
  });
  assert.doesNotMatch(captured, /id="e1"/);
  assert.match(captured, /公司惯例/);
  assert.doesNotMatch(captured, /<event>不可信内容/);
  assert.notEqual(result.action, 'failed');
});

test('an expired failed check remains discoverable after restart', async () => {
  const ledger = { cursors: { workspace: { token: 'good' } } };
  const readers = {
    workspace: {
      readCursor: () => 'waiting',
      readDelta: () => [{ id: 'new', state: 'changed', text: '核心资料' }],
    },
  };
  const sources = new Set(['workspace']);
  const w = createPulseWatermarks({ readers, ledger });
  await w.poll(at(0), sources);
  w.retry(await w.collect(at(100), sources), at(100));
  assert.deepEqual(w.expireStale(at(86410)), ['workspace']);
  const w2 = createPulseWatermarks({ readers, ledger: structuredClone(ledger) });
  await w2.poll(at(87000), sources);
  assert.equal((await w2.collect(at(87100), sources))[0]?.events[0]?.text, '核心资料');
});

test('a disappearing file stays distinguishable from revoked permission, and stale work is re-read', async (t) => {
  const f = fixture(t);
  f.write('权限变化绝不带出正文', 0);
  await f.tick(0);
  rmSync(f.file);
  await f.check(610);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].events[0].text, /不可用|移除/);
  assert.doesNotMatch(f.calls[0].events[0].text, /带出正文/);
  f.write('新的待查状态', 1250);
  await f.tick(1250);
  f.store.connectorLedger.authorizedWorkspaces = () => [];
  await f.tick(1350);
  assert.equal(f.calls.length, 1);
  assert.equal(f.ledger().reviewSources.workspace.state, 'skipped');
});

test('sparse edits in the middle of a long document remain visible alongside changed header and footer', async (t) => {
  const f = fixture(t);
  const doc = (value) => [value, page, '关键变化 ' + value, page, value].join('\n');
  f.write(doc('旧'), 0);
  await f.tick(0);
  f.write(doc('新'), 610);
  await f.check(610);
  const text = f.calls[0].events[0].text;
  assert.ok(text.includes('关键变化 新'));
  assert.ok(text.length < 1000);
});

test('retry expiry also preserves the prior good cursor and fetches the latest evidence', async () => {
  const ledger = { cursors: { workspace: { token: 'good' } } };
  let current = 'late';
  const readers = {
    workspace: {
      readCursor: () => current,
      readDelta: ({ previous }) => {
        assert.equal(previous, 'good');
        return [{ id: 'update', state: current, text: current }];
      },
    },
  };
  const sources = new Set(['workspace']);
  const w = createPulseWatermarks({ readers, ledger });
  await w.poll(at(0), sources);
  w.retry(await w.collect(at(100), sources), at(86500));
  current = 'current';
  await w.poll(at(87000), sources);
  assert.equal((await w.collect(at(87100), sources))[0]?.events[0]?.text, 'current');
});

test('a previous mtime-only cursor upgrades in place without billing for the prior snapshot', async (t) => {
  const f = fixture(t);
  f.write('未变动', 0);
  const { createHash } = await import('node:crypto');
  const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const items = { [hash('demo:.agent/memory/progress.md')]: hash(String(+at(0))) };
  f.ledger().cursors.workspace = { token: hash(items), items };
  await f.check(610);
  assert.equal(f.calls.length, 0);
  f.write('真实增量', 1220);
  await f.check(1220);
  assert.equal(f.calls.length, 1);
});
