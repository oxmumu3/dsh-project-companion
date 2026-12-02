import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  buildMobilePairUrl,
  createMobileCompanion,
  listTailscaleAddresses,
} from '../src/mobile-companion.js';
import {
  openEndpointPayload,
  openPinBootstrapPayload,
  publishPinBootstrapBeacon,
  publishRendezvousBeacon,
} from '../src/mobile-rendezvous.js';
import { resolveCloudflaredDownloadSpec } from '../src/mobile-tunnel.js';
import { createMuseController } from '../src/muse-route.js';
import { buildMuseViewModel } from '../client/muse/muse-model.js';

async function loadMuseViews(tmpDir) {
  const outfile = path.join(tmpDir, 'muse-views.cjs');
  await build({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: ['client/muse/muse-views.jsx'],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    logLevel: 'error',
  });
  return createRequire(import.meta.url)(outfile).createMuseViews({
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props || {}), children },
    }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useMemo: (fn) => fn(),
  });
}

function collectElements(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return out;
  }
  if (node.type) out.push(node);
  if (node.props?.children) collectElements(node.props.children, out);
  return out;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dot-mobile-companion-test-'));
}

test('Mobile Companion: embedded server, QR SVG extraction, pairing, PIN rotation and Muse controller integration', async (t) => {
  const tmpDir = makeTempDir();
  const queuedPending = [];
  const addedNotes = [];

  const mobile = createMobileCompanion({
    dshHome: tmpDir,
    port: 0,
    host: '127.0.0.1',
    autoStart: true,
    embeddedServer: true,
    allowLoopbackProbe: false,
    enableBonjour: false,
    enableNotifications: false,
    readLiveState: async () => ({
      profile: { traits: [{ id: 'tr-1', category: 'tone', label: '先给结论', value: '后附依据' }], notes: [] },
      digest: { dailyTime: '08:30', timeZone: 'Asia/Shanghai' },
      superagent: {
        mode: 'synergy',
        milestones: [{ id: 'sa-1', status: 'in_review', title: '确认 0.38.0 手机配对流' }],
      },
      workspaceBrief: { workspaces: [{ name: 'Agent' }] },
    }),
    onQueuePending: async (item) => { queuedPending.push(item); },
    onAddNote: async (item) => { addedNotes.push(item); },
  });

  t.after(async () => {
    await mobile.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const started = await mobile.ensureStarted();
  assert.equal(started.active, true);
  assert.ok(started.port > 0);
  const baseUrl = `http://127.0.0.1:${started.port}`;

  // 1. Muse controller exposes mobile summary & pairInfo / rotate actions
  const controller = createMuseController({
    personalProfile: { snapshot: async () => ({ traits: [], notes: [] }) },
    mobileCompanion: mobile,
  });

  const snapBefore = await controller.snapshot();
  assert.equal(snapBefore.mobile.available, true);
  assert.equal(snapBefore.mobile.paired, false);

  const pairAct = await controller.act({ action: 'mobile_pair_info' });
  assert.equal(pairAct.ok, true);
  assert.match(pairAct.pair.pin, /^\d{6}$/);
  assert.match(pairAct.pair.pinFormatted, /^\d{3} · \d{3}$/);
  assert.ok(pairAct.pair.qrUrl.startsWith('dotmobile://pair?'));
  assert.match(pairAct.pair.qrViewBox, /^\d+\s+\d+\s+\d+\s+\d+$/);
  assert.ok(pairAct.pair.qrPathD.length > 40);

  // 2. Public health & LAN-only request-pin
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.match(health.fingerprint, /^[a-f0-9]{12}$/);
  assert.equal(health.token, undefined);
  assert.equal(health.pairingPin, undefined);

  const remotePinRes = await fetch(`${baseUrl}/api/pair/request-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.2' },
    body: JSON.stringify({}),
  });
  assert.equal(remotePinRes.status, 403);

  const localPinRes = await fetch(`${baseUrl}/api/pair/request-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(localPinRes.status, 200);
  const localPinBody = await localPinRes.json();
  assert.equal(JSON.stringify(localPinBody).includes(pairAct.pair.pin), false);

  // 3. Pair via 6-digit PIN & verify Codable snapshot + summary flip
  const badPair = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '000000' === pairAct.pair.pin ? '111111' : '000000' }),
  });
  assert.equal(badPair.status, 401);

  const goodPair = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: pairAct.pair.pin, deviceName: 'Shan iPhone' }),
  });
  assert.equal(goodPair.status, 200);
  const paired = await goodPair.json();
  assert.ok(paired.token);
  assert.ok(paired.snapshot.todayFocus);
  const serialized = JSON.stringify(paired.snapshot);
  assert.equal(serialized.includes('分身'), false);
  assert.equal(serialized.includes('/Users/'), false);

  const summaryAfter = await mobile.summary();
  assert.equal(summaryAfter.paired, true);
  assert.equal(summaryAfter.pairedCount, 1);

  // 4. Authed bootstrap & command forwarding
  const cmdRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '记住以后周日晚上不安排工作推送' }),
  });
  assert.equal(cmdRes.status, 200);
  const cmd = await cmdRes.json();
  assert.equal(cmd.tier, 'tier_a');
  assert.equal(addedNotes.length, 1);

  const taskRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '帮我整理本周五会议议程' }),
  });
  assert.equal(taskRes.status, 200);
  assert.equal(queuedPending.length, 1);

  // 5. Rotate PIN & verify UI tree contains 装进手机 + download QRs + SVG QR without CLI jargon
  const rotated = await controller.act({ action: 'mobile_pair_rotate' });
  assert.equal(rotated.ok, true);
  assert.match(rotated.pair.pin, /^\d{6}$/);
  assert.equal(rotated.pair.iosDownloadUrl, 'https://apps.apple.com/app/id6835137129');
  assert.equal(rotated.pair.androidDownloadUrl, 'https://github.com/oxmumu3/dsh-project-companion/releases/latest/download/DSH-Dot-android.apk');
  assert.ok(rotated.pair.iosDownloadQr?.qrPathD?.length > 10);
  assert.ok(rotated.pair.androidDownloadQr?.qrPathD?.length > 10);

  const views = await loadMuseViews(tmpDir);
  const model = buildMuseViewModel({ muse: snapBefore, now: new Date() });
  const topbarTree = views.MuseTopbar({ tab: 'today', model });
  const pairBtn = collectElements(topbarTree).find((el) => el.props?.['data-muse-open-mobile-pair']);
  assert.ok(pairBtn, 'MuseTopbar must expose 装进手机 trigger');

  const dialogTree = views.MuseMobilePairDialog({ open: true, pair: rotated.pair });
  const dialogEls = collectElements(dialogTree);
  assert.ok(dialogEls.some((el) => el.props?.['data-muse-mobile-pin'] === rotated.pair.pin));
  assert.ok(dialogEls.some((el) => el.type === 'svg' && el.props?.className === 'muse-pair-qr-svg'));
  assert.ok(dialogEls.some((el) => el.props?.['data-muse-download-platform'] === 'ios'));
  assert.ok(dialogEls.some((el) => el.props?.['data-muse-download-platform'] === 'android'));
  assert.equal(JSON.stringify(dialogTree).includes('dot-mobile-bridge'), false);
});

