import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomicWriteJson } from './config.mjs';
import {
  compileFollowUpPlan,
  normalizeEndpointKind,
  normalizeNotifyItemSpecs,
  parseStrictIsoTimestamp,
  VALID_ENDPOINT_KINDS,
} from './context-proactivity-policy.mjs';

const VALID_KINDS = new Set(['todo', 'question', 'meeting', 'watch']);
const VALID_STATUSES = new Set(['open', 'done']);
const VALID_SCOPES = new Set(['local', 'google_isolated']);
const MAX_ITEMS = 300;
const MAX_CHECKS = 6;
const MAX_NOTIFIED_MESSAGE_IDS = 24;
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
  return parseStrictIsoTimestamp(value);
}

function normalizeScope(scope) {
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`Invalid tracking item scope: ${String(scope)}`);
  }
  return scope;
}

function normalizeNotifiedIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const id = cleanText(entry, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(-MAX_NOTIFIED_MESSAGE_IDS);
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
  const revision = Number.isInteger(raw.revision) && raw.revision >= 1 ? raw.revision : 1;
  const endpointKind = normalizeEndpointKind(raw.endpointKind, kind);
  const followUpInstruction = cleanText(raw.followUpInstruction, 800) || null;
  const followUpPlan = raw.followUpPlan
    ? compileFollowUpPlan(raw.followUpPlan, followUpInstruction, { anchorDate: raw.updatedAt || raw.createdAt })
    : null;
  const notifiedMessageIds = normalizeNotifiedIds(raw.notifiedMessageIds);
  const linkedReminderId = cleanText(raw.linkedReminderId, 120) || null;
  const closedByWakeId = status === 'done' ? (cleanText(raw.closedByWakeId, 120) || null) : null;
  const lease = raw.followUpLease;
  return {
    id,
    revision,
    idempotencyKey: cleanText(raw.idempotencyKey, 200) || null,
    kind,
    endpointKind,
    status,
    scope,
    content,
    dueAt: isoOrNull(raw.dueAt),
    dueText: cleanText(raw.dueText, 160) || null,
    ...(raw.dueText && isoOrNull(raw.dueTextRecordedAt) ? { dueTextRecordedAt: isoOrNull(raw.dueTextRecordedAt) } : {}),
    followUpAt: status === 'open' && checkCount < MAX_CHECKS ? isoOrNull(raw.followUpAt) : null,
    ...(status === 'open' && lease?.id && Number.isFinite(lease.until)
      ? { followUpLease: { id: lease.id, until: lease.until } } : {}),
    followUpInstruction,
    ...(followUpPlan ? { followUpPlan } : {}),
    notifiedSummary: cleanText(raw.notifiedSummary, 600) || null,
    notifiedMessageIds,
    ...(linkedReminderId ? { linkedReminderId } : {}),
    ...(closedByWakeId ? { closedByWakeId } : {}),
    note: cleanText(raw.note, 500) || null,
    sourceRef: cleanText(raw.sourceRef, 300) || null,
    checkCount,
    ...(isoOrNull(raw.lastCheckedAtSlot) ? { lastCheckedAtSlot: isoOrNull(raw.lastCheckedAtSlot) } : {}),
    ...(Number.isInteger(raw.peerBaseCount) ? { peerBaseCount: raw.peerBaseCount } : {}),
    createdAt: isoOrNull(raw.createdAt) || new Date().toISOString(),
    updatedAt: isoOrNull(raw.updatedAt) || new Date().toISOString(),
  };
}

function withoutLease({ followUpLease, closedByWakeId, ...item }) {
  return item;
}

function publicItem(raw) {
  const { lastCheckedAtSlot, peerBaseCount, ...item } = withoutLease(raw);
  const followUpState = item.status === 'done' ? 'done'
    : item.checkCount >= MAX_CHECKS ? 'paused'
      : item.followUpAt ? 'scheduled' : 'waiting_event';
  return {
    ...item,
    followUpState,
    ...(followUpState === 'paused'
      ? { followUpAt: null, pauseReason: '已达 6 次自动复查上限，仍未结案。等你明确改期后继续。' }
      : {}),
  };
}

