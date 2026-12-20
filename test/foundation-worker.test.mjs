import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import zlib from 'node:zlib';

import { createMuseSessionHost } from '../src/muse-session-host.js';
import { createNativeMuseGateway } from '../src/muse-native-gateway.js';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { runDshHeadlessTurn, runDshLiveOrHeadlessTurn } from '../src/mobile-bridge/lib/dsh-runtime-runner.mjs';
import { readDomain } from '../src/mobile-bridge/lib/dsh-storage.mjs';

function fixture(t, { runner, execOverrides, plain = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-worker-')));
  const dshHome = path.join(base, 'dsh');
  const stateDir = path.join(base, 'mobile');
  const root = path.join(base, 'project');
  fs.mkdirSync(dshHome);
  fs.mkdirSync(root);
  // A pre-existing log establishes the root's format on older Node releases.
  if (plain || !zlib.zstdCompressSync) {
    const dir = path.join(dshHome, 'sessions', '_no-cwd', 'dot-mobile-example');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), JSON.stringify({
      type: 'session', version: 4, id: 'dot-mobile-example', createdAt: Date.now(),
    }) + '\n');
  }
  const id = 'project_' + createHash('sha256').update(root).digest('hex').slice(0, 24);
  const grant = { id, workspaceId: id, root, grantedAt: new Date().toISOString() };
  readDomain(dshHome, 'project_companion_workspace_access').write({
    version: 1, revision: 'test-1', updatedAt: grant.grantedAt, grants: [grant], contextMode: 'full_local',
  });
  const open = () => new DotBridgeStore({
    dshHome, stateDir, dshRunner: runner, execOverrides, wechatAuthRoot: base,
    fetchImpl: async () => assert.fail('unexpected network access'),
    proactive: { paidGemini: {}, powerGuardSpawnImpl: () => ({ kill() {}, once() {} }) },
  });
  const store = open();
  t.after(() => {
    store.stopWatchingDsh();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { store, open, dshHome, stateDir, root, grant };
}

// Same eight synthetic inputs as the 0.45.19 study. Real host event handling,
// desktop/CLI collectors, native ledger, store, message, ping and diagnostics.
// Only the SDK stream, transport and child process are fixtures.
async function desktopTurn(opts, spec, config) {
  const { sessionId: id } = opts;
  const { stateDir, grant } = config;
  const lifecycle = new AbortController();
  const bus = new EventEmitter();
  const header = { id, cwd: grant.root, isSeeded: false };
  const agent = { id, status: 'idle', session: { id, header }, followup: assert.fail };
  const event = (type, data) => ({ type: 'event', event: { type, data: { turn: 1, ...data } } });
  const services = {
    agents: new Map([[id, agent]]),
    connection: { createPeer: () => ({ dispose() {} }) },
    sessionPersistence: { stat: async () => ({ header, formatStatus: 'current' }) },
    typertGateway: {
      async *stream() {
        yield { type: 'snapshot' };
        if (spec.toolError) {
          const tool = { toolName: 'read_file', callId: 'read-example' };
          yield event('tool/call', tool);
          yield event('tool/result', { ...tool, message: { isError: true } });
        }
        if (spec.answer) yield event('assistant/message', { message: { content: [{ type: 'text', text: spec.answer }] } });
        yield event('turn/end', { reason: { kind: spec.end } });
      },
      async invoke({ args }) {
        bus.emit('agent/inbox/claimed', { agent, message: { source: { rpcId: args.request.requestId } }, turn: 1 });
        return { accepted: true };
      },
    },
  };
  const { gateway } = createMuseSessionHost({
    ctx: { get: key => services[key], on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); } },
    ledger: { internal: async () => ({ sessions: [] }) },
    workspaceAccess: {
      capture: async () => ({ grants: [grant], contextMode: 'full_local' }),
      authorizeSync: () => true, assertCurrent: async () => true,
    },
    foregroundSession: async () => null, isForeground: async () => false, canRun: async () => true,
    lifecycle: lifecycle.signal,
  });
  fs.writeFileSync(path.join(stateDir, 'desktop-gateway.json'), JSON.stringify({
    version: 1, host: '127.0.0.1', port: 1, pid: process.pid, updatedAt: new Date().toISOString(),
  }));
  try {
    return await runDshLiveOrHeadlessTurn({
      ...opts, stateDir, bearerToken: 'test-only', headlessRunner: assert.fail,
      fetchImpl: async (url, input) => {
        if (url.endsWith('/health')) return Response.json({ ok: true });
        assert.ok(url.endsWith('/prompt'));
        const frames = [];
        const result = await gateway.prompt({
          ...JSON.parse(input.body), signal: input.signal, onEvent: frame => frames.push(frame),
        });
        frames.push({ ...result, type: 'done' });
        return new Response(frames.map(frame => JSON.stringify(frame)).join('\n'), {
          headers: { 'content-type': 'application/x-ndjson' },
        });
      },
    });
  } finally {
    lifecycle.abort();
  }
}

