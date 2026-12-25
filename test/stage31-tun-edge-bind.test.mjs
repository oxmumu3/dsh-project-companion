import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTunnelSpawnPlan,
  detectTunEdgeBindAddress,
  isClashFakeIpTunAddress,
  isUsablePhysicalLanIPv4,
  resolveNamedTunnelConfig,
  startQuickTunnel,
} from '../src/mobile-bridge/lib/tunnel.mjs';

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.killSignals = [];
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    child.killSignals.push(sig);
    setImmediate(() => child.emit('exit', null, sig));
    return true;
  };
  return child;
}

test('detectTunEdgeBindAddress returns null without 198.18.0.0/15 TUN and selects primary physical LAN IPv4 when TUN is active', () => {
  assert.equal(isClashFakeIpTunAddress('198.18.0.1'), true);
  assert.equal(isClashFakeIpTunAddress('198.19.255.254'), true);
  assert.equal(isClashFakeIpTunAddress('198.20.0.1'), false);
  assert.equal(isUsablePhysicalLanIPv4('192.168.31.181'), true);
  assert.equal(isUsablePhysicalLanIPv4('127.0.0.1'), false);
  assert.equal(isUsablePhysicalLanIPv4('169.254.10.20'), false);
  assert.equal(isUsablePhysicalLanIPv4('198.18.0.1'), false);
  assert.equal(isUsablePhysicalLanIPv4('100.88.1.2'), false);

  // Standard single-Mac Wi-Fi without Clash/Mihomo TUN -> null (zero behavior change)
  assert.equal(
    detectTunEdgeBindAddress({
      lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      en0: [{ family: 'IPv4', address: '192.168.31.181', internal: false }],
      utun6: [{ family: 'IPv4', address: '172.20.187.148', internal: false }],
    }),
    null,
  );

  // Clash/Mihomo fake-IP TUN active alongside corporate utun6 + Tailscale + secondary NIC -> picks en0
  assert.equal(
    detectTunEdgeBindAddress({
      lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      utun6: [{ family: 'IPv4', address: '172.20.187.148', internal: false }],
      usb0: [{ family: 'IPv4', address: '192.168.88.2', internal: false }],
      en0: [
        { family: 'IPv4', address: '169.254.1.9', internal: false },
        { family: 'IPv4', address: '192.168.31.181', internal: false },
      ],
      tailscale0: [{ family: 'IPv4', address: '100.90.1.5', internal: false }],
      utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    }),
    '192.168.31.181',
  );

  // TUN active while Wi-Fi disconnected -> null (unbound fallback)
  assert.equal(
    detectTunEdgeBindAddress({
      lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
      utun6: [{ family: 'IPv4', address: '100.90.1.5', internal: false }],
    }),
    null,
  );
});