function normalizeMatchText(text) {
  return String(text || '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

export class TrackingItemsStore {
  #running = new Map();

  constructor(filePath, { beginStandbyCheck } = {}) {
    this.beginStandbyCheck = beginStandbyCheck;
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

  get(idOrKey, { scope = 'local', includeDone = true } = {}) {
    const targetScope = normalizeScope(scope);
    const key = cleanText(idOrKey, 200);
    if (!key) return null;
    const found = this.items.find(
      (item) => item.scope === targetScope
        && (includeDone || item.status === 'open')
        && (item.id === key || (item.idempotencyKey && item.idempotencyKey === key)),
    );
    return found ? publicItem(found) : null;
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
    const onChecked = scope === 'local' ? this.beginStandbyCheck?.() : null;
    const ids = new Set(due.map(item => item.id));
    const lease = { id: crypto.randomUUID(), until: new Date(now).getTime() + FOLLOW_UP_LEASE_MS };
    this.#replaceItems(this.items.map(item => item.scope === scope && ids.has(item.id)
      ? { ...item, followUpLease: lease } : item));
    const keys = due.map(item => scope + ':' + item.id);
    for (const key of keys) this.#running.set(key, lease.id);
    let result;
    try {
      result = await run(due);
      const superseded = new Set(due.filter(item => this.#running.get(scope + ':' + item.id) !== lease.id)
        .map(item => item.id));
      if (superseded.size) {
        if (!Array.isArray(result?.items)) return { action: 'failed', error: 'follow_up_superseded' };
        result = { ...result, items: result.items.filter(row => !superseded.has(row?.advisorItem?.id)) };
      }
    } finally {
      for (const key of keys) if (this.#running.get(key) === lease.id) this.#running.delete(key);
    }
    const settleFollowUps = (selection = null) => {
      // Explicit reschedules, cancellations and completions supersede the lease.
      const matches = item => item.scope === scope && item.followUpLease?.id === lease.id
        && (!selection || (selection.id === item.id && Number(selection.revision) === item.revision));
      if (!this.items.some(matches)) return;
      const checkedAt = new Date(now).toISOString();
      const receipts = [];
      this.#replaceItems(this.items.map(item => {
        if (!matches(item)) return item;
        if (onChecked) receipts.push({
          id: item.id, revision: item.revision, followUpAt: item.followUpAt, checkCount: item.peerBaseCount ?? item.checkCount,
          baseUpdatedAt: item.updatedAt, checkedAt,
        });
        return { ...withoutLease(item), peerBaseCount: undefined, lastCheckedAtSlot: item.followUpAt,
          followUpAt: null, checkCount: item.checkCount + 1, updatedAt: checkedAt };
      }));
      if (receipts.length) onChecked(receipts);
    };
    // A single model wake can check several unrelated matters. Omitted and failed
    // items retain their own lease and retry budget even if a sibling was accepted.
    if (Array.isArray(result?.items)) {
      return {
        ...result,
        items: result.items.map(row => {
          const item = row?.advisorItem;
          if (!item || !ids.has(item.id) || row.action === 'failed') return row;
          const selection = { id: item.id, revision: item.revision };
          return { ...row, settleFollowUps: () => settleFollowUps(selection) };
        }),
      };
    }
    // A notification must first have a receipt or a persisted deferred entry.
    if (result?.action === 'notify') return { ...result, settleFollowUps };
    if (result?.action === 'silent') settleFollowUps();
    return result;
  }

  // A check consumes a scheduled slot. It never closes the item, creates
  // a missing one, overwrites an edit, or carries content across the wire.
  mergePeerChecks(receipts) {
    if (!Array.isArray(receipts) || !receipts.length) return 0;
    const matches = new Map();
    for (const r of receipts) {
      if (!r || typeof r.id !== 'string' || !r.id || r.id.length > 120 ||
          !Number.isSafeInteger(r.revision) || r.revision < 1 ||
          !Number.isInteger(r.checkCount) || r.checkCount < 0 || r.checkCount >= MAX_CHECKS ||
          ![r.followUpAt, r.checkedAt, r.baseUpdatedAt].every(x => typeof x === 'string' && isoOrNull(x) === x) ||
          r.followUpAt > r.checkedAt || r.baseUpdatedAt > r.checkedAt ||
          Date.parse(r.checkedAt) > Date.now() + 5 * 60_000) continue;
      matches.set(r.id, r);
    }
    let count = 0;
    const next = this.items.map(item => {
      const r = matches.get(item.id);
      if (!r || item.scope !== 'local' || item.status !== 'open' ||
          item.followUpLease?.until > Date.now() || this.#running.has('local:' + item.id) ||
          item.updatedAt !== r.baseUpdatedAt || item.followUpAt !== r.followUpAt ||
          item.checkCount !== r.checkCount || item.revision !== r.revision) return item;
      count++;
      return { ...withoutLease(item), lastCheckedAtSlot: item.followUpAt, followUpAt: null, checkCount: item.checkCount + 1, updatedAt: r.checkedAt };
    });
    if (count) this.#replaceItems(next);
    return count;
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
      lastCheckedAtSlot: item.followUpAt,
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
  upsert(input = {}, { scope = 'local', now = new Date(), userReschedule = false, mirrored = false } = {}) {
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

    if (existing && input.expectedRevision !== undefined && input.expectedRevision !== null) {
      const expRev = Number(input.expectedRevision);
      if (!Number.isInteger(expRev) || expRev !== existing.revision) {
        const err = new Error(`跟进事项版本已变化（expected ${input.expectedRevision}, actual ${existing.revision}），请重新读取后再更新`);
        err.code = 'TRACKING_REVISION_CONFLICT';
        throw err;
      }
    }

    const content = cleanText(input.content, 240) || existing?.content || '';
    if (!content) {
      throw new Error('请提供待跟进事项描述 content');
    }
    const kind = input.kind !== undefined
      ? (VALID_KINDS.has(input.kind) ? input.kind : (() => { throw new Error(`无效事项类型: ${input.kind}`); })())
      : (existing?.kind || 'todo');
    if (input.endpointKind !== undefined && input.endpointKind !== null && !VALID_ENDPOINT_KINDS.has(String(input.endpointKind).trim().toLowerCase())) {
      throw new Error(`无效契约终点类型: ${input.endpointKind}`);
    }
    const endpointKind = input.endpointKind !== undefined && input.endpointKind !== null
      ? normalizeEndpointKind(input.endpointKind, kind)
      : (existing?.endpointKind || normalizeEndpointKind(null, kind));

    // Never silently reopen a completed matter unless explicitly requested by a verified user turn.
    let status = existing?.status || 'open';
    if (existing?.status === 'done') {
      status = (input.status === 'open' && input.reopen === true && userReschedule === true) ? 'open' : 'done';
    } else if (input.status !== undefined && VALID_STATUSES.has(input.status)) {
      status = input.status;
    }

    if (input.dueAt !== undefined && input.dueAt !== null && input.dueAt !== '' && !isoOrNull(input.dueAt)) {
      throw new Error('承诺截止时间 dueAt 无效，请提供真实日历日期的带时区 ISO 时间');
    }

    // Preserve promised dueAt across intermediate progress/retry updates unless
    // deadlineChanged === true or a verified userReschedule explicitly moves the deadline.
    let resolvedDueAt = existing?.dueAt ?? null;
    let resolvedDueText = existing?.dueText ?? null;
    let preservedPromisedDueAt = false;
    const explicitDeadlineChange = input.deadlineChanged === true || userReschedule === true;
    if (!existing || !existing.dueAt) {
      if (input.dueAt !== undefined) resolvedDueAt = isoOrNull(input.dueAt);
      if (input.dueText !== undefined) resolvedDueText = cleanText(input.dueText, 160) || null;
    } else {
      const requestedDueAt = input.dueAt !== undefined ? isoOrNull(input.dueAt) : existing.dueAt;
      if (input.dueAt !== undefined && requestedDueAt !== existing.dueAt) {
        if (explicitDeadlineChange) {
          resolvedDueAt = requestedDueAt;
          if (input.dueText !== undefined) resolvedDueText = cleanText(input.dueText, 160) || null;
        } else {
          preservedPromisedDueAt = true;
        }
      } else if (input.dueText !== undefined && explicitDeadlineChange) {
        resolvedDueText = cleanText(input.dueText, 160) || null;
      }
    }

    const followUpAt = status === 'done' ? null
      : input.followUpAt !== undefined ? isoOrNull(input.followUpAt) : existing?.followUpAt ?? null;
    if (status === 'open' && input.followUpAt != null && input.followUpAt !== '' && !followUpAt) {
      throw new Error('复查时间无效，请提供带时区的 ISO 时间');
    }
    const settled = existing?.followUpLease && followUpAt !== existing.followUpAt;
    const checked = (existing?.checkCount ?? 0) + (settled && existing.followUpLease.until > +new Date(now) ? 1 : 0);
    const resume = userReschedule === true && checked >= MAX_CHECKS
      && input.followUpAt != null && followUpAt && Date.parse(followUpAt) > Date.parse(nowIso);

    const nextInstruction = (input.followUpInstruction ?? input.check) !== undefined
      ? (cleanText(input.followUpInstruction ?? input.check, 800) || null)
      : (existing?.followUpInstruction ?? null);
    const nextPlan = input.followUpPlan !== undefined
      ? (input.followUpPlan
          ? compileFollowUpPlan(input.followUpPlan, nextInstruction, { anchorDate: nowIso })
          : null)
      : (existing?.followUpPlan
          || (nextInstruction && nextInstruction !== existing?.followUpInstruction
            ? compileFollowUpPlan(null, nextInstruction, { anchorDate: nowIso })
            : null));

    const businessChanged = !existing
      || existing.content !== content
      || existing.kind !== kind
      || existing.endpointKind !== endpointKind
      || existing.status !== status
      || existing.dueAt !== resolvedDueAt
      || existing.dueText !== resolvedDueText
      || existing.followUpAt !== followUpAt
      || existing.followUpInstruction !== nextInstruction
      || existing.note !== (input.note !== undefined ? (cleanText(input.note, 500) || null) : (existing?.note ?? null));

    // Only a signed snapshot can supply source version metadata. Older
    // receivers used arrival time and did not copy the primary's check count.
    const sourceTime = mirrored ? isoOrNull(input.updatedAt) : null;
    const hasCount = mirrored && Number.isInteger(input.checkCount)
      && input.checkCount >= 0 && input.checkCount <= MAX_CHECKS;
    const sourceRevision = sourceTime && hasCount && Number.isSafeInteger(input.revision)
      && input.revision > 0 ? input.revision : null;
    const advanced = existing && sourceRevision && sourceRevision > existing.revision;
    if (mirrored && existing) {
      const sameSlot = followUpAt && existing.followUpAt === followUpAt;
      const alignLegacy = sameSlot && hasCount && !businessChanged
        && existing.linkedReminderId === (input.linkedReminderId || undefined)
        && existing.idempotencyKey === (keyParam || null);
      if (existing.id !== idParam || existing.status === 'done' ||
          (sourceRevision && sourceRevision < existing.revision) ||
          existing.followUpLease?.until > Date.now() || this.#running.has(targetScope + ':' + existing.id) ||
          (!advanced && followUpAt && existing.lastCheckedAtSlot === followUpAt) ||
          (!sourceTime && existing.lastCheckedAtSlot) ||
          (sourceTime && sourceTime <= existing.updatedAt && !alignLegacy)) {
        return { created: false, item: publicItem(existing) };
      }
      if (!advanced && !businessChanged && sourceTime === existing.updatedAt &&
          (!hasCount || input.checkCount === (existing.peerBaseCount ?? existing.checkCount))) {
        return { created: false, item: publicItem(existing) };
      }
    }
    const mirrorCount = hasCount && existing?.followUpAt === followUpAt
      ? Math.max(checked, input.checkCount) : input.checkCount;
    const next = normalizeItem({
      id: existing?.id || idParam || `trk-${crypto.randomUUID().slice(0, 12)}`,
      revision: sourceRevision ?? (existing ? (businessChanged ? existing.revision + 1 : existing.revision) : 1),
      idempotencyKey: keyParam || existing?.idempotencyKey || null,
      kind,
      endpointKind,
      status,
      scope: targetScope,
      content,
      dueAt: resolvedDueAt,
      dueText: resolvedDueText,
      dueTextRecordedAt: resolvedDueText && (resolvedDueText !== existing?.dueText ||
        (explicitDeadlineChange && input.dueText && resolvedDueAt !== existing?.dueAt))
        ? (mirrored ? isoOrNull(input.dueTextRecordedAt) : nowIso) : existing?.dueTextRecordedAt,
      followUpAt,
      followUpLease: settled ? null : existing?.followUpLease,
      followUpInstruction: nextInstruction,
      followUpPlan: nextPlan,
      notifiedSummary: (input.notifiedSummary ?? input.notified) !== undefined
        ? (input.notifiedSummary ?? input.notified)
        : existing?.notifiedSummary ?? null,
      notifiedMessageIds: existing?.notifiedMessageIds ?? [],
      linkedReminderId: input.linkedReminderId !== undefined
        ? (cleanText(input.linkedReminderId, 120) || null)
        : (existing?.linkedReminderId ?? null),
      closedByWakeId: status === 'done' ? (existing?.closedByWakeId ?? null) : null,
      note: input.note !== undefined ? input.note : existing?.note ?? null,
      sourceRef: input.sourceRef !== undefined ? input.sourceRef : existing?.sourceRef ?? null,
      checkCount: hasCount ? mirrorCount : resume ? 0 : checked,
      lastCheckedAtSlot: userReschedule || advanced ? null : hasCount && input.followUpAt === null
        && input.checkCount > (existing?.checkCount ?? 0) ? existing?.followUpAt : existing?.lastCheckedAtSlot,
      peerBaseCount: hasCount && mirrorCount !== input.checkCount ? input.checkCount : undefined,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: sourceTime || (businessChanged ? nowIso : (existing?.updatedAt ?? nowIso)),
    });

    if (existingIdx >= 0) {
      this.items[existingIdx] = next;
    } else {
      this.items.unshift(next);
      this.prune(now);
      if (this.items.length > MAX_ITEMS) this.items.length = MAX_ITEMS;
    }
    this.#save();
    return {
      created: existingIdx < 0,
      item: publicItem(next),
      ...(preservedPromisedDueAt ? { preservedPromisedDueAt: true } : {}),
    };
  }

  markDone(id, { scope = 'local', note = null, now = new Date(), wakeId = null } = {}) {
    const targetScope = normalizeScope(scope);
    const key = cleanText(id, 200);
    const idx = this.items.findIndex(
      (item) => item.scope === targetScope && (item.id === key || (item.idempotencyKey && item.idempotencyKey === key)),
    );
    if (idx < 0) return { ok: false, error: '未找到该跟进事项' };
    const prior = this.items[idx];
    const nowIso = new Date(now).toISOString();
    const updated = normalizeItem({
      ...prior,
      followUpLease: undefined,
      revision: prior.status === 'done' ? prior.revision : prior.revision + 1,
      status: 'done',
      followUpAt: null,
      ...(wakeId ? { closedByWakeId: cleanText(wakeId, 120) } : {}),
      ...(note ? { note: cleanText(note, 500) } : {}),
      updatedAt: nowIso,
    });
    this.items[idx] = updated;
    this.#save();
    return { ok: true, item: publicItem(updated) };
  }

  /**
   * Validates `--notify-items` specs (`id` or `id@expectedRevision`) right before publishing
   * a proactive reminder. Fails closed if an item was closed/deleted externally or if its
   * revision moved past `expectedRevision`, preventing late/zombie reminders.
   */
  validateNotifyItems(rawSpecs, { scope = 'local', wakeId = null } = {}) {
    const targetScope = normalizeScope(scope);
    const specs = normalizeNotifyItemSpecs(rawSpecs);
    if (specs.length === 0) return { ok: true, items: [] };
    const conflicts = [];
    const matched = [];
    for (const spec of specs) {
      if (spec.invalidRevision) {
        conflicts.push({ id: spec.id, reason: 'invalid_revision' });
        continue;
      }
      const item = this.items.find(
        (row) => row.scope === targetScope && (row.id === spec.id || (row.idempotencyKey && row.idempotencyKey === spec.id)),
      );
      if (!item) {
        conflicts.push({ id: spec.id, reason: 'missing_or_retracted' });
        continue;
      }
      const closedInThisWake = item.status === 'done' && wakeId && item.closedByWakeId === wakeId;
      if (item.status !== 'open' && !closedInThisWake) {
        conflicts.push({ id: item.id, reason: 'already_closed', actualRevision: item.revision });
        continue;
      }
      if (spec.expectedRevision !== null && item.revision !== spec.expectedRevision && !closedInThisWake) {
        conflicts.push({
          id: item.id,
          reason: 'revision_mismatch',
          expectedRevision: spec.expectedRevision,
          actualRevision: item.revision,
        });
        continue;
      }
      matched.push({ item: publicItem(item), spec });
    }
    if (conflicts.length > 0) {
      return { ok: false, code: 'TRACKING_ITEM_CONFLICT', conflicts };
    }
    return { ok: true, items: matched };
  }

  /**
   * Atomically appends `messageId` to each linked item's `notifiedMessageIds` after
   * proactive delivery succeeds, and closes one-time `reminder` items only after delivery.
   */
  recordNotifiedMessages(rawSpecs, messageId, { scope = 'local', now = new Date(), wakeId = null } = {}) {
    const cleanMsgId = cleanText(messageId, 120);
    if (!cleanMsgId) return { ok: false, error: 'missing_message_id' };
    const check = this.validateNotifyItems(rawSpecs, { scope, wakeId });
    if (!check.ok) return check;
    if (check.items.length === 0) return { ok: true, linkedIds: [], closedIds: [] };

    const targetScope = normalizeScope(scope);
    const nowIso = new Date(now).toISOString();
    const linkedIds = [];
    const closedIds = [];
    let dirty = false;

    for (const { item: pub, spec } of check.items) {
      const idx = this.items.findIndex((row) => row.scope === targetScope && row.id === pub.id);
      if (idx < 0) continue;
      const current = this.items[idx];
      const nextIds = current.notifiedMessageIds.includes(cleanMsgId)
        ? current.notifiedMessageIds
        : [...current.notifiedMessageIds, cleanMsgId].slice(-MAX_NOTIFIED_MESSAGE_IDS);
      const shouldCloseOneTime = current.status === 'open' && (
        spec.closeOnDelivery === true
        || (current.endpointKind === 'reminder' && !current.followUpAt)
      );
      if (nextIds !== current.notifiedMessageIds || shouldCloseOneTime) {
        this.items[idx] = normalizeItem({
          ...current,
          ...(shouldCloseOneTime
            ? {
                followUpLease: undefined,
                status: 'done',
                followUpAt: null,
                revision: current.revision + 1,
                ...(wakeId ? { closedByWakeId: cleanText(wakeId, 120) } : {}),
                updatedAt: nowIso,
              }
            : {}),
          notifiedMessageIds: nextIds,
        });
        dirty = true;
      }
      linkedIds.push(current.id);
      if (shouldCloseOneTime) closedIds.push(current.id);
    }
    if (dirty) this.#save();
    return { ok: true, linkedIds, closedIds };
  }

  /**
   * Retracts (deletes) open tracking items derived from a reminder/pocket-note that the user
   * explicitly deleted/abandoned (as opposed to completing). Returns raw items for lossless Undo.
   */
  retractByReminder({ reminderId, eventKitIdentifier = null, text = null } = {}, { scope = 'local' } = {}) {
    const targetScope = normalizeScope(scope);
    const remId = cleanText(reminderId, 120);
    const ekId = cleanText(eventKitIdentifier, 120);
    const normText = normalizeMatchText(text);
    if (!remId && !ekId && !normText) return [];

    const expectedRefs = new Set(
      [
        remId ? `reminder:${remId}` : null,
        remId ? `rem:${remId}` : null,
        remId || null,
        ekId ? `eventkit:${ekId}` : null,
      ].filter(Boolean).map((s) => s.toLowerCase()),
    );

    const retracted = [];
    this.items = this.items.filter((item) => {
      if (item.scope !== targetScope || item.status !== 'open') return true;
      const src = String(item.sourceRef || '').trim().toLowerCase();
      // Explicit IDs take precedence over a coincidentally identical reminder title.
      if (remId && item.linkedReminderId && item.linkedReminderId !== remId) return true;
      const linkedMatch = remId && item.linkedReminderId === remId;
      const refMatch = src && expectedRefs.has(src);
      const textFromReminderSource = normText.length >= 4
        && (/^(?:reminder|rem|pocket[-_]?note|随手|提醒)/iu.test(src) || linkedMatch)
        && normalizeMatchText(item.content) === normText;
      if (linkedMatch || refMatch || textFromReminderSource) {
        retracted.push({ ...item });
        return false;
      }
      return true;
    });

    if (retracted.length > 0) this.#save();
    return retracted;
  }

  restoreItems(rawItems = []) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) return 0;
    let restored = 0;
    for (const raw of rawItems) {
      const item = normalizeItem(raw);
      if (!item) continue;
      if (this.items.some((existing) => existing.scope === item.scope && existing.id === item.id)) continue;
      this.items.unshift(item);
      restored += 1;
    }
    if (restored > 0) {
      if (this.items.length > MAX_ITEMS) this.items.length = MAX_ITEMS;
      this.#save();
    }
    return restored;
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
      // Elapsed dueAt alone NEVER prunes an open outcome/commitment; only true inactivity >= openTtl (90d) prunes.
      if (item.status === 'open' && nowMs - updatedMs > openTtl) return false;
      return true;
    });
    if (this.items.length !== before) this.#save();
    return before - this.items.length;
  }
}
