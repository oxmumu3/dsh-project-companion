import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto, { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { createPowerGuard } from '../src/mobile-bridge/lib/power-guard.mjs';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';
import { signPeerRequest } from '../src/mobile-bridge/lib/peer-mesh.mjs';
import { createMobileCompanion } from '../src/mobile-companion.js';
import { createMuseController } from '../src/muse-route.js';
import { buildMuseViewModel } from '../client/muse/muse-model.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DOT_SEND_BIN = path.join(REPO_ROOT, 'src/mobile-bridge/bin/dot-send.mjs');

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeCaffeinateProc() {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.unref = () => {};
  proc.kill = (sig = 'SIGTERM') => {
    proc.killed = true;
    proc.killSignal = sig;
    proc.emit('exit', 0, sig);
  };
  return proc;
}

function writeWorkspaceGrant(dshHome, workspaceRoot, label) {
  const nowIso = new Date().toISOString();
  const wsId = `project_${crypto.createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 24)}`;
  const storagesDir = path.join(dshHome, 'storages');
  fs.mkdirSync(storagesDir, { recursive: true, mode: 0o700 });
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
            grants: [{ id: wsId, workspaceId: wsId, root: workspaceRoot, label, grantedAt: nowIso }],
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  return wsId;
}

test('Stage 31.1: Single-Mac zero-impact invariant & opt-in Always-On AC power-guard mode transitions', async (t) => {
  const spawned = [];
  const guard = createPowerGuard({
    enabled: true,
    alwaysOnAc: false,
    tailMs: 30,
    platform: 'darwin',
    pid: 9001,
    spawnImpl: (bin, args) => {
      const proc = makeFakeCaffeinateProc();
      spawned.push({ bin, args, proc });
      return proc;
    },
  });

  // Default single-Mac idle state: zero processes, alwaysOnAc=false, holding=false
  assert.deepEqual(guard.status(), {
    enabled: true,
    alwaysOnAc: false,
    mode: 'task_scoped',
    supported: true,
    activeCount: 0,
    holding: false,
    tailPending: false,
    tailRemainingMs: 0,
    reasons: [],
  });
  assert.equal(spawned.length, 0);

  // Opting into alwaysOnAc=true spawns persistent `caffeinate -i -s -w <pid>` immediately
  guard.setAlwaysOnAc(true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, ['-i', '-s', '-w', '9001']);
  assert.equal(guard.status().alwaysOnAc, true);
  assert.equal(guard.status().mode, 'always_on_ac');
  assert.equal(guard.status().holding, true);

  // Background task acquire + release while alwaysOnAc=true does NOT kill the AC guard
  const rel = guard.acquire('worker:heavy');
  assert.equal(guard.status().activeCount, 1);
  rel();
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(spawned[0].proc.killed, false);
  assert.equal(guard.status().holding, true);

  // Toggling alwaysOnAc=false while activeCount > 0 downgrades cleanly to task-scoped `-i`
  const rel2 = guard.acquire('proactive:check');
  guard.setAlwaysOnAc(false);
  assert.equal(spawned[0].proc.killed, true);
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args, ['-i', '-w', '9001']);
  assert.equal(guard.status().mode, 'task_scoped');
  rel2();
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(spawned[1].proc.killed, true);
  assert.equal(guard.status().holding, false);
  guard.dispose();

  // Verify clean brand-new bridge server boot writes zero peer-mesh.json and fails closed on unauthenticated routes
  const root = makeTempDir('dot-s31-single-');
  const stateDir = path.join(root, 'state');
  const dshHome = path.join(root, 'dsh');
  const procCalls = [];
  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    proactive: {
      powerGuardSpawnImpl: (bin, args) => {
        const proc = makeFakeCaffeinateProc();
        procCalls.push({ bin, args, proc });
        return proc;
      },
    },
  });
  const started = await srv.start({ host: '127.0.0.1' });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${started.port}`;
  const auth = { Authorization: `Bearer ${started.config.bearerToken}`, 'Content-Type': 'application/json' };

  assert.equal(fs.existsSync(path.join(stateDir, 'peer-mesh.json')), false);
  assert.equal(procCalls.length, 0);

  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.powerGuard.alwaysOnAc, false);
  assert.equal(health.powerGuard.holding, false);

  // Unauthenticated or wrong-token requests MUST fail closed (401/403) even on loopback
  for (const [method, route] of [
    ['GET', '/api/settings/power-guard'],
    ['POST', '/api/settings/power-guard'],
    ['GET', '/api/peers'],
    ['POST', '/api/peers/pin'],
    ['POST', '/api/peers/pair'],
    ['GET', '/api/peer-node/health'],
    ['GET', '/api/peer-node/activity'],
    ['POST', '/api/peer-node/push'],
    ['POST', '/api/peer-node/workspaces'],
  ]) {
    const noAuthRes = await fetch(`${base}${route}`, { method });
    assert.ok([401, 403].includes(noAuthRes.status), `expected 401/403 without token on ${method} ${route}, got ${noAuthRes.status}`);
    const badAuthRes = await fetch(`${base}${route}`, {
      method,
      headers: { Authorization: 'Bearer ' + 'f'.repeat(64) },
    });
    assert.ok([401, 403].includes(badAuthRes.status), `expected 401/403 with wrong token on ${method} ${route}, got ${badAuthRes.status}`);
  }

  const peersEmpty = await (await fetch(`${base}/api/peers`, { headers: auth })).json();
  assert.deepEqual(peersEmpty.peers, []);

  // Enable alwaysOnAc via HTTP API and verify persistence
  const setPg = await (await fetch(`${base}/api/settings/power-guard`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ alwaysOnAc: true }),
  })).json();
  assert.equal(setPg.ok, true);
  assert.equal(setPg.powerGuard.alwaysOnAc, true);
  assert.equal(setPg.powerGuard.holding, true);
  assert.deepEqual(procCalls.at(-1).args, ['-i', '-s', '-w', String(process.pid)]);

  const getPg = await (await fetch(`${base}/api/settings/power-guard`, { headers: auth })).json();
  assert.equal(getPg.powerGuard.alwaysOnAc, true);
});

test('Stage 31.2: Live 2-Node Primary (MBP) <-> Standby (Mac Mini) Mirror, Federation, Lid-Close Step-In & Wake Delta Merge-Back', async (t) => {
  const root = makeTempDir('dot-s31-mesh-');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const mbpMemory = path.join(root, 'mbp-dot-memory');
  const mbpCodex = path.join(root, 'mbp-codex');
  const mbpWorkspace = path.join(root, 'alpha-workstation');
  const mbpGoogleWorkspace = path.join(root, 'google_isolated_vault');

  for (const dir of [miniState, miniDsh, mbpState, mbpDsh, path.join(mbpMemory, 'handoffs'), mbpCodex, mbpWorkspace, mbpGoogleWorkspace]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // Write real files in MBP's local SSD workspace + sensitive/isolated fixtures
  fs.writeFileSync(path.join(mbpWorkspace, 'ARCHITECTURE.md'), '# Alpha Workstation\nStage 31 federated read-only proof line.\n', 'utf8');
  fs.writeFileSync(path.join(mbpWorkspace, '.env'), 'SECRET_KEY=never_expose\n', 'utf8');
  fs.writeFileSync(path.join(mbpGoogleWorkspace, 'mail.md'), 'private google_isolated mail', 'utf8');
  writeWorkspaceGrant(mbpDsh, mbpWorkspace, 'alpha-workstation');

  // Seed MBP cross-agent handoffs (Antigravity, Codex, Claude Code + google_isolated trap)
  const todayKey = new Date().toISOString().slice(0, 10);
  const agUuid = randomUUID();
  const agThreadId = `ext:antigravity:${agUuid}`;
  const codexUuid = randomUUID();
  fs.writeFileSync(
    path.join(mbpMemory, 'handoffs', `${todayKey}.jsonl`),
    [
      JSON.stringify({
        id: 'h-ag-1',
        ts: new Date().toISOString(),
        agent: 'antigravity',
        sessionId: agUuid,
        workspace: 'alpha-workstation',
        status: 'done',
        title: '重构远程隧道探活策略',
        summary: '已完成 6.0s 探活对齐，详见 /Users/demo/private-ssd/alpha-workstation/SPEC.md 待拍板。',
        toolCalls: 5,
        mutatedFiles: 2,
      }),
      JSON.stringify({
        id: 'h-cx-1',
        ts: new Date().toISOString(),
        agent: 'codex',
        sessionId: codexUuid,
        workspace: 'alpha-workstation',
        status: 'waiting',
        title: '补齐双端协同回归单测',
        summary: '单测在 /Users/demo/private-ssd/alpha-workstation/test.mjs 等待确认。',
        toolCalls: 4,
        mutatedFiles: 1,
      }),
      JSON.stringify({
        id: 'h-cc-1',
        ts: new Date().toISOString(),
        agent: 'claude-code',
        sessionId: 'cc-sess-01',
        workspace: 'alpha-workstation',
        status: 'done',
        title: '清理构建告警',
        summary: '已清理全部构建告警。',
        toolCalls: 3,
        mutatedFiles: 1,
      }),
      JSON.stringify({
        id: 'h-google-secret',
        ts: new Date().toISOString(),
        agent: 'antigravity',
        sessionId: randomUUID(),
        workspace: 'google_isolated',
        privacyScope: 'google_isolated',
        status: 'done',
        title: 'TOP_SECRET_GOOGLE_MAIL_THREAD',
        summary: '绝不可出现在跨机同步中',
      }),
    ].join('\n') + '\n',
  );

  // Mock local `qoder-mobile-bridge` HTTP server on MBP
  const qoderToken = crypto.randomBytes(32).toString('hex');
  const qoderInstanceId = 'qoder-inst-test1';
  const qoderServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/health') {
      const challenge = u.searchParams.get('challenge') || '';
      const authProof = challenge
        ? crypto.createHmac('sha256', qoderToken).update(`qoder-health-v1:${challenge}:${qoderInstanceId}`).digest('hex')
        : undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'qoder-mobile-bridge', instanceId: qoderInstanceId, authProof }));
      return;
    }
    if (u.pathname === '/api/overview') {
      if (req.headers.authorization !== `Bearer ${qoderToken}`) {
        res.writeHead(401);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        host: { instanceId: qoderInstanceId, activeEngine: 'qoder_cli' },
        sessions: [{
          id: 'qoder-sess-99',
          title: 'Qoder 侧边工具巡检',
          summary: '正在扫描 /Users/demo/private-ssd/alpha-workstation/index.ts',
          workspacePath: '/Users/demo/private-ssd/alpha-workstation',
          status: 'running',
          updatedAtMs: Date.now(),
        }],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => qoderServer.listen(0, '127.0.0.1', resolve));
  const qoderPort = qoderServer.address().port;
  const qoderConfigDir = path.join(root, 'qoder-state');
  fs.mkdirSync(qoderConfigDir, { recursive: true, mode: 0o700 });
  const qoderConfigPath = path.join(qoderConfigDir, 'config.json');
  fs.writeFileSync(qoderConfigPath, JSON.stringify({
    instanceId: qoderInstanceId,
    port: qoderPort,
    bearerToken: qoderToken,
    permissionPolicy: 'manual',
  }), { mode: 0o600 });

  // Live-desk fixtures on MBP (verifies confirmOnMac consent + AG live dispatch execute on MBP!)
  const mbpLiveLog = { confirms: [], dispatches: [], histories: [], creations: [] };
  const fakeAgMeta = { instanceId: randomUUID(), permissionPolicy: 'manual', bearerToken: crypto.randomBytes(32).toString('hex') };
  const createdAgUuid = randomUUID();
  const makeMbpLiveOptions = () => ({
    agConfig: path.join(root, 'fake-ag-config.json'),
    confirm: async (input) => {
      mbpLiveLog.confirms.push(input);
      return true;
    },
    listAg: async () => ({
      sessions: [{
        sessionId: agUuid,
        cwd: mbpWorkspace,
        title: '重构远程隧道探活策略',
        summary: '位于 /Users/demo/private-ssd/alpha-workstation 的桌面会话',
        state: 'idle',
      }],
    }),
    resolveAg: async (_, sid) => ({
      ag: fakeAgMeta,
      cwd: mbpWorkspace,
      state: 'idle',
      sessionId: sid,
    }),
    readAg: async (_, sid) => {
      mbpLiveLog.histories.push(sid);
      return [
        { role: 'user', text: '检查探活超时参数' },
        { role: 'assistant', text: '已在 /Users/demo/private-ssd/alpha-workstation/DotAPIClient.swift 更新为 6.0s' },
      ];
    },
    senders: {
      antigravity: async ({ binding, requestId, text, commit }) => {
        commit();
        mbpLiveLog.dispatches.push({ id: binding.id, requestId, text });
        return { status: 'completed', reply: '主力电脑 AG 会话已执行完毕（/Users/demo/private-ssd/alpha-workstation/done.txt）' };
      },
    },
    openAg: async ({ cwd, commit }) => {
      commit();
      mbpLiveLog.creations.push(cwd);
      return { sessionId: createdAgUuid, cwd };
    },
  });

  const mbpWorkerRuns = [];
  let slowMiniTurnGate = null;

  const createMbpInstance = () => createDotMobileServer({
    stateDir: mbpState,
    dshHome: mbpDsh,
    dotMemoryHome: mbpMemory,
    codexHome: mbpCodex,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    liveOptions: makeMbpLiveOptions(),
    peerOptions: {
      qoderConfig: qoderConfigPath,
      pushDebounceMs: 35,
      syncIntervalMs: 800,
    },
    modelStep: async ({ messages }) => {
      const last = String(messages.at(-1)?.content || '');
      return { role: 'assistant', content: `MBP主力回复：${last.split('\n').at(-1).slice(0, 60)}` };
    },
    dshRunner: async ({ sessionId, prompt, cwd }) => {
      const sid = sessionId || `dot-mbp-${randomUUID()}`;
      mbpWorkerRuns.push({ sid, prompt, cwd });
      return { ok: true, sessionId: sid, replyText: `MBP 已在本地 SSD 完成任务：${String(prompt).slice(0, 40)}` };
    },
  });

  let mbpSrv = createMbpInstance();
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
      syncIntervalMs: 800,
      leaseTtlMs: 30_000,
    },
    modelStep: async ({ messages }) => {
      if (slowMiniTurnGate) await slowMiniTurnGate;
      const last = String(messages.at(-1)?.content || '');
      return { role: 'assistant', content: `Mini热备回复：${last.split('\n').at(-1).slice(0, 60)}` };
    },
    dshRunner: async ({ sessionId, prompt }) => {
      const sid = sessionId || `dot-mini-${randomUUID()}`;
      return { ok: true, sessionId: sid, replyText: `Mini 热备接手完成：${String(prompt).slice(0, 60)}` };
    },
  });

  const mbpStarted = await mbpSrv.start({ host: '127.0.0.1' });
  const miniStarted = await miniSrv.start({ host: '127.0.0.1' });

  t.after(async () => {
    try { await miniSrv.stop(); } catch {}
    try { await mbpSrv?.stop(); } catch {}
    await new Promise((resolve) => qoderServer.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  let mbpBase = `http://127.0.0.1:${mbpStarted.port}`;
  let mbpAuth = { Authorization: `Bearer ${mbpStarted.config.bearerToken}`, 'Content-Type': 'application/json' };
  const miniBase = `http://127.0.0.1:${miniStarted.port}`;
  const miniAuth = { Authorization: `Bearer ${miniStarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  // Seed MBP initial portable context (chat message, reminder, living memory, entity wiki, dossier, google_isolated message)
  await fetch(`${mbpBase}/api/command`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ text: '早上先核对一下今天的发版节奏', clientRequestId: 'mbp-seed-chat-1' }),
  });
  const seedRemRes = await (await fetch(`${mbpBase}/api/reminders`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ action: 'add', text: '给客户发测试包说明', timeLabel: '16:00' }),
  })).json();
  const seedRemId = seedRemRes.reminder.id;

  mbpSrv.store.upsertMemoryItem({
    bucket: 'working_style',
    text: '跨端汇报先给结论再附关键证据',
    quote: '跨端汇报先给结论再附关键证据',
    quoteSource: 'seed-quote-1',
  }, { fromDialogue: true, sourceCorpus: new Map([['seed-quote-1', '跨端汇报先给结论再附关键证据']]) });

  mbpSrv.store.entityWiki.upsertPage({
    type: 'project',
    slug: 'alpha-workstation',
    title: 'Alpha Workstation',
    expectedHash: 'new',
    summary: { text: '主力开发仓库位于 MacBook Pro 本地 SSD。', reason: 'initial_seed' },
    facts: [{ text: '包含 Stage 31 跨机协同核心协议' }],
  }, { gitCheckpoint: false });

  await mbpSrv.store.createDirectSession({
    workspaceTitle: 'alpha-workstation',
    title: '整理 Alpha 架构清单',
    prompt: '输出架构核对要点',
  });
  await mbpSrv.store.waitForBackgroundWorkers();

  // Inject a google_isolated message AND a project_companion_google_isolation tainted native dossier + memory + output into MBP to prove ZERO leaks!
  mbpSrv.store.state.messages.push({
    id: 'msg-google-secret-1',
    role: 'assistant',
    text: 'GOOGLE_ISOLATED_CONFIDENTIAL_PAYLOAD',
    privacyScope: 'google_isolated',
    createdAt: new Date().toISOString(),
  });
  const taintedSessionId = 'native-gmail-tainted-999';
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
    title: 'GMAIL_TAINTED_DOSSIER_NEVER_MIRROR',
    summary: 'GMAIL_TAINTED_SUMMARY',
    workspaceTitle: 'alpha-workstation',
    status: 'done',
    artifactKind: 'doc',
    artifactMarkdown: '# GMAIL_TAINTED_DELIVERABLE_BODY\nConfidential Gmail digest.',
    artifactWordCount: 54,
    updatedAt: new Date().toISOString(),
    messages: [{ id: 'tm-1', role: 'assistant', text: 'GMAIL_TAINTED_MESSAGE', createdAt: new Date().toISOString() }],
  });
  mbpSrv.store.upsertMemoryItem({
    bucket: 'active_focus',
    text: 'GMAIL_TAINTED_MEMORY_QUOTE_LEAK_TRAP',
    quote: 'GMAIL_TAINTED_MEMORY_QUOTE_LEAK_TRAP',
    quoteSource: taintedSessionId,
  }, { fromDialogue: true, sourceCorpus: new Map([[taintedSessionId, 'GMAIL_TAINTED_MEMORY_QUOTE_LEAK_TRAP']]) });
  mbpSrv.store.desktopPendingInputs = [
    { id: 'pi-tainted-1', sessionId: taintedSessionId, title: 'GMAIL_TAINTED_PENDING_INPUT', kind: 'approval' },
  ];

  // --- Step A: Pair Mini <-> MBP via 6-Digit One-Time PIN ---
  const pinRes = await (await fetch(`${mbpBase}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  assert.equal(pinRes.ok, true);
  assert.match(pinRes.pin, /^\d{6}$/);

  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({
      baseUrl: mbpBase,
      pin: pinRes.pin,
      label: '随身 MacBook Pro',
    }),
  })).json();
  assert.equal(pairRes.ok, true);
  assert.equal(pairRes.peer.online, true);
  assert.equal(pairRes.peer.statusLabel, '在线');
  assert.equal(pairRes.peer.preferPeerForWorkstation, true);
  assert.equal(pairRes.peer.peerToken, undefined, 'peerToken must NEVER be exposed in control API');
  const peerId = pairRes.peer.peerId;

  // Consumed one-time PIN must reject replay (401)
  const replayPair = await fetch(`${mbpBase}/api/peers/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: pinRes.pin, hubInfo: { instanceId: 'peer-attacker123456' } }),
  });
  assert.equal(replayPair.status, 401);

  // Verify 0600 permissions on peer-mesh.json on both nodes + HMAC replay nonce rejection
  for (const dir of [miniState, mbpState]) {
    const st = fs.lstatSync(path.join(dir, 'peer-mesh.json'));
    assert.equal(st.isFile(), true);
    assert.equal(st.mode & 0o077, 0);
  }
  const mbpMeshRaw = JSON.parse(fs.readFileSync(path.join(mbpState, 'peer-mesh.json'), 'utf8'));
  const fixedHeaders = signPeerRequest({
    peerToken: mbpMeshRaw.pairedHub.peerToken,
    instanceId: mbpMeshRaw.instanceId,
    method: 'GET',
    pathname: '/api/peer-node/health',
    nonce: 'a1b2c3d4e5f60718293a4b5c',
  });
  const firstSigned = await fetch(`${miniBase}/api/peer-node/health`, { headers: fixedHeaders });
  assert.equal(firstSigned.status, 200);
  const replayedSigned = await fetch(`${miniBase}/api/peer-node/health`, { headers: fixedHeaders });
  assert.equal(replayedSigned.status, 401, 'replayed nonce must fail closed 401');

  // Verify Mini immediately mirrored MBP's portable context + unified project surfaces with ZERO path or Google leaks!
  const miniBoot1 = await (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json();
  const miniCross1 = await (await fetch(`${miniBase}/api/cross-agent/sessions`, { headers: miniAuth })).json();
  const miniSessions1 = await (await fetch(`${miniBase}/api/sessions`, { headers: miniAuth })).json();
  const miniOutputs1 = await (await fetch(`${miniBase}/api/outputs/archive`, { headers: miniAuth })).json();
  const serializedMini1 = JSON.stringify({ miniBoot1, miniCross1, miniSessions1, miniOutputs1 });

  assert.equal(serializedMini1.includes('/Users/'), false, 'zero /Users/... path leaks allowed');
  assert.equal(serializedMini1.includes('GOOGLE_ISOLATED_CONFIDENTIAL_PAYLOAD'), false);
  assert.equal(serializedMini1.includes('TOP_SECRET_GOOGLE_MAIL_THREAD'), false);
  assert.equal(serializedMini1.includes('GMAIL_TAINTED_'), false, 'project_companion_google_isolation tainted session/output/memory/pendingInput must NEVER cross machines');

  // Direct peer-node output detail read for a Google-tainted native session MUST fail closed 403
  const miniMeshRaw = JSON.parse(fs.readFileSync(path.join(miniState, 'peer-mesh.json'), 'utf8'));
  const taintedOutPath = `/api/peer-node/outputs/${encodeURIComponent(`out-doc-${taintedSessionId}`)}`;
  const taintedOutRes = await fetch(`${mbpBase}${taintedOutPath}`, {
    headers: signPeerRequest({
      peerToken: miniMeshRaw.peers[0].peerToken,
      instanceId: miniMeshRaw.instanceId,
      method: 'GET',
      pathname: taintedOutPath,
    }),
  });
  assert.equal(taintedOutRes.status, 403);

  assert.equal(miniBoot1.snapshot.messages.some((m) => m.text.includes('早上先核对一下今天的发版节奏')), true);
  assert.equal(miniBoot1.snapshot.reminders.some((r) => r.id === seedRemId && r.text === '给客户发测试包说明'), true);
  assert.equal(miniBoot1.snapshot.memoryItems.some((m) => m.text.includes('跨端汇报先给结论')), true);
  assert.equal(miniBoot1.snapshot.dossiers.some((d) => d.title === '整理 Alpha 架构清单' && d.peerDeviceName === '随身 MacBook Pro'), true);
  const mirroredCard = miniBoot1.snapshot.dossiers.find(d => d.title === '整理 Alpha 架构清单');
  assert.deepEqual(mirroredCard.timeline, []);
  const liveDetail = await miniSrv.store.peerMesh.federateGetSession(mirroredCard.id);
  assert.equal(liveDetail.dossier.peerOnline, true);
  assert.deepEqual(liveDetail.dossier.timeline, []);
  assert.ok(miniSrv.store.entityWiki.readPage('project', 'alpha-workstation'));

  // All 4 external agent types from MBP appear in Mini's cross-agent overview with preserved IDs
  assert.equal(miniCross1.sessions.some((s) => s.id === agThreadId && s.peerOnline === true), true);
  assert.equal(miniCross1.sessions.some((s) => s.id === `ext:codex:${codexUuid}`), true);
  assert.equal(miniCross1.sessions.some((s) => s.id === 'ext:claude-code:cc-sess-01'), true);
  assert.equal(miniCross1.sessions.some((s) => s.id === 'ext:qoder:qoder-sess-99' && s.agentLabel === 'Qoder'), true);

  // --- Step B: Standby Lease Mute & Pure Transparent Router while MBP is Online ---
  const mutedPulse = await miniSrv.store.runProactivePulseTick();
  assert.equal(mutedPulse.skipped, 'standby_lease_muted');

  const routedChat = await (await fetch(`${miniBase}/api/command`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ text: '在线时发给常驻机的消息应透明路由到主力机', clientRequestId: 'routed-online-1' }),
  })).json();
  assert.equal(routedChat.ok, true);
  assert.match(routedChat.reply, /MBP主力回复/);

  // --- Step C: Live Session Federation (`ext:antigravity:<uuid>`), Remote Read-Only Workspaces & `dot-send` ---
  const checkLive = await (await fetch(`${miniBase}/api/cross-agent/sessions/${encodeURIComponent(agThreadId)}/link`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ action: 'check' }),
  })).json();
  assert.equal(checkLive.status, 'available');

  const authLive = await (await fetch(`${miniBase}/api/cross-agent/sessions/${encodeURIComponent(agThreadId)}/link`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ action: 'authorize' }),
  })).json();
  assert.equal(authLive.status, 'ready');
  assert.equal(mbpLiveLog.confirms.length, 1, 'Mac consent dialog executed on Peer MBP');

  const histLive = await (await fetch(`${miniBase}/api/cross-agent/sessions/${encodeURIComponent(agThreadId)}/history`, {
    headers: miniAuth,
  })).json();
  assert.equal(histLive.status, 'ready');
  assert.equal(histLive.messages.length, 2);
  assert.equal(JSON.stringify(histLive).includes('/Users/'), false);

  const sendLive = await (await fetch(`${miniBase}/api/cross-agent/sessions/${encodeURIComponent(agThreadId)}/continue`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ requestId: randomUUID(), text: '继续提交探活修复' }),
  })).json();
  assert.equal(sendLive.status, 'completed');
  assert.equal(sendLive.reply.includes('/Users/'), false);
  assert.equal(mbpLiveLog.dispatches.length, 1);

  const newLive = await (await fetch(`${miniBase}/api/cross-agent/sessions/${encodeURIComponent(agThreadId)}/new`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ requestId: randomUUID() }),
  })).json();
  assert.equal(newLive.status, 'ready');
  assert.equal(newLive.sessionId, createdAgUuid);
  assert.equal(mbpLiveLog.confirms.length, 2);

  // Remote read-only `workspace_context` via Mini's loopback `/api/butler/tool` (`search`) & store tool
  const butlerSearch = await (await fetch(`${miniBase}/api/butler/tool`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ tool: 'search', args: { query: 'federated read-only proof' } }),
  })).json();
  assert.equal(butlerSearch.ok, true);
  assert.equal(butlerSearch.rawHits.some((h) => h.path === 'ARCHITECTURE.md'), true);

  const remoteWsId = butlerSearch.rawHits.find((h) => h.path === 'ARCHITECTURE.md').workspace;
  const readAllowed = await miniSrv.store.peerMesh.federateWorkspaceContext(
    { operation: 'read_file', workspace: remoteWsId, path: 'ARCHITECTURE.md', startLine: 1, endLine: 10 },
    async () => ({ ok: false, error: 'not_local' }),
  );
  assert.equal(readAllowed.ok, true);
  assert.match(readAllowed.content, /Stage 31 federated read-only proof line/);

  // Traversal, secret `.env`, unauthorized workspace, and `google_isolated` MUST be blocked (403)
  for (const badArgs of [
    { operation: 'read_file', workspace: remoteWsId, path: '../secret.txt' },
    { operation: 'read_file', workspace: remoteWsId, path: '.env' },
    { operation: 'read_file', workspace: 'google_isolated', path: 'mail.md' },
    { operation: 'search', workspace: 'ungranted-repo', query: 'proof' },
  ]) {
    const blocked = await miniSrv.store.peerMesh.federateWorkspaceContext(
      badArgs,
      async () => ({ ok: false, error: 'not_local' }),
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
  }

  // `dot-send` CLI on MBP with `DOT_SEND_HUB_URL` delivers text + attachment straight into Mini's media inbox
  const sampleReportPath = path.join(root, 'peer-report.md');
  fs.writeFileSync(sampleReportPath, '# Peer Delivery\nDelivered from MBP to Mini Hub!\n', 'utf8');
  const sendHubExec = await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'article', sampleReportPath, '协同体检报告', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_MOBILE_STATE_DIR: mbpState,
        DOT_SEND_HUB_URL: miniBase,
      },
    },
  );
  const sendHubOut = JSON.parse(sendHubExec.stdout);
  assert.equal(sendHubOut.ok, true);
  assert.equal(sendHubOut.attachments.length, 1);
  const miniAfterDotSend = await (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json();
  assert.equal(miniAfterDotSend.snapshot.messages.some((m) => m.proactiveTitle === '协同体检报告'), true);

  // Unset `DOT_SEND_HUB_URL` still defaults to local bridge (`mbpState`)
  const sendLocalExec = await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'send', '本地直推测试', '未设 DOT_SEND_HUB_URL 默认走本机', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_MOBILE_STATE_DIR: mbpState,
        DOT_BRIDGE_PORT: String(mbpStarted.port),
      },
    },
  );
  const sendLocalOut = JSON.parse(sendLocalExec.stdout);
  assert.equal(sendLocalOut.ok, true);

  // --- Step D: Simulate MBP Lid Close (Stop MBP) -> Verify Mini Step-In, Standby Edits & Queued Outbox ---
  await mbpSrv.stop();
  mbpSrv = null;

  const probeOff = await (await fetch(`${miniBase}/api/peers/${encodeURIComponent(peerId)}/probe`, {
    method: 'POST',
    headers: miniAuth,
  })).json();
  assert.equal(probeOff.ok, true);
  assert.equal(probeOff.reachable, false);
  assert.equal(probeOff.peer.statusLabel, '待机休眠');

  const tHealth0 = performance.now();
  const miniHealthOff = await (await fetch(`${miniBase}/api/health`)).json();
  assert.equal(miniHealthOff.ok, true);
  assert.ok(performance.now() - tHealth0 < 200);

  // Mini retains MBP's project cards marked offline / 待机休眠
  const miniCrossOff = await (await fetch(`${miniBase}/api/cross-agent/sessions`, { headers: miniAuth })).json();
  const agCardOff = miniCrossOff.sessions.find((s) => s.id === agThreadId);
  assert.ok(agCardOff);
  assert.equal(agCardOff.peerOnline, false);
  assert.equal(agCardOff.peerStatusLabel, '待机休眠');

  // Chat on Mini while MBP is asleep
  const standbyChat = await (await fetch(`${miniBase}/api/command`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ text: '随身电脑合盖期间在常驻电脑聊的新指示', clientRequestId: 'mini-standby-chat-1' }),
  })).json();
  assert.equal(standbyChat.ok, true);
  assert.match(standbyChat.reply, /Mini热备回复/);

  // Complete existing MBP reminder + add a new reminder on Mini while MBP is asleep
  await fetch(`${miniBase}/api/reminders`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ action: 'toggle', id: seedRemId }),
  });
  const standbyNewRem = await (await fetch(`${miniBase}/api/reminders`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ action: 'add', text: '合盖期间在常驻机新增的提醒', timeLabel: '明早 09:00' }),
  })).json();
  assert.equal(standbyNewRem.ok, true);

  // Queue a task explicitly targeting MBP's offline local SSD (`queued_for_peer`)
  const outboxQueued = await fetch(`${miniBase}/api/peers/${encodeURIComponent(peerId)}/outbox`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({
      title: '唤醒后编译 Alpha 本地仓库',
      prompt: '运行本地回归测试并汇总结果',
      workspace: 'alpha-workstation',
    }),
  });
  assert.equal(outboxQueued.status, 202);
  const outboxJson = await outboxQueued.json();
  assert.equal(outboxJson.queued, true);
  assert.equal(outboxJson.statusLabel, 'queued_for_peer');

  // Reject google_isolated outbox items with 403
  const googleOutbox = await fetch(`${miniBase}/api/peers/${encodeURIComponent(peerId)}/outbox`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ title: 'bad', privacyScope: 'google_isolated' }),
  });
  assert.equal(googleOutbox.status, 403);

  // --- Step E: Start In-Flight Turn on Mini while MBP Wakes on a NEW Ephemeral Port -> Drain & Merge-Back! ---
  let releaseSlowTurn;
  slowMiniTurnGate = new Promise((resolve) => { releaseSlowTurn = resolve; });
  const inFlightChatPromise = fetch(`${miniBase}/api/command`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({ text: '唤醒瞬间正在流式输出的进行中回复绝不可丢失', clientRequestId: 'mini-inflight-wake-1' }),
  }).then((r) => r.json());

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(miniSrv.store.hasInFlightForegroundTurn(), true);

  // Restart MBP on a brand-new ephemeral port (simulating DHCP / Wi-Fi reconnect!)
  mbpSrv = createMbpInstance();
  const mbpRestarted = await mbpSrv.start({ host: '127.0.0.1' });
  mbpBase = `http://127.0.0.1:${mbpRestarted.port}`;
  mbpAuth = { Authorization: `Bearer ${mbpRestarted.config.bearerToken}`, 'Content-Type': 'application/json' };

  // Let Mini's in-flight turn finish cleanly
  await new Promise((r) => setTimeout(r, 80));
  releaseSlowTurn();
  slowMiniTurnGate = null;
  const inFlightDone = await inFlightChatPromise;
  assert.equal(inFlightDone.ok, true);
  assert.match(inFlightDone.reply, /Mini热备回复/);

  // Wait for automatic delta merge-back + outbox execution on MBP
  let reconciled = false;
  for (let i = 0; i < 40; i += 1) {
    await mbpSrv.store.waitForBackgroundWorkers();
    const mbpBoot = await (await fetch(`${mbpBase}/api/bootstrap`, { headers: mbpAuth })).json();
    const msgs = mbpBoot.snapshot.messages || [];
    const hasStandbyChat = msgs.some((m) => m.text.includes('随身电脑合盖期间在常驻电脑聊的新指示'));
    const hasInFlightChat = msgs.some((m) => m.text.includes('唤醒瞬间正在流式输出的进行中回复绝不可丢失'));
    const hasNewRem = (mbpBoot.snapshot.reminders || []).some((r) => r.text === '合盖期间在常驻机新增的提醒');
    const seedCompleted = (mbpBoot.snapshot.reminders || []).find((r) => r.id === seedRemId)?.done === true;
    const outboxRanOnMbp = mbpWorkerRuns.some((w) => w.prompt.includes('运行本地回归测试并汇总结果'));
    if (hasStandbyChat && hasInFlightChat && hasNewRem && seedCompleted && outboxRanOnMbp) {
      reconciled = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 90));
  }
  assert.equal(reconciled, true, 'MBP must merge all Standby chat messages (including in-flight), reminder edits/completions, and drain queued outbox');

  // Unpair cleans up cleanly
  const delRes = await (await fetch(`${miniBase}/api/peers/${encodeURIComponent(peerId)}`, {
    method: 'DELETE',
    headers: miniAuth,
  })).json();
  assert.equal(delRes.ok, true);
  assert.deepEqual(delRes.peers, []);
});

