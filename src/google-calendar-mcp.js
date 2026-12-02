/** Official Google Calendar remote MCP reads.
 * Preserves the exact bounded contract, shared-calendar support & projection of google-calendar-rest.js.
 */
import { withAuthDiagnostic } from './auth-diagnostics.js';
import { canonicalizeTimeZone } from '../vendor/proactive/lib/domain.js';
import { calendarEventBounds, isCalendarDate } from './calendar-window.js';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BYTES = 1024 * 1024;
const REQUEST_MS = 20_000;
const SHARED_CALENDAR_ID = /^[A-Za-z0-9._+-]{1,128}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const CODES = new Set([
  'CONTEXT_ARGUMENTS_INVALID',
  'CONTEXT_CANCELLED',
  'CONTEXT_AUTH_REQUIRED',
  'CONTEXT_ACCOUNT_REQUIRED',
  'CONTEXT_ABORTED',
  'CONTEXT_TIMEOUT',
  'CONTEXT_CLOSED',
  'CONTEXT_HTTP_ERROR',
  'CONTEXT_REDIRECT',
  'CONTEXT_PROTOCOL_INVALID',
  'CONTEXT_RESPONSE_TOO_LARGE',
  'CONTEXT_CREDENTIALS_CHANGED',
  'CONTEXT_APPROVAL_REQUIRED',
]);

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const error = (code) => Object.assign(new Error(code), { code });
const fail = (code) => { throw error(code); };
const text = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, n) : undefined);
const isAllowedCalendarId = (v) =>
  v === 'primary'
  || (typeof v === 'string' && v.length <= 256 && !v.includes('..') && !CONTROL.test(v) && SHARED_CALENDAR_ID.test(v));
const isTime = (v) =>
  typeof v === 'string'
  && v.length <= 60
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/u.test(v)
  && Number.isFinite(Date.parse(v));

const toLocalUtcIso = (v) => new Date(Date.parse(v)).toISOString().slice(0, 19);