test('Mobile Companion: cross-platform Tailscale discovery, pairing URI ts param, beacon round-trip, and config preservation', async (t) => {
  const ipv4 = (address) => ({ family: 'IPv4', address, internal: false });
  const ipv6 = (address) => ({ family: 'IPv6', address, internal: false });

  // Windows & Linux Tailscale single-stack adapters + macOS dual-stack utun
  assert.deepEqual(
    listTailscaleAddresses({
      Tailscale: [ipv4('100.88.12.9')],
      tailscale0: [ipv4('100.88.12.10'), ipv6('fd7a:115c:a1e0::99')],
      utun1: [ipv4('100.64.1.3')],
      utun3: [ipv4('100.64.0.1'), ipv6('FD7A:115C:A1E0::1')],
    }),
    ['100.88.12.9', '100.88.12.10', '100.64.0.1', 'fd7a:115c:a1e0::99', 'fd7a:115c:a1e0::1']
  );

  // buildMobilePairUrl includes ts query param
  const pairUri = buildMobilePairUrl({
    pin: '123456',
    lanUrl: 'http://192.168.1.10:58471',
    tailscaleUrl: 'http://100.88.12.9:58471',
    remoteUrl: 'https://demo.trycloudflare.com',
    deviceName: 'MyPC',
  });
  const parsedUri = new URL(pairUri);
  assert.equal(parsedUri.searchParams.get('ts'), 'http://100.88.12.9:58471');
  assert.equal(parsedUri.searchParams.get('lan'), 'http://192.168.1.10:58471');

  // Rendezvous & PIN bootstrap beacons preserve tailscaleUrl and tailscaleUrls
  const published = [];
  const mockFetch = async (url, init) => {
    published.push({ url, body: init.body });
    return new Response('ok', { status: 200 });
  };
  const tokenHex = 'ab'.repeat(32);
  const r1 = await publishRendezvousBeacon({
    bearerTokenHex: tokenHex,
    lanUrl: 'http://192.168.1.10:58471',
    tailscaleUrl: 'http://100.88.12.9:58471',
    tailscaleUrls: ['http://100.88.12.9:58471'],
    remoteUrl: null,
    deviceName: 'WinPC',
    port: 58471,
    fetchImpl: mockFetch,
  });
  assert.equal(r1.ok, true);
  assert.match(r1.topic, /^dotmb1-[0-9a-f]{32}$/);
  const openedEndpoint = openEndpointPayload(published[0].body, tokenHex);
  assert.equal(openedEndpoint.tailscaleUrl, 'http://100.88.12.9:58471');
  assert.deepEqual(openedEndpoint.tailscaleUrls, ['http://100.88.12.9:58471']);

  const r2 = await publishPinBootstrapBeacon({
    pin: '654321',
    expiresAt: Date.now() + 600_000,
    lanUrl: 'http://192.168.1.10:58471',
    tailscaleUrl: 'http://100.88.12.9:58471',
    tailscaleUrls: ['http://100.88.12.9:58471'],
    remoteUrl: null,
    deviceName: 'WinPC',
    fetchImpl: mockFetch,
  });
  assert.equal(r2.ok, true);
  const openedPin = openPinBootstrapPayload(published[1].body, '654321');
  assert.equal(openedPin.tailscaleUrl, 'http://100.88.12.9:58471');
  assert.deepEqual(openedPin.tailscaleUrls, ['http://100.88.12.9:58471']);

  // Config preservation (namedTunnelUrl etc.) & clean separation of lanUrl vs tailscaleUrl
  const tmpDir = makeTempDir();
  const stateDir = path.join(tmpDir, 'dot-mobile-bridge');
  fs.mkdirSync(stateDir, { recursive: true });
  const configPath = path.join(stateDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    port: 0,
    bearerToken: tokenHex,
    pairingPin: '246810',
    pinExpiresAt: Date.now() + 600_000,
    namedTunnelUrl: 'https://named.example.com',
    namedTunnelName: 'dot-named',
    tailscaleUrl: 'http://100.90.1.2:58471',
  }));
  t.mock.method(os, 'networkInterfaces', () => ({
    en0: [ipv4('192.168.50.8')],
    Tailscale: [ipv4('100.99.88.77')],
  }));

  const mobile = createMobileCompanion({
    stateDir,
    port: 0,
    host: '127.0.0.1',
    autoStart: true,
    embeddedServer: true,
    allowLoopbackProbe: false,
    enableBonjour: false,
    enableNotifications: false,
    enableTunnel: false,
    enableRendezvous: true,
    fetchImpl: mockFetch,
  });
  t.after(async () => {
    await mobile.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const started = await mobile.ensureStarted();
  assert.equal(started.active, true);
  const baseUrl = `http://127.0.0.1:${started.port}`;

  const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
  assert.equal(health.lanUrl, `http://192.168.50.8:${started.port}`);
  assert.equal(health.tailscaleUrl, 'http://100.90.1.2:58471');
  assert.equal(health.remoteUrl, 'https://named.example.com');
  assert.equal(health.tunnelReady, true);
  assert.equal(health.lanUrls.some((u) => u.includes('100.99.88.77')), false);

  const pairInfoRes = await mobile.pairInfo();
  assert.equal(pairInfoRes.pair.tailscaleReady, true);
  assert.equal(pairInfoRes.pair.tailscaleUrl, 'http://100.90.1.2:58471');
  assert.ok(new URL(pairInfoRes.pair.qrUrl).searchParams.get('ts'));

  const pairResp = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '246810' }),
  }).then((r) => r.json());
  assert.equal(pairResp.ok, true);
  assert.equal(pairResp.tailscaleUrl, 'http://100.90.1.2:58471');
  assert.equal(pairResp.lanUrl, `http://192.168.50.8:${started.port}`);

  const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(persisted.namedTunnelUrl, 'https://named.example.com');
  assert.equal(persisted.namedTunnelName, 'dot-named');

  assert.equal(resolveCloudflaredDownloadSpec('darwin', 'arm64')?.archive, 'tgz');
  assert.equal(resolveCloudflaredDownloadSpec('win32', 'x64')?.binName, 'cloudflared.exe');
});
