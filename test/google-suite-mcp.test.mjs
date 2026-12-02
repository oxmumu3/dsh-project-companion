import assert from 'node:assert/strict';
import test from 'node:test';
import { createContextProvider } from '../src/context-provider.js';
import { createGoogleCalendarMcp } from '../src/google-calendar-mcp.js';
import { createGoogleSuiteMcp } from '../src/google-suite-mcp.js';

const okAuth = { authorize: async () => true, authorizeSync: () => true };

function makeMcpFetch(handler, { omitSessionId = false } = {}) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (!url.includes('mcp.googleapis.com')) {
      seen.push({ url, method: init.method || 'GET', headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
      return handler({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, isRest: true });
    }
    const body = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, body });
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26' },
      }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          ...(omitSessionId ? {} : { 'mcp-session-id': `sess-${new URL(url).hostname}` }),
        },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    return handler({ url, headers: init.headers, body, isRest: false });
  };
  fetchImpl.seen = seen;
  return fetchImpl;
}

test('createGoogleSuiteMcp uses Gmail REST for full inbox fidelity + history_cursor diagnose', async () => {
  const seen = [];
  const fetchMock = async (url, init) => {
    seen.push({ url, method: init?.method || 'GET', auth: init?.headers?.authorization });
    const u = new URL(url);
    assert.equal(u.origin, 'https://gmail.googleapis.com');
    assert.equal(init.headers.authorization, 'Bearer tok-suite');
    if (u.pathname === '/gmail/v1/users/me/messages') {
      return Response.json({
        messages: [{ id: 'm1', threadId: 't1' }],
        resultSizeEstimate: 1,
      });
    }
    if (u.pathname === '/gmail/v1/users/me/messages/m1') {
      const fmt = u.searchParams.get('format');
      if (fmt === 'metadata') {
        return Response.json({
          id: 'm1',
          threadId: 't1',
          snippet: 'COBALT HARBOR',
          internalDate: String(Date.parse('2026-11-26T01:00:00Z')),
          payload: {
            headers: [
              { name: 'Subject', value: 'Release Brief' },
              { name: 'From', value: 'Ops Team <ops@example.com>' },
              { name: 'Date', value: 'Thu, 26 Nov 2026 01:00:00 +0000' },
            ],
          },
        });
      }
      return Response.json({
        id: 'm1',
        threadId: 't1',
        snippet: 'COBALT HARBOR',
        internalDate: String(Date.parse('2026-11-26T01:00:00Z')),
        payload: {
          headers: [{ name: 'Subject', value: 'Release Brief' }],
          mimeType: 'text/plain',
          body: { data: Buffer.from('Deployment codename: COBALT HARBOR.', 'utf8').toString('base64url') },
        },
      });
    }
    if (u.pathname === '/gmail/v1/users/me/profile') {
      return Response.json({ historyId: '987654' });
    }
    if (u.pathname === '/gmail/v1/users/me/history') {
      return Response.json({ history: [{ messagesAdded: [{ message: { id: 'm9' } }] }] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const suite = createGoogleSuiteMcp({
    getToken: async () => 'tok-suite',
    fetch: fetchMock,
    clock: () => new Date('2026-11-26T02:00:00.000Z'),
  });

  const list = await suite.call('gmail', 'search_threads', {
    query: 'COBALT', pageSize: 2, includeTrash: false, view: 'THREAD_VIEW_METADATA_ONLY',
  }, okAuth);
  assert.equal(list.value.items.length, 1);
  assert.equal(list.value.items[0].payload.headers[1].value, 'Ops Team <ops@example.com>');

  const msg = await suite.call('gmail', 'get_message', {
    messageId: 'm1', messageFormat: 'FULL_CONTENT',
  }, okAuth);
  assert.equal(msg.value.plaintextBody, 'Deployment codename: COBALT HARBOR.');

  const cur = await suite.diagnose('history_cursor', okAuth);
  assert.equal(cur.value.cursor, '987654');
  const hist = await suite.diagnose('history', okAuth);
  assert.equal(hist.value.historyId, true);
  assert.equal(hist.value.profileStatus, 200);
  assert.equal(hist.value.count, 1);
});

test('createGoogleSuiteMcp aggregates Gmail across multiple accounts and resolves get_message by cache/fallback', async () => {
  const accounts = [
    { id: 'acc-1', email: 'personal@gmail.com' },
    { id: 'acc-2', email: 'work@finvo.ai' },
  ];
  const fetchMock = async (url, init) => {
    const u = new URL(url);
    const token = init.headers.authorization;
    const isPersonal = token === 'Bearer tok-personal';
    if (u.pathname === '/gmail/v1/users/me/messages') {
      return Response.json(isPersonal
        ? { messages: [{ id: 'm-p1', threadId: 't-p1' }] }
        : { messages: [{ id: 'm-w1', threadId: 't-w1' }] });
    }
    if (u.pathname === '/gmail/v1/users/me/messages/m-p1') {
      if (!isPersonal) return new Response('Not found', { status: 404, headers: { 'content-type': 'application/json' } });
      return Response.json({
        id: 'm-p1', threadId: 't-p1', snippet: 'Personal mail',
        internalDate: String(Date.parse('2026-11-26T01:00:00Z')),
        payload: { headers: [{ name: 'Subject', value: 'Home' }] },
      });
    }
    if (u.pathname === '/gmail/v1/users/me/messages/m-w1') {
      if (isPersonal) return new Response('Not found', { status: 404, headers: { 'content-type': 'application/json' } });
      return Response.json({
        id: 'm-w1', threadId: 't-w1', snippet: 'Work mail',
        internalDate: String(Date.parse('2026-11-26T05:00:00Z')),
        payload: {
          headers: [{ name: 'Subject', value: 'Sprint Plan' }],
          mimeType: 'text/plain',
          body: { data: Buffer.from('Work body', 'utf8').toString('base64url') },
        },
      });
    }
    if (u.pathname === '/gmail/v1/users/me/messages/m-fallback') {
      if (isPersonal) return Response.json({ error: { code: 404 } }, { status: 404 });
      return Response.json({
        id: 'm-fallback', threadId: 't-w2', snippet: 'Found on second account',
        internalDate: String(Date.parse('2026-11-26T06:00:00Z')),
        payload: { headers: [{ name: 'Subject', value: 'Fallback' }] },
      });
    }
    if (u.pathname === '/gmail/v1/users/me/profile') {
      return Response.json({ historyId: isPersonal ? '111' : '222' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const suite = createGoogleSuiteMcp({
    getToken: async (_source, { accountId }) => (accountId === 'acc-2' ? 'tok-work' : 'tok-personal'),
    listAccounts: () => accounts,
    fetch: fetchMock,
  });

  const list = await suite.call('gmail', 'search_threads', {
    query: 'in:inbox', pageSize: 5, includeTrash: false, view: 'THREAD_VIEW_METADATA_ONLY',
  }, okAuth);
  assert.equal(list.value.items.length, 2);
  // Newest first (work at 05:00 before personal at 01:00)
  assert.equal(list.value.items[0].id, 'm-w1');
  assert.equal(list.value.items[0].accountEmail, 'work@finvo.ai');
  assert.equal(list.value.items[1].id, 'm-p1');
  assert.equal(list.value.items[1].accountEmail, 'personal@gmail.com');

  const uncached = await suite.call('gmail', 'get_message', {
    messageId: 'm-fallback', messageFormat: 'FULL_CONTENT',
  }, okAuth);
  assert.equal(uncached.value.accountEmail, 'work@finvo.ai');

  const cur = await suite.diagnose('history_cursor', okAuth);
  assert.equal(cur.value.cursor, 'acc-1:111|acc-2:222');
});

test('createGoogleSuiteMcp projects Drive, Docs, Sheets, and Slides and caches MCP init even without mcp-session-id', async () => {
  const fetchMock = makeMcpFetch(({ body }) => {
    const { name } = body.params;
    if (name === 'search_files') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            files: [{
              id: 'file-1',
              title: 'External Product Spec',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: '2026-11-25T10:00:00Z',
              viewUrl: 'https://docs.google.com/document/d/file-1/edit',
            }],
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (name === 'read_file_content') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { id: 'file-1', title: 'External Product Spec', mimeType: 'text/plain', fileContent: 'BLUE ORBIT 42' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (name === 'read_doc') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            title: 'Spec Doc',
            body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Ready for audit' } }] } }] },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (name === 'get_values') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: { range: 'Sheet1!A1:B2', values: [['Date', 'Amount'], ['2026-11-25', 530]] } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (name === 'read_presentation') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          structuredContent: {
            content: {
              title: 'Deck Q4',
              slides: [{ pageElements: [{ shape: { text: 'Milestone Slide' } }] }],
            },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected tool ${name}`);
  }, { omitSessionId: true });

  const suite = createGoogleSuiteMcp({ getToken: async () => 'tok', fetch: fetchMock });

  const search = await suite.call('drive', 'search_files', {
    query: "title contains 'Spec'", pageSize: 2, excludeContentSnippets: true,
  }, okAuth);
  assert.equal(search.value.items[0].name, 'External Product Spec');
  assert.equal(search.value.items[0].webViewLink, 'https://docs.google.com/document/d/file-1/edit');

  const content = await suite.call('drive', 'read_file_content', { fileId: 'file-1', includeComments: false }, okAuth);
  assert.equal(content.value.fileContent, 'BLUE ORBIT 42');
  // Drive reused cached initialization even though server omitted mcp-session-id
  assert.equal(fetchMock.seen.filter((c) => c.url.includes('drivemcp') && c.body.method === 'initialize').length, 1);

  const doc = await suite.call('docs', 'read_doc', { documentId: 'file-1', commentsIncluded: false }, okAuth);
  assert.ok(doc.value.text.includes('Ready for audit'));

  const sheet = await suite.call('sheets', 'get_values', { spreadsheetId: 'sh-1', range: 'A1:B2' }, okAuth);
  assert.deepEqual(sheet.value.values, [['Date', 'Amount'], ['2026-11-25', 530]]);

  const deck = await suite.call('slides', 'read_presentation', {
    presentationId: 'sl-1',
    fields: ['presentationId', 'title', 'slides.pageElements(objectId,shape.text)'],
    commentsIncluded: false,
  }, okAuth);
  assert.ok(deck.value.text.includes('Milestone Slide'));
});

test('createGoogleSuiteMcp enforces security bounds and works inside createContextProvider', async () => {
  const fetchAuthFail = async () => new Response('Denied', { status: 403, headers: { 'content-type': 'text/plain' } });
  const s1 = createGoogleSuiteMcp({ getToken: async () => 'tok', fetch: fetchAuthFail });
  await assert.rejects(() => s1.call('gmail', 'get_message', { messageId: 'm1', messageFormat: 'FULL_CONTENT' }, okAuth), { code: 'CONTEXT_AUTH_REQUIRED' });

  const fetchRedirect = async () => new Response('', { status: 302, headers: { location: 'https://evil.example' } });
  const s2 = createGoogleSuiteMcp({ getToken: async () => 'tok', fetch: fetchRedirect });
  await assert.rejects(() => s2.call('gmail', 'get_message', { messageId: 'm1', messageFormat: 'FULL_CONTENT' }, okAuth), { code: 'CONTEXT_REDIRECT' });

  const fetchTooLarge = async () => new Response(JSON.stringify({
    id: 'm1', snippet: 'x'.repeat(1_200_000), payload: { headers: [] },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const s3 = createGoogleSuiteMcp({ getToken: async () => 'tok', fetch: fetchTooLarge });
  await assert.rejects(() => s3.call('gmail', 'get_message', { messageId: 'm1', messageFormat: 'FULL_CONTENT' }, okAuth), { code: 'CONTEXT_RESPONSE_TOO_LARGE' });

  await assert.rejects(() => s3.call('drive', 'search_files', { query: 'bare bad query', pageSize: 2, excludeContentSnippets: true }, okAuth), { code: 'CONTEXT_ARGUMENTS_INVALID' });
  await assert.rejects(() => s3.call('gmail', 'get_message', { messageId: 'm1', messageFormat: 'FULL_CONTENT' }, { authorize: async () => false, authorizeSync: () => true }), { code: 'CONTEXT_CANCELLED' });

  await s3.close();
  await assert.rejects(() => s3.catalog('gmail', okAuth), { code: 'CONTEXT_CLOSED' });

  const okFetch = makeMcpFetch(({ url, isRest }) => {
    if (isRest && new URL(url).pathname === '/gmail/v1/users/me/profile') {
      return Response.json({ historyId: '42' });
    }
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { structuredContent: { events: [] } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const provider = createContextProvider({
    calendar: createGoogleCalendarMcp({ getToken: async () => 'tok', fetch: okFetch }),
    suite: createGoogleSuiteMcp({ getToken: async () => 'tok', fetch: okFetch }),
    useSuite: (src) => ['gmail', 'drive', 'docs', 'sheets', 'slides'].includes(src),
    mcp: { catalog: async () => ({ tools: [] }), call: async () => ({ value: {} }) },
  });
  const cat = await provider.catalog('gmail', okAuth);
  assert.equal(cat.provenance, 'google-workspace-mcp');
  const diag = await provider.diagnose('gmail', 'history_cursor', okAuth);
  assert.equal(diag.value.cursor, '42');
});

test('createGoogleSuiteMcp enforces hard approval & multi-account gates and maps real write tool schemas', async () => {
  const calls = [];
  const fetchWrite = makeMcpFetch(({ url, body, isRest }) => {
    if (isRest) {
      calls.push({ url, restBody: body });
      return Response.json({ id: 'draft-1', message: { id: 'msg-1' } });
    }
    calls.push({ url, tool: body.params?.name, args: body.params?.arguments });
    return new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: body.id,
      result: { structuredContent: { id: 'write-1', status: 'ok' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const multiAccounts = [
    { id: 'acc-1', email: 'personal@gmail.com' },
    { id: 'acc-2', email: 'work@finvo.ai' },
  ];
  const suite = createGoogleSuiteMcp({
    getToken: async (_s, { email }) => `tok-${email}`,
    listAccounts: () => multiAccounts,
    fetch: fetchWrite,
  });

  // Unapproved writes must fail before token/fetch
  await assert.rejects(() => suite.call('gmail', 'create_draft', {
    to: 'user@example.com', subject: 'Hello', body: 'World',
  }, okAuth), { code: 'CONTEXT_APPROVAL_REQUIRED' });
  await assert.rejects(() => suite.call('docs', 'append_doc_text', {
    documentId: 'doc-1', text: 'Appended paragraph',
  }, okAuth), { code: 'CONTEXT_APPROVAL_REQUIRED' });
  assert.equal(calls.length, 0);

  // Multi-account writes without explicit account fail closed with CONTEXT_ACCOUNT_REQUIRED
  const approvedNoAccount = { ...okAuth, userApproved: true };
  await assert.rejects(() => suite.call('gmail', 'create_draft', {
    to: 'user@example.com', subject: 'Hello', body: 'World',
  }, approvedNoAccount), { code: 'CONTEXT_ACCOUNT_REQUIRED' });
  await assert.rejects(() => suite.call('docs', 'append_doc_text', {
    documentId: 'doc-1', text: 'Note',
  }, approvedNoAccount), { code: 'CONTEXT_ACCOUNT_REQUIRED' });
  assert.equal(calls.length, 0);

  // Explicit account approved writes hit real endpoints and schemas
  const approvedWork = { ...okAuth, userApproved: true, email: 'work@finvo.ai' };
  const draft = await suite.call('gmail', 'create_draft', {
    to: 'user@example.com', subject: '测试主题', body: 'Hello World',
  }, approvedWork);
  assert.equal(draft.value.ok, true);
  assert.equal(draft.value.accountEmail, 'work@finvo.ai');
  assert.equal(calls[0].url, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts');
  const decodedMime = Buffer.from(calls[0].restBody.message.raw, 'base64url').toString('utf8');
  assert.match(decodedMime, /^To: user@example\.com/m);
  assert.match(decodedMime, /Subject: =\?UTF-8\?B\?/m);

  const docRes = await suite.call('docs', 'append_doc_text', { documentId: 'doc-1', text: 'Note' }, approvedWork);
  assert.equal(docRes.value.ok, true);
  const docCall = calls.find((c) => c.url === 'https://docsmcp.googleapis.com/mcp/v1');
  assert.equal(docCall.tool, 'update_doc');
  assert.deepEqual(docCall.args.requests, [{ insertText: { endOfSegmentLocation: { segmentId: '' }, text: 'Note' } }]);

  const sheetRes = await suite.call('sheets', 'append_values', { spreadsheetId: 'sh-1', range: 'A1:B1', values: [['K', 1]] }, approvedWork);
  assert.equal(sheetRes.value.ok, true);
  const sheetCall = calls.find((c) => c.url === 'https://sheetsmcp.googleapis.com/mcp/v1');
  assert.equal(sheetCall.tool, 'append_values');

  const slideRes = await suite.call('slides', 'append_slide_text', { presentationId: 'sl-1', slideId: 'p1', text: 'Bullet' }, approvedWork);
  assert.equal(slideRes.value.ok, true);
  const slideCall = calls.find((c) => c.url === 'https://slidesmcp.googleapis.com/mcp/v1');
  assert.equal(slideCall.tool, 'update_presentation');
  assert.equal(slideCall.args.presentationId, 'sl-1');
  assert.equal(slideCall.args.requests.length, 2);
  assert.equal(slideCall.args.requests[0].createShape.elementProperties.pageObjectId, 'p1');
  assert.equal(slideCall.args.requests[1].insertText.text, 'Bullet');
});