test('Stage 31.3: Desktop MuseConnectionsView folded Advanced section & createMuseController integration', async (t) => {
  const root = makeTempDir('dot-s31-desktop-');
  const stateDir = path.join(root, 'state');
  const dshHome = path.join(root, 'dsh');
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
    proactive: {
      powerGuardSpawnImpl: () => makeFakeCaffeinateProc(),
    },
  });
  await companion.ensureStarted();
  t.after(async () => {
    await companion.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const controller = createMuseController({
    personalProfile: {
      snapshot: async () => ({ revision: 1, traits: [], notes: [] }),
      memoryItems: () => [],
    },
    mobileCompanion: companion,
  });

  const snap0 = await controller.snapshot();
  assert.equal(snap0.powerGuard.alwaysOnAc, false);
  assert.deepEqual(snap0.peers, []);

  const vm0 = buildMuseViewModel({ muse: snap0 });
  assert.equal(vm0.hostAdvanced.powerGuard.alwaysOnAc, false);
  assert.deepEqual(vm0.hostAdvanced.peers, []);

  const toggled = await controller.act({ action: 'power_guard_update', alwaysOnAc: true });
  assert.equal(toggled.ok, true);
  assert.equal(toggled.powerGuard.alwaysOnAc, true);

  const pinGen = await controller.act({ action: 'peer_pin_generate', rotate: true });
  assert.equal(pinGen.ok, true);
  assert.match(pinGen.peerPin.pin, /^\d{6}$/);
});

