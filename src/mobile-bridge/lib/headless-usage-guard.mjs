import path from 'node:path';
import { count, readOptional, readOwnedJson } from './dsh-storage.mjs';

const keys = ['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
const blank = (value) => Object.fromEntries(keys.map((key) => [key, value]));
const pricedModels = new Map([
  ['deepseek-flash', [100, 2, 400]],
  ['deepseek-v4-flash', [100, 2, 400]],
  ['deepseek-pro', [450, 15, 1350]],
  ['deepseek-v4-pro', [450, 15, 1350]],
]);
const scale = 100_000_000;
const nestedCalls = new Set(['subagent', 'subagent_fork', 'subagent_codex', 'web_search', 'search_web']);

function buckets(raw) {
  if (!raw) return null;
  const result = {
    uncachedInputTokens: raw.uncachedInputTokens ?? raw.inputTokens,
    cacheReadTokens: raw.cacheReadTokens === undefined ? 0 : raw.cacheReadTokens,
    cacheWriteTokens: raw.cacheWriteTokens === undefined ? 0 : raw.cacheWriteTokens,
    outputTokens: raw.outputTokens,
  };
  return keys.every((k) => count(result[k])) && keys.some((k) => result[k] > 0) ? result : null;
}

// Standard DeepSeek CNY estimate, in units of 1e-8 yuan. Prices and public
// holiday handling follow dsh-cost. Unknown weekday holidays use the higher
// estimate for budget protection. Reasoning is already included in output.
export function estimateCny(tokens, model, at = Date.now()) {
  const rates = pricedModels.get(model);
  const usage = buckets(tokens);
  const time = new Date(at).getTime();
  if (!rates || !usage || !Number.isFinite(time)) return null;
  const local = new Date(time + 8 * 3600_000);
  const day = local.getUTCDay(),
    hour = local.getUTCHours();
  const holiday =
    local.getUTCFullYear() === 2026 &&
    /^(01-0[123]|02-(1[5-9]|2[0-3])|04-0[456]|05-0[1-5]|06-(19|2[01])|09-2[567]|10-0[1-7])$/.test(
      local.toISOString().slice(5, 10),
    );
  const peak = !holiday && day >= 1 && day <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  const units =
    ((usage.uncachedInputTokens + usage.cacheWriteTokens) * rates[0] +
      usage.cacheReadTokens * rates[1] +
      usage.outputTokens * rates[2]) *
    (peak ? 2 : 1);
  return Number.isSafeInteger(units) ? units / scale : null;
}

// Only a fresh, single-use background session has per-run projection totals.
// Never treat the running total of a resumed user conversation as this turn.
function projection(home, id, started) {
  if (!home || typeof id !== 'string' || !/^dot-butler-(proactive|routine)-[\w-]{1,96}$/.test(id))
    return null;
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', id + '.json');
  const data = readOptional(() => readOwnedJson(home, file, 4 * 1024 * 1024))?.record;
  if (
    !count(data?.identity?.createdAt) ||
    Math.abs(data.identity.createdAt - started) > 60_000 ||
    data.identity.isSeeded
  )
    return null;
  const usage = data.rows?.tokenUsage?.val;
  const route = data.rows?.modelSelection?.val?.lastUsed;
  if (usage?.last?.turn !== 1) return null;
  return { totals: buckets(usage.totals), provider: route?.provider, model: route?.model };
}

export function createHeadlessUsageGuard({ dshHome, sessionId, usageGuard }) {
  const { maxSteps, maxToolCalls, maxCny, clock = Date.now } = usageGuard;
  if (
    [maxSteps, maxToolCalls].some((n) => n != null && !count(n)) ||
    (maxCny != null && (!Number.isFinite(maxCny) || maxCny < 0))
  )
    throw new RangeError('Invalid background usage limit');
  const started = clock();
  const steps = new Map(),
    calls = new Set();
  let current,
    toolCalls = 0,
    units = 0;
  let stopReason = maxSteps === 0 ? 'max_steps' : maxCny === 0 ? 'max_cost' : null;
  let spawned = false,
    terminal = false,
    incomplete = false;
  let provider = 'deepseek-official',
    model = 'deepseek-flash';

  function observe(event) {
    if (event?.type === 'status' && (event.phase === 'step_start' || event.phase === 'step_end')) {
      const { turn, step } = event;
      if (!count(turn) || !count(step)) {
        incomplete = true;
        return stopReason;
      }
      const key = turn + ':' + step;
      if (!steps.has(key)) {
        current = {
          turn,
          step,
          at: new Date(clock()).toISOString(),
          toolCalls: 0,
          ...blank(null),
          estimatedCny: null,
        };
        steps.set(key, current);
        if (maxSteps != null && steps.size > maxSteps) stopReason ??= 'max_steps';
        if (maxCny != null && units >= maxCny * scale) stopReason ??= 'max_cost';
      }
      if (event.phase === 'step_end') {
        const row = steps.get(key);
        const usage = buckets(event.usage);
        if (row.outputTokens !== null) {
          if (!usage || keys.some((k) => row[k] !== usage[k])) incomplete = true;
        } else if (!usage) {
          // The host deliberately omits the whole sample if even one retry
          // lacks usage. A later successful step cannot repair this gap.
          incomplete = true;
        } else {
          row.at = new Date(clock()).toISOString();
          Object.assign(row, usage);
          const cost = estimateCny(row, model, row.at);
          if (
            cost == null ||
            (count(event.usage.totalTokens) &&
              event.usage.totalTokens !== keys.reduce((sum, k) => sum + row[k], 0))
          )
            incomplete = true;
          if (cost != null) units += Math.round(cost * scale);
          if (row.toolCalls && maxCny != null && units >= maxCny * scale) stopReason ??= 'max_cost';
        }
      }
    } else if (event?.type === 'tool_call' || event?.type === 'tool_start') {
      // The headless stream excludes other agents and auxiliary search models.
      if (nestedCalls.has(event.tool)) incomplete = true;
      const id = event.callId ?? event.step?.id;
      if (!id || !calls.has(id)) {
        if (id) calls.add(id);
        toolCalls++;
        if (current) current.toolCalls++;
        if (maxToolCalls != null && toolCalls > maxToolCalls) stopReason ??= 'max_tool_calls';
      }
    } else if (event?.type === 'final' || event?.type === 'done') {
      const reason = event.reason?.kind ?? event.reason;
      terminal = event.ok !== false && !['error', 'cancelled', 'aborted', 'interrupted'].includes(reason);
    } else if (event?.type === 'error' || !event) incomplete = true;
    return stopReason;
  }

  function receipt(ok) {
    const cached = spawned ? projection(dshHome, sessionId, started) : null;
    if (cached?.provider)
      provider = ['deepseek-official', 'deepseek-account'].includes(cached.provider)
        ? cached.provider
        : 'unknown';
    if (cached?.model) model = pricedModels.has(cached.model) ? cached.model : 'unknown';
    const totals = blank(0);
    const stepUsage = [...steps.values()];
    let measuredSteps = 0,
      cost = 0;
    for (const row of stepUsage) {
      if (row.outputTokens === null) continue;
      measuredSteps++;
      for (const k of keys) totals[k] += row[k];
      row.estimatedCny = provider === 'unknown' ? null : estimateCny(row, model, row.at);
      if (row.estimatedCny === null) cost = null;
      else if (cost !== null) cost += Math.round(row.estimatedCny * scale);
    }
    // The cache is cumulative. Add only a positive residual when the cache
    // covers every observed bucket. Never add two views of the same tokens.
    const extra = cached?.totals;
    if (extra && keys.some((k) => extra[k] !== totals[k])) {
      incomplete = true;
      if (keys.every((k) => extra[k] >= totals[k])) {
        const diff = Object.fromEntries(keys.map((k) => [k, extra[k] - totals[k]]));
        const delta = provider === 'unknown' ? null : estimateCny(diff, model, clock());
        cost = cost !== null && delta !== null ? cost + Math.round(delta * scale) : null;
        Object.assign(totals, extra);
      }
    }
    const measured = keys.some((k) => totals[k] > 0);
    const estimatedCny = measured && Number.isSafeInteger(cost) ? cost / scale : null;
    const complete =
      ok && terminal && !stopReason && !incomplete && measuredSteps === steps.size && estimatedCny !== null;
    const status = !spawned ? 'not_started' : !measured ? 'unknown' : complete ? 'complete' : 'partial';
    return {
      status,
      provider,
      model,
      steps: steps.size,
      measuredSteps,
      toolCalls,
      ...(measured ? totals : blank(null)),
      estimatedCny,
      stopReason,
      stepUsage,
    };
  }

  return {
    launched(account) {
      spawned = true;
      if (account) provider = 'deepseek-account';
    },
    spawnFailed() {
      if (!steps.size) spawned = false;
    },
    observe,
    receipt,
    get stopReason() {
      return stopReason;
    },
    get terminal() {
      return terminal;
    },
  };
}
