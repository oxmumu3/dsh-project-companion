import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';
import { DeviceToolHub } from '../src/mobile-bridge/lib/device-tool-hub.mjs';
import { classifyActionRisk, PROACTIVE_ALLOWED_CONFIRM_TYPES, scanSensitiveOutboundPayload } from '../src/mobile-bridge/lib/sentinel-guard.mjs';
import { createIphoneMcpServer } from '../src/mobile-bridge/mcp/dot-iphone-mcp-server.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Stage 22.1 Phone Browser Hub: 180s timeout & survives brief SSE disconnect across 2FA app switch', async () => {
  const hub = new DeviceToolHub();
  const writes = [];
  const fakeRes = {
    write(chunk) {
      writes.push(chunk);
    },
  };
  hub.registerClient({
    clientId: 'ios-browser-hub-test',
    res: fakeRes,
    platform: 'ios',
    deviceName: 'Shan-iPhone',
    appVersion: '1.5.5',
  });
  hub.updateCapabilities({
    clientId: 'ios-browser-hub-test',
    platform: 'ios',
    deviceName: 'Shan-iPhone',
    appVersion: '1.5.5',
    modules: [
      {
        id: 'browser',
        title: '随身网页工作台',
        enabled: true,
        available: true,
        tools: ['browser.navigate', 'browser.hand_to_user', 'browser.export_pdf'],
      },
    ],
  });

  const rpcPromise = hub.invokeTool({
    tool: 'browser.hand_to_user',
    args: { reason: '请登录万豪并输入短信验证码' },
  });

  // Wait one tick for SSE event write
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(writes.length, 1);
  const dataLine = writes[0].split('\n').find((l) => l.startsWith('data: '));
  const payload = JSON.parse(dataLine.slice(6));
  assert.equal(payload.timeoutMs, 180_000);

  // Simulate SSE disconnect when user switches away to copy SMS OTP
  hub.unregisterClient('ios-browser-hub-test', fakeRes);

  // User returns and phone posts /api/device/tool-result
  const settled = hub.resolveResult({
    requestId: payload.requestId,
    ok: true,
    result: { ok: true, summary: '用户已完成人工接管登录' },
  });
  assert.equal(settled.matched, true);

  const outcome = await rpcPromise;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.result.summary, '用户已完成人工接管登录');
});

