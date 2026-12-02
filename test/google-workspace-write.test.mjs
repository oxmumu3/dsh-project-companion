import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { installCompanion } from '../index.js';
import { createGoogleWorkspaceAccounts } from '../src/google-workspace-accounts.js';
import { createGoogleSuiteMcp } from '../src/google-suite-mcp.js';
import { createGoogleCalendarMcp } from '../src/google-calendar-mcp.js';

function createMemStorage() {
  const tables = new Map();
  return {
    async open(spec) {
      if (!tables.has(spec.name)) tables.set(spec.name, new Map());
      const store = tables.get(spec.name);
      return {
        table: () => ({
          get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
          put: async (k, v) => { store.set(k, structuredClone(v)); },
          delete: async (k) => { store.delete(k); },
        }),
      };
    },
  };
}

function makeFakeAccount(email, services = ['gmail', 'calendar', 'docs', 'sheets', 'slides']) {
  const id = `gws_${createHash('sha256').update(email).digest('hex').slice(0, 12)}`;
  return {
    id,
    email,
    clientId: '543192490134-prmrk6e4aqg900je2pj0e0tganfgbmad.apps.googleusercontent.com',
    protocol: 'google-workspace-mcp',
    grantedScopes: [
      'openid',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.compose',
      'https://www.googleapis.com/auth/calendar.events',
      'https://www.googleapis.com/auth/documents',
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/presentations',
      'https://www.googleapis.com/auth/drive.file',
    ],
    grantedServices: services,
    enabledServices: services,
    authorizedAt: '2026-11-30T01:00:00.000Z',
    encryptedRefreshToken: { version: 1, nonce: 'x', ciphertext: 'y', tag: 'z' },
  };
}

