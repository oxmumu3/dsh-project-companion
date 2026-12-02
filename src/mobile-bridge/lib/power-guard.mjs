import { spawn } from 'node:child_process';

const DEFAULT_TAIL_MS = 180_000;

/**
 * Reference-counted macOS idle-sleep guard (`caffeinate -i -w <pid>`).
 * Prevents idle system suspension while background model/proactive/worker runs
 * are active, plus a bounded release tail so back-to-back runs do not flap.
 * Does NOT block display sleep / screen lock (`-i` only).
 */
export function createPowerGuard({
  enabled = true,
  tailMs = DEFAULT_TAIL_MS,
  platform = process.platform,
  pid = process.pid,
  spawnImpl = spawn,
  now = () => Date.now(),
} = {}) {
  let isEnabled = Boolean(enabled);
  let activeCount = 0;
  let child = null;
  let tailTimer = null;
  let tailUntilMs = 0;
  let disposed = false;
  const activeReasons = new Map();
  let nextToken = 1;

  const supported = platform === 'darwin';

  function clearTailTimer() {
    if (tailTimer) {
      clearTimeout(tailTimer);
      tailTimer = null;
    }
    tailUntilMs = 0;
  }

  function stopProcess() {
    clearTailTimer();
    const proc = child;
    child = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // Process may have already exited
    }
  }

  function ensureProcess() {
    if (disposed || !isEnabled || !supported || child) return;
    try {
      const proc = spawnImpl('/usr/bin/caffeinate', ['-i', '-w', String(pid)], {
        stdio: 'ignore',
        detached: false,
      });
      proc.unref?.();
      child = proc;
      proc.once?.('exit', () => {
        if (child === proc) child = null;
      });
      proc.once?.('error', () => {
        if (child === proc) child = null;
      });
    } catch {
      child = null;
    }
  }

  function scheduleTailRelease() {
    clearTailTimer();
    if (!child || activeCount > 0 || disposed) return;
    const waitMs = Math.max(0, Number(tailMs) || 0);
    if (waitMs === 0) {
      stopProcess();
      return;
    }
    tailUntilMs = now() + waitMs;
    tailTimer = setTimeout(() => {
      tailTimer = null;
      tailUntilMs = 0;
      if (activeCount === 0) stopProcess();
    }, waitMs);
    tailTimer.unref?.();
  }

  function acquire(reason = 'background_work') {
    if (disposed) return () => {};
    const token = nextToken++;
    let released = false;
    activeCount += 1;
    activeReasons.set(token, String(reason || 'background_work').slice(0, 64));
    clearTailTimer();
    ensureProcess();
    return () => {
      if (released) return;
      released = true;
      activeReasons.delete(token);
      activeCount = Math.max(0, activeCount - 1);
      if (activeCount === 0) scheduleTailRelease();
    };
  }

  async function withGuard(reason, fn) {
    const release = acquire(reason);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function setEnabled(nextEnabled) {
    isEnabled = Boolean(nextEnabled);
    if (!isEnabled) {
      stopProcess();
    } else if (activeCount > 0) {
      ensureProcess();
    }
    return isEnabled;
  }

  function status() {
    return {
      enabled: isEnabled,
      supported,
      activeCount,
      holding: Boolean(child),
      tailPending: Boolean(tailTimer),
      tailRemainingMs: tailTimer ? Math.max(0, tailUntilMs - now()) : 0,
      reasons: [...new Set(activeReasons.values())],
    };
  }

  function dispose() {
    disposed = true;
    activeCount = 0;
    activeReasons.clear();
    stopProcess();
  }

  return {
    acquire,
    withGuard,
    setEnabled,
    status,
    dispose,
  };
}
