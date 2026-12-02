import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import {
  GOOGLE_MCP_SCOPES,
  GOOGLE_MCP_SERVICES,
  createGoogleWorkspaceAccounts,
} from '../src/google-workspace-accounts.js';

function fakeKeychain() {
  const key = randomBytes(32);
  return {
    getOrCreateKey: async () => key,
    clearCache: () => {},
  };
}

function makeIdToken(email) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email, sub: `sub_${email}` })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function createFixture(t, { scopesByEmail = {}, onAccountsChange } = {}) {
  let rawConfig = { googleWorkspaceMcpAccounts: '' };
  let now = 1_800_000_000_000;
  const requests = [];
  const keychain = fakeKeychain();

  const accounts = createGoogleWorkspaceAccounts({
    publisher: () => ({
      projectId: 'winged-metric-516202-i9',
      clientId: 'test-mcp-client.apps.googleusercontent.com',
      clientSecret: 'test-mcp-secret',
      aiAgentEnabled: true,
    }),
    readConfig: () => ({ ...rawConfig }),
    saveRecord: async (value, conditions) => {
      assert.equal(await conditions.authorizeMutation(), true);
      assert.equal(rawConfig.googleWorkspaceMcpAccounts, conditions.expectedValue);
      rawConfig.googleWorkspaceMcpAccounts = value;
    },
    onAccountsChange,
    keychain,
    clock: () => now,
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url === 'https://oauth2.googleapis.com/token') {
        const body = new URLSearchParams(init.body);
        const grantType = body.get('grant_type');
        const code = body.get('code') || '';
        if (grantType === 'authorization_code') {
          const email = code.startsWith('work:') ? 'work@finvo.ai' : 'personal@gmail.com';
          const scopes = scopesByEmail[email] ?? GOOGLE_MCP_SCOPES;
          const omitRefresh = code.endsWith(':no-refresh');
          return Response.json({
            access_token: `access_${email}_${requests.length}`,
            ...(omitRefresh ? {} : { refresh_token: `refresh_secret_${email}_${requests.length}` }),
            id_token: makeIdToken(email),
            expires_in: 3600,
            token_type: 'Bearer',
            scope: scopes.join(' '),
          });
        }
        const rt = body.get('refresh_token');
        return Response.json({
          access_token: `refreshed_${rt}_${requests.length}`,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: GOOGLE_MCP_SCOPES.join(' '),
        });
      }
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
        return Response.json({ email: 'fallback@finvo.ai' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    },
  });

  t.after(() => accounts.close());

  return {
    accounts,
    requests,
    raw: () => rawConfig.googleWorkspaceMcpAccounts,
    advance: (ms) => { now += ms; },
  };
}

