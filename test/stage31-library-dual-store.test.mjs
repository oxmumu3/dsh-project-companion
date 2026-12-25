import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = fs.existsSync(path.join(THIS_DIR, '../src/mobile-bridge/lib/server.mjs'))
  ? path.resolve(THIS_DIR, '../src/mobile-bridge')
  : path.resolve(THIS_DIR, '..');
const DOT_SEND_BIN = path.join(BRIDGE_ROOT, 'bin/dot-send.mjs');
const SERVER_MOD_PATH = path.join(BRIDGE_ROOT, 'lib/server.mjs');

const { AUTO_OFFLINE_MAX_BYTES } = await import(pathToFileURL(path.join(BRIDGE_ROOT, 'lib/library-store.mjs')).href);
const { ingestLocalAttachment } = await import(pathToFileURL(path.join(BRIDGE_ROOT, 'lib/media-inbox.mjs')).href);
const { signPeerRequest } = await import(pathToFileURL(path.join(BRIDGE_ROOT, 'lib/peer-mesh.mjs')).href);
const { createDotMobileServer } = await import(pathToFileURL(SERVER_MOD_PATH).href);

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitFor(predicate, { timeoutMs = 10_000, intervalMs = 60, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

/**
 * Spawns a real child Node process running `createDotMobileServer` so we can
 * test true OS-level `SIGKILL` (`kill -9`) failover without any shutdown hook!
 */
function spawnRealBridgeSubprocess({ stateDir, dshHome, deviceName = 'Primary-MBP' }) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true, mode: 0o700 });
  const cfgPath = path.join(stateDir, 'config.json');
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        port: 0,
        bearerToken: crypto.randomBytes(32).toString('hex'),
        pairingPin: '654321',
        pinExpiresAt: Date.now() + 900_000,
        deviceName,
      }, null, 2) + '\n',
      { mode: 0o600 },
    );
  }

  const inlineScript = `
    import { createDotMobileServer } from ${JSON.stringify(SERVER_MOD_PATH)};
    const srv = createDotMobileServer({
      stateDir: process.env.TEST_STATE_DIR,
      dshHome: process.env.TEST_DSH_HOME,
      port: 0,
      enableBonjour: false,
      enableTunnel: false,
      enableRendezvous: false,
      enableNotifications: false,
      peerOptions: {
        pushDebounceMs: 35,
        syncIntervalMs: 400,
        leaseTtlMs: 30000,
      },
      modelStep: async ({ messages }) => ({
        role: 'assistant',
        content: 'PrimarySubproc:' + String(messages.at(-1)?.content || '').slice(0, 40),
      }),
    });
    const started = await srv.start({ host: '127.0.0.1' });
    process.stdout.write('READY_JSON:' + JSON.stringify({
      port: started.port,
      bearerToken: started.config.bearerToken,
    }) + '\\n');
    process.on('SIGTERM', async () => {
      await srv.stop();
      process.exit(0);
    });
  `;

  const child = spawn(process.execPath, ['--input-type=module', '-e', inlineScript], {
    env: {
      ...process.env,
      TEST_STATE_DIR: stateDir,
      TEST_DSH_HOME: dshHome,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`Primary subprocess failed to start within 10s. stderr=${stderr}`));
    }, 10_000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const line = stdout.split('\n').find((l) => l.startsWith('READY_JSON:'));
      if (line) {
        clearTimeout(timer);
        const parsed = JSON.parse(line.slice('READY_JSON:'.length));
        resolve({
          child,
          port: parsed.port,
          baseUrl: `http://127.0.0.1:${parsed.port}`,
          token: parsed.bearerToken,
          getStderr: () => stderr,
          async killSigkill() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            await new Promise((done) => {
              child.once('exit', () => done());
              child.kill('SIGKILL');
            });
          },
          async stopGracefully() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            await new Promise((done) => {
              const killTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch {}
                done();
              }, 3_000);
              child.once('exit', () => {
                clearTimeout(killTimer);
                done();
              });
              child.kill('SIGTERM');
            });
          },
        });
      }
    });

    child.once('exit', (code, sig) => {
      if (!stdout.includes('READY_JSON:')) {
        clearTimeout(timer);
        reject(new Error(`Primary subprocess exited early (${code}/${sig}): ${stderr}`));
      }
    });
  });
}

