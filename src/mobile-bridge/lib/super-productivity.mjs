import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

export const DEFAULT_SUPER_PRODUCTIVITY_URL = 'http://127.0.0.1:3876';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function maskToken(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${s.slice(0, 3)}••••${s.slice(-3)}`;
}

export function normalizeSuperProductivityBaseUrl(raw, { allowNonLoopback = false } = {}) {
  const input = String(raw || DEFAULT_SUPER_PRODUCTIVITY_URL).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error('Super Productivity 接口地址格式无效（例如 http://127.0.0.1:3876）');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('仅支持 http:// 或 https:// 地址');
  }
  if (parsed.username || parsed.password) {
    throw new Error('接口地址禁止内嵌用户名或密码');
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowNonLoopback && !LOOPBACK_HOSTS.has(host)) {
    throw new Error('Super Productivity 本地 REST API 仅允许连接本机环回地址（127.0.0.1 / localhost）');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function directRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 4500 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null && body !== undefined
      ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
      : null;
    const reqHeaders = {
      Accept: 'application/json',
      ...headers,
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
    };
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, rawText, json });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`请求超时（${timeoutMs}ms）`));
    });
    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

export function readSuperProductivityConfigSync(stateDir) {
  const filePath = path.join(stateDir, 'super-productivity.json');
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return {
      enabled: parsed.enabled !== false,
      baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
        ? parsed.baseUrl.trim()
        : DEFAULT_SUPER_PRODUCTIVITY_URL,
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return null;
  }
}

export function createSuperProductivityClient({
  stateDir,
  allowNonLoopback = false,
  requestImpl = directRequest,
  env = process.env,
} = {}) {
  const configPath = path.join(stateDir, 'super-productivity.json');

  function resolveConfig() {
    const disk = readSuperProductivityConfigSync(stateDir);
    const envUrl = String(env?.DOT_SUPER_PRODUCTIVITY_URL || '').trim();
    const envToken = String(env?.DOT_SUPER_PRODUCTIVITY_TOKEN || env?.SP_REST_TOKEN || '').trim();
    const configured = Boolean(disk || envUrl || envToken);
    const baseUrl = normalizeSuperProductivityBaseUrl(
      disk?.baseUrl || envUrl || DEFAULT_SUPER_PRODUCTIVITY_URL,
      { allowNonLoopback },
    );
    const token = disk ? disk.token : envToken;
    const enabled = disk ? disk.enabled !== false : configured;
    return {
      configured,
      enabled,
      baseUrl,
      token,
      hasToken: Boolean(token),
      tokenPreview: maskToken(token),
      updatedAt: disk?.updatedAt || null,
    };
  }

  function saveConfig({ baseUrl, token, enabled, clear = false } = {}) {
    if (clear) {
      try {
        if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      } catch {}
      return getPublicConfig();
    }
    const existing = readSuperProductivityConfigSync(stateDir);
    const nextUrl = normalizeSuperProductivityBaseUrl(
      baseUrl ?? existing?.baseUrl ?? DEFAULT_SUPER_PRODUCTIVITY_URL,
      { allowNonLoopback },
    );
    const nextToken = token !== undefined
      ? String(token || '').trim()
      : (existing?.token || '');
    const nextEnabled = typeof enabled === 'boolean'
      ? enabled
      : (existing ? existing.enabled !== false : true);
    const payload = {
      enabled: nextEnabled,
      baseUrl: nextUrl,
      token: nextToken,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, configPath);
    try { fs.chmodSync(configPath, 0o600); } catch {}
    return getPublicConfig();
  }

  function getPublicConfig() {
    const cfg = resolveConfig();
    return {
      configured: cfg.configured,
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      hasToken: cfg.hasToken,
      tokenPreview: cfg.tokenPreview,
      updatedAt: cfg.updatedAt,
    };
  }

  async function callApi(method, routePath, { body = null, requireAuth = true, timeoutMs = 4500 } = {}) {
    const cfg = resolveConfig();
    const headers = {};
    if (requireAuth && cfg.token) {
      headers.Authorization = `Bearer ${cfg.token}`;
    }
    let res;
    try {
      res = await requestImpl(`${cfg.baseUrl}${routePath}`, { method, headers, body, timeoutMs });
    } catch (err) {
      return {
        ok: false,
        reachable: false,
        code: 'SP_UNREACHABLE',
        error: `无法连接 Super Productivity（${cfg.baseUrl}）：请确认桌面端已启动且已在 Settings → Misc 开启 Local REST API（${err?.message || '连接失败'}）`,
      };
    }
    if (res.status === 401) {
      return {
        ok: false,
        reachable: true,
        authRequired: true,
        code: 'SP_UNAUTHORIZED',
        error: 'Super Productivity 返回 401：请在 Settings → Misc → Access Token 复制令牌并填入连接配置',
      };
    }
    if (res.status < 200 || res.status >= 300) {
      const apiMsg = res.json?.error?.message || res.json?.message || res.rawText?.slice(0, 200) || `HTTP ${res.status}`;
      return {
        ok: false,
        reachable: true,
        status: res.status,
        code: res.json?.error?.code || 'SP_API_ERROR',
        error: `Super Productivity 接口返回错误（${res.status}）：${apiMsg}`,
      };
    }
    const envelope = res.json;
    if (envelope && typeof envelope === 'object' && Object.hasOwn(envelope, 'ok')) {
      if (envelope.ok === false) {
        return {
          ok: false,
          reachable: true,
          code: envelope.error?.code || 'SP_API_ERROR',
          error: envelope.error?.message || 'Super Productivity 操作未成功',
        };
      }
      return { ok: true, reachable: true, data: envelope.data };
    }
    return { ok: true, reachable: true, data: envelope ?? res.rawText };
  }

  async function health() {
    const res = await callApi('GET', '/health', { requireAuth: false, timeoutMs: 2500 });
    if (!res.ok) return { ...res, config: getPublicConfig() };
    const rendererReady = res.data?.rendererReady !== false;
    return {
      ok: true,
      reachable: true,
      server: res.data?.server || 'up',
      rendererReady,
      config: getPublicConfig(),
    };
  }

  async function listTasks({ query = '', projectId = '', tagId = '', includeDone = false, source = 'active' } = {}) {
    const params = new URLSearchParams();
    if (query) params.set('query', String(query).trim());
    if (projectId) params.set('projectId', String(projectId).trim());
    if (tagId) params.set('tagId', String(tagId).trim());
    if (includeDone) params.set('includeDone', 'true');
    if (source && source !== 'active') params.set('source', String(source).trim());
    const qs = params.toString();
    const res = await callApi('GET', `/tasks${qs ? `?${qs}` : ''}`);
    if (!res.ok) return res;
    const raw = Array.isArray(res.data) ? res.data : (Array.isArray(res.data?.tasks) ? res.data.tasks : []);
    return { ok: true, count: raw.length, tasks: raw };
  }

  async function getCurrentTask() {
    return callApi('GET', '/current-task');
  }

  async function listProjects() {
    const res = await callApi('GET', '/projects');
    if (!res.ok) return res;
    const raw = Array.isArray(res.data) ? res.data : [];
    return { ok: true, count: raw.length, projects: raw };
  }

  async function listTags() {
    const res = await callApi('GET', '/tags');
    if (!res.ok) return res;
    const raw = Array.isArray(res.data) ? res.data : [];
    return { ok: true, count: raw.length, tags: raw };
  }

  async function createTask({ title, notes, projectId, tagIds, dueDay, timeEstimate, parentId, isIgnoreShortSyntax = true } = {}) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return { ok: false, error: '请提供任务标题' };
    const body = {
      title: cleanTitle,
      isIgnoreShortSyntax: Boolean(isIgnoreShortSyntax),
      ...(notes ? { notes: String(notes) } : {}),
      ...(parentId ? { parentId: String(parentId).trim() } : {
        ...(projectId ? { projectId: String(projectId).trim() } : {}),
        ...(Array.isArray(tagIds) && tagIds.length > 0 ? { tagIds } : {}),
      }),
      ...(dueDay ? { dueDay: String(dueDay).trim() } : {}),
      ...(Number.isFinite(Number(timeEstimate)) && Number(timeEstimate) > 0 ? { timeEstimate: Number(timeEstimate) } : {}),
    };
    return callApi('POST', '/tasks', { body });
  }

  async function updateTask(taskId, updates = {}) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, error: '请提供任务 ID' };
    return callApi('PATCH', `/tasks/${encodeURIComponent(id)}`, { body: updates });
  }

  async function startTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, error: '请提供任务 ID' };
    return callApi('POST', `/tasks/${encodeURIComponent(id)}/start`);
  }

  async function archiveTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, error: '请提供任务 ID' };
    return callApi('POST', `/tasks/${encodeURIComponent(id)}/archive`);
  }

  async function restoreTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, error: '请提供任务 ID' };
    return callApi('POST', `/tasks/${encodeURIComponent(id)}/restore`);
  }

  async function deleteTask(taskId) {
    const id = String(taskId || '').trim();
    if (!id) return { ok: false, error: '请提供任务 ID' };
    return callApi('DELETE', `/tasks/${encodeURIComponent(id)}`);
  }

  async function executeApprovedWrite(payload = {}) {
    const op = String(payload.operation || '').trim();
    if (op === 'archive') {
      const res = await archiveTask(payload.taskId);
      return res.ok
        ? { ok: true, receiptText: `已归档 Super Productivity 任务「${payload.taskTitle || payload.taskId}」`, data: res.data }
        : { ok: false, error: res.error };
    }
    if (op === 'delete') {
      const res = await deleteTask(payload.taskId);
      return res.ok
        ? { ok: true, receiptText: `已删除 Super Productivity 任务「${payload.taskTitle || payload.taskId}」`, data: res.data }
        : { ok: false, error: res.error };
    }
    if (op === 'update') {
      const res = await updateTask(payload.taskId, payload.updates || {});
      return res.ok
        ? { ok: true, receiptText: `已更新 Super Productivity 任务「${payload.taskTitle || payload.taskId}」`, data: res.data }
        : { ok: false, error: res.error };
    }
    return { ok: false, error: `未知 Super Productivity 写操作：${op}` };
  }

  return {
    configPath,
    getPublicConfig,
    saveConfig,
    health,
    listTasks,
    getCurrentTask,
    listProjects,
    listTags,
    createTask,
    updateTask,
    startTask,
    archiveTask,
    restoreTask,
    deleteTask,
    executeApprovedWrite,
  };
}
