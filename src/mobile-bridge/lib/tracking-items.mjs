import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomicWriteJson } from './config.mjs';

const VALID_KINDS = new Set(['todo', 'question', 'meeting', 'watch']);
const VALID_STATUSES = new Set(['open', 'done']);
const VALID_SCOPES = new Set(['local', 'google_isolated']);
const MAX_ITEMS = 300;
const MAX_CHECKS = 6;
const FOLLOW_UP_LEASE_MS = 15 * 60_000;
const DONE_RETENTION_MS = 7 * 86_400_000;
const OPEN_RETENTION_MS = 90 * 86_400_000;
const GOOGLE_DONE_RETENTION_MS = 3 * 86_400_000;
const GOOGLE_OPEN_RETENTION_MS = 14 * 86_400_000;

function cleanText(value, max = 500) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function isoOrNull(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeScope(scope) {
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`Invalid tracking item scope: ${String(scope)}`);
  }
  return scope;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanText(raw.id, 120);
  const content = cleanText(raw.content, 240);
  const scope = VALID_SCOPES.has(raw.scope) ? raw.scope : 'local';
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : 'todo';
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'open';
  if (!id || !content) return null;
  const checkCount = Number.isInteger(raw.checkCount) && raw.checkCount >= 0 ? Math.min(raw.checkCount, MAX_CHECKS + 10) : 0;
  const lease = raw.followUpLease;
  return {
    id,
    idempotencyKey: cleanText(raw.idempotencyKey, 200) || null,
    kind,
    status,
    scope,
    content,
    dueAt: isoOrNull(raw.dueAt),
    dueText: cleanText(raw.dueText, 160) || null,
    followUpAt: status === 'open' && checkCount < MAX_CHECKS ? isoOrNull(raw.followUpAt) : null,
    ...(status === 'open' && lease?.id && Number.isFinite(lease.until)
      ? { followUpLease: { id: lease.id, until: lease.until } } : {}),
    followUpInstruction: cleanText(raw.followUpInstruction, 800) || null,
    notifiedSummary: cleanText(raw.notifiedSummary, 600) || null,
    note: cleanText(raw.note, 500) || null,
    sourceRef: cleanText(raw.sourceRef, 300) || null,
    checkCount,
    createdAt: isoOrNull(raw.createdAt) || new Date().toISOString(),
    updatedAt: isoOrNull(raw.updatedAt) || new Date().toISOString(),
  };
}

function withoutLease({ followUpLease, ...item }) {
  return item;
}

function publicItem(raw) {
  const item = withoutLease(raw);
  const followUpState = item.status === 'done' ? 'done'
    : item.checkCount >= MAX_CHECKS ? 'paused'
      : item.followUpAt ? 'scheduled' : 'waiting_event';
  return {
    ...item, followUpState,
    ...(followUpState === 'paused'
      ? { followUpAt: null, pauseReason: '已达 6 次自动复查上限，仍未结案。等你明确改期后继续。' }
      : {}),
  };
}

export class TrackingItemsStore {
  #running = new Map();

  constructor(filePath) {
    this.filePath = filePath;
    this.items = this.#load();
  }

