import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMobileCompanion } from '../src/mobile-companion.js';

test('unified fullBridge parity serves full dot-mobile-bridge routes and MCP CLI version', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-unified-parity-'));
  const stateDir = path.join(rootDir, 'dot-mobile-bridge');
  const dshHome = path.join(rootDir, 'dsh');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });

  const companion = createMobileCompanion({
    fullBridge: true,
    embeddedServer: true,
    autoStart: false,
    allowLoopbackProbe: false,
    host: '127.0.0.1',
    port: 0,
    stateDir,
    dshHome,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });

  t.after(async () => {
    await companion.dispose();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const started = await companion.ensureStarted();
  assert.equal(started.active, true);
  assert.equal(started.mode, 'embedded');
  assert.ok(started.port > 0);

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const pkgVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.app, 'dot-mobile-bridge');
  assert.equal(health.version, pkgVersion);

  const config = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'));
  assert.ok(config.bearerToken);
  const authHeaders = { Authorization: `Bearer ${config.bearerToken}` };

  for (const route of [
    '/api/bootstrap',
    '/api/sessions',
    '/api/device/capabilities',
    '/api/micro-cards',
    '/api/connectors',
    '/api/outputs/archive',
  ]) {
    const res = await fetch(`${baseUrl}${route}`, { headers: authHeaders });
    assert.equal(res.status, 200, `expected 200 for ${route}, got ${res.status}`);
    const payload = await res.json();
    assert.equal(payload.ok, true, `expected ok:true for ${route}`);
  }

  const mergeRes = await fetch(`${baseUrl}/api/solo/merge`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ dryRun: true, memories: [], documents: [], messages: [] }),
  });
  assert.equal(mergeRes.status, 200);
  const mergeJson = await mergeRes.json();
  assert.equal(mergeJson.ok, true);

  // Stage 25 unified parity: streaming file upload + GET roundtrip + memo archival
  const sampleFileBytes = Buffer.from('# Stage 25 Parity\nPublic package upload test\n', 'utf8');
  const uploadRes = await fetch(`${baseUrl}/api/attachments/upload`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'X-File-Name': encodeURIComponent('parity-doc.md'),
      'Content-Type': 'text/markdown',
    },
    body: sampleFileBytes,
  });
  assert.equal(uploadRes.status, 200);
  const uploadJson = await uploadRes.json();
  assert.equal(uploadJson.ok, true);
  assert.equal(uploadJson.attachment.displayName, 'parity-doc.md');

  const getUploaded = await fetch(`${baseUrl}${uploadJson.attachment.previewUrl}`, { headers: authHeaders });
  assert.equal(getUploaded.status, 200);
  assert.deepEqual(Buffer.from(await getUploaded.arrayBuffer()), sampleFileBytes);

  const memoCmdRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: '公开包文件归档测试',
      source: 'share_extension',
      confirmTierC: 'memo',
      attachments: [uploadJson.attachment],
    }),
  });
  assert.equal(memoCmdRes.status, 200);
  const memoCmdJson = await memoCmdRes.json();
  assert.equal(memoCmdJson.ok, true);
  assert.match(memoCmdJson.reply, /parity-doc\.md/);

  // Stage 25.1 unified parity: async=true fast-ack (202) & synchronous validation (400)
  const badAsyncRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: 'bad async attachment',
      source: 'share_extension',
      async: true,
      attachments: [{ kind: 'file', fileName: '../../etc/passwd' }],
    }),
  });
  assert.equal(badAsyncRes.status, 400);

  const beforeBoot = await (await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders })).json();
  const beforeCount = (beforeBoot.snapshot.messages || []).length;
  const asyncCmdRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text: '公开包异步快返测试',
      source: 'share_extension',
      clientRequestId: 'parity-async-202',
      async: true,
      attachments: [uploadJson.attachment],
    }),
  });
  assert.equal(asyncCmdRes.status, 202);
  const asyncCmdJson = await asyncCmdRes.json();
  assert.equal(asyncCmdJson.ok, true);
  assert.equal(asyncCmdJson.accepted, true);
  assert.equal(asyncCmdJson.queued, true);

  // Wait for background turn to settle before t.after cleans temp stateDir
  for (let i = 0; i < 40; i += 1) {
    const snapBoot = await (await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders })).json();
    if ((snapBoot.snapshot.messages || []).length >= beforeCount + 2) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // Stage 25.2 unified parity: /api/reminders add -> update -> remove -> undo -> toggle -> undo
  const postRem = async (route, body) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const remAdded = await postRem('/api/reminders', { action: 'add', text: '公开包编辑测试', timeLabel: '随时', sourceLabel: '随记' });
  const remId = remAdded.reminder.id;
  const remUpdated = await postRem('/api/reminders', { action: 'update', id: remId, text: '公开包改后测试', timeLabel: '今天' });
  assert.equal(remUpdated.reminder.text, '公开包改后测试');
  const remRemoved = await postRem('/api/reminders', { action: 'remove', id: remId, reason: 'user_dropped' });
  assert.equal(remRemoved.snapshot.reminders.some((r) => r.id === remId), false);
  const remUndoneDrop = await postRem('/api/undo', { undoToken: remRemoved.undoToken });
  assert.equal(remUndoneDrop.snapshot.reminders.some((r) => r.id === remId && r.text === '公开包改后测试'), true);
  const remToggled = await postRem('/api/reminders', { action: 'toggle', id: remId });
  assert.equal(remToggled.reminder.done, true);
  await postRem('/api/undo', { undoToken: remToggled.undoToken });

  const cliVersion = execFileSync(
    process.execPath,
    [path.resolve('src/mobile-bridge/bin/dot-iphone-mcp.mjs'), '--version'],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(cliVersion, `dot-iphone-mcp/${pkgVersion}`);
});