test('Stage 31.4 (1 & 2): 100% Full-Index Library (>60d items) + Full Output Archive + Tiered Binary Mirror + Online 206 Proxy + 30d Unstarred >20MB GC + SIGKILL Survival', async (t) => {
  const root = makeTempDir('dot-s31-lib-dual-');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const fixturesDir = path.join(root, 'fixtures');

  for (const dir of [mbpState, path.join(mbpDsh, 'storages'), miniState, path.join(miniDsh, 'storages'), fixturesDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // Create real binary assets:
  //  - 95-day-old PDF (interview prep doc <= 20 MB)
  //  - 75-day-old HTML interactive prototype (<= 20 MB)
  //  - 65-day-old PNG image + 34 extra historical starred items (37 total library items -> proves ZERO 20/30 truncation!)
  //  - 80-day-old STARRED 21 MB video (`<= MAX_UPLOAD_ATTACHMENT_BYTES` -> MUST replicate & NEVER be pruned by GC!)
  //  - 45-day-old UNSTARRED 21 MB video (`> 20 MB` and `> 30d` -> MUST NOT auto-replicate, streams 200/206 while Primary online, returns `peer_attachment_offline` after Primary SIGKILL!)
  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Title (95d Interview Architecture Notes) >>\nendobj\n%%EOF\n', 'utf8');
  const htmlBytes = Buffer.from('<!doctype html><html><head><title>75天前交互原型归档</title></head><body><h1>双机热备原型</h1><p>离线零缩水验证</p></body></html>', 'utf8');
  const starredLargeVideoSize = AUTO_OFFLINE_MAX_BYTES + 512 * 1024; // ~20.5 MiB (> 20 MB, <= 50 MB)
  const unstarredLargeVideoSize = AUTO_OFFLINE_MAX_BYTES + 768 * 1024; // ~20.75 MiB (> 20 MB)

  const pdfPath = path.join(fixturesDir, 'interview-arch-95d.pdf');
  const htmlPath = path.join(fixturesDir, 'prototype-75d.html');
  const imgPath = path.join(fixturesDir, 'diagram-65d.png');
  const starredVideoPath = path.join(fixturesDir, 'starred-keynote-80d.mp4');
  const unstarredVideoPath = path.join(fixturesDir, 'unstarred-raw-capture-45d.mp4');

  fs.writeFileSync(pdfPath, pdfBytes);
  fs.writeFileSync(htmlPath, htmlBytes);
  fs.writeFileSync(imgPath, TINY_PNG);

  const starredVideoBuf = Buffer.alloc(starredLargeVideoSize, 0x41);
  Buffer.from('MP4_STARRED_HEADER_80D').copy(starredVideoBuf, 0);
  Buffer.from('MP4_STARRED_TAIL_END').copy(starredVideoBuf, starredLargeVideoSize - 20);
  fs.writeFileSync(starredVideoPath, starredVideoBuf);

  const unstarredVideoBuf = Buffer.alloc(unstarredLargeVideoSize, 0x5a);
  Buffer.from('MP4_UNSTARRED_RANGE_SLICE_PROOF_0123456789').copy(unstarredVideoBuf, 128);
  fs.writeFileSync(unstarredVideoPath, unstarredVideoBuf);

  // Pre-seed Primary MBP's state before starting Primary subprocess (including >60d timestamps and 35 soloDocuments/outputs)
  {
    const seedSrv = createDotMobileServer({
      stateDir: mbpState,
      dshHome: mbpDsh,
      port: 0,
      enableBonjour: false,
      enableTunnel: false,
      enableRendezvous: false,
      enableNotifications: false,
    });

    const nowMs = Date.now();
    const isoDaysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();

    const attPdf = ingestLocalAttachment({ stateDir: mbpState, filePath: pdfPath, displayName: 'interview-arch-95d.pdf', kind: 'pdf' });
    const attHtml = ingestLocalAttachment({ stateDir: mbpState, filePath: htmlPath, displayName: 'prototype-75d.html', kind: 'html' });
    const attImg = ingestLocalAttachment({ stateDir: mbpState, filePath: imgPath, displayName: 'diagram-65d.png', kind: 'image' });
    const attStarredVid = ingestLocalAttachment({ stateDir: mbpState, filePath: starredVideoPath, displayName: 'starred-keynote-80d.mp4', kind: 'video' });
    const attUnstarredVid = ingestLocalAttachment({ stateDir: mbpState, filePath: unstarredVideoPath, displayName: 'unstarred-raw-capture-45d.mp4', kind: 'video' });

    // Backdate sidecar `.meta.json` & mtime for historical realism (>60d / 45d)
    const backdateAttachment = (att, daysAgo) => {
      const p = path.join(mbpState, 'attachments', att.fileName);
      const mp = `${p}.meta.json`;
      const ts = new Date(nowMs - daysAgo * 86_400_000);
      const meta = JSON.parse(fs.readFileSync(mp, 'utf8'));
      meta.createdAt = ts.toISOString();
      fs.writeFileSync(mp, JSON.stringify(meta, null, 2), { mode: 0o600 });
      fs.utimesSync(p, ts, ts);
    };
    backdateAttachment(attPdf, 95);
    backdateAttachment(attHtml, 75);
    backdateAttachment(attImg, 65);
    backdateAttachment(attStarredVid, 80);
    backdateAttachment(attUnstarredVid, 45);

    const savedPdf = seedSrv.store.saveToLibrary({
      attachment: attPdf,
      title: '95天前面试架构深拆 PDF',
      projectTag: '面试专题',
      tags: ['架构', 'PDF'],
    });
    const savedHtml = seedSrv.store.saveToLibrary({
      attachment: attHtml,
      projectTag: '产品原型',
      tags: ['HTML', '原型'],
    });
    const savedImg = seedSrv.store.saveToLibrary({
      attachment: attImg,
      title: '65天前系统拓扑图',
      projectTag: '面试专题',
    });
    const savedVid = seedSrv.store.saveToLibrary({
      attachment: attStarredVid,
      title: '80天前已收藏发布会母带',
      projectTag: '视频母带',
    });
    assert.equal(savedPdf.ok && savedHtml.ok && savedImg.ok && savedVid.ok, true);

    // Seed 32 more >60d historical items -> 36 total items in libraryStore!
    for (let i = 1; i <= 32; i += 1) {
      const extraFile = path.join(fixturesDir, `archive-note-${i}.md`);
      fs.writeFileSync(extraFile, `# 历史资料 ${i}\n沉淀于 ${60 + i} 天前。\n`, 'utf8');
      const extraAtt = ingestLocalAttachment({ stateDir: mbpState, filePath: extraFile, displayName: `archive-note-${i}.md` });
      backdateAttachment(extraAtt, 60 + i);
      const savedExtra = seedSrv.store.saveToLibrary({
        attachment: extraAtt,
        title: `历史收藏资料 #${i}`,
        projectTag: i % 2 === 0 ? '面试专题' : '长期档案',
      });
      assert.equal(savedExtra.ok, true);
    }

    // Backdate savedAt/updatedAt inside `library-index.json` to >60 days ago
    const libIndexPath = path.join(mbpState, 'library-index.json');
    const libIndexJson = JSON.parse(fs.readFileSync(libIndexPath, 'utf8'));
    for (let idx = 0; idx < libIndexJson.items.length; idx += 1) {
      const oldIso = isoDaysAgo(62 + idx);
      libIndexJson.items[idx].savedAt = oldIso;
      libIndexJson.items[idx].updatedAt = oldIso;
    }
    fs.writeFileSync(libIndexPath, JSON.stringify(libIndexJson, null, 2) + '\n', { mode: 0o600 });

    // Record the 45-day-old unstarred >20MB video in Primary's chat/inbox messages
    await seedSrv.store.deliverProactiveOutreach({
      id: 'msg-unstarred-video-45d',
      title: '45天前原始录屏大视频',
      text: '未收藏的 >20MB 历史录屏，仅保存在随身电脑。',
      attachments: [attUnstarredVid],
      strongPush: false,
      now: new Date(isoDaysAgo(45)),
    });

    // Seed 35 portable soloDocuments -> proves GET /api/outputs/archive never truncates to 20/30!
    seedSrv.store.state.soloDocuments = [];
    for (let i = 1; i <= 35; i += 1) {
      seedSrv.store.state.soloDocuments.push({
        id: `solo-arch-${String(i).padStart(2, '0')}`,
        title: `长期交付成稿 #${i}`,
        summary: `第 ${i} 篇完整 Markdown 成稿摘要`,
        workspaceTitle: '架构专栏',
        markdown: `# 长期交付成稿 #${i}\n\n完整无截断正文内容段落 ${i}。`,
        createdAt: isoDaysAgo(30 + i),
        updatedAt: isoDaysAgo(30 + i),
      });
    }
    fs.writeFileSync(path.join(mbpState, 'state.json'), JSON.stringify(seedSrv.store.state, null, 2) + '\n', { mode: 0o600 });
    await seedSrv.stop();
  }

  // Launch Primary MBP as a real OS subprocess + Standby Mac Mini in-process
  let mbpProc = await spawnRealBridgeSubprocess({ stateDir: mbpState, dshHome: mbpDsh, deviceName: 'MacBook Pro' });
  const miniSrv = createDotMobileServer({
    stateDir: miniState,
    dshHome: miniDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    peerOptions: {
      pushDebounceMs: 35,
      syncIntervalMs: 400,
      leaseTtlMs: 30_000,
    },
  });
  const miniStarted = await miniSrv.start({ host: '127.0.0.1' });

  t.after(async () => {
    try { await miniSrv.stop(); } catch {}
    try { await mbpProc?.stopGracefully(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mbpAuth = { Authorization: `Bearer ${mbpProc.token}`, 'Content-Type': 'application/json' };
  const miniBase = `http://127.0.0.1:${miniStarted.port}`;
  const miniAuth = { Authorization: `Bearer ${miniStarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  // Inspect Primary MBP's ground-truth library & outputs before pairing
  const mbpLibBefore = await (await fetch(`${mbpProc.baseUrl}/api/library`, { headers: mbpAuth })).json();
  assert.equal(mbpLibBefore.totalCount, 36);
  assert.equal(mbpLibBefore.items.length, 36);

  const mbpOutputsBefore = await (await fetch(`${mbpProc.baseUrl}/api/outputs/archive`, { headers: mbpAuth })).json();
  assert.ok(mbpOutputsBefore.totalCount >= 35);

  const mbpBootBefore = await (await fetch(`${mbpProc.baseUrl}/api/bootstrap`, { headers: mbpAuth })).json();
  const unstarredMsgOnMbp = mbpBootBefore.snapshot.messages.find((m) => m.id === 'msg-unstarred-video-45d');
  assert.ok(unstarredMsgOnMbp?.attachments?.[0]?.previewUrl);
  const unstarredVideoUrl = unstarredMsgOnMbp.attachments[0].previewUrl;
  const unstarredVideoFileName = path.basename(unstarredVideoUrl);

  // Pair Standby Mac Mini <-> Primary MBP
  const pinRes = await (await fetch(`${mbpProc.baseUrl}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ baseUrl: mbpProc.baseUrl, pin: pinRes.pin, label: '随身 MacBook Pro' }),
  })).json();
  assert.equal(pairRes.ok, true);

  // 1. Verify 100% Full Library Index (all 36 items, >60d old, all collections, identical /api/attachments/<id> URLs) mirrored to Standby!
  const miniLibOnline = await (await fetch(`${miniBase}/api/library`, { headers: miniAuth })).json();
  assert.equal(miniLibOnline.totalCount, 36, 'Standby library totalCount MUST match 100% of Primary (36 items)');
  assert.equal(miniLibOnline.items.length, 36, 'Standby library items MUST NOT shrink or truncate');
  assert.deepEqual(
    miniLibOnline.items.map((i) => i.primaryAttachment.previewUrl).sort(),
    mbpLibBefore.items.map((i) => i.primaryAttachment.previewUrl).sort(),
    'Every library item MUST preserve exact identical /api/attachments/<id> previewUrl across Primary and Standby',
  );
  assert.deepEqual(
    miniLibOnline.collections.map((c) => `${c.name}:${c.count}`).sort(),
    mbpLibBefore.collections.map((c) => `${c.name}:${c.count}`).sort(),
  );

  // Verify unstarred >20MB >30d video was NOT auto-copied onto Standby's local disk, while starred items WERE copied!
  assert.equal(
    fs.existsSync(path.join(miniState, 'attachments', unstarredVideoFileName)),
    false,
    'Unstarred >20MB >30d video must NOT auto-replicate to Standby disk',
  );

  const pdfItem = miniLibOnline.items.find((i) => i.kind === 'pdf');
  const htmlItem = miniLibOnline.items.find((i) => i.kind === 'html');
  const imgItem = miniLibOnline.items.find((i) => i.kind === 'image');
  const starredVidItem = miniLibOnline.items.find((i) => i.kind === 'video');
  assert.ok(pdfItem && htmlItem && imgItem && starredVidItem);

  await waitFor(() => (
    fs.existsSync(path.join(miniState, 'attachments', path.basename(pdfItem.primaryAttachment.previewUrl)))
    && fs.existsSync(path.join(miniState, 'attachments', path.basename(htmlItem.primaryAttachment.previewUrl)))
    && fs.existsSync(path.join(miniState, 'attachments', path.basename(imgItem.primaryAttachment.previewUrl)))
    && fs.existsSync(path.join(miniState, 'attachments', path.basename(starredVidItem.primaryAttachment.previewUrl)))
  ), { label: 'Eligible binaries replicated to Standby disk' });

  // 2. While Primary is ONLINE: verify transparent streaming fallback (`HEAD`, `200`, `206 Range`) on Standby for the unstarred >20MB video living only on Primary!
  const headOnline = await fetch(`${miniBase}${unstarredVideoUrl}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${miniStarted.config.bearerToken}` },
  });
  assert.equal(headOnline.status, 200);
  assert.equal(headOnline.headers.get('accept-ranges'), 'bytes');
  assert.equal(Number(headOnline.headers.get('content-length')), unstarredLargeVideoSize);

  const rangeProofStr = 'MP4_UNSTARRED_RANGE_SLICE_PROOF_0123456789';
  const rangeEnd = 128 + Buffer.byteLength(rangeProofStr, 'utf8') - 1;
  const rangeOnline = await fetch(`${miniBase}${unstarredVideoUrl}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${miniStarted.config.bearerToken}`,
      Range: `bytes=128-${rangeEnd}`,
    },
  });
  assert.equal(rangeOnline.status, 206);
  assert.equal(rangeOnline.headers.get('content-range'), `bytes 128-${rangeEnd}/${unstarredLargeVideoSize}`);
  const rangeSliceText = Buffer.from(await rangeOnline.arrayBuffer()).toString('utf8');
  assert.equal(rangeSliceText, rangeProofStr);

  const fullOnline = await fetch(`${miniBase}${unstarredVideoUrl}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${miniStarted.config.bearerToken}` },
  });
  assert.equal(fullOnline.status, 200);
  assert.equal((await fullOnline.arrayBuffer()).byteLength, unstarredLargeVideoSize);

  // Also test Standby's 30-day Rolling GC directly on a locally present unstarred >20MB >30d video vs starred >20MB >30d video:
  const gcCandidateAtt = ingestLocalAttachment({
    stateDir: miniState,
    filePath: unstarredVideoPath,
    displayName: 'dual-pushed-old-unstarred-40d.mp4',
    kind: 'video',
  });
  const old40d = new Date(Date.now() - 40 * 86_400_000);
  const gcCandidateBin = path.join(miniState, 'attachments', gcCandidateAtt.fileName);
  const gcCandidateMeta = `${gcCandidateBin}.meta.json`;
  const parsedGcMeta = JSON.parse(fs.readFileSync(gcCandidateMeta, 'utf8'));
  parsedGcMeta.createdAt = old40d.toISOString();
  fs.writeFileSync(gcCandidateMeta, JSON.stringify(parsedGcMeta, null, 2), { mode: 0o600 });
  fs.utimesSync(gcCandidateBin, old40d, old40d);
  await miniSrv.store.deliverProactiveOutreach({
    id: 'msg-gc-candidate-40d',
    title: '40天前双推未收藏大视频',
    text: '40天前未收藏大视频记录',
    attachments: [gcCandidateAtt],
    strongPush: false,
    now: old40d,
  });

  const gcResult = miniSrv.store.pruneStandbyLargeUnstarredAttachments({ now: new Date() });
  assert.equal(gcResult.ok, true);
  assert.equal(gcResult.prunedFiles.includes(gcCandidateAtt.fileName), true, 'Unstarred >20MB >30d binary MUST be pruned');
  assert.equal(fs.existsSync(gcCandidateBin), false, 'Pruned binary removed from Standby disk');
  assert.equal(fs.existsSync(gcCandidateMeta), true, 'Sidecar meta preserved so catalog/offline hint never loses knowledge');
  assert.equal(
    fs.existsSync(path.join(miniState, 'attachments', path.basename(starredVidItem.primaryAttachment.previewUrl))),
    true,
    'Starred >20MB 80d video MUST NEVER be pruned by 30d GC!',
  );
  assert.equal(
    fs.existsSync(path.join(miniState, 'attachments', path.basename(pdfItem.primaryAttachment.previewUrl))),
    true,
    '<=20MB 95d PDF MUST NEVER be pruned by 30d GC!',
  );

  // 3. Abrupt `SIGKILL` (`kill -9`) of Primary MBP!
  await mbpProc.killSigkill();
  mbpProc = null;

  // Verify Standby's `GET /api/library` and `GET /api/outputs/archive` NEVER shrink after Primary SIGKILL!
  const miniLibOffline = await (await fetch(`${miniBase}/api/library`, { headers: miniAuth })).json();
  assert.equal(miniLibOffline.totalCount, 36);
  assert.equal(miniLibOffline.items.length, 36);

  const miniOutputsOffline = await (await fetch(`${miniBase}/api/outputs/archive`, { headers: miniAuth })).json();
  assert.ok(miniOutputsOffline.totalCount >= 35, `Expected >=35 outputs on Standby after SIGKILL, got ${miniOutputsOffline.totalCount}`);
  const sampleSoloOut = miniOutputsOffline.items.find((o) => o.id === 'out-solo-solo-arch-35');
  assert.ok(sampleSoloOut, 'Oldest soloDocument #35 must remain in /api/outputs/archive without truncation');
  const sampleSoloDetail = await (await fetch(`${miniBase}/api/outputs/${encodeURIComponent(sampleSoloOut.id)}`, { headers: miniAuth })).json();
  assert.equal(sampleSoloDetail.ok, true);
  assert.match(sampleSoloDetail.item.markdown, /完整无截断正文内容段落 35/);

  // Verify all starred binaries (95d PDF, 75d HTML, 65d PNG, AND 80d starred 20.5MB video!) remain `200 OK` byte-identical on Standby after Primary SIGKILL!
  for (const [item, expectedBytes] of [
    [pdfItem, pdfBytes],
    [htmlItem, htmlBytes],
    [imgItem, TINY_PNG],
    [starredVidItem, starredVideoBuf],
  ]) {
    const dlRes = await fetch(`${miniBase}${item.primaryAttachment.previewUrl}`, {
      headers: { Authorization: `Bearer ${miniStarted.config.bearerToken}` },
    });
    assert.equal(dlRes.status, 200, `Expected 200 OK after Primary SIGKILL for ${item.title}`);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(sha256Buffer(dlBuf), sha256Buffer(expectedBytes), `SHA-256 mismatch for ${item.title}`);
  }

  // Verify unstarred >20MB >30d video remains visible in Standby's message catalog, and tapping `/api/attachments/:id` returns clean 404 `peer_attachment_offline`!
  const miniBootOffline = await (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json();
  assert.equal(
    miniBootOffline.snapshot.messages.some((m) => m.id === 'msg-unstarred-video-45d' && m.attachments?.[0]?.previewUrl === unstarredVideoUrl),
    true,
    'Unstarred >20MB historical video message MUST remain visible in catalog after Primary SIGKILL',
  );
  assert.equal(
    miniBootOffline.snapshot.messages.some((m) => m.id === 'msg-gc-candidate-40d'),
    true,
    'GC-pruned unstarred >20MB video message MUST remain visible in catalog',
  );

  for (const offlineVidUrl of [unstarredVideoUrl, gcCandidateAtt.previewUrl]) {
    const tapOffline = await fetch(`${miniBase}${offlineVidUrl}`, {
      headers: { Authorization: `Bearer ${miniStarted.config.bearerToken}` },
    });
    assert.equal(tapOffline.status, 404);
    const tapJson = await tapOffline.json();
    assert.deepEqual(tapJson, {
      ok: false,
      code: 'peer_attachment_offline',
      error: '原大视频存于随身电脑，待其上线后可播放',
    });
  }
});