function cliTurn(opts, spec) {
  return runDshHeadlessTurn({
    ...opts,
    spawnImpl() {
      const proc = new EventEmitter();
      proc.stderr = Readable.from([]);
      proc.stdout = Readable.from([JSON.stringify({
        type: 'final', sessionId: opts.sessionId, text: spec.answer, reason: { kind: spec.end },
      }) + '\n']);
      proc.stdin = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => proc.emit('close', spec.exit)) });
      return proc;
    },
  });
}

for (const spec of [
  { id: 'desktop-text', end: 'completed', answer: '总数为 3。', label: '已回复' },
  { id: 'desktop-empty', end: 'completed', answer: '', label: '未收到结果' },
  { id: 'desktop-question', end: 'completed', answer: '请先告诉我要核查哪个文件。', label: '已回复' },
  { id: 'desktop-tool-failed', end: 'completed', toolError: true, answer: '读取失败，未取得数据。', label: '有步骤未确认' },
  { id: 'desktop-approval', end: 'approval', answer: '', label: '待确认' },
  { id: 'desktop-blocked', end: 'blocked', answer: '', label: '待确认' },
  { id: 'synthetic-cli-approval-exit-zero', exit: 0, end: 'approval', answer: '待批准。', label: '待确认' },
  { id: 'synthetic-cli-approval-exit-one', exit: 1, end: 'approval', answer: '待批准。', label: '待确认' },
]) {
  test('worker evidence ' + spec.id, async t => {
    let result;
    const config = fixture(t, {
      runner: async opts => {
        result = await (spec.exit == null ? desktopTurn(opts, spec, config) : cliTurn(opts, spec));
        return result;
      },
    });
    const { store } = config;
    const started = await store.spawnWorkerSession({ title: '核查样例', prompt: '读取样例并汇报总数。' });
    assert.equal(started.status, 'run');
    const done = await started.donePromise;
    assert.equal(result.ok, spec.end === 'completed' || spec.exit === 0, JSON.stringify(result));
    assert.equal(done.dossier.status, spec.label === '已回复' ? 'quiet' : 'wait');
    const msg = store.state.messages.at(-1);
    assert.ok(msg.text.includes(spec.label), msg.text);
    assert.ok(msg.text.includes(spec.answer), msg.text);
    assert.equal(msg.briefCard.status, done.dossier.status);
    assert.equal(store.state.latestProactivePing.title, spec.label + '：核查样例');
    const stats = store.delegationLedger.getSummary();
    assert.equal(stats.completed100, 0);
    assert.equal(stats.replied, spec.label === '已回复' ? 1 : 0);
    assert.equal(stats.failed, 0);
    assert.equal(stats.topBlockers.length, spec.label === '已回复' ? 0 : 1);
    assert.equal(stats.recentEntries[0].outcome, done.outcome);
  });
}

