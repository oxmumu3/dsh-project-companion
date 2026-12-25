import { spawn } from 'node:child_process';

const DEFAULT_TAIL_MS = 180_000;

/**
 * Reference-counted macOS idle-sleep guard (`caffeinate -i -w <pid>`) with
 * opt-in AC host keep-awake mode (`caffeinate -i -s -w <pid>`).
 * - Default (`alwaysOnAc = false`): holds `-i` ONLY while `activeCount > 0` + `180s` tail.
 * - Always-on AC (`alwaysOnAc = true`): holds `-i -s -w <pid>` continuously while enabled
 *   (`-s` prevents system sleep ONLY when connected to AC power; zero battery drain unplugged).
 * Does NOT block display sleep / screen lock.
 */
export function createPowerGuard({
  enabled = true,
  alwaysOnAc = false,
  tailMs = DEFAULT_TAIL_MS,
  platform = process.platform,
  pid = process.pid,
  spawnImpl = spawn,
  now = () => Date.now(),
} = {}) {
  let isEnabled = Boolean(enabled);
  let isAlwaysOnAc = Boolean(alwaysOnAc);
  let activeCount = 0;
  let child = null;
  let childMode = null;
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
    childMode = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      // Process may have already exited
    }
  }

  function ensureProcess() {
    if (disposed || !isEnabled || !supported) return;
    const desiredMode = isAlwaysOnAc ? 'always_on_ac' : (activeCount > 0 ? 'task_scoped' : null);
    if (!desiredMode) return;
    if (child && childMode === desiredMode) return;
    if (child && childMode !== desiredMode) {
      stopProcess();
    }
    const args = desiredMode === 'always_on_ac'
      ? ['-i', '-s', '-w', String(pid)]
      : ['-i', '-w', String(pid)];
    try {
      const proc = spawnImpl('/usr/bin/caffeinate', args, {
        stdio: 'ignore',
        detached: false,
      });
      proc.unref?.();
      child = proc;
      childMode = desiredMode;
      proc.once?.('exit', () => {
        if (child === proc) {
          child = null;
          childMode = null;
        }
      });
      proc.once?.('error', () => {
        if (child === proc) {
          child = null;
          childMode = null;
        }
      });
    } catch {
      child = null;
      childMode = null;
    }
  }

  function scheduleTailRelease() {
    clearTailTimer();
    if (!child || activeCount > 0 || isAlwaysOnAc || disposed) return;
    const waitMs = Math.max(0, Number(tailMs) || 0);
    if (waitMs === 0) {
      stopProcess();
      return;
    }
    tailUntilMs = now() + waitMs;
    tailTimer = setTimeout(() => {
      tailTimer = null;
      tailUntilMs = 0;
      if (activeCount === 0 && !isAlwaysOnAc) stopProcess();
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
      if (activeCount === 0 && !isAlwaysOnAc) scheduleTailRelease();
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

  function reconcile() {
    if (disposed || !isEnabled) {
      stopProcess();
      return;
    }
    if (isAlwaysOnAc) {
      clearTailTimer();
      ensureProcess();
      return;
    }
    if (child && childMode === 'always_on_ac') {
      stopProcess();
      if (activeCount > 0) ensureProcess();
      return;
    }
    if (activeCount > 0) {
      ensureProcess();
    }
  }

  function setEnabled(nextEnabled) {
    isEnabled = Boolean(nextEnabled);
    reconcile();
    return isEnabled;
  }

  function setAlwaysOnAc(nextAlwaysOnAc) {
    isAlwaysOnAc = Boolean(nextAlwaysOnAc);
    reconcile();
    return isAlwaysOnAc;
  }

  function configure(patch = {}) {
    if (patch && typeof patch === 'object') {
      if (typeof patch.enabled === 'boolean') isEnabled = patch.enabled;
      if (typeof patch.alwaysOnAc === 'boolean') isAlwaysOnAc = patch.alwaysOnAc;
      reconcile();
    }
    return status();
  }

  function status() {
    return {
      enabled: isEnabled,
      alwaysOnAc: isAlwaysOnAc,
      mode: !isEnabled ? 'disabled' : (isAlwaysOnAc ? 'always_on_ac' : 'task_scoped'),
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

  function resume() {
    disposed = false;
    reconcile();
  }

  if (isEnabled && isAlwaysOnAc) {
    ensureProcess();
  }

  return {
    acquire,
    withGuard,
    setEnabled,
    setAlwaysOnAc,
    configure,
    status,
    resume,
    dispose,
  };
}
