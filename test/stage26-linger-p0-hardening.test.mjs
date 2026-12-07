import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createStage4ProactivePulse,
  evaluateQuietGate,
  EVENT_SETTLE_MS,
  nextQuietEndMs,
} from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import {
  buildLocalChiefPrompt,
  buildLocalChiefStaticPrefix,
  GOOGLE_CHIEF_SYSTEM_INSTRUCTION,
  GOOGLE_ISOLATED_REPLY_SYSTEM_INSTRUCTION,
  runGoogleChiefWake,
  runGoogleIsolatedReplyTurn,
} from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { createPulseWatermarks, MAX_SETTLE_WAIT_MS, pulseEvent } from '../src/mobile-bridge/lib/proactive-watermark.mjs';
import { computeNextRunAt, resolveZonedWallTimeMs } from '../src/mobile-bridge/lib/routines-engine.mjs';
import { clampReasoningEffort } from '../src/mobile-bridge/lib/router-llm.mjs';
import {
  detectCrossScriptDrift,
  isNonRetryableConsolidationError,
  isValidCalendarDate,
  normalizeCalendarDate,
  runWithScriptDriftRetry,
  sliceUnicodeSafe,
} from '../src/mobile-bridge/lib/text-hygiene.mjs';
import { updateStage4Memory } from '../src/mobile-bridge/lib/living-memory.mjs';
import { EntityDossierWiki } from '../src/mobile-bridge/lib/entity-dossier-wiki.mjs';
import { syncEntityWikiFromLocalState } from '../src/mobile-bridge/lib/entity-wiki-sync.mjs';
import { renderFlashbackHint, suggestFlashbackFromPages } from '../src/mobile-bridge/lib/flashback-engine.mjs';

test('P0-1: quiet gate defers non-urgent/all-day/post-morning cancellations to 08:00 and penetrates for pre-08:00 timed cancellations', () => {
  const quietHours = { start: '22:30', end: '08:00' };
  const night = new Date(2026, 11, 7, 23, 30, 0, 0); // 23:30 local
  const morningEnd = nextQuietEndMs(night, quietHours);
  const morningDate = new Date(morningEnd);
  assert.equal(morningDate.getHours(), 8);
  assert.equal(morningDate.getMinutes(), 0);
  assert.equal(morningDate.getDate(), 8);

  // Regular non-urgent event -> gated until 08:00
  const regular = evaluateQuietGate([{ source: 'gmail', kind: 'external_action', text: '普通周报' }], {
    now: night,
    quietHours,
  });
  assert.equal(regular.gated, true);
  assert.equal(regular.urgent, false);
  assert.equal(regular.deliverAt, morningEnd);

  // All-day cancellation -> gated until 08:00
  const allDayCancel = evaluateQuietGate([{
    source: 'calendar',
    kind: 'calendar_cancelled',
    status: 'cancelled',
    allDay: true,
    startAt: new Date(2026, 11, 8, 0, 0, 0, 0).getTime(),
  }], { now: night, quietHours });
  assert.equal(allDayCancel.gated, true);
  assert.equal(allDayCancel.urgent, false);

  // Undated cancellation -> gated until 08:00
  const undatedCancel = evaluateQuietGate([{
    source: 'calendar',
    kind: 'calendar_cancelled',
    status: 'cancelled',
    allDay: false,
    startAt: null,
  }], { now: night, quietHours });
  assert.equal(undatedCancel.gated, true);

  // Timed cancellation AFTER 08:00 (09:30) -> gated until 08:00
  const lateCancel = evaluateQuietGate([{
    source: 'calendar',
    kind: 'calendar_cancelled',
    status: 'cancelled',
    allDay: false,
    startAt: new Date(2026, 11, 8, 9, 30, 0, 0).getTime(),
  }], { now: night, quietHours });
  assert.equal(lateCancel.gated, true);

  // Timed cancellation BEFORE 08:00 (07:15 via originalStartTime fallback) -> penetrates quiet hours!
  const evFallback = pulseEvent('calendar', {
    id: 'cal-early-1',
    state: 'cancelled-1',
    kind: 'calendar',
    status: 'cancelled',
    originalStartTime: new Date(2026, 11, 8, 7, 15, 0, 0).toISOString(),
    text: '早班机场接送',
  }, night);
  assert.ok(evFallback.startAt);
  const earlyCancel = evaluateQuietGate([evFallback], { now: night, quietHours });
  assert.equal(earlyCancel.gated, false);
  assert.equal(earlyCancel.urgent, true);
});

