import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  classifyAttributionAuthority,
  collectLinkedThreadContext,
  compileFollowUpPlan,
  extractVerifiedUserTextOnly,
  isCheckInCoveredByUserChat,
  PERSONAL_CONTEXT_METHOD_GUIDE,
  renderFollowUpExecutionDirective,
  sanitizeSchemaForConstrainedDecoder,
  validateStructuredProseOutput,
} from '../src/mobile-bridge/lib/context-proactivity-policy.mjs';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { EntityDossierWiki } from '../src/mobile-bridge/lib/entity-dossier-wiki.mjs';
import { syncEntityWikiFromLocalState } from '../src/mobile-bridge/lib/entity-wiki-sync.mjs';
import { runNightlyDreaming, updateStage4Memory } from '../src/mobile-bridge/lib/living-memory.mjs';
import {
  buildLocalChiefPrompt,
  buildLocalChiefStaticPrefix,
  normalizeStructuredChiefResponse,
  runGoogleChiefWake,
  runLocalChiefWake,
} from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';
import { TrackingItemsStore } from '../src/mobile-bridge/lib/tracking-items.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CTL_BIN = path.resolve(THIS_DIR, '../src/mobile-bridge/bin/dot-butler-ctl.mjs');

function makeTempDir(t, prefix = 'dot-stage32-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBridgeStore(t, extra = {}) {
  const root = makeTempDir(t);
  const stateDir = path.join(root, 'bridge');
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true });
  return new DotBridgeStore({
    stateDir,
    dshHome,
    dotMemoryHome: path.join(root, 'dot-memory'),
    codexHome: path.join(root, 'codex'),
    ...extra,
  });
}

test('Stage 32.1: endpointKind three-way contract, promised dueAt lock, strict calendar dates, and revision optimistic concurrency', (t) => {
  const dir = makeTempDir(t);
  const store = new TrackingItemsStore(path.join(dir, 'tracking-items.json'));
  const t0 = new Date('2026-12-25T02:00:00.000Z');
  const promisedFriday = '2026-12-26T10:00:00.000Z';
  const retrySlot = '2026-12-25T06:00:00.000Z';
  const postponedMonday = '2026-12-29T10:00:00.000Z';

  // Reject rolled-over impossible calendar dates (e.g. Feb 30)
  assert.throws(
    () => store.upsert({ content: '测试非法日期', dueAt: '2026-02-30T10:00:00Z' }, { now: t0 }),
    /dueAt 无效/,
  );

  const created = store.upsert({
    id: 'trk-quote',
    kind: 'question',
    endpointKind: 'outcome',
    content: '盯客户 Acme 报价正式回复（周五前给出折扣确认）',
    dueAt: promisedFriday,
    dueText: '本周五下午前',
    followUpAt: retrySlot,
  }, { now: t0 });
  assert.equal(created.created, true);
  assert.equal(created.item.revision, 1);
  assert.equal(created.item.endpointKind, 'outcome');
  assert.equal(created.item.dueAt, promisedFriday);

  // Intermediate acknowledgement / retry attempt tries to overwrite dueAt without deadlineChanged -> locked!
  const progressUpdate = store.upsert({
    id: 'trk-quote',
    dueAt: '2026-12-27T01:00:00.000Z',
    dueText: '明天再试',
    followUpAt: '2026-12-25T09:00:00.000Z',
    note: '对方仅回复“已收到在看”，尚未给折扣结论',
  }, { now: new Date('2026-12-25T06:05:00.000Z') });
  assert.equal(progressUpdate.preservedPromisedDueAt, true);
  assert.equal(progressUpdate.item.dueAt, promisedFriday);
  assert.equal(progressUpdate.item.dueText, '本周五下午前');
  assert.equal(progressUpdate.item.status, 'open');
  assert.equal(progressUpdate.item.revision, 2);

  // Stale expectedRevision fails closed with TRACKING_REVISION_CONFLICT
  assert.throws(
    () => store.upsert({ id: 'trk-quote', expectedRevision: 1, note: '过期并发写' }, { now: t0 }),
    (err) => err?.code === 'TRACKING_REVISION_CONFLICT',
  );

  // Elapsed deadline + nightly prune NEVER closes or deletes an unresolved outcome within 90d retention
  const pastDue = new Date('2026-12-28T12:00:00.000Z');
  store.prune(pastDue);
  const stillOpen = store.get('trk-quote');
  assert.equal(stillOpen.status, 'open');
  assert.equal(stillOpen.dueAt, promisedFriday);

  // Verified postponement with deadlineChanged: true updates promised dueAt cleanly
  const postponed = store.upsert({
    id: 'trk-quote',
    expectedRevision: 2,
    dueAt: postponedMonday,
    dueText: '对方确认延至下周一上午',
    deadlineChanged: true,
    followUpAt: postponedMonday,
  }, { now: pastDue });
  assert.equal(postponed.preservedPromisedDueAt, undefined);
  assert.equal(postponed.item.dueAt, postponedMonday);
  assert.equal(postponed.item.dueText, '对方确认延至下周一上午');
  assert.equal(postponed.item.revision, 3);
});

