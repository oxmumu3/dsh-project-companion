import { reviewJournal } from './review-receipts.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runWorkspaceContext } from './context-linker.mjs';
import { readDomain, readOptional, record } from './dsh-storage.mjs';

export const GOOGLE_PULSE_SOURCES = new Set(['google_suite', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides']);
const LOCAL_PULSE_SOURCES = new Set(['flomo', 'dida', 'eventkit', 'workspace', 'desktop', 'preparation']);
export const PULSE_DEBOUNCE_MS = 90_000;
export const EVENT_SETTLE_MS = 60_000;
export const MAX_SETTLE_WAIT_MS = 180_000;
export const STALE_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
export const PULSE_CHAT_IDLE_MS = 180_000;

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = (value, max) => typeof value === 'string' && value.length <= max ? value.trim() : '';
const aliases = {
  workspaces: 'workspace', ticktick: 'dida', apple: 'eventkit', dsh: 'desktop',
  google: 'google_suite', google_calendar: 'calendar', google_drive: 'drive', google_docs: 'docs',
};
const stage4Sources = new Set([...GOOGLE_PULSE_SOURCES, ...LOCAL_PULSE_SOURCES]);
const MAX_EVENTS_PER_DELTA = 100;

export const DEFAULT_PROACTIVE_SETTINGS = Object.freeze({
  cadence: '10m', autoPrebake: true, dailyPrebakeCap: 2, dailyPushCap: 10,
  quietHours: Object.freeze({ start: '22:30', end: '08:00' }),
});

export function normalizeProactiveSettings(value) {
  const defaults = DEFAULT_PROACTIVE_SETTINGS;
  const clock = (stamp, fallback) => typeof stamp === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(stamp) ? stamp : fallback;
  const cap = (n, limit) => Number.isSafeInteger(n) ? Math.min(limit, Math.max(1, n)) : limit;
  return {
    cadence: ['10m', 'twice_daily', 'off'].includes(value?.cadence) ? value.cadence : defaults.cadence,
    autoPrebake: typeof value?.autoPrebake === 'boolean' ? value.autoPrebake : defaults.autoPrebake,
    dailyPrebakeCap: cap(value?.dailyPrebakeCap, defaults.dailyPrebakeCap),
    dailyPushCap: cap(value?.dailyPushCap, 10),
    quietHours: { start: clock(value?.quietHours?.start, defaults.quietHours.start),
      end: clock(value?.quietHours?.end, defaults.quietHours.end) },
  };
}

export function pulseDay(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, '0')).join('-');
}

const clockLabel = date => [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');

export function pulseIsQuiet(date, { start, end }) {
  const time = clockLabel(date);
  return start > end ? time >= start || time < end : time >= start && time < end;
}

export function nextQuietEndMs(date, quietHours = DEFAULT_PROACTIVE_SETTINGS.quietHours) {
  const now = date instanceof Date ? date : new Date(date);
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return Date.now();
  const { end } = normalizeProactiveSettings({ quietHours }).quietHours;
  const [endH, endM] = end.split(':').map((n) => Number.parseInt(n, 10));
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), endH, endM, 0, 0);
  if (candidate.getTime() <= nowMs) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, endH, endM, 0, 0).getTime();
  }
  return candidate.getTime();
}

function isCalendarCancellationEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const kind = String(event.kind || '').toLowerCase();
  const status = String(event.status || '').toLowerCase();
  if (kind === 'calendar_cancelled') return true;
  if ((kind === 'calendar' || event.source === 'calendar' || event.source === 'eventkit') && status === 'cancelled') {
    return true;
  }
  return false;
}

/**
 * Quiet-hours delivery gate:
 * - Outside quiet hours: deliver immediately.
 * - Inside quiet hours:
 *   - Explicitly urgent events penetrate immediately.
 *   - Timed calendar cancellations starting before quiet-hours end (falling back to originalStartAt)
 *     penetrate immediately; all-day cancellations, undated cancellations, or cancellations starting
 *     at/after quiet-hours end wait until morning.
 *   - All other non-urgent events defer until nextQuietEndMs(now, quietHours).
 */
