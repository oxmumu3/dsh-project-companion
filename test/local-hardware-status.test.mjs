import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDotMobileServer, isAllowedRemoteMobileRoute } from '../src/mobile-bridge/lib/server.mjs';

test('local hardware diagnostics distinguish unsupported integrations from a missing bridge route', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-local-status-'));
  const stateDir = path.join(tmp, 'state');
  const srv = createDotMobileServer({
    stateDir, dshHome: path.join(tmp, 'dsh'), port: 0,
    enableBonjour: false, enableTunnel: false, enableRendezvous: false,
    enableNotifications: false,
  });
  t.after(async () => {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { port, config } = await srv.start({ host: '127.0.0.1' });
  const origin = 'http://127.0.0.1:' + port;
  const auth = { Authorization: 'Bearer ' + config.bearerToken };
  const before = fs.readdirSync(stateDir).sort();
  for (const endpoint of ['/api/tab5/status', '/api/smarthome/status']) {
    const url = origin + endpoint;
    assert.equal(isAllowedRemoteMobileRoute('GET', endpoint), false);
    const res = await fetch(url, { headers: auth });
    assert.equal(res.status, 200, endpoint);
    assert.deepEqual(await res.json(), {
      ok: true, supported: false, enabled: false, reason: 'not_included',
    });
    for (const headers of [{}, { Authorization: 'Bearer invalid-test-token' }]) {
      assert.equal((await fetch(url, { headers })).status, 401);
    }
    for (const name of ['x-forwarded-for', 'cf-connecting-ip', 'forwarded', 'x-real-ip', 'cf-ray']) {
      const forwarded = await fetch(url, { headers: { ...auth, [name]: '192.0.2.1' } });
      assert.equal(forwarded.status, 403);
      assert.equal((await forwarded.json()).code, 'loopback_only');
    }
    assert.equal((await fetch(url, { method: 'POST', headers: auth })).status, 404);
  }
  assert.deepEqual(fs.readdirSync(stateDir).sort(), before);
});
