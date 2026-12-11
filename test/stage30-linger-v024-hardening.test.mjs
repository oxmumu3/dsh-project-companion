import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { executeMacPendingAction } from '../src/mobile-bridge/lib/action-executor.mjs';
import {
  OutboundDeliveryGuard,
  chooseReadableDocumentFilename,
  parseAtxHeadingLinear,
  sanitizeRemoteAuthUrl,
  splitChannelChunks,
  toChannelPlainText,
} from '../src/mobile-bridge/lib/channel-pipeline.mjs';
import {
  COMPACTION_RETENTION_REQUIREMENTS,
  buildCompactionRetentionDirective,
} from '../src/mobile-bridge/lib/compact-history.mjs';
import { sanitizeConnectorAuthMetadata } from '../src/mobile-bridge/lib/connector-ledger.mjs';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import {
  EntityDossierWiki,
  renderWikiReadingMarkdown,
} from '../src/mobile-bridge/lib/entity-dossier-wiki.mjs';
import {
  ingestUploadedAttachmentBuffer,
  openVerifiedRegularFileSync,
  resolveAttachmentForStreaming,
  streamAttachmentResponse,
} from '../src/mobile-bridge/lib/media-inbox.mjs';
import { forwardSummaryToWeChat } from '../src/mobile-bridge/lib/notify.mjs';
import { FOREGROUND_QUIET_WINDOW_MS } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import {
  buildOutputArchive,
  findOutputDetail,
} from '../src/mobile-bridge/lib/workstream-outputs.mjs';
import { runSleepWakeVerification } from '../src/mobile-bridge/scripts/verify-sleep-wake.mjs';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 30: OutboundDeliveryGuard enforces At-Most-Once, retrySafe not_running, and uncertain fence across reload', async () => {
  const dir = mkTempDir('stage30-delivery-');
  try {
    const guard1 = new OutboundDeliveryGuard(dir);

    // 1. Sent deduplication persists across reload
    let sentCalls = 0;
    const first = await guard1.deliver({
      deliveryKey: 'sentinel:wechat:act-1',
      sendFn: async () => {
        sentCalls += 1;
        return { ok: true, outcome: 'sent', retrySafe: true };
      },
    });
    assert.equal(first.ok, true);
    assert.equal(first.outcome, 'sent');

    const dup = await guard1.deliver({
      deliveryKey: 'sentinel:wechat:act-1',
      sendFn: async () => {
        sentCalls += 1;
        return { ok: true, outcome: 'sent', retrySafe: true };
      },
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.outcome, 'deduplicated');
    assert.equal(sentCalls, 1);

    // 2. not_running stays retrySafe and does NOT lock key
    let transientCalls = 0;
    const notRunning = await guard1.deliver({
      deliveryKey: 'sentinel:wechat:act-2',
      sendFn: async () => {
        transientCalls += 1;
        return { ok: false, outcome: 'not_running', retrySafe: true, error: 'WeChat is not running' };
      },
    });
    assert.equal(notRunning.ok, false);
    assert.equal(notRunning.outcome, 'not_running');
    assert.equal(notRunning.retrySafe, true);
    assert.equal(transientCalls, 1);
    assert.equal(guard1.hasUncertain('sentinel:wechat:act-2'), false);

    // Retry succeeds after WeChat starts
    const retryOk = await guard1.deliver({
      deliveryKey: 'sentinel:wechat:act-2',
      sendFn: async () => ({ ok: true, outcome: 'sent', retrySafe: true }),
    });
    assert.equal(retryOk.ok, true);
    assert.equal(retryOk.outcome, 'sent');

    // 3. uncertain error blocks blind retry even after constructing a fresh guard instance
    let uncertainCalls = 0;
    const uncertain = await guard1.deliver({
      deliveryKey: 'sentinel:wechat:act-3',
      sendFn: async () => {
        uncertainCalls += 1;
        return { ok: false, outcome: 'uncertain', retrySafe: false, error: 'AppleScript timed out' };
      },
    });
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.outcome, 'uncertain');
    assert.equal(uncertain.retrySafe, false);
    assert.equal(uncertainCalls, 1);

    const guardReloaded = new OutboundDeliveryGuard(dir);
    assert.equal(guardReloaded.hasDelivered('sentinel:wechat:act-1'), true);
    assert.equal(guardReloaded.hasUncertain('sentinel:wechat:act-3'), true);
    const blocked = await guardReloaded.deliver({
      deliveryKey: 'sentinel:wechat:act-3',
      sendFn: async () => {
        uncertainCalls += 1;
        return { ok: true, outcome: 'sent', retrySafe: true };
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.outcome, 'uncertain_blocked');
    assert.equal(uncertainCalls, 1);

    // 4. executeMacPendingAction integrates guard + toChannelPlainText
    const actionRes = await executeMacPendingAction(
      {
        id: 'act-4',
        actionType: 'wechat_send',
        payload: {
          title: '### 周报',
          body: '**结论** [[ref:ev-1]] 请看 [报告](https://example.com/r)',
        },
      },
      {
        outboundDeliveryGuard: guardReloaded,
        sendWeChatImpl: async ({ body }) => {
          assert.equal(body.includes('[[ref:'), false);
          assert.equal(body.includes('**'), false);
          assert.match(body, /结论/);
          return { ok: true, outcome: 'sent' };
        },
      }
    );
    assert.equal(actionRes.ok, true);
    const actionDup = await executeMacPendingAction(
      { id: 'act-4', actionType: 'wechat_send', payload: { body: 'dup' } },
      {
        outboundDeliveryGuard: guardReloaded,
        sendWeChatImpl: async () => {
          throw new Error('Should not re-send delivered action');
        },
      }
    );
    assert.equal(actionDup.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 30: forwardSummaryToWeChat classifies sent / not_running / uncertain deterministically', async () => {
  const prevDisable = process.env.DOT_MOBILE_DISABLE_WECHAT;
  delete process.env.DOT_MOBILE_DISABLE_WECHAT;
  try {
    const sent = await forwardSummaryToWeChat({
      title: '提醒',
      body: '会议在 10 分钟后开始',
      resolveBinImpl: () => '/usr/local/bin/dsh-wechat',
      execImpl: async () => ({ stdout: 'delivered', stderr: '' }),
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.outcome, 'sent');

    const notRunning = await forwardSummaryToWeChat({
      title: '提醒',
      body: '内容',
      resolveBinImpl: () => '/usr/local/bin/dsh-wechat',
      execImpl: async () => {
        const err = new Error('dsh-wechat binary missing or not executable');
        err.code = 'ENOENT';
        throw err;
      },
    });
    assert.equal(notRunning.ok, false);
    assert.equal(notRunning.outcome, 'not_running');
    assert.equal(notRunning.retrySafe, true);

    const uncertain = await forwardSummaryToWeChat({
      title: '提醒',
      body: '内容',
      resolveBinImpl: () => '/usr/local/bin/dsh-wechat',
      execImpl: async () => {
        const err = new Error('timed out waiting for response');
        err.signal = 'SIGTERM';
        err.killed = true;
        throw err;
      },
    });
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.outcome, 'uncertain');
    assert.equal(uncertain.retrySafe, false);
  } finally {
    if (prevDisable !== undefined) process.env.DOT_MOBILE_DISABLE_WECHAT = prevDisable;
  }
});

test('Stage 30: Linear Markdown cleaner, Unicode-safe chunker, filename selector & remote OAuth guard', () => {
  const pathological = `${'*'.repeat(50_000)} trailing [[ref:mem-42]] # Fake\n## Real Heading ### \n- [文档](https://dot.finvo.ai/doc(1)) 与 **加粗**`;
  const t0 = performance.now();
  const plain = toChannelPlainText(pathological);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `Expected linear runtime <200ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(plain.includes('[[ref:'), false);
  assert.match(plain, /Real Heading/);
  assert.match(plain, /文档 \(https:\/\/dot\.finvo\.ai\/doc\(1\)\)/);
  assert.match(plain, /• 文档/);
  assert.doesNotMatch(plain, /\*\*加粗\*\*/);

  assert.deepEqual(parseAtxHeadingLinear('##   标题 ###  '), { level: 2, text: '标题' });

  // Surrogate pair preservation in splitChannelChunks
  const emojiText = `${'🚀'.repeat(40)}\n\n${'你好世界。'.repeat(25)}`;
  const chunks = splitChannelChunks(emojiText, 70);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 70);
    // No broken UTF-16 lone surrogates
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk), false);
  }

  assert.equal(chooseReadableDocumentFilename('latest.md', 'Q4 季度复盘/纪要', 'md'), 'Q4 季度复盘_纪要.md');
  assert.equal(chooseReadableDocumentFilename('budget-2026.pdf', '临时标签', 'md'), 'budget-2026.pdf');

  assert.equal(sanitizeRemoteAuthUrl('http://localhost:58471/oauth/cb').safe, false);
  assert.equal(sanitizeRemoteAuthUrl('http://127.0.0.1:3000/cb').safe, false);
  assert.equal(sanitizeRemoteAuthUrl('https://[::1]/cb').safe, false);
  assert.equal(sanitizeRemoteAuthUrl('https://accounts.google.com/o/oauth2/v2/auth').safe, true);

  const sanitizedConn = sanitizeConnectorAuthMetadata({
    id: 'google_calendar',
    authUrl: 'http://127.0.0.1:41999/oauth',
    needsReauth: true,
  });
  assert.equal(sanitizedConn.authUrl, null);
  assert.match(sanitizedConn.authHint, /电脑端/);
});

test('Stage 30: Media inbox TOCTOU O_NOFOLLOW verification and streaming fd Range 206 / HEAD / 416', async () => {
  const dir = mkTempDir('stage30-media-');
  const outsideDir = mkTempDir('stage30-outside-');
  try {
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');
    const symlinkInInbox = path.join(dir, 'escape.txt');
    fs.symlinkSync(secretFile, symlinkInInbox);

    assert.throws(
      () => openVerifiedRegularFileSync(symlinkInInbox, { withinDir: dir }),
      /符号链接|symlink/i
    );

    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');
    const att = ingestUploadedAttachmentBuffer({
      stateDir: dir,
      bytes: payload,
      fileName: 'sample.txt',
      kind: 'file',
      mimeType: 'text/plain; charset=utf-8',
    });
    const resolved = resolveAttachmentForStreaming(dir, att.fileName);
    assert.ok(resolved?.attachmentsDir);

    const server = http.createServer((req, res) => {
      streamAttachmentResponse(req, res, resolved);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const base = `http://127.0.0.1:${port}`;

      const r206 = await fetch(base, { headers: { Range: 'bytes=10-15' } });
      assert.equal(r206.status, 206);
      assert.equal(r206.headers.get('content-range'), `bytes 10-15/${payload.length}`);
      assert.equal(await r206.text(), 'ABCDEF');

      const rHead = await fetch(base, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      assert.equal(rHead.headers.get('content-length'), String(payload.length));

      const r416 = await fetch(base, { headers: { Range: 'bytes=999-1200' } });
      assert.equal(r416.status, 416);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Stage 30: Entity Wiki reading view de-noises Change Log, [[ref:...]], empty sections & caps newest 5 while keeping full disk file', () => {
  const dshHome = mkTempDir('stage30-wiki-');
  try {
    const wiki = new EntityDossierWiki(dshHome);
    const sources = {
      'ev-101': 'Daily Digest',
      'f-1': 'Notes',
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`o-${i + 1}`, `Task ${i + 1}`])),
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`d-${i + 1}`, `Decision ${i + 1}`])),
    };
    const res = wiki.upsertPage({
      type: 'project',
      slug: 'alpha-launch',
      title: 'Alpha Launch',
      aliases: ['alpha'],
      sources,
      summary: { text: '核心推进项 [[ref:ev-101]]', reason: 'init' },
      facts: [{ text: '事实 1 [[ref:f-1]]' }, { text: '事实 2' }],
      openItems: Array.from({ length: 7 }, (_, i) => ({
        text: `待办 ${i + 1} [[ref:o-${i + 1}]]`,
        status: i === 6 ? 'done' : 'open',
      })),
      decisions: Array.from({ length: 6 }, (_, i) => ({
        text: `决策 ${i + 1} [[ref:d-${i + 1}]]`,
      })),
    }, { now: '2026-12-11T08:00:00.000Z', gitCheckpoint: false });
    assert.ok(res.page?.key);

    const pageFilePath = path.join(wiki.rootDir, 'projects', 'alpha-launch.md');
    const diskMd = fs.readFileSync(pageFilePath, 'utf8');
    assert.match(diskMd, /## Change Log/);
    assert.match(diskMd, /\[\[ref:ev-101\]\]/);
    assert.match(diskMd, /待办 1/);

    const readingMd = renderWikiReadingMarkdown(res.page);
    assert.equal(readingMd.includes('Change Log'), false);
    assert.equal(readingMd.includes('References'), false);
    assert.equal(readingMd.includes('Relations'), false);
    assert.equal(readingMd.includes('[[ref:'), false);
    // Caps newest 5 openItems (3..7) and decisions (2..6)
    assert.equal(readingMd.includes('待办 1'), false);
    assert.match(readingMd, /待办 7/);
    assert.equal(readingMd.includes('决策 1'), false);
    assert.match(readingMd, /决策 6/);

    const pages = wiki.listPages();
    const archive = buildOutputArchive({ wikiPages: pages });
    const wikiOutput = (archive.items || archive).find((item) => item.id?.startsWith('out-wiki-'));
    assert.ok(wikiOutput);
    const detail = findOutputDetail({ outputId: wikiOutput.id, wikiPages: pages });
    assert.ok(detail);
    const serialized = `${JSON.stringify(wikiOutput)}\n${JSON.stringify(detail)}`;
    assert.equal(serialized.includes('Change Log'), false);
    assert.equal(serialized.includes('[[ref:'), false);
  } finally {
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test('Stage 30: Compaction retention directive SSOT & 20s foreground quiet window guard', async () => {
  assert.ok(COMPACTION_RETENTION_REQUIREMENTS.length >= 4);
  const autoDir = buildCompactionRetentionDirective('auto');
  const idleDir = buildCompactionRetentionDirective('idle');
  assert.match(autoDir, /历史对话已压缩/);
  assert.match(idleDir, /周期重锚/);
  for (const reqLine of COMPACTION_RETENTION_REQUIREMENTS) {
    assert.ok(autoDir.includes(reqLine));
    assert.ok(idleDir.includes(reqLine));
  }

  assert.equal(FOREGROUND_QUIET_WINDOW_MS, 20_000);
  const stateDir = mkTempDir('stage30-quiet-');
  const dshHome = mkTempDir('stage30-dsh-');
  const prevDisableLlm = process.env.DOT_MOBILE_DISABLE_LLM;
  process.env.DOT_MOBILE_DISABLE_LLM = '1';
  try {
    const store = new DotBridgeStore({ stateDir, dshHome });
    const rem = store.manageReminder({ action: 'add', text: '测试提醒', timeLabel: '18:00' });
    const pending = await store.stageMcpApproval({
      title: '测试审批',
      summary: '确认动作',
    });
    assert.ok(rem?.snapshot);
    assert.ok(pending?.actionId);

    // Foreground confirm triggers 20s quiet window
    const confirmT0 = Date.now();
    await store.confirmPendingAction({ actionId: pending.actionId, decision: 'cancel' });

    const skippedRes = await store.runProactivePulseTick({ now: new Date(confirmT0 + 5_000) });
    assert.equal(skippedRes.skipped, 'foreground_quiet_window');
    assert.ok(skippedRes.retryAfterMs > 0 && skippedRes.retryAfterMs <= FOREGROUND_QUIET_WINDOW_MS);

    const forcedRes = await store.runProactivePulseTick({ now: new Date(confirmT0 + 5_000), force: true });
    assert.notEqual(forcedRes.skipped, 'foreground_quiet_window');

    const afterWindowRes = await store.runProactivePulseTick({
      now: new Date(confirmT0 + FOREGROUND_QUIET_WINDOW_MS + 1_500),
    });
    assert.notEqual(afterWindowRes.skipped, 'foreground_quiet_window');
  } finally {
    if (prevDisableLlm === undefined) delete process.env.DOT_MOBILE_DISABLE_LLM;
    else process.env.DOT_MOBILE_DISABLE_LLM = prevDisableLlm;
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test('Stage 30: Desktop UI uses simplified Two-Scene Wi-Fi copy and preserves control selectors', () => {
  const museViewsSrc = fs.readFileSync(
    path.resolve('client/muse/muse-views.jsx'),
    'utf8'
  );
  assert.match(museViewsSrc, /同一 Wi-Fi/);
  assert.match(museViewsSrc, /离开 Wi-Fi/);
  assert.match(museViewsSrc, /data-muse-mobile-connection-row/);
  assert.match(museViewsSrc, /data-muse-conn-mobile-pair/);
  assert.equal(museViewsSrc.includes('出门 5G'), false);
});

test('Stage 30: POSIX SIGSTOP/SIGCONT sleep-wake & SIGKILL crash recovery verifier', async () => {
  const result = await runSleepWakeVerification({ freezeMs: 400 });
  assert.equal(result.ok, true);
  assert.ok(result.wakeRecoveryMs <= 3000);
  assert.equal(result.stage5ExitCode, 0);
});