test('P0-1: persistent ledger.deferred survives bridge restart, orders urgent ahead, and never flushes overnight items early', async () => {
  const ledger = {};
  let savedCount = 0;
  const delivered = [];
  const quietHours = { start: '22:30', end: '08:00' };
  const settings = { cadence: '10m', quietHours, dailyPushCap: 10, autoPrebake: false };

  let cursorSeq = 'c1';
  let deltaRows = [{ id: 'f1', state: 's1', kind: 'note', text: '夜间普通笔记更新' }];
  const makeReader = () => ({
    includeInitial: true,
    readCursor: async () => ({ token: cursorSeq }),
    readDelta: async () => deltaRows,
  });

  const night0 = new Date(2026, 11, 7, 23, 0, 0, 0);
  const pulse1 = createStage4ProactivePulse({
    ledger,
    readers: { flomo: makeReader() },
    readSettings: () => settings,
    save: async () => { savedCount += 1; },
    runLocalWake: async () => ({ action: 'notify', title: '普通晚间总结', text: '明早看即可', surface: 'card', urgent: false }),
    deliverProactiveMessage: async (msg) => { delivered.push(msg); return { ok: true, messageId: msg.id }; },
  });

  // First poll queues event; after 90s debounce it evaluates & defers to 08:00 and persists into ledger.deferred.
  await pulse1.tick({ now: night0, force: true });
  await pulse1.tick({ now: new Date(night0.getTime() + 95_000) });
  assert.equal(delivered.length, 0);
  assert.equal(Array.isArray(ledger.deferred), true);
  assert.equal(ledger.deferred.length, 1);
  assert.equal(ledger.deferred[0].reason, 'quiet_hours');
  assert.equal(new Date(ledger.deferred[0].deliverAt).getHours(), 8);
  assert.ok(savedCount >= 1);

  // Simulate full bridge restart by instantiating a brand-new pulse from serialized JSON ledger!
  const clonedLedger = JSON.parse(JSON.stringify(ledger));
  cursorSeq = 'c2';
  deltaRows = [{
    id: 'cal-early',
    state: 'cancelled',
    kind: 'calendar_cancelled',
    status: 'cancelled',
    allDay: false,
    startAt: new Date(2026, 11, 8, 7, 0, 0, 0).toISOString(),
    text: '早七点客户同步会已取消',
  }];
  const pulse2 = createStage4ProactivePulse({
    ledger: clonedLedger,
    readers: { flomo: makeReader() },
    readSettings: () => settings,
    save: async () => {},
    runLocalWake: async () => ({ action: 'notify', title: '早七点会议取消', text: '07:00 会议已取消，可多睡一会', surface: 'card', urgent: true }),
    deliverProactiveMessage: async (msg) => { delivered.push(msg); return { ok: true, messageId: msg.id }; },
  });

  // At 02:00 (still quiet hours), urgent wake fires immediately WITHOUT flushing the 08:00 non-urgent item!
  const night2 = new Date(2026, 11, 8, 2, 0, 0, 0);
  await pulse2.tick({ now: night2, force: true });
  await pulse2.tick({ now: new Date(night2.getTime() + 95_000) });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].title, '早七点会议取消');
  assert.equal(clonedLedger.deferred.length, 1, 'overnight non-urgent item must remain queued until 08:00');

  // At 08:01 morning, persisted overnight item drains cleanly after restart!
  const morning = new Date(2026, 11, 8, 8, 1, 0, 0);
  await pulse2.tick({ now: morning });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].title, '普通晚间总结');
  assert.equal(clonedLedger.deferred.length, 0);
});

test('P0-1: cross-source 60s EventSettle coalesces related polls and prevents starvation past MAX_SETTLE_WAIT_MS', async () => {
  const ledger = {};
  let flomoToken = 'f1';
  let didaToken = 'd0';
  const readers = {
    flomo: {
      includeInitial: true,
      readCursor: async () => ({ token: flomoToken }),
      readDelta: async () => [{ id: 'f1', state: flomoToken, kind: 'note', text: '会议改期笔记' }],
    },
    dida: {
      includeInitial: false,
      readCursor: async () => ({ token: didaToken }),
      readDelta: async () => [{ id: 'd1', state: didaToken, kind: 'task', text: '会议改期待办' }],
    },
  };
  const wm = createPulseWatermarks({ readers, ledger });
  const sources = new Set(['flomo', 'dida']);
  const t0 = new Date(2026, 11, 7, 10, 0, 0, 0);

  // t=0: flomo enters pending (readyAt = t0 + 90s), dida initializes cursor
  await wm.poll(t0, sources);
  assert.equal(wm.ready(t0, sources), false);

  // t=50s: dida changes -> coalesces both to t0 + 50s + 60s = t0 + 110s
  didaToken = 'd1';
  const t50 = new Date(t0.getTime() + 50_000);
  await wm.poll(t50, sources);
  assert.equal(wm.ready(new Date(t0.getTime() + 95_000), sources), false, 'waits for coalesced 60s settle window');
  assert.equal(wm.ready(new Date(t50.getTime() + EVENT_SETTLE_MS), sources), true, 'both sources become ready together');

  // Anti-starvation: even if dida keeps mutating at t+185s, flomo waited >= MAX_SETTLE_WAIT_MS so ready() unblocks
  // and collect() ONLY collects ready sources (flomo), leaving freshly mutated dida in pending!
  didaToken = 'd2';
  const t185 = new Date(t0.getTime() + MAX_SETTLE_WAIT_MS + 5_000);
  await wm.poll(t185, sources);
  assert.equal(wm.ready(t185, sources), true);
  const groups = await wm.collect(t185, sources);
  assert.deepEqual(groups.map(g => g.source), ['flomo']);
});