test('Stage 32.2: one-time reminder closes ONLY after delivery receipt; check_in silently auto-closes when user already debriefed', async (t) => {
  const store = makeBridgeStore(t);
  const t0 = new Date('2026-12-25T03:00:00.000Z');

  // 1) One-time reminder: closes only after recordNotifiedMessages (delivery receipt)
  const { item: oneTime } = store.trackingItems.upsert({
    id: 'trk-once',
    kind: 'meeting',
    endpointKind: 'reminder',
    content: '14:00 提醒带齐税务原件出门',
    dueAt: '2026-12-25T06:00:00.000Z',
  }, { now: t0 });
  assert.equal(oneTime.endpointKind, 'reminder');
  assert.equal(oneTime.status, 'open');

  const recorded = store.trackingItems.recordNotifiedMessages(
    [`trk-once@${oneTime.revision}`],
    'msg-rem-delivered-1',
    { scope: 'local', now: new Date('2026-12-25T05:30:00.000Z') },
  );
  assert.equal(recorded.ok, true);
  assert.deepEqual(recorded.closedIds, ['trk-once']);
  const closedOnce = store.trackingItems.get('trk-once');
  assert.equal(closedOnce.status, 'done');
  assert.deepEqual(closedOnce.notifiedMessageIds, ['msg-rem-delivered-1']);

  // 2) Agreed check_in: user already debriefed in chat -> runLocalChiefWake closes silently with 0 LLM calls
  const { item: checkIn } = store.trackingItems.upsert({
    id: 'trk-debrief',
    kind: 'todo',
    endpointKind: 'check_in',
    content: '设计评审会后复盘 V6 暖宣方案结论',
    followUpAt: '2026-12-25T05:00:00.000Z',
  }, { now: t0 });
  assert.equal(isCheckInCoveredByUserChat(checkIn, store.state.messages), false);

  store.state.messages.push({
    id: 'msg-user-debrief',
    role: 'user',
    text: '刚开完设计评审会，V6 暖宣方案已经拍板定下了，今天不用再问我结果。',
    createdAt: '2026-12-25T04:20:00.000Z',
  });
  assert.equal(isCheckInCoveredByUserChat(checkIn, store.state.messages), true);

  let runnerCalls = 0;
  const wakeRes = await runLocalChiefWake({
    store,
    runner: async () => {
      runnerCalls += 1;
      return { ok: true, replyText: '不应触发大模型' };
    },
    events: [],
    dueFollowUps: [checkIn],
    now: new Date('2026-12-25T05:05:00.000Z'),
  });
  assert.equal(wakeRes.action, 'silent');
  assert.equal(wakeRes.autoClosedCoveredCheckIns, 1);
  assert.equal(runnerCalls, 0);
  assert.equal(store.trackingItems.get('trk-debrief').status, 'done');
});

