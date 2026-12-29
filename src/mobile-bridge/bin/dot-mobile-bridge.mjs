#!/usr/bin/env node
import { localChiefAccount, setLocalChiefAccount } from '../lib/local-chief-account.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listLanIPv4Addresses,
  listTailscaleAddresses,
  loadOrCreateBridgeConfig,
  resolveDshHome,
  resolveStateDir,
  rotatePairingPin,
} from '../lib/config.mjs';
import { formatPairingBanner } from '../lib/qr-terminal.mjs';
import { publishPinBootstrapBeacon, publishRendezvousBeacon } from '../lib/rendezvous.mjs';
import { createDotMobileServer } from '../lib/server.mjs';
import { findCloudflaredBinary } from '../lib/tunnel.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LAUNCH_AGENT_LABEL = 'ai.dot.mobile-bridge';
const LAUNCH_AGENT_PLIST = path.join(
  os.homedir(),
  'Library',
  'LaunchAgents',
  `${LAUNCH_AGENT_LABEL}.plist`
);

function buildPlistXml({ nodeBin, scriptPath, logDir }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${scriptPath}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${path.dirname(path.dirname(scriptPath))}</string>
  <key>StandardOutPath</key>
  <string>${path.join(logDir, 'bridge.out.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logDir, 'bridge.err.log')}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
`;
}

async function main() {
  const cmd = process.argv[2] || 'pair';
  const stateDir = resolveStateDir();
  const dshHome = resolveDshHome();

  if (cmd === 'local-chief-model') {
    const mode = process.argv[3] || 'status';
    if (mode !== 'status') setLocalChiefAccount(stateDir, mode, process.argv[4]);
    console.log(localChiefAccount(stateDir) ? 'deepseek-account (explicit API key still takes priority)' : 'default');
    return;
  }

  if (cmd === 'serve') {
    const instance = createDotMobileServer({
      stateDir,
      dshHome,
      enableBonjour: process.env.DOT_MOBILE_DISABLE_BONJOUR !== '1',
      enableTunnel: process.env.DOT_MOBILE_DISABLE_TUNNEL !== '1',
      enableRendezvous: process.env.DOT_MOBILE_DISABLE_RENDEZVOUS !== '1',
      enableNotifications: process.env.DOT_MOBILE_DISABLE_NOTIFICATIONS !== '1',
      ...(process.env.DOT_MEMORY_HOME ? { dotMemoryHome: path.resolve(process.env.DOT_MEMORY_HOME) } : {}),
      ...(process.env.CODEX_HOME && path.resolve(process.env.CODEX_HOME) !== path.resolve(os.homedir(), '.codex')
        ? { codexHome: path.resolve(process.env.CODEX_HOME) }
        : {}),
    });
    const started = await instance.start(
      process.env.DOT_BIND_HOST ? { host: process.env.DOT_BIND_HOST } : undefined,
    );
    console.log(
      `[dot-mobile-bridge] listening on 0.0.0.0:${started.port} (${started.config.deviceName})`
    );
    const shutdown = async () => {
      await instance.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  if (cmd === 'pin' || cmd === 'pair') {
    const rotate = process.argv.includes('--rotate') || cmd === 'pin';
    const config = rotate ? rotatePairingPin(stateDir) : loadOrCreateBridgeConfig(stateDir).config;
    const lanUrls = listLanIPv4Addresses().map((ip) => `http://${ip}:${config.port}`);
    const tailscaleUrls = listTailscaleAddresses().map((ip) => `http://${isIPv6(ip) ? `[${ip}]` : ip}:${config.port}`);
    await publishPinBootstrapBeacon({
      pin: config.pairingPin,
      expiresAt: config.pinExpiresAt,
      lanUrl: lanUrls[0] || `http://127.0.0.1:${config.port}`,
      tailscaleUrl: tailscaleUrls[0] || null,
      tailscaleUrls,
      remoteUrl: config.namedTunnelUrl || config.remoteUrl,
      deviceName: config.deviceName,
    });
    await publishRendezvousBeacon({
      bearerTokenHex: config.bearerToken,
      lanUrl: lanUrls[0] || `http://127.0.0.1:${config.port}`,
      tailscaleUrl: tailscaleUrls[0] || null,
      tailscaleUrls,
      remoteUrl: config.namedTunnelUrl || config.remoteUrl,
      deviceName: config.deviceName,
      port: config.port,
    });
    console.log(
      formatPairingBanner({
        deviceName: config.deviceName,
        port: config.port,
        lanUrls,
        tailscaleUrls,
        remoteUrl: config.namedTunnelUrl || config.remoteUrl,
        pin: config.pairingPin,
        expiresAt: config.pinExpiresAt,
      })
    );
    return;
  }

  if (cmd === 'doctor') {
    const { config } = loadOrCreateBridgeConfig(stateDir);
    const cloudflared = findCloudflaredBinary(stateDir);
    let health = null;
    try {
      const res = await fetch(`http://127.0.0.1:${config.port}/api/health`, {
        signal: AbortSignal.timeout(2500),
      });
      health = await res.json();
    } catch {
      health = null;
    }
    const report = {
      ok: Boolean(health?.ok),
      serviceLabel: LAUNCH_AGENT_LABEL,
      plistInstalled: fs.existsSync(LAUNCH_AGENT_PLIST),
      port: config.port,
      deviceName: config.deviceName,
      dshHomeExists: fs.existsSync(dshHome),
      cloudflaredBinary: cloudflared,
      tunnelMode: health?.tunnelMode || (config.namedTunnelUrl ? 'named' : 'quick'),
      remoteUrl: config.namedTunnelUrl || config.remoteUrl,
      tailscaleUrls: listTailscaleAddresses().map((ip) => `http://${isIPv6(ip) ? `[${ip}]` : ip}:${config.port}`),
      lanUrls: listLanIPv4Addresses().map((ip) => `http://${ip}:${config.port}`),
      daemonHealth: health,
    };
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'install-agent') {
    const { stateDir: dir } = loadOrCreateBridgeConfig(stateDir);
    const logDir = path.join(dir, 'logs');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(LAUNCH_AGENT_PLIST), { recursive: true });
    const xml = buildPlistXml({
      nodeBin: process.execPath,
      scriptPath: __filename,
      logDir,
    });
    fs.writeFileSync(LAUNCH_AGENT_PLIST, xml, 'utf8');
    const uid = os.userInfo().uid;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
        stdio: 'ignore',
      });
    } catch {
      // Ignore if not loaded yet
    }
    execFileSync('launchctl', ['bootstrap', `gui/${uid}`, LAUNCH_AGENT_PLIST], {
      stdio: 'inherit',
    });
    execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
      stdio: 'inherit',
    });
    console.log(`[dot-mobile-bridge] LaunchAgent installed and started: ${LAUNCH_AGENT_PLIST}`);
    return;
  }

  if (cmd === 'uninstall-agent') {
    const uid = os.userInfo().uid;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], {
        stdio: 'ignore',
      });
    } catch {
      // Ignore
    }
    if (fs.existsSync(LAUNCH_AGENT_PLIST)) {
      fs.unlinkSync(LAUNCH_AGENT_PLIST);
    }
    console.log(`[dot-mobile-bridge] LaunchAgent removed.`);
    return;
  }

  console.log(
    'Usage: dot-mobile-bridge [serve | pair | pin | doctor | install-agent | uninstall-agent]'
  );
}

main().catch((err) => {
  console.error('[dot-mobile-bridge] fatal:', err?.message || err);
  process.exit(1);
});