function present({ dshHome, root }, sid, markdown) {
  const sessions = path.join(dshHome, 'sessions');
  const file = fs.readdirSync(sessions, { recursive: true })
    .find(name => path.basename(path.dirname(name)) === sid && path.basename(name).startsWith('session.v4.jsonl'));
  assert.ok(file, 'native worker log exists');
  const log = path.join(sessions, file);
  const compressed = file.endsWith('.zstd');
  const raw = fs.readFileSync(log);
  const rowCount = (compressed ? zlib.zstdDecompressSync(raw) : raw).toString('utf8').trim().split('\n').length;
  if (markdown != null) fs.writeFileSync(path.join(root, 'result.md'), markdown);
  const entries = [
    ['turn/start', {}],
    ['deliverables/presented', { files: [{ path: 'result.md' }] }],
    ['turn/end', { reason: { kind: 'completed' } }],
  ];
  for (const [index, [type, data]] of entries.entries()) {
    const line = JSON.stringify({
      type, seq: rowCount + index, time: Date.now(), data: { ...data, turn: 1 },
    }) + '\n';
    fs.appendFileSync(log, compressed ? zlib.zstdCompressSync(line) : line);
  }
}

test('a readable document supersedes an earlier failed attempt, but never proves the next turn', async t => {
  let calls = 0;
  const config = fixture(t, { runner: async ({ sessionId }) => {
    if (++calls === 1) present(config, sessionId, '# 核查结果\n\n共 3 条。');
    return { ok: true, sessionId, toolSteps: [{ status: 'wait' }, { status: 'done' }], replyText: '已尝试另一个来源。' };
  } });
  const { store } = config;
  const first = await store.spawnWorkerSession({ prompt: '整理成稿' });
  const made = await first.donePromise;
  assert.equal(made.outcome, 'completed_100');
  assert.equal(made.dossier.status, 'done');
  assert.ok(made.dossier.artifactMarkdown.includes('共 3 条'));
  assert.ok(store.state.latestProactivePing.title.startsWith('成稿就绪'));
  const second = await store.spawnWorkerSession({ sessionId: first.sessionId, prompt: '按新口径重做' });
  assert.equal((await second.donePromise).outcome, 'stalled_90');
  assert.equal(store.delegationLedger.getSummary().completed100, 1);
});

for (const [name, body] of [['missing', null], ['empty', '   \n']]) {
  test(name + ' document is not delivery', async t => {
    const config = fixture(t, { plain: name === 'empty', runner: async ({ sessionId }) => {
      present(config, sessionId, body);
      return { ok: true, sessionId, replyText: '' };
    } });
    const task = await config.store.spawnWorkerSession({ prompt: '生成成稿' });
    assert.equal((await task.donePromise).outcome, 'stalled_90');
  });
}

async function stage(store, sessionId, overrides = {}) {
  const response = await store.handleButlerToolCall({ tool: 'confirm', args: {
    actionType: 'gmail_draft', title: '保存示例草稿', body: '合成内容', to: 'owner@example.invalid',
    ...(sessionId ? { resumeContext: { sessionId, nextPrompt: '继续核查' } } : {}), ...overrides,
  } });
  assert.ok(response.ok, response.error);
  return response.actionId;
}

test('only a fresh structured receipt can prove a non-file action', async t => {
  let count = 0;
  const { store } = fixture(t, {
    runner: async ({ sessionId }) => {
      if (++count < 3) {
        const actionId = await stage(store, sessionId, { resumeContext: { sessionId } });
        const out = await store.confirmPendingAction({ actionId });
        assert.equal(out.status, 'executed');
      }
      return { ok: true, sessionId, replyText: '' };
    },
    execOverrides: { execFileImpl: async () => ({ stdout: count === 1 ? '{"draft":{"id":"example"}}' : '{}' }) },
  });
  const task = await store.spawnWorkerSession({ prompt: '建草稿' });
  assert.equal((await task.donePromise).outcome, 'completed_100');
  assert.ok(store.state.latestProactivePing.title.startsWith('已有执行回执'));
  for (const prompt of ['没有回执 ID', '没有本轮回执']) {
    const next = await store.spawnWorkerSession({ sessionId: task.sessionId, prompt });
    assert.equal((await next.donePromise).outcome, 'stalled_90');
  }
});

