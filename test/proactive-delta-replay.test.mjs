// Synthetic, fixed-clock replay. The runner only counts model entry and prompt
// length. It never contacts a provider or the desktop. Run this unchanged against
// a previous release to compare costs without ever supplying a personal ledger.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBridgePulseReaders,
  createStage4ProactivePulse,
} from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { runLocalChiefWake } from '../src/mobile-bridge/lib/proactive-chief.mjs';

test('synthetic December replay keeps every critical source, due item and material while dropping pure touches', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dot-replay-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, '.agent/memory/progress.md');
  mkdirSync(join(root, '.agent/memory'), { recursive: true });
  const start = +new Date(2026, 11, 22, 10);
  const calls = [],
    expected = new Set();
  const store = {
    stateDir: root,
    dshHome: root,
    state: { rhythm: {}, messages: [] },
    sessionAdapter: {},
    getConnectors: () => ({ contextMode: 'full_local' }),
    connectorLedger: {
      authorizedWorkspaces: () => [{ id: 'local', root, label: 'Project', grantedAt: 'original' }],
    },
    trackingItems: { list: () => [] },
  };
  const workspace = createBridgePulseReaders({ store }).workspace;
  const readers = { workspace };
  const channels = {};
  for (const source of ['dida', 'flomo', 'eventkit', 'desktop', 'preparation']) {
    channels[source] = [];
    readers[source] = {
      readCursor: () => String(channels[source].length),
      readDelta: ({ previous }) => channels[source].slice(Number(previous)),
    };
  }
  let due = [],
    label = '';
  const pulse = createStage4ProactivePulse({
    readers,
    ledger: {},
    prepareDocument: async () => null,
    readDueFollowUps: (scope) => (scope === 'local' ? due : []),
    runLocalWake: (args) =>
      runLocalChiefWake({
        ...args,
        store,
        runner: async ({ prompt }) => {
          calls.push({ label, prompt });
          due = [];
          return { ok: true, replyText: '[[PROACTIVE_SILENT]]' };
        },
      }),
  });
  let seconds = 0;
  const step = async (name, { text, events = {}, followUp = null, critical = true } = {}) => {
    label = name;
    if (critical) expected.add(name);
    if (text) {
      writeFileSync(file, text);
      const d = new Date(start + seconds * 1000);
      utimesSync(file, d, d);
    }
    for (const [id, rows] of Object.entries(events)) {
      channels[id].push(...rows.map((r, i) => ({ id: name + i, state: 'changed', ...r })));
    }
    if (followUp) due.push(followUp);
    for (const shift of [0, 91]) await pulse.tick({ now: new Date(start + (seconds + shift) * 1000) });
    seconds += 610;
  };

  const history = '此前已核实的其他项目状态。\n'.repeat(1700);
  const original = history + 'Orchid 会前需准备蓝色附件\n';
  await step('baseline', { text: original, critical: false });
  for (let i = 0; i < 4; i++) await step('touch' + i, { text: original, critical: false });
  await step('tail', { text: original + '到期付款被退回，需要核查\n' });
  await step('approval', { events: { desktop: [{ state: 'needs_user_input', text: '等待批准' }] } });
  await step('link', { events: { dida: [{ text: 'Orchid 核对资料' }], flomo: [{ text: 'Orchid 改期' }] } });
  await step('conflict', {
    events: {
      eventkit: [
        { kind: 'calendar', startAt: start + 15e6, endAt: start + 17e6, text: '已定会议' },
        { kind: 'calendar', startAt: start + 16e6, endAt: start + 18e6, text: '新会议' },
      ],
    },
  });
  await step('overdue', { events: { eventkit: [{ kind: 'reminder', text: '归还设备 已过期' }] } });
  await step('preparation', { events: { preparation: [{ kind: 'document', text: '行程附件更新' }] } });
  await step('follow-up', {
    followUp: { id: 'follow', revision: 3, endpointKind: 'outcome', content: '核查会议改期结果' },
  });
  await step('urgent', {
    events: { eventkit: [{ kind: 'calendar', urgent: true, status: 'cancelled', text: '临时取消' }] },
  });
  const covered = new Set(calls.map((c) => c.label).filter((l) => expected.has(l)));
  const evidence = [
    ['tail', '到期付款被退回'],
    ['link', '蓝色附件'],
    ['approval', '等待批准'],
    ['conflict', '已定会议'],
    ['conflict', '新会议'],
    ['overdue', '已过期'],
    ['preparation', '行程附件更新'],
    ['follow-up', '核查会议改期结果'],
    ['urgent', '临时取消'],
  ];
  const retained = evidence.filter(([name, content]) =>
    calls.find((c) => c.label === name)?.prompt.includes(content),
  );
  t.diagnostic(
    JSON.stringify({
      wakeCount: calls.length,
      chars: calls.reduce((s, c) => s + c.prompt.length, 0),
      critical: covered.size,
      expected: expected.size,
      evidence: retained.length,
      expectedEvidence: evidence.length,
    }),
  );
  assert.deepEqual(covered, expected);
  assert.deepEqual(retained, evidence);
  assert.equal(calls.length, expected.size);
});