export function evaluateQuietGate(events = [], {
  now = new Date(),
  quietHours = DEFAULT_PROACTIVE_SETTINGS.quietHours,
  explicitUrgent = false,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const normalizedQuiet = normalizeProactiveSettings({ quietHours }).quietHours;
  const inQuiet = pulseIsQuiet(nowDate, normalizedQuiet);
  if (!inQuiet) {
    return { gated: false, urgent: Boolean(explicitUrgent), deliverAt: nowMs };
  }
  if (explicitUrgent) {
    return { gated: false, urgent: true, deliverAt: nowMs };
  }
  const morningMs = nextQuietEndMs(nowDate, normalizedQuiet);
  const rows = Array.isArray(events) ? events : (events ? [events] : []);
  for (const ev of rows) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.urgent === true && !isCalendarCancellationEvent(ev)) {
      return { gated: false, urgent: true, deliverAt: nowMs };
    }
    if (isCalendarCancellationEvent(ev)) {
      if (ev.allDay === true) continue;
      const startMs = time(ev.startAt ?? ev.originalStartAt ?? ev.originalStartTime);
      if (!startMs) continue;
      if (startMs >= nowMs - 15 * 60_000 && startMs < morningMs) {
        return { gated: false, urgent: true, deliverAt: nowMs };
      }
    }
  }
  return { gated: true, urgent: false, deliverAt: morningMs };
}

export function pulsePollDue(lastPoll, now, cadence, force) {
  if (force) return true;
  if (cadence === 'twice_daily' && now.getHours() < 8) return false;
  if (!Number.isFinite(lastPoll)) return true;
  if (cadence === '10m') return now.getTime() - lastPoll >= 600_000;
  const twiceDailySlot = date => pulseDay(date) + (date.getHours() < 18 ? ':morning' : ':evening');
  return twiceDailySlot(new Date(lastPoll)) !== twiceDailySlot(now);
}

export function pulseReaderEntries(readers) {
  const entries = new Map();
  for (const [name, reader] of Object.entries(readers ?? {})) {
    const source = Object.hasOwn(aliases, name) ? aliases[name] : name;
    if (stage4Sources.has(source) && typeof reader?.readCursor === 'function' && typeof reader?.readDelta === 'function') {
      entries.set(source, reader);
    }
  }
  return entries;
}

export function cursorToken(value) {
  const token = record(value) ? value.token : value;
  return clean(token, 4096) || null;
}

export function pulseEvent(source, value, now) {
  const id = clean(value?.id ?? value?.external_id ?? value?.externalId, 500);
  const state = clean(value?.state, 500);
  if (!id || !state) return null;
  const declaredSource = value.source;
  if (!GOOGLE_PULSE_SOURCES.has(source) &&
      (GOOGLE_PULSE_SOURCES.has(declaredSource) || GOOGLE_PULSE_SOURCES.has(aliases[declaredSource]))) return null;
  const origin = source === 'google_suite' && GOOGLE_PULSE_SOURCES.has(declaredSource) ? declaredSource : source;
  const resolvedStartAt = time(value.startAt ?? value.originalStartTime ?? value.originalStartAt);
  const originalStartAt = time(value.originalStartTime ?? value.originalStartAt);
  const status = clean(value.status, 60);
  return {
    readerSource: source, source: origin, id, state, key: hash([origin, id, state, pulseDay(now)]),
    text: typeof value.text === 'string' ? value.text.trim().slice(0, 24_000) : '',
    kind: clean(value.kind, 100),
    ...(status ? { status } : {}),
    ...(value.urgent === true ? { urgent: true } : {}),
    startAt: resolvedStartAt,
    ...(originalStartAt ? { originalStartAt } : {}),
    endAt: time(value.endAt),
    allDay: value.allDay === true,
    workspace: clean(value.workspace, 150),
  };
}