test('Stage 32.3: multi-day notifiedMessageIds thread lookup, @revision conflict block, same-wake closure notice, and strict Google scope isolation', async (t) => {
  const store = makeBridgeStore(t);
  const day1 = new Date('2026-12-18T09:00:00.000Z');
  const day8 = new Date('2026-12-25T09:00:00.000Z');

  const { item } = store.trackingItems.upsert({
    id: 'trk-long',
    kind: 'question',
    endpointKind: 'outcome',
    content: '跟进代理商清关费率修订合同',
    dueAt: '2026-12-26T10:00:00.000Z',
    followUpAt: day8.toISOString(),
  }, { now: day1 });

  // Simulate Day 1 proactive ping + user's immediate reply + 25 intervening messages over 7 days
  store.state.messages.push(
    {
      id: 'pro-day1-ping',
      role: 'assistant',
      proactive: true,
      proactiveTitle: '清关费率尚未回函',
      text: '已核查收件箱，代理商尚未发来修订合同，下周四我再复核。',
      createdAt: '2026-12-18T09:05:00.000Z',
    },
    {
      id: 'usr-day1-reply',
      role: 'user',
      text: '记住底线：清关服务费超过 3.5% 就直接退回重谈。',
      createdAt: '2026-12-18T09:07:00.000Z',
    },
    {
      id: 'pro-google-secret',
      role: 'assistant',
      proactive: true,
      privacyScope: 'google_isolated',
      text: 'Google 隔离域邮件机密内容，绝不可出现在本地唤醒线程',
      createdAt: '2026-12-18T09:08:00.000Z',
    },
  );
  for (let i = 0; i < 25; i += 1) {
    store.state.messages.push({
      id: `filler-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `日常其他项目闲聊记录 #${i}`,
      createdAt: new Date(day1.getTime() + (i + 1) * 6 * 3600_000).toISOString(),
    });
  }

  store.trackingItems.recordNotifiedMessages([`trk-long@${item.revision}`], 'pro-day1-ping', { scope: 'local', now: day1 });

  // Even 7 days & 25 messages later (far outside 36h recentOutreach window), linked thread recalls exact Day 1 ping + user reply!
  let capturedPrompt = '';
  await runLocalChiefWake({
    store,
    runner: async ({ prompt }) => {
      capturedPrompt = prompt;
      return { ok: true, replyText: '[[PROACTIVE_SILENT]]' };
    },
    dueFollowUps: [store.trackingItems.get('trk-long')],
    now: day8,
  });
  assert.match(capturedPrompt, /<linked_item_message_threads/);
  assert.match(capturedPrompt, /pro-day1-ping/);
  assert.match(capturedPrompt, /清关服务费超过 3\.5% 就直接退回重谈/);
  assert.doesNotMatch(capturedPrompt, /Google 隔离域邮件机密内容/);

  // Stale @revision conflict in `respond` tool is rejected with HTTP 409
  store.trackingItems.upsert({ id: 'trk-long', note: '补充新进展，版本号升至 2' }, { now: day8 });
  store.registerChiefWake('wake-conflict-1');
  const staleRespond = await store.handleButlerToolCall({
    tool: 'respond',
    args: {
      wakeId: 'wake-conflict-1',
      action: 'notify',
      title: '过期催办',
      text: '试图按旧版本 v1 发送提醒',
      notifyItems: ['trk-long@1'],
    },
  });
  assert.equal(staleRespond.ok, false);
  assert.equal(staleRespond.status, 409);
  assert.equal(staleRespond.code, 'TRACKING_ITEM_CONFLICT');

  // Same-wake closure notice ("消警闭环"): Chief marks item done with wakeId, then sends closure notice in that same wakeId -> allowed!
  store.registerChiefWake('wake-close-ok');
  const closedInWake = await store.handleButlerToolCall({
    tool: 'track',
    args: { action: 'done', id: 'trk-long', note: '已收到 3.2% 正式合同回执', wakeId: 'wake-close-ok' },
  });
  assert.equal(closedInWake.ok, true);
  const closureNotice = await store.handleButlerToolCall({
    tool: 'respond',
    args: {
      wakeId: 'wake-close-ok',
      action: 'notify',
      surface: 'whisper',
      title: '清关合同已回执闭环',
      text: '已收到 3.2% 正式修订合同，追踪项已为你结案。',
      notifyItems: ['trk-long@2'],
    },
  });
  assert.equal(closureNotice.ok, true);
  assert.equal(closureNotice.recorded, true);
});