test('Stage 31.5: Instant exchangePin, 12s cold exportLocalPeerBundle non-blocking pairPeer (<3s) + immediate push mirror, TimeoutError distinction & bounded session export cache', async (t) => {
  const root = makeTempDir('dot-s31-cold-pair-');
  const miniState = path.join(root, 'mini-state');
  const miniDsh = path.join(root, 'mini-dsh');
  const mbpState = path.join(root, 'mbp-state');
  const mbpDsh = path.join(root, 'mbp-dsh');
  const mbpMemory = path.join(root, 'mbp-dot-memory');
  const mbpWorkspace = path.join(root, 'cold-workstation');
  for (const dir of [miniState, miniDsh, mbpState, mbpDsh, path.join(mbpMemory, 'handoffs'), mbpWorkspace]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeWorkspaceGrant(mbpDsh, mbpWorkspace, 'cold-workstation');

  // 1. Verify exportLocalPeerBundle bounded getSession() cap (<=24 cold, 0 warm, never scans 160 historical non-doc sessions)
  const mbpSrv = createDotMobileServer({
    stateDir: mbpState,
    dshHome: mbpDsh,
    dotMemoryHome: mbpMemory,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    peerOptions: {
      pushDebounceMs: 60_000,
      syncIntervalMs: 60_000,
    },
    modelStep: async () => ({ role: 'assistant', content: '冷启动配对验证回复' }),
  });
  const miniSrv = createDotMobileServer({
    stateDir: miniState,
    dshHome: miniDsh,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    peerOptions: {
      pushDebounceMs: 60_000,
      syncIntervalMs: 60_000,
    },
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

  const baseNow = Date.now();
  for (let i = 0; i < 160; i += 1) {
    mbpSrv.store.state.dossiers.push({
      id: `dos-hist-${String(i).padStart(3, '0')}`,
      title: `历史普通会话 ${i}`,
      summary: `非文档开发会话 ${i}`,
      workspaceTitle: 'cold-workstation',
      status: 'quiet',
      artifactKind: 'none',
      updatedAt: new Date(baseNow - (i + 10) * 60_000).toISOString(),
      messages: [{ id: `m-h-${i}`, role: 'user', text: `历史提问 ${i}`, createdAt: new Date(baseNow - (i + 10) * 60_000).toISOString() }],
    });
  }
  for (let d = 0; d < 3; d += 1) {
    mbpSrv.store.state.dossiers.push({
      id: `dos-doc-${d}`,
      title: `核心交付文档 ${d}`,
      summary: `完整交付成果 ${d}`,
      workspaceTitle: 'cold-workstation',
      status: 'done',
      artifactKind: 'doc',
      artifactMarkdown: `# 核心交付文档 ${d}\n完整正文内容不可丢失（段落 ${d}）。`,
      artifactWordCount: 32,
      updatedAt: new Date(baseNow - (200 + d) * 60_000).toISOString(),
      messages: [{ id: `m-d-${d}`, role: 'assistant', text: `已生成文档 ${d}`, createdAt: new Date(baseNow - (200 + d) * 60_000).toISOString() }],
    });
  }

  let getSessionCalls = [];
  const origGetSession = mbpSrv.store.getSession.bind(mbpSrv.store);
  mbpSrv.store.getSession = (id, opts) => {
    getSessionCalls.push(id);
    return origGetSession(id, opts);
  };

  const coldExport1 = mbpSrv.store.exportLocalPeerBundle({});
  assert.ok(getSessionCalls.length <= 24, `cold export must cap getSession() reads <= 24, got ${getSessionCalls.length}`);
  assert.equal(
    getSessionCalls.some((id) => {
      const m = id.match(/^dos-hist-(\d+)$/);
      return m && Number(m[1]) >= 36;
    }),
    false,
    'getSession() must NEVER be called on historical non-doc sessions beyond top 36',
  );
  assert.equal(
    coldExport1.recentOutputs.filter((o) => o.id.startsWith('out-doc-dos-doc-')).length,
    3,
    'all 3 deliverable doc outputs must be exported with markdown in O(N)',
  );
  assert.ok(coldExport1.recentOutputs.find((o) => o.id === 'out-doc-dos-doc-0')?.markdown?.includes('核心交付文档 0'));

  getSessionCalls = [];
  mbpSrv.store.exportLocalPeerBundle({});
  assert.ok(getSessionCalls.length <= 24, `second export fills remaining top-36 within cap, got ${getSessionCalls.length}`);

  getSessionCalls = [];
  mbpSrv.store.exportLocalPeerBundle({});
  assert.equal(getSessionCalls.length, 0, 'warm exportLocalPeerBundle must hit #peerSessionExportCache with 0 getSession() calls');
  mbpSrv.store.getSession = origGetSession;

  // Seed chat, reminder, handoff & attachment on MBP before pairing
  await fetch(`${mbpBase}/api/command`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ text: '12秒冷缓存配对后应通过异步推送完整镜像到常驻机', clientRequestId: 'cold-12s-chat-1' }),
  });
  await fetch(`${mbpBase}/api/reminders`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ action: 'add', text: '冷启动异步镜像提醒事项', timeLabel: '18:30' }),
  });
  const sampleMd = path.join(root, 'cold-mirror-note.md');
  fs.writeFileSync(sampleMd, '# Cold Cache Attachment\nMirrored after 12s cold bundle scan.\n', 'utf8');
  await execFileAsync(
    process.execPath,
    [DOT_SEND_BIN, 'article', sampleMd, '冷启动附件双端镜像', '--json'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DOT_BRIDGE_STATE_DIR: mbpState,
        DOT_BRIDGE_PORT: String(mbpStarted.port),
      },
    },
  );
  const todayKey = new Date().toISOString().slice(0, 10);
  const coldCodexId = randomUUID();
  fs.writeFileSync(
    path.join(mbpMemory, 'handoffs', `${todayKey}.jsonl`),
    `${JSON.stringify({
      id: 'h-cold-cx-1',
      ts: new Date().toISOString(),
      agent: 'codex',
      sessionId: coldCodexId,
      workspace: 'cold-workstation',
      status: 'running',
      title: '1000条冷Codex会话扫描场景验证',
      summary: '配对绝不超时阻塞',
    })}\n`,
  );

  // 2. Verify TimeoutError vs peer_unreachable classification
  const origPairFetch = globalThis.fetch;
  const timeoutMeshRes = await (async () => {
    const slowStub = http.createServer((_req, _res) => {
      // Intentionally never respond
    });
    await new Promise((resolve) => slowStub.listen(0, '127.0.0.1', resolve));
    const stubPort = slowStub.address().port;
    try {
      globalThis.fetch = async (url, init) => {
        if (String(url).includes(`127.0.0.1:${stubPort}/api/peers/exchange`)) {
          const err = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          throw err;
        }
        return origPairFetch(url, init);
      };
      return await miniSrv.store.peerMesh.pairPeer({
        baseUrl: `http://127.0.0.1:${stubPort}`,
        pin: '123456',
      });
    } finally {
      globalThis.fetch = origPairFetch;
      await new Promise((resolve) => slowStub.close(resolve));
    }
  })();
  assert.equal(timeoutMeshRes.ok, false);
  assert.equal(timeoutMeshRes.status, 504);
  assert.equal(timeoutMeshRes.code, 'peer_timeout');
  assert.match(timeoutMeshRes.error, /超时/);

  const unreachableRes = await miniSrv.store.peerMesh.pairPeer({
    baseUrl: 'http://127.0.0.1:1',
    pin: '123456',
  });
  assert.equal(unreachableRes.ok, false);
  assert.equal(unreachableRes.status, 502);
  assert.equal(unreachableRes.code, 'peer_unreachable');

  // 3. Simulate a 12s cold exportLocalPeerBundle during pairPeer():
  //    pairPeer() MUST succeed in < 3s and receive full mirror + attachment binary via immediate follow-up push!
  const origExport = mbpSrv.store.exportLocalPeerBundle.bind(mbpSrv.store);
  let coldDelayCalls = 0;
  mbpSrv.store.exportLocalPeerBundle = async (opts) => {
    coldDelayCalls += 1;
    if (coldDelayCalls === 1) {
      await new Promise((resolve) => setTimeout(resolve, 12_000));
    }
    return origExport(opts);
  };

  const pinRes = await (await fetch(`${mbpBase}/api/peers/pin`, {
    method: 'POST',
    headers: mbpAuth,
    body: JSON.stringify({ rotate: true }),
  })).json();
  assert.equal(pinRes.ok, true);

  const tPair0 = performance.now();
  const pairRes = await (await fetch(`${miniBase}/api/peers/pair`, {
    method: 'POST',
    headers: miniAuth,
    body: JSON.stringify({
      baseUrl: mbpBase,
      pin: pinRes.pin,
      label: '冷缓存 MacBook Pro',
    }),
  })).json();
  const pairElapsedMs = performance.now() - tPair0;

  assert.equal(pairRes.ok, true, `pairPeer must succeed even during 12s cold scan, got: ${JSON.stringify(pairRes)}`);
  assert.ok(pairElapsedMs < 3_000, `pairPeer must complete in < 3000ms despite 12s cold scan, took ${Math.round(pairElapsedMs)}ms`);
  assert.equal(pairRes.peer.online, true);
  assert.ok(pairRes.peer.workspaces.includes('cold-workstation'));

  // Wait for the single in-flight 12s cold scan to finish and land via the immediate post-exchange /api/peer-node/push
  // (note: syncIntervalMs is 60_000ms, so ONLY the immediate post-exchange push can deliver within ~13.5s!)
  let fullMirrorArrived = false;
  let mirroredAttachmentUrl = null;
  for (let i = 0; i < 65; i += 1) {
    const [miniBoot, miniCross, miniOut] = await Promise.all([
      (await fetch(`${miniBase}/api/bootstrap`, { headers: miniAuth })).json(),
      (await fetch(`${miniBase}/api/cross-agent/sessions`, { headers: miniAuth })).json(),
      (await fetch(`${miniBase}/api/outputs/archive`, { headers: miniAuth })).json(),
    ]);
    const msgs = miniBoot.snapshot?.messages || [];
    const hasChat = msgs.some((m) => m.text?.includes('12秒冷缓存配对后应通过异步推送完整镜像到常驻机'));
    const inboxMsg = msgs.find((m) => m.proactiveTitle === '冷启动附件双端镜像');
    const attUrl = inboxMsg?.attachments?.[0]?.previewUrl || null;
    const attOnDisk = attUrl ? fs.existsSync(path.join(miniState, 'attachments', path.basename(attUrl))) : false;
    const hasRem = (miniBoot.snapshot?.reminders || []).some((r) => r.text === '冷启动异步镜像提醒事项');
    const hasCodex = (miniCross.sessions || []).some((s) => s.id === `ext:codex:${coldCodexId}`);
    const hasDoc = (miniOut.items || []).some((o) => o.id === 'out-doc-dos-doc-0');
    if (hasChat && attOnDisk && hasRem && hasCodex && hasDoc) {
      fullMirrorArrived = true;
      mirroredAttachmentUrl = attUrl;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 220));
  }
  assert.equal(fullMirrorArrived, true, 'Full portable mirror, outputs, handoffs, and attachment binary must arrive via immediate follow-up push right after 12s cold scan completes');
  assert.equal(coldDelayCalls, 1, 'Coalesced activityPayloadInFlight must invoke cold 12s exportLocalPeerBundle only ONCE');

  const dlAtt = await fetch(`${miniBase}${mirroredAttachmentUrl}`, { headers: miniAuth });
  assert.equal(dlAtt.status, 200);
  assert.match(await dlAtt.text(), /Mirrored after 12s cold bundle scan/);
});