function time(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// Persist only bounded watermark metadata. Source bodies stay in memory for
// the duration of one classifier call and are never part of this structure.
function safeCursor(value) {
  const token = cursorToken(value);
  if (!token) return null;
  if (!record(value?.items)) return { token };
  const items = Object.fromEntries(Object.entries(value.items)
    .filter(([key, revision]) => /^[a-f0-9]{64}$/.test(key) && /^[a-f0-9]{64}$/.test(revision))
    .slice(0, 4_000));
  return { token, items };
}

export function createPulseWatermarks({ readers, ledger }) {
  const pending = new Map();
  const entries = pulseReaderEntries(readers);
  const saved = record(ledger.cursors) ? ledger.cursors : {};
  ledger.cursors = saved;
  const missing = new Set();
  const journal = reviewJournal(ledger, entries);

  async function allowed(source, action = 'read') {
    const reader = entries.get(source);
    try {
      return Boolean(reader) && (typeof reader.allowed !== 'function' || await reader.allowed() === true) &&
        (action !== 'deliver' || typeof reader.canUseDelta !== 'function' || await reader.canUseDelta() === true);
    } catch { return false; }
  }

  async function poll(now, sources) {
    let dirty = false;
    await Promise.all([...entries].filter(([source]) => sources.has(source)).map(async ([source, reader]) => {
      try {
        dirty = true;
        if (!await allowed(source)) {
          journal.record(source,'skipped',now,'来源未启用或授权已失效，请先检查连接');
          if (Object.hasOwn(saved, source)) {
            delete saved[source];
            dirty = true;
          }
          pending.delete(source);
          missing.delete(source);
          return;
        }
        const cursor = safeCursor(await reader.readCursor({ now }));
        if (!cursor || !await allowed(source)) {
          journal.record(source,'failed',now,'未得到有效检查结果，请检查连接或重新授权');
          missing.add(source);
          return;
        }
        missing.delete(source);
        if (cursor.token === saved[source]?.token) {
          journal.record(source,'checked',now,'与上次相比无变化');
          pending.delete(source);
          return;
        }
        journal.record(source,'pending',now,'发现变化，等待核对详情');
        if (!saved[source] && reader.includeInitial !== true && !reader.hasInitialRows?.()) {
          journal.record(source,'checked',now,cursor.items && !Object.keys(cursor.items).length
            ? '返回空列表，暂无记录' : '首次记录变化位置，尚无上次结果可比较');
          saved[source] = cursor;
          dirty = true;
        } else if (pending.get(source)?.cursor.token !== cursor.token) {
          const nowMs = now.getTime();
          const existing = pending.get(source);
          const hadOtherPending = [...pending.keys()].some((key) => key !== source && sources.has(key));
          const firstQueuedAt = existing?.firstQueuedAt ?? nowMs;
          const baseWait = hadOtherPending && !existing ? EVENT_SETTLE_MS : PULSE_DEBOUNCE_MS;
          const capAt = firstQueuedAt + MAX_SETTLE_WAIT_MS;
          pending.set(source, {
            cursor,
            readyAt: Math.min(nowMs + baseWait, capAt),
            firstQueuedAt,
          });
          // Cross-source coalescing: when another source arrives while an earlier
          // source is waiting, give the earlier source up to EVENT_SETTLE_MS (bounded
          // by MAX_SETTLE_WAIT_MS) so related events land in one wake Run.
          if (hadOtherPending && !existing) {
            for (const [otherKey, otherEntry] of pending) {
              if (otherKey === source || !sources.has(otherKey)) continue;
              const otherCap = (otherEntry.firstQueuedAt ?? nowMs) + MAX_SETTLE_WAIT_MS;
              otherEntry.readyAt = Math.min(Math.max(otherEntry.readyAt, nowMs + EVENT_SETTLE_MS), otherCap);
            }
          }
        }
      } catch {
        journal.record(source,'failed',now,'读取失败，请检查连接或重新授权');
        missing.add(source);
      }
    }));
    return dirty;
  }

  async function collect(now, sources) {
    const groups = [];
    const nowMs = now.getTime();
    for (const [source, entry] of pending) {
      if (!sources.has(source) || missing.has(source) || entry.readyAt > nowMs || !await allowed(source)) continue;
      try {
        const rows = await entries.get(source).readDelta({
          previous: saved[source]?.token ?? null,
          previousCursor: saved[source] ?? null, cursor: entry.cursor.token, now,
        });
        if (!Array.isArray(rows) || rows.length > MAX_EVENTS_PER_DELTA || !await allowed(source)) {
          journal.record(source,'failed',now,'变化详情暂不可用');
          entry.readyAt = now.getTime() + PULSE_DEBOUNCE_MS;
          continue;
        }
        journal.record(source,'checked',now,rows.length ? '已读取变化，等待判断' : '变化列表为空');
        groups.push({ source, entry, events: rows.map(row => pulseEvent(source, row, now)).filter(Boolean) });
      } catch {
        journal.record(source,'failed',now,'读取变化详情失败');
        entry.readyAt = now.getTime() + PULSE_DEBOUNCE_MS;
      }
    }
    return groups;
  }

  return {
    allowed,
    receipts: journal.receipts,
    registered: id => entries.has(id),
    skip: (id,now,reason) => journal.record(id,'skipped',now,reason),
    poll,
    ready(now, sources) {
      const nowMs = now.getTime();
      const active = [...pending].filter(([source]) => sources.has(source) && !missing.has(source));
      if (active.length === 0) return false;
      const allReady = active.every(([, entry]) => entry.readyAt <= nowMs);
      if (allReady) return true;
      // Anti-starvation: if any queued source has waited past MAX_SETTLE_WAIT_MS,
      // do not let another continuously mutating source hold back delivery forever.
      return active.some(([, entry]) => nowMs >= (entry.firstQueuedAt ?? nowMs) + MAX_SETTLE_WAIT_MS && entry.readyAt <= nowMs);
    },
    pendingIn(sources) { return [...pending.keys()].some(source => sources.has(source)); },
    get unavailable() { return [...missing]; },
    localSources: LOCAL_PULSE_SOURCES,
    collect,
    async context(source, now) {
      const reader = entries.get(source);
      if (typeof reader?.readContext !== 'function' || !await allowed(source)) return [];
      try {
        const rows = await reader.readContext({ now });
        return Array.isArray(rows) && await allowed(source)
          ? rows.slice(0, 6).map(row => pulseEvent(source, row, now)).filter(Boolean) : [];
      } catch {
        return [];
      }
    },
    settle(groups) {
      for (const { source, entry, events } of groups) {
        journal.record(source,'checked',new Date(ledger.reviewSources[source].checkedAt),events?.length ? '已核对本次变化' : '没有可处理的新变化');
        saved[source] = entry.cursor;
        pending.delete(source);
      }
    },
    retry(groups, now) {
      const nowMs = now.getTime();
      for (const { source, entry } of groups) {
        journal.record(source,'held',now,'已读到变化，后续核对未完成');
        const queuedAt = Number(entry.firstQueuedAt || nowMs);
        if (nowMs - queuedAt >= STALE_RETRY_MAX_MS) {
          saved[source] = entry.cursor;
          pending.delete(source);
        } else {
          entry.firstQueuedAt = queuedAt;
          entry.readyAt = nowMs + PULSE_DEBOUNCE_MS;
        }
      }
    },
    expireStale(now = new Date(), maxAgeMs = STALE_RETRY_MAX_MS) {
      const nowMs = new Date(now).getTime();
      const limit = Math.max(60_000, Number(maxAgeMs) || STALE_RETRY_MAX_MS);
      const expired = [];
      for (const [source, entry] of [...pending.entries()]) {
        const queuedAt = Number(entry.firstQueuedAt || nowMs);
        if (nowMs - queuedAt >= limit) {
          saved[source] = entry.cursor;
          pending.delete(source);
          journal.record(source,'held',now,'上次变化未完成核对，已过重试时间');
          expired.push(source);
        }
      }
      return expired;
    },
  };
}

function snapshotReader(readRows, readText = null, { includeInitial = false, initialRows, authorizeRows } = {}) {
  let latest;
  let observed = [];

  return {
    includeInitial,
    hasInitialRows: () => Boolean(initialRows && latest?.rows.some(initialRows)),
    canUseDelta: () => !authorizeRows || authorizeRows(observed),
    async readCursor({ now }) {
      const rows = await readRows(now);
      const items = Object.fromEntries(rows.map(row => [hash(row.id), hash(row.state)]).sort(([a], [b]) => a.localeCompare(b)));
      latest = { token: hash(items), items, rows };
      return latest;
    },
    async readContext({ now }) {
      if (!readText || !latest) return [];
      const selected = [...latest.rows].sort((a, b) => Number(b.state) - Number(a.state)).slice(0, 6);
      observed = selected;
      return (await Promise.all(selected.map(async row => {
        const read = await readText(row, now);
        return read && { ...read, text: read.text.slice(0, 4_000) };
      }))).filter(Boolean);
    },
    async readDelta({ previousCursor, cursor, now }) {
      if (latest?.token !== cursor) return [];
      const changed = latest.rows.filter(row => !previousCursor && initialRows
        ? initialRows(row) : previousCursor?.items?.[hash(row.id)] !== latest.items[hash(row.id)]);
      observed = changed;
      if (!readText) return changed;
      return (await Promise.all(changed.map(row => readText(row, now)))).filter(Boolean);
    },
  };
}

function boundExternal(store, source) {
  const connector = GOOGLE_PULSE_SOURCES.has(source) ? 'google_suite' : source;
  if (store.getConnectors().connectors.find(entry => entry.id === connector)?.enabled !== true) return null;
  const row = readOptional(() => readDomain(store.dshHome, 'project_companion_dot_sources').row);
  if (!row) {
    const legacy = readOptional(() => readDomain(store.dshHome, 'project_companion_context').row);
    const oldGrants = (Array.isArray(legacy?.sources) ? legacy.sources : []).filter(value =>
      value.source === source || (source === 'google_suite' && GOOGLE_PULSE_SOURCES.has(value.source)));
    return oldGrants.length ? hash(oldGrants.map(value => [value.source, value.credentialKey, value.bindingKey, value.grantId])) : null;
  }
  const grants = (Array.isArray(row.sources) ? row.sources : []).filter(value =>
    (value.source === source || (source === 'google_suite' && GOOGLE_PULSE_SOURCES.has(value.source))) &&
    value.enabled === true && value.lastReadState !== 'needs_authorization' && /^[a-f0-9]{64}$/.test(value.credentialKey ?? ''));
  return grants.length ? hash(grants.map(value => [value.source, value.credentialKey, value.bindingKey, value.grantId, value.generation])) : null;
}

const WORKSPACE_PATHS = ['.agent/memory/progress.md', '.agent/memory/context.md'];

async function workspaceStamp(grant, relativePath) {
  let file = grant.root;
  try {
    if (await fs.realpath(file) !== file || !(await fs.lstat(file)).isDirectory()) return null;
    for (const [index, name] of relativePath.split('/').entries()) {
      file = path.join(file, name);
      const info = await fs.lstat(file);
      if (index === 2) return info.isFile() && info.nlink === 1 && await fs.realpath(file) === file ? info.mtimeMs : null;
      if (!info.isDirectory() || info.isSymbolicLink()) return null;
    }
  } catch {
    // A disappearing or inaccessible workspace does not grant a read.
  }
  return null;
}

function reminderIsOverdue(item, now) {
  if (item.overdue === true) return true;
  const direct = time(item.dueTimestamp ?? item.dueAt);
  if (direct) return now.getTime() > direct;
  const parts = typeof item.timeLabel === 'string' && item.timeLabel.match(/^(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2})$/);
  if (!parts) return false;
  const due = new Date(now.getFullYear(), Number(parts[1]) - 1, Number(parts[2]), Number(parts[3]), Number(parts[4]));
  const daysApart = (due - now) / 86_400_000;
  if (daysApart > 180) due.setFullYear(due.getFullYear() - 1);
  if (daysApart < -180) due.setFullYear(due.getFullYear() + 1);
  return now > due;
}