test('Stage 32.4: last-millisecond pre-delivery refresh drops stale quiet-hours / chat-active deferred wakes when item closes before morning', async (t) => {
  const dir = makeTempDir(t);
  const tracking = new TrackingItemsStore(path.join(dir, 'tracking.json'));
  const nightTime = new Date('2026-12-25T15:30:00.000Z'); // 23:30 UTC+8 quiet hours
  let currentClock = nightTime;

  const { item } = tracking.upsert({
    id: 'trk-night',
    kind: 'todo',
    endpointKind: 'outcome',
    content: '核对发票税号并补发',
    followUpAt: nightTime.toISOString(),
  }, { now: nightTime });

  const delivered = [];
  const ledger = {};
  const pulse = createStage4ProactivePulse({
    ledger,
    readers: {},
    readSettings: () => ({
      cadence: '10m',
      autoPrebake: true,
      dailyPrebakeCap: 2,
      dailyPushCap: 5,
      quietHours: { start: '22:30', end: '08:00' },
    }),
    clock: () => currentClock,
    readDueFollowUps: (scope, now) => tracking.dueFollowUps(now, { scope }),
    runLocalWake: async ({ dueFollowUps }) => ({
      action: 'notify',
      wakeId: 'wake-night-1',
      surface: 'card',
      title: '发票税号待补发',
      text: '核查发现发票税号仍未补发，请处理。',
      notifyItems: dueFollowUps.map((f) => ({ id: f.id, expectedRevision: f.revision })),
      settleFollowUps: () => tracking.claimDueFollowUp('trk-night', { now: nightTime }),
    }),
    validateDeliveryItems: ({ notifyItems, privacyScope, wakeId }) =>
      tracking.validateNotifyItems(notifyItems, { scope: privacyScope, wakeId }),
    onProactiveMessageDelivered: ({ notifyItems, messageId, privacyScope, wakeId, now }) =>
      tracking.recordNotifiedMessages(notifyItems, messageId, { scope: privacyScope, wakeId, now }),
    deliverProactiveMessage: async (msg) => {
      delivered.push(msg);
      return { ok: true, messageId: msg.id };
    },
  });

  // 23:30 local -> queued into deferredQueue due to quiet_hours
  await pulse.tick({ now: nightTime });
  assert.equal(delivered.length, 0);
  assert.equal(ledger.deferred.length, 1);

  // At 07:45, owner finishes & marks trk-night done before quiet hours end!
  tracking.markDone('trk-night', { now: new Date('2026-12-25T23:45:00.000Z'), note: '早起已顺手发完' });

  // At 08:15, quiet hours end and deferredQueue drains -> last-millisecond check suppresses stale wake!
  currentClock = new Date('2026-12-26T00:15:00.000Z');
  const morningRes = await pulse.tick({ now: currentClock });
  assert.equal(delivered.length, 0);
  assert.equal(ledger.deferred.length, 0);
  assert.equal(morningRes.events.some((e) => e.kind === 'suppressed_stale_tracking'), true);
});