test('P0-1: computeNextRunAt preserves local wall-clock across DST spring-forward, fall-back, and month rollover', () => {
  // America/New_York spring-forward: 2026-03-08 02:00 jumps to 03:00
  const beforeSpring = new Date('2026-03-07T15:00:00Z'); // 10:00 EST (after 09:00)
  const nextSpringMs = computeNextRunAt({ triggerKind: 'daily', timeOfDay: '09:00' }, beforeSpring, { timeZone: 'America/New_York' });
  // 2026-03-08 09:00 EDT = 13:00Z (not 14:00Z!)
  assert.equal(new Date(nextSpringMs).toISOString(), '2026-03-08T13:00:00.000Z');

  // America/New_York fall-back: 2026-11-01 02:00 repeats
  const beforeFall = new Date('2026-10-31T14:00:00Z'); // 10:00 EDT (after 09:00)
  const nextFallMs = computeNextRunAt({ triggerKind: 'daily', timeOfDay: '09:00' }, beforeFall, { timeZone: 'America/New_York' });
  // 2026-11-01 09:00 EST = 14:00Z (not 13:00Z!)
  assert.equal(new Date(nextFallMs).toISOString(), '2026-11-01T14:00:00.000Z');

  // Spring-forward nonexistent gap time (02:30 on 2026-03-08 NY) clamps cleanly forward past the gap
  const gapMs = resolveZonedWallTimeMs({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, timeZone: 'America/New_York' });
  assert.equal(new Date(gapMs).toISOString(), '2026-03-08T07:30:00.000Z');

  // Weekly across month boundary (Jan 30 -> next Friday Feb 6, no setDate Feb-35 bug!)
  const jan30 = new Date('2026-01-30T18:00:00Z'); // Friday 13:00 NY
  const nextFri = computeNextRunAt({ triggerKind: 'weekly', weekday: 5, timeOfDay: '09:00' }, jan30, { timeZone: 'America/New_York' });
  assert.equal(new Date(nextFri).toISOString(), '2026-02-06T14:00:00.000Z');
});