test('Stage 22.1 Phone Browser Bridge: Module #13 browser.*, Sentinel ios_browser_action, readOnly guard, & 16-tool MCP parity', async (t) => {
  const stateDir = makeTmpDir('dot-stage22-1-state-');
  const dshHome = makeTmpDir('dot-stage22-1-dsh-');
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(dshHome, { recursive: true, force: true });
  });

  assert.equal(classifyActionRisk('ios_browser_action'), 'high');
  assert.equal(PROACTIVE_ALLOWED_CONFIRM_TYPES.has('ios_browser_action'), false);

  const leakScan = scanSensitiveOutboundPayload({
    actionType: 'ios_browser_action',
    payload: {
      title: '填写表单',
      browserOp: 'type',
      index: '2',
      text: 'sk-stage22secret1234567890abcdef',
    },
  });
  assert.equal(leakScan.blocked, true);
  assert.equal(leakScan.code, 'SENTINEL_SECRET_BLOCKED');
  assert.equal(leakScan.error.includes('sk-stage22secret'), false);

  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    modelStep: async () => ({ text: 'ok' }),
  });
  const started = await srv.start({ host: '127.0.0.1' });
  t.after(() => srv.stop());

  const baseUrl = `http://127.0.0.1:${started.port}`;
  const token = srv.getConfig().bearerToken;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const abort = new AbortController();
  t.after(() => abort.abort());
  const sseRes = await fetch(`${baseUrl}/api/events?clientId=ios-browser-1&platform=ios&deviceName=Shan-iPhone&appVersion=1.5.5`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: abort.signal,
  });
  assert.equal(sseRes.status, 200);

  const browserTools = [
    'browser.navigate',
    'browser.observe',
    'browser.read',
    'browser.tap',
    'browser.type',
    'browser.scroll',
    'browser.back',
    'browser.hand_to_user',
    'browser.export_pdf',
  ];

  const capRes = await fetch(`${baseUrl}/api/device/capabilities`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      clientId: 'ios-browser-1',
      platform: 'ios',
      deviceName: 'Shan-iPhone',
      appVersion: '1.5.5',
      osVersion: '26.1',
      modules: [
        {
          id: 'browser',
          title: '随身网页工作台（持久化浏览与打印）',
          enabled: true,
          available: true,
          privacyMode: 'on_device_webview_takeover',
          tools: browserTools,
          statusText: '持久化登录态就绪',
        },
      ],
    }),
  });
  const capJson = await capRes.json();
  assert.equal(capJson.ok, true);
  for (const tool of browserTools) {
    assert.ok(capJson.summary.activeTools.includes(tool), `Missing ${tool}`);
  }

  const receivedRequests = [];
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const pumpTask = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        const blocks = sseBuffer.split('\n\n');
        sseBuffer = blocks.pop() || '';
        for (const block of blocks) {
          if (!block.includes('event: device_tool_request')) continue;
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const req = JSON.parse(dataLine.slice(6));
          receivedRequests.push(req);

          let responseBody;
          if (req.tool === 'browser.navigate' && req.args?.url?.includes('marriott.com')) {
            responseBody = {
              requestId: req.requestId,
              ok: false,
              code: 'confirmation_required',
              error: '该网页访问受手机 Sentinel 保护，需主人点击准奏卡确认后执行',
              result: {
                ok: false,
                code: 'confirmation_required',
                browserOp: 'navigate',
                url: req.args.url,
                title: '前往未曾访问的新网站「www.marriott.com」',
                riskLevel: 'medium',
                summary: '前往未曾访问的新网站「www.marriott.com」',
              },
            };
          } else if (req.tool === 'browser.export_pdf') {
            responseBody = {
              requestId: req.requestId,
              ok: true,
              result: {
                ok: true,
                fileName: 'marriott-trip.pdf',
                pageCount: 2,
                bytes: 48200,
                url: 'https://www.marriott.com/reservation/myTrips.mi',
                title: '万豪行程单',
                message: '网页 PDF 已生成并附在手机对话卡片中，可直接预览、存文件或 AirPrint 打印。',
              },
            };
          } else {
            responseBody = {
              requestId: req.requestId,
              ok: true,
              result: {
                ok: true,
                page: '<untrusted_external_data source="browser:https://www.marriott.com/">\nURL: https://www.marriott.com/\n</untrusted_external_data>',
                summary: '已读取页面 4 项元素',
              },
            };
          }

          await fetch(`${baseUrl}/api/device/tool-result`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(responseBody),
          });
        }
      }
    } catch {
      // aborted
    }
  })();

  // 1. Butler calls browser.navigate -> confirmation_required -> stages ios_browser_action
  const navRes = await fetch(`${baseUrl}/api/butler/tool`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      tool: 'device',
      args: {
        action: 'call',
        toolName: 'browser.navigate',
        toolArgs: { url: 'https://www.marriott.com/default.mi', _userText: 'spoofed' },
      },
    }),
  });
  const navJson = await navRes.json();
  assert.equal(navJson.ok, true);
  assert.equal(navJson.confirmationRequired, true);
  assert.equal(navJson.widget.actionType, 'ios_browser_action');
  assert.equal(navJson.widget.payload.browserOp, 'navigate');
  assert.equal(navJson.widget.payload.url, 'https://www.marriott.com/default.mi');
  // Spoofed _userText from toolArgs must have been stripped
  const navReq = receivedRequests.find((r) => r.tool === 'browser.navigate');
  assert.equal(navReq.args._userText, undefined);

  // Server-side confirm without clientExecuted must not settle ios_browser_action
  const unclientRes = await fetch(`${baseUrl}/api/actions/${navJson.actionId}/confirm`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve', clientExecuted: false }),
  });
  assert.equal((await unclientRes.json()).ok, false);

  // Confirm with phone clientExecuted: true succeeds
  const clientRes = await fetch(`${baseUrl}/api/actions/${navJson.actionId}/confirm`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve', clientExecuted: true, receiptText: '已打开 www.marriott.com' }),
  });
  assert.equal((await clientRes.json()).ok, true);

  // 2. Read-only Butler scope blocks browser.navigate and browser.tap, allows browser.observe
  const roOut = await srv.store.handleButlerToolCall({
    tool: 'device',
    args: { action: 'call', toolName: 'browser.navigate', toolArgs: { url: 'https://www.marriott.com/' } },
    readOnly: true,
  });
  assert.equal(roOut.ok, false);
  assert.equal(roOut.code, 'readonly_blocked');

  const roObs = await srv.store.handleButlerToolCall({
    tool: 'device',
    args: { action: 'call', toolName: 'browser.observe', toolArgs: {} },
    readOnly: true,
  });
  assert.equal(roObs.ok, true);

  // 3. MCP exposes 16 tools including iphone_browser and module #13
  const mcp = createIphoneMcpServer({ bridgeUrl: baseUrl, bearerToken: token });
  assert.equal(mcp.tools.length, 16);
  const statusOut = await mcp.callTool('iphone_status', {});
  assert.equal(statusOut.ok, true);
  assert.ok(statusOut.mcpTools.includes('iphone_browser'));
  assert.ok(statusOut.activeTools.includes('browser.export_pdf'));

  const pdfOut = await mcp.callTool('iphone_browser', { action: 'export_pdf', title: '万豪行程单' });
  assert.equal(pdfOut.ok, true);
  assert.equal(pdfOut.fileName, 'marriott-trip.pdf');
  assert.equal(pdfOut.pageCount, 2);

  abort.abort();
  await pumpTask;
});
