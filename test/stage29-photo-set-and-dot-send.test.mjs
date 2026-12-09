import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';
import { DotLibraryStore } from '../src/mobile-bridge/lib/library-store.mjs';
import { MAX_INBOX_ATTACHMENTS } from '../src/mobile-bridge/lib/media-inbox.mjs';

const execFileAsync = promisify(execFile);
const DOT_SEND_BIN = fileURLToPath(new URL('../src/mobile-bridge/bin/dot-send.mjs', import.meta.url));
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

test('Stage 29: /api/inbox/push accepts 20 images, dot-send images naturally sorts 1..10 & blocks >20, and library gallery keeps 16 images', async (t) => {
  assert.equal(MAX_INBOX_ATTACHMENTS, 20);
  const stateDir = makeTempDir('dot-s29-state-');
  const dshHome = makeTempDir('dot-s29-dsh-');
  const srcDir = makeTempDir('dot-s29-src-');
  const dir10 = path.join(srcDir, 'M4图鉴十连');
  const dir21 = path.join(srcDir, 'TooMany21');
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.mkdirSync(dir10, { recursive: true });
  fs.mkdirSync(dir21, { recursive: true });
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  for (let i = 1; i <= 10; i += 1) {
    fs.writeFileSync(path.join(dir10, `${i}.png`), TINY_PNG);
  }
  const files20 = [];
  for (let i = 1; i <= 21; i += 1) {
    const p = path.join(dir21, `card-${i}.png`);
    fs.writeFileSync(p, TINY_PNG);
    if (i <= 20) files20.push({ filePath: p, displayName: `card-${i}.png`, kind: 'image' });
  }

  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    modelStep: async () => ({ text: 'ok' }),
    execOverrides: {
      sendWeChatImpl: async () => ({ ok: true }),
      sendApnsImpl: async () => 200,
    },
  });
  const started = await srv.start({ host: '127.0.0.1' });
  t.after(() => srv.stop());
  const token = srv.getConfig().bearerToken;
  const authHeaders = { Authorization: `Bearer ${token}` };

  // 1. POST /api/inbox/push with 20 PNGs -> 200, 20 attachments, 1 message, zero host path leaks
  const push20 = await httpRequest(started.port, 'POST', '/api/inbox/push', {
    headers: authHeaders,
    body: {
      title: '20 张图组测试',
      files: files20,
      urgent: true,
    },
  });
  assert.equal(push20.status, 200);
  assert.equal(push20.json?.ok, true);
  assert.equal(push20.json?.attachments?.length, 20);
  assert.equal(JSON.stringify(push20.json).includes(srcDir), false);

  // 2. dot-send images <dir10> -> natural sort 1.png..10.png, 1 message with 10 attachments
  const bootBefore = await httpRequest(started.port, 'GET', '/api/bootstrap', { headers: authHeaders });
  const msgCountBefore = bootBefore.json.snapshot.messages.length;

  const cliEnv = {
    ...process.env,
    DOT_BRIDGE_STATE_DIR: stateDir,
    DOT_BRIDGE_PORT: String(started.port),
    DOT_BRIDGE_TOKEN: token,
  };
  const res10 = await execFileAsync('node', [DOT_SEND_BIN, 'images', dir10, '--json', '--urgent'], { env: cliEnv });
  const parsed10 = JSON.parse(res10.stdout);
  assert.equal(parsed10.ok, true);
  assert.equal(parsed10.attachments.length, 10);
  assert.deepEqual(
    parsed10.attachments.map((a) => a.displayName),
    ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png', '7.png', '8.png', '9.png', '10.png'],
  );

  const bootAfter = await httpRequest(started.port, 'GET', '/api/bootstrap', { headers: authHeaders });
  assert.equal(bootAfter.json.snapshot.messages.length, msgCountBefore + 1);
  const newestMsg = bootAfter.json.snapshot.messages.at(-1);
  assert.equal(newestMsg.proactiveTitle, 'M4图鉴十连');
  assert.equal(newestMsg.attachments.length, 10);

  // 3. dot-send images with 21 PNGs -> fails loudly without creating a message
  let failedOverCap = false;
  try {
    await execFileAsync('node', [DOT_SEND_BIN, 'images', dir21], { env: cliEnv });
  } catch (err) {
    failedOverCap = true;
    assert.ok(String(err.stderr || err.message).includes('最多支持 20 张'));
  }
  assert.equal(failedOverCap, true);
  const bootAfterOver = await httpRequest(started.port, 'GET', '/api/bootstrap', { headers: authHeaders });
  assert.equal(bootAfterOver.json.snapshot.messages.length, msgCountBefore + 1);

  // 4. dot-send image backward compatibility (caption) vs multi-image ergonomics
  const p1 = path.join(dir10, '1.png');
  const p2 = path.join(dir10, '2.png');
  const compatRes = await execFileAsync('node', [DOT_SEND_BIN, 'image', p1, '这是单图说明', '--dry-run', '--json'], { env: cliEnv });
  const compatJson = JSON.parse(compatRes.stdout);
  assert.equal(compatJson.attachments.length, 1);
  assert.equal(compatJson.attachments[0].displayName, '1.png');

  const multiImgRes = await execFileAsync('node', [DOT_SEND_BIN, 'image', p1, p2, '--dry-run', '--json'], { env: cliEnv });
  const multiImgJson = JSON.parse(multiImgRes.stdout);
  assert.equal(multiImgJson.attachments.length, 2);
  assert.deepEqual(multiImgJson.attachments.map((a) => a.displayName), ['1.png', '2.png']);

  // 5. library-store saveItem keeps 16-image gallery intact (raised from 12 to 20)
  const libStore = new DotLibraryStore({ stateDir });
  const savedGallery = libStore.saveItem({
    attachments: push20.json.attachments.slice(0, 16),
    title: '16 张图集收藏测试',
  });
  assert.equal(savedGallery.ok, true);
  assert.equal(savedGallery.item.kind, 'gallery');
  assert.equal(savedGallery.item.attachments.length, 16);
});