test('P0-2: static prompt prefixes remain byte-identical across runs and background effort clamps downward', async () => {
  const staticPrefix = buildLocalChiefStaticPrefix('/tmp/dot-butler-ctl.mjs');
  const p1 = buildLocalChiefPrompt({
    ctlPath: '/tmp/dot-butler-ctl.mjs',
    now: new Date('2026-12-07T08:00:00.000Z'),
    fencedEvents: ['<event id="e0">A</event>'],
  });
  const p2 = buildLocalChiefPrompt({
    ctlPath: '/tmp/dot-butler-ctl.mjs',
    now: new Date('2026-12-08T19:45:12.000Z'),
    fencedEvents: ['<event id="e0">B</event>'],
  });
  assert.equal(p1.startsWith(staticPrefix), true);
  assert.equal(p2.startsWith(staticPrefix), true);
  // Dynamic timestamp line must appear AFTER the entire static tool contract
  assert.ok(p1.indexOf('当前本地时间：') >= staticPrefix.length);
  assert.equal(staticPrefix.includes('2026-12-07'), false);

  // Clamping downward on ties & preserving explicit none
  assert.equal(clampReasoningEffort('medium', ['none', 'low', 'high', 'xhigh']), 'low');
  assert.equal(clampReasoningEffort('none', ['none', 'low', 'high']), 'none');
  assert.equal(clampReasoningEffort('off', ['none', 'low', 'high']), 'none');
  assert.equal(clampReasoningEffort('max', ['low', 'high']), 'high');

  // Google Chief wake sends static systemInstruction + low thinkingConfig and auto-falls back on HTTP 400
  const capturedBodies = [];
  const fakeStore = {
    trackingItems: { list: () => [] },
    state: { messages: [] },
  };
  let callCount = 0;
  const fetchImpl = async (_url, init) => {
    callCount += 1;
    capturedBodies.push(JSON.parse(init.body));
    if (callCount === 1) {
      return { ok: false, status: 400, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '[[PROACTIVE_SILENT]]' }] } }],
      }),
    };
  };
  const wakeRes = await runGoogleChiefWake({
    store: fakeStore,
    paidGemini: { apiKey: 'test-key-123456', model: 'gemini-3-flash-preview', fetchImpl },
    events: [{ source: 'gmail', id: 'm1', state: 's1', text: 'hello' }],
    now: new Date('2026-12-07T10:00:00Z'),
  });
  assert.equal(wakeRes.action, 'silent');
  assert.equal(capturedBodies[0].systemInstruction.parts[0].text, GOOGLE_CHIEF_SYSTEM_INSTRUCTION);
  assert.equal(capturedBodies[0].generationConfig?.thinkingConfig?.thinkingLevel, 'LOW');
  assert.equal(capturedBodies[1].generationConfig, undefined, 'retries cleanly without thinkingConfig on HTTP 400');

  // Google isolated reply keeps systemInstruction 100% static across different timestamps
  const replyBodies = [];
  const replyFetch = async (_url, init) => {
    replyBodies.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: '好的，已核对。' }] } }],
      }),
    };
  };
  await runGoogleIsolatedReplyTurn({
    store: fakeStore,
    paidGemini: { apiKey: 'test-key-123456', model: 'gemini-3-flash-preview', fetchImpl: replyFetch },
    userText: '帮我看下这封邮件',
    now: new Date('2026-12-07T10:00:00Z'),
  });
  await runGoogleIsolatedReplyTurn({
    store: fakeStore,
    paidGemini: { apiKey: 'test-key-123456', model: 'gemini-3-flash-preview', fetchImpl: replyFetch },
    userText: '再确认下时间',
    now: new Date('2026-12-08T15:30:00Z'),
  });
  assert.equal(replyBodies[0].systemInstruction.parts[0].text, GOOGLE_ISOLATED_REPLY_SYSTEM_INSTRUCTION);
  assert.equal(replyBodies[1].systemInstruction.parts[0].text, GOOGLE_ISOLATED_REPLY_SYSTEM_INSTRUCTION);
});