const CATALOG = Object.freeze({
  provenance: 'google-workspace-mcp',
  tools: [{
    name: 'list_events',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['calendarId', 'startTime', 'endTime', 'orderBy', 'pageSize'],
      properties: {
        calendarId: {
          type: 'string',
          maxLength: 256,
          pattern: '^(?:primary|[A-Za-z0-9._+-]{1,128}@[A-Za-z0-9.-]{1,128}\\.[A-Za-z]{2,24})$',
        },
        startTime: { type: 'string' },
        endTime: { type: 'string' },
        orderBy: { type: 'string', enum: ['startTime'] },
        pageSize: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
  }],
});

const WRITE_OPS = new Set(['create_event', 'update_event']);
const isLocalIso = (v) => (
  typeof v === 'string'
  && v.length <= 30
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/u.test(v)
  && Number.isFinite(Date.parse(`${v}Z`))
);

function formatFlatWriteTime(input, topTimeZone, isAllDay = false) {
  if (typeof input === 'string') {
    if (isAllDay && isCalendarDate(input)) return { time: `${input}T00:00:00` };
    if (isLocalIso(input)) return { time: input, ...(topTimeZone ? { timeZone: topTimeZone } : {}) };
    if (isTime(input)) {
      if (topTimeZone) return { time: input.slice(0, 19), timeZone: topTimeZone };
      return { time: toLocalUtcIso(input), timeZone: 'UTC' };
    }
    fail('CONTEXT_ARGUMENTS_INVALID');
  }
  if (plain(input)) {
    if (typeof input.date === 'string' && isCalendarDate(input.date) && input.dateTime === undefined) {
      return { time: `${input.date}T00:00:00`, allDay: true };
    }
    if (typeof input.dateTime === 'string' && input.date === undefined) {
      const tz = typeof input.timeZone === 'string' && input.timeZone.trim() && !CONTROL.test(input.timeZone)
        ? String(input.timeZone).trim().slice(0, 100)
        : topTimeZone;
      if (isLocalIso(input.dateTime)) return { time: input.dateTime, ...(tz ? { timeZone: tz } : {}) };
      if (isTime(input.dateTime)) {
        if (tz) return { time: input.dateTime.slice(0, 19), timeZone: tz };
        return { time: toLocalUtcIso(input.dateTime), timeZone: 'UTC' };
      }
    }
  }
  fail('CONTEXT_ARGUMENTS_INVALID');
}

function validate(source, name, args) {
  if (source !== 'calendar' || !plain(args)) fail('CONTEXT_ARGUMENTS_INVALID');
  if (WRITE_OPS.has(name)) {
    const allowed = name === 'create_event'
      ? ['calendarId', 'summary', 'start', 'end', 'startTime', 'endTime', 'timeZone', 'allDay', 'description', 'location']
      : ['calendarId', 'eventId', 'summary', 'start', 'end', 'startTime', 'endTime', 'timeZone', 'allDay', 'description', 'location'];
    if (Object.keys(args).some((k) => !allowed.includes(k))) fail('CONTEXT_ARGUMENTS_INVALID');
    if (args.calendarId !== undefined && !isAllowedCalendarId(args.calendarId)) fail('CONTEXT_ARGUMENTS_INVALID');
    if (args.start !== undefined && args.startTime !== undefined) fail('CONTEXT_ARGUMENTS_INVALID');
    if (args.end !== undefined && args.endTime !== undefined) fail('CONTEXT_ARGUMENTS_INVALID');
    const out = { ...(args.calendarId ? { calendarId: args.calendarId } : {}) };
    if (name === 'update_event') {
      if (typeof args.eventId !== 'string' || !args.eventId.length || args.eventId.length > 512 || CONTROL.test(args.eventId)) {
        fail('CONTEXT_ARGUMENTS_INVALID');
      }
      out.eventId = args.eventId;
    }
    let topTimeZone;
    if (args.timeZone !== undefined) {
      if (typeof args.timeZone !== 'string' || !args.timeZone.trim() || args.timeZone.length > 100 || CONTROL.test(args.timeZone)) {
        fail('CONTEXT_ARGUMENTS_INVALID');
      }
      topTimeZone = canonicalizeTimeZone(args.timeZone.trim());
    }
    if (args.allDay !== undefined && typeof args.allDay !== 'boolean') fail('CONTEXT_ARGUMENTS_INVALID');

    if (name === 'create_event') {
      if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > 500 || CONTROL.test(args.summary)) {
        fail('CONTEXT_ARGUMENTS_INVALID');
      }
      out.summary = args.summary.trim();
      const rawStart = args.startTime !== undefined ? args.startTime : args.start;
      const rawEnd = args.endTime !== undefined ? args.endTime : args.end;
      if (rawStart === undefined || rawEnd === undefined) fail('CONTEXT_ARGUMENTS_INVALID');
      const s = formatFlatWriteTime(rawStart, topTimeZone, args.allDay === true);
      const e = formatFlatWriteTime(rawEnd, topTimeZone, args.allDay === true);
      out.startTime = s.time;
      out.endTime = e.time;
      if (args.allDay === true || s.allDay || e.allDay) out.allDay = true;
      const resolvedTz = s.timeZone || e.timeZone || topTimeZone;
      if (resolvedTz && !out.allDay) out.timeZone = resolvedTz;
    } else {
      if (args.summary !== undefined) {
        if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > 500 || CONTROL.test(args.summary)) fail('CONTEXT_ARGUMENTS_INVALID');
        out.summary = args.summary.trim();
      }
      const rawStart = args.startTime !== undefined ? args.startTime : args.start;
      const rawEnd = args.endTime !== undefined ? args.endTime : args.end;
      const s = rawStart !== undefined ? formatFlatWriteTime(rawStart, topTimeZone, args.allDay === true) : null;
      const e = rawEnd !== undefined ? formatFlatWriteTime(rawEnd, topTimeZone, args.allDay === true) : null;
      if (s) out.startTime = s.time;
      if (e) out.endTime = e.time;
      if (args.allDay !== undefined) out.allDay = args.allDay;
      else if (s?.allDay || e?.allDay) out.allDay = true;
      const resolvedTz = s?.timeZone || e?.timeZone || topTimeZone;
      if (resolvedTz && out.allDay !== true) out.timeZone = resolvedTz;
    }
    if (args.description !== undefined) {
      if (typeof args.description !== 'string' || args.description.length > 4000) fail('CONTEXT_ARGUMENTS_INVALID');
      out.description = args.description;
    }
    if (args.location !== undefined) {
      if (typeof args.location !== 'string' || args.location.length > 500 || CONTROL.test(args.location)) fail('CONTEXT_ARGUMENTS_INVALID');
      out.location = args.location;
    }
    return out;
  }
  if (
    name !== 'list_events'
    || Object.keys(args).some((k) => !['calendarId', 'startTime', 'endTime', 'orderBy', 'pageSize'].includes(k))
    || !isAllowedCalendarId(args.calendarId)
    || args.orderBy !== 'startTime'
    || !Number.isInteger(args.pageSize)
    || args.pageSize < 1
    || args.pageSize > 100
    || !isTime(args.startTime)
    || !isTime(args.endTime)
  ) {
    fail('CONTEXT_ARGUMENTS_INVALID');
  }
  const duration = Date.parse(args.endTime) - Date.parse(args.startTime);
  if (duration <= 0 || duration > 7 * 86400000) fail('CONTEXT_ARGUMENTS_INVALID');
  return { ...args };
}