/**
 * The Desktop callback must use the authenticated, loopback-only gateway. The
 * host owns OAuth and validates each grant before returning its opaque cursor
 * or typed delta. The bridge never opens Desktop OAuth credential stores.
 */
export function createBridgePulseReaders({ store, readers = {}, requestSource, readDesktopInput, preparation } = {}) {
  readers = Object.fromEntries(pulseReaderEntries(readers));
  const workspaceEnabled = () => store.getConnectors().contextMode === 'full_local';
  const workspaceGrants = () => workspaceEnabled() ? store.connectorLedger.authorizedWorkspaces() : [];
  const eventKitAuthorized = () => store.state.rhythm.calendarAuthorized === true || store.state.rhythm.remindersAuthorized === true;
  const preparing = () => Boolean(preparation && workspaceEnabled() && preparation.enabled());
  const calendarRows = now => {
    const enabled = preparing();
    return (store.state.appleCalendarItems ?? []).map(item => {
      // A pre-existing appointment crosses the preparation window even if
      // EventKit never sends a new revision. Do not replay old reminders.
      const upcoming = enabled && !item.isAllDay && item.status !== 'cancelled' &&
        item.startTimestamp > +now && item.startTimestamp <= +now + 48 * 3_600_000;
      return {
        id: item.id, upcoming,
        state: hash([item.startTimestamp, item.endTimestamp, item.title, item.subtitle, ...(upcoming ? [true] : [])]),
        text: [item.title, item.subtitle].filter(Boolean).join('\n'),
        kind: 'calendar', startAt: item.startTimestamp, endAt: item.endTimestamp,
        allDay: item.isAllDay === true, permission: 'calendarAuthorized',
      };
    });
  };
  const external = {};
  for (const source of ['flomo', 'dida', ...GOOGLE_PULSE_SOURCES]) {
    // The aggregate route or the individual Google routes can be injected.
    // The authenticated host supplies the aggregate route by default.
    const adapter = readers[source] ?? (typeof requestSource === 'function' && ['flomo', 'dida', 'google_suite'].includes(source) ? {
      async readCursor() {
        const response = await requestSource('/gateway/proactive/cursor', { source });
        if (response?.ok !== true) throw new Error('Proactive source unavailable');
        return response.cursor;
      },
      async readDelta({ previous, cursor }) {
        const response = await requestSource('/gateway/proactive/delta', { source, previous, cursor });
        if (response?.ok !== true) throw new Error('Proactive source unavailable');
        return response.events;
      },
    } : null);
    if (!adapter) continue;
    let binding;
    let deltaBinding;
    let rawToken;
    let pendingToken;
    const allowed = () => Boolean(boundExternal(store, source));
    external[source] = {
      allowed,
      canUseDelta: () => Boolean(deltaBinding) && deltaBinding === boundExternal(store, source),
      async readCursor(options) {
        const start = boundExternal(store, source);
        const cursor = cursorToken(await adapter.readCursor(options));
        if (!start || start !== boundExternal(store, source) || !cursor) return null;
        binding = start;
        rawToken = cursor;
        // Store the opaque provider cursor next to a grant fingerprint and
        // reject old cursors after credential/permission changes.
        pendingToken = JSON.stringify([binding, cursor]);
        return pendingToken;
      },
      async readDelta({ previous, cursor, now }) {
        if (!binding || binding !== boundExternal(store, source) || pendingToken !== cursor) throw new Error('Proactive grant changed');
        let prev;
        try { prev = JSON.parse(previous); } catch { prev = null; }
        if (prev && prev[0] !== binding) return [];
        const events = await adapter.readDelta({ previous: prev?.[1] ?? null, cursor: rawToken, now });
        if (binding !== boundExternal(store, source)) throw new Error('Proactive grant changed');
        deltaBinding = binding;
        return events;
      },
    };
  }

  return {
    ...external,
    ...(preparation ? {preparation:{
      ...snapshotReader(preparation.changed, null, {initialRows: () => true}),
      allowed: preparing,
    }} : {}),
    eventkit: {
      ...snapshotReader(now => [
        ...(store.state.rhythm.calendarAuthorized === true ? calendarRows(now) : []),
        ...(store.state.rhythm.calendarAuthorized === true
          ? (store.getSnapshot?.().scheduleItems ?? []).filter(item => item.isAllDayBirthday && item.groupedNames?.length > 1)
            .map(item => ({ id: 'birthdays:' + pulseDay(now), state: hash(item.groupedNames),
              text: item.groupedNames.join('、'), kind: 'grouped_birthdays', permission: 'calendarAuthorized' })) : []),
        ...(store.state.rhythm.remindersAuthorized === true ? (store.state.reminders ?? []).filter(item => item.eventKitIdentifier).map(item => ({
          id: item.id,
          state: hash([item.done, item.text, item.timeLabel, item.dueTimestamp, item.actionKind, item.actionEvidence,
            !item.done && reminderIsOverdue(item, now) ? pulseDay(now) : null]),
          text: [item.text, item.actionEvidence, !item.done && reminderIsOverdue(item, now) ? '已过期' : item.timeLabel]
            .filter(Boolean).join('\n'),
          kind: item.done ? 'completed_reminder' : item.actionKind === 'invoice' && item.actionEvidence ? 'invoice_evidence' : 'reminder',
          permission: 'remindersAuthorized',
        })) : []),
      ].filter(item => item.id), null, { initialRows: row => row.upcoming === true, authorizeRows: rows =>
        rows.every(row => store.state.rhythm[row.permission] === true) }),
      allowed: eventKitAuthorized,
    },
    workspace: {
      ...snapshotReader(async () => {
        const rows = [];
        for (const grant of workspaceGrants()) {
          for (const relativePath of WORKSPACE_PATHS) {
            const mtime = await workspaceStamp(grant, relativePath);
            if (mtime === null) continue;
            rows.push({ id: grant.id + ':' + relativePath, state: String(mtime), kind: 'workspace',
              grant, relativePath, workspace: grant.label ?? grant.id });
          }
        }
        return rows;
      }, async ({ id, state, kind, grant, relativePath, workspace }) => {
        const current = workspaceGrants().find(entry => entry.id === grant.id && entry.root === grant.root);
        if (!current || String(await workspaceStamp(current, relativePath)) !== state) return null;
        const result = await runWorkspaceContext({ operation: 'read_file', workspace: current.id, path: relativePath },
          { grants: [current], enabled: true, contextMode: 'full_local' });
        return result.ok ? { id, state, kind, workspace, text: result.content } : null;
      }, { authorizeRows: rows => {
        const grants = workspaceGrants();
        return rows.every(({ grant }) => grants.some(current =>
          current.id === grant.id && current.root === grant.root && current.grantedAt === grant.grantedAt));
      } }),
      allowed: () => workspaceEnabled() && workspaceGrants().length > 0,
    },
    desktop: {
      ...snapshotReader(async () => {
        const results = new Map();
        for (const row of store.sessionAdapter.readNeedsUserInput?.() ?? []) {
          if (row.state !== 'needs_user_input' || !store.canUseSessionInModel(row.sessionId ?? row.id)) continue;
          const id = JSON.stringify([row.sessionId, row.id]);
          results.set(id, { ...row, id, text: row.title, kind: 'needs_user_input' });
        }
        let live;
        try { live = await readDesktopInput?.(); } catch { /* Keep the native snapshot. */ }
        for (const row of Array.isArray(live) ? live.slice(0, 100) : []) {
          const sessionId = clean(row?.sessionId, 200);
          const inputId = clean(row?.callId ?? row?.approvalId ?? row?.questionId ?? row?.id, 200);
          if (!sessionId || !inputId || !store.canUseSessionInModel(sessionId)) continue;
          const session = store.getSession?.(sessionId)?.dossier;
          if (!session || session.archived) continue;
          const id = JSON.stringify([sessionId, inputId]);
          if (!results.has(id)) results.set(id, { id, sessionId, state: 'needs_user_input', text: session.title,
            kind: 'needs_user_input', workspace: session.workspaceTitle });
        }
        return [...results.values()];
      }, null, { includeInitial: true, authorizeRows: rows => rows.every(row => store.canUseSessionInModel(row.sessionId)) }),
      allowed: () => typeof store.sessionAdapter.readNeedsUserInput === 'function' || typeof readDesktopInput === 'function',
    },
    ...Object.fromEntries(Object.entries(readers).filter(([source]) => !Object.hasOwn(external, source))),
  };
}
