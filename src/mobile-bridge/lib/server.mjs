import { createMeetingRecovery } from './meeting-recovery.mjs';
import { createTaskPages } from './task-page.mjs';
import { createLiveDesk, parseLiveSession } from './live-desk.mjs';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { isIPv6 } from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { URL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  atomicWriteJson,
  computeTokenFingerprint,
  listLanIPv4Addresses,
  listTailscaleAddresses,
  loadOrCreateBridgeConfig,
  recordPairingSuccess,
  rotatePairingPin,
  updateBridgeRemoteUrl,
} from './config.mjs';
import { startBonjourPublisher } from './bonjour.mjs';
import { notifyPairingPin } from './notify.mjs';
import { deriveRendezvousMaterial, publishPinBootstrapBeacon, publishRendezvousBeacon } from './rendezvous.mjs';
import { ensureCloudflaredBinary, findCloudflaredBinary, startQuickTunnel } from './tunnel.mjs';
import { DeviceToolHub, READ_ONLY_BLOCKED_DEVICE_TOOLS } from './device-tool-hub.mjs';
import { DotBridgeStore, sanitizeForMobileText } from './dot-store.mjs';
import { MAX_UPLOAD_ATTACHMENT_BYTES, streamAttachmentResponse } from './media-inbox.mjs';
import { createPeerMesh } from './peer-mesh.mjs';

const requirePkg = createRequire(import.meta.url);
const { version } = fs.existsSync(new URL('../package.json', import.meta.url))
  ? requirePkg('../package.json')
  : requirePkg('../../../package.json');

const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, X-File-Name, X-Attachment-Id, X-Stored-File-Name, X-Attachment-Created-At, X-Attachment-Kind, X-Source-Tag, X-Dot-Peer-Id, X-Dot-Peer-Ts, X-Dot-Peer-Nonce, X-Dot-Peer-Signature';

function sendJson(res, status, payload, req = null) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptEncoding = String((req ?? res?.req)?.headers?.['accept-encoding'] || '').toLowerCase();
  const baseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  };
  if (raw.length >= 1024 && /\bgzip\b/.test(acceptEncoding)) {
    const gz = gzipSync(raw, { level: 6 });
    res.writeHead(status, {
      ...baseHeaders,
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(gz.length),
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    ...baseHeaders,
    'Content-Length': String(raw.length),
  });
  res.end(raw);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readSessionId(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new Error('会话标识无效');
  return value.trim() || null;
}

function readOperationId(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) throw new Error('请求标识无效');
  return value;
}

// This distribution has no hardware gateway. A local status read must
// distinguish that from a broken bridge without opening another listener.
const LOCAL_HARDWARE_STATUS = new Set(['/api/tab5/status', '/api/smarthome/status']);

const LOOPBACK_ONLY_ROUTES = new Set([
  ...LOCAL_HARDWARE_STATUS,
  '/api/task-page/owner',
  '/api/mcp/device-call',
  '/api/butler/tool',
  '/api/inbox/push',
]);

const REMOTE_MOBILE_EXACT_ROUTES = Object.freeze({
  GET: new Set([
    '/api/health',
    '/api/bootstrap',
    '/api/events',
    '/api/safari/workspaces',
    '/api/sessions',
    '/api/cross-agent/sessions',
    '/api/onboarding/proposals',
    '/api/outputs/archive',
    '/api/library',
    '/api/micro-cards',
    '/api/diagnostics/delegation-ledger',
    '/api/connectors',
    '/api/connectors/super-productivity',
    '/api/workers/status',
    '/api/actions/pending',
    '/api/device/capabilities',
    '/api/settings/power-guard',
    '/api/peers',
  ]),
  POST: new Set([
    '/api/task-page',
    '/api/meetings',
    '/api/pair',
    '/api/pair/request-pin',
    '/api/settings/power-guard',
    '/api/peers/pin',
    '/api/peers/pair',
    '/api/peers/exchange',
    '/api/peer-node/inspection-balance',
    '/api/attachments/upload',
    '/api/onboarding/accept-proposal',
    '/api/library/save',
    '/api/library/organize',
    '/api/micro-cards/propose',
    '/api/sessions',
    '/api/schedule/create',
    '/api/connectors/toggle',
    '/api/connectors/super-productivity',
    '/api/reminders',
    '/api/today/act',
    '/api/undo',
    '/api/command',
    '/api/chat/stream',
    '/api/widgets/act',
    '/api/routines',
    '/api/proactive/tick',
    '/api/review/retry',
    '/api/proactive/settings',
    '/api/proactive/insight',
    '/api/proactive/dream',
    '/api/messages/read',
    '/api/suggestions/accept',
    '/api/suggestions/dismiss',
    '/api/presence',
    '/api/health/background/dismiss',
    '/api/push/register',
    '/api/memory/traits',
    '/api/memory/items',
    '/api/memory/notes',
    '/api/apple/sync',
    '/api/device/sync',
    '/api/device/capabilities',
    '/api/device/tool-result',
    '/api/rhythm',
    '/api/offline/flush',
    '/api/solo/merge',
  ]),
});

const REMOTE_MOBILE_PATTERN_ROUTES = Object.freeze([
  { methods: new Set(['GET', 'HEAD']), pattern: /^\/api\/attachments\/[^/]+$/ },
  { methods: new Set(['GET']), pattern: /^\/api\/outputs\/[^/]+$/ },
  { methods: new Set(['GET', 'POST', 'DELETE']), pattern: /^\/api\/library\/[^/]+$/ },
  { methods: new Set(['GET']), pattern: /^\/api\/sessions\/[^/]+$/ },
  { methods: new Set(['GET']), pattern: /^\/api\/actions\/[^/]+$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/cross-agent\/sessions\/[^/]+\/(dismiss|handoff|continue|link|new)$/ },
  { methods: new Set(['GET']), pattern: /^\/api\/cross-agent\/sessions\/[^/]+\/history$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/micro-cards\/[^/]+\/(refresh|pin|approve|status|share-wechat)$/ },
  { methods: new Set(['DELETE']), pattern: /^\/api\/micro-cards\/[^/]+$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/sessions\/[^/]+\/(control|questions\/answer)$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/dossiers\/[^/]+\/(steer|act)$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/actions\/[^/]+\/confirm$/ },
  { methods: new Set(['POST', 'DELETE']), pattern: /^\/api\/peers\/[^/]+$/ },
  { methods: new Set(['POST']), pattern: /^\/api\/peers\/[^/]+\/probe$/ },
  { methods: new Set(['GET', 'POST']), pattern: /^\/api\/peers\/[^/]+\/outbox$/ },
  { methods: new Set(['GET', 'HEAD', 'POST']), pattern: /^\/api\/peer-node\/(?:health|activity|delta|delta-ack|merge-back|chat|push|outbox-deliver|outbox-ack|sessions|outputs|live|workspaces|inbox-upload|inbox-push|attachments|attachments-missing|unpair)(?:\/[^/]+)?$/ },
]);

export function isAllowedRemoteMobileRoute(method, pathname) {
  const m = String(method || '').toUpperCase();
  const p = String(pathname || '');
  if (!p || p.includes('\0') || p.includes('\\') || /(^|\/)\.\.(\/|$)/.test(p) || /%2e/i.test(p)) {
    return false;
  }
  let decoded = p;
  try {
    decoded = decodeURIComponent(p);
  } catch {
    return false;
  }
  if (decoded.includes('\0') || decoded.includes('\\') || /(^|\/)(\.\.|\.)(\/|$)/.test(decoded)) {
    return false;
  }
  if (LOOPBACK_ONLY_ROUTES.has(p)) return false;
  if (REMOTE_MOBILE_EXACT_ROUTES[m]?.has(p)) return true;
  return REMOTE_MOBILE_PATTERN_ROUTES.some((entry) => entry.methods.has(m) && entry.pattern.test(p));
}

function safeTimingEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isStrictLoopbackRequest(req) {
  if (
    req.headers['cf-connecting-ip'] ||
    req.headers['cf-ray'] ||
    req.headers['x-forwarded-for'] ||
    req.headers['forwarded'] ||
    req.headers['x-real-ip']
  ) {
    return false;
  }
  const rawAddr = String(req.socket?.remoteAddress || '').trim();
  if (!rawAddr) return false;
  const ipv4Candidate = rawAddr.toLowerCase().startsWith('::ffff:')
    ? rawAddr.slice(7)
    : rawAddr;
  if (ipv4Candidate === '127.0.0.1') return true;
  return rawAddr.split('%')[0].toLowerCase() === '::1';
}