function createHarness({
  accounts = [makeFakeAccount('demo@example.com')],
  modelSelection = { provider: 'google', model: 'gemini-3.8-flash' },
  llmProviders = [
    { provider: 'deepseek-account', defaultBaseURL: 'https://api.deepseek.com', settingsNs: 'llm-deepseek-account' },
    { provider: 'google', defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta', settingsNs: 'llm-pi-ai' },
  ],
  approvalOutcome = 'allowed-once',
  hasApprovalChannel = true,
  callLog = [],
} = {}) {
  const tools = new Map();
  const hooks = new Map();
  const approvalRequests = [];
  let configState = {
    googleWorkspaceMcpAccounts: JSON.stringify({ version: 1, accounts }),
    provider: modelSelection.provider,
    model: modelSelection.model,
    providers: {
      google: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'paid-key' },
    },
  };
  const agent = {
    id: 'session-write-1',
    header: { cwd: '/tmp/synthetic-write-workspace' },
    modelSelection: { ...modelSelection },
    selection: { ...modelSelection },
  };

  const approval = hasApprovalChannel
    ? {
        async request(req) {
          approvalRequests.push(req);
          return typeof approvalOutcome === 'function' ? approvalOutcome(req) : approvalOutcome;
        },
      }
    : undefined;

  const llm = {
    listConfigurableProviders: () => llmProviders,
    listModels: async () => [],
  };
  const agentDefaultModel = {
    currentSelection: () => (agent.modelSelection ? { ...agent.modelSelection } : null),
  };

  const ctx = {
    storageDomain: createMemStorage(),
    tools: {
      register: (t) => tools.set(t.name, t),
      get: (name) => tools.get(name),
    },
    commands: { register: () => {} },
    systemPrompt: { section: () => {} },
    sessions: { list: () => [] },
    agents: { list: () => [agent], get: (id) => (id === agent.id ? agent : null) },
    approval,
    get: (key) => {
      if (key === 'agents') return ctx.agents;
      if (key === 'approval') return approval;
      if (key === 'config') return configState;
      if (key === 'llm') return llm;
      if (key === 'agentDefaultModel') return agentDefaultModel;
      return undefined;
    },
    effect: (fn) => { if (typeof fn === 'function') fn(); },
    on: (ev, fn) => {
      if (!hooks.has(ev)) hooks.set(ev, []);
      hooks.get(ev).push(fn);
      return () => {};
    },
  };

  const googleMcpAccounts = {
    status: () => ({ accounts }),
    listAccounts: () => accounts.map((a) => ({
      id: a.id, email: a.email, grantedServices: a.grantedServices, enabledServices: a.enabledServices, authorizedAt: a.authorizedAt,
    })),
    listEnabledAccounts: (source) => accounts.filter((a) => a.enabledServices.includes(source)).map((a) => ({
      id: a.id, email: a.email, grantedScopes: a.grantedScopes, enabledServices: a.enabledServices, authorizedAt: a.authorizedAt,
    })),
    hasEnabledService: (source) => accounts.some((a) => a.enabledServices.includes(source)),
    credentialState: (source) => {
      const en = accounts.filter((a) => a.enabledServices.includes(source));
      return {
        configured: en.length > 0,
        key: createHash('sha256').update(en.map((a) => a.email).join('|') || 'none').digest('hex'),
        accountId: en[0]?.id ?? '',
        email: en[0]?.email ?? '',
        accountCount: en.length,
        protocol: 'google-workspace-mcp',
      };
    },
    getToken: async (_source, opts) => `tok:${opts?.email || accounts[0]?.email}`,
  };

  const suiteMcpTransport = {
    catalog: async (source) => ({
      tools: [
        { name: 'search_threads' }, { name: 'get_message' },
        { name: 'search_files' }, { name: 'read_file_content' },
        { name: 'read_doc' }, { name: 'get_values' }, { name: 'read_presentation' },
      ],
    }),
    call: async (source, name, args, settings) => {
      callLog.push({ transport: 'suite', source, name, args, userApproved: settings?.userApproved, email: settings?.email });
      if (name === 'create_draft') return { value: { ok: true, operation: name, accountEmail: settings.email || accounts[0].email, result: { id: 'draft_123' } }, fetchedAt: '2026-11-30T01:00:00Z' };
      if (name === 'append_doc_text') return { value: { ok: true, documentId: args.documentId, accountEmail: settings.email || accounts[0].email, result: { documentId: args.documentId } }, fetchedAt: '2026-11-30T01:00:00Z' };
      if (name === 'append_values') return { value: { ok: true, operation: name, spreadsheetId: args.spreadsheetId, range: args.range, accountEmail: settings.email || accounts[0].email, result: {} }, fetchedAt: '2026-11-30T01:00:00Z' };
      if (name === 'append_slide_text') return { value: { ok: true, presentationId: args.presentationId, accountEmail: settings.email || accounts[0].email, result: {} }, fetchedAt: '2026-11-30T01:00:00Z' };
      return { value: { ok: true }, fetchedAt: '2026-11-30T01:00:00Z' };
    },
  };

  const calendarMcpTransport = {
    catalog: async () => ({ tools: [{ name: 'list_events' }, { name: 'list_calendars' }, { name: 'get_event' }] }),
    call: async (source, name, args, settings) => {
      callLog.push({ transport: 'calendar', source, name, args, userApproved: settings?.userApproved, email: settings?.email });
      return {
        value: {
          ok: true,
          operation: name,
          accountEmail: settings.email || accounts[0].email,
          event: { id: 'evt_456', summary: args.summary, htmlLink: 'https://calendar.google.com/event?eid=evt_456' },
        },
        fetchedAt: '2026-11-30T01:00:00Z',
      };
    },
  };

  return {
    agent,
    tools,
    hooks,
    approvalRequests,
    callLog,
    async boot() {
      await installCompanion(ctx, {
        googleIsolation: { enforceStrictAllowlist: true, syntheticHost: false },
        readSetup: async () => ({ state: 'bound', sessionId: agent.id, bindingKey: '0'.repeat(64) }),
        readNativeRoute: async () => ({ kind: 'unbound' }),
        context: {
          config: configState,
          googleMcpAccounts,
          suiteMcpTransport,
          calendarMcpTransport,
        },
      });
    },
    async invokeWrite(args) {
      const tool = tools.get('google_workspace_write');
      assert.ok(tool, 'google_workspace_write tool must be registered');
      return tool.execute(args, {
        agent,
        callId: 'call-write-1',
        signal: new AbortController().signal,
      });
    },
  };
}

test('google_workspace_write blocks hosted DeepSeek before triggering approval dialog', async () => {
  const h = createHarness({
    modelSelection: { provider: 'deepseek-account', model: 'deepseek-chat' },
  });
  await h.boot();
  const res = await h.invokeWrite({
    source: 'gmail',
    operation: 'create_draft',
    userRequested: true,
    to: 'demo@example.com',
    subject: 'Test',
    body: 'Body',
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.code, 'GOOGLE_MODEL_ISOLATION_REQUIRED');
  assert.equal(h.approvalRequests.length, 0);
  assert.equal(h.callLog.length, 0);
});

test('google_workspace_write fails closed when approval is rejected or channel is missing', async () => {
  const hRejected = createHarness({ approvalOutcome: 'rejected' });
  await hRejected.boot();
  const r1 = await hRejected.invokeWrite({
    source: 'gmail',
    operation: 'create_draft',
    userRequested: true,
    to: 'demo@example.com',
    subject: 'Test',
    body: 'Body',
  });
  assert.equal(r1.status, 'blocked');
  assert.equal(r1.code, 'CONTEXT_APPROVAL_REQUIRED');
  assert.equal(hRejected.approvalRequests.length, 1);
  assert.equal(hRejected.callLog.length, 0);

  const hNoChan = createHarness({ hasApprovalChannel: false });
  await hNoChan.boot();
  const r2 = await hNoChan.invokeWrite({
    source: 'docs',
    operation: 'append_doc_text',
    userRequested: true,
    documentId: 'doc_abc',
    text: 'Approved update',
  });
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.code, 'CONTEXT_APPROVAL_REQUIRED');
  assert.equal(hNoChan.callLog.length, 0);
});