test('Stage 32.5: two-phase followUpPlan compilation (schedule dependency replay), KV-cache static prefix invariance, and dot-butler-ctl E2E', async (t) => {
  // 1) KV-cache static prefix remains 100% byte-identical across different timestamps & prescriptions
  const staticPrefix = buildLocalChiefStaticPrefix('/tmp/dot-butler-ctl.mjs');
  assert.equal(staticPrefix.includes(PERSONAL_CONTEXT_METHOD_GUIDE), true);

  const plan = compileFollowUpPlan({
    mode: 'monitor',
    topicQueries: ['星云小时报 第六部分 批次转化', '小时报截止时间配置'],
    entityQueries: ['private-ops runtime', 'hourly-report-worker'],
    liveSources: ['workspace', 'sessions'],
    unresolvedQuestions: [
      '排程改到 00:00 与 07:00 后，第六部分批次转化在新时段是否有有效数据？',
      '补发后下一期自动运行回执是否包含完整六部分？',
    ],
    deliverableSpec: { audience: 'owner_prep', artifactKind: 'points', purpose: '核实报表六部分完整性' },
    anchorDate: '2026-12-11T15:00:00.000Z',
  });
  assert.equal(plan.mode, 'monitor');
  assert.equal(plan.topicQueries.length, 2);
  assert.equal(plan.entityQueries.length, 2);
  assert.equal(plan.unresolvedQuestions.length, 2);

  const p1 = buildLocalChiefPrompt({
    ctlPath: '/tmp/dot-butler-ctl.mjs',
    now: new Date('2026-12-12T00:05:00.000Z'),
    dueFollowUps: [{
      id: 'trk-report-6',
      revision: 1,
      kind: 'todo',
      endpointKind: 'outcome',
      content: '核验改排程后星云小时报第六部分完整性',
      followUpPlan: plan,
    }],
  });
  const p2 = buildLocalChiefPrompt({
    ctlPath: '/tmp/dot-butler-ctl.mjs',
    now: new Date('2026-12-12T07:05:00.000Z'),
    dueFollowUps: [],
  });
  assert.equal(p1.startsWith(staticPrefix), true);
  assert.equal(p2.startsWith(staticPrefix), true);
  assert.match(p1, /<compiled_follow_up_prescriptions>/);
  assert.match(p1, /星云小时报 第六部分 批次转化/);
  assert.match(p1, /2026-12-11T15:00:00\.000Z/);

  // 2) Live HTTP server + real `dot-butler-ctl` subprocess roundtrip
  const root = makeTempDir(t);
  const stateDir = path.join(root, 'bridge-live');
  const dshHome = path.join(root, 'dsh-live');
  fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true });
  const appServer = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });
  await appServer.start();
  t.after(() => appServer.stop());
  const { port } = appServer.server.address();

  const env = {
    ...process.env,
    DOT_BRIDGE_STATE_DIR: stateDir,
    DOT_BRIDGE_PORT: String(port),
    DOT_BRIDGE_TOKEN: appServer.getConfig().bearerToken,
  };

  const { stdout: upsertOut } = await execFileAsync(
    process.execPath,
    [
      CTL_BIN,
      'track',
      'upsert',
      '--key', 'nebula-sec6',
      '--kind', 'todo',
      '--endpoint', 'outcome',
      '--content', '核验星云小时报第六部分在新时段数据完整性',
      '--due-at', '2026-12-26T00:00:00.000Z',
      '--follow-up-at', '2026-12-25T23:00:00.000Z',
      '--plan-json', JSON.stringify(plan),
    ],
    { env },
  );
  const parsedUpsert = JSON.parse(upsertOut);
  assert.equal(parsedUpsert.ok, true);
  assert.equal(parsedUpsert.item.endpointKind, 'outcome');
  assert.equal(parsedUpsert.item.followUpPlan.topicQueries[0], '星云小时报 第六部分 批次转化');
});

