import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';

test('SSE recovers the latest snapshot after read and encoding errors, stop cancels retry', { timeout: 7000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dot-retry-'));
  const srv = createDotMobileServer({
    stateDir: join(root, 'state'), dshHome: join(root, 'home'), port: 0,
    enableBonjour: false, enableTunnel: false, enableRendezvous: false, enableNotifications: false,
  });
  const ac = new AbortController();
  let stopped = false;
  t.after(async () => {
    ac.abort();
    if (!stopped) await srv.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const { port } = await srv.start({ host: '127.0.0.1' });
  const response = await fetch(`http://127.0.0.1:${port}/api/events`, {
    headers: { Authorization: `Bearer ${srv.getConfig().bearerToken}` }, signal: ac.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  let count = 0;
  srv.store.getSnapshot = () => {
    count++;
    if (count === 2) return { invalid: 1n };
    if (count === 3) return { marker: 'current-state' };
    throw new Error('transient read failure');
  };
  srv.store.emit('dirty');
  let body = '';
  while (!body.includes('current-state')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    body += value;
  }
  assert.equal(count, 3);
  assert.doesNotMatch(body, /invalid|transient read failure/);
  srv.store.emit('dirty');
  await wait(100);
  assert.equal(count, 4);
  ac.abort();
  await srv.stop();
  stopped = true;
  await wait(250);
  assert.equal(count, 4);
});