test('stop cancels only matching pending actions, survives reload and ignores a late result', async t => {
  const deferred = Promise.withResolvers();
  let writes = 0;
  const { store, open } = fixture(t, {
    runner: () => deferred.promise,
    execOverrides: { execFileImpl: async () => { writes++; return { stdout: '{}' }; } },
  });
  const task = await store.spawnWorkerSession({ prompt: '处理样例' });
  const actionId = await stage(store, task.sessionId);
  const other = await stage(store, null);
  const stop = store.controlSession({ sessionId: task.sessionId, action: 'interrupt', operationId: 'stop-a' });
  assert.equal((await store.confirmPendingAction({ actionId })).ok, false);
  assert.equal((await stop).ok, true);
  deferred.resolve({ ok: true, sessionId: task.sessionId, replyText: '迟到回复' });
  assert.ok((await task.donePromise).aborted);
  assert.equal(store.state.messages.some(m => m.text.includes('迟到回复')), false);
  assert.equal(store.getSession(task.sessionId).dossier.status, 'wait');
  const fresh = await stage(store, task.sessionId);
  await store.controlSession({ sessionId: task.sessionId, action: 'interrupt', operationId: 'stop-a' });
  assert.equal(store.getPendingAction(fresh).status, 'pending');
  const reopened = open();
  try {
    assert.deepEqual(reopened.listPendingActions().map(a => a.actionId).sort(), [other, fresh].sort());
    assert.equal((await reopened.confirmPendingAction({ actionId })).ok, false);
    assert.equal(reopened.getPendingAction(actionId).status, 'cancelled');
    assert.match(reopened.getPendingAction(actionId).receiptText, /叫停/);
    assert.equal(writes, 0);
  } finally {
    reopened.stopWatchingDsh();
  }
});

test('a pending card outranks text and becomes unusable when the worker is redirected', async t => {
  let actionId;
  const { store } = fixture(t, {
    runner: async ({ sessionId }) => {
      if (!actionId) actionId = await stage(store, sessionId);
      return { ok: true, sessionId, replyText: '有一条新进展' };
    },
  });
  const task = await store.spawnWorkerSession({ prompt: '准备示例' });
  assert.equal((await task.donePromise).outcome, 'stalled_90');
  const next = await store.steerWorkerSession({ sessionId: task.sessionId, instruction: '只查资料' });
  assert.equal((await next.donePromise).outcome, 'replied');
  assert.equal((await store.confirmPendingAction({ actionId })).ok, false);
  assert.match(store.getPendingAction(actionId).receiptText, /调整/);
});

test('a stop during dispatch preserves the real receipt and disables automatic continuation', async t => {
  const submitted = Promise.withResolvers();
  const callback = Promise.withResolvers();
  let launches = 0;
  const { store } = fixture(t, {
    runner: async ({ sessionId }) => {
      launches++;
      return { ok: true, sessionId, replyText: '等待写入' };
    },
    execOverrides: { execFileImpl: async () => { submitted.resolve(); return callback.promise; } },
  });
  const task = await store.spawnWorkerSession({ prompt: '处理样例' });
  await task.donePromise;
  const actionId = await stage(store, task.sessionId);
  const confirmation = store.confirmPendingAction({ actionId });
  await submitted.promise;
  await store.controlSession({ sessionId: task.sessionId, action: 'interrupt' });
  callback.resolve({ stdout: '{"draft":{"id":"draft-4"}}' });
  const settled = await confirmation;
  assert.equal(settled.status, 'executed');
  assert.match(settled.receiptText, /draft-4/);
  assert.equal(settled.resumeOutcome, undefined);
  assert.equal((await store.confirmPendingAction({ actionId })).resumeOutcome, undefined);
  assert.equal(launches, 1);
});