function isLanOrLoopbackRequest(req) {
  if (
    req.headers['cf-connecting-ip'] ||
    req.headers['cf-ray'] ||
    req.headers['x-forwarded-for']
  ) {
    return false;
  }
  const rawAddr = String(req.socket?.remoteAddress || '').trim();
  if (!rawAddr) return false;
  const ipv4Candidate = rawAddr.toLowerCase().startsWith('::ffff:')
    ? rawAddr.slice(7)
    : rawAddr;
  const ipv4Parts = ipv4Candidate.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d+$/.test(p))) {
    const [a, b] = ipv4Parts.map(Number);
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const normalizedV6 = rawAddr.split('%')[0].toLowerCase();
  if (normalizedV6 === '::1') return true;
  if (normalizedV6.startsWith('fe80:') || normalizedV6.startsWith('fc') || normalizedV6.startsWith('fd')) {
    return true;
  }
  return false;
}

export function createDotMobileServer({
  stateDir,
  dshHome,
  port,
  enableBonjour = true,
  enableTunnel = true,
  enableRendezvous = true,
  enableNotifications = true,
  fetchImpl = globalThis.fetch,
  modelStep,
  execOverrides,
  dshRunner,
  proactive,
  wechatAuthRoot = null,
  dotMemoryHome = undefined,
  codexHome = undefined,
  liveOptions = {},
  peerOptions = {},
  streamKeepaliveMs = 15_000,
} = {}) {
  const loaded = loadOrCreateBridgeConfig(stateDir);
  let config = loaded.config;
  const resolvedStateDir = loaded.stateDir;

  const configPath = loaded.configPath;
  let configMtimeMs = 0;
  const refreshConfigMtime = () => {
    try {
      configMtimeMs = fs.statSync(configPath).mtimeMs;
    } catch {
      configMtimeMs = 0;
    }
  };
  refreshConfigMtime();
  const ensureLatestConfig = ({ rotateExpiredPin = false } = {}) => {
    let diskMtime = 0;
    try {
      diskMtime = fs.statSync(configPath).mtimeMs;
    } catch {
      diskMtime = 0;
    }
    if (diskMtime !== configMtimeMs || (rotateExpiredPin && config.pinExpiresAt <= Date.now())) {
      config = loadOrCreateBridgeConfig(resolvedStateDir).config;
      refreshConfigMtime();
    }
    return config;
  };
  const listenPort = Number(port ?? config.port);

  const sseClients = new Set();
  const deviceToolHub = new DeviceToolHub();
  const store = new DotBridgeStore({
    stateDir: resolvedStateDir,
    dshHome,
    fetchImpl,
    modelStep,
    execOverrides,
    dshRunner,
    proactive,
    getBearerToken: () => config.bearerToken,
    hasActiveMobileClients: () => sseClients.size > 0,
    wechatAuthRoot,
    dotMemoryHome,
    codexHome,
    deviceToolHub,
  });
  // A separate Harness profile must not discover the user's personal AG/Qoder bridge unless explicitly pointed via env/options.
  const useHostAg = dshHome && path.resolve(dshHome) === path.resolve(os.homedir(), '.dsh');
  const explicitAgDir = process.env.AG_MOBILE_STATE_DIR && path.resolve(process.env.AG_MOBILE_STATE_DIR) !== path.resolve(os.homedir(), '.gemini', 'ag-mobile-bridge')
    ? path.resolve(process.env.AG_MOBILE_STATE_DIR)
    : null;
  const defaultAgConfig = useHostAg
    ? path.join(process.env.AG_MOBILE_STATE_DIR || path.join(os.homedir(), '.gemini', 'ag-mobile-bridge'), 'config.json')
    : (explicitAgDir ? path.join(explicitAgDir, 'config.json') : null);
  const resolvedAgConfig = liveOptions.agConfig !== undefined ? liveOptions.agConfig : defaultAgConfig;
  const explicitQoderDir = process.env.QODER_MOBILE_STATE_DIR && path.resolve(process.env.QODER_MOBILE_STATE_DIR) !== path.resolve(os.homedir(), '.qoder-mobile-bridge')
    ? path.resolve(process.env.QODER_MOBILE_STATE_DIR)
    : null;
  const defaultQoderConfig = useHostAg
    ? path.join(process.env.QODER_MOBILE_STATE_DIR || path.join(os.homedir(), '.qoder-mobile-bridge'), 'config.json')
    : (explicitQoderDir ? path.join(explicitQoderDir, 'config.json') : null);
  const resolvedQoderConfig = peerOptions.qoderConfig !== undefined ? peerOptions.qoderConfig : defaultQoderConfig;

  const liveDesk = createLiveDesk({
    agConfig: resolvedAgConfig,
    ...liveOptions,
    stateDir: resolvedStateDir,
    getToken: () => ensureLatestConfig().bearerToken,
    codexHome: store.codexHome,
  });
  const meetings = createMeetingRecovery({stateDir:resolvedStateDir});
  const taskPages = createTaskPages({
    identity: () => {
      const c = ensureLatestConfig();
      return [c.bearerToken,c.pairedCount,c.lastPairedAt].join(':');
    },
    announce: () => {
      if (enableNotifications) void store.pushInboxDelivery({
        title:'任务网页等你处理', text:'电脑上的任务已暂停。请在已配对设备上核对站点，处理后交还原任务。',
        source:'task-page', skipWeChatFallback:true,
      }).catch(()=>{});
    },
  });
  store.startWatchingDsh();

  const pairAttemptsByKey = new Map();

  const currentLanUrls = () => {
    const ips = listLanIPv4Addresses();
    return ips.map((ip) => `http://${ip}:${actualPort()}`);
  };

  let boundPort = listenPort;
  let boundHost = '::';
  const butlerEndpointPath = path.join(resolvedStateDir, 'butler-endpoint.json');
  const actualPort = () => boundPort;
  const connectionUrls = () => {
    const lanUrls = currentLanUrls();
    const detectedTailscale = listTailscaleAddresses().map((ip) =>
      `http://${isIPv6(ip) ? `[${ip}]` : ip}:${actualPort()}`);
    const overrideRaw = String(process.env.DOT_TAILSCALE_URL || config.tailscaleUrl || '').trim();
    const override = /^https?:\/\/[^/\s]+/i.test(overrideRaw) ? overrideRaw.replace(/\/+$/, '') : null;
    const tailscaleUrls = [...new Set([...(override ? [override] : []), ...detectedTailscale])];
    const remoteUrl = config.namedTunnelUrl || config.remoteUrl || null;
    return {
      lanUrl: lanUrls[0] || null, lanUrls,
      tailscaleUrl: tailscaleUrls[0] || null, tailscaleUrls, remoteUrl,
      reachableUrls: [...new Set([...lanUrls, ...tailscaleUrls, ...(remoteUrl ? [remoteUrl] : [])])],
    };
  };

  const broadcastSseEvent = (eventName, payload) => {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  let serverStopped = false;
  let broadcastTimer = null;
  let broadcastFailures = 0;
  const flushBroadcastSnapshot = () => {
    broadcastTimer = null;
    if (sseClients.size === 0 || serverStopped) return;
    // Timer callbacks run outside the HTTP error boundary. A file can disappear
    // between directory enumeration and read, or serialization itself can fail.
    try {
      broadcastSseEvent('snapshot', store.getSnapshot({ deviceName: config.deviceName }));
      broadcastFailures = 0;
    } catch {
      broadcastFailures += 1;
      if (broadcastFailures === 1) console.warn('[dot] Snapshot broadcast failed, retrying');
      if (broadcastFailures <= 3 && !broadcastTimer && !serverStopped && sseClients.size) {
        broadcastTimer = setTimeout(flushBroadcastSnapshot, 200 * 2 ** (broadcastFailures - 1));
        broadcastTimer.unref?.();
      } else if (broadcastFailures > 3) {
        console.warn('[dot] Snapshot retries exhausted, waiting for the next change');
        broadcastFailures = 0;
      }
    }
  };
  const broadcastSnapshot = () => {
    if (sseClients.size === 0 || serverStopped) return;
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(flushBroadcastSnapshot, 40);
    broadcastTimer.unref?.();
  };

  store.on(store.supportsDirtyEvent ? 'dirty' : 'change', broadcastSnapshot);
  store.on('approval_staged', (widget) => broadcastSseEvent('approval_staged', widget));
  store.on('approval_resolved', (widget) => broadcastSseEvent('approval_resolved', widget));

  const peerMesh = createPeerMesh({
    stateDir: resolvedStateDir,
    version,
    getSelfInfo: () => ({
      deviceName: ensureLatestConfig().deviceName,
      port: actualPort(),
      loopbackBound: boundHost === '127.0.0.1' || boundHost === '::1',
      ...connectionUrls(),
    }),
    getHubBearerToken: () => ensureLatestConfig().bearerToken,
    store,
    localLiveDesk: liveDesk,
    agConfig: resolvedAgConfig,
    qoderConfig: resolvedQoderConfig,
    qoderBridgeUrl: peerOptions.qoderBridgeUrl || null,
    qoderBridgeToken: peerOptions.qoderBridgeToken || null,
    fetchImpl: peerOptions.fetchImpl || fetchImpl,
    ...(peerOptions.syncIntervalMs !== undefined ? { syncIntervalMs: peerOptions.syncIntervalMs } : {}),
    ...(peerOptions.pushDebounceMs !== undefined ? { pushDebounceMs: peerOptions.pushDebounceMs } : {}),
    ...(peerOptions.leaseTtlMs !== undefined ? { leaseTtlMs: peerOptions.leaseTtlMs } : {}),
    ...(peerOptions.probeTimeoutMs !== undefined ? { probeTimeoutMs: peerOptions.probeTimeoutMs } : {}),
    onMeshChanged: broadcastSnapshot,
  });
  store.attachPeerMesh(peerMesh);

  let beaconSyncPromise = Promise.resolve();
  const runSyncBeacons = async (remoteUrlOverride) => {
    if (!enableRendezvous) return;
    const urls = connectionUrls();
    const lanUrl = urls.lanUrl || `http://127.0.0.1:${actualPort()}`;
    const remoteUrl = remoteUrlOverride ?? urls.remoteUrl ?? null;
    await publishRendezvousBeacon({
      bearerTokenHex: config.bearerToken,
      lanUrl,
      tailscaleUrl: urls.tailscaleUrl,
      tailscaleUrls: urls.tailscaleUrls,
      remoteUrl,
      deviceName: config.deviceName,
      port: actualPort(),
      fetchImpl,
    });
    if (config.pinExpiresAt > Date.now()) {
      await publishPinBootstrapBeacon({
        pin: config.pairingPin,
        expiresAt: config.pinExpiresAt,
        lanUrl,
        tailscaleUrl: urls.tailscaleUrl,
        tailscaleUrls: urls.tailscaleUrls,
        remoteUrl,
        deviceName: config.deviceName,
        fetchImpl,
      });
    }
  };
  const syncBeacons = (remoteUrlOverride) => {
    const next = beaconSyncPromise
      .catch(() => {})
      .then(() => runSyncBeacons(remoteUrlOverride));
    beaconSyncPromise = next;
    return next;
  };

  const checkRateLimit = (req) => {
    // Use real socket address + CF-Connecting-IP together so forged X-Forwarded-For cannot bypass rate limit
    const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
    const sockIp = String(req.socket?.remoteAddress || 'unknown');
    const key = cfIp ? `cf:${cfIp}` : `sock:${sockIp}`;
    const now = Date.now();
    const record = pairAttemptsByKey.get(key) || { count: 0, resetAt: now + 60_000 };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + 60_000;
    }
    record.count += 1;
    pairAttemptsByKey.set(key, record);
    return record.count <= 8;
  };

  const isAuthorized = (req, urlObj) => {
    const authHeader = String(req.headers.authorization || '');
    const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryToken = urlObj.searchParams.get('token') || '';
    const candidate = headerToken || queryToken;
    if (!candidate) return false;
    return safeTimingEqualString(candidate.toLowerCase(), ensureLatestConfig().bearerToken.toLowerCase());
  };

  // Aggregate only. Do not retain identifiers, headers, query strings or payloads.
  const remoteSync = { bootstrap: 0, events: 0, library: 0, device: 0, sessions: 0 };
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    if (!isStrictLoopbackRequest(req)) {
      if (LOOPBACK_ONLY_ROUTES.has(pathname)) {
        sendJson(res, 403, { ok: false, code: 'loopback_only', error: 'Forbidden: loopback only' }, req);
        return;
      }
      if (!isAllowedRemoteMobileRoute(req.method, pathname)) {
        sendJson(res, 404, { ok: false, code: 'route_not_allowed_remote', error: 'Not Found' }, req);
        return;
      }
    }

    try {
      // Public unauthenticated health probe (never exposes secrets)
      if (req.method === 'GET' && pathname === '/api/health') {
        ensureLatestConfig({ rotateExpiredPin: false });
        const urls = connectionUrls();
        sendJson(res, 200, {
          ok: true,
          app: 'dot-mobile-bridge',
          version,
          deviceName: config.deviceName,
          port: actualPort(),
          fingerprint: computeTokenFingerprint(config.bearerToken),
          ...urls,
          paired: Boolean(config.lastPairedAt || Number(config.pairedCount || 0) > 0),
          pairedCount: Number(config.pairedCount || 0),
          lastPairedAt: config.lastPairedAt || null,
          dshDetected: store.isDshDetected(),
          tunnelMode: tunnelHandle?.getMode?.() || (config.namedTunnelUrl ? 'named' : 'quick'),
          tunnelReady: Boolean(urls.remoteUrl),
          tunnelVerified: Boolean(tunnelHandle?.isVerified?.()),
          powerGuard: store.getPowerGuardStatus(),
          backgroundHealth: store.getBackgroundHealthSummary(),
          ...store.getHealthActivityCounts(),
        });
        return;
      }

      // LAN-only convenience trigger: asks Mac to display/refresh the 6-digit PIN locally (never returns the PIN in HTTP)
      if (req.method === 'POST' && pathname === '/api/pair/request-pin') {
        if (!isLanOrLoopbackRequest(req)) {
          sendJson(res, 403, {
            ok: false,
            error: '仅支持同一局域网触发 Mac 弹窗提醒。远程配对请在 Mac 的 DSH Dot 点「连手机」，查看 6 位配对码',
          });
          return;
        }
        if (!checkRateLimit(req)) {
          sendJson(res, 429, { ok: false, error: '请求过于频繁，请稍候一分钟再试' });
          return;
        }
        const body = await readJsonBody(req);
        ensureLatestConfig({ rotateExpiredPin: true });
        if (body?.rotate === true || config.pinExpiresAt <= Date.now()) {
          config = rotatePairingPin(resolvedStateDir);
          refreshConfigMtime();
        }
        syncBeacons().catch(() => {});
        const notifyRes =
          body?.silent === true
            ? { ok: false, skipped: true }
            : await notifyPairingPin({
                pin: config.pairingPin,
                deviceName: config.deviceName,
                devicePlatform: body?.platform || body?.devicePlatform || '',
                dryRun: !enableNotifications,
              });
        sendJson(res, 200, {
          ok: true,
          notified: Boolean(notifyRes?.ok),
          deviceName: config.deviceName,
          expiresAt: config.pinExpiresAt,
          message: '已在 Mac 上弹出配对提示。也可在 DSH Dot 右上角点「连手机」，查看 6 位码或扫码',
        });
        return;
      }

      // 6-digit PIN pairing exchange
      if (req.method === 'POST' && pathname === '/api/pair') {
        if (!checkRateLimit(req)) {
          sendJson(res, 429, { ok: false, error: '尝试过于频繁，请稍候一分钟再试' });
          return;
        }
        const body = await readJsonBody(req);
        // Reload config from disk in case Desktop DSH Dot or CLI rotated PIN
        ensureLatestConfig({ rotateExpiredPin: true });
        const submittedPin = String(body?.pin ?? '').trim();
        if (!/^\d{6}$/.test(submittedPin)) {
          sendJson(res, 400, { ok: false, error: '请输入完整的 6 位数字配对码' });
          return;
        }
        if (config.pinExpiresAt <= Date.now()) {
          config = rotatePairingPin(resolvedStateDir);
          refreshConfigMtime();
          sendJson(res, 401, { ok: false, error: '配对码已过期，电脑端已自动刷新新码' });
          return;
        }
        if (!safeTimingEqualString(submittedPin, config.pairingPin)) {
          sendJson(res, 401, { ok: false, error: '6 位配对码不匹配，请核对电脑端显示的数字' });
          return;
        }

        config = recordPairingSuccess(resolvedStateDir, { deviceName: body?.deviceName });
        refreshConfigMtime();
        const { topic: rendezvousTopic } = deriveRendezvousMaterial(config.bearerToken);
        const urls = connectionUrls();
        sendJson(res, 200, {
          ok: true,
          token: config.bearerToken,
          fingerprint: computeTokenFingerprint(config.bearerToken),
          deviceName: config.deviceName,
          port: actualPort(),
          ...urls,
          lanUrl: urls.lanUrl || (urls.tailscaleUrl ? null : `http://127.0.0.1:${actualPort()}`),
          rendezvousTopic,
          snapshot: store.getSnapshot({ deviceName: config.deviceName }),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mcp/device-call') {
        if (!isStrictLoopbackRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'Forbidden: loopback only' });
          return;
        }
        if (!isAuthorized(req, urlObj)) {
          sendJson(res, 401, { ok: false, error: '凭证已失效' });
          return;
        }
        const body = await readJsonBody(req, 512 * 1024);
        const op = String(body?.op || '').trim();
        if (op === 'capabilities') {
          sendJson(res, 200, {
            ok: true,
            bridgeVersion: version,
            deviceName: config.deviceName,
            paired: Boolean(config.pairedCount > 0 || config.lastPairedAt),
            pairedCount: Number(config.pairedCount || 0),
            lastPairedAt: config.lastPairedAt || null,
            apns: store.getPushDeliveryStatus(),
            ...deviceToolHub.listCapabilities(),
          });
          return;
        }
        if (op === 'invoke') {
          const tool = String(body?.tool || '').trim();
          if (!tool) {
            sendJson(res, 400, { ok: false, code: 'invalid_request', error: '缺少 tool 参数' });
            return;
          }
          if (READ_ONLY_BLOCKED_DEVICE_TOOLS.has(tool)) {
            sendJson(res, 403, {
              ok: false,
              code: 'approval_required',
              error: `写入操作「${tool}」受 Sentinel 安全门保护，请使用 stage_approval 在手机端准奏`,
            });
            return;
          }
          const out = await deviceToolHub.invokeTool({
            tool,
            args: body?.args && typeof body.args === 'object' ? body.args : {},
            timeoutMs: body?.timeoutMs,
            preferredClientId: body?.preferredClientId || null,
          });
          sendJson(res, out?.ok === false && out?.code === 'invalid_request' ? 400 : 200, out);
          return;
        }
        if (op === 'stage_approval') {
          const out = await store.stageMcpApproval({
            expiresAt: body?.expiresAt,
            actionType: body?.actionType || 'mcp_approval',
            title: body?.title || '外部协作拍板请求',
            summary: body?.summary || '',
            body: body?.body || '',
            primaryLabel: body?.primaryLabel || '准奏',
            riskLevel: body?.riskLevel || 'high',
            caller: body?.caller || 'external_agent',
            fields: body?.fields || null,
            payload: body?.payload || {},
          });
          sendJson(res, 200, out);
          return;
        }
        if (op === 'get_action') {
          const actionId = String(body?.actionId || '').trim();
          if (!actionId) {
            sendJson(res, 400, { ok: false, error: '缺少 actionId' });
            return;
          }
          const action = store.getPendingAction(actionId);
          if (!action) {
            sendJson(res, 404, { ok: false, error: '未找到该动作' });
            return;
          }
          sendJson(res, 200, { ok: true, action });
          return;
        }
        if (op === 'cancel_action') {
          const actionId = String(body?.actionId || '').trim();
          if (!actionId) {
            sendJson(res, 400, { ok: false, error: '缺少 actionId' });
            return;
          }
          const out = await store.confirmPendingAction({ actionId, decision: 'cancel' });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        sendJson(res, 400, { ok: false, error: '未知 MCP op' });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/butler/tool') {
        if (!isStrictLoopbackRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'Forbidden: loopback only' });
          return;
        }
        const authHeader = String(req.headers.authorization || '');
        const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!headerToken || !safeTimingEqualString(headerToken.toLowerCase(), config.bearerToken.toLowerCase())) {
          sendJson(res, 401, { ok: false, error: '凭证已失效' });
          return;
        }
        const body = await readJsonBody(req, 512 * 1024);
        const turnId = typeof req.headers['x-dot-turn-id'] === 'string' && req.headers['x-dot-turn-id'].trim()
          ? req.headers['x-dot-turn-id'].trim()
          : null;
        const out = await store.handleButlerToolCall(body, { turnId });
        sendJson(res, out?.status === 400 ? 400 : 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/inbox/push') {
        if (!isStrictLoopbackRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'Forbidden: loopback only' });
          return;
        }
        const authHeader = String(req.headers.authorization || '');
        const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (!headerToken || !safeTimingEqualString(headerToken.toLowerCase(), config.bearerToken.toLowerCase())) {
          sendJson(res, 401, { ok: false, error: '凭证已失效' });
          return;
        }
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const out = await store.pushInboxDelivery(body || {});
        sendJson(res, out?.status === 400 ? 400 : 200, out);
        return;
      }

      // Peer one-time 6-digit PIN exchange (rate-limited & constant-time PIN verified; handled before mobile Bearer gate)
      if (req.method === 'POST' && pathname === '/api/peers/exchange') {
        const clientKey = String(req.headers['cf-connecting-ip'] || req.socket?.remoteAddress || 'unknown');
        const body = await readJsonBody(req, 64 * 1024);
        const out = await peerMesh.exchangePin({
          pin: body?.pin,
          hubInfo: body?.hubInfo,
          label: body?.label,
          preferPeerForWorkstation: body?.preferPeerForWorkstation,
          clientKey,
        });
        const { status = 200, ...payload } = out;
        sendJson(res, status, payload, req);
        return;
      }

      // Disjoint Peer-to-Peer authenticated mesh plane (`dot-peer-v1` HMAC + Bearer `peerToken`; loopback never bypasses)
      if (pathname.startsWith('/api/peer-node/')) {
        await peerMesh.handlePeerNodeRequest(req, res, urlObj, { sendJson });
        return;
      }

      // Require Bearer token for all routes below
      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { ok: false, code: 'unauthorized', error: '凭证已失效，请在「连接」页重新配对电脑' });
        return;
      }

      if (isStrictLoopbackRequest(req) && req.method === 'GET' && pathname === '/api/diagnostics/mobile-sync') {
        sendJson(res, 200, { ...remoteSync, streams: sseClients.size }, req);
        return;
      }
      if (!isStrictLoopbackRequest(req)) {
        if (pathname === '/api/bootstrap') remoteSync.bootstrap++;
        if (pathname === '/api/events') remoteSync.events++;
        if (pathname === '/api/library') remoteSync.library++;
        if (pathname.startsWith('/api/device')) remoteSync.device++;
        if (pathname === '/api/sessions') remoteSync.sessions++;
      }

      // Stage 31: Opt-in Always-On AC Host Power Guard Settings
      if (pathname === '/api/settings/power-guard') {
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, powerGuard: store.getPowerGuardStatus() }, req);
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 16 * 1024);
          const powerGuard = store.updatePowerGuardSettings({
            ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body?.alwaysOnAc === 'boolean' ? { alwaysOnAc: body.alwaysOnAc } : {}),
          });
          sendJson(res, 200, { ok: true, powerGuard }, req);
          return;
        }
      }

      // Stage 31: Hub <-> Peer Control Plane (`/api/peers*`)
      if (req.method === 'GET' && pathname === '/api/peers') {
        sendJson(res, 200, peerMesh.listPeers(), req);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/peers/pin') {
        const body = await readJsonBody(req, 16 * 1024);
        sendJson(res, 200, peerMesh.generatePin({ rotate: body?.rotate !== false }), req);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/peers/pair') {
        const body = await readJsonBody(req, 32 * 1024);
        const out = await peerMesh.pairPeer({
          baseUrl: body?.baseUrl,
          pin: body?.pin,
          label: body?.label,
          preferPeerForWorkstation: body?.preferPeerForWorkstation,
        });
        const { status = 200, ...payload } = out;
        sendJson(res, status, payload, req);
        return;
      }
      const peerProbeMatch = pathname.match(/^\/api\/peers\/([^/]+)\/probe$/);
      if (req.method === 'POST' && peerProbeMatch) {
        const peerId = decodeURIComponent(peerProbeMatch[1]);
        const out = await peerMesh.probePeer(peerId);
        const { status = 200, ...payload } = out;
        sendJson(res, status, payload, req);
        return;
      }
      const peerOutboxMatch = pathname.match(/^\/api\/peers\/([^/]+)\/outbox$/);
      if (peerOutboxMatch) {
        const peerId = decodeURIComponent(peerOutboxMatch[1]);
        if (req.method === 'GET') {
          sendJson(res, 200, peerMesh.listOutbox(peerId), req);
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 128 * 1024);
          const out = await peerMesh.enqueueOrDeliverOutbox(peerId, body || {});
          const { status = 200, ...payload } = out;
          sendJson(res, status, payload, req);
          return;
        }
      }
      const peerSingleMatch = pathname.match(/^\/api\/peers\/([^/]+)$/);
      if (peerSingleMatch && !['pin', 'pair', 'exchange'].includes(peerSingleMatch[1])) {
        const peerId = decodeURIComponent(peerSingleMatch[1]);
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 32 * 1024);
          const out = peerMesh.updatePeer(peerId, body || {});
          const { status = 200, ...payload } = out;
          sendJson(res, status, payload, req);
          return;
        }
        if (req.method === 'DELETE') {
          const out = await peerMesh.removePeer(peerId);
          const { status = 200, ...payload } = out;
          sendJson(res, status, payload, req);
          return;
        }
      }

      if (req.method === 'POST' && ['/api/task-page','/api/task-page/owner','/api/meetings'].includes(pathname)) {
        const local = pathname.endsWith('/owner');
        const trusted = () => !req.headers.origin && !urlObj.search &&
          safeTimingEqualString(req.headers.authorization || '', 'Bearer ' + ensureLatestConfig().bearerToken);
        if (!trusted() || (local && !isStrictLoopbackRequest(req))) {
          sendJson(res,403,{ok:false,code:'native_only'});
          return;
        }
        const body = await readJsonBody(req,local ? 3*1024*1024 : 8192);
        if (!trusted()) {sendJson(res,403,{ok:false,code:'pair_again'});return;}
        try {
          const result = pathname==='/api/meetings' ? meetings.handle(body || {})
            : local ? taskPages.producer(body || {}) : taskPages.mobile(body || {});
          sendJson(res,200,{ok:true,...result});
        } catch (err) {
          sendJson(res,err.status || 400,{ok:false,code:err.status ? err.code : 'invalid_request'});
        }
        return;
      }

      if (req.method === 'GET' && LOCAL_HARDWARE_STATUS.has(pathname)) {
        sendJson(res, 200, { ok: true, supported: false, enabled: false, reason: 'not_included' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        await store.warmReadCacheAsync?.({ shouldStop: () => serverStopped });
        if (serverStopped || res.writableEnded || req.destroyed) return;
        const { topic: rendezvousTopic } = deriveRendezvousMaterial(config.bearerToken);
        sendJson(res, 200, {
          ok: true,
          connection: {
            deviceName: config.deviceName,
            port: actualPort(),
            ...connectionUrls(),
            rendezvousTopic,
          },
          snapshot: store.getSnapshot({ deviceName: config.deviceName }),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        await store.warmReadCacheAsync?.({ shouldStop: () => serverStopped });
        if (serverStopped || res.writableEnded || req.destroyed) return;
        const initial = store.getSnapshot({ deviceName: config.deviceName });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
        sseClients.add(res);
        const clientId = deviceToolHub.registerClient({
          clientId: urlObj.searchParams.get('clientId') || randomUUID(),
          res,
          platform: urlObj.searchParams.get('platform') || 'ios',
          deviceName: urlObj.searchParams.get('deviceName') || config.deviceName,
          appVersion: urlObj.searchParams.get('appVersion') || '',
          osVersion: urlObj.searchParams.get('osVersion') || '',
        });
        const keepaliveTimer = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {}
        }, 20_000);
        keepaliveTimer.unref?.();
        res.on('close', () => {
          clearInterval(keepaliveTimer);
          sseClients.delete(res);
          deviceToolHub.unregisterClient(clientId, res);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/attachments/upload') {
        const rawHeaderName = String(req.headers['x-file-name'] || '').trim();
        let decodedHeaderName = rawHeaderName;
        if (rawHeaderName) {
          try {
            decodedHeaderName = decodeURIComponent(rawHeaderName);
          } catch {
            decodedHeaderName = rawHeaderName;
          }
        }
        const rawFileName = decodedHeaderName || urlObj.searchParams.get('fileName') || 'attachment.bin';
        const kind = String(req.headers['x-attachment-kind'] || urlObj.searchParams.get('kind') || 'auto').trim();
        const rawMime = String(req.headers['content-type'] || urlObj.searchParams.get('mimeType') || '').split(';')[0].trim();
        const mimeType = rawMime === 'application/octet-stream' && urlObj.searchParams.get('mimeType')
          ? String(urlObj.searchParams.get('mimeType')).split(';')[0].trim()
          : rawMime;
        const sourceTag = String(req.headers['x-source-tag'] || urlObj.searchParams.get('sourceTag') || 'mobile_upload').trim();
        const contentLen = Number(req.headers['content-length']);
        if (Number.isFinite(contentLen) && contentLen > MAX_UPLOAD_ATTACHMENT_BYTES) {
          req.resume();
          sendJson(res, 413, { ok: false, error: '单个文件需小于 50MB' });
          return;
        }
        try {
          const attachment = await store.ingestUploadedAttachmentStream({
            stream: req,
            fileName: rawFileName,
            kind,
            mimeType,
            sourceTag,
          });
          sendJson(res, 200, { ok: true, attachment }, req);
        } catch (err) {
          const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
          sendJson(res, status, { ok: false, error: sanitizeForMobileText(err?.message, '附件上传失败') });
        }
        return;
      }

      const attachmentMatch = pathname.match(/^\/api\/attachments\/([^/]+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && attachmentMatch) {
        const requestedFileName = decodeURIComponent(attachmentMatch[1]);
        const forceDownload = urlObj.searchParams.get('download') === '1';
        const fileInfo = store.resolveAttachmentStream(requestedFileName);
        if (fileInfo) {
          streamAttachmentResponse(req, res, fileInfo, { forceDownload });
          return;
        }
        if (peerMesh.hasPeers()) {
          const handledByPeer = await peerMesh.tryServeOrProxyPeerAttachment(req, res, requestedFileName, {
            forceDownload,
            sendJson,
          });
          if (handledByPeer) return;
        }
        if (req.method === 'HEAD') {
          res.writeHead(404);
          res.end();
        } else {
          sendJson(res, 404, { ok: false, error: '未找到该附件' });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/safari/workspaces') {
        sendJson(res, 200, {
          ok: true,
          deviceName: config.deviceName,
          workspaces: store.listAuthorizedWorkspaces(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        await store.warmReadCacheAsync?.({ shouldStop: () => serverStopped });
        if (serverStopped || res.writableEnded || req.destroyed) return;
        sendJson(res, 200, store.listAllSessions());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/cross-agent/sessions') {
        const includeDismissed = urlObj.searchParams.get('includeDismissed') === '1';
        const sinceDays = Number(urlObj.searchParams.get('sinceDays') || 7);
        const token = ensureLatestConfig().bearerToken;
        const paired = req.headers.authorization === 'Bearer ' + token && !urlObj.searchParams.has('token');
        const extraSessions = paired ? await liveDesk.attachedAg() : [];
        if (token !== ensureLatestConfig().bearerToken) {
          sendJson(res, 401, { ok: false, status: 'not_bound' });
          return;
        }
        sendJson(res, 200, store.listCrossAgentSessions({ includeDismissed, sinceDays, extraSessions }));
        return;
      }

      // The current owner's live identity and grant are the authority. A historical
      // projection can be stale, forged or no longer in the first page of results.
      const liveMatch = pathname.match(/^\/api\/cross-agent\/sessions\/([^/]+)\/(continue|link|history|new)$/);
      if (liveMatch && req.method === (liveMatch[2] === 'history' ? 'GET' : 'POST')) {
        const token = ensureLatestConfig().bearerToken;
        if (!token || req.headers.authorization !== 'Bearer ' + token || urlObj.searchParams.has('token')) {
          sendJson(res, 401, { ok: false, status: 'header_required' });
          return;
        }
        let session, body;
        try {
          session = parseLiveSession(decodeURIComponent(liveMatch[1]));
          if (!session) throw Error('Invalid session');
          if (req.method === 'POST') body = await readJsonBody(req, 48 * 1024);
        } catch {
          sendJson(res, 400, { ok: false, status: 'invalid_request' });
          return;
        }
        if (token !== ensureLatestConfig().bearerToken) {
          sendJson(res, 401, { ok: false, status: 'not_bound' });
          return;
        }
        const act = liveMatch[2];
        const activeLiveDesk = peerMesh.federateLiveDesk;
        const out = act === 'history' ? await activeLiveDesk.history(session)
          : act === 'link' ? await activeLiveDesk.link(session, body?.action)
          : act === 'new' ? await activeLiveDesk.create(session, body)
          : await activeLiveDesk.send(session, body);
        if (token !== ensureLatestConfig().bearerToken) {
          sendJson(res, 401, { ok: false, status: 'not_bound' });
          return;
        }
        sendJson(res, out.status === 'unconfirmed' ? 202 : 200, out);
        return;
      }

      const crossAgentActionMatch = pathname.match(/^\/api\/cross-agent\/sessions\/([^/]+)\/(dismiss|handoff)$/);
      if (req.method === 'POST' && crossAgentActionMatch) {
        try {
          const threadId = decodeURIComponent(crossAgentActionMatch[1]);
          const act = crossAgentActionMatch[2];
          const body = await readJsonBody(req);
          const out = act === 'dismiss'
            ? store.setCrossAgentDismissed(threadId, body?.dismissed !== false)
            : await store.handoffCrossAgentSession(threadId, {
              prompt: body?.prompt ?? null,
              workspaceTitle: body?.workspaceTitle ?? body?.workspace ?? null,
            });
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '跨端会话操作失败') });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/onboarding/proposals') {
        sendJson(res, 200, { ok: true, proposals: store.getOnboardingProposals() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/onboarding/accept-proposal') {
        const body = await readJsonBody(req);
        const out = await store.acceptOnboardingProposal({
          proposalId: body?.proposalId || body?.id || null,
          proposal: body?.proposal && typeof body.proposal === 'object' ? body.proposal : null,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/outputs/archive') {
        const out = store.getOutputArchive({
          kind: urlObj.searchParams.get('kind') || null,
          workspace: urlObj.searchParams.get('workspace') || null,
          query: urlObj.searchParams.get('q') || '',
          limit: urlObj.searchParams.get('limit') || 200,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/library') {
        const out = store.listSavedLibrary({
          kind: urlObj.searchParams.get('kind') || null,
          project: urlObj.searchParams.get('project') || null,
          query: urlObj.searchParams.get('q') || '',
          limit: urlObj.searchParams.get('limit') || 500,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/library/save') {
        try {
          const body = await readJsonBody(req, 512 * 1024);
          if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
            const routed = await peerMesh.routeTransparentToPrimary('library_save', body || {}, { timeoutMs: 8_000 });
            if (routed && routed.ok) {
              sendJson(res, 200, routed);
              return;
            }
            if (routed && routed.status === 403) {
              sendJson(res, 403, routed);
              return;
            }
          }
          const out = store.saveToLibrary(body || {});
          sendJson(res, out?.ok ? 200 : (out?.status || 400), out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '收藏资料参数无效') });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/library/organize') {
        try {
          const out = store.organizeSavedLibrary();
          sendJson(res, out?.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '资料整理失败') });
        }
        return;
      }

      const libraryItemMatch = pathname.match(/^\/api\/library\/([^/]+)$/);
      if (libraryItemMatch) {
        const libId = decodeURIComponent(libraryItemMatch[1]);
        if (req.method === 'GET') {
          const item = store.getSavedLibraryItem(libId);
          if (!item) {
            sendJson(res, 404, { ok: false, error: '未找到该收藏资料' });
            return;
          }
          sendJson(res, 200, { ok: true, item });
          return;
        }
        if (req.method === 'POST') {
          try {
            const body = await readJsonBody(req);
            if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
              const routed = await peerMesh.routeTransparentToPrimary('library_update', { id: libId, patch: body || {} }, { timeoutMs: 8_000 });
              if (routed && routed.ok) {
                sendJson(res, 200, routed);
                return;
              }
            }
            const out = store.updateSavedLibraryItem(libId, body || {});
            sendJson(res, out?.ok ? 200 : (out?.status || 400), out);
          } catch (err) {
            sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '更新收藏资料失败') });
          }
          return;
        }
        if (req.method === 'DELETE') {
          if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
            const routed = await peerMesh.routeTransparentToPrimary('library_remove', { id: libId }, { timeoutMs: 8_000 });
            if (routed && routed.ok) {
              sendJson(res, 200, routed);
              return;
            }
          }
          const out = store.removeSavedLibraryItem(libId);
          sendJson(res, out?.ok ? 200 : (out?.status || 404), out);
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/micro-cards') {
        sendJson(res, 200, { ok: true, maxPinnedToToday: 2, cards: store.listMicroCards() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/micro-cards/propose') {
        try {
          const body = await readJsonBody(req);
          const out = await store.proposeMicroCard(body);
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '微卡片提案参数无效') });
        }
        return;
      }

      const microCardActionMatch = pathname.match(/^\/api\/micro-cards\/([^/]+)\/(refresh|pin|approve|status|share-wechat)$/);
      if (req.method === 'POST' && microCardActionMatch) {
        try {
          const cardId = decodeURIComponent(microCardActionMatch[1]);
          const act = microCardActionMatch[2];
          const body = await readJsonBody(req);
          let out;
          if (act === 'refresh') {
            out = await store.refreshMicroCard(cardId, { live: body?.live === true });
          } else if (act === 'pin') {
            out = store.setMicroCardPinned(cardId, body?.pinned !== false);
          } else if (act === 'approve') {
            out = await store.approveMicroCard(cardId, {
              ...(typeof body?.pinnedToToday === 'boolean' ? { pinnedToToday: body.pinnedToToday } : {}),
            });
          } else if (act === 'status') {
            out = store.setMicroCardStatus(cardId, String(body?.status || 'active'));
          } else {
            out = store.stageMicroCardWeChatShare(cardId);
          }
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '微卡片操作失败') });
        }
        return;
      }

      const microCardDeleteMatch = pathname.match(/^\/api\/micro-cards\/([^/]+)$/);
      if (req.method === 'DELETE' && microCardDeleteMatch) {
        const cardId = decodeURIComponent(microCardDeleteMatch[1]);
        const out = store.removeMicroCard(cardId);
        sendJson(res, out.ok ? 200 : 404, out);
        return;
      }

      const outputDetailMatch = pathname.match(/^\/api\/outputs\/([^/]+)$/);
      if (req.method === 'GET' && outputDetailMatch) {
        const outputId = decodeURIComponent(outputDetailMatch[1]);
        const item = store.getOutputDetail(outputId) || (await peerMesh.findPeerOutputDetail(outputId));
        if (!item) {
          sendJson(res, 404, { ok: false, error: '未找到该成品文稿' });
          return;
        }
        sendJson(res, 200, { ok: true, item });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/diagnostics/delegation-ledger') {
        const days = Number(urlObj.searchParams.get('days') || 7);
        sendJson(res, 200, { ok: true, ledger: store.getDelegationLedgerSummary({ windowDays: days }) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        try {
          const out = await store.createDirectSession({
            workspaceTitle: body.workspaceTitle ?? body.workspace ?? null,
            prompt: body.prompt ?? body.text,
            title: body.title ?? null,
          });
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: String(err?.message || err) });
        }
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'GET' && sessionMatch) {
        const sid = decodeURIComponent(sessionMatch[1]);
        const wantCompact = urlObj.searchParams.get('compactHistory') === '1';
        if (!store.hasLocalSession(sid) && peerMesh.ownsDossier(sid)) {
          const fedSession = await peerMesh.federateGetSession(sid, { compactHistory: wantCompact });
          if (fedSession) {
            sendJson(res, 200, { ok: true, ...fedSession });
            return;
          }
        }
        const session = await store.getSession(sid);
        if (!session) {
          sendJson(res, 404, { ok: false, error: '未找到该会话' });
          return;
        }
        const compactHistory = wantCompact
          ? store.getCompactHistory(session.dossier.id) : null;
        sendJson(res, 200, { ok: true, ...session, ...(compactHistory ? { compactHistory } : {}) });
        return;
      }

      const gatewaySessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(control|questions\/answer)$/);
      if (req.method === 'POST' && gatewaySessionMatch) {
        try {
          const body = await readJsonBody(req);
          const sessionId = decodeURIComponent(gatewaySessionMatch[1]);
          const operationId = readOperationId(body.operationId);
          const out = gatewaySessionMatch[2] === 'control'
            ? await store.controlSession({ ...body, sessionId, operationId })
            : await store.answerSessionQuestion({ ...body, sessionId, operationId });
          sendJson(res, out.ok ? 200 : 409, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, '会话操作参数无效') });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/schedule/create') {
        const body = await readJsonBody(req);
        const out = await store.createDesktopSchedule({ ...body, operationId: readOperationId(body.operationId) });
        sendJson(res, out.ok ? 200 : 409, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/connectors') {
        const connections = await store.getConnectors();
        sendJson(res, 200, { ok: true, ...connections, snapshot: store.getSnapshot({ deviceName: config.deviceName }) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/connectors/toggle') {
        const body = await readJsonBody(req);
        const out = await store.toggleConnector(body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/connectors/super-productivity') {
        const probe = urlObj.searchParams.get('probe') !== 'false';
        const status = await store.getSuperProductivityStatus({ probe });
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/connectors/super-productivity') {
        try {
          const body = await readJsonBody(req);
          const out = await store.configureSuperProductivity(body);
          sendJson(res, out.ok ? 200 : 400, out);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: sanitizeForMobileText(err?.message, 'Super Productivity 配置失败') });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reminders') {
        const body = await readJsonBody(req);
        if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
          const routed = await peerMesh.routeTransparentToPrimary('reminder', body, { timeoutMs: 8_000 });
          if (routed) {
            sendJson(res, routed.ok ? 200 : 400, { ...routed, snapshot: store.getSnapshot() });
            return;
          }
        }
        const out = await store.manageReminder(body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/today/act') {
        const body = await readJsonBody(req);
        const out = await store.actOnTodayCard({
          cardId: body.cardId,
          action: body.action,
          draftSlip: body.draftSlip,
          runner: body.runner || null,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/undo') {
        const body = await readJsonBody(req);
        const out = store.undoAction({ undoToken: body.undoToken });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/workers/status') {
        const sessionId = urlObj.searchParams.get('sessionId') || null;
        sendJson(res, 200, { ok: true, ...store.getWorkerStatus(sessionId) });
        return;
      }

      const dossierSteerMatch = pathname.match(/^\/api\/dossiers\/([^/]+)\/steer$/);
      if (req.method === 'POST' && dossierSteerMatch) {
        const dossierId = decodeURIComponent(dossierSteerMatch[1]);
        const body = await readJsonBody(req);
        const out = await store.steerWorkerSession({
          sessionId: dossierId,
          instruction: body.instruction || body.text || '',
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      const dossierMatch = pathname.match(/^\/api\/dossiers\/([^/]+)\/act$/);
      if (req.method === 'POST' && dossierMatch) {
        const dossierId = decodeURIComponent(dossierMatch[1]);
        const body = await readJsonBody(req);
        const out = await store.actOnDossier({
          dossierId,
          action: body.action,
          instruction: body.instruction,
          draftText: body.draftText,
          runner: body.runner || null,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/command') {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const commandInput = {
          text: body.text,
          attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
          webClip: body.webClip && typeof body.webClip === 'object' && !Array.isArray(body.webClip) ? body.webClip : null,
          source: body.source,
          clientRequestId: body.clientRequestId,
          confirmTierC: body.confirmTierC,
          scheduleItemId: body.scheduleItemId || null,
          replyToMessageId: body.replyToMessageId || null,
          runner: body.runner || null,
          operationId: readOperationId(body.operationId),
          sessionId: readSessionId(body.sessionId),
        };
        const isMemoOnly = body.confirmTierC === 'memo'
          || String(body.webClip?.mode || '').trim().toLowerCase() === 'memo';
        if (body.async === true && !isMemoOnly) {
          const out = await store.acceptCommandAsync(commandInput);
          sendJson(res, out.queued ? 202 : 200, out);
          return;
        }
        const out = await store.handleCommand(commandInput);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/stream') {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const sessionId = readSessionId(body.sessionId);
        const operationId = readOperationId(body.operationId);
        if (sessionId && !operationId) {
          const session = await store.getSession(sessionId);
          if (!session) {
            sendJson(res, 400, { ok: false, error: '未找到该会话' });
            return;
          }
        }
        const sendSse = String(req.headers.accept || '').split(',').some(
          (entry) => entry.split(';')[0].trim().toLowerCase() === 'text/event-stream',
        );
        res.writeHead(200, {
          'Content-Type': `${sendSse ? 'text/event-stream' : 'application/x-ndjson'}; charset=utf-8`,
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
        const writeChunk = (obj) => {
          const data = JSON.stringify(obj);
          try {
            if (!res.destroyed && !res.writableEnded) {
              res.write(sendSse ? `event: ${obj.type}\ndata: ${data}\n\n` : `${data}\n`);
            }
          } catch {
            // Client disconnected mid-stream
          }
          if (!sessionId && sseClients.size > 0 && !['done', 'ack', 'error', 'ping'].includes(obj.type)) {
            const frame = `event: agent_delta\ndata: ${data}\n\n`;
            for (const client of sseClients) {
              try {
                client.write(frame);
              } catch {
                sseClients.delete(client);
              }
            }
          }
        };
        // Flush an immediate heartbeat before acquiring the turn lock so queued/slow turns never hit 90s/100s tunnel idle timeouts.
        writeChunk({ type: 'ping', ts: Date.now() });
        const keepaliveIntervalMs = Math.max(10, Number(streamKeepaliveMs) || 15_000);
        const streamKeepalive = setInterval(() => {
          writeChunk({ type: 'ping', ts: Date.now() });
        }, keepaliveIntervalMs);
        streamKeepalive.unref?.();
        const stopKeepalive = () => clearInterval(streamKeepalive);
        req.on('close', stopKeepalive);
        try {
          await store.streamCommand({
            text: body.text,
            attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
            source: body.source || 'chat_drawer',
            clientRequestId: body.clientRequestId || null,
            scheduleItemId: body.scheduleItemId || null,
            replyToMessageId: body.replyToMessageId || null,
            sessionId,
            operationId,
            onEvent: writeChunk,
          });
        } catch (err) {
          writeChunk({ type: 'error', operationId, error: sanitizeForMobileText(err?.message, '流式执行异常') });
        } finally {
          req.off?.('close', stopKeepalive);
          stopKeepalive();
        }
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/api/widgets/act') {
        const body = await readJsonBody(req);
        const out = await store.actOnWidget({
          messageId: body.messageId || null,
          dossierId: body.dossierId || null,
          widgetId: body.widgetId || null,
          action: body.action,
          itemId: body.itemId || null,
          optionId: body.optionId || null,
          tunePreset: body.tunePreset || null,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/actions/pending') {
        sendJson(res, 200, { ok: true, actions: store.listPendingActions() });
        return;
      }

      const actionSingleMatch = pathname.match(/^\/api\/actions\/([^/]+)$/);
      if (req.method === 'GET' && actionSingleMatch) {
        const actionId = decodeURIComponent(actionSingleMatch[1]);
        const action = store.getPendingAction(actionId);
        if (!action) {
          sendJson(res, 404, { ok: false, error: '未找到该待确认动作' });
          return;
        }
        sendJson(res, 200, { ok: true, action });
        return;
      }

      const actionConfirmMatch = pathname.match(/^\/api\/actions\/([^/]+)\/confirm$/);
      if (req.method === 'POST' && actionConfirmMatch) {
        const actionId = decodeURIComponent(actionConfirmMatch[1]);
        const body = await readJsonBody(req);
        if (body.decision !== 'approve' && body.decision !== 'cancel') {
          sendJson(res, 400, { ok: false, error: '请选择确认或取消' });
          return;
        }
        const out = await store.confirmPendingAction({
          actionId,
          decision: body.decision,
          clientExecuted: body.clientExecuted === true,
          receiptText: body.receiptText || '',
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/routines') {
        const body = await readJsonBody(req);
        const out = await store.manageRoutine(body || {});
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/review/retry') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await store.retryReviewSource(body?.sourceId));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/proactive/tick') {
        const body = await readJsonBody(req);
        const out = await store.runProactivePulseTick({ force: Boolean(body?.force) });
        sendJson(res, 200, { ok: true, ...out, snapshot: store.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/proactive/settings') {
        const out = store.updateProactiveSettings(await readJsonBody(req));
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/proactive/insight') {
        const out = store.actOnProactiveInsight(await readJsonBody(req));
        sendJson(res, out.ok ? 200 : 409, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/proactive/dream') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.dreamProactiveMemory({ force: body.force === true }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/messages/read') {
        const body = await readJsonBody(req);
        if (body?.mode === 'stale_proactive') {
          sendJson(res, 200, store.markStaleProactiveRead({
            olderThanHours: body?.olderThanHours ?? 24,
          }));
          return;
        }
        sendJson(res, 200, store.markMessagesRead({
          upToMessageId: body?.upToMessageId || null,
          messageId: body?.messageId || null,
        }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/suggestions/accept') {
        const body = await readJsonBody(req);
        const out = await store.acceptFollowUpSuggestion(body?.suggestionId || body?.id, body?.overrides || {});
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/suggestions/dismiss') {
        const body = await readJsonBody(req);
        const out = store.dismissFollowUpSuggestion(body?.suggestionId || body?.id);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/presence') {
        const body = await readJsonBody(req);
        const out = store.recordClientPresence({
          clientId: body?.clientId,
          platform: body?.platform,
          surface: body?.surface,
          sessionId: body?.sessionId || null,
          active: body?.active !== false,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/health/background/dismiss') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.dismissBackgroundHealthBanner({
          stage: body?.stage || null,
        }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/push/register') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.registerPushDevice({
          token: body?.token || null,
          environment: body?.environment,
          deviceName: body?.deviceName,
          platform: body?.platform,
          clientId: body?.clientId || null,
          liveActivityPushToStartToken: body?.liveActivityPushToStartToken || null,
          widgetPushToken: body?.widgetPushToken || null,
        }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/traits') {
        const body = await readJsonBody(req);
        if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
          const routed = await peerMesh.routeTransparentToPrimary('memory_trait', body, { timeoutMs: 8_000 });
          if (routed) {
            sendJson(res, 200, { ...routed, snapshot: store.getSnapshot() });
            return;
          }
        }
        const out = store.upsertTrait(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/items') {
        const body = await readJsonBody(req);
        if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
          const routed = await peerMesh.routeTransparentToPrimary('memory_item', body, { timeoutMs: 8_000 });
          if (routed) {
            sendJson(res, routed.ok ? 200 : 400, { ...routed, snapshot: store.getSnapshot() });
            return;
          }
        }
        const out = await store.upsertMemoryItem(body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/notes') {
        const body = await readJsonBody(req);
        if (peerMesh.getOnlinePrimaryPeer() && !store.hasInFlightForegroundTurn()) {
          const routed = await peerMesh.routeTransparentToPrimary('memory_note', body, { timeoutMs: 8_000 });
          if (routed) {
            sendJson(res, 200, { ...routed, snapshot: store.getSnapshot() });
            return;
          }
        }
        const out = store.upsertNote(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && (pathname === '/api/apple/sync' || pathname === '/api/device/sync')) {
        const body = await readJsonBody(req);
        const out = pathname === '/api/device/sync'
          ? store.syncDeviceContext(body)
          : store.syncAppleContext(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/device/capabilities') {
        sendJson(res, 200, { ok: true, ...deviceToolHub.listCapabilities() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/device/capabilities') {
        const body = await readJsonBody(req);
        const capabilities = deviceToolHub.updateCapabilities(body || {});
        sendJson(res, 200, { ok: true, capabilities, summary: deviceToolHub.listCapabilities() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/device/tool-result') {
        const body = await readJsonBody(req, 1024 * 1024);
        const out = deviceToolHub.resolveResult(body || {});
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/rhythm') {
        const body = await readJsonBody(req);
        const out = store.updateRhythm(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/offline/flush') {
        const body = await readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items.slice(0, 50).map((item) => ({
          ...item, operationId: readOperationId(item?.operationId),
        })) : [];
        const out = await store.flushOfflineQueue(items);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/solo/merge') {
        const body = await readJsonBody(req);
        const out = store.mergeSoloData({
          mergeId: body?.mergeId,
          memories: body?.memories,
          documents: body?.documents,
          messages: body?.messages,
          dryRun: body?.dryRun === true,
        });
        sendJson(res, 200, out);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      sendJson(res, err?.code === 'operation_id_conflict' ? 409 : 400, {
        ok: false,
        ...(typeof err?.code === 'string' && err.code.trim() ? { code: err.code.trim() } : {}),
        error: sanitizeForMobileText(err?.message, '请求处理异常'),
      });
    }
  });

  let bonjourHandle = { stop() {} };
  let tunnelHandle = { stop() {} };
  let heartbeatInterval = null;
  let beaconRefreshInterval = null;
  let networkWatchInterval = null;
  let proactivePulseInterval = null;
  let desktopPendingInterval = null;

  const start = ({ host = '::' } = {}) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, host, () => {
        serverStopped = false;
        boundHost = String(host || '::');
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
        meetings.start();
        atomicWriteJson(butlerEndpointPath, { port: boundPort, pid: process.pid });
        const expectedFingerprint = computeTokenFingerprint(config.bearerToken);
        if (enableBonjour) {
          bonjourHandle = startBonjourPublisher({
            port: boundPort,
            deviceName: config.deviceName,
            lanUrl: currentLanUrls()[0] || '',
            fingerprint: expectedFingerprint,
          });
        }
        const launchTunnel = (binary) => {
          if (serverStopped) return;
          tunnelHandle = startQuickTunnel({
            localPort: boundPort,
            stateDir: resolvedStateDir,
            binary,
            expectedFingerprint,
            namedTunnel: config.namedTunnelUrl
              ? {
                  name: config.namedTunnelName,
                  url: config.namedTunnelUrl,
                  credentialsFile: config.namedTunnelCredentialsFile,
                  token: config.cloudflareTunnelToken,
                }
              : null,
            onUrl: (url) => {
              config = updateBridgeRemoteUrl(resolvedStateDir, url);
              refreshConfigMtime();
              syncBeacons(url).catch(() => {});
            },
          });
        };
        if (enableTunnel) {
          const existingBin = findCloudflaredBinary(resolvedStateDir);
          if (existingBin) {
            launchTunnel(existingBin);
          } else {
            void ensureCloudflaredBinary({ stateDir: resolvedStateDir })
              .then((res) => {
                if (!serverStopped && res?.ok && res.binary) {
                  launchTunnel(res.binary);
                }
              })
              .catch(() => {});
          }
        }
        const warmTimer = setTimeout(() => {
          if (serverStopped) return;
          if (typeof store.warmReadCacheAsync === 'function') {
            void store.warmReadCacheAsync({ shouldStop: () => serverStopped }).catch(() => {});
          } else {
            try {
              store.warmReadCache?.();
            } catch {
              // Best effort
            }
          }
        }, 150);
        warmTimer.unref?.();
        if (!(enableTunnel && config.namedTunnelUrl)) {
          syncBeacons().catch(() => {});
        }
        if (enableRendezvous) {
          beaconRefreshInterval = setInterval(() => {
            syncBeacons().catch(() => {});
          }, 10 * 60 * 1000);
          beaconRefreshInterval.unref();
        }
        let lastPrimaryLanUrl = currentLanUrls()[0] || '';
        let lastTailscaleUrl = connectionUrls().tailscaleUrl;
        let lastWatchTickAt = Date.now();
        networkWatchInterval = setInterval(() => {
          const now = Date.now();
          const wokeFromSleep = now - lastWatchTickAt > 45_000;
          lastWatchTickAt = now;
          const nextPrimaryLanUrl = currentLanUrls()[0] || '';
          const nextTailscaleUrl = connectionUrls().tailscaleUrl;
          if (nextPrimaryLanUrl !== lastPrimaryLanUrl || nextTailscaleUrl !== lastTailscaleUrl || wokeFromSleep) {
            lastPrimaryLanUrl = nextPrimaryLanUrl;
            lastTailscaleUrl = nextTailscaleUrl;
            bonjourHandle.updateLanUrl?.(nextPrimaryLanUrl);
            tunnelHandle.checkNow?.({ immediateRecycle: true }).catch(() => {});
            syncBeacons().catch(() => {});
          }
        }, 12_000);
        networkWatchInterval.unref();
        heartbeatInterval = setInterval(() => {
          for (const client of sseClients) {
            try {
              client.write(`event: ping\ndata: {"ts":${Date.now()}}\n\n`);
            } catch {
              sseClients.delete(client);
            }
          }
        }, 20_000);
        heartbeatInterval.unref();
        proactivePulseInterval = setInterval(() => {
          store.runProactivePulseTick().catch(() => {});
        }, 30_000);
        proactivePulseInterval.unref();
        store.refreshDesktopPendingInputs().catch(() => {});
        desktopPendingInterval = setInterval(() => {
          store.refreshDesktopPendingInputs().catch(() => {});
        }, 3_000);
        desktopPendingInterval.unref();
        peerMesh.start();

        resolve({
          port: boundPort,
          config,
          lanUrls: currentLanUrls(),
        });
      });
    });

  const stop = () =>
    new Promise((resolve) => {
      serverStopped = true;
      taskPages.stop();
      meetings.stop();
      if (broadcastTimer) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      clearInterval(heartbeatInterval);
      if (beaconRefreshInterval) clearInterval(beaconRefreshInterval);
      if (networkWatchInterval) clearInterval(networkWatchInterval);
      if (proactivePulseInterval) clearInterval(proactivePulseInterval);
      if (desktopPendingInterval) clearInterval(desktopPendingInterval);
      bonjourHandle.stop();
      tunnelHandle.stop();
      store.stopWatchingDsh();
      const finishStop = () => {
        for (const client of sseClients) {
          try {
            client.end();
          } catch {
            // Ignore
          }
        }
        sseClients.clear();
        try {
          const cur = JSON.parse(fs.readFileSync(butlerEndpointPath, 'utf8'));
          if (cur?.pid === process.pid) fs.rmSync(butlerEndpointPath, { force: true });
        } catch {
          // Ignore
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      };
      void peerMesh.stop().catch(() => {}).finally(finishStop);
    });

  return {
    server,
    store,
    peerMesh,
    start,
    stop,
    close: stop,
    broadcastSnapshot,
    getConfig: () => loadOrCreateBridgeConfig(resolvedStateDir).config,
    syncBeacons,
  };
}