test('google_workspace_write requires explicit accountEmail when multiple Google accounts are enabled', async () => {
  const h = createHarness({
    accounts: [makeFakeAccount('one@example.com'), makeFakeAccount('two@example.com')],
  });
  await h.boot();
  const rBlocked = await h.invokeWrite({
    source: 'sheets',
    operation: 'append_values',
    userRequested: true,
    spreadsheetId: 'sheet_123',
    range: 'Sheet1!A4:C4',
    values: [['MCP Audit', 'Passed', '2026-11-30']],
  });
  assert.equal(rBlocked.status, 'blocked');
  assert.equal(rBlocked.code, 'CONTEXT_ACCOUNT_REQUIRED');
  assert.equal(h.approvalRequests.length, 0);
  assert.equal(h.callLog.length, 0);

  const rOk = await h.invokeWrite({
    source: 'sheets',
    operation: 'append_values',
    accountEmail: 'two@example.com',
    userRequested: true,
    spreadsheetId: 'sheet_123',
    range: 'Sheet1!A4:C4',
    values: [['MCP Audit', 'Passed', '2026-11-30']],
  });
  assert.equal(rOk.ok, true, JSON.stringify(rOk));
  assert.equal(rOk.accountEmail, 'two@example.com');
  assert.equal(h.approvalRequests.length, 1);
  assert.equal(h.callLog.length, 1);
  assert.equal(h.callLog[0].userApproved, true);
  assert.equal(h.callLog[0].email, 'two@example.com');
});

test('google_workspace_write executes all 5 Workspace write types after approval and taints session against DeepSeek', async () => {
  const h = createHarness();
  await h.boot();

  const mailRes = await h.invokeWrite({
    source: 'gmail',
    operation: 'create_draft',
    userRequested: true,
    to: 'demo@example.com',
    subject: 'Draft Subj',
    body: 'Draft Body',
  });
  assert.equal(mailRes.ok, true, JSON.stringify(mailRes));
  assert.match(mailRes.text, /draft_123/);

  const calRes = await h.invokeWrite({
    source: 'calendar',
    operation: 'create_event',
    userRequested: true,
    eventSummary: 'Architecture Review',
    startTime: '2026-12-01T14:00:00+08:00',
    endTime: '2026-12-01T14:30:00+08:00',
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(calRes.ok, true);
  assert.match(calRes.text, /Architecture Review/);

  const docRes = await h.invokeWrite({
    source: 'docs',
    operation: 'append_doc_text',
    userRequested: true,
    documentId: 'doc_1',
    text: 'Status: Approved',
  });
  assert.equal(docRes.ok, true);
  assert.match(docRes.text, /doc_1/);

  const sheetRes = await h.invokeWrite({
    source: 'sheets',
    operation: 'append_values',
    userRequested: true,
    spreadsheetId: 'sheet_1',
    range: 'Sheet1!A4:B4',
    values: [['Item', 'OK']],
  });
  assert.equal(sheetRes.ok, true);
  assert.match(sheetRes.text, /sheet_1/);

  const slideRes = await h.invokeWrite({
    source: 'slides',
    operation: 'append_slide_text',
    userRequested: true,
    presentationId: 'pres_1',
    text: 'Verified slide note',
  });
  assert.equal(slideRes.ok, true);
  assert.match(slideRes.text, /pres_1/);

  assert.equal(h.callLog.length, 5);
  assert.equal(h.approvalRequests.length, 5);

  // Tainted session switching to DeepSeek must be blocked by agent/pre-step hook.
  h.agent.modelSelection = { provider: 'deepseek-account', model: 'deepseek-chat' };
  h.agent.selection = { provider: 'deepseek-account', model: 'deepseek-chat' };
  const preStepHooks = h.hooks.get('agent/pre-step') || [];
  assert.ok(preStepHooks.length > 0, 'agent/pre-step hook must be registered');
  let nextCalled = false;
  const verdict = await preStepHooks[0]({ agent: h.agent }, async () => {
    nextCalled = true;
    return { kind: 'enter', messages: [] };
  });
  assert.equal(nextCalled, false);
  assert.equal(verdict?.kind, 'reject');
});
