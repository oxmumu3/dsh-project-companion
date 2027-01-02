const DEFAULT_STALE_UNREAD_MS = 7 * 24 * 3600_000;
const DEFAULT_PUSH_DEDUP_WINDOW_MS = 15 * 60_000;
const MAX_PUSH_DEDUP_ENTRIES = 256;

const ROUTINE_PLUMBING_TITLE_RE = /(日报刷新|收盘同步|雷达晨间刷新|雷达晚间同步)/u;
const DIGEST_TITLE_BUCKETS = [
  ['daily_refresh', /(日报刷新|雷达晨间刷新)/u],
  ['evening_sync', /(收盘同步|雷达晚间同步)/u],
  ['morning_brief', /(晨间|早报|每日简报|日程速览)/u],
  ['progress_scan', /(进展扫描|在办进展)/u],
];

/**
 * Returns true if the message has an active Sentinel approval widget that must
 * never be automatically superseded or bulk-dismissed.
 */
export function hasPendingApprovalWidget(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.tier === 'C') return true;
  if (!Array.isArray(message.widgets)) return false;
  return message.widgets.some((w) => w && w.kind === 'action_confirm' && (!w.status || w.status === 'pending'));
}

/**
 * Returns true if the message is a routine plumbing receipt that belongs in
 * Coverage Receipt rather than driving unread proactive badge inflation.
 */
export function isRoutinePlumbingLog(message) {
  if (!message || message.role !== 'assistant' || !message.proactive) return false;
  if (message.dotSend || message.proactiveSource === 'dot_send' || message.source === 'dot-send') return false;
  if (message.advisorItem || hasPendingApprovalWidget(message)) return false;
  const title = String(message.proactiveTitle || '').trim();
  if (ROUTINE_PLUMBING_TITLE_RE.test(title)) return true;
  const text = String(message.text || '');
  return text.includes('dot-butler-ctl microcard refresh') || text.includes('build_microcard.py');
}

function normalizeTitleForDedup(rawTitle) {
  return String(rawTitle || '')
    .trim()
    .toLowerCase()
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/gu, '')
    .replace(/\b\d{1,2}[:：]\d{2}\b/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 64);
}

/**
 * Derives a privacy-scoped deduplication key for proactive digests, routines,
 * and advisor item revisions. Non-proactive messages, dot-send drops, and
 * messages with pending approvals always return null.
 */
export function resolveProactiveDedupKey(message) {
  if (!message || typeof message !== 'object' || !message.proactive) return null;
  if (message.dotSend || message.proactiveSource === 'dot_send' || message.source === 'dot-send') return null;
  if (hasPendingApprovalWidget(message)) return null;
  const scope = message.privacyScope === 'google_isolated' ? 'google_isolated' : 'local';

  if (message.routineId && typeof message.routineId === 'string') {
    return `${scope}:routine:${message.routineId.trim()}`;
  }
  const advisorId = message.advisorItem?.id;
  if (typeof advisorId === 'string' && advisorId.trim()) {
    return `${scope}:advisor:${advisorId.trim()}`;
  }
  const title = String(message.proactiveTitle || '').trim();
  if (!title) return null;
  for (const [bucket, re] of DIGEST_TITLE_BUCKETS) {
    if (re.test(title)) {
      return `${scope}:digest:${bucket}`;
    }
  }
  const norm = normalizeTitleForDedup(title);
  return norm ? `${scope}:title:${norm}` : null;
}

/**
 * Marks older unread proactive messages sharing the same privacy-scoped dedup
 * key as read and superseded by the incoming message. Never touches pending
 * Sentinel approval widgets.
 */
export function supersedeOlderProactiveMessages(messages, incoming, nowIso = new Date().toISOString()) {
  if (!Array.isArray(messages) || !incoming || !incoming.id) {
    return { supersededCount: 0, supersededIds: [] };
  }
  const key = resolveProactiveDedupKey(incoming);
  if (!key) {
    return { supersededCount: 0, supersededIds: [] };
  }
  const supersededIds = [];
  for (const msg of messages) {
    if (!msg || msg.id === incoming.id || !msg.proactive) continue;
    if (hasPendingApprovalWidget(msg)) continue;
    if (msg.readAt && msg.unread !== true) continue;
    if (resolveProactiveDedupKey(msg) !== key) continue;
    msg.unread = false;
    msg.readAt = msg.readAt || nowIso;
    msg.supersededBy = incoming.id;
    supersededIds.push(msg.id);
  }
  return { supersededCount: supersededIds.length, supersededIds };
}

/**
 * Counts actionable unread proactive messages, excluding superseded copies,
 * routine plumbing receipts, and stale unread items older than `staleWindowMs`
 * (unless they carry a pending approval widget or unresolved high-priority decision).
 */