function wait(promise, signal) {
  if (signal.aborted) return Promise.reject(error(signal.reason === 'calendar-timeout' ? 'CONTEXT_TIMEOUT' : 'CONTEXT_ABORTED'));
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(error(signal.reason === 'calendar-timeout' ? 'CONTEXT_TIMEOUT' : 'CONTEXT_ABORTED'));
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', abort); signal.aborted ? abort() : resolve(value); },
      (reason) => { signal.removeEventListener('abort', abort); signal.aborted ? abort() : reject(reason); },
    );
  });
}

function cancelled(settings) {
  if (typeof settings.authorize !== 'function' || typeof settings.authorizeSync !== 'function') fail('CONTEXT_CANCELLED');
  let result;
  try { result = settings.authorizeSync(); } catch { fail('CONTEXT_CANCELLED'); }
  if (result !== true) fail('CONTEXT_CANCELLED');
}

async function authorized(settings, signal) {
  if (typeof settings.authorize !== 'function' || typeof settings.authorizeSync !== 'function') fail('CONTEXT_CANCELLED');
  try {
    if (await wait(Promise.resolve().then(() => settings.authorize()), signal) === false) fail('CONTEXT_CANCELLED');
  } catch (e) {
    if (e?.code?.startsWith('CONTEXT_')) throw e;
    fail('CONTEXT_CANCELLED');
  }
  return true;
}

function officialLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || CONTROL.test(value)) return undefined;
  try {
    const u = new URL(value);
    if (
      u.protocol === 'https:'
      && !u.username
      && !u.password
      && !u.port
      && ['calendar.google.com', 'www.google.com'].includes(u.hostname)
      && (u.hostname === 'calendar.google.com' || u.pathname.startsWith('/calendar/'))
    ) {
      return u.href;
    }
  } catch {}
  return undefined;
}

function eventTime(value) {
  if (!plain(value)) fail('CONTEXT_PROTOCOL_INVALID');
  if (isCalendarDate(value.date) && value.dateTime === undefined) return { date: value.date };
  if (isTime(value.dateTime) && value.date === undefined) {
    const r = { dateTime: value.dateTime };
    if (typeof value.timeZone === 'string' && value.timeZone.length <= 100 && !CONTROL.test(value.timeZone)) {
      r.timeZone = value.timeZone;
    }
    return r;
  }
  fail('CONTEXT_PROTOCOL_INVALID');
}

