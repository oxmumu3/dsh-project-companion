import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  PromptDeliveryLedger,
  computeMemoryDelta,
  computeMemoryDeliveryDigest,
  renderAppendOnlyMemoryBlock,
} from '../src/mobile-bridge/lib/prompt-delivery-ledger.mjs';
import {
  isTransientNetworkOutageError,
  runWithNetworkOutageRecovery,
} from '../src/mobile-bridge/lib/network-outage-recovery.mjs';
import {
  MilestonePushDeduplicator,
  buildMilestonePushDedupKey,
  countActionableUnreadProactive,
  markStaleProactiveMessagesRead,
  resolveProactiveDedupKey,
  supersedeOlderProactiveMessages,
} from '../src/mobile-bridge/lib/notification-hygiene.mjs';
import { classifyBackgroundFailure } from '../src/mobile-bridge/lib/background-health.mjs';
import { sendApnsNotification } from '../src/mobile-bridge/lib/apns-sender.mjs';
import { DotBridgeStore, buildButlerStaticGuide } from '../src/mobile-bridge/lib/dot-store.mjs';
import { createDotMobileServer, isAllowedRemoteMobileRoute } from '../src/mobile-bridge/lib/server.mjs';

function makeTempDir(prefix = 'dot-stage34-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

test('Stage 34 · PromptDeliveryLedger: full -> skip -> delta -> resend_required -> full', () => {
  const ledger = new PromptDeliveryLedger();
  const baseItems = [
    { id: 'm1', bucket: 'working_style', text: '回答保持简短直接', topic: 'style' },
    { id: 'm2', bucket: 'active_focus', text: '本周推进 Stage 34 零摩擦升级', topic: 'dot' },
  ];

  const plan1 = ledger.planMemoryDelivery({ sessionId: 'butler-1', items: baseItems });
  assert.equal(plan1.mode, 'full');
  assert.ok(plan1.envelope.includes('<dot_living_memory>'));
  assert.ok(plan1.envelope.includes('m1') && plan1.envelope.includes('m2'));

  // Before confirmation, a retry still sends full baseline.
  const retryUnconfirmed = ledger.planMemoryDelivery({ sessionId: 'butler-1', items: baseItems });
  assert.equal(retryUnconfirmed.mode, 'full');

  ledger.confirmDelivery('butler-1', { sha: plan1.sha, items: plan1.items, turnId: 't1' });

  // Unchanged turn emits empty block to protect KV-Cache prefix.
  const plan2 = ledger.planMemoryDelivery({ sessionId: 'butler-1', items: baseItems });
  assert.equal(plan2.mode, 'skip');
  assert.equal(plan2.envelope, '');

  // Single edit emits compact append-only delta.
  const editedItems = [
    baseItems[0],
    { id: 'm2', bucket: 'active_focus', text: 'Stage 34 已完成验证', topic: 'dot' },
    { id: 'm3', bucket: 'proactive_rules', text: '深夜 23:00 后静默', topic: 'quiet' },
  ];
  const delta = computeMemoryDelta(baseItems, editedItems);
  assert.equal(delta.added.length, 1);
  assert.equal(delta.updated.length, 1);
  assert.equal(delta.removed.length, 0);

  const plan3 = ledger.planMemoryDelivery({ sessionId: 'butler-1', items: editedItems });
  assert.equal(plan3.mode, 'delta');
  assert.ok(plan3.envelope.includes('<dot_living_memory_update>'));
  assert.ok(plan3.envelope.includes('+ 新增'));
  assert.ok(plan3.envelope.includes('~ 更新'));
  assert.ok(!plan3.envelope.includes('m1'));

  // Round-trip serialization preserves confirmed digest and items.
  const restored = new PromptDeliveryLedger(ledger.serialize());
  const restoredPlan = restored.planMemoryDelivery({ sessionId: 'butler-1', items: editedItems });
  assert.equal(restoredPlan.mode, 'delta');

  // After failure or compaction, resend_required forces authoritative full envelope.
  restored.confirmDelivery('butler-1', { sha: plan3.sha, items: plan3.items, turnId: 't3' });
  restored.markResendRequired('butler-1', 'compaction');
  const plan4 = restored.planMemoryDelivery({ sessionId: 'butler-1', items: editedItems });
  assert.equal(plan4.mode, 'full');
  assert.equal(computeMemoryDeliveryDigest(editedItems), plan4.sha);
  assert.ok(renderAppendOnlyMemoryBlock({ mode: 'delta', delta }).includes('</dot_living_memory_update>'));
});

test('Stage 34 · network-outage-recovery: waits and resumes transient outages, fast-fails non-retryable errors', async () => {
  assert.equal(isTransientNetworkOutageError(new Error('fetch failed: ECONNRESET')), true);
  assert.equal(isTransientNetworkOutageError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(isTransientNetworkOutageError({ code: 'ETIMEDOUT', message: 'connect timed out' }), true);

  // Strictly non-retryable errors.
  assert.equal(isTransientNetworkOutageError({ status: 401, message: 'Unauthorized' }), false);
  assert.equal(isTransientNetworkOutageError('ACCOUNT_QUOTA: Insufficient Balance'), false);
  assert.equal(isTransientNetworkOutageError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
  assert.equal(isTransientNetworkOutageError('already owned by an active write handle'), false);
  assert.equal(isTransientNetworkOutageError('usage_guard_stopped'), false);

  const events = [];
  let calls = 0;
  const recovered = await runWithNetworkOutageRecovery({
    retryDelaysMs: [10, 20, 30],
    budgetMs: 500,
    sleep: async () => {},
    onWaiting: async (evt) => events.push({ kind: 'wait', ...evt }),
    onResumed: async (evt) => events.push({ kind: 'resumed', ...evt }),
    run: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, error: 'HTTP 503 Service Unavailable' };
      return { ok: true, replyText: '恢复成功' };
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(calls, 3);
  assert.equal(events.filter((e) => e.kind === 'wait').length, 2);
  assert.equal(events.filter((e) => e.kind === 'resumed').length, 1);

  // Non-retryable auth error fails on first attempt with zero wait events.
  let authCalls = 0;
  const authEvents = [];
  const authRes = await runWithNetworkOutageRecovery({
    retryDelaysMs: [10, 20],
    sleep: async () => {},
    onWaiting: async (e) => authEvents.push(e),
    run: async () => {
      authCalls += 1;
      return { ok: false, error: '401 Unauthorized' };
    },
  });
  assert.equal(authRes.ok, false);
  assert.equal(authCalls, 1);
  assert.equal(authEvents.length, 0);

  // Budget exhaustion stops retrying cleanly.
  let fakeNow = 0;
  let exhaustCalls = 0;
  const exhaustRes = await runWithNetworkOutageRecovery({
    retryDelaysMs: [5000, 5000, 5000],
    budgetMs: 6000,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    run: async () => {
      exhaustCalls += 1;
      return { ok: false, error: 'ECONNRESET' };
    },
  });
  assert.equal(exhaustRes.ok, false);
  assert.equal(exhaustCalls, 3);
});

test('Stage 34 · notification-hygiene: supersedes duplicates, protects pending approvals, cleans stale unread, deduplicates APNs', async () => {
  const now = new Date('2027-01-03T00:30:00Z');
  const messages = [
    {
      id: 'm-brief-old',
      role: 'assistant',
      proactive: true,
      proactiveTitle: '晨间多工位进展与日程速览 01/01',
      text: '旧晨报',
      createdAt: '2027-01-01T01:00:00Z',
      unread: true,
    },
    {
      id: 'm-approval',
      role: 'assistant',
      proactive: true,
      tier: 'C',
      proactiveTitle: '晨间日程确认',
      text: '请准奏',
      createdAt: '2026-12-20T01:00:00Z',
      unread: true,
      widgets: [{ id: 'w1', kind: 'action_confirm', status: 'pending' }],
    },
    {
      id: 'm-plumbing',
      role: 'assistant',
      proactive: true,
      proactiveTitle: '雷达晨间刷新',
      text: 'dot-butler-ctl microcard refresh ok',
      createdAt: '2027-01-02T23:00:00Z',
      unread: true,
    },
    {
      id: 'm-stale',
      role: 'assistant',
      proactive: true,
      proactiveTitle: '历史杂讯',
      text: '老消息',
      createdAt: '2026-12-10T01:00:00Z',
      unread: true,
    },
  ];
  const incomingBrief = {
    id: 'm-brief-new',
    role: 'assistant',
    proactive: true,
    proactiveTitle: '晨间多工位进展与日程速览 01/03',
    text: '新晨报',
    createdAt: now.toISOString(),
    unread: true,
  };
  assert.equal(resolveProactiveDedupKey(messages[1]), null, 'pending approval must never have a dedup key');

  messages.push(incomingBrief);
  const sup = supersedeOlderProactiveMessages(messages, incomingBrief, now.toISOString());
  assert.equal(sup.supersededCount, 1);
  assert.deepEqual(sup.supersededIds, ['m-brief-old']);
  assert.equal(messages[0].unread, false);
  assert.equal(messages[0].supersededBy, 'm-brief-new');
  assert.equal(messages[1].unread, true, 'pending approval must stay unread');

  // Actionable count = incomingBrief + m-approval (excludes superseded, plumbing, and >7d stale).
  assert.equal(countActionableUnreadProactive(messages, { now }), 2);

  // Bulk mark stale (>24h) preserves pending approval and fresh brief.
  const staleRes = markStaleProactiveMessagesRead(messages, { now, olderThanHours: 24 });
  assert.equal(staleRes.markedIds.includes('m-stale'), true);
  assert.equal(staleRes.markedIds.includes('m-approval'), false);
  assert.equal(staleRes.markedIds.includes('m-brief-new'), false);

  // APNs sliding-window dedup.
  const dedup = new MilestonePushDeduplicator({ windowMs: 15 * 60_000 });
  const key = buildMilestonePushDedupKey({ category: 'DOT_PROACTIVE', title: '晨报', extra: { messageId: 'm1' } });
  let sentCount = 0;
  const mockFetch = async () => {
    sentCount += 1;
    return { ok: true, status: 200, text: async () => '' };
  };
  const device = { token: 'a'.repeat(64), environment: 'production' };
  const p1 = await sendApnsNotification({
    devices: [device],
    title: '晨报',
    body: '内容',
    category: 'DOT_PROACTIVE',
    extra: { messageId: 'm1' },
    deduplicator: dedup,
    now: 1000,
    env: { DOT_APNS_RELAY_URL: 'https://relay.example.invalid' },
    fetchImpl: mockFetch,
  });
  const p2 = await sendApnsNotification({
    devices: [device],
    title: '晨报',
    body: '内容',
    category: 'DOT_PROACTIVE',
    extra: { messageId: 'm1' },
    deduplicator: dedup,
    now: 2000,
    env: { DOT_APNS_RELAY_URL: 'https://relay.example.invalid' },
    fetchImpl: mockFetch,
  });
  assert.equal(p1.ok, true);
  assert.equal(p2.deduplicated, true);
  assert.equal(sentCount, 1);
  assert.equal(key, 'local:DOT_PROACTIVE:m1');
});

test('Stage 34 · background-health classifies usage_guard_stopped distinctly from runtime_error', () => {
  const c = classifyBackgroundFailure('usage_guard_stopped: max_tool_calls');
  assert.equal(c.code, 'usage_guard_stopped');
  assert.ok(c.hint.includes('上限'));
});

test('Stage 34 · end-to-end store + HTTP server: suggest-followup, stale cleanup, append-only memory, waiting_for_network & static guide invariance', async () => {
  const stateDir = makeTempDir('dot-s34-state-');
  const dshHome = makeTempDir('dot-s34-home-');
  const wsDir = makeTempDir('dot-s34-ws-');
  let serverObj = null;
  try {
    // Byte-stability invariant for buildButlerStaticGuide.
    const g1 = buildButlerStaticGuide('node "/tmp/ctl"');
    const g2 = buildButlerStaticGuide('node "/tmp/ctl"');
    assert.equal(g1, g2);
    assert.ok(g1.includes('suggest-followup'));

    // Remote route allowlist permits suggestion accept/dismiss endpoints.
    assert.equal(isAllowedRemoteMobileRoute('POST', '/api/suggestions/accept'), true);
    assert.equal(isAllowedRemoteMobileRoute('POST', '/api/suggestions/dismiss'), true);

    const capturedPrompts = [];
    let failFirstTurnWithOutage = true;
    const srv = createDotMobileServer({
      stateDir,
      dshHome,
      port: 0,
      enableBonjour: false,
      enableTunnel: false,
      enableRendezvous: false,
      enableNotifications: false,
      proactive: {
        enableOutageRetry: true,
        outageRetryDelaysMs: [5, 5],
        outageBudgetMs: 1000,
        outageSleep: async () => {},
        useChiefEngine: false,
      },
      dshRunner: async ({ prompt, onEvent }) => {
        capturedPrompts.push(prompt);
        if (failFirstTurnWithOutage) {
          failFirstTurnWithOutage = false;
          return { ok: false, error: 'fetch failed: ECONNRESET' };
        }
        await onEvent?.({ type: 'text', delta: '收到，已为你准备轻建议。' });
        return { ok: true, replyText: '收到，已为你准备轻建议。' };
      },
    });
    serverObj = srv;
    const store = srv.store;
    store.connectorLedger.authorizeWorkspace?.(wsDir, { label: 'Stage34Test' });

    // Seed verified memory via living-memory schema helper.
    const { updateStage4Memory } = await import('../src/mobile-bridge/lib/living-memory.mjs');
    const seeded = updateStage4Memory(
      undefined,
      {
        bucket: 'working_style',
        text: '所有建议先问我确认再写入',
        sourceKind: 'manual',
      },
      { sourceCorpus: '所有建议先问我确认再写入' },
    );
    assert.ok(seeded.item);
    store.state.stage4Memory = seeded.memory;

    let nativeHasHistory = false;
    const origHasConv = store.sessionAdapter.hasNativeConversation;
    store.sessionAdapter.hasNativeConversation = (id) => nativeHasHistory || origHasConv(id);

    // Turn 1 triggers waiting_for_network recovery and emits full memory block.
    const sseEvents = [];
    const cmd1 = await store.handleCommand({
      text: '明天下午提醒我核对机票，先别直接建',
      onEvent: async (evt) => sseEvents.push(evt),
    });
    assert.equal(cmd1.ok, true);
    nativeHasHistory = true;
    assert.ok(sseEvents.some((e) => e.type === 'status' && e.phase === 'waiting_for_network'));
    assert.ok(sseEvents.some((e) => e.type === 'status' && e.phase === 'network_resumed'));
    assert.ok(capturedPrompts.some((p) => p.includes('<dot_living_memory')));

    // Turn 2 with unchanged memory emits NO redundant memory block.
    capturedPrompts.length = 0;
    const cmd2 = await store.handleCommand({ text: '继续' });
    assert.equal(cmd2.ok, true);
    assert.equal(capturedPrompts[0].includes('<dot_living_memory'), false);

    // Turn 3 with 1 new memory item emits compact append-only delta block.
    const updatedMem = updateStage4Memory(
      store.state.stage4Memory,
      {
        bucket: 'proactive_rules',
        text: '夜间 23:30 后保持安静',
        sourceKind: 'manual',
      },
      { sourceCorpus: '夜间 23:30 后保持安静' },
    );
    store.state.stage4Memory = updatedMem.memory;
    capturedPrompts.length = 0;
    const cmd3 = await store.handleCommand({ text: '记住夜间安静' });
    assert.equal(cmd3.ok, true);
    assert.ok(capturedPrompts[0].includes('<dot_living_memory_update>'));
    assert.ok(capturedPrompts[0].includes('夜间 23:30 后保持安静'));
    assert.equal(capturedPrompts[0].includes('所有建议先问我确认再写入'), false);

    // Emit a follow-up suggestion widget and verify accept/dismiss via HTTP.
    const started = await srv.start();
    const { port, config } = started;
    const bearerToken = config.bearerToken;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bearerToken}`,
    };

    const sugOut = await store.handleButlerToolCall({
      tool: 'suggest_followup',
      args: { kind: 'reminder', title: '核对回程机票', schedule: '明天 15:00', reason: '你刚提到出行安排' },
    });
    assert.equal(sugOut.ok, true);
    assert.equal(sugOut.widget.kind, 'followup_suggestion');

    // Persist widget inside a message so HTTP accept can find it.
    store.state.messages.push({
      id: 'msg-with-sug',
      role: 'assistant',
      text: '要不要顺便设个提醒？',
      createdAt: new Date().toISOString(),
      widgets: [sugOut.widget],
    });
    // Also test CLI argument parsing and live loopback call for suggest-followup (async so event loop serves HTTP).
    const { stdout: ctlOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve('src/mobile-bridge/bin/dot-butler-ctl.mjs'),
        'suggest-followup',
        '--kind', 'routine',
        '--title', '每周五晚复盘',
        '--schedule', '周五 20:00',
        '--cadence', 'weekly',
      ],
      {
        env: { ...process.env, DOT_BRIDGE_STATE_DIR: stateDir, DOT_BRIDGE_PORT: String(port), DOT_BRIDGE_TOKEN: bearerToken },
        encoding: 'utf8',
      },
    );
    const parsedCtl = JSON.parse(ctlOut);
    assert.equal(parsedCtl.ok, true);
    assert.equal(parsedCtl.widget.suggestionKind, 'routine');

    // Accept reminder suggestion via HTTP endpoint.
    const accRes = await fetch(`http://127.0.0.1:${port}/api/suggestions/accept`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ suggestionId: sugOut.widget.id }),
    });
    assert.equal(accRes.status, 200);
    const accJson = await accRes.json();
    assert.equal(accJson.ok, true);
    assert.equal(store.state.reminders.some((r) => r.text === '核对回程机票'), true);

    // Seed stale proactive message + fresh message and hit stale_proactive read endpoint.
    store.state.messages.push({
      id: 'msg-stale-pro',
      role: 'assistant',
      proactive: true,
      proactiveTitle: '三天前简报',
      text: '旧内容',
      createdAt: '2026-12-28T00:00:00Z',
      unread: true,
    });
    const cleanRes = await fetch(`http://127.0.0.1:${port}/api/messages/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'stale_proactive', olderThanHours: 24 }),
    });
    assert.equal(cleanRes.status, 200);
    const cleanJson = await cleanRes.json();
    assert.equal(cleanJson.ok, true);
    assert.equal(cleanJson.markedCount >= 1, true);
  } finally {
    if (serverObj) await serverObj.stop().catch(() => {});
    cleanup(stateDir);
    cleanup(dshHome);
    cleanup(wsDir);
  }
});