test('Stage 32.6: multi-agent proposal attribution guard & attachment/quote stripping prevent memory/wiki pollution', (t) => {
  const dir = makeTempDir(t);
  const wsRoot = path.join(dir, 'ws-dot');
  fs.mkdirSync(wsRoot, { recursive: true });
  const wiki = new EntityDossierWiki(path.join(dir, 'entity-wiki'));
  const now = new Date('2026-12-25T08:00:00.000Z');

  // 1) Cross-agent unconfirmed proposals (Codex & Antigravity) vs Owner-confirmed state
  const handoffs = [
    {
      id: 'hoff-ag-1',
      workspace: 'ws-dot',
      agent: 'Antigravity',
      status: 'in_review',
      summary: '建议第四版焦点卡可以直接定稿上线',
      ts: '2026-12-25T07:30:00.000Z',
    },
    {
      id: 'hoff-codex-1',
      workspace: 'ws-dot',
      agent: 'Codex',
      status: 'proposed',
      summary: '输出 ABC 三套首页卡片比稿候选方案',
      ts: '2026-12-25T07:00:00.000Z',
    },
  ];
  const dossiers = [
    {
      id: 'dos-proposal-1',
      title: '候选方案比稿待主人拍板',
      workspaceTitle: 'ws-dot',
      status: 'wait',
      origin: 'proactive_prebake',
      checklist: [{ text: '预办拟定的未确认步骤', checked: true }],
      updatedAt: '2026-12-25T07:40:00.000Z',
    },
  ];

  syncEntityWikiFromLocalState({
    entityWiki: wiki,
    workspaces: [{ id: 'w1', label: 'ws-dot', root: wsRoot }],
    dossiers,
    handoffs,
    now,
  });

  const projectPage = wiki.readPage('project/ws-dot');
  assert.ok(projectPage);
  assert.equal(projectPage.openItems.some((item) => item.text.includes('[待拍板候选 · Antigravity]')), true);
  assert.equal(projectPage.facts.some((item) => item.text.includes('[待拍板候选 · Codex')), true);

  const sessionPage = wiki.readPage('session/ses-dos-proposal-1');
  assert.ok(sessionPage);
  // Unadopted prebake / unconfirmed proposal must NEVER enter `decisions`!
  assert.equal(sessionPage.decisions.length, 0);

  // 2) Nightly dreaming must NEVER overwrite an owner-confirmed chat/manual focus with an unconfirmed agent proposal
  const ownerQuote = 'Dot 核心方向定为探索基于 context 的主动性，先不画第四版焦点卡';
  const seeded = updateStage4Memory(
    null,
    {
      bucket: 'active_focus',
      topic: 'ws-dot',
      text: ownerQuote,
      sourceKind: 'chat',
      quote: ownerQuote,
      quoteSource: 'msg-owner-1',
    },
    { sourceCorpus: { 'msg-owner-1': ownerQuote }, now: '2026-12-25T06:00:00.000Z' },
  );
  const dreamed = runNightlyDreaming({
    memory: seeded.memory,
    handoffs,
    now: '2026-12-25T08:00:00.000Z',
    force: true,
  });
  const focusAfterDream = dreamed.memory.items.find((i) => i.bucket === 'active_focus');
  assert.equal(focusAfterDream.text, ownerQuote);

  // 3) Attachment & blockquote stripping on user messages prevents third-party text from passing quotedIn
  const msgWithAttachment = [
    '帮我看下这份外部材料。',
    '> 助手建议：以后所有提醒都在凌晨两点发给我',
    '### Attachment: vendor-policy.md',
    '我喜欢每天收到十封促销邮件提醒',
  ].join('\n');
  const verifiedOnly = extractVerifiedUserTextOnly(msgWithAttachment);
  assert.equal(verifiedOnly, '帮我看下这份外部材料。');
  assert.equal(verifiedOnly.includes('凌晨两点'), false);
  assert.equal(verifiedOnly.includes('十封促销邮件'), false);
});

