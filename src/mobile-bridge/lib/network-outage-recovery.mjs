const NON_RETRYABLE_PATTERNS = [
  /\b401\b/i,
  /\b403\b/i,
  /unauthorized/i,
  /forbidden/i,
  /invalid.*api.*key/i,
  /no api key/i,
  /account_quota/i,
  /insufficient[_\s-]*balance/i,
  /quota/i,
  /rate[_\s-]*limit/i,
  /already owned by an active write handle/i,
  /usage_guard_stopped/i,
  /abort(ed|error)?/i,
  /cancelled|canceled/i,
];

const TRANSIENT_NETWORK_PATTERNS = [
  /\bECONNRESET\b/i,
  /\bETIMEDOUT\b/i,
  /\bENOTFOUND\b/i,
  /\bEAI_AGAIN\b/i,
  /\bECONNREFUSED\b/i,
  /\bEPIPE\b/i,
  /\bEHOSTUNREACH\b/i,
  /\bENETUNREACH\b/i,
  /\bUND_ERR_CONNECT_TIMEOUT\b/i,
  /\bUND_ERR_HEADERS_TIMEOUT\b/i,
  /\bUND_ERR_BODY_TIMEOUT\b/i,
  /\bUND_ERR_SOCKET\b/i,
  /\bfetch failed\b/i,
  /\bsocket hang up\b/i,
  /\bnetwork(?:_|\s+)(?:error|unreachable|timeout|changed|reset)\b/i,
  /\bconnection reset\b/i,
  /\bupstream\s+(?:timeout|error)\b/i,
  /\bHTTP\s*(?:502|503|504)\b/i,
  /\b(?:502|503|504)\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
];

export const DEFAULT_CHAT_OUTAGE_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000, 12000]);
export const DEFAULT_CHAT_OUTAGE_BUDGET_MS = 45_000;
export const DEFAULT_BACKGROUND_OUTAGE_RETRY_DELAYS_MS = Object.freeze([3000, 6000, 12000, 20000]);
export const DEFAULT_BACKGROUND_OUTAGE_BUDGET_MS = 60_000;

function extractErrorText(errOrResult) {
  if (!errOrResult) return '';
  if (typeof errOrResult === 'string') return errOrResult;
  const parts = [];
  if (errOrResult.code) parts.push(String(errOrResult.code));
  if (errOrResult.name) parts.push(String(errOrResult.name));
  if (errOrResult.error) parts.push(String(errOrResult.error));
  if (errOrResult.message) parts.push(String(errOrResult.message));
  if (errOrResult.cause) {
    parts.push(extractErrorText(errOrResult.cause));
  }
  return parts.join(' ');
}

/**
 * Classifies strictly transient transport/network outage failures that are safe
 * to wait out and auto-resume. Auth, quota, cancel, write-lock, and usage-guard
 * errors always return false so callers fail fast.
 */
export function isTransientNetworkOutageError(errOrResult) {
  if (!errOrResult) return false;
  if (typeof errOrResult === 'object') {
    if (errOrResult.name === 'AbortError' || errOrResult.code === 'ABORT_ERR') return false;
    const status = Number(errOrResult.status ?? errOrResult.statusCode ?? 0);
    if (status === 401 || status === 403 || status === 400 || status === 404 || status === 422 || status === 429) {
      return false;
    }
    if (status === 502 || status === 503 || status === 504) {
      return true;
    }
  }
  const text = extractErrorText(errOrResult);
  if (!text) return false;
  if (NON_RETRYABLE_PATTERNS.some((re) => re.test(text))) return false;
  return TRANSIENT_NETWORK_PATTERNS.some((re) => re.test(text));
}

function defaultSleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * Executes an async turn and pauses/auto-resumes across transient network drops
 * within a bounded wall-clock budget, emitting calm waiting/resumed callbacks.
 */
export async function runWithNetworkOutageRecovery({
  run,
  canRetry = () => true,
  probeOnline = null,
  onWaiting = null,
  onResumed = null,
  budgetMs = DEFAULT_CHAT_OUTAGE_BUDGET_MS,
  retryDelaysMs = DEFAULT_CHAT_OUTAGE_RETRY_DELAYS_MS,
  signal = null,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  if (typeof run !== 'function') {
    throw new TypeError('runWithNetworkOutageRecovery requires a run function');
  }
  const startedAt = now();
  const delays = Array.isArray(retryDelaysMs) ? retryDelaysMs.filter((n) => Number.isFinite(n) && n >= 0) : [];
  let attempt = 0;
  let waited = false;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    }
    let result;
    let thrown = null;
    try {
      result = await run(attempt);
    } catch (err) {
      thrown = err;
    }

    const failedResult = thrown ? null : (result && result.ok === false ? result : null);
    if (!thrown && !failedResult) {
      if (waited) {
        await onResumed?.({ attempt });
      }
      return result;
    }

    const target = thrown ?? failedResult;
    const isTransient = isTransientNetworkOutageError(target);
    const elapsedMs = Math.max(0, now() - startedAt);
    const hasRetrySlot = attempt < delays.length;
    const retryInMs = hasRetrySlot ? Math.min(delays[attempt], Math.max(0, budgetMs - elapsedMs)) : 0;
    const allowed = isTransient && hasRetrySlot && elapsedMs < budgetMs && canRetry(result, thrown);

    if (!allowed) {
      if (thrown) throw thrown;
      return result;
    }

    attempt += 1;
    waited = true;
    await onWaiting?.({
      attempt,
      retryInMs,
      reason: 'network_outage',
      label: '等待网络恢复，恢复后自动续跑…',
    });

    await sleep(retryInMs, signal);

    if (typeof probeOnline === 'function') {
      try {
        const online = await probeOnline();
        if (online === false && attempt >= delays.length) {
          if (thrown) throw thrown;
          return result;
        }
      } catch {
        // Proceed with bounded attempt until retry slots/budget exhaust.
      }
    }
  }
}