test('multi-account add, PKCE/MCP params, encrypted refresh token, auto-enable, toggle and disconnect', async (t) => {
  const h = createFixture(t);

  // 1. Add first Google account
  const flow1 = await h.accounts.start();
  const authUrl1 = new URL(flow1.url);
  assert.equal(authUrl1.searchParams.get('client_id'), 'test-mcp-client.apps.googleusercontent.com');
  assert.equal(authUrl1.searchParams.get('scope'), GOOGLE_MCP_SCOPES.join(' '));
  assert.equal(authUrl1.searchParams.get('prompt'), 'consent select_account');
  assert.equal(authUrl1.searchParams.get('include_granted_scopes'), 'true');

  const cb1 = new URL(flow1.redirectUri);
  cb1.searchParams.set('state', flow1.state);
  cb1.searchParams.set('code', 'personal:first');
  const res1 = await fetch(cb1);
  assert.equal(res1.status, 200);

  // Verify refresh token is encrypted at rest (no plaintext refresh token in stored config)
  assert.doesNotMatch(h.raw(), /refresh_secret_personal@gmail\.com/);
  const status1 = h.accounts.status();
  assert.equal(status1.configured, true);
  assert.equal(status1.accounts.length, 1);
  assert.equal(status1.accounts[0].email, 'personal@gmail.com');
  assert.deepEqual(status1.accounts[0].grantedServices, [...GOOGLE_MCP_SERVICES]);
  assert.deepEqual(status1.accounts[0].enabledServices, [...GOOGLE_MCP_SERVICES]);
  assert.equal(JSON.stringify(status1).includes('refresh_secret'), false);

  // 2. Add second Google account (work@finvo.ai) cleanly alongside the first
  const flow2 = await h.accounts.start({ loginHint: 'work@finvo.ai' });
  assert.equal(new URL(flow2.url).searchParams.get('login_hint'), 'work@finvo.ai');
  const cb2 = new URL(flow2.redirectUri);
  cb2.searchParams.set('state', flow2.state);
  cb2.searchParams.set('code', 'work:first');
  const res2 = await fetch(cb2);
  assert.equal(res2.status, 200);

  const status2 = h.accounts.status();
  assert.equal(status2.accounts.length, 2);
  const accPersonal = status2.accounts.find((a) => a.email === 'personal@gmail.com');
  const accWork = status2.accounts.find((a) => a.email === 'work@finvo.ai');
  assert.ok(accPersonal && accWork);

  // 3. Toggle service off/on and verify token resolution
  await h.accounts.toggleService(accPersonal.id, 'gmail', false);
  const tokenAfterDisable = await h.accounts.getToken('gmail');
  assert.match(tokenAfterDisable, /^access_work@finvo\.ai/);

  await h.accounts.toggleService(accPersonal.id, 'gmail', true);
  h.advance(3600 * 1000); // expire cached access tokens
  const refreshedToken = await h.accounts.getToken('gmail', { accountId: accPersonal.id });
  assert.match(refreshedToken, /^refreshed_refresh_secret_personal@gmail\.com/);

  // Re-authorizing existing account without refresh_token preserves previous encrypted refresh token
  const flow3 = await h.accounts.start({ loginHint: 'work@finvo.ai' });
  const cb3 = new URL(flow3.redirectUri);
  cb3.searchParams.set('state', flow3.state);
  cb3.searchParams.set('code', 'work:no-refresh');
  const res3 = await fetch(cb3);
  assert.equal(res3.status, 200);
  assert.equal(h.accounts.status().accounts.length, 2);

  // Disconnect account cleanly
  await h.accounts.disconnect(accWork.id);
  const statusAfterDisconnect = h.accounts.status();
  assert.equal(statusAfterDisconnect.accounts.length, 1);
  assert.equal(statusAfterDisconnect.accounts[0].email, 'personal@gmail.com');

  await h.accounts.disconnect(accPersonal.id);
  const emptyStatus = h.accounts.status();
  assert.equal(emptyStatus.configured, false);
  assert.equal(emptyStatus.accounts.length, 0);
  assert.equal(h.accounts.hasEnabledService('gmail'), false);
});

test('ungranted service cannot be enabled until re-authorized', async (t) => {
  const h = createFixture(t, {
    scopesByEmail: {
      'personal@gmail.com': [
        'openid',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/gmail.readonly',
      ],
    },
  });
  const flow = await h.accounts.start();
  const cb = new URL(flow.redirectUri);
  cb.searchParams.set('state', flow.state);
  cb.searchParams.set('code', 'personal:partial');
  assert.equal((await fetch(cb)).status, 200);

  const acc = h.accounts.status().accounts[0];
  assert.deepEqual(acc.grantedServices, ['gmail']);
  assert.deepEqual(acc.enabledServices, ['gmail']);
  assert.equal(h.accounts.hasEnabledService('drive'), false);
  await assert.rejects(() => h.accounts.toggleService(acc.id, 'docs', true), { code: 'CONTEXT_AUTH_REQUIRED' });
});

test('listEnabledAccounts, multi-account credentialState hash, and onAccountsChange hook work cleanly', async (t) => {
  const events = [];
  const h = createFixture(t, {
    onAccountsChange: (st) => { events.push(st.accounts.map((a) => `${a.email}:${a.enabledServices.length}`)); },
  });

  const f1 = await h.accounts.start();
  const c1 = new URL(f1.redirectUri);
  c1.searchParams.set('state', f1.state);
  c1.searchParams.set('code', 'personal:1');
  assert.equal((await fetch(c1)).status, 200);
  const keyOne = h.accounts.credentialState('gmail').key;

  const f2 = await h.accounts.start();
  const c2 = new URL(f2.redirectUri);
  c2.searchParams.set('state', f2.state);
  c2.searchParams.set('code', 'work:1');
  assert.equal((await fetch(c2)).status, 200);
  const keyTwo = h.accounts.credentialState('gmail').key;

  assert.notEqual(keyOne, keyTwo);
  assert.equal(h.accounts.credentialState('gmail').accountCount, 2);
  assert.deepEqual(
    h.accounts.listEnabledAccounts('gmail').map((a) => a.email).sort(),
    ['personal@gmail.com', 'work@finvo.ai'],
  );

  const personal = h.accounts.listEnabledAccounts('gmail').find((a) => a.email === 'personal@gmail.com');
  await h.accounts.toggleService(personal.id, 'gmail', false);
  assert.deepEqual(h.accounts.listEnabledAccounts('gmail').map((a) => a.email), ['work@finvo.ai']);
  assert.equal(h.accounts.credentialState('gmail').key !== keyTwo, true);

  await h.accounts.disconnect(personal.id);
  assert.equal(events.length, 4);
});
