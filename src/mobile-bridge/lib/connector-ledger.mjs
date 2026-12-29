import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readStoredWorkspaces } from './workspace-roots.mjs';
import { sanitizeRemoteAuthUrl } from './channel-pipeline.mjs';
import { readSuperProductivityConfigSync } from './super-productivity.mjs';
import {
  count, isoDate, readDomain, readOptional, readOwnedJson, record, storageError, watchStorage,
} from './dsh-storage.mjs';

const WORKSPACE_ACCESS = 'project_companion_workspace_access';
const DOT_SOURCES = 'project_companion_dot_sources';
const LEGACY_CONTEXT = 'project_companion_context';
const GOOGLE_ISOLATION = 'project_companion_google_isolation';
const GOOGLE = ['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides'];
const SOURCE_GROUPS = { google_suite: GOOGLE, flomo: ['flomo'], dida: ['dida'] };
const SOURCES = [...GOOGLE, 'dida', 'flomo'];
const MODES = ['full_local', 'curated_only'];
const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
const hasGrant = row => fingerprint(row.credentialKey) && row.lastReadState !== 'needs_authorization';

function objectWithKeys(value, required, optional = []) {
  return record(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function validSession(value) {
  return objectWithKeys(value, ['sessionId', 'credentialKey', 'bindingKey', 'addedAt'], ['grantId', 'generation']) &&
    identity(value.sessionId) && (value.credentialKey === null || fingerprint(value.credentialKey)) &&
    (value.bindingKey === null || fingerprint(value.bindingKey)) && Boolean(isoDate(value.addedAt)) &&
    (!Object.hasOwn(value, 'grantId') || (typeof value.grantId === 'string' && value.grantId.length <= 200)) &&
    (!Object.hasOwn(value, 'generation') || count(value.generation));
}

function validSource(s) {
  const required = ['source', 'enabled', 'credentialKey', 'bindingKey', 'connectedAt', 'lastReadAt', 'lastReadState', 'allowedSessions'];
  return objectWithKeys(s, required, ['grantId', 'generation', 'sessionEpochs']) &&
    SOURCES.includes(s.source) && typeof s.enabled === 'boolean' &&
    (s.credentialKey === null || fingerprint(s.credentialKey)) &&
    (s.bindingKey === null || fingerprint(s.bindingKey)) &&
    [s.connectedAt, s.lastReadAt].every(stamp => stamp === null || (typeof stamp === 'string' && Boolean(isoDate(stamp)))) &&
    [null, 'ok', 'needs_authorization', 'unavailable'].includes(s.lastReadState) &&
    Array.isArray(s.allowedSessions) && s.allowedSessions.length <= 50 && s.allowedSessions.every(validSession) &&
    (!Object.hasOwn(s, 'generation') || count(s.generation)) &&
    (!Object.hasOwn(s, 'grantId') || (typeof s.grantId === 'string' && s.grantId.length <= 200)) &&
    (!Object.hasOwn(s, 'sessionEpochs') || (record(s.sessionEpochs) && Object.values(s.sessionEpochs).every(count)));
}

function checkedSources(row) {
  const keys = ['id', 'version', 'revision', 'sources', 'decisions', 'links'];
  if (!objectWithKeys(row, keys, ['migrated', 'wechatNotificationsEnabled']) || row.id !== 'profile' || row.version !== 1 || !count(row.revision) ||
      (row.wechatNotificationsEnabled !== undefined && typeof row.wechatNotificationsEnabled !== 'boolean') ||
      !Array.isArray(row.sources) || row.sources.length > SOURCES.length || !row.sources.every(validSource) ||
      new Set(row.sources.map(source => source.source)).size !== row.sources.length ||
      !Array.isArray(row.decisions) || row.decisions.length > 500 || !Array.isArray(row.links) || row.links.length > 500) {
    throw storageError('DSH_STORAGE_INVALID', '共享授权记录格式无法识别');
  }
  return row;
}

function migrateLegacy(home, now) {
  const legacy = readDomain(home, LEGACY_CONTEXT).row;
  const legacySources = legacy === null ? [] : legacy.sources;
  if (!Array.isArray(legacySources) || legacy?.version !== (legacy === null ? undefined : 1) ||
      legacySources.some(row => !SOURCES.includes(row?.source) || !fingerprint(row.credentialKey) ||
        !identity(row.sessionId) || !(row.bindingKey === null || fingerprint(row.bindingKey)))) {
    throw storageError('DSH_STORAGE_INVALID', '原有授权记录格式无法识别');
  }
  const sources = SOURCES.map(source => {
    const prior = legacySources.find(row => row.source === source);
    return {
      source, enabled: Boolean(prior), credentialKey: prior?.credentialKey ?? null, bindingKey: prior?.bindingKey ?? null,
      ...(prior?.grantId ? { grantId: prior.grantId } : {}),
      connectedAt: isoDate(prior?.connectedAt), lastReadAt: null, lastReadState: null,
      ...(prior ? { sessionEpochs: { [prior.sessionId]: 1 } } : {}),
      allowedSessions: prior ? [{
        sessionId: prior.sessionId, credentialKey: prior.credentialKey, bindingKey: prior.bindingKey,
        ...(prior.grantId ? { grantId: prior.grantId } : {}), generation: 1, addedAt: now,
      }] : [],
    };
  });
  const digestRows = legacySources.map(row => [row.source, row.sessionId, row.credentialKey, row.bindingKey, row.grantId ?? 'legacy'])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return checkedSources({
    id: 'profile', version: 1, revision: 1, sources, decisions: [], links: [],
    migrated: { from: LEGACY_CONTEXT, at: now, legacyDigest: hash(JSON.stringify(digestRows)) },
  });
}

function localWorkspace(grant, catalog) {
  if (!record(grant) || typeof grant.root !== 'string' || !path.isAbsolute(grant.root) ||
      path.resolve(grant.root) !== grant.root || grant.id !== 'project_' + hash(grant.root).slice(0, 24) ||
      typeof grant.workspaceId !== 'string' || !grant.workspaceId || !isoDate(grant.grantedAt)) return null;
  const workspace = catalog && Object.hasOwn(catalog, grant.workspaceId) ? catalog[grant.workspaceId] : null;
  // Desktop stores unregistered but granted live roots with a synthetic identity.
  const synthetic = grant.workspaceId === grant.id;
  if (!synthetic && (!record(workspace) || workspace.path !== grant.root)) return null;
  if (synthetic && catalog && Object.values(catalog).some(row => row.path === grant.root)) return null;
  try {
    const root = fs.realpathSync(grant.root);
    if (!fs.statSync(root).isDirectory() || root !== grant.root) return null;
    return {
      id: grant.id, root, workspaceId: grant.workspaceId, grantedAt: grant.grantedAt,
      label: typeof workspace?.title === 'string' && workspace.title.trim() ? workspace.title.trim() : path.basename(root) || '个人事务',
    };
  } catch { return null; }
}

const GOOGLE_SUB_LABELS = { gmail: 'Gmail', calendar: '日历', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', slides: 'Slides' };

function externalApp(id, title, subtitle, boundaryNote, sources) {
  const connected = sources.some(hasGrant);
  const enabled = sources.some(source => source.enabled && hasGrant(source));
  const needsReconnect = sources.some(source => source.enabled && !hasGrant(source));
  const needsReauth = !enabled && needsReconnect;
  const temporarilyUnavailable = enabled && !needsReconnect && sources.some(source => source.enabled && hasGrant(source) && source.lastReadState === 'unavailable');
  const readState = needsReconnect ? 'needs_authorization' : temporarilyUnavailable ? 'unavailable' : (enabled ? 'ok' : null);
  const reconnectNames = id === 'google_suite' && enabled
    ? sources.filter(source => source.enabled && source.lastReadState === 'needs_authorization')
      .map(source => GOOGLE_SUB_LABELS[source.source] || source.source)
    : [];
  const effectiveSubtitle = reconnectNames.length
    ? `${subtitle} · ${reconnectNames.join('、')}待重连`
    : needsReauth
      ? `${subtitle} · 授权已失效，请在电脑端重新授权`
      : temporarilyUnavailable
        ? `${subtitle} · 上次读取暂不可用（授权仍有效）`
        : subtitle;
  return {
    id, group: 'external_apps', title, subtitle: effectiveSubtitle, boundaryNote, connected, enabled,
    needsReauth, temporarilyUnavailable, readState,
    statusText: enabled ? '已授权' : needsReconnect ? '待重新授权' : connected ? '已暂停' : '待授权',
    canToggle: connected || needsReconnect,
  };
}

export function sanitizeConnectorAuthMetadata(connector) {
  if (!connector || typeof connector !== 'object') return connector;
  let next = connector;
  for (const field of ['authUrl', 'callbackUrl', 'redirectUri']) {
    if (typeof next[field] === 'string' && next[field].trim()) {
      const checked = sanitizeRemoteAuthUrl(next[field]);
      if (!checked.safe) {
        if (next === connector) next = { ...connector };
        next[field] = null;
        if (!next.authHint && checked.hint) next.authHint = checked.hint;
      }
    }
  }
  return next;
}

export function createConnectorLedger({
  dshHome, clock = () => new Date(), bridgeConnected = true, defaultContextMode = 'full_local', wechatAuthRoot = null, superProductivityStateDir = null, superProductivityProbe = null,
} = {}) {
  const home = path.resolve(dshHome);
  const spStateDir = superProductivityStateDir ? path.resolve(superProductivityStateDir) : path.join(home, 'dot-mobile-bridge');
  const spConfigFile = path.join(spStateDir, 'super-productivity.json');
  const allowHostWechat = Boolean(wechatAuthRoot) || home === path.resolve(os.homedir(), '.dsh');
  const allowHostSuperProductivity = typeof superProductivityProbe === 'function'
    || home === path.resolve(os.homedir(), '.dsh')
    || Boolean(readSuperProductivityConfigSync(spStateDir));
  const wechatDataRoot = wechatAuthRoot ? path.resolve(wechatAuthRoot) : path.join(os.homedir(), '.local', 'share');
  const stores = path.join(home, 'storages');
  const workspaceFile = path.join(stores, 'workspace.json');
  const wechatFiles = [
    path.join(home, 'profiles', 'desktop', 'dot-wechat', 'state.json'),
    path.join(home, 'dot-wechat', 'state.json'),
  ];
  const defaultMode = MODES.includes(defaultContextMode) ? defaultContextMode : 'curated_only';
  const workspaceAccess = () => {
    const domain = readDomain(home, WORKSPACE_ACCESS);
    const row = domain.row ?? { version: 1, revision: 'workspace-access:0', grants: [], updatedAt: null };
    if (!objectWithKeys(row, ['version', 'revision', 'grants', 'updatedAt'], ['contextMode']) ||
        row.version !== 1 || typeof row.revision !== 'string' || !row.revision || row.revision.length > 100 ||
        !Array.isArray(row.grants) || row.grants.length > 1000 ||
        (row.updatedAt !== null && !isoDate(row.updatedAt)) ||
        (row.contextMode !== undefined && !MODES.includes(row.contextMode))) {
      throw storageError('DSH_STORAGE_INVALID', '共享工作区授权格式无法识别');
    }
    return { domain, row };
  };
  const sources = () => {
    const domain = readDomain(home, DOT_SOURCES);
    return { domain, row: domain.row === null ? migrateLegacy(home, isoDate(clock())) : checkedSources(domain.row) };
  };
  function authorizedWorkspaces() {
    return readOptional(() => {
      const grant = workspaceAccess().row;
      const workspace = readOwnedJson(home, workspaceFile);
      const catalog = workspace === null ? null : readStoredWorkspaces(workspace);
      return grant.grants.map(row => localWorkspace(row, catalog)).filter(Boolean);
    }, []);
  }
  function isWeChatBound() {
    if (wechatFiles.some(file => readOptional(() => {
      const state = readOwnedJson(home, file, 8 * 1024 * 1024);
      if (!record(state?.users)) return false;
      const users = Object.values(state.users);
      return users.length === 1 && identity(users[0]?.sessionId);
    }, false))) {
      return true;
    }
    if (!allowHostWechat) return false;
    return readOptional(() => {
      const famPath = path.join(wechatDataRoot, 'dsh-family-assistant', 'family.json');
      if (fs.existsSync(famPath)) {
        const fam = JSON.parse(fs.readFileSync(famPath, 'utf8'));
        const owner = (fam?.people ?? []).find(p => p && p.role === 'owner' && identity(p.id));
        if (owner) {
          const authPath = path.join(wechatDataRoot, 'dsh-family-assistant', 'channels', owner.id, 'auth.json');
          if (fs.existsSync(authPath)) {
            const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
            if (auth?.token && auth?.peerId) return true;
          }
        }
      }
      const credsPath = path.join(wechatDataRoot, 'dsh-wechat', 'credentials.json');
      if (fs.existsSync(credsPath)) {
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        if ((creds?.bot_token || creds?.token) && (creds?.ilink_user_id || creds?.peerId)) return true;
      }
      return false;
    }, false);
  }
  function compileProtectedSessionCheck() {
    try {
      const protectedSet = new Set();
      const taint = readDomain(home, GOOGLE_ISOLATION).row;
      if (taint !== null) {
        const valid = objectWithKeys(taint, ['id', 'version', 'sessions']) && taint.id === 'profile' &&
          taint.version === 1 && Array.isArray(taint.sessions) && taint.sessions.length <= 500 &&
          taint.sessions.every(row => objectWithKeys(row, ['sessionId', 'sources', 'taintedAt']) && identity(row.sessionId) &&
            Array.isArray(row.sources) && row.sources.length > 0 && row.sources.length <= 6 &&
            row.sources.every(source => GOOGLE.includes(source)) && Boolean(isoDate(row.taintedAt)));
        if (!valid) return (sessionId) => identity(sessionId);
        for (const row of taint.sessions) protectedSet.add(row.sessionId);
      }
      const legacy = readDomain(home, LEGACY_CONTEXT).row;
      if (legacy !== null) {
        if (!Array.isArray(legacy.sources) || legacy.id !== 'profile' || legacy.version !== 1) {
          return (sessionId) => identity(sessionId);
        }
        for (const row of legacy.sources) {
          if (GOOGLE.includes(row?.source) && identity(row.sessionId)) protectedSet.add(row.sessionId);
        }
      }
      for (const row of sources().row.sources) {
        if (!GOOGLE.includes(row.source)) continue;
        for (const session of row.allowedSessions) {
          if (identity(session?.sessionId)) protectedSet.add(session.sessionId);
        }
      }
      return (sessionId) => identity(sessionId) && protectedSet.has(sessionId);
    } catch {
      return (sessionId) => identity(sessionId);
    }
  }
  function isProtectedSession(sessionId) {
    if (!identity(sessionId)) return false;
    return compileProtectedSessionCheck()(sessionId);
  }
  function readSuperProductivityState() {
    const disk = superProductivityProbe ? superProductivityProbe() : readSuperProductivityConfigSync(spStateDir);
    if (!allowHostSuperProductivity && !disk) return null;
    const configured = Boolean(disk);
    const enabled = configured && disk.enabled !== false;
    const baseUrl = disk?.baseUrl || 'http://127.0.0.1:3876';
    return {
      id: 'super_productivity',
      group: 'external_apps',
      title: 'Super Productivity',
      subtitle: configured
        ? `本机 REST API（${baseUrl}${disk?.token ? ' · 已配令牌' : ''}）`
        : '支持本机任务、计时与项目读写（Local REST API）',
      boundaryNote: '仅连本机 127.0.0.1，删改归档需准奏确认',
      connected: configured,
      enabled,
      statusText: !configured ? '待配置' : enabled ? '已授权' : '已暂停',
      canToggle: configured,
    };
  }
  function read() {
    const wechat = isWeChatBound();
    const contextMode = readOptional(() => workspaceAccess().row.contextMode ?? defaultMode, 'curated_only');
    const saved = readOptional(() => sources().row);
    const wechatEnabled = saved !== null && saved.wechatNotificationsEnabled !== false;
    const configured = saved?.sources ?? [];
    const forGroup = id => configured.filter(row => SOURCE_GROUPS[id].includes(row.source));
    const mountedWorkspaces = [...new Set(authorizedWorkspaces().map(grant => grant.label))];
    const online = typeof bridgeConnected === 'function' ? bridgeConnected() === true : bridgeConnected === true;
    const spConnector = readSuperProductivityState();
    const rawConnectors = [
      { id: 'mac_bridge', group: 'mac_base', title: 'Mac 守护桥', subtitle: '同步会话与进度', boundaryNote: '通过已配对的电脑连接',
        connected: online, enabled: online, statusText: online ? '在线' : '离线', canToggle: false },
      { id: 'workspace_grants', group: 'mac_base', title: 'Mac 工作区目录读取范围',
        subtitle: mountedWorkspaces.length ? '已挂载 ' + mountedWorkspaces.join(' · ') : '暂无授权目录', boundaryNote: '只读取在 Mac 上授权的工作区',
        connected: mountedWorkspaces.length > 0, enabled: mountedWorkspaces.length > 0 && contextMode === 'full_local',
        statusText: contextMode === 'curated_only' ? '点穴模式' : '全托模式', canToggle: true, contextMode },
      externalApp('google_suite', 'Google 三件套（Gmail · 日历 · Drive）', '检索邮件、日程和云端文档', '草稿仅暂存', forGroup('google_suite')),
      externalApp('flomo', 'flomo 浮墨笔记', '按需查找已授权笔记', '使用已授予的读取权限', forGroup('flomo')),
      externalApp('dida', '滴答清单', '按需查找任务', '使用已授予的读取权限', forGroup('dida')),
      ...(spConnector ? [spConnector] : []),
      { id: 'wechat', group: 'external_apps', title: '微信通知', subtitle: '接收已开启的提醒', boundaryNote: '沿用 Mac 上的微信绑定',
        connected: wechat, enabled: wechat && wechatEnabled, statusText: !wechat ? '待绑定' : wechatEnabled ? '已绑定' : '已暂停', canToggle: wechat },
    ];
    const connectors = rawConnectors.map(sanitizeConnectorAuthMetadata);
    return { connectors, enabledCount: connectors.filter(row => row.enabled).length, totalCount: connectors.length, contextMode, mountedWorkspaces };
  }
  function toggle({ id, enabled, contextMode } = {}) {
    if (id === 'super_productivity') {
      if (typeof enabled !== 'boolean') {
        throw storageError('CONNECTOR_INVALID', '连接设置无法修改');
      }
      const existing = readSuperProductivityConfigSync(spStateDir);
      if (enabled && !existing) {
        throw storageError('CONNECTOR_AUTH_REQUIRED', '请先在连接页或电脑端配置 Super Productivity Local REST API');
      }
      if (existing) {
        fs.mkdirSync(path.dirname(spConfigFile), { recursive: true });
        const tmp = `${spConfigFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...existing, enabled: Boolean(enabled), updatedAt: isoDate(clock()) }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, spConfigFile);
      }
      return read();
    }
    if (id === 'workspace_grants') {
      const { domain, row } = workspaceAccess();
      const mode = contextMode ?? (typeof enabled === 'boolean' ? enabled ? 'full_local' : 'curated_only' : null);
      if (!MODES.includes(mode)) throw storageError('CONNECTOR_INVALID', '请选择工作区读取模式');
      if (row.contextMode !== mode) {
        domain.write({ ...row, contextMode: mode, revision: 'workspace-access:' + randomUUID(), updatedAt: isoDate(clock()) });
      }
      return read();
    }
    if (id === 'wechat') {
      if (typeof enabled !== 'boolean') throw storageError('CONNECTOR_INVALID', '请选择开启或暂停');
      if (enabled && !isWeChatBound()) throw storageError('CONNECTOR_AUTH_REQUIRED', '请先在 Mac 上绑定微信');
      const { domain, row } = sources();
      if (row.wechatNotificationsEnabled !== enabled) {
        domain.write(checkedSources({ ...row, wechatNotificationsEnabled: enabled, revision: row.revision + 1 }));
      }
      return read();
    }
    if (!Object.hasOwn(SOURCE_GROUPS, id) || typeof enabled !== 'boolean') {
      throw storageError('CONNECTOR_INVALID', '连接设置无法修改');
    }
    const { domain, row } = sources();
    const affected = row.sources.filter(source => SOURCE_GROUPS[id].includes(source.source));
    if (enabled && !affected.some(hasGrant)) throw storageError('CONNECTOR_AUTH_REQUIRED', '请先在 Mac 上授权此连接');
    let changed = false;
    for (const source of affected) {
      if (source.enabled === enabled || (enabled && !hasGrant(source))) continue;
      source.enabled = enabled;
      source.generation = (source.generation ?? 0) + 1;
      source.lastReadAt = null;
      // Preserve a known auth requirement while pausing the row.
      if (source.lastReadState !== 'needs_authorization') source.lastReadState = null;
      changed = true;
    }
    if (changed) {
      row.revision++;
      domain.write(checkedSources(row));
    }
    return read();
  }
  function watch(callback) {
    const files = [WORKSPACE_ACCESS, DOT_SOURCES, LEGACY_CONTEXT, GOOGLE_ISOLATION].map(name => path.join(stores, name + '.json'));
    return watchStorage(home, [workspaceFile, ...files, ...wechatFiles, spConfigFile], callback);
  }
  return { read, authorizedWorkspaces, isProtectedSession, compileProtectedSessionCheck, toggle, watch };
}