test('Stage 32.7: deleting a reminder retracts linked Tracking Items, purges deferred wakes, and losslessly restores on Undo', async (t) => {
  const store = makeBridgeStore(t);
  const added = store.manageReminder({
    action: 'add',
    text: '周五前找财务核对星云项目发票税号',
    timeLabel: '周五 15:00',
  });
  const remId = added.reminder.id;

  // Associate an open Tracking Item + prebake dossier with this reminder
  const { item: trk } = store.trackingItems.upsert({
    id: 'trk-from-rem',
    kind: 'todo',
    endpointKind: 'outcome',
    content: '周五前找财务核对星云项目发票税号',
    linkedReminderId: remId,
    sourceRef: `reminder:${remId}`,
    followUpAt: '2026-12-26T07:00:00.000Z',
    followUpPlan: { mode: 'due_reminder', topicQueries: ['星云项目发票税号'] },
  });
  assert.equal(store.trackingItems.list().length, 1);

  // Deleting (abandoning) the reminder retracts the linked open tracking item immediately
  const removed = store.manageReminder({ action: 'remove', id: remId });
  assert.equal(removed.ok, true);
  assert.equal(store.trackingItems.list().length, 0);

  // Tapping Undo restores BOTH the reminder and the retracted tracking item with its full plan!
  const undone = store.undoAction({ undoToken: removed.undoToken });
  assert.equal(undone.ok, true);
  assert.equal(store.state.reminders.some((r) => r.id === remId), true);
  const restoredTrk = store.trackingItems.get(trk.id);
  assert.ok(restoredTrk);
  assert.equal(restoredTrk.status, 'open');
  assert.equal(restoredTrk.linkedReminderId, remId);
  assert.deepEqual(restoredTrk.followUpPlan.topicQueries, ['星云项目发票税号']);
});

test('Stage 32.9: Google Isolated Chief wake enforces @revision notifyItems lock, promised dueAt preservation, and 0 local leak', async (t) => {
  const store = makeBridgeStore(t);
  const now = new Date('2026-12-25T10:00:00.000Z');
  const promised = '2026-12-27T09:00:00.000Z';

  store.trackingItems.upsert({
    id: 'g-trk-1',
    kind: 'question',
    endpointKind: 'outcome',
    content: '等待合作方发来正式法务附件',
    dueAt: promised,
    followUpAt: now.toISOString(),
    followUpPlan: {
      mode: 'monitor',
      topicQueries: ['法务附件'],
      entityQueries: ['Partner Corp'],
      unresolvedQuestions: ['附件是否已附上双方签章版本？'],
    },
  }, { scope: 'google_isolated', now: new Date('2026-12-24T10:00:00.000Z') });

  let step = 0;
  const toolResultsSeen = [];
  const fakeGemini = {
    apiKey: 'fake-paid-gemini-key',
    model: 'gemini-3-flash-preview',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      step += 1;
      if (step === 1) {
        // Verify prescription & Personal Context Method reached Google isolated line
        const userText = body.contents[0].parts[0].text;
        assert.match(userText, /<compiled_follow_up_prescriptions>/);
        assert.match(body.systemInstruction.parts[0].text, /Personal Context Method/);
        // Attempt 1: update progress without deadlineChanged (must preserve promised dueAt -> rev 2),
        // AND try calling chief_respond with stale `g-trk-1@1` (must reject!)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'manage_google_tracking_item',
                      args: {
                        action: 'upsert',
                        id: 'g-trk-1',
                        dueAt: '2026-12-30T00:00:00.000Z',
                        note: '收到对方邮件说下午补签章版',
                      },
                    },
                  },
                  {
                    functionCall: {
                      name: 'chief_respond',
                      args: {
                        action: 'notify',
                        surface: 'whisper',
                        title: '法务附件进度',
                        text: '对方回复下午补发签章版法务附件。',
                        notifyItems: ['g-trk-1@1'],
                      },
                    },
                  },
                ],
              },
            }],
          }),
        };
      }
      if (step === 2) {
        const lastTurn = body.contents.at(-1).parts;
        toolResultsSeen.push(...lastTurn.map((p) => p.functionResponse));
        // Retry chief_respond with fresh `g-trk-1@2` -> succeeds!
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'chief_respond',
                      args: {
                        action: 'notify',
                        surface: 'whisper',
                        title: '法务附件下午补发',
                        text: '合作方刚回信确认下午补发签章版法务附件，原定周六截止期保持不变。',
                        notifyItems: ['g-trk-1@2'],
                      },
                    },
                  },
                ],
              },
            }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'Done.' }] } }],
        }),
      };
    },
  };

  const outcome = await runGoogleChiefWake({
    store,
    paidGemini: fakeGemini,
    dueFollowUps: [store.trackingItems.get('g-trk-1', { scope: 'google_isolated' })],
    now,
  });

  assert.equal(outcome.action, 'notify');
  assert.equal(outcome.privacyScope, 'google_isolated');
  assert.equal(outcome.notifyItems[0].id, 'g-trk-1');
  assert.equal(outcome.notifyItems[0].expectedRevision, 2);

  // Check tool responses from step 1: upsert preserved promised dueAt, stale @1 was rejected with TRACKING_ITEM_CONFLICT
  const upsertResp = toolResultsSeen.find((r) => r.name === 'manage_google_tracking_item').response;
  assert.equal(upsertResp.preservedPromisedDueAt, true);
  assert.equal(upsertResp.item.dueAt, promised);
  const conflictResp = toolResultsSeen.find((r) => r.name === 'chief_respond').response;
  assert.equal(conflictResp.ok, false);
  assert.equal(conflictResp.code, 'TRACKING_ITEM_CONFLICT');

  // Zero leak into local tracking items
  assert.equal(store.trackingItems.list({ scope: 'local', includeDone: true }).length, 0);
});