export function countActionableUnreadProactive(messages, {
  now = new Date(),
  staleWindowMs = DEFAULT_STALE_UNREAD_MS,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  const nowMs = new Date(now).getTime();
  let count = 0;
  for (const msg of messages) {
    if (!msg || !msg.proactive) continue;
    const isUnread = msg.unread === true || (!msg.readAt && msg.unread !== false);
    if (!isUnread) continue;
    if (msg.supersededBy) continue;
    if (isRoutinePlumbingLog(msg)) continue;
    const mustKeep = hasPendingApprovalWidget(msg)
      || (msg.advisorItem?.disposition === 'decision' && msg.advisorItem?.priority === 'high');
    if (!mustKeep && staleWindowMs > 0 && Number.isFinite(nowMs)) {
      const ts = Date.parse(msg.createdAt || '');
      if (Number.isFinite(ts) && nowMs - ts > staleWindowMs) continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Explicitly marks stale unread proactive messages older than `olderThanHours`
 * as read without mutating pending approval widgets or user chat turns.
 */
export function markStaleProactiveMessagesRead(messages, {
  now = new Date(),
  olderThanHours = 24,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { markedCount: 0, markedIds: [] };
  }
  const hours = Number.isFinite(Number(olderThanHours)) && Number(olderThanHours) >= 0 ? Number(olderThanHours) : 24;
  const nowDate = new Date(now);
  const nowIso = nowDate.toISOString();
  const cutoffMs = nowDate.getTime() - hours * 3600_000;
  const markedIds = [];
  for (const msg of messages) {
    if (!msg || !msg.proactive) continue;
    const isUnread = msg.unread === true || (!msg.readAt && msg.unread !== false);
    if (!isUnread) continue;
    if (hasPendingApprovalWidget(msg)) continue;
    const ts = Date.parse(msg.createdAt || '');
    if (Number.isFinite(ts) && ts > cutoffMs) continue;
    msg.unread = false;
    msg.readAt = msg.readAt || nowIso;
    markedIds.push(msg.id);
  }
  return { markedCount: markedIds.length, markedIds };
}

/**
 * Sliding-window deduplicator for APNs milestone/proactive/approval pushes so
 * failovers or retries do not buzz the user's lock screen repeatedly.
 */
export class MilestonePushDeduplicator {
  constructor({ windowMs = DEFAULT_PUSH_DEDUP_WINDOW_MS, maxEntries = MAX_PUSH_DEDUP_ENTRIES } = {}) {
    this.windowMs = Math.max(0, Number(windowMs) || DEFAULT_PUSH_DEDUP_WINDOW_MS);
    this.maxEntries = Math.max(16, Number(maxEntries) || MAX_PUSH_DEDUP_ENTRIES);
    this.#seen = new Map();
  }

  #seen;

  #prune(nowMs) {
    if (this.windowMs <= 0) {
      this.#seen.clear();
      return;
    }
    for (const [key, ts] of this.#seen.entries()) {
      if (nowMs - ts >= this.windowMs) {
        this.#seen.delete(key);
      }
    }
    while (this.#seen.size > this.maxEntries) {
      const oldestKey = this.#seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.#seen.delete(oldestKey);
    }
  }

  shouldSend(rawKey, now = Date.now()) {
    const key = String(rawKey || '').trim();
    if (!key || this.windowMs <= 0) return true;
    const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
    this.#prune(nowMs);
    const prev = this.#seen.get(key);
    if (prev !== undefined && nowMs - prev < this.windowMs) {
      return false;
    }
    return true;
  }

  record(rawKey, now = Date.now()) {
    const key = String(rawKey || '').trim();
    if (!key) return;
    const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
    this.#prune(nowMs);
    this.#seen.delete(key);
    this.#seen.set(key, nowMs);
  }

  clear() {
    this.#seen.clear();
  }
}

export function buildMilestonePushDedupKey({ category, title, extra } = {}) {
  const cat = String(category || extra?.kind || '').trim().toUpperCase();
  if (!cat) return null;
  if (!['DOT_PROACTIVE', 'PROACTIVE', 'DOT_APPROVAL', 'APPROVAL', 'MILESTONE', 'DOT_MILESTONE'].includes(cat)) {
    return null;
  }
  const scope = extra?.privacyScope === 'google_isolated' ? 'google' : 'local';
  const stableId = extra?.dedupKey || extra?.actionId || extra?.approvalId || extra?.messageId || normalizeTitleForDedup(title);
  if (!stableId) return null;
  return `${scope}:${cat}:${String(stableId).slice(0, 120)}`;
}