function event(row, calendarTimeZone) {
  const statusNorm = typeof row?.status === 'string' ? row.status.toLowerCase() : row?.status;
  if (
    !plain(row)
    || typeof row.id !== 'string'
    || !row.id.length
    || row.id.length > 512
    || CONTROL.test(row.id)
    || !['confirmed', 'tentative', undefined].includes(statusNorm)
  ) {
    fail('CONTEXT_PROTOCOL_INVALID');
  }
  const item = { id: row.id, start: eventTime(row.start), end: eventTime(row.end) };
  const allDay = item.start.date !== undefined || item.end.date !== undefined;
  if (allDay) {
    if (!item.start.date || !item.end.date || item.end.date <= item.start.date) fail('CONTEXT_PROTOCOL_INVALID');
    if (calendarTimeZone) item.calendarTimeZone = calendarTimeZone;
  }
  if (!allDay || calendarTimeZone) {
    try { calendarEventBounds(item); } catch { fail('CONTEXT_PROTOCOL_INVALID'); }
  }
  if (statusNorm) item.status = statusNorm;
  if (typeof row.summary === 'string') item.summary = text(row.summary, 500);
  if (isTime(row.updated)) item.updated = row.updated;
  const link = officialLink(row.htmlLink);
  if (link) item.htmlLink = link;
  return item;
}

function parseSse(rawText, expectedId) {
  const events = rawText.split(/\r?\n\r?\n/);
  const payloads = [];
  for (const chunk of events) {
    const data = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') continue;
    try { payloads.push(JSON.parse(data)); } catch { fail('CONTEXT_PROTOCOL_INVALID'); }
  }
  if (!payloads.length) fail('CONTEXT_PROTOCOL_INVALID');
  if (expectedId !== undefined && expectedId !== null) {
    const hit = payloads.find((p) => plain(p) && p.id === expectedId);
    if (hit) return hit;
  }
  return payloads[payloads.length - 1];
}

async function readMcpBody(response, signal, expectedId, isNotification = false) {
  if (!response || typeof response.status !== 'number' || !response.headers) fail('CONTEXT_PROTOCOL_INVALID');
  const cancel = () => { try { void response.body?.cancel?.().catch(() => {}); } catch {} };
  if (signal.aborted) { cancel(); fail('CONTEXT_ABORTED'); }
  if (response.redirected || (response.status >= 300 && response.status < 400)) { cancel(); fail('CONTEXT_REDIRECT'); }
  if ([401, 403].includes(response.status)) { cancel(); fail('CONTEXT_AUTH_REQUIRED'); }
  if (!response.ok) { cancel(); fail('CONTEXT_HTTP_ERROR'); }
  if (isNotification && response.status === 202) { cancel(); return null; }
  if (!response.body || typeof response.body.getReader !== 'function') {
    if (isNotification) return null;
    fail('CONTEXT_PROTOCOL_INVALID');
  }
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!isNotification && !['application/json', 'text/event-stream'].includes(type)) { cancel(); fail('CONTEXT_PROTOCOL_INVALID'); }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > MAX_BYTES) { cancel(); fail('CONTEXT_RESPONSE_TOO_LARGE'); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let count = 0;
  let result = '';
  try {
    while (true) {
      const part = await wait(reader.read(), signal);
      if (part.done) break;
      count += part.value.byteLength;
      if (count > MAX_BYTES) fail('CONTEXT_RESPONSE_TOO_LARGE');
      try { result += decoder.decode(part.value, { stream: true }); } catch { fail('CONTEXT_PROTOCOL_INVALID'); }
    }
    result += decoder.decode();
    if (!result.trim()) return null;
    if (type === 'text/event-stream') return parseSse(result, expectedId);
    try { return JSON.parse(result); } catch { fail('CONTEXT_PROTOCOL_INVALID'); }
  } finally {
    cancel();
    try { reader.releaseLock(); } catch {}
  }
}

function unwrapToolPayload(res) {
  if (!plain(res)) fail('CONTEXT_PROTOCOL_INVALID');
  if (res.isError === true) {
    const msg = typeof res.content?.[0]?.text === 'string' ? res.content[0].text : '';
    if (/permission|unauthoriz|scope|developer preview|auth/i.test(msg)) fail('CONTEXT_AUTH_REQUIRED');
    fail('CONTEXT_HTTP_ERROR');
  }
  if (plain(res.structuredContent)) return res.structuredContent;
  const raw = res.content?.[0]?.text;
  if (typeof raw === 'string' && raw.trim()) {
    try { return JSON.parse(raw); } catch { fail('CONTEXT_PROTOCOL_INVALID'); }
  }
  return {};
}