  #load() {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const list = Array.isArray(parsed?.items) ? parsed.items : [];
      return list.map(normalizeItem).filter(Boolean).slice(0, MAX_ITEMS);
    } catch {
      return [];
    }
  }

  #save() {
    atomicWriteJson(this.filePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: this.items.slice(0, MAX_ITEMS),
    });
  }

  list({ scope = 'local', includeDone = false } = {}) {
    const targetScope = normalizeScope(scope);
    return this.items
      .filter((item) => item.scope === targetScope && (includeDone || item.status === 'open'))
      .map(publicItem);
  }

  dueFollowUps(now = new Date(), { scope = 'local' } = {}) {
    const targetScope = normalizeScope(scope);
    const nowMs = new Date(now).getTime();
    if (!Number.isFinite(nowMs)) return [];
    return this.items
      .filter((item) => item.scope === targetScope
        && item.status === 'open'
        && item.checkCount < MAX_CHECKS
        && !(item.followUpLease?.until > nowMs)
        && item.followUpAt
        && Date.parse(item.followUpAt) <= nowMs)
      .sort((a, b) => Date.parse(a.followUpAt) - Date.parse(b.followUpAt))
      .map(publicItem);
  }

  // One atomic reservation per wake. An exception, a failed result or a
  // process exit leaves the original due time and check budget recoverable.
  async withDueFollowUps(items, { scope = 'local', now = new Date() }, run) {
    if (!items?.length) return run([]);
    const expected = new Map(items.map(item => [item.id, item]));
    const due = this.dueFollowUps(now, { scope }).filter(item => {
      const previous = expected.get(item.id);
      return previous?.scope === scope && previous.followUpAt === item.followUpAt
        && previous.checkCount === item.checkCount;
    });
    if (!due.length) return run([]);
    const ids = new Set(due.map(item => item.id));
    const lease = { id: crypto.randomUUID(), until: new Date(now).getTime() + FOLLOW_UP_LEASE_MS };
    this.#replaceItems(this.items.map(item => item.scope === scope && ids.has(item.id)
      ? { ...item, followUpLease: lease } : item));
    const keys = due.map(item => scope + ':' + item.id);
    for (const key of keys) this.#running.set(key, lease.id);
    let result;
    try {
      result = await run(due);
      if (keys.some(key => this.#running.get(key) !== lease.id)) {
        return { action: 'failed', error: 'follow_up_superseded' };
      }
    } finally {
      for (const key of keys) if (this.#running.get(key) === lease.id) this.#running.delete(key);
    }
    const settleFollowUps = () => {
      // Explicit reschedules, cancellations and completions supersede the lease.
      this.#replaceItems(this.items.map(item => item.followUpLease?.id === lease.id
        ? { ...withoutLease(item), followUpAt: null, checkCount: item.checkCount + 1, updatedAt: new Date(now).toISOString() }
        : item));
    };
    // A notification must first have a receipt or a persisted deferred entry.
    if (result?.action === 'notify') return { ...result, settleFollowUps };
    if (result?.action === 'silent') settleFollowUps();
    return result;
  }

  #replaceItems(items) {
    const previous = this.items;
    this.items = items;
    try { this.#save(); } catch (error) {
      this.items = previous;
      throw error;
    }
  }

  claimDueFollowUp(id, { scope = 'local', now = new Date() } = {}) {
    const targetScope = normalizeScope(scope);
    const idx = this.items.findIndex((item) => item.id === id && item.scope === targetScope && item.status === 'open');
    if (idx < 0) return null;
    const item = this.items[idx];
    if (item.followUpLease || !item.followUpAt || item.checkCount >= MAX_CHECKS) return null;
    const nowIso = new Date(now).toISOString();
    const claimed = {
      ...item,
      followUpAt: null,
      checkCount: item.checkCount + 1,
      updatedAt: nowIso,
    };
    this.items[idx] = claimed;
    this.#save();
    return publicItem(claimed);
  }

  // Only a verified user turn can grant a new budget. Never accept that
  // authority from the model's input object or an automatic wake.
  upsert(input = {}, { scope = 'local', now = new Date(), userReschedule = false } = {}) {
    const targetScope = normalizeScope(scope);
    const nowIso = new Date(now).toISOString();
    const idParam = cleanText(input.id, 120);
    const keyParam = cleanText(input.idempotencyKey ?? input.key, 200);

    let existingIdx = -1;
    if (idParam) {
      existingIdx = this.items.findIndex((item) => item.id === idParam && item.scope === targetScope);
    }
    if (existingIdx < 0 && keyParam) {
      existingIdx = this.items.findIndex((item) => item.idempotencyKey === keyParam && item.scope === targetScope);
    }
    const existing = existingIdx >= 0 ? this.items[existingIdx] : null;

    const content = cleanText(input.content, 240) || existing?.content || '';
    if (!content) {
      throw new Error('请提供待跟进事项描述 content');
    }
    const kind = input.kind !== undefined
      ? (VALID_KINDS.has(input.kind) ? input.kind : (() => { throw new Error(`无效事项类型: ${input.kind}`); })())
      : (existing?.kind || 'todo');
    const status = input.status !== undefined && VALID_STATUSES.has(input.status)
      ? input.status
      : (existing?.status || 'open');

    const followUpAt = status === 'done' ? null
      : input.followUpAt !== undefined ? isoOrNull(input.followUpAt) : existing?.followUpAt ?? null;
    if (status === 'open' && input.followUpAt != null && !followUpAt) {
      throw new Error('复查时间无效，请提供带时区的 ISO 时间');
    }
    const settled = existing?.followUpLease && followUpAt !== existing.followUpAt;
    const checked = (existing?.checkCount ?? 0) + (settled && existing.followUpLease.until > +new Date(now) ? 1 : 0);
    const resume = userReschedule === true && existing?.checkCount >= MAX_CHECKS
      && input.followUpAt != null && followUpAt && Date.parse(followUpAt) > Date.parse(nowIso);
    const next = normalizeItem({
      id: existing?.id || idParam || `trk-${crypto.randomUUID().slice(0, 12)}`,
      idempotencyKey: keyParam || existing?.idempotencyKey || null,
      kind,
      status,
      scope: targetScope,
      content,
      dueAt: input.dueAt !== undefined ? input.dueAt : existing?.dueAt ?? null,
      dueText: input.dueText !== undefined ? input.dueText : existing?.dueText ?? null,
      followUpAt,
      followUpLease: settled ? null : existing?.followUpLease,
      followUpInstruction: (input.followUpInstruction ?? input.check) !== undefined
        ? (input.followUpInstruction ?? input.check)
        : existing?.followUpInstruction ?? null,
      notifiedSummary: (input.notifiedSummary ?? input.notified) !== undefined
        ? (input.notifiedSummary ?? input.notified)
        : existing?.notifiedSummary ?? null,
      note: input.note !== undefined ? input.note : existing?.note ?? null,
      sourceRef: input.sourceRef !== undefined ? input.sourceRef : existing?.sourceRef ?? null,
      checkCount: resume ? 0 : checked,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    });

    if (existingIdx >= 0) {
      this.items[existingIdx] = next;
    } else {
      this.items.unshift(next);
      this.prune(now);
      if (this.items.length > MAX_ITEMS) this.items.length = MAX_ITEMS;
    }
    this.#save();
    return { created: existingIdx < 0, item: publicItem(next) };
  }

  markDone(id, { scope = 'local', note = null, now = new Date() } = {}) {
    const targetScope = normalizeScope(scope);
    const key = cleanText(id, 200);
    const idx = this.items.findIndex(
      (item) => item.scope === targetScope && (item.id === key || (item.idempotencyKey && item.idempotencyKey === key)),
    );
    if (idx < 0) return { ok: false, error: '未找到该跟进事项' };
    const nowIso = new Date(now).toISOString();
    const updated = {
      ...withoutLease(this.items[idx]),
      status: 'done',
      followUpAt: null,
      ...(note ? { note: cleanText(note, 500) } : {}),
      updatedAt: nowIso,
    };
    this.items[idx] = updated;
    this.#save();
    return { ok: true, item: publicItem(updated) };
  }

  remove(id, { scope = 'local' } = {}) {
    const targetScope = normalizeScope(scope);
    const key = cleanText(id, 200);
    const before = this.items.length;
    this.items = this.items.filter(
      (item) => !(item.scope === targetScope && (item.id === key || (item.idempotencyKey && item.idempotencyKey === key))),
    );
    if (this.items.length === before) return { ok: false, error: '未找到该跟进事项' };
    this.#save();
    return { ok: true, removedId: key };
  }

  clearScope(scope) {
    const targetScope = normalizeScope(scope);
    const before = this.items.length;
    this.items = this.items.filter((item) => item.scope !== targetScope);
    const removed = before - this.items.length;
    if (removed > 0) this.#save();
    return { ok: true, scope: targetScope, removed };
  }

  prune(now = new Date()) {
    const nowMs = new Date(now).getTime();
    if (!Number.isFinite(nowMs)) return 0;
    const before = this.items.length;
    this.items = this.items.filter((item) => {
      const updatedMs = Date.parse(item.updatedAt || item.createdAt);
      if (!Number.isFinite(updatedMs)) return true;
      const doneTtl = item.scope === 'google_isolated' ? GOOGLE_DONE_RETENTION_MS : DONE_RETENTION_MS;
      const openTtl = item.scope === 'google_isolated' ? GOOGLE_OPEN_RETENTION_MS : OPEN_RETENTION_MS;
      if (item.status === 'done' && nowMs - updatedMs > doneTtl) return false;
      if (item.status === 'open' && nowMs - updatedMs > openTtl) return false;
      return true;
    });
    if (this.items.length !== before) this.#save();
    return before - this.items.length;
  }
}