test('P0-3: cross-script drift guard, calendar date validation, non-retryable stop-loss, per-item sync isolation, and Unicode-safe slicing', async () => {
  // 1. Unicode surrogate-safe slicing (no broken lone high surrogate)
  const emojiStr = '进度🚀🎉✨完成';
  // '进度' = 2 code units, '🚀' = 2 code units (indices 2..3). Cutting at 3 must back off to 2, not emit lone high surrogate!
  const cut3 = sliceUnicodeSafe(emojiStr, 3);
  assert.equal(cut3, '进度');
  assert.equal(cut3.includes('\uFFFD'), false);
  const lastCode = cut3.charCodeAt(cut3.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

  // Flashback render safely caps long emoji strings without broken surrogates
  const hint = renderFlashbackHint({
    title: '项目复盘' + '🚀'.repeat(80),
    date: '2026-11-01',
    cue: { title: 'Dot' },
    situation: '背景' + '🔥'.repeat(200),
    decisions: ['决定' + '✅'.repeat(150)],
    openItems: [],
  });
  assert.equal(/\p{Cs}/u.test(hint.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);

  // 2. Real Gregorian calendar date validation
  assert.equal(isValidCalendarDate('2024-02-29'), true);
  assert.equal(isValidCalendarDate('2025-02-29'), false);
  assert.equal(isValidCalendarDate('2026-02-30'), false);
  assert.equal(isValidCalendarDate('2026-04-31'), false);
  assert.equal(normalizeCalendarDate('2026-02-30T10:00:00Z'), null);
  assert.equal(normalizeCalendarDate('2026-12-07T10:00:00Z'), '2026-12-07');

  // Flashback skips pages with impossible calendar dates
  const fbRes = suggestFlashbackFromPages({
    pages: [
      { key: 'project/alpha', type: 'project', title: 'AlphaProject', aliases: [], summary: '', facts: [], openItems: [], decisions: [], relations: [] },
      { key: 'session/bad-date', type: 'session', title: 'BadDate', date: '2026-02-30', updatedAt: '2026-02-30T00:00:00Z', summary: 'AlphaProject', facts: [], openItems: [{ text: 'todo' }], decisions: [], relations: [] },
    ],
    text: '聊聊 AlphaProject',
    now: new Date('2026-12-07T00:00:00Z'),
  });
  assert.equal(fbRes.suggestion, null);

  // 3. Cross-script drift detection + single corrective retry
  const zhSource = '今天和产品团队确认了下周三发布新版移动端，重点优化启动速度和离线缓存体验。';
  const driftedEn = 'Confirmed with the product team to ship the new mobile release next Wednesday focusing on startup speed.';
  const keptZh = '确认下周三发布新版移动端，重点优化启动速度和离线缓存。';
  assert.equal(detectCrossScriptDrift(zhSource, driftedEn).drifted, true);
  assert.equal(detectCrossScriptDrift(zhSource, keptZh).drifted, false);
  // Mixed-script source (>=20% Latin) accepts Latin extraction without false positive
  const mixedSource = 'DSH Dot Bridge proactive pulse queue persistence and quiet hours gate 已经上线测试完毕';
  assert.equal(detectCrossScriptDrift(mixedSource, 'DSH Dot Bridge proactive pulse queue persistence is live').drifted, false);

  let attempts = 0;
  const retried = await runWithScriptDriftRetry({
    sourceText: zhSource,
    runAttempt: async ({ attempt, correctionPrompt }) => {
      attempts = attempt;
      if (attempt === 1) {
        assert.equal(correctionPrompt, null);
        return driftedEn;
      }
      assert.ok(correctionPrompt.includes('不要翻译'));
      return keptZh;
    },
  });
  assert.equal(attempts, 2);
  assert.equal(retried.retried, true);
  assert.equal(retried.drift.drifted, false);
  assert.equal(retried.result, keptZh);

  // updateStage4Memory rejects drifted extraction when rejectScriptDrift=true
  const memRes = updateStage4Memory(null, {
    bucket: 'active_focus',
    topic: 'release',
    text: driftedEn,
    sourceKind: 'chat',
    quote: '下周三发布新版移动端',
    quoteSource: 'chat-1',
  }, {
    sourceCorpus: new Map([['chat-1', zhSource]]),
    rejectScriptDrift: true,
    now: new Date('2026-12-07T10:00:00Z'),
  });
  assert.equal(memRes.item, null);
  assert.equal(memRes.scriptDrift?.drifted, true);

  // 4. Non-retryable consolidation stop-loss & per-item failure isolation in syncEntityWikiFromLocalState
  assert.equal(isNonRetryableConsolidationError({ code: 'LIST_LIMIT_EXCEEDED' }), true);
  assert.equal(isNonRetryableConsolidationError(new Error('maximum context length exceeded')), true);
  assert.equal(isNonRetryableConsolidationError(new Error('ECONNRESET transient socket error')), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-p0-wiki-'));
  try {
    const wiki = new EntityDossierWiki(tmpDir);
    // Impossible date on upsert falls back cleanly to real dayStr instead of persisting 2026-02-30
    const pageRes = wiki.upsertPage({
      type: 'session',
      slug: 's-date-test',
      title: '日期测试会话',
      date: '2026-02-30',
      sources: { 'dos:1': '测试' },
      summary: { text: '测试内容 [[ref:dos:1]]', reason: 'init' },
    }, { now: new Date('2026-12-07T10:00:00Z'), gitCheckpoint: false });
    assert.equal(pageRes.page.date, '2026-12-07');

    // Inject one failing upsert mid-sync and verify remaining pages STILL sync cleanly!
    const origUpsert = wiki.upsertPage.bind(wiki);
    let failedOnce = false;
    wiki.upsertPage = (payload, opts) => {
      if (payload.slug === 'broken-ws' && !failedOnce) {
        failedOnce = true;
        const err = new Error('maximum context length exceeded');
        err.code = 'CONTEXT_LENGTH_EXCEEDED';
        throw err;
      }
      return origUpsert(payload, { ...opts, gitCheckpoint: false });
    };
    const syncRes = syncEntityWikiFromLocalState({
      entityWiki: wiki,
      workspaces: [
        { label: 'broken-ws', root: '/tmp/broken-ws' },
        { label: 'healthy-ws', root: '/tmp/healthy-ws' },
      ],
      now: new Date('2026-12-07T10:00:00Z'),
    });
    assert.equal(syncRes.created, 1);
    assert.equal(syncRes.skipped.length, 1);
    assert.equal(syncRes.skipped[0].key, 'project/broken-ws');
    assert.equal(syncRes.skipped[0].repeats, true);
    assert.ok(wiki.readPage('project/healthy-ws'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
