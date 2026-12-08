import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createDotMobileServer, isAllowedRemoteMobileRoute } from '../src/mobile-bridge/lib/server.mjs';
import { extractTextExcerptFromFile, normalizeLibraryNameKey } from '../src/mobile-bridge/lib/library-store.mjs';
import { ingestLocalAttachment } from '../src/mobile-bridge/lib/media-inbox.mjs';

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

test('Stage 28: filename normalization & HTML text extraction helpers', () => {
  assert.equal(normalizeLibraryNameKey('Pocket Guide (1).html'), 'pocket guide.html');
  assert.equal(normalizeLibraryNameKey('Deck 副本 2.pdf'), 'deck.pdf');

  const tmp = makeTempDir('dot-s28-html-');
  try {
    const htmlFile = path.join(tmp, 'brief.html');
    fs.writeFileSync(
      htmlFile,
      '<!doctype html><html><head><title>星云笔记发布复盘</title><style>body{color:red}</style></head><body><h1>重点指标</h1><p>转化率提升 18%。</p><script>console.log(1)</script></body></html>',
      'utf8',
    );
    const extracted = extractTextExcerptFromFile(htmlFile, 'html', 'text/html');
    assert.equal(extracted.titleHint, '星云笔记发布复盘');
    assert.ok(extracted.summary.includes('转化率提升 18%'));
    assert.equal(extracted.summary.includes('console.log'), false);
    assert.equal(extracted.summary.includes('color:red'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 28: remote route allowlist includes /api/library* and blocks traversal', () => {
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/library'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/library/save'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/library/organize'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/library/lib-123'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/library/lib-123'), true);
  assert.equal(isAllowedRemoteMobileRoute('DELETE', '/api/library/lib-123'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/library/..%2fsecret'), false);
});

test('Stage 28: manual save, gallery aggregation, version stacking, Google isolation, organize & Butler CLI', async () => {
  const stateDir = makeTempDir('dot-s28-srv-');
  const dshHome = makeTempDir('dot-s28-dsh-');
  const assetsDir = makeTempDir('dot-s28-assets-');
  const wsRootParent = makeTempDir('dot-s28-ws-');
  const workspaceDir = path.join(wsRootParent, '星云笔记');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const wsId = `project_${crypto.createHash('sha256').update(workspaceDir).digest('hex').slice(0, 24)}`;
  const storagesDir = path.join(dshHome, 'storages');
  fs.mkdirSync(storagesDir, { recursive: true });
  fs.writeFileSync(
    path.join(storagesDir, 'project_companion_workspace_access.json'),
    JSON.stringify({
      unit: { name: 'project_companion_workspace_access', version: 1 },
      global: null,
      tables: {
        state: {
          profile: {
            version: 1,
            revision: 'workspace-access:1',
            updatedAt: nowIso,
            contextMode: 'full_local',
            grants: [
              { id: wsId, workspaceId: wsId, root: workspaceDir, grantedAt: nowIso },
            ],
          },
        },
      },
    }),
  );

  const htmlV1 = path.join(assetsDir, 'nebula-guide.html');
  const htmlV2 = path.join(assetsDir, 'nebula-guide (1).html');
  fs.writeFileSync(htmlV1, '<html><head><title>星云笔记周报 v1</title></head><body><p>初版整理内容</p></body></html>');
  fs.writeFileSync(htmlV2, '<html><head><title>星云笔记周报 v2</title></head><body><p>最新修订版本，新增交互说明</p></body></html>');

  const img1 = path.join(assetsDir, 'card-1.png');
  const img2 = path.join(assetsDir, 'card-2.png');
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  fs.writeFileSync(img1, pngHeader);
  fs.writeFileSync(img2, Buffer.concat([pngHeader, Buffer.from('extra')]));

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
  const auth = { Authorization: `Bearer ${token}` };

  try {
    // 1. Push v1 HTML via /api/inbox/push
    const push1 = await httpRequest(port, 'POST', '/api/inbox/push', {
      headers: auth,
      body: {
        title: '星云笔记周报',
        text: '星云笔记最新网页预览',
        files: [{ filePath: htmlV1, displayName: 'nebula-guide.html' }],
      },
    });
    assert.equal(push1.status, 200);
    const attV1 = push1.json.attachments[0];
    const msgId1 = push1.json.messageId;

    // Manually save v1 HTML
    const save1 = await httpRequest(port, 'POST', '/api/library/save', {
      headers: auth,
      body: { attachment: attV1, sourceMessageId: msgId1 },
    });
    assert.equal(save1.status, 200);
    assert.equal(save1.json.ok, true);
    assert.equal(save1.json.item.kind, 'html');
    assert.equal(save1.json.item.title, '星云笔记周报 v1');
    assert.equal(save1.json.item.projectTag, '星云笔记');
    assert.equal(save1.json.item.autoOfflineRecommended, true);
    const htmlLibId = save1.json.item.id;

    // Idempotent duplicate save returns alreadySaved=true
    const save1Dup = await httpRequest(port, 'POST', '/api/library/save', {
      headers: auth,
      body: { attachment: attV1, sourceMessageId: msgId1 },
    });
    assert.equal(save1Dup.status, 200);
    assert.equal(save1Dup.json.alreadySaved, true);

    // 2. Push & save v2 HTML with copy suffix -> auto-stacks onto existing item
    const push2 = await httpRequest(port, 'POST', '/api/inbox/push', {
      headers: auth,
      body: {
        title: '星云笔记周报修订',
        files: [{ filePath: htmlV2, displayName: 'nebula-guide (1).html' }],
      },
    });
    const attV2 = push2.json.attachments[0];
    const save2 = await httpRequest(port, 'POST', '/api/library/save', {
      headers: auth,
      body: { attachment: attV2, sourceMessageId: push2.json.messageId },
    });
    assert.equal(save2.status, 200);
    assert.equal(save2.json.stackedVersion, true);
    assert.equal(save2.json.versionCount, 2);
    assert.equal(save2.json.item.id, htmlLibId);
    assert.equal(save2.json.item.primaryAttachment.previewUrl, attV2.previewUrl);
    assert.equal(save2.json.item.versions.length, 1);
    assert.equal(save2.json.item.versions[0].attachment.previewUrl, attV1.previewUrl);

    // 3. Multi-image gallery aggregation
    const pushGallery = await httpRequest(port, 'POST', '/api/inbox/push', {
      headers: auth,
      body: {
        title: '视觉图集',
        files: [
          { filePath: img1, displayName: 'card-1.png' },
          { filePath: img2, displayName: 'card-2.png' },
        ],
      },
    });
    const saveGallery = await httpRequest(port, 'POST', '/api/library/save', {
      headers: auth,
      body: {
        attachments: pushGallery.json.attachments,
        sourceMessageId: pushGallery.json.messageId,
        sourceTitle: '星云笔记图集',
      },
    });
    assert.equal(saveGallery.status, 200);
    assert.equal(saveGallery.json.item.kind, 'gallery');
    assert.equal(saveGallery.json.item.attachments.length, 2);

    // 4. Google isolated message is rejected (403)
    const googleAtt = ingestLocalAttachment({
      stateDir,
      filePath: img1,
      displayName: 'isolated.png',
    });
    const googleDelivery = await srv.store.deliverProactiveOutreach({
      title: '受保护邮件',
      text: '邮件附件',
      privacyScope: 'google_isolated',
      attachments: [googleAtt],
      strongPush: false,
    });
    const saveGoogle = await httpRequest(port, 'POST', '/api/library/save', {
      headers: auth,
      body: { attachment: googleAtt, sourceMessageId: googleDelivery.messageId },
    });
    assert.equal(saveGoogle.status, 403);
    assert.equal(saveGoogle.json.ok, false);

    // 5. Snapshot reflects savedLibraryCount & savedLibraryPreviewUrls
    const boot = await httpRequest(port, 'GET', '/api/bootstrap', { headers: auth });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.snapshot.savedLibraryCount, 2);
    assert.ok(boot.json.snapshot.savedLibraryPreviewUrls.includes(attV1.previewUrl));
    assert.ok(boot.json.snapshot.savedLibraryPreviewUrls.includes(attV2.previewUrl));

    // 6. Manual project override locks projectTag across organize
    const upd = await httpRequest(port, 'POST', `/api/library/${encodeURIComponent(htmlLibId)}`, {
      headers: auth,
      body: { projectTag: '定制专题', pinned: true },
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.item.projectTag, '定制专题');
    assert.equal(upd.json.item.projectLocked, true);
    assert.equal(upd.json.item.pinned, true);

    const org = await httpRequest(port, 'POST', '/api/library/organize', { headers: auth, body: {} });
    assert.equal(org.status, 200);
    assert.equal(org.json.ok, true);

    const afterOrg = await httpRequest(port, 'GET', `/api/library/${encodeURIComponent(htmlLibId)}`, { headers: auth });
    assert.equal(afterOrg.status, 200);
    assert.equal(afterOrg.json.item.projectTag, '定制专题');
    assert.equal('localFilePath' in afterOrg.json.item, false, 'HTTP public response must never expose host path');

    // 7. Butler CLI can list & get localFilePath, plus Nightly Dreaming invokes organize
    const ctlPath = path.resolve(process.cwd(), 'src/mobile-bridge/bin/dot-butler-ctl.mjs');
    const { stdout: ctlGetRaw } = await execFileAsync(process.execPath, [ctlPath, 'library', 'get', '--id', htmlLibId], {
      env: {
        ...process.env,
        DOT_BRIDGE_STATE_DIR: stateDir,
        DOT_BRIDGE_PORT: String(port),
        DOT_BRIDGE_TOKEN: token,
      },
      encoding: 'utf8',
    });
    const ctlGet = JSON.parse(ctlGetRaw);
    assert.equal(ctlGet.ok, true);
    assert.ok(ctlGet.item.localFilePath && fs.existsSync(ctlGet.item.localFilePath));

    const dream = srv.store.dreamProactiveMemory({ force: true, now: new Date('2026-12-08T02:00:00.000Z') });
    assert.equal(dream.ok, true);
    assert.ok(dream.snapshot.savedLibraryCount === 2);

    // 8. Removing library item does NOT delete underlying chat attachment
    const del = await httpRequest(port, 'DELETE', `/api/library/${encodeURIComponent(htmlLibId)}`, { headers: auth });
    assert.equal(del.status, 200);
    const attStillExists = await httpRequest(port, 'GET', attV2.previewUrl, { headers: auth });
    assert.equal(attStillExists.status, 200);
  } finally {
    await srv.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(assetsDir, { recursive: true, force: true });
    fs.rmSync(wsRootParent, { recursive: true, force: true });
  }
});
