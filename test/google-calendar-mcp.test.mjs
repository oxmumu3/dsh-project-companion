import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoogleCalendarMcp } from '../src/google-calendar-mcp.js';

const okAuth = { authorize: async () => true, authorizeSync: () => true };

function makeCalFetch(callHandler) {
  let reqCount = 0;
  return async (url, init) => {
    assert.equal(url, 'https://calendarmcp.googleapis.com/mcp/v1self');
    const body = JSON.parse(init.body);
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'cal-sess-1' },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    reqCount += 1;
    assert.equal(init.headers['mcp-session-id'], 'cal-sess-1');
    return callHandler(body, reqCount);
  };
}

test('createGoogleCalendarMcp handles shared calendar, UTC localIso formatting, pagination, and diagnose', async () => {
  const fetchMock = makeCalFetch((body) => {
    const args = body.params.arguments;
    assert.equal(args.timeZone, 'UTC');
    assert.match(args.startTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    if (!args.pageToken && args.calendarId !== 'primary') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            summary: 'Shared Team Schedule',
            timeZone: 'UTC',
            nextPageToken: 'page-2',
            events: [{
              id: 'ev-1',
              status: 'CONFIRMED',
              summary: 'Architecture Sync (Room B4)',
              start: { dateTime: '2026-11-20T17:00:00Z', timeZone: 'UTC' },
              end: { dateTime: '2026-11-20T17:30:00Z', timeZone: 'UTC' },
              htmlLink: 'https://www.google.com/calendar/event?eid=abc',
            }],
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: {
        structuredContent: {
          timeZone: 'UTC',
          events: [{
            id: 'ev-2',
            status: 'confirmed',
            summary: 'Follow-up Sync',
            start: { dateTime: '2026-11-20T18:00:00Z', timeZone: 'UTC' },
            end: { dateTime: '2026-11-20T18:30:00Z', timeZone: 'UTC' },
          }],
        },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const cal = createGoogleCalendarMcp({
    getToken: async () => 'cal-tok',
    fetch: fetchMock,
    clock: () => new Date('2026-11-20T00:00:00.000Z'),
  });

  const out = await cal.call('calendar', 'list_events', {
    calendarId: 'team@group.calendar.google.com',
    startTime: '2026-11-20T00:00:00.000Z',
    endTime: '2026-11-21T00:00:00.000Z',
    orderBy: 'startTime',
    pageSize: 10,
  }, okAuth);

  assert.equal(out.value.items.length, 2);
  assert.equal(out.value.items[0].status, 'confirmed');
  assert.equal(out.value.items[0].summary, 'Architecture Sync (Room B4)');
  assert.equal(out.coverage.pages, 2);
  assert.equal(out.value.truncated, false);

  const diag = await cal.diagnose('updated_min', okAuth);
  assert.deepEqual(diag.value, {
    ok: true,
    httpStatus: 200,
    count: 1,
    sampleLimit: 1,
    hasMore: false,
  });
});

test('createGoogleCalendarMcp enforces validation, auth/redirect errors, cancellation, and close', async () => {
  const fetchAuth = async () => new Response('Unauthorized', { status: 401 });
  const c1 = createGoogleCalendarMcp({ getToken: async () => 'tok', fetch: fetchAuth });
  await assert.rejects(() => c1.call('calendar', 'list_events', {
    calendarId: 'primary',
    startTime: '2026-11-20T00:00:00Z',
    endTime: '2026-11-21T00:00:00Z',
    orderBy: 'startTime',
    pageSize: 5,
  }, okAuth), { code: 'CONTEXT_AUTH_REQUIRED' });

  await assert.rejects(() => c1.call('calendar', 'list_events', {
    calendarId: '../bad',
    startTime: '2026-11-20T00:00:00Z',
    endTime: '2026-11-21T00:00:00Z',
    orderBy: 'startTime',
    pageSize: 5,
  }, okAuth), { code: 'CONTEXT_ARGUMENTS_INVALID' });

  await assert.rejects(() => c1.call('calendar', 'list_events', {
    calendarId: 'primary',
    startTime: '2026-11-20T00:00:00Z',
    endTime: '2026-11-21T00:00:00Z',
    orderBy: 'startTime',
    pageSize: 5,
  }, { authorize: async () => true, authorizeSync: () => false }), { code: 'CONTEXT_CANCELLED' });

  await c1.close();
  await assert.rejects(() => c1.catalog('calendar', okAuth), { code: 'CONTEXT_CLOSED' });
});

test('createGoogleCalendarMcp enforces userApproved & multi-account gates and maps flat write schema', async () => {
  const seen = [];
  const accounts = [
    { id: 'c1', email: 'personal@gmail.com' },
    { id: 'c2', email: 'work@finvo.ai' },
  ];
  const cal = createGoogleCalendarMcp({
    getToken: async ({ email }) => `tok-${email}`,
    listAccounts: () => accounts,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push({ url, method: body.method, tool: body.params?.name, args: body.params?.arguments });
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }, // no mcp-session-id header -> init still cached
        });
      }
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { id: 'ev-new', summary: body.params.arguments.summary } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  await assert.rejects(() => cal.call('calendar', 'create_event', {
    calendarId: 'primary',
    summary: 'Sync',
    start: { dateTime: '2026-11-29T10:00:00Z' },
    end: { dateTime: '2026-11-29T10:30:00Z' },
  }, okAuth), { code: 'CONTEXT_APPROVAL_REQUIRED' });
  assert.equal(seen.length, 0);

  await assert.rejects(() => cal.call('calendar', 'create_event', {
    calendarId: 'primary',
    summary: 'Sync',
    start: { dateTime: '2026-11-29T10:00:00Z' },
    end: { dateTime: '2026-11-29T10:30:00Z' },
  }, { ...okAuth, userApproved: true }), { code: 'CONTEXT_ACCOUNT_REQUIRED' });
  assert.equal(seen.length, 0);

  const created = await cal.call('calendar', 'create_event', {
    calendarId: 'primary',
    summary: 'Sync',
    start: { dateTime: '2026-11-29T10:00:00Z' },
    end: { dateTime: '2026-11-29T10:30:00Z' },
  }, { ...okAuth, userApproved: true, email: 'work@finvo.ai' });
  assert.equal(created.value.ok, true);
  assert.equal(created.value.accountEmail, 'work@finvo.ai');
  const writeCall = seen.find((x) => x.method === 'tools/call');
  assert.equal(writeCall.url, 'https://calendarmcp.googleapis.com/mcp/v1');
  assert.equal(writeCall.args.startTime, '2026-11-29T10:00:00');
  assert.equal(writeCall.args.endTime, '2026-11-29T10:30:00');
  assert.equal(writeCall.args.timeZone, 'UTC');
  assert.equal(writeCall.args.start, undefined);

  // Second write reuses cached initialize even with omitted mcp-session-id
  await cal.call('calendar', 'update_event', {
    eventId: 'ev-new',
    summary: 'Sync 2',
    startTime: '2026-11-29T11:00:00',
    endTime: '2026-11-29T11:30:00',
    timeZone: 'Asia/Shanghai',
  }, { ...okAuth, userApproved: true, email: 'work@finvo.ai' });
  assert.equal(seen.filter((x) => x.method === 'initialize').length, 1);
});

test('createGoogleCalendarMcp aggregates events across multiple accounts in parallel and preserves chronological order', async () => {
  const accounts = [
    { id: 'c1', email: 'personal@gmail.com' },
    { id: 'c2', email: 'work@finvo.ai' },
    { id: 'c3', email: 'fail@finvo.ai' },
  ];
  const cal = createGoogleCalendarMcp({
    getToken: async ({ accountId }) => `tok-${accountId}`,
    listAccounts: () => accounts,
    fetch: async (url, init) => {
      const auth = init.headers.authorization;
      if (auth === 'Bearer tok-c3') return new Response('Down', { status: 500 });
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
      const events = auth === 'Bearer tok-c1'
        ? [{ id: 'ev-later', status: 'confirmed', summary: 'Dinner', start: { dateTime: '2026-11-20T18:00:00Z' }, end: { dateTime: '2026-11-20T19:00:00Z' } }]
        : [{ id: 'ev-earlier', status: 'confirmed', summary: 'Standup', start: { dateTime: '2026-11-20T09:00:00Z' }, end: { dateTime: '2026-11-20T09:30:00Z' } }];
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { timeZone: 'UTC', events } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const out = await cal.call('calendar', 'list_events', {
    calendarId: 'primary',
    startTime: '2026-11-20T00:00:00.000Z',
    endTime: '2026-11-21T00:00:00.000Z',
    orderBy: 'startTime',
    pageSize: 10,
  }, okAuth);
  assert.equal(out.value.items.length, 2);
  assert.equal(out.value.items[0].id, 'ev-earlier');
  assert.equal(out.value.items[0].accountEmail, 'work@finvo.ai');
  assert.equal(out.value.items[1].id, 'ev-later');
  assert.equal(out.value.items[1].accountEmail, 'personal@gmail.com');
  assert.equal(out.value.truncated, true);
});