export function createGoogleCalendarMcp({
  getToken,
  listAccounts,
  fetch: fetchImpl = globalThis.fetch,
  clock = () => new Date(),
  useSelfEndpoint = true,
} = {}) {
  let closed = false;
  const active = new Set();
  const sessions = new Map();
  let nextRpcId = 1;
  const readEndpoint = useSelfEndpoint
    ? 'https://calendarmcp.googleapis.com/mcp/v1self'
    : 'https://calendarmcp.googleapis.com/mcp/v1';
  const writeEndpoint = 'https://calendarmcp.googleapis.com/mcp/v1';

  function resolveTargets(settings = {}) {
    if (settings?.accountId || settings?.email) {
      return [{
        id: typeof settings.accountId === 'string' ? settings.accountId : '',
        email: typeof settings.email === 'string' ? settings.email.trim().toLowerCase() : '',
      }];
    }
    if (typeof listAccounts === 'function') {
      const enabled = listAccounts();
      if (Array.isArray(enabled) && enabled.length > 0) {
        return enabled.map((a) => ({ id: a.id || '', email: typeof a.email === 'string' ? a.email : '' }));
      }
    }
    return [{}];
  }

  function ensureSingleAccountWrite(settings = {}) {
    if (typeof listAccounts !== 'function') return;
    const enabled = listAccounts();
    if (Array.isArray(enabled) && enabled.length > 1 && !settings?.accountId && !settings?.email) {
      fail('CONTEXT_ACCOUNT_REQUIRED');
    }
  }

  async function operate(settings, fn) {
    if (closed) fail('CONTEXT_CLOSED');
    const controller = new AbortController();
    const stop = () => controller.abort('calendar-external');
    if (settings.signal?.aborted) stop();
    else settings.signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => controller.abort('calendar-timeout'), REQUEST_MS);
    active.add(controller);
    try {
      controller.signal.throwIfAborted();
      return await fn(controller.signal);
    } catch (e) {
      if (controller.signal.aborted) fail(controller.signal.reason === 'calendar-timeout' ? 'CONTEXT_TIMEOUT' : 'CONTEXT_ABORTED');
      if (CODES.has(e?.code)) {
        const safe = error(e.code);
        throw e.code === 'CONTEXT_AUTH_REQUIRED' && e.authDiagnostic ? withAuthDiagnostic(safe, e.authDiagnostic) : safe;
      }
      fail('CONTEXT_PROTOCOL_INVALID');
    } finally {
      clearTimeout(timer);
      settings.signal?.removeEventListener('abort', stop);
      active.delete(controller);
    }
  }

  async function rpc(method, params, { bearer, accountKey = 'default', signal, settings, isNotification = false, write = false }) {
    cancelled(settings);
    const id = isNotification ? undefined : nextRpcId++;
    const sessionKey = `${accountKey}:${write ? 'write' : 'read'}`;
    const existing = sessions.get(sessionKey);
    const sessionId = existing?.sessionId ?? null;
    const endpoint = write ? writeEndpoint : readEndpoint;
    let reply;
    try {
      const pending = Promise.resolve(fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
          ...(isNotification ? {} : { id }),
        }),
        signal,
      }));
      const owned = pending.then((r) => {
        if (signal.aborted) { try { void r.body?.cancel?.().catch(() => {}); } catch {} }
        return r;
      });
      reply = await wait(owned, signal);
    } catch (e) {
      if (e?.code?.startsWith('CONTEXT_')) throw e;
      fail('CONTEXT_HTTP_ERROR');
    }
    const sid = reply.headers?.get?.('mcp-session-id');
    if (typeof sid === 'string' && sid.length > 0 && sid.length <= 512) {
      sessions.set(sessionKey, { initialized: existing?.initialized === true, sessionId: sid });
    }
    if ([401, 403, 404].includes(reply.status)) {
      sessions.delete(sessionKey);
    }
    const envelope = await readMcpBody(reply, signal, id, isNotification);
    await authorized(settings, signal);
    cancelled(settings);
    if (isNotification) return null;
    if (!plain(envelope) || envelope.jsonrpc !== '2.0' || envelope.id !== id) fail('CONTEXT_PROTOCOL_INVALID');
    if (Object.hasOwn(envelope, 'error')) fail('CONTEXT_HTTP_ERROR');
    return envelope.result;
  }

  async function ensureInit(ctxArg) {
    const sessionKey = `${ctxArg.accountKey || 'default'}:${ctxArg.write ? 'write' : 'read'}`;
    if (sessions.get(sessionKey)?.initialized) return;
    await rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'dsh-dot', version: '1.0.0' },
    }, ctxArg);
    await rpc('notifications/initialized', undefined, { ...ctxArg, isNotification: true }).catch(() => {});
    const cur = sessions.get(sessionKey);
    sessions.set(sessionKey, { initialized: true, sessionId: cur?.sessionId ?? null });
  }

  async function readBearer(acc, settings, signal) {
    let bearer;
    try {
      bearer = await wait(
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          cancelled(settings);
          return getToken?.({
            ...(acc?.id ? { accountId: acc.id } : {}),
            ...(acc?.email ? { email: acc.email } : {}),
            signal,
            authorizeMutation: () => authorized(settings, signal),
          });
        }),
        signal,
      );
    } catch (e) {
      if (e?.code?.startsWith('CONTEXT_')) throw e;
      const safe = error('CONTEXT_AUTH_REQUIRED');
      throw e?.authDiagnostic ? withAuthDiagnostic(safe, e.authDiagnostic) : safe;
    }
    if (typeof bearer !== 'string' || !bearer.length || bearer.length > 8192 || /\s/u.test(bearer) || CONTROL.test(bearer)) {
      fail('CONTEXT_AUTH_REQUIRED');
    }
    return bearer;
  }

  return {
    async catalog(source, settings = {}) {
      if (source !== 'calendar') fail('CONTEXT_ARGUMENTS_INVALID');
      return operate(settings, async () => ({
        ...structuredClone(CATALOG),
        fetchedAt: new Date(clock()).toISOString(),
      }));
    },

    async call(source, name, input, settings = {}) {
      const args = validate(source, name, input);
      const isWrite = WRITE_OPS.has(name);
      if (isWrite && settings?.userApproved !== true) fail('CONTEXT_APPROVAL_REQUIRED');
      if (isWrite) ensureSingleAccountWrite(settings);
      return operate(settings, async (signal) => {
        await authorized(settings, signal);
        cancelled(settings);
        const targets = resolveTargets(settings);
        if (isWrite) {
          const acc = targets[0];
          const bearer = await readBearer(acc, settings, signal);
          await authorized(settings, signal);
          signal.throwIfAborted();
          const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, write: true };
          await ensureInit(ctxArg);
          const result = await rpc('tools/call', {
            name,
            arguments: args,
          }, ctxArg);
          const raw = unwrapToolPayload(result);
          return {
            value: { ok: true, operation: name, ...(acc.email ? { accountEmail: acc.email } : {}), event: raw },
            fetchedAt: new Date(clock()).toISOString(),
          };
        }

        const FETCH_PAGES = 5;
        const perAccount = await Promise.allSettled(targets.map(async (acc) => {
          const bearer = await readBearer(acc, settings, signal);
          await authorized(settings, signal);
          signal.throwIfAborted();
          const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, write: false };
          await ensureInit(ctxArg);

          const items = [];
          let pageToken = null;
          let hasMore = false;
          let partial = false;
          let calendarTimeZone;
          let requests = 0;

          do {
            const result = await rpc('tools/call', {
              name: 'list_events',
              arguments: {
                calendarId: args.calendarId,
                startTime: toLocalUtcIso(args.startTime),
                endTime: toLocalUtcIso(args.endTime),
                timeZone: 'UTC',
                orderBy: 'startTime',
                pageSize: args.pageSize,
                ...(pageToken ? { pageToken } : {}),
              },
            }, ctxArg);
            const raw = unwrapToolPayload(result);
            if (
              !plain(raw)
              || (raw.events !== undefined && !Array.isArray(raw.events))
              || (raw.nextPageToken !== undefined && (typeof raw.nextPageToken !== 'string' || raw.nextPageToken.length > 8192))
            ) {
              fail('CONTEXT_PROTOCOL_INVALID');
            }
            if (raw.timeZone !== undefined) {
              try {
                if (typeof raw.timeZone !== 'string' || raw.timeZone.length > 100) throw Error();
                calendarTimeZone = canonicalizeTimeZone(raw.timeZone);
              } catch {
                fail('CONTEXT_PROTOCOL_INVALID');
              }
            }
            const rows = raw.events ?? [];
            if (rows.length > 1000) fail('CONTEXT_PROTOCOL_INVALID');
            items.push(...rows.slice(0, args.pageSize).map((row) => ({
              ...event(row, calendarTimeZone),
              ...(acc.email ? { accountEmail: acc.email } : {}),
            })));
            partial ||= rows.slice(0, args.pageSize).some((row) => typeof row.summary === 'string' && row.summary.length > 500);
            pageToken = typeof raw.nextPageToken === 'string' && raw.nextPageToken ? raw.nextPageToken : null;
            hasMore = Boolean(pageToken);
            requests += 1;
          } while (pageToken && requests < FETCH_PAGES);

          return { items, hasMore, partial, requests };
        }));

        const fulfilled = perAccount.filter((r) => r.status === 'fulfilled').map((r) => r.value);
        const rejected = perAccount.filter((r) => r.status === 'rejected').map((r) => r.reason);
        if (!fulfilled.length) {
          throw rejected.find((e) => e?.code === 'CONTEXT_AUTH_REQUIRED') || rejected[0];
        }

        let hasMore = fulfilled.some((f) => f.hasMore);
        let partial = rejected.length > 0 || fulfilled.some((f) => f.partial);
        const totalPages = fulfilled.reduce((sum, f) => sum + f.requests, 0);
        let merged;
        if (targets.length === 1) {
          merged = fulfilled[0].items;
        } else {
          const seen = new Set();
          merged = [];
          for (const entry of fulfilled) {
            for (const ev of entry.items) {
              let startMs = 0;
              try { startMs = calendarEventBounds(ev).startMs; } catch {}
              const key = `${ev.id}:${startMs}`;
              if (seen.has(key)) continue;
              seen.add(key);
              merged.push({ ev, startMs });
            }
          }
          merged.sort((a, b) => a.startMs - b.startMs);
          merged = merged.map((entry) => entry.ev);
          if (merged.length > args.pageSize) {
            hasMore = true;
            merged = merged.slice(0, args.pageSize);
          }
        }

        return {
          value: { items: merged, truncated: hasMore || partial },
          fetchedAt: new Date(clock()).toISOString(),
          coverage: {
            source: 'calendar',
            calendarId: args.calendarId,
            from: args.startTime,
            to: args.endTime,
            returned: merged.length,
            hasMore,
            pages: totalPages,
            hasNextSyncToken: false,
          },
        };
      });
    },

    async diagnose(name, settings = {}) {
      if (name !== 'updated_min') fail('CONTEXT_UNSUPPORTED_OPERATION');
      return operate(settings, async (signal) => {
        await authorized(settings, signal);
        cancelled(settings);
        const acc = resolveTargets(settings)[0];
        const bearer = await readBearer(acc, settings, signal);
        const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings };
        await ensureInit(ctxArg);
        const startMs = clock().getTime();
        const result = await rpc('tools/call', {
          name: 'list_events',
          arguments: {
            calendarId: 'primary',
            startTime: new Date(startMs).toISOString().slice(0, 19),
            endTime: new Date(startMs + 7 * 86_400_000).toISOString().slice(0, 19),
            timeZone: 'UTC',
            orderBy: 'startTime',
            pageSize: 1,
          },
        }, ctxArg);
        const raw = unwrapToolPayload(result);
        const events = Array.isArray(raw?.events) ? raw.events : [];
        return {
          value: {
            ok: true,
            httpStatus: 200,
            count: Math.min(events.length, 1),
            sampleLimit: 1,
            hasMore: Boolean(raw?.nextPageToken),
          },
          fetchedAt: new Date(clock()).toISOString(),
        };
      });
    },

    async close() {
      closed = true;
      sessions.clear();
      for (const controller of active) controller.abort('calendar-close');
    },
  };
}
