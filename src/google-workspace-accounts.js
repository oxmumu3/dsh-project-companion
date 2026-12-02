import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn as spawnProcess } from 'node:child_process';
import { readGoogleMcpPublisher } from './google-mcp-publisher.js';

export const GOOGLE_MCP_SCOPES = Object.freeze([
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/presentations',
  'https://www.googleapis.com/auth/drive.file',
]);

export const GOOGLE_MCP_SERVICES = Object.freeze(['gmail', 'calendar', 'docs', 'sheets', 'slides']);

export const GOOGLE_MCP_SERVICE_LABELS = Object.freeze({
  gmail: 'Gmail',
  calendar: '日历',
  docs: 'Docs',
  sheets: 'Sheets',
  slides: 'Slides',
});

const FIELD = 'googleWorkspaceMcpAccounts';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const KEYCHAIN_SERVICE = 'com.oxmumu3.dsh-dot.google-mcp-vault';
const KEYCHAIN_ACCOUNT = 'master-key-v1';
const OPERATION_TIMEOUT_MS = 10_000;
const FLOW_TTL_MS = 5 * 60_000;
const TOKEN_SKEW_MS = 60_000;
const CONTROL = /[\u0000-\u001f\u007f]/u;

const SERVICE_SCOPE_MAP = Object.freeze({
  gmail: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose'],
  calendar: [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.events.readonly',
    'https://www.googleapis.com/auth/calendar.readonly',
  ],
  docs: ['https://www.googleapis.com/auth/documents', 'https://www.googleapis.com/auth/documents.readonly'],
  sheets: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/spreadsheets.readonly'],
  slides: ['https://www.googleapis.com/auth/presentations', 'https://www.googleapis.com/auth/presentations.readonly'],
});

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function runSecurity(spawn, args, { input, signal, maxBytes = 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let out = '';
    let err = '';
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      done(reject, makeError('CONTEXT_ABORTED'));
    };
    if (signal?.aborted) {
      try { child.kill('SIGKILL'); } catch {}
      done(reject, makeError('CONTEXT_ABORTED'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(reject, makeError('CONTEXT_KEYCHAIN_UNAVAILABLE'));
    }, OPERATION_TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.length > maxBytes) {
        try { child.kill('SIGKILL'); } catch {}
        done(reject, makeError('CONTEXT_KEYCHAIN_UNAVAILABLE'));
      }
    });
    child.stderr?.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    child.on('error', () => done(reject, makeError('CONTEXT_KEYCHAIN_UNAVAILABLE')));
    child.on('close', (code) => done(resolve, { code, stdout: out.trim(), stderr: err.trim() }));
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/**
 * Manage the per-vault AES-256 master key inside macOS Keychain via `/usr/bin/security` stdin (`-i`),
 * so master key bytes never appear in process arguments or config JSON.
 */
export function createMacOSGoogleMcpKeychain({ platform = process.platform, spawn = spawnProcess } = {}) {
  let cachedKey = null;
  const supported = platform === 'darwin';

  async function readKey(signal) {
    if (!supported) throw makeError('CONTEXT_KEYCHAIN_UNAVAILABLE');
    if (cachedKey) return cachedKey;
    const found = await runSecurity(spawn, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], { signal, maxBytes: 256 });
    if (found.code === 0 && /^[a-f0-9]{64}$/i.test(found.stdout)) {
      cachedKey = Buffer.from(found.stdout, 'hex');
      return cachedKey;
    }
    if (found.code !== 44 && found.code !== 0) throw makeError('CONTEXT_KEYCHAIN_UNAVAILABLE');
    const createdHex = randomBytes(32).toString('hex');
    const wrote = await runSecurity(spawn, ['-i'], {
      input: `add-generic-password -U -a ${KEYCHAIN_ACCOUNT} -s ${KEYCHAIN_SERVICE} -w ${createdHex}\n`,
      signal,
      maxBytes: 256,
    });
    if (wrote.code !== 0) throw makeError('CONTEXT_KEYCHAIN_UNAVAILABLE');
    cachedKey = Buffer.from(createdHex, 'hex');
    return cachedKey;
  }

  return {
    getOrCreateKey: ({ signal } = {}) => readKey(signal),
    clearCache: () => { cachedKey = null; },
  };
}

