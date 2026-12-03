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

  const cliVersion = execFileSync(
    process.execPath,
    [path.resolve('src/mobile-bridge/bin/dot-iphone-mcp.mjs'), '--version'],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(cliVersion, `dot-iphone-mcp/${pkgVersion}`);
});
