import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDotMobileServer, isAllowedRemoteMobileRoute } from '../src/mobile-bridge/lib/server.mjs';
import { normalizeVisibleReplyFingerprint } from '../src/mobile-bridge/lib/dot-store.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Stage 27 P2-1: isAllowedRemoteMobileRoute enforces explicit mobile allowlist & blocks traversal', () => {
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/health'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/bootstrap'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/command'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/chat/stream'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/actions/act-123/confirm'), true);
  assert.equal(isAllowedRemoteMobileRoute('DELETE', '/api/micro-cards/mc-1'), true);
  assert.equal(isAllowedRemoteMobileRoute('HEAD', '/api/attachments/att-1.pdf'), true);

  // Privileged loopback-only routes are never allowlisted for remote access
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/butler/tool'), false);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/mcp/device-call'), false);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/inbox/push'), false);

  // Unknown, wrong-method, or dot-segment traversal paths rejected
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/internal/debug'), false);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/health'), false);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/outputs/..%2fsecret'), false);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/outputs/../secret'), false);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/.env'), false);
});

test('Stage 27 P2-1: server blocks non-allowlisted & loopback-only routes when request carries proxy/tunnel headers', async () => {
  const stateDir = makeTempDir('dot-s27-srv-');
  const dshHome = makeTempDir('dot-s27-dsh-');
  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    modelStep: async () => ({ content: 'ok' }),
  });
  const started = await srv.start({ host: '127.0.0.1' });
  const port = started.port;
  const token = started.config.bearerToken;

  try {
    // Simulated Cloudflare tunnel remote request on allowed route
    const remoteHealth = await httpRequest(port, 'GET', '/api/health', {
      headers: { 'cf-ray': 'test-ray-1', 'cf-connecting-ip': '203.0.113.10' },
    });
    assert.equal(remoteHealth.status, 200);
    assert.equal(remoteHealth.json?.ok, true);

    const remoteBootstrap = await httpRequest(port, 'GET', '/api/bootstrap', {
      headers: {
        Authorization: `Bearer ${token}`,
        'cf-ray': 'test-ray-2',
        'cf-connecting-ip': '203.0.113.10',
      },
    });
    assert.equal(remoteBootstrap.status, 200);
    assert.equal(remoteBootstrap.json?.ok, true);

    // Simulated remote request on non-allowlisted path rejects upfront with 404 before auth check
    const remoteUnknown = await httpRequest(port, 'GET', '/api/internal/debug', {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-forwarded-for': '203.0.113.10',
      },
    });
    assert.equal(remoteUnknown.status, 404);
    assert.equal(remoteUnknown.json?.code, 'route_not_allowed_remote');

    // Simulated remote request on traversal path
    const remoteTraversal = await httpRequest(port, 'GET', '/api/outputs/%2e%2e%2fsecret', {
      headers: {
        Authorization: `Bearer ${token}`,
        'cf-ray': 'test-ray-3',
      },
    });
    assert.equal(remoteTraversal.status, 404);
    assert.equal(remoteTraversal.json?.code, 'route_not_allowed_remote');

    // Privileged loopback-only routes remain 403 over tunnel
    for (const privPath of ['/api/butler/tool', '/api/mcp/device-call', '/api/inbox/push']) {
      const blocked = await httpRequest(port, 'POST', privPath, {
        headers: {
          Authorization: `Bearer ${token}`,
          'cf-ray': 'test-ray-4',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: { tool: 'status' },
      });
      assert.equal(blocked.status, 403, `${privPath} must return 403 for remote request`);
      assert.equal(blocked.json?.code, 'loopback_only');
    }

    // Strict loopback still succeeds on /api/butler/tool
    const localButler = await httpRequest(port, 'POST', '/api/butler/tool', {
      headers: { Authorization: `Bearer ${token}` },
      body: { tool: 'status' },
    });
    assert.equal(localButler.status, 200);
    assert.equal(localButler.json?.ok, true);
  } finally {
    await srv.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

test('Stage 27 P1-3a: same-run duplicate visible reply guard prevents duplicate outreach & same-turn echo', async () => {
  const stateDir = makeTempDir('dot-s27-store-');
  const dshHome = makeTempDir('dot-s27-dsh2-');
  let runHook = null;
  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    dshRunner: async (opts) => {
      if (runHook) await runHook(opts);
      return { ok: true, replyText: '今天 15:00 有产品评审会，已为你备好资料。' };
    },
  });
  const store = srv.store;

  try {
    // 1. Fingerprint normalization trims fullwidth/punctuation noise cleanly
    assert.equal(
      normalizeVisibleReplyFingerprint('  今天 15:00 有会议！  '),
      normalizeVisibleReplyFingerprint('今天 15:00 有会议。'),
    );

    // 2. deliverProactiveOutreach with identical runId deduplicates second delivery
    const now = new Date();
    const first = await store.deliverProactiveOutreach({
      runId: 'wake-run-001',
      title: '日程提醒',
      text: '今天 14:00 的例会改期到明天上午 10:00。',
      strongPush: false,
      now,
    });
    assert.equal(first.ok, true);
    assert.notEqual(first.deduplicated, true);

    const secondSameRun = await store.deliverProactiveOutreach({
      runId: 'wake-run-001',
      title: '日程提醒',
      text: '改了描述也不应该同轮连发两条',
      strongPush: false,
      now,
    });
    assert.equal(secondSameRun.ok, true);
    assert.equal(secondSameRun.deduplicated, true);
    assert.equal(secondSameRun.reason, 'duplicate_visible_in_run');
    assert.equal(secondSameRun.messageId, first.messageId);

    // 3. Same content within 120s without runId deduplicates as duplicate_visible_recent
    const recentDup = await store.deliverProactiveOutreach({
      title: '日程提醒',
      text: '今天 14:00 的例会改期到明天上午 10:00！',
      strongPush: false,
      now: new Date(now.getTime() + 10_000),
    });
    assert.equal(recentDup.ok, true);
    assert.equal(recentDup.deduplicated, true);
    assert.equal(recentDup.reason, 'duplicate_visible_recent');

    // 4. recordChiefWakeResponse preserves first notify and deduplicates second notify
    store.registerChiefWake('wake-dup-test');
    assert.equal(store.recordChiefWakeResponse('wake-dup-test', { action: 'notify', title: '一', text: '首条通知' }), true);
    assert.equal(store.recordChiefWakeResponse('wake-dup-test', { action: 'notify', title: '二', text: '重复通知' }), false);
    const consumed = store.consumeChiefWake('wake-dup-test');
    assert.equal(consumed.title, '一');
    assert.equal(consumed.text, '首条通知');

    // 5. Same-turn butler echo suppression when tool already delivered identical visible text
    const msgCountBefore = store.state.messages.length;
    runHook = async () => {
      await store.deliverProactiveOutreach({
        title: '会议备忘',
        text: '今天 15:00 有产品评审会，已为你备好资料！',
        strongPush: false,
      });
    };
    const res = await store.handleCommand({ text: '帮我看下今天下午的会', source: 'chat_drawer' });
    assert.equal(res.ok, true);
    assert.equal(res.deduplicatedVisibleReply, true);
    const addedAssistants = store.state.messages
      .slice(msgCountBefore)
      .filter((m) => m.role === 'assistant');
    assert.equal(addedAssistants.length, 1, 'must persist only one assistant visible message for the turn');
  } finally {
    await srv.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});
