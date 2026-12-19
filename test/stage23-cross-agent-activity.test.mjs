import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCrossAgentActivity,
  mergeDirectCodexSessions,
  readCodexDirectSessions,
  sanitizeCrossAgentText,
} from '../src/mobile-bridge/lib/cross-agent-activity.mjs';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';

function makeFixtureEnv(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-stage23-companion-')));
  const stateDir = path.join(root, 'state');
  const dshHome = path.join(root, 'dsh');
  const dotMemoryHome = path.join(root, 'dot-memory');
  const codexHome = path.join(root, 'codex');
  const workspace = path.join(root, 'alpha-app');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.mkdirSync(path.join(dotMemoryHome, 'handoffs'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const nowIso = new Date().toISOString();
  const wsId = `project_${crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 24)}`;
  fs.writeFileSync(
    path.join(dshHome, 'storages', 'project_companion_workspace_access.json'),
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
            grants: [{ id: wsId, workspaceId: wsId, root: workspace, grantedAt: nowIso }],
          },
        },
      },
    }),
  );

  const now = new Date();
  const dayKey = now.toISOString().slice(0, 10);
  const ts1 = new Date(now.getTime() - 12 * 60_000).toISOString();
  const ts2 = new Date(now.getTime() - 6 * 60_000).toISOString();
  const ts3 = new Date(now.getTime() - 3 * 60_000).toISOString();

  const handoffRows = [
    {
      id: 'h-1',
      ts: ts1,
      agent: 'antigravity',
      sessionId: 'ag-sess-1',
      workspace: 'alpha-app',
      status: 'done',
      title: '插件生态仓库展示改造',
      summary: '已拆分为 A 波与 B 波方案，详见 [说明](file:///Users/demo/secret/plan.md)，待拍板启动。',
      toolCalls: 6,
      mutatedFiles: 3,
    },
    {
      id: 'h-2',
      ts: ts2,
      agent: 'codex',
      sessionId: 'codex-sess-1',
      workspace: 'beta-service',
      status: 'blocked',
      title: '海外服务附件续交',
      summary: '有三笔交付卡在发送环境权限，路径 /Users/demo/beta-service/runner.py 需补齐。',
      toolCalls: 4,
      mutatedFiles: 2,
    },
  ];
  fs.writeFileSync(
    path.join(dotMemoryHome, 'handoffs', `${dayKey}.jsonl`),
    `${handoffRows.map((r) => JSON.stringify(r)).join('\n')}\n`,
  );

  // Add direct Codex rollout session + subagent rollout (should be ignored) + duplicate of codex-sess-1 (older than handoff)
  const pad = (n) => String(n).padStart(2, '0');
  const codexDayDir = path.join(codexHome, 'sessions', String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
  fs.mkdirSync(codexDayDir, { recursive: true });

  const directRolloutPath = path.join(codexDayDir, 'rollout-2026-12-05T08-00-00-01a20000-0000-7000-8000-000000000001.jsonl');
  fs.writeFileSync(directRolloutPath, [
    JSON.stringify({ timestamp: ts3, type: 'session_meta', payload: { id: 'codex-direct-1', cwd: '/Users/demo/workspace/gamma-lab', source: 'vscode', originator: 'Codex Desktop' } }),
    JSON.stringify({ timestamp: ts3, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /Users/demo\nignore preamble' }] } }),
    JSON.stringify({ timestamp: ts3, type: 'event_msg', payload: { type: 'user_message', message: '梳理发布验证脚本并待确认上线顺序' } }),
    JSON.stringify({ timestamp: ts3, type: 'response_item', payload: { type: 'function_call', name: 'apply_patch' } }),
    JSON.stringify({ timestamp: ts3, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '已完成脚本调整 [验证脚本](</Users/demo/Library/Application Support/gamma/verify.mjs>)，待确认上线顺序。' } }),
  ].join('\n') + '\n');

  const subagentRolloutPath = path.join(codexDayDir, 'rollout-2026-12-05T08-01-00-01a20000-0000-7000-8000-000000000002.jsonl');
  fs.writeFileSync(subagentRolloutPath, [
    JSON.stringify({ timestamp: ts3, type: 'session_meta', payload: { id: 'codex-sub-1', cwd: '/Users/demo/workspace/gamma-lab', source: { subagent: 'review' } } }),
    JSON.stringify({ timestamp: ts3, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'internal subagent chatter' } }),
  ].join('\n') + '\n');

  const dupOlderRolloutPath = path.join(codexDayDir, 'rollout-2026-12-05T07-50-00-codex-sess-1.jsonl');
  fs.writeFileSync(dupOlderRolloutPath, [
    JSON.stringify({ timestamp: ts1, type: 'session_meta', payload: { id: 'codex-sess-1', cwd: '/Users/demo/workspace/beta-service', source: 'vscode' } }),
    JSON.stringify({ timestamp: ts1, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '旧一轮摘要不应覆盖更新后的 blocked 记录。' } }),
  ].join('\n') + '\n');

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { stateDir, dshHome, dotMemoryHome, codexHome };
}

test('public companion bridge scans direct Codex rollouts safely alongside dot-memory handoffs', async (t) => {
  assert.equal(sanitizeCrossAgentText('路径 /Users/demo/a.md').includes('/Users/'), false);
  assert.equal(sanitizeCrossAgentText('详见 [脚本](</Users/demo/App Support/run.mjs>) 完成').includes('/Users/'), false);
  assert.match(sanitizeCrossAgentText('详见 [脚本](</Users/demo/App Support/run.mjs>) 完成'), /脚本/);

  const { stateDir, dshHome, dotMemoryHome, codexHome } = makeFixtureEnv(t);
  const direct = readCodexDirectSessions({ codexHome });
  assert.equal(direct.some((item) => item.sessionId === 'codex-direct-1'), true);
  assert.equal(direct.some((item) => item.sessionId === 'codex-sub-1'), false);

  const deduped = mergeDirectCodexSessions(
    [{ agent: 'codex', sessionId: 'codex-sess-1', ts: new Date().toISOString() }],
    direct,
  );
  assert.equal(deduped.filter((item) => item.sessionId === 'codex-sess-1').length, 1);

  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    dotMemoryHome,
    codexHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    dshRunner: async ({ prompt }) => ({
      ok: true,
      sessionId: 'dsh-handed-off-pub-1',
      replyText: `已接力：${String(prompt || '').slice(0, 30)}`,
    }),
  });
  const started = await srv.start({host:'127.0.0.1'});
  t.after(() => srv.stop());

  const headers = {
    Authorization: `Bearer ${started.config.bearerToken}`,
    'Content-Type': 'application/json',
  };
  const base = `http://127.0.0.1:${started.port}`;

  const bootRes = await fetch(`${base}/api/bootstrap`, { headers }).then((r) => r.json());
  const snapRes = bootRes.snapshot;
  assert.equal(snapRes.crossAgentSessionCount, 3);
  assert.equal(snapRes.crossAgentTasks.length, 3);
  assert.equal(JSON.stringify(snapRes.crossAgentTasks).includes('/Users/'), false);

  const handoffRes = await fetch(`${base}/api/cross-agent/sessions/${encodeURIComponent('ext:codex:codex-sess-1')}/handoff`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceTitle: 'alpha-app' }),
  }).then((r) => r.json());
  assert.equal(handoffRes.ok, true);
  assert.equal(handoffRes.snapshot.crossAgentTasks.length, 2);

  const act = buildCrossAgentActivity({ handoffs: direct });
  assert.equal(act.sessions.some((s) => s.sessionId === 'codex-direct-1'), true);
});