test('Stage 31.4 (3): Bidirectional standbyDelta Library Merge-Back (save + binary pull, pin/tag update, and delete tombstone without resurrection)', async (t) => {
  const root = makeTempDir('dot-s31-lib-mergeback-');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const assetsDir = path.join(root, 'assets');
  for (const dir of [mbpState, path.join(mbpDsh, 'storages'), miniState, path.join(miniDsh, 'storages'), assetsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const docA = path.join(assetsDir, 'keep-and-pin.pdf');
  const docB = path.join(assetsDir, 'to-be-deleted-on-standby.pdf');
  const docC = path.join(assetsDir, 'created-on-standby-while-offline.html');
  fs.writeFileSync(docA, '%PDF-1.7 keep-and-pin\n');
  fs.writeFileSync(docB, '%PDF-1.7 delete-me\n');
  fs.writeFileSync(docC, '<!doctype html><html><head><title>热备离线期间新增收藏原型</title></head><body><p>离线新增</p></body></html>');

  let mbpProc = await spawnRealBridgeSubprocess({ stateDir: mbpState, dshHome: mbpDsh, deviceName: 'MacBook Pro' });
  const miniSrv = createDotMobileServer({
    stateDir: miniState,
    dshHome: miniDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    peerOptions: {
      pushDebounceMs: 30,
      syncIntervalMs: 300,
    },
  });
  const miniStarted = await miniSrv.start({ host: '127.0.0.1' });

  t.after(async () => {
    try { await miniSrv.stop(); } catch {}
    try { await mbpProc?.stopGracefully(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  let mbpAuth = { Authorization: `Bearer ${mbpProc.token}`, 'Content-Type': 'application/json' };
  const miniBase = `http://127.0.0.1:${miniStarted.port}`;
  const miniAuth = { Authorization: `Bearer ${miniStarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  // Seed 2 items on Primary MBP via /api/inbox/push + /api/library/save
  const pushA = await (await fetch(`${mbpProc.baseUrl}/api/inbox/push`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ title: '文档 A', files: [{ filePath: docA, displayName: 'keep-and-pin.pdf' }] }),
  })).json();
  const saveA = await (await fetch(`${mbpProc.baseUrl}/api/library/save`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ attachment: pushA.attachments[0], title: '文档 A 初版', projectTag: '未归类' }),
  })).json();
  const libIdA = saveA.item.id;

  const pushB = await (await fetch(`${mbpProc.baseUrl}/api/inbox/push`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ title: '文档 B', files: [{ filePath: docB, displayName: 'to-be-deleted-on-standby.pdf' }] }),
  })).json();
  const saveB = await (await fetch(`${mbpProc.baseUrl}/api/library/save`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ attachment: pushB.attachments[0], title: '待删旧文档 B', projectTag: '临时资料' }),
  })).json();
  const libIdB = saveB.item.id;

  // Pair Standby <-> Primary
  const pinRes = await (await fetch(`${mbpProc.baseUrl}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ baseUrl: mbpProc.baseUrl, pin: pinRes.pin, label: '随身 MacBook Pro' }),
  })).json();
  assert.equal(pairRes.ok, true);

  // Abruptly SIGKILL Primary MBP!
  const oldMbpPort = mbpProc.port;
  await mbpProc.killSigkill();
  mbpProc = null;

  // Perform all 3 library mutations on Standby Mac Mini while Primary MBP is offline:
  // (a) Update/pin/retag item A
  const updA = await (await fetch(`${miniBase}/api/library/${encodeURIComponent(libIdA)}`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({
      title: '文档 A（热备机已置顶精修）',
      pinned: true,
      projectTag: '核心架构',
      tags: ['置顶', '必看'],
    }),
  })).json();
  assert.equal(updA.ok, true);
  assert.equal(updA.item.pinned, true);

  // (b) Delete item B on Standby (creates tombstone!)
  const delB = await (await fetch(`${miniBase}/api/library/${encodeURIComponent(libIdB)}`, {
    method: 'DELETE',
    headers: miniAuth,
  })).json();
  assert.equal(delB.ok, true);

  // (c) Push & save a brand-new HTML item C on Standby while Primary is asleep
  const pushC = await (await fetch(`${miniBase}/api/inbox/push`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ title: '热备新增原型', files: [{ filePath: docC, displayName: 'created-on-standby-while-offline.html' }] }),
  })).json();
  const saveC = await (await fetch(`${miniBase}/api/library/save`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ attachment: pushC.attachments[0], projectTag: '核心架构', tags: ['离线新增'] }),
  })).json();
  assert.equal(saveC.ok, true);
  const libIdC = saveC.item.id;
  const attUrlC = saveC.item.primaryAttachment.previewUrl;

  // Wake Primary MBP on a brand-new ephemeral port!
  mbpProc = await spawnRealBridgeSubprocess({ stateDir: mbpState, dshHome: mbpDsh, deviceName: 'MacBook Pro' });
  assert.notEqual(mbpProc.port, oldMbpPort);
  mbpAuth = { Authorization: `Bearer ${mbpProc.token}`, 'Content-Type': 'application/json' };

  // Wait for Primary MBP to pull & merge `standbyDelta` (and binary C!) from Standby
  const mergedMbpLib = await waitFor(async () => {
    const lib = await (await fetch(`${mbpProc.baseUrl}/api/library`, { headers: mbpAuth })).json();
    const hasC = lib.items?.some((i) => i.id === libIdC);
    const goneB = !lib.items?.some((i) => i.id === libIdB);
    const updatedA = lib.items?.find((i) => i.id === libIdA);
    if (hasC && goneB && updatedA?.pinned === true && updatedA?.projectTag === '核心架构') {
      return lib;
    }
    return null;
  }, { timeoutMs: 8_000, label: 'Standby library delta merged back into woken Primary MBP' });

  assert.equal(mergedMbpLib.totalCount, 2);
  const itemAOnMbp = mergedMbpLib.items.find((i) => i.id === libIdA);
  assert.equal(itemAOnMbp.title, '文档 A（热备机已置顶精修）');
  assert.deepEqual(itemAOnMbp.tags, ['置顶', '必看']);
  assert.equal(mergedMbpLib.items.some((i) => i.id === libIdB), false, 'Deleted item B MUST NOT resurrect on Primary');

  // Verify item C's binary attachment was ALSO pulled onto woken Primary MBP with the exact same `/api/attachments/<id>` URL!
  const dlCFromMbp = await fetch(`${mbpProc.baseUrl}${attUrlC}`, {
    headers: { Authorization: `Bearer ${mbpProc.token}` },
  });
  assert.equal(dlCFromMbp.status, 200);
  assert.match(await dlCFromMbp.text(), /热备离线期间新增收藏原型/);

  // Wait one full outbound sync cycle from Primary -> Standby to ensure item B NEVER resurrects on Standby either, and count stays idempotent (=2)
  await new Promise((r) => setTimeout(r, 550));
  const miniLibAfterWake = await (await fetch(`${miniBase}/api/library`, { headers: miniAuth })).json();
  assert.equal(miniLibAfterWake.totalCount, 2);
  assert.equal(miniLibAfterWake.items.some((i) => i.id === libIdB), false, 'Deleted item B MUST NOT resurrect on Standby after Primary push');
});