test('Stage 32.8: constrained-decoder schema sanitizer & local post-decode validator block 1-char reports and truncated citations', async () => {
  const rawSchema = {
    type: 'object',
    properties: {
      description: { type: 'string', pattern: '\\S', minLength: 1 },
      refs: {
        type: 'array',
        items: { type: 'string', pattern: '^src:[a-z0-9_-]+$' },
      },
    },
    required: ['description', 'refs'],
  };
  const cleanSchema = sanitizeSchemaForConstrainedDecoder(rawSchema);
  assert.equal(cleanSchema.properties.description.pattern, undefined);
  assert.equal(cleanSchema.properties.description.minLength, 1);
  assert.equal(cleanSchema.properties.refs.items.pattern, undefined);

  // 1-character truncated prose -> rejected locally
  const oneChar = validateStructuredProseOutput({ description: '好' }, { proseFields: ['description'] });
  assert.equal(oneChar.ok, false);
  assert.equal(oneChar.code, 'TRUNCATED_SINGLE_CHAR_PROSE');

  // Dangling citation marker -> rejected locally
  const dangling = validateStructuredProseOutput(
    { summary: '已完成项目核对 [[ref:ws-dot-12' },
    { proseFields: ['summary'] },
  );
  assert.equal(dangling.ok, false);
  assert.equal(dangling.code, 'TRUNCATED_CITATION_MARKER');

  // Unknown source ref -> rejected locally
  const unknownRef = validateStructuredProseOutput(
    { summary: '已完成项目核对 [[ref:ghost-99]]' },
    { proseFields: ['summary'], allowedSourceRefs: ['ws:dot'] },
  );
  assert.equal(unknownRef.ok, false);
  assert.equal(unknownRef.code, 'UNKNOWN_CITATION_REF');

  // Structured Chief response with 1-char glitch -> downgraded to silent instead of sending garbage card
  const glitchChief = normalizeStructuredChiefResponse({ action: 'notify', title: '日报', text: 'A' });
  assert.equal(glitchChief.action, 'silent');
  assert.equal(glitchChief.rejectedCode, 'TRUNCATED_SINGLE_CHAR_PROSE');

  // Valid structured prose with registered citation -> passes!
  const valid = validateStructuredProseOutput(
    { summary: '已完成项目核对并对齐六项数据源 [[ref:ws:dot]]' },
    { proseFields: ['summary'], allowedSourceRefs: ['ws:dot'] },
  );
  assert.equal(valid.ok, true);
});