function encryptRefreshToken(key, refreshToken, metadata) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(metadata), 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    nonce: nonce.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: tag.toString('base64url'),
  };
}

function decryptRefreshToken(key, envelope, metadata) {
  if (!plain(envelope) || envelope.version !== 1) throw makeError('CONTEXT_AUTH_REQUIRED');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64url'));
    decipher.setAAD(Buffer.from(JSON.stringify(metadata), 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    const token = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    if (!token || CONTROL.test(token)) throw makeError('CONTEXT_AUTH_REQUIRED');
    return token;
  } catch {
    throw makeError('CONTEXT_AUTH_REQUIRED');
  }
}

function decodeEmailFromIdToken(idToken) {
  if (typeof idToken !== 'string' || !idToken.includes('.')) return '';
  try {
    const parts = idToken.split('.');
    if (parts.length < 2) return '';
    const json = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof json?.email === 'string' && json.email.includes('@') ? json.email.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

export function deriveGrantedServices(scopes = []) {
  const granted = new Set(Array.isArray(scopes) ? scopes : []);
  return GOOGLE_MCP_SERVICES.filter((service) => SERVICE_SCOPE_MAP[service].some((scope) => granted.has(scope)));
}

function parseEnvelope(raw) {
  if (!raw || typeof raw !== 'string') return { version: 1, accounts: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!plain(parsed) || parsed.version !== 1 || !Array.isArray(parsed.accounts)) {
      return { version: 1, accounts: [] };
    }
    const accounts = parsed.accounts
      .filter((item) => plain(item)
        && typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 128
        && typeof item.email === 'string' && item.email.includes('@') && !CONTROL.test(item.email)
        && Array.isArray(item.grantedServices)
        && Array.isArray(item.enabledServices)
        && plain(item.encryptedRefreshToken))
      .map((item) => ({
        id: item.id,
        email: item.email.trim().toLowerCase(),
        clientId: typeof item.clientId === 'string' ? item.clientId : '',
        protocol: 'google-workspace-mcp',
        grantedScopes: Array.isArray(item.grantedScopes) ? item.grantedScopes.filter((s) => typeof s === 'string') : [],
        grantedServices: item.grantedServices.filter((s) => GOOGLE_MCP_SERVICES.includes(s)),
        enabledServices: item.enabledServices.filter((s) => GOOGLE_MCP_SERVICES.includes(s) && item.grantedServices.includes(s)),
        authorizedAt: typeof item.authorizedAt === 'string' ? item.authorizedAt : new Date(0).toISOString(),
        encryptedRefreshToken: item.encryptedRefreshToken,
      }));
    return { version: 1, accounts };
  } catch {
    return { version: 1, accounts: [] };
  }
}

function publicAccountView(account) {
  return {
    id: account.id,
    email: account.email,
    protocol: account.protocol,
    grantedServices: [...account.grantedServices],
    enabledServices: [...account.enabledServices],
    grantedScopes: [...account.grantedScopes],
    authorizedAt: account.authorizedAt,
    services: GOOGLE_MCP_SERVICES.map((id) => ({
      id,
      label: GOOGLE_MCP_SERVICE_LABELS[id],
      granted: account.grantedServices.includes(id),
      enabled: account.enabledServices.includes(id),
    })),
  };
}

function htmlResponse(res, status, title, message) {
  const safeTitle = String(title).replace(/[<>&"]/g, '');
  const safeMsg = String(message).replace(/[<>&"]/g, '');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeTitle}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#faf8f5;color:#1d1b18;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}main{max-width:440px;background:#fff;border:1px solid #e6dfd5;border-radius:16px;padding:28px 30px;box-shadow:0 8px 24px rgba(0,0,0,.05)}h1{font-size:19px;margin:0 0 10px}p{font-size:14px;line-height:1.6;color:#575048;margin:0}</style></head><body><main><h1>${safeTitle}</h1><p>${safeMsg}</p></main></body></html>`);
}

/**
 * Multi-account Google Workspace MCP OAuth controller + Keychain-encrypted refresh-token vault.
 */
export function createGoogleWorkspaceAccounts({
  publisher,
  readConfig,
  saveRecord,
  onAccountsChange,
  keychain = createMacOSGoogleMcpKeychain(),
  fetch: fetchImpl = globalThis.fetch,
  clock = Date.now,
} = {}) {
  let closed = false;
  const flows = new Map();
  const accessCache = new Map();
  const refreshInflight = new Map();

  const readStore = () => {
    const cfg = readConfig?.() ?? {};
    const raw = typeof cfg[FIELD] === 'string' ? cfg[FIELD] : '';
    return { raw, data: parseEnvelope(raw) };
  };

  async function resolveKey(signal) {
    if (!keychain || typeof keychain.getOrCreateKey !== 'function') {
      throw makeError('CONTEXT_KEYCHAIN_UNAVAILABLE');
    }
    return keychain.getOrCreateKey({ signal });
  }

  async function exchangeToken(params, { client, signal }) {
    const body = new URLSearchParams({
      ...params,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    });
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal,
    });
    const text = await response.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (!response.ok || !plain(parsed) || typeof parsed.access_token !== 'string' || !parsed.access_token) {
      const oauthError = typeof parsed?.error === 'string' ? parsed.error : `http_${response.status}`;
      const err = makeError('CONTEXT_AUTH_REQUIRED', `Google OAuth token exchange failed (${oauthError})`);
      err.oauthError = oauthError;
      throw err;
    }
    const scopes = typeof parsed.scope === 'string'
      ? parsed.scope.split(/\s+/).filter(Boolean)
      : [];
    const expiresIn = Number(parsed.expires_in);
    const expiresAt = clock() + Math.min(Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600, 3600) * 1000;
    return {
      accessToken: parsed.access_token,
      refreshToken: typeof parsed.refresh_token === 'string' && parsed.refresh_token ? parsed.refresh_token : '',
      idToken: typeof parsed.id_token === 'string' ? parsed.id_token : '',
      scopes,
      expiresAt,
    };
  }

  async function fetchEmail(accessToken, idToken, signal) {
    const fromId = decodeEmailFromIdToken(idToken);
    if (fromId) return fromId;
    const response = await fetchImpl(USERINFO_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
      signal,
    });
    if (!response.ok) throw makeError('CONTEXT_AUTH_REQUIRED', '无法识别 Google 账号邮箱');
    const info = await response.json().catch(() => null);
    const email = typeof info?.email === 'string' ? info.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@') || CONTROL.test(email)) {
      throw makeError('CONTEXT_AUTH_REQUIRED', 'Google 账号未返回有效邮箱');
    }
    return email;
  }

  async function persistAccounts(accounts, expectedRaw, authorizeMutation) {
    if (typeof saveRecord !== 'function') throw makeError('CONTEXT_AUTH_REQUIRED', 'saveRecord missing');
    const serialized = JSON.stringify({ version: 1, accounts });
    await saveRecord(serialized, {
      expectedValue: expectedRaw,
      authorizeMutation: typeof authorizeMutation === 'function' ? authorizeMutation : async () => true,
    });
    return parseEnvelope(serialized);
  }

  function closeFlow(state) {
    const flow = flows.get(state);
    if (!flow) return;
    flows.delete(state);
    clearTimeout(flow.timer);
    try { flow.abort.abort(); } catch {}
    try { flow.server.close(); } catch {}
  }

  async function handleCallback(flow, req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      htmlResponse(res, 404, '无效回调地址', '请返回 DeepSeek Harness 重新发起连接。');
      return;
    }
    const errParam = url.searchParams.get('error');
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (errParam || !state || state !== flow.state || !code) {
      closeFlow(flow.state);
      htmlResponse(res, 400, 'Google 授权未完成', errParam ? `Google 返回：${errParam}。请返回 DeepSeek Harness 重试。` : '缺少授权参数，请返回 DeepSeek Harness 重试。');
      return;
    }

    flows.delete(flow.state);
    clearTimeout(flow.timer);
    try {
      const tokenOut = await exchangeToken({
        code,
        code_verifier: flow.verifier,
        redirect_uri: flow.redirectUri,
        grant_type: 'authorization_code',
      }, { client: flow.client, signal: flow.abort.signal });

      const email = await fetchEmail(tokenOut.accessToken, tokenOut.idToken, flow.abort.signal);
      const { raw: expectedRaw, data } = readStore();
      const existing = data.accounts.find((acc) => acc.email === email);
      const accountId = existing?.id ?? `gws_${createHash('sha256').update(email).digest('hex').slice(0, 16)}`;

      const grantedScopes = [...new Set(tokenOut.scopes.length ? tokenOut.scopes : existing?.grantedScopes ?? [])];
      const grantedServices = deriveGrantedServices(grantedScopes);
      if (!grantedServices.length) {
        htmlResponse(res, 400, '未授予可用权限', '请至少勾选 Gmail、日历或文档权限后再重试。');
        return;
      }

      const key = await resolveKey(flow.abort.signal);
      const aadMeta = { version: 1, kind: 'google-workspace-mcp-refresh', accountId, email, clientId: flow.client.clientId };
      let encryptedRefreshToken;
      if (tokenOut.refreshToken) {
        encryptedRefreshToken = encryptRefreshToken(key, tokenOut.refreshToken, aadMeta);
      } else if (existing?.encryptedRefreshToken) {
        encryptedRefreshToken = existing.encryptedRefreshToken;
      } else {
        throw makeError('CONTEXT_AUTH_REQUIRED', 'Google 未返回离线刷新令牌，请在授权页勾选完整权限并重试');
      }

      // Auto-enable all newly granted services on first connect or when new scopes are granted on re-auth.
      const enabledServices = existing
        ? GOOGLE_MCP_SERVICES.filter((srv) => grantedServices.includes(srv) && (existing.enabledServices.includes(srv) || !existing.grantedServices.includes(srv)))
        : [...grantedServices];

      const nextAccount = {
        id: accountId,
        email,
        clientId: flow.client.clientId,
        protocol: 'google-workspace-mcp',
        grantedScopes,
        grantedServices,
        enabledServices,
        authorizedAt: new Date(clock()).toISOString(),
        encryptedRefreshToken,
      };
      const nextAccounts = [...data.accounts.filter((acc) => acc.email !== email), nextAccount];
      await persistAccounts(nextAccounts, expectedRaw, flow.authorizeMutation);

      accessCache.set(accountId, {
        accessToken: tokenOut.accessToken,
        expiresAt: tokenOut.expiresAt,
      });

      await Promise.resolve(onAccountsChange?.(buildStatus())).catch(() => {});

      htmlResponse(res, 200, 'Google 账号已连接', `已成功连接 ${email}（Google Workspace MCP），可关闭此标签页并返回 DeepSeek Harness。`);
    } catch (e) {
      htmlResponse(res, 400, '保存授权失败', e?.message || '请返回 DeepSeek Harness 重新授权。');
    } finally {
      try { flow.server.close(); } catch {}
    }
  }

  function enabledAccountsFor(source) {
    const { data } = readStore();
    return data.accounts.filter((acc) => {
      if (source === 'drive') {
        const hasDriveFile = acc.grantedScopes.includes('https://www.googleapis.com/auth/drive.file');
        const anyDocEnabled = ['docs', 'sheets', 'slides'].some((s) => acc.enabledServices.includes(s));
        return hasDriveFile && anyDocEnabled;
      }
      return acc.enabledServices.includes(source);
    });
  }

  function resolveAccount(source, { accountId, email } = {}) {
    const candidates = enabledAccountsFor(source);
    if (!candidates.length) return null;
    if (accountId) return candidates.find((acc) => acc.id === accountId) ?? null;
    if (email) {
      const normalized = email.trim().toLowerCase();
      return candidates.find((acc) => acc.email === normalized) ?? null;
    }
    return candidates[0];
  }

  function buildStatus() {
    const accounts = readStore().data.accounts.map(publicAccountView);
    const client = readGoogleMcpPublisher(typeof publisher === 'function' ? publisher() : publisher);
    const enabledServices = [...new Set(accounts.flatMap((acc) => acc.enabledServices))];
    return {
      configured: accounts.length > 0,
      protocol: 'google-workspace-mcp',
      projectId: client.projectId,
      aiAgentEnabled: client.aiAgentEnabled === true,
      services: [...GOOGLE_MCP_SERVICES],
      serviceLabels: { ...GOOGLE_MCP_SERVICE_LABELS },
      enabledServices,
      accounts,
    };
  }

  return {
    listAccounts() {
      return readStore().data.accounts.map(publicAccountView);
    },

    listEnabledAccounts(source) {
      return enabledAccountsFor(source).map((acc) => ({
        id: acc.id,
        email: acc.email,
        grantedScopes: [...acc.grantedScopes],
        enabledServices: [...acc.enabledServices],
        authorizedAt: acc.authorizedAt,
      }));
    },

    status() {
      return buildStatus();
    },

    hasEnabledService(source) {
      return enabledAccountsFor(source).length > 0;
    },

    credentialState(source) {
      const enabled = enabledAccountsFor(source);
      if (!enabled.length) {
        return {
          configured: false,
          key: createHash('sha256').update(`unconfigured:${source}`).digest('hex'),
          accountId: '',
          email: '',
          accountCount: 0,
          protocol: 'google-workspace-mcp',
        };
      }
      const seed = `${enabled.map((a) => `${a.id}:${a.authorizedAt}`).sort().join(',')}:${source}`;
      return {
        configured: true,
        key: createHash('sha256').update(seed).digest('hex'),
        accountId: enabled[0].id,
        email: enabled[0].email,
        accountCount: enabled.length,
        protocol: 'google-workspace-mcp',
      };
    },

    async start({ loginHint = '', authorizeMutation, signal } = {}) {
      if (closed) throw makeError('CONTEXT_CLOSED', 'Google Workspace 控制器已关闭');
      if (signal?.aborted) throw makeError('CONTEXT_ABORTED');
      const client = readGoogleMcpPublisher(typeof publisher === 'function' ? publisher() : publisher);
      if (!client?.clientId) throw makeError('CONTEXT_AUTH_REQUIRED', '缺少 Google MCP Client ID');

      // Keep at most one active loopback auth session per desktop window so retry clicks don't leak sockets.
      for (const existingState of [...flows.keys()]) {
        closeFlow(existingState);
      }

      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const state = randomBytes(24).toString('base64url');
      const flow = {
        state,
        verifier,
        client,
        authorizeMutation: typeof authorizeMutation === 'function' ? authorizeMutation : async () => true,
        abort: new AbortController(),
        redirectUri: '',
        server: null,
        timer: null,
      };

      const server = createServer({ maxHeaderSize: 16384 }, (req, res) => {
        void handleCallback(flow, req, res).catch(() => {
          if (!res.headersSent) htmlResponse(res, 400, '授权失败', '请返回 DeepSeek Harness 重试。');
          else res.end();
        });
      });
      server.requestTimeout = 10_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 1000;
      flow.server = server;

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });

      const address = server.address();
      if (!address || typeof address.port !== 'number') {
        server.close();
        throw makeError('CONTEXT_AUTH_REQUIRED', '无法绑定本地 OAuth 回调端口');
      }
      flow.redirectUri = `http://127.0.0.1:${address.port}/callback`;
      flow.timer = setTimeout(() => closeFlow(state), FLOW_TTL_MS);
      flow.timer.unref?.();
      flows.set(state, flow);

      const authUrl = new URL(AUTH_URL);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', client.clientId);
      authUrl.searchParams.set('redirect_uri', flow.redirectUri);
      authUrl.searchParams.set('scope', GOOGLE_MCP_SCOPES.join(' '));
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('include_granted_scopes', 'true');
      authUrl.searchParams.set('prompt', 'consent select_account');
      if (typeof loginHint === 'string' && loginHint.trim() && !CONTROL.test(loginHint)) {
        authUrl.searchParams.set('login_hint', loginHint.trim());
      }

      return {
        status: 'started',
        protocol: 'google-workspace-mcp',
        url: authUrl.toString(),
        state,
        redirectUri: flow.redirectUri,
        expiresIn: Math.floor(FLOW_TTL_MS / 1000),
        expiresAt: new Date(clock() + FLOW_TTL_MS).toISOString(),
      };
    },

    async toggleService(accountId, service, enabled, { authorizeMutation } = {}) {
      if (closed) throw makeError('CONTEXT_CLOSED');
      if (!GOOGLE_MCP_SERVICES.includes(service) || typeof enabled !== 'boolean') {
        throw makeError('CONTEXT_ARGUMENTS_INVALID', '无效的 Google 服务名称');
      }
      const { raw: expectedRaw, data } = readStore();
      const target = data.accounts.find((acc) => acc.id === accountId);
      if (!target) throw makeError('CONTEXT_ARGUMENTS_INVALID', '未找到对应 Google 账号');
      if (enabled && !target.grantedServices.includes(service)) {
        throw makeError('CONTEXT_AUTH_REQUIRED', `该账号尚未授予 ${GOOGLE_MCP_SERVICE_LABELS[service]} 权限，请点击重新授权`);
      }
      const nextEnabled = enabled
        ? GOOGLE_MCP_SERVICES.filter((srv) => target.enabledServices.includes(srv) || srv === service)
        : target.enabledServices.filter((srv) => srv !== service);
      const nextAccounts = data.accounts.map((acc) => (acc.id === accountId
        ? { ...acc, enabledServices: nextEnabled }
        : acc));
      await persistAccounts(nextAccounts, expectedRaw, authorizeMutation);
      const nextStatus = buildStatus();
      await Promise.resolve(onAccountsChange?.(nextStatus)).catch(() => {});
      return nextStatus;
    },

    async disconnect(accountId, { authorizeMutation } = {}) {
      if (closed) throw makeError('CONTEXT_CLOSED');
      const { raw: expectedRaw, data } = readStore();
      const target = data.accounts.find((acc) => acc.id === accountId);
      if (!target) throw makeError('CONTEXT_ARGUMENTS_INVALID', '未找到对应 Google 账号');
      const nextAccounts = data.accounts.filter((acc) => acc.id !== accountId);
      accessCache.delete(accountId);
      await persistAccounts(nextAccounts, expectedRaw, authorizeMutation);
      const nextStatus = buildStatus();
      await Promise.resolve(onAccountsChange?.(nextStatus)).catch(() => {});
      return nextStatus;
    },

    async getToken(source, { accountId, email, signal, authorizeMutation } = {}) {
      if (closed) throw makeError('CONTEXT_CLOSED');
      if (signal?.aborted) throw makeError('CONTEXT_ABORTED');
      const account = resolveAccount(source, { accountId, email });
      if (!account) throw makeError('CONTEXT_AUTH_REQUIRED', '尚未启用该 Google 服务');

      const cached = accessCache.get(account.id);
      if (cached && cached.expiresAt - TOKEN_SKEW_MS > clock()) {
        return cached.accessToken;
      }

      if (refreshInflight.has(account.id)) {
        return refreshInflight.get(account.id);
      }

      const promise = (async () => {
        const key = await resolveKey(signal);
        const client = readGoogleMcpPublisher(typeof publisher === 'function' ? publisher() : publisher);
        const aadMeta = {
          version: 1,
          kind: 'google-workspace-mcp-refresh',
          accountId: account.id,
          email: account.email,
          clientId: account.clientId || client.clientId,
        };
        const refreshToken = decryptRefreshToken(key, account.encryptedRefreshToken, aadMeta);
        const refreshed = await exchangeToken({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }, { client, signal });

        accessCache.set(account.id, {
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
        });

        if (refreshed.refreshToken && refreshed.refreshToken !== refreshToken && typeof saveRecord === 'function') {
          const { raw: latestRaw, data: latestData } = readStore();
          const current = latestData.accounts.find((a) => a.id === account.id);
          if (current) {
            const updatedAcc = {
              ...current,
              encryptedRefreshToken: encryptRefreshToken(key, refreshed.refreshToken, aadMeta),
            };
            const nextAccounts = latestData.accounts.map((a) => (a.id === account.id ? updatedAcc : a));
            await persistAccounts(nextAccounts, latestRaw, authorizeMutation).catch(() => {});
          }
        }
        return refreshed.accessToken;
      })();

      refreshInflight.set(account.id, promise);
      try {
        return await promise;
      } finally {
        refreshInflight.delete(account.id);
      }
    },

    async close() {
      closed = true;
      for (const state of [...flows.keys()]) closeFlow(state);
      accessCache.clear();
      refreshInflight.clear();
      keychain?.clearCache?.();
    },
  };
}
