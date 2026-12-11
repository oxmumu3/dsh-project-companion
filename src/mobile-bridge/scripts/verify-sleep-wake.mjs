#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_BIN_PATH = path.resolve(__dirname, '../bin/dot-mobile-bridge.mjs');

function parseCliArgs(argv = process.argv.slice(2)) {
  let freezeMs = 2500;
  let liveProbe = false;
  let liveProbeOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--live-probe') {
      liveProbe = true;
    } else if (arg === '--live-probe-only') {
      liveProbe = true;
      liveProbeOnly = true;
    } else if (arg === '--freeze-ms') {
      const next = Number(argv[i + 1]);
      if (!Number.isFinite(next) || next < 100) {
        throw new Error(`Invalid --freeze-ms value: ${argv[i + 1]}`);
      }
      freezeMs = Math.round(next);
      i += 1;
    } else if (arg.startsWith('--freeze-ms=')) {
      const next = Number(arg.slice('--freeze-ms='.length));
      if (!Number.isFinite(next) || next < 100) {
        throw new Error(`Invalid --freeze-ms value: ${arg}`);
      }
      freezeMs = Math.round(next);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { freezeMs, liveProbe, liveProbeOnly, help };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function waitForEndpoint(stateDir, expectedPid, timeoutMs = 8000, getLogs = null) {
  const endpointPath = path.join(stateDir, 'butler-endpoint.json');
  const configPath = path.join(stateDir, 'config.json');
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const endpoint = safeReadJson(endpointPath);
    const config = safeReadJson(configPath);
    if (
      endpoint &&
      Number(endpoint.pid) === expectedPid &&
      Number(endpoint.port) > 0 &&
      typeof config?.bearerToken === 'string' &&
      config.bearerToken.length > 0
    ) {
      return {
        port: Number(endpoint.port),
        bearerToken: config.bearerToken,
        baseUrl: `http://127.0.0.1:${Number(endpoint.port)}`,
      };
    }
    await sleep(50);
  }
  const extra = typeof getLogs === 'function' ? `\nLogs:\n${getLogs()}` : '';
  throw new Error(`Timed out waiting for bridge endpoint (pid=${expectedPid})${extra}`);
}

async function waitForHealth(baseUrl, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(450),
      });
      if (res.ok) {
        const body = await res.json();
        if (body?.ok) return body;
      }
    } catch (err) {
      lastError = err;
    }
    await sleep(60);
  }
  throw new Error(`Health check failed within ${timeoutMs}ms: ${lastError?.message || 'timeout'}`);
}

async function verifyHealthFailsWhileFrozen(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(400),
    });
    throw new Error(`Expected health check to stall while frozen, got HTTP ${res.status}`);
  } catch (err) {
    if (String(err?.message || '').includes('Expected health check to stall')) {
      throw err;
    }
    return true;
  }
}