test('buildTunnelSpawnPlan injects --edge-bind-address across named & quick modes and strips inherited proxy/bind env', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-tun-plan-'));
  const credsFile = path.join(tmpRoot, 'creds.json');
  fs.writeFileSync(credsFile, '{}', 'utf8');
  try {
    const cfgCreds = resolveNamedTunnelConfig({
      name: 'dot-mac-bridge',
      url: 'https://dot-mac.finvo.ai',
      credentialsFile: credsFile,
    });
    const boundCreds = buildTunnelSpawnPlan({
      localPort: 58471,
      namedConfig: cfgCreds,
      edgeBindAddress: '192.168.31.181',
      baseEnv: {
        HTTP_PROXY: 'http://127.0.0.1:7897',
        TUNNEL_EDGE_BIND_ADDRESS: '10.99.99.99',
      },
    });
    assert.equal(boundCreds.edgeBindAddress, '192.168.31.181');
    assert.equal(boundCreds.env.HTTP_PROXY, undefined);
    assert.equal(boundCreds.env.TUNNEL_EDGE_BIND_ADDRESS, undefined);
    assert.deepEqual(boundCreds.args.slice(0, 3), ['tunnel', '--edge-bind-address', '192.168.31.181']);
    assert.deepEqual(boundCreds.args.slice(-2), ['run', 'dot-mac-bridge']);

    const cfgToken = resolveNamedTunnelConfig({
      url: 'https://dot-mac.finvo.ai',
      token: 'cf-tok',
    });
    const boundToken = buildTunnelSpawnPlan({
      localPort: 58471,
      namedConfig: cfgToken,
      edgeBindAddress: '172.20.10.2',
      baseEnv: {},
    });
    assert.deepEqual(boundToken.args.slice(0, 3), ['tunnel', '--edge-bind-address', '172.20.10.2']);
    assert.equal(boundToken.args.at(-1), 'run');

    const unboundQuick = buildTunnelSpawnPlan({
      localPort: 58471,
      namedConfig: resolveNamedTunnelConfig(null),
      edgeBindAddress: '198.18.0.1', // virtual TUN IP must be rejected
      baseEnv: {},
    });
    assert.equal(unboundQuick.edgeBindAddress, null);
    assert.equal(unboundQuick.args.includes('--edge-bind-address'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startQuickTunnel respawns cleanly across Wi-Fi IP roaming and TUN disable without wedging on stale IP', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-tun-roam-'));
  const credsFile = path.join(tmpRoot, 'creds.json');
  fs.writeFileSync(credsFile, '{}', 'utf8');
  const prevDisable = process.env.DOT_MOBILE_DISABLE_TUNNEL;
  delete process.env.DOT_MOBILE_DISABLE_TUNNEL;

  let currentNets = {
    en0: [{ family: 'IPv4', address: '192.168.31.181', internal: false }],
    utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
  };
  const spawns = [];
  let handle = null;

  try {
    handle = startQuickTunnel({
      localPort: 58471,
      binary: '/bin/echo',
      namedTunnel: {
        name: 'dot-mac-bridge',
        url: 'https://dot-mac.finvo.ai',
        credentialsFile: credsFile,
      },
      networkInterfacesFn: () => currentNets,
      spawnImpl: (bin, args, opts) => {
        const child = makeFakeChild();
        spawns.push({ bin, args, opts, child });
        return child;
      },
      probeHealthImpl: async () => ({ healthy: true, status: 200, dnsReady: true }),
      checkLocalHealthImpl: async () => true,
      checkInternetImpl: async () => true,
      fastRetryMs: 20,
      watchdogIntervalMs: 60_000,
    });

    assert.equal(spawns.length, 1);
    assert.equal(handle.getEdgeBindAddress(), '192.168.31.181');
    assert.deepEqual(spawns[0].args.slice(0, 3), ['tunnel', '--edge-bind-address', '192.168.31.181']);
    spawns[0].child.stderr.emit('data', Buffer.from('INF Registered tunnel connection connIndex=0\n'));

    // Laptop switches from home Wi-Fi (192.168.31.181) to phone hotspot (172.20.10.2) during warmup
    currentNets = {
      en0: [{ family: 'IPv4', address: '172.20.10.2', internal: false }],
      utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    };
    const roamRes = await handle.checkNow();
    assert.equal(roamRes.roamed, true);
    assert.equal(spawns[0].child.killed, true);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spawns.length, 2);
    assert.equal(handle.getEdgeBindAddress(), '172.20.10.2');
    assert.deepEqual(spawns[1].args.slice(0, 3), ['tunnel', '--edge-bind-address', '172.20.10.2']);

    // User closes TUN VPN -> next checkNow recycles to unbound
    await new Promise((r) => setTimeout(r, 30));
    currentNets = {
      en0: [{ family: 'IPv4', address: '172.20.10.2', internal: false }],
    };
    const tunOffRes = await handle.checkNow();
    assert.equal(tunOffRes.roamed, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spawns.length, 3);
    assert.equal(handle.getEdgeBindAddress(), null);
    assert.equal(spawns[2].args.includes('--edge-bind-address'), false);
  } finally {
    handle?.stop();
    if (prevDisable === undefined) delete process.env.DOT_MOBILE_DISABLE_TUNNEL;
    else process.env.DOT_MOBILE_DISABLE_TUNNEL = prevDisable;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startQuickTunnel automatically falls back to unbound when --edge-bind-address fails before registering and resets on new LAN IP', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-tun-fallback-'));
  const credsFile = path.join(tmpRoot, 'creds.json');
  fs.writeFileSync(credsFile, '{}', 'utf8');
  const prevDisable = process.env.DOT_MOBILE_DISABLE_TUNNEL;
  delete process.env.DOT_MOBILE_DISABLE_TUNNEL;

  let currentNets = {
    en0: [{ family: 'IPv4', address: '192.168.31.181', internal: false }],
    utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
  };
  const spawns = [];
  let handle = null;

  try {
    handle = startQuickTunnel({
      localPort: 58471,
      binary: '/bin/echo',
      namedTunnel: {
        name: 'dot-mac-bridge',
        url: 'https://dot-mac.finvo.ai',
        credentialsFile: credsFile,
      },
      networkInterfacesFn: () => currentNets,
      spawnImpl: (bin, args) => {
        const child = makeFakeChild();
        spawns.push({ bin, args, child });
        return child;
      },
      probeHealthImpl: async () => ({ healthy: false, status: 530, dnsReady: true }),
      checkLocalHealthImpl: async () => true,
      checkInternetImpl: async () => true,
      fastRetryMs: 20,
      watchdogIntervalMs: 60_000,
    });

    assert.equal(spawns.length, 1);
    assert.equal(handle.getEdgeBindAddress(), '192.168.31.181');

    // Simulate bind failure (EADDRNOTAVAIL) before registering any connection
    spawns[0].child.stderr.emit('data', Buffer.from("ERR listen tcp 192.168.31.181:0: bind: can't assign requested address\n"));
    spawns[0].child.emit('exit', 1, null);

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spawns.length, 2);
    assert.equal(handle.getEdgeBindAddress(), null);
    assert.equal(spawns[1].args.includes('--edge-bind-address'), false);

    // Roaming to a brand-new Wi-Fi subnet clears the old IP rejection and binds to the new IP
    await new Promise((r) => setTimeout(r, 30));
    currentNets = {
      en0: [{ family: 'IPv4', address: '10.0.1.45', internal: false }],
      utun5: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    };
    const roamRes = await handle.checkNow();
    assert.equal(roamRes.roamed, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spawns.length, 3);
    assert.equal(handle.getEdgeBindAddress(), '10.0.1.45');
    assert.deepEqual(spawns[2].args.slice(0, 3), ['tunnel', '--edge-bind-address', '10.0.1.45']);
  } finally {
    handle?.stop();
    if (prevDisable === undefined) delete process.env.DOT_MOBILE_DISABLE_TUNNEL;
    else process.env.DOT_MOBILE_DISABLE_TUNNEL = prevDisable;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
