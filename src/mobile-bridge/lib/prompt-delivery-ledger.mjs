import crypto from 'node:crypto';

const MAX_TRACKED_SESSIONS = 16;
const MAX_CONFIRMED_ITEMS = 64;

function normalizeItemForDigest(item) {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id || '').trim();
  const bucket = String(item.bucket || 'preferences').trim();
  const text = String(item.text || '').trim();
  const topic = String(item.topic || '').trim();
  if (!id && !text) return null;
  return { id: id || `${bucket}:${text.slice(0, 24)}`, bucket, text, topic };
}

function stableItemsList(items = []) {
  const seen = new Map();
  for (const raw of Array.isArray(items) ? items : []) {
    const norm = normalizeItemForDigest(raw);
    if (!norm) continue;
    seen.set(norm.id, norm);
  }
  return [...seen.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MAX_CONFIRMED_ITEMS);
}

/**
 * Computes a deterministic SHA-256 digest over the active living-memory items
 * delivered to a Butler session.
 */
export function computeMemoryDeliveryDigest(items = []) {
  const canonical = stableItemsList(items).map(({ id, bucket, text, topic }) => [id, bucket, topic, text]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 24);
}

/**
 * Computes a minimal delta between previously confirmed memory items and the
 * next active set so append-only updates never mutate earlier prompt prefixes.
 */
export function computeMemoryDelta(prevItems = [], nextItems = []) {
  const prevMap = new Map(stableItemsList(prevItems).map((item) => [item.id, item]));
  const nextList = stableItemsList(nextItems);
  const nextMap = new Map(nextList.map((item) => [item.id, item]));

  const added = [];
  const updated = [];
  const removed = [];

  for (const next of nextList) {
    const prev = prevMap.get(next.id);
    if (!prev) {
      added.push(next);
    } else if (prev.text !== next.text || prev.bucket !== next.bucket || prev.topic !== next.topic) {
      updated.push(next);
    }
  }
  for (const prev of prevMap.values()) {
    if (!nextMap.has(prev.id)) {
      removed.push({ id: prev.id, bucket: prev.bucket, topic: prev.topic });
    }
  }

  return {
    added,
    updated,
    removed,
    changed: added.length > 0 || updated.length > 0 || removed.length > 0,
  };
}

function formatMemoryLine(item) {
  const bucketTag = item.bucket ? `[${item.bucket}] ` : '';
  return `- (${item.id}) ${bucketTag}${item.text}`;
}

/**
 * Renders either a full baseline `<dot_living_memory>` block or a compact
 * append-only `<dot_living_memory_update>` block for the current user turn.
 */
export function renderAppendOnlyMemoryBlock({ mode, fullEnvelope = '', items = [], delta = null } = {}) {
  if (mode === 'skip') return '';
  if (mode === 'full') {
    if (fullEnvelope) return fullEnvelope;
    const list = stableItemsList(items);
    if (!list.length) return '';
    return [
      '<dot_living_memory>',
      '以下是经用户确认的长期记忆（后续轮次仅在变更时通过 <dot_living_memory_update> 增量追加，以保持前缀缓存稳定）：',
      ...list.map(formatMemoryLine),
      '</dot_living_memory>',
    ].join('\n');
  }
  if (mode === 'delta' && delta?.changed) {
    const lines = [
      '<dot_living_memory_update>',
      '以下是长期记忆自上一确认轮次以来的增量变化（未提及条目保持原样有效，以此为准覆盖旧条目）：',
    ];
    for (const item of delta.added) {
      lines.push(`+ 新增 ${formatMemoryLine(item)}`);
    }
    for (const item of delta.updated) {
      lines.push(`~ 更新 ${formatMemoryLine(item)}`);
    }
    for (const item of delta.removed) {
      lines.push(`- 移除 (${item.id})`);
    }
    lines.push('</dot_living_memory_update>');
    return lines.join('\n');
  }
  return '';
}