async function openSseWatcher(baseUrl, bearerToken, timeoutMs = 3000) {
  const controller = new AbortController();
  const events = [];
  let resolvedInitial = false;
  let settleInitial;
  let rejectInitial;
  const initialPromise = new Promise((resolve, reject) => {
    settleInitial = resolve;
    rejectInitial = reject;
  });

  const timer = setTimeout(() => {
    if (!resolvedInitial) {
      controller.abort();
      rejectInitial(new Error(`SSE initial snapshot timeout (${timeoutMs}ms)`));
    }
  }, timeoutMs);

  const pump = (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/events`, {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Accept: 'text/event-stream',
        },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`SSE connect failed: HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const rawEvent = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          let eventName = 'message';
          const dataLines = [];
          for (const line of rawEvent.split('\n')) {
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join('\n');
            let parsed = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // Keep raw string
            }
            const entry = { event: eventName, data: parsed, receivedAt: Date.now() };
            events.push(entry);
            if (!resolvedInitial && eventName === 'snapshot') {
              resolvedInitial = true;
              clearTimeout(timer);
              settleInitial(entry);
            }
          }
        }
      }
    } catch (err) {
      if (!resolvedInitial && err?.name !== 'AbortError') {
        clearTimeout(timer);
        rejectInitial(err);
      }
    }
  })();

  const initialEvent = await initialPromise;
  return {
    initialEvent,
    events,
    async waitForEvent(predicate, waitMs = 2500) {
      const existing = events.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await sleep(40);
        const hit = events.find(predicate);
        if (hit) return hit;
      }
      throw new Error(`Timed out waiting for matching SSE event within ${waitMs}ms`);
    },
    async close() {
      clearTimeout(timer);
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

function spawnIsolatedBridge(stateDir, dshHome) {
  const child = spawn(process.execPath, [BRIDGE_BIN_PATH, 'serve'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DOT_MOBILE_STATE_DIR: stateDir,
      DOT_MOBILE_DSH_HOME: dshHome,
      DOT_MOBILE_PORT: '0',
      DOT_MOBILE_DISABLE_NOTIFY: '1',
      DOT_MOBILE_DISABLE_WECHAT: '1',
      DOT_MOBILE_DISABLE_TUNNEL: '1',
      DOT_MOBILE_DISABLE_BONJOUR: '1',
      DOT_MOBILE_DISABLE_RENDEZVOUS: '1',
      DOT_MOBILE_DISABLE_LLM: '1',
      DOT_MOBILE_DISABLE_TASKBOARD_QUEUE: '1',
    },
  });
  let logs = '';
  child.stdout?.on('data', (chunk) => {
    logs = (logs + chunk.toString('utf8')).slice(-4000);
  });
  child.stderr?.on('data', (chunk) => {
    logs = (logs + chunk.toString('utf8')).slice(-4000);
  });
  return { child, getLogs: () => logs };
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Process pid=${child.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

export async function runLiveProbe({ stateDir } = {}) {
  const resolvedStateDir = path.resolve(
    stateDir || process.env.DOT_MOBILE_STATE_DIR || path.join(os.homedir(), '.dsh', 'dot-mobile-bridge')
  );
  const config = safeReadJson(path.join(resolvedStateDir, 'config.json'));
  const endpoint = safeReadJson(path.join(resolvedStateDir, 'butler-endpoint.json'));
  const port = Number(endpoint?.port || config?.port || 58471);
  if (!config?.bearerToken) {
    throw new Error(`Missing bearerToken in ${path.join(resolvedStateDir, 'config.json')}`);
  }
  const baseUrl = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  const health = await waitForHealth(baseUrl, 2500);
  const bootstrapRes = await fetch(`${baseUrl}/api/bootstrap`, {
    headers: { Authorization: `Bearer ${config.bearerToken}` },
    signal: AbortSignal.timeout(2500),
  });
  if (!bootstrapRes.ok) {
    throw new Error(`Live /api/bootstrap failed: HTTP ${bootstrapRes.status}`);
  }
  const bootstrap = await bootstrapRes.json();
  const sseStart = Date.now();
  const watcher = await openSseWatcher(baseUrl, config.bearerToken, 3000);
  const sseLatencyMs = Date.now() - sseStart;
  await watcher.close();
  return {
    ok: true,
    readOnly: true,
    baseUrl,
    version: health.version || null,
    port: health.port,
    pairedCount: health.pairedCount ?? 0,
    totalLatencyMs: Date.now() - t0,
    sseLatencyMs,
    remindersCount: Array.isArray(bootstrap?.snapshot?.reminders) ? bootstrap.snapshot.reminders.length : 0,
  };
}

export async function runSleepWakeVerification({ freezeMs = 2500 } = {}) {
  if (process.platform === 'win32') {
    throw new Error('SIGSTOP/SIGCONT sleep-wake chaos verifier requires POSIX signals');
  }
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-sleep-wake-'));
  const stateDir = path.join(tempRoot, 'state');
  const dshHome = path.join(tempRoot, 'dsh');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });

  const children = new Set();
  const markerText = `SleepWakeProbe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    // Stage 1: Baseline
    const proc1 = spawnIsolatedBridge(stateDir, dshHome);
    children.add(proc1.child);
    const ep1 = await waitForEndpoint(stateDir, proc1.child.pid, 8000, proc1.getLogs);
    const health1 = await waitForHealth(ep1.baseUrl, 4000);
    const boot1Res = await fetch(`${ep1.baseUrl}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${ep1.bearerToken}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!boot1Res.ok) throw new Error(`Stage 1 /api/bootstrap failed: HTTP ${boot1Res.status}`);
    const boot1 = await boot1Res.json();
    if (!boot1?.ok || !boot1?.snapshot) throw new Error('Stage 1 bootstrap missing snapshot');
    const sse1 = await openSseWatcher(ep1.baseUrl, ep1.bearerToken, 3000);
    await sse1.close();

    // Stage 2: SIGSTOP freeze -> SIGCONT wake
    const freezeStartedAt = Date.now();
    process.kill(proc1.child.pid, 'SIGSTOP');
    await verifyHealthFailsWhileFrozen(ep1.baseUrl);
    const remainingFreezeMs = freezeMs - (Date.now() - freezeStartedAt);
    if (remainingFreezeMs > 0) await sleep(remainingFreezeMs);

    const wakeStart = Date.now();
    process.kill(proc1.child.pid, 'SIGCONT');
    const wokeHealth = await waitForHealth(ep1.baseUrl, 3000);
    const ssePostWake = await openSseWatcher(ep1.baseUrl, ep1.bearerToken, 3000);
    const wakeRecoveryMs = Date.now() - wakeStart;
    if (wakeRecoveryMs > 3000) {
      throw new Error(`Post-wake recovery took ${wakeRecoveryMs}ms (> 3000ms)`);
    }

    // Stage 3: Post-wake write + SSE broadcast verification
    const writeRes = await fetch(`${ep1.baseUrl}/api/reminders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ep1.bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'add',
        text: markerText,
        timeLabel: '今天 19:30',
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (!writeRes.ok) {
      throw new Error(`Stage 3 POST /api/reminders failed: HTTP ${writeRes.status}`);
    }
    const writeJson = await writeRes.json();
    if (!writeJson?.ok) {
      throw new Error(`Stage 3 reminder add rejected: ${writeJson?.error || 'unknown'}`);
    }
    await ssePostWake.waitForEvent(
      (ev) =>
        ev.event === 'snapshot' &&
        Array.isArray(ev.data?.reminders) &&
        ev.data.reminders.some((r) => r?.text === markerText),
      2500
    );
    await ssePostWake.close();

    // Stage 4: SIGKILL crash + restart persistence
    process.kill(proc1.child.pid, 'SIGKILL');
    await waitForExit(proc1.child, 5000);
    children.delete(proc1.child);

    const proc2 = spawnIsolatedBridge(stateDir, dshHome);
    children.add(proc2.child);
    const ep2 = await waitForEndpoint(stateDir, proc2.child.pid, 8000, proc2.getLogs);
    const health2 = await waitForHealth(ep2.baseUrl, 3000);
    const boot2Res = await fetch(`${ep2.baseUrl}/api/bootstrap`, {
      headers: { Authorization: `Bearer ${ep2.bearerToken}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!boot2Res.ok) throw new Error(`Stage 4 /api/bootstrap failed: HTTP ${boot2Res.status}`);
    const boot2 = await boot2Res.json();
    const persisted = Array.isArray(boot2?.snapshot?.reminders)
      && boot2.snapshot.reminders.some((r) => r?.text === markerText);
    if (!persisted) {
      throw new Error('Stage 4 persisted reminder missing after SIGKILL restart');
    }

    // Stage 5: Clean SIGTERM shutdown
    process.kill(proc2.child.pid, 'SIGTERM');
    const exit2 = await waitForExit(proc2.child, 5000);
    children.delete(proc2.child);
    if (exit2.code !== 0 && exit2.signal !== 'SIGTERM') {
      throw new Error(`Stage 5 unexpected exit: code=${exit2.code} signal=${exit2.signal}`);
    }

    return {
      ok: true,
      freezeMs,
      wakeRecoveryMs,
      markerText,
      stage1Port: health1.port,
      stage2Version: wokeHealth.version,
      stage4Port: health2.port,
      stage5ExitCode: exit2.code,
    };
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(child.pid, 'SIGCONT');
        } catch {
          // ignore
        }
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node verify-sleep-wake.mjs [--freeze-ms <ms>] [--live-probe] [--live-probe-only]');
    return;
  }

  const output = { ok: true };
  if (!args.liveProbeOnly) {
    output.chaos = await runSleepWakeVerification({ freezeMs: args.freezeMs });
  }
  if (args.liveProbe) {
    output.liveProbe = await runLiveProbe();
  }
  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
    process.exit(1);
  });
}
