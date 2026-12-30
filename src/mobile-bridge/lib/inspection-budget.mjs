import fs from 'node:fs';
import { estimateCny } from './headless-usage-guard.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Amounts are kept in hundred-millionths of CNY. Beijing has no daylight saving.
const UNIT = 100_000_000;
const amount = (n) => Math.round(n * UNIT);
const valid = (n) => Number.isSafeInteger(n) && n >= 0;
const dayOf = (t) => new Date(+t + 28_800_000).toISOString().slice(0, 10);
const fingerprint = (x) => createHash('sha256').update(String(x)).digest('hex').slice(0, 24);
const meters = [
  'uncachedInputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'steps',
  'measuredSteps',
  'toolCalls',
  'turn',
  'step',
];
const safeName = (x) => (typeof x === 'string' && /^[a-z0-9_.-]{1,48}$/i.test(x) ? x : null);
function numbers(r) {
  return Object.fromEntries(meters.filter((k) => valid(r?.[k])).map((k) => [k, r[k]]));
}
function measure(r) {
  const known = Number.isFinite(r?.estimatedCny) && r.estimatedCny >= 0;
  const status =
    r?.status === 'not_started'
      ? 'not_started'
      : known && ['complete', 'partial'].includes(r.status)
        ? r.status
        : 'unknown';
  return {
    ...numbers(r),
    status,
    model: safeName(r?.model),
    provider: safeName(r?.provider),
    estimatedCny: known ? r.estimatedCny : null,
    stopReason: safeName(r?.stopReason),
    stepUsage: Array.isArray(r?.stepUsage)
      ? r.stepUsage
          .slice(0, 100)
          .map((s) => ({
            ...numbers(s),
            at: Number.isFinite(Date.parse(s.at)) ? new Date(s.at).toISOString() : null,
            estimatedCny: Number.isFinite(s.estimatedCny) && s.estimatedCny >= 0 ? s.estimatedCny : null,
          }))
      : [],
  };
}
export function inspectionTopology(state) {
  if (state?.invalid || (state?.peers != null && !Array.isArray(state.peers))) return { role: 'unsupported' };
  const peers = state?.peers || [];
  if (state?.pairedHub?.hubId && !peers.length)
    return { role: 'primary', peer: state.pairedHub.hubId, pairedAt: state.pairedHub.pairedAt };
  if (!state?.pairedHub && peers.length === 1 && peers[0]?.peerId)
    return { role: 'standby', peer: peers[0].peerId, pairedAt: peers[0].pairedAt };
  if (!state?.pairedHub && !peers.length) return { role: 'solo' };
  return { role: 'unsupported' };
}
export function inspectionBudget({ dir, clock = Date.now, topology = () => ({ role: 'solo' }) }) {
  const root = path.join(dir, 'inspection-cost');
  const file = (day) => path.join(root, day + '.json');
  function read(day) {
    let s;
    try {
      s = JSON.parse(fs.readFileSync(file(day), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      s = { version: 1, day, carry: 0, spent: 0, held: 0, incoming: 0, outgoing: 0, entries: [] };
    }
    if (
      s.version !== 1 ||
      s.day !== day ||
      !Array.isArray(s.entries) ||
      !['spent', 'carry', 'held', 'incoming', 'outgoing'].every((k) => valid(s[k]))
    )
      throw Error('invalid inspection budget');
    return s;
  }
  function context(s) {
    const { role, peer, pairedAt } = topology();
    const binding = role + ':' + fingerprint(peer || '');
    const paired = ['primary', 'standby'].includes(role) && Boolean(peer);
    const changed = s.binding && s.binding !== binding;
    const ceiling =
      changed || (!paired && role !== 'solo') ? 0 : (paired ? UNIT : 2 * UNIT) + s.incoming - s.outgoing;
    // On the pairing day the other device may already have used a solo allowance.
    const waiting =
      paired && !s.confirmed && Number.isFinite(Date.parse(pairedAt)) && dayOf(Date.parse(pairedAt)) >= s.day;
    const left = s.closed || waiting ? 0 : Math.max(0, ceiling - s.carry - s.spent - s.held);
    return { role, paired, binding, changed, ceiling, left, waiting };
  }
  // Do not keep a lock across a network operation. A crash leaves an existing
  // reservation charged or the day locked. Never reconstruct an empty account.
  function change(day, fn) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = file(day) + '.lock',
      tmp = file(day) + '.' + randomUUID();
    const fd = fs.openSync(lock, 'wx', 0o600);
    try {
      const s = read(day),
        before = JSON.stringify(s);
      const result = fn(s, context(s));
      const text = JSON.stringify(s);
      if (before !== text) {
        fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
        fs.renameSync(tmp, file(day));
      }
      return result;
    } finally {
      fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
      fs.unlinkSync(lock);
    }
  }
  function summary(day = dayOf(clock())) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error('invalid day');
    const s = read(day),
      c = context(s);
    return {
      day,
      role: c.role,
      dailyLimit: 2,
      allocated: c.ceiling / UNIT,
      available: c.left / UNIT,
      carried: s.carry / UNIT,
      charged: s.spent / UNIT,
      reserved: s.held / UNIT,
      closed: !!s.closed,
      awaitingPeer: !!c.waiting,
      bindingChanged: !!c.changed,
      attempts: s.entries.length,
      recent: s.entries.slice(-60).reverse(),
    };
  }
  function closeDay() {
    change(dayOf(clock()), (s) => {
      s.closed = true;
    });
  }
  function carry(cny) {
    if (!valid(amount(cny))) throw Error('invalid carry');
    change(dayOf(clock()), (s, c) => {
      s.binding ??= c.binding;
      s.carry = Math.max(s.carry, amount(cny));
    });
  }
  // Start with equal offline spending rights. Only cumulative transfers move
  // between peers. Debit before sending, ignore replays, never refund on timeout.
  function message(s, c) {
    if (!c.paired || c.changed) return null;
    return {
      day: s.day,
      role: c.role,
      granted: s.outgoing,
      received: s.incoming,
      remaining: c.left,
      used: s.spent + s.carry + s.held,
    };
  }
  function share() {
    const s = read(dayOf(clock()));
    return message(s, context(s));
  }
  function accept(remote) {
    const day = dayOf(clock());
    if (
      !remote ||
      remote.day !== day ||
      !['granted', 'received', 'remaining', 'used'].every((k) => valid(remote[k]))
    )
      return null;
    return change(day, (s, c) => {
      if (!c.paired || c.changed || remote.role !== (c.role === 'primary' ? 'standby' : 'primary'))
        return null;
      if (remote.received !== s.outgoing || remote.granted > UNIT + s.outgoing || remote.granted < s.incoming)
        return message(s, c);
      s.binding ??= c.binding;
      s.incoming = remote.granted;
      s.confirmed = true;
      // A peer's excess (a late in-flight step) also reduces our spending rights.
      const excess = Math.max(0, remote.used - (UNIT + s.outgoing - s.incoming));
      const free = context(s).left;
      const donate = Math.min(
        free,
        Math.max(
          excess,
          remote.remaining < amount(0.3) ? Math.min(free - amount(0.4), amount(0.55) - remote.remaining) : 0,
        ),
      );
      if (donate > 0) s.outgoing += donate;
      return message(s, context(s));
    });
  }
  function reserve(kind, reason, { priority = false, limit = priority ? 0.48 : 0.36, count = 0 } = {}) {
    const now = +clock(),
      day = dayOf(now),
      id = randomUUID();
    const held = change(day, (s, c) => {
      const available = c.left - (priority ? 0 : amount(c.paired ? 0.2 : 0.35));
      if (available < amount(0.06) || !valid(amount(limit)) || limit <= 0) return 0;
      const n = Math.min(amount(limit), available);
      s.binding ??= c.binding;
      s.held += n;
      s.entries.push({
        id,
        at: new Date(now).toISOString(),
        kind: safeName(kind),
        reason: safeName(reason),
        count: valid(count) ? count : 0,
        priority,
        reservation: n / UNIT,
        status: 'running',
      });
      return n;
    });
    if (!held) return null;
    let settled = false;
    return {
      limit: held / UNIT,
      settle: (r) => {
        if (settled) return;
        change(day, (s) => {
          const row = s.entries.find((x) => x.id === id);
          if (!row || row.status !== 'running') return;
          const info = measure(r);
          Object.assign(row, info, { finished: new Date(+clock()).toISOString() });
          s.held -= held;
          if (info.status === 'complete') s.spent += amount(info.estimatedCny);
          else if (info.status !== 'not_started') s.held += Math.max(held, amount(info.estimatedCny || 0));
        });
        settled = true;
      },
    };
  }
  function runner(run, entry) {
    return async (options) => {
      let ticket;
      try {
        ticket = reserve(entry.kind, entry.reason, entry);
      } catch {
        return { ok: false, code: 'inspection_budget', error: 'inspection_ledger_unavailable' };
      }
      if (!ticket) return { ok: false, code: 'inspection_budget', error: 'inspection_budget' };
      const usageGuard = {
        maxSteps: entry.priority ? 36 : 24,
        maxToolCalls: entry.priority ? 56 : 36,
        maxCny: ticket.limit,
        onUsage: ticket.settle,
      };
      let receipt;
      try {
        const result = await run({ ...options, usageGuard });
        receipt = result?.usageReceipt;
        return result;
      } catch (e) {
        receipt = e?.usageReceipt;
        throw e;
      } finally {
        ticket.settle(receipt);
      }
    };
  }
  async function apiStep(kind, reason, request) {
    const ticket = reserve(kind, reason, {
      priority: kind === 'routine' && reason === 'scheduled_pulse',
      limit: 0.16,
    });
    if (!ticket) throw Error('inspection_budget');
    const at = clock();
    let receipt;
    try {
      return await request((usage) => {
        const hits = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0;
        const tokens = {
          uncachedInputTokens: usage?.prompt_cache_miss_tokens ?? usage?.prompt_tokens - hits,
          cacheReadTokens: hits,
          outputTokens: usage?.completion_tokens,
        };
        const estimatedCny = estimateCny(tokens, 'deepseek-flash', at);
        receipt = {
          ...tokens,
          estimatedCny,
          status: estimatedCny == null ? 'unknown' : 'complete',
          steps: 1,
          model: 'deepseek-flash',
          provider: 'deepseek-official',
        };
      });
    } finally {
      ticket.settle(receipt);
    }
  }
  return { summary, reserve, share, accept, carry, closeDay, runner, apiStep };
}