test('Stage 31.4 (4): dot-send Automatic Best-Effort Dual-Push when paired, non-fatal warning when Standby offline, and zero extra requests on Single-Mac', async (t) => {
  const root = makeTempDir('dot-s31-dotsend-dual-');
  const singleState = path.join(root, 'single-state');
  const singleDsh = path.join(root, 'single-dsh');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const filesDir = path.join(root, 'files');
  for (const dir of [singleState, path.join(singleDsh, 'storages'), mbpState, path.join(mbpDsh, 'storages'), miniState, path.join(miniDsh, 'storages'), filesDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const samplePng = path.join(filesDir, 'dual-card.png');
  fs.writeFileSync(samplePng, TINY_PNG);

  // Case A: Single-Mac (`peer-mesh.json` absent) -> track HTTP requests hitting Single-Mac server (`1` request total, zero peer-node calls!)
  let singlePeerNodeRequests = 0;
  let singleTotalRequests = 0;
  const singleSrv = createDotMobileServer({
    stateDir: singleState,
    dshHome: singleDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });
  const singleStarted = await singleSrv.start({ host: '127.0.0.1' });
  singleSrv.server.on('request', (req) => {
    singleTotalRequests += 1;
    if (String(req.url || '').startsWith('/api/peer-node/')) singlePeerNodeRequests += 1;
  });

  let miniSrv = createDotMobileServer({
    stateDir: miniState,
    dshHome: miniDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });
  const miniStarted = await miniSrv.start({ host: '127.0.0.1' });

  const mbpSrv = createDotMobileServer({
    stateDir: mbpState,
    dshHome: mbpDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    peerOptions: {
      pushDebounceMs: 60_000, // pause background push so we prove `dot-send` itself dual-pushed immediately!
      syncIntervalMs: 60_000,
    },
  });
  const mbpStarted = await mbpSrv.start({ host: '127.0.0.1' });

  t.after(async () => {
    try { await singleSrv.stop(); } catch {}
    try { await mbpSrv.stop(); } catch {}
    try { await miniSrv?.stop(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const singleExec = await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'image', samplePng, '单机零额外请求验证', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_BRIDGE_STATE_DIR: singleState,
        DOT_BRIDGE_PORT: String(singleStarted.port),
      },
    },
  );
  const singleOut = JSON.parse(singleExec.stdout);
  assert.equal(singleOut.ok, true);
  assert.equal('dualPush' in singleOut, false, 'Single-Mac dot-send must have 100% zero change');
  assert.equal(singleTotalRequests, 1, 'Single-Mac dot-send must make exactly 1 local /api/inbox/push request');
  assert.equal(singlePeerNodeRequests, 0);
  assert.equal(fs.existsSync(path.join(singleState, 'peer-mesh.json')), false);

  // Case B: Paired Primary MBP + Standby Mac Mini (NO `DOT_SEND_HUB_URL` env override!)
  const mbpBase = `http://127.0.0.1:${mbpStarted.port}`;
  const mbpAuth = { Authorization: `Bearer ${mbpStarted.config.bearerToken}`, 'Content-Type': 'application/json' };
  const miniBase = `http://127.0.0.1:${miniStarted.port}`;
  const miniAuth = { Authorization: `Bearer ${miniStarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  const pinRes = await (await fetch(`${mbpBase}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ baseUrl: mbpBase, pin: pinRes.pin, label: '随身 MacBook Pro' }),
  })).json();
  assert.equal(pairRes.ok, true);

  const dualExec = await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'image', samplePng, '双机自动双推与同ID验证', '--title', '双推图卡', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_BRIDGE_STATE_DIR: mbpState,
        DOT_BRIDGE_PORT: String(mbpStarted.port),
      },
    },
  );
  const dualOut = JSON.parse(dualExec.stdout);
  assert.equal(dualOut.ok, true);
  assert.equal(dualOut.attachments.length, 1);
  assert.equal(dualOut.dualPush?.[0]?.ok, true);

  const expectedAttUrl = dualOut.attachments[0].previewUrl;
  const expectedMsgId = dualOut.messageId;

  // Verify Standby Mac Mini immediately has BOTH the exact same `messageId` AND the exact same `/api/attachments/<id>` binary downloadable 200 OK!
  const miniBoot = await (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json();
  const dualMsgOnMini = miniBoot.snapshot.messages.find((m) => m.id === expectedMsgId);
  assert.ok(dualMsgOnMini, 'Standby must receive dual-pushed message with identical messageId');
  assert.equal(dualMsgOnMini.attachments?.[0]?.previewUrl, expectedAttUrl, 'Standby dual-pushed attachment must preserve exact previewUrl');

  const miniAttRes = await fetch(`${miniBase}${expectedAttUrl}`, { headers: miniAuth });
  assert.equal(miniAttRes.status, 200);
  assert.equal(sha256Buffer(Buffer.from(await miniAttRes.arrayBuffer())), sha256Buffer(TINY_PNG));

  // Case C: Paired Standby Mac Mini is OFFLINE -> local `dot-send` MUST still succeed (`exit 0`, clean JSON stdout, non-fatal warning on stderr)!
  await miniSrv.stop();
  miniSrv = null;

  const tOffline0 = Date.now();
  const offlineDualExec = await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'image', samplePng, '热备离线不阻塞本机推送', '--title', '离线容错图卡', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_BRIDGE_STATE_DIR: mbpState,
        DOT_BRIDGE_PORT: String(mbpStarted.port),
      },
    },
  );
  assert.ok(Date.now() - tOffline0 < 8_500, 'Bounded dual-push timeout must never hang dot-send');
  const offlineDualOut = JSON.parse(offlineDualExec.stdout);
  assert.equal(offlineDualOut.ok, true);
  assert.equal(offlineDualOut.dualPush?.[0]?.ok, false);
  assert.match(offlineDualExec.stderr, /暂未在线/);
});

