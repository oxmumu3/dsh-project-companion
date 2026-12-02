import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runWorkspaceContext } from './context-linker.mjs';
import { readDomain, readOptional, record } from './dsh-storage.mjs';

export const GOOGLE_PULSE_SOURCES = new Set(['google_suite', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides']);
const LOCAL_PULSE_SOURCES = new Set(['flomo', 'dida', 'eventkit', 'workspace', 'desktop']);
export const PULSE_DEBOUNCE_MS = 90_000;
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
  return {
    readerSource: source, source: origin, id, state, key: hash([origin, id, state, pulseDay(now)]),
    text: typeof value.text === 'string' ? value.text.trim().slice(0, 24_000) : '',
    kind: clean(value.kind, 100),
    startAt: time(value.startAt),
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
        if (!await allowed(source)) {
          if (Object.hasOwn(saved, source)) {
            delete saved[source];
            dirty = true;
          }
          pending.delete(source);
          missing.delete(source);
          return;
        }
        const cursor = safeCursor(await reader.readCursor({ now }));
        if (!cursor) {
          missing.add(source);
          return;
        }
        missing.delete(source);
        if (cursor.token === saved[source]?.token) {
          pending.delete(source);
          return;
        }
        if (!saved[source] && reader.includeInitial !== true) {
          saved[source] = cursor;
          dirty = true;
        } else if (pending.get(source)?.cursor.token !== cursor.token) {
          const existing = pending.get(source);
          pending.set(source, {
            cursor,
            readyAt: now.getTime() + PULSE_DEBOUNCE_MS,
            firstQueuedAt: existing?.firstQueuedAt ?? now.getTime(),
          });
        }
      } catch {
        missing.add(source);
      }
    }));
    return dirty;
  }

  async function collect(now, sources) {
    const groups = [];
    for (const [source, entry] of pending) {
      if (!sources.has(source) || missing.has(source) || !await allowed(source)) continue;
      try {
        const rows = await entries.get(source).readDelta({
          previous: saved[source]?.token ?? null,
          previousCursor: saved[source] ?? null, cursor: entry.cursor.token, now,
        });
        if (!Array.isArray(rows) || rows.length > MAX_EVENTS_PER_DELTA || !await allowed(source)) {
          entry.readyAt = now.getTime() + PULSE_DEBOUNCE_MS;
          continue;
        }
        groups.push({ source, entry, events: rows.map(row => pulseEvent(source, row, now)).filter(Boolean) });
      } catch {
        entry.readyAt = now.getTime() + PULSE_DEBOUNCE_MS;
      }
    }
    return groups;
  }

  return {
    allowed,
    poll,
    ready(now, sources) {
      const active = [...pending].filter(([source]) => sources.has(source) && !missing.has(source));
      return active.length > 0 && active.every(([, entry]) => entry.readyAt <= now.getTime());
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
      for (const { source, entry } of groups) {
        saved[source] = entry.cursor;
        pending.delete(source);
      }
    },
    retry(groups, now) {
      const nowMs = now.getTime();
      for (const { source, entry } of groups) {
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
          expired.push(source);
        }
      }
      return expired;
    },
  };
}

function snapshotReader(readRows, readText = null, { includeInitial = false, authorizeRows } = {}) {
  let latest;
  let observed = [];

  return {
    includeInitial,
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
      const changed = latest.rows.filter(row => previousCursor?.items?.[hash(row.id)] !== latest.items[hash(row.id)]);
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
export function createBridgePulseReaders({ store, readers = {}, requestSource, readDesktopInput } = {}) {
  readers = Object.fromEntries(pulseReaderEntries(readers));
  const workspaceEnabled = () => store.getConnectors().contextMode === 'full_local';
  const workspaceGrants = () => workspaceEnabled() ? store.connectorLedger.authorizedWorkspaces() : [];
  const eventKitAuthorized = () => store.state.rhythm.calendarAuthorized === true || store.state.rhythm.remindersAuthorized === true;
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
    eventkit: {
      ...snapshotReader(now => [
        ...(store.state.rhythm.calendarAuthorized === true ? (store.state.appleCalendarItems ?? []).map(item => ({
          id: item.id,
          state: hash([item.startTimestamp, item.endTimestamp, item.title, item.subtitle]),
          text: [item.title, item.subtitle].filter(Boolean).join('\n'),
          kind: 'calendar', startAt: item.startTimestamp, endAt: item.endTimestamp,
          allDay: item.isAllDay === true, permission: 'calendarAuthorized',
        })) : []),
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
      ].filter(item => item.id), null, { authorizeRows: rows =>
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
      allowed: workspaceEnabled,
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