test('changing an approved target or reaching its explicit expiry blocks dispatch', async t => {
  let writes = 0;
  const { store } = fixture(t, { execOverrides: {
    execFileImpl: async () => { writes++; return { stdout: '{}' }; },
  } });
  const edited = await stage(store, null);
  store.state.pendingActions[edited].payload.to = 'other@example.invalid';
  const expiresAt = Date.now() + 60000;
  const late = await stage(store, null, { expiresAt });
  t.mock.method(Date, 'now', () => expiresAt);
  assert.equal(store.listPendingActions().length, 0);
  for (const [actionId, why] of [[edited, /变化/], [late, /过期/]]) {
    const out = await store.confirmPendingAction({ actionId });
    assert.equal(out.ok, false);
    assert.match(out.error, why);
  }
  assert.equal(writes, 0);
});

function pendingGateway(t) {
  const sid = 'worker-one';
  let needs = { kind: 'approval', id: 'new', callId: 'call-new' };
  const live = () => ({ agentId: sid, event: 'approval/request', eventId: 'wire-' + needs.id, request: { callId: needs.callId } });
  const requests = [];
  const lifecycle = new AbortController();
  t.after(() => lifecycle.abort());
  const services = {
    connection: { createPeer: () => ({ dispose() {} }) },
    typertGateway: {
      stream: async function* () {},
      invoke: async () => ({ accepted: true }),
      getPendingRemoteEvents: () => [live()],
      wireStream: { open: async function* () {
        yield { type: 'ready', clientId: 'fixture' };
        yield { type: 'waterfall', ...live() };
      } },
      dispatchRpc: async (_method, { args }) => { requests.push(args); return { ok: true }; },
    },
  };
  const api = createNativeMuseGateway({
    ctx: { get: key => services[key] }, lifecycle: lifecycle.signal, canRun: async () => true,
    gatewaySession: async () => ({ id: sid, live: true, allowed: async () => true, needs }),
    ledger: { internal: async () => ({ sessions: [{ sessionId: sid, state: 'needs_you', needs }] }) },
  });
  const control = request => api.control({ sessionId: sid, action: 'approve', signal: lifecycle.signal, ...request });
  return {control, requests, api, gateway: services.typertGateway, replace: next=>{needs=next;}};
}

test('a refused interrupt preserves the active approval, while uncertainty or a successful stop blocks it', async t => {
  const {control, api, gateway, requests} = pendingGateway(t);
  let decline, observed;
  const started = new Promise(resolve=>{observed=resolve;});
  gateway.invoke = () => new Promise(resolve=>{decline=()=>resolve({accepted:false}); observed();});
  const interrupt = control({action:'interrupt'});
  await started;
  assert.equal((await control({approvalId:'new'})).ok, false);
  decline();
  assert.equal((await interrupt).ok,false);
  assert.equal((await api.health()).pendingInput.length,1);
  assert.ok((await control({action:'reject',approvalId:'new'})).ok);
  assert.equal(requests[0].outcome.value, 'rejected');
  gateway.invoke = async () => {throw new Error('transport lost');};
  await assert.rejects(control({action:'interrupt'}),/transport lost/);
  gateway.invoke = async () => ({accepted:false});
  await control({action:'interrupt'});
  assert.equal((await control({approvalId:'new'})).ok, false);
  assert.equal(requests.length,1);
});

test('gateway rejects stale or mixed approval IDs and stopped requests even if still on the wire', async t => {
  const {control,requests,api,replace}=pendingGateway(t);
  for (const request of [{}, { approvalId: 'old' }, { callId: 'old', approvalId: 'new' }, { callId: 'call-new', approvalId: 'old' }]) {
    assert.equal((await control(request)).ok, false);
  }
  assert.equal(requests.length, 0);
  assert.ok((await control({ approvalId: 'new' })).ok);
  assert.equal(requests[0].eventId, 'wire-new');
  assert.ok((await control({ action: 'interrupt' })).ok);
  assert.equal((await control({ approvalId: 'new' })).ok, false);
  assert.equal((await control({ callId: 'call-new' })).ok, false);
  assert.equal((await api.health()).pendingInput.length, 0);
  assert.equal(requests.length, 1);
  replace({ kind: 'approval', id: 'restart', callId: 'call-restart' });
  assert.ok((await control({ approvalId: 'restart', callId: 'call-restart' })).ok);
  assert.equal(requests.length, 2);
});