test('Stage 31.4 (5): Zero Google leak (403) across google_isolated and project_companion_google_isolation tainted attachments & library items', async (t) => {
  const root = makeTempDir('dot-s31-google-fence-');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const assetsDir = path.join(root, 'assets');
  for (const dir of [mbpState, path.join(mbpDsh, 'storages'), miniState, path.join(miniDsh, 'storages'), assetsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const secretPdfPath = path.join(assetsDir, 'gmail-confidential.pdf');
  const taintedDocPath = path.join(assetsDir, 'calendar-tainted.pdf');
  const cleanPdfPath = path.join(assetsDir, 'public-arch.pdf');
  fs.writeFileSync(secretPdfPath, '%PDF-1.7 GMAIL_CONFIDENTIAL_BINARY_999\n');
  fs.writeFileSync(taintedDocPath, '%PDF-1.7 TAINTED_SESSION_BINARY_888\n');
  fs.writeFileSync(cleanPdfPath, '%PDF-1.7 CLEAN_PUBLIC_ARCH_111\n');

  const mbpSrv = createDotMobileServer({
    stateDir: mbpState,
    dshHome: mbpDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });
  const miniSrv = createDotMobileServer({
    stateDir: miniState,
    dshHome: miniDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
  });
  const mbpStarted = await mbpSrv.start({ host: '127.0.0.1' });
  const miniStarted = await miniSrv.start({ host: '127.0.0.1' });

  t.after(async () => {
    try { await miniSrv.stop(); } catch {}
    try { await mbpSrv.stop(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mbpBase = `http://127.0.0.1:${mbpStarted.port}`;
  const mbpAuth = { Authorization: `Bearer ${mbpStarted.config.bearerToken}`, 'Content-Type': 'application/json' };
  const miniBase = `http://127.0.0.1:${miniStarted.port}`;
  const miniAuth = { Authorization: `Bearer ${miniStarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  // 1. Create a `google_isolated` message attachment on Primary MBP
  const googleAtt = ingestLocalAttachment({ stateDir: mbpState, filePath: secretPdfPath, displayName: 'gmail-confidential.pdf' });
  await mbpSrv.store.deliverProactiveOutreach({
    id: 'msg-google-att-1',
    title: 'GOOGLE_ISOLATED_TITLE_SECRET',
    text: 'GOOGLE_ISOLATED_BODY_SECRET',
    privacyScope: 'google_isolated',
    attachments: [googleAtt],
    strongPush: false,
  });

  // 2. Create a `project_companion_google_isolation`-tainted session attachment on Primary MBP
  const taintedSessionId = `tainted-sess-${randomUUID()}`;
  const taintedAtt = ingestLocalAttachment({ stateDir: mbpState, filePath: taintedDocPath, displayName: 'calendar-tainted.pdf' });
  fs.writeFileSync(
    path.join(mbpDsh, 'storages', 'project_companion_google_isolation.json'),
    JSON.stringify({
      unit: { name: 'project_companion_google_isolation', version: 1 },
      global: null,
      tables: {
        state: {
          profile: {
            id: 'profile',
            version: 1,
            sessions: [{ sessionId: taintedSessionId, sources: ['gmail'], taintedAt: new Date().toISOString() }],
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  mbpSrv.store.state.dossiers.push({
    id: taintedSessionId,
    title: 'TAINTED_DOSSIER_TITLE_888',
    summary: 'TAINTED_DOSSIER_SUMMARY_888',
    workspaceTitle: 'Agent',
    status: 'done',
    updatedAt: new Date().toISOString(),
    messages: [{
      id: 'm-tainted-1',
      role: 'assistant',
      text: `引用受保护附件 ${taintedAtt.fileName}`,
      attachments: [taintedAtt],
      createdAt: new Date().toISOString(),
    }],
  });

  // Even if an attacker omits `sourceMessageId`, POST /api/library/save MUST reject both tainted attachments with 403!
  for (const forbiddenAtt of [googleAtt, taintedAtt]) {
    const saveAttempt = await fetch(`${mbpBase}/api/library/save`, {
      method: 'POST',
      headers: mbpAuth,
      body: JSON.stringify({ attachment: forbiddenAtt, title: '试图绕过 sourceMessageId 收藏隔离附件' }),
    });
    assert.equal(saveAttempt.status, 403);
  }

  // Also inject a tampered raw item directly into `libraryStore.data.items` referencing `taintedAtt` to prove export filter still blocks it!
  mbpSrv.store.libraryStore.data.items.push({
    id: 'lib-tampered-google-trap',
    kind: 'pdf',
    title: 'TAMPERED_GOOGLE_LIBRARY_ITEM_TRAP',
    summary: 'MUST_NEVER_CROSS_MESH',
    primaryAttachment: taintedAtt,
    attachments: [taintedAtt],
    versions: [],
    sizeBytes: taintedAtt.sizeBytes,
    projectTag: '未归类',
    projectLocked: false,
    pinned: false,
    tags: ['PDF'],
    savedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  // Add 1 clean library item to prove clean items DO mirror while tainted ones have 0 leak
  const cleanAtt = ingestLocalAttachment({ stateDir: mbpState, filePath: cleanPdfPath, displayName: 'public-arch.pdf' });
  const cleanSave = mbpSrv.store.saveToLibrary({ attachment: cleanAtt, title: '干净架构文档' });
  assert.equal(cleanSave.ok, true);

  // Pair Standby <-> Primary
  const pinRes = await (await fetch(`${mbpBase}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ baseUrl: mbpBase, pin: pinRes.pin, label: '随身 MacBook Pro' }),
  })).json();
  assert.equal(pairRes.ok, true);

  // Verify 0 leak in Standby `/api/library`, `/api/bootstrap`, `/api/outputs/archive`, AND Standby disk!
  const [miniLib, miniBoot, miniOut] = await Promise.all([
    (await fetch(`${miniBase}/api/library`, { headers: miniAuth })).json(),
    (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json(),
    (await fetch(`${miniBase}/api/outputs/archive`, { headers: miniAuth })).json(),
  ]);
  const dump = JSON.stringify({ miniLib, miniBoot, miniOut });
  for (const forbidden of [
    googleAtt.fileName,
    taintedAtt.fileName,
    'GOOGLE_ISOLATED_TITLE_SECRET',
    'GOOGLE_ISOLATED_BODY_SECRET',
    'TAINTED_DOSSIER_TITLE_888',
    'TAMPERED_GOOGLE_LIBRARY_ITEM_TRAP',
  ]) {
    assert.equal(dump.includes(forbidden), false, `Zero leak violation: found ${forbidden} on Standby!`);
  }
  assert.equal(miniLib.totalCount, 1);
  assert.equal(miniLib.items[0].title, '干净架构文档');
  assert.equal(fs.existsSync(path.join(miniState, 'attachments', googleAtt.fileName)), false);
  assert.equal(fs.existsSync(path.join(miniState, 'attachments', taintedAtt.fileName)), false);

  // Direct signed peer-node GET/HEAD `/api/peer-node/attachments/:id` AND Standby proxy `/api/attachments/:id` MUST fail closed 403!
  const miniMesh = JSON.parse(fs.readFileSync(path.join(miniState, 'peer-mesh.json'), 'utf8'));
  const peerCred = miniMesh.peers[0];

  for (const forbiddenAtt of [googleAtt, taintedAtt]) {
    const peerPath = `/api/peer-node/attachments/${encodeURIComponent(forbiddenAtt.fileName)}`;
    const signedGet = await fetch(`${mbpBase}${peerPath}`, {
      headers: signPeerRequest({
        peerToken: peerCred.peerToken,
        instanceId: miniMesh.instanceId,
        method: 'GET',
        pathname: peerPath,
      }),
    });
    assert.equal(signedGet.status, 403, `Expected 403 on signed GET ${peerPath}`);
    const bodyText = await signedGet.text();
    assert.equal(bodyText.includes('GMAIL_CONFIDENTIAL_BINARY_999'), false);
    assert.equal(bodyText.includes('TAINTED_SESSION_BINARY_888'), false);

    const proxyViaStandby = await fetch(`${miniBase}${forbiddenAtt.previewUrl}`, {
      headers: { Authorization: `Bearer ${miniStarted.config.bearerToken}` },
    });
    assert.equal(proxyViaStandby.status, 403, `Expected 403 when requesting tainted attachment via Standby proxy`);
  }
});