function cloneSlot(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      status: 'absent',
      confirmedSha: null,
      confirmedItems: [],
      confirmedTurnId: null,
      resendRequired: false,
      reason: null,
      updatedAt: null,
    };
  }
  const status = raw.status === 'confirmed' || raw.status === 'resend_required' ? raw.status : 'absent';
  return {
    status,
    confirmedSha: typeof raw.confirmedSha === 'string' ? raw.confirmedSha : null,
    confirmedItems: stableItemsList(raw.confirmedItems),
    confirmedTurnId: typeof raw.confirmedTurnId === 'string' ? raw.confirmedTurnId : null,
    resendRequired: Boolean(raw.resendRequired) || status === 'resend_required',
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

/**
 * Clean-room per-session 3-state prompt delivery ledger (`absent` | `confirmed` | `resend_required`)
 * that keeps mutable user memory out of the static prefix and sends append-only deltas
 * only after a previous delivery is confirmed by a successful turn.
 */
export class PromptDeliveryLedger {
  constructor(serialized = null) {
    this.#sessions = new Map();
    const rawSessions = serialized && typeof serialized === 'object' && serialized.sessions && typeof serialized.sessions === 'object'
      ? serialized.sessions
      : (serialized && typeof serialized === 'object' ? serialized : {});
    for (const [sessionId, slot] of Object.entries(rawSessions)) {
      if (!sessionId || typeof sessionId !== 'string') continue;
      if (this.#sessions.size >= MAX_TRACKED_SESSIONS) break;
      this.#sessions.set(sessionId, cloneSlot(slot));
    }
  }

  #sessions;

  #ensureSlot(sessionId) {
    const key = String(sessionId || '').trim();
    if (!key) return null;
    let slot = this.#sessions.get(key);
    if (!slot) {
      slot = cloneSlot(null);
      if (this.#sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldestKey = this.#sessions.keys().next().value;
        if (oldestKey !== undefined) this.#sessions.delete(oldestKey);
      }
      this.#sessions.set(key, slot);
    } else {
      // Refresh LRU insertion order
      this.#sessions.delete(key);
      this.#sessions.set(key, slot);
    }
    return slot;
  }

  getSlot(sessionId) {
    const slot = this.#sessions.get(String(sessionId || '').trim());
    return slot ? cloneSlot(slot) : cloneSlot(null);
  }

  /**
   * Computes whether the current turn should emit `full`, `delta`, or `skip`
   * without mutating confirmed state until `confirmDelivery` is called.
   */
  planMemoryDelivery({
    sessionId,
    items = [],
    fullEnvelope = '',
    forceFull = false,
  } = {}) {
    const normalizedItems = stableItemsList(items);
    const nextSha = computeMemoryDeliveryDigest(normalizedItems);
    const slot = this.getSlot(sessionId);

    const mustSendFull = Boolean(
      forceFull
      || slot.status !== 'confirmed'
      || slot.resendRequired
      || !slot.confirmedSha,
    );

    if (mustSendFull) {
      const rendered = renderAppendOnlyMemoryBlock({
        mode: 'full',
        fullEnvelope,
        items: normalizedItems,
      });
      return {
        mode: 'full',
        sha: nextSha,
        items: normalizedItems,
        envelope: rendered,
        delta: null,
      };
    }

    if (slot.confirmedSha === nextSha) {
      return {
        mode: 'skip',
        sha: nextSha,
        items: normalizedItems,
        envelope: '',
        delta: { added: [], updated: [], removed: [], changed: false },
      };
    }

    const delta = computeMemoryDelta(slot.confirmedItems, normalizedItems);
    if (!delta.changed) {
      return {
        mode: 'skip',
        sha: nextSha,
        items: normalizedItems,
        envelope: '',
        delta,
      };
    }

    const rendered = renderAppendOnlyMemoryBlock({
      mode: 'delta',
      items: normalizedItems,
      delta,
    });
    return {
      mode: 'delta',
      sha: nextSha,
      items: normalizedItems,
      envelope: rendered,
      delta,
    };
  }

  confirmDelivery(sessionId, { sha, items = [], turnId = null, now = new Date() } = {}) {
    const slot = this.#ensureSlot(sessionId);
    if (!slot) return false;
    const normalizedItems = stableItemsList(items);
    slot.status = 'confirmed';
    slot.confirmedSha = typeof sha === 'string' && sha ? sha : computeMemoryDeliveryDigest(normalizedItems);
    slot.confirmedItems = normalizedItems;
    slot.confirmedTurnId = turnId ? String(turnId) : null;
    slot.resendRequired = false;
    slot.reason = null;
    slot.updatedAt = new Date(now).toISOString();
    return true;
  }

  markResendRequired(sessionId, reason = 'uncertain_turn', now = new Date()) {
    const slot = this.#ensureSlot(sessionId);
    if (!slot) return false;
    slot.status = 'resend_required';
    slot.resendRequired = true;
    slot.reason = String(reason || 'uncertain_turn').slice(0, 80);
    slot.updatedAt = new Date(now).toISOString();
    return true;
  }

  clearSession(sessionId) {
    return this.#sessions.delete(String(sessionId || '').trim());
  }

  serialize() {
    const sessions = {};
    for (const [sessionId, slot] of this.#sessions.entries()) {
      sessions[sessionId] = {
        status: slot.status,
        confirmedSha: slot.confirmedSha,
        confirmedItems: slot.confirmedItems,
        confirmedTurnId: slot.confirmedTurnId,
        resendRequired: slot.resendRequired,
        reason: slot.reason,
        updatedAt: slot.updatedAt,
      };
    }
    return { version: 1, sessions };
  }
}
