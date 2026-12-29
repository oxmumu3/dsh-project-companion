import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { compactHistoryEvents } from './compact-history.mjs';
import {
  count, isoDate, publishPrivateFile, readDomain, readOptional, readOwnedFile, readOwnedJson, record,
  storageError, watchStorage, within,
} from './dsh-storage.mjs';
import { isStage4Memory } from './living-memory.mjs';

const LEDGER = 'project_companion_sessions';
const PROFILE = 'project_companion_personal_profile';
const PROACTIVE = 'project_companion_proactive';
const SIDECAR = 'dot-v10.json';
const STATES = ['doing', 'needs_you', 'done', 'stuck', 'handled', 'snoozed'];
const TODO_STATES = ['pending', 'in_progress', 'completed'];
const NOTE_CATEGORIES = ['note', 'travel', 'preference', 'context', 'habit', 'schedule', 'idea', 'boundary'];
const MEMORY_SOURCES = ['chat', 'workspace', 'flomo', 'manual'];
const SESSION_ORIGINS = ['user', 'proactive_prebake', 'adopted_prebake'];
const STAGE4_PROFILE_FIELDS = ['stage4Memory', 'proactiveSettings'];
const stringWithin = (value, max) => typeof value === 'string' && value.length <= max;
const validId = value => stringWithin(value, 200) && value.length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const changedScope = Symbol('session changed directory or execution host');
const excludedSession = header => header[changedScope] || header.origin === 'subagent' || header.origin === 'side';
const familySession = id => /^family[_-]/.test(id);
const butlerSession = id => typeof id === 'string' && id.startsWith('dot-butler-');
const hiddenInternalSession = id => familySession(id) || butlerSession(id);
const timestamp = value => typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && Boolean(isoDate(value));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const emptyLedger = () => ({ id: 'profile', version: 1, revision: 0, sessions: [], projects: [] });
const emptyProfile = () => ({ id: 'profile', revision: 0, traits: [], notes: [], updatedAt: null });
const invalidLedger = () => storageError('DSH_STORAGE_INVALID', '共享会话账本格式无法识别');

function shape(value, required, optional = []) {
  return record(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function ledgerSession(row) {
  const keys = ['sessionId', 'root', 'projectLabel', 'title', 'state', 'what', 'lastAssistant', 'turnAssistant',
    'needs', 'startedAt', 'lastEventAt', 'revision', 'seenRevision', 'pushedRevision', 'snoozeUntil'];
  return shape(row, keys, ['artifact', 'archivedFrom']) && validId(row.sessionId) && stringWithin(row.root, 4096) &&
    stringWithin(row.projectLabel, 120) && stringWithin(row.title, 300) && STATES.includes(row.state) &&
    [row.what, row.lastAssistant, row.turnAssistant].every(value => stringWithin(value, 160)) &&
    timestamp(row.startedAt) && timestamp(row.lastEventAt) && (row.snoozeUntil === null || timestamp(row.snoozeUntil)) &&
    (row.artifact === undefined || validArtifact(row.artifact)) &&
    (row.archivedFrom === undefined || (STATES.includes(row.archivedFrom) && row.archivedFrom !== 'handled')) &&
    [row.revision, row.seenRevision, row.pushedRevision].every(count) && (
      row.needs === null ||
      (shape(row.needs, ['kind', 'askedAt'], ['id', 'callId']) && row.needs.kind === 'approval' && timestamp(row.needs.askedAt) &&
        ['id', 'callId'].every(key => !Object.hasOwn(row.needs, key) || stringWithin(row.needs[key], 200)))
    );
}

function validArtifact(artifact) {
  if (artifact?.kind === 'doc') {
    return shape(artifact, ['kind', 'markdown']) && stringWithin(artifact.markdown, 512 * 1024) && Boolean(artifact.markdown.trim());
  }
  return shape(artifact, ['kind', 'checklist']) && artifact.kind === 'todo' && Array.isArray(artifact.checklist) &&
    artifact.checklist.length > 0 && artifact.checklist.length <= 100 &&
    artifact.checklist.every(item => shape(item, ['id', 'text', 'checked']) &&
      validId(item.id) && stringWithin(item.text, 500) && item.text.length > 0 && typeof item.checked === 'boolean') &&
    new Set(artifact.checklist.map(item => item.id)).size === artifact.checklist.length;
}

function checkedLedger(row) {
  if (!shape(row, ['id', 'version', 'revision', 'sessions', 'projects']) ||
      row.id !== 'profile' || row.version !== 1 || !count(row.revision) ||
      !Array.isArray(row.sessions) || row.sessions.length > 500 || !row.sessions.every(ledgerSession) ||
      new Set(row.sessions.map(item => item.sessionId)).size !== row.sessions.length ||
      !Array.isArray(row.projects) || row.projects.length > 500 ||
      !row.projects.every(item => shape(item, ['root', 'label', 'lastMovedAt']) &&
        stringWithin(item.root, 4096) && stringWithin(item.label, 120) && timestamp(item.lastMovedAt))) {
    throw invalidLedger();
  }
  return row;
}

function checkedProfile(row) {
  const nonempty = (value, max) => stringWithin(value, max) && value.length > 0;
  const traits = ['rhythm', 'tone', 'focus', 'custom'];
  const sources = ['desktop', 'wechat', 'agent'];
  const memoryKeys = ['active', 'sourceKind', 'provenance', 'effect'];
  const validMemory = item => (item.active === undefined || typeof item.active === 'boolean') &&
    (item.sourceKind === undefined || MEMORY_SOURCES.includes(item.sourceKind)) &&
    ['provenance', 'effect'].every(key => item[key] === undefined || nonempty(item[key], 240));
  if (!shape(row, ['id', 'revision', 'traits', 'notes', 'updatedAt'], ['memoryOverrides', ...STAGE4_PROFILE_FIELDS]) || row.id !== 'profile' || !count(row.revision) ||
      (row.updatedAt !== null && typeof row.updatedAt !== 'string') ||
      !Array.isArray(row.traits) || row.traits.length > 24 || !row.traits.every(trait =>
        shape(trait, ['id', 'category', 'label', 'value', 'updatedAt'], memoryKeys) && nonempty(trait.id, 64) && validMemory(trait) &&
        traits.includes(trait.category) && nonempty(trait.label, 40) && nonempty(trait.value, 120) && nonempty(trait.updatedAt, 64)) ||
      !Array.isArray(row.notes) || row.notes.length > 60 || !row.notes.every(note =>
        shape(note, ['id', 'text', 'category', 'source', 'createdAt', 'updatedAt'], memoryKeys) && nonempty(note.id, 64) && validMemory(note) &&
        nonempty(note.text, 500) && NOTE_CATEGORIES.includes(note.category) && sources.includes(note.source) &&
        nonempty(note.createdAt, 64) && nonempty(note.updatedAt, 64)) ||
      (row.memoryOverrides !== undefined && (!Array.isArray(row.memoryOverrides) || row.memoryOverrides.length > 240 ||
        !row.memoryOverrides.every(item => shape(item, ['id', 'active', 'removed']) && nonempty(item.id, 64) &&
          typeof item.active === 'boolean' && typeof item.removed === 'boolean'))) ||
      (row.stage4Memory !== undefined && !isStage4Memory(row.stage4Memory)) ||
      (row.proactiveSettings !== undefined && !validProactiveSettings(row.proactiveSettings))) {
    throw storageError('DSH_STORAGE_INVALID', '共享记忆格式无法识别');
  }
  return row;
}

function checkedProactive(row) {
  const stringMap = value => Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(entry => typeof entry === 'string'));
  const validInsight = item => item === null || (
    shape(item, ['id', 'unread', 'category', 'title', 'eyebrow', 'prompt', 'sourceRef', 'suggestedReplies', 'createdAt'])
    && typeof item.id === 'string' && typeof item.unread === 'boolean'
    && ['category', 'title', 'eyebrow', 'prompt', 'sourceRef', 'createdAt'].every(k => typeof item[k] === 'string')
    && Array.isArray(item.suggestedReplies) && item.suggestedReplies.length <= 3
    && item.suggestedReplies.every(entry => typeof entry === 'string')
  );
  const validFeedback = item => shape(item, ['id', 'kind', 'patternKey', 'summary', 'quote', 'quoteSource', 'sourceKind'])
    && ['dismiss', 'reject', 'explicit'].includes(item.kind) && ['manual', 'chat'].includes(item.sourceKind)
    && ['id', 'patternKey', 'summary', 'quote', 'quoteSource'].every(k => typeof item[k] === 'string');
  const validPrebake = item => shape(item, ['origin', 'hidden', 'patternKey', 'prebakeTrigger'])
    && ['proactive_prebake', 'adopted_prebake'].includes(item.origin) && typeof item.hidden === 'boolean'
    && typeof item.patternKey === 'string'
    && shape(item.prebakeTrigger, ['source', 'workspace', 'tokenCost'])
    && typeof item.prebakeTrigger.source === 'string' && typeof item.prebakeTrigger.workspace === 'string'
    && count(item.prebakeTrigger.tokenCost);
  if (!shape(row, ['id', 'version', 'watermarks', 'seen', 'liveInsight', 'insightPattern', 'insightUrgent', 'feedback', 'prebakes', 'budgetDay', 'pushed', 'prepared'])
      || row.id !== 'profile' || row.version !== 1
      || !stringMap(row.watermarks) || !stringMap(row.seen)
      || !validInsight(row.liveInsight)
      || typeof row.insightPattern !== 'string' || typeof row.insightUrgent !== 'boolean'
      || !Array.isArray(row.feedback) || row.feedback.length > 60 || !row.feedback.every(validFeedback)
      || !row.prebakes || typeof row.prebakes !== 'object' || Array.isArray(row.prebakes)
      || !Object.values(row.prebakes).every(validPrebake)
      || typeof row.budgetDay !== 'string' || !count(row.pushed) || !count(row.prepared)) {
    throw storageError('DSH_STORAGE_INVALID', '共享主动状态格式无法识别');
  }
  return row;
}

function validProactiveSettings(settings) {
  const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  return shape(settings, ['cadence', 'autoPrebake', 'dailyPrebakeCap', 'dailyPushCap', 'quietHours']) &&
    ['10m', 'twice_daily', 'off'].includes(settings.cadence) && typeof settings.autoPrebake === 'boolean' &&
    count(settings.dailyPrebakeCap) && settings.dailyPrebakeCap >= 1 && settings.dailyPrebakeCap <= 5 &&
    count(settings.dailyPushCap) && settings.dailyPushCap >= 1 && settings.dailyPushCap <= 10 &&
    shape(settings.quietHours, ['start', 'end']) && clock(settings.quietHours.start) && clock(settings.quietHours.end);
}

function validPrebakeTrigger(trigger) {
  return shape(trigger, ['source', 'workspace', 'tokenCost']) && stringWithin(trigger.source, 80) && trigger.source.trim() &&
    stringWithin(trigger.workspace, 120) && trigger.workspace.trim() && count(trigger.tokenCost);
}

function applyPrebakeMetadata(meta, { origin, prebakeTrigger }) {
  if ((origin !== undefined && !SESSION_ORIGINS.includes(origin)) ||
      (prebakeTrigger !== undefined && prebakeTrigger !== null && !validPrebakeTrigger(prebakeTrigger))) {
    throw storageError('SESSION_INVALID', '预办来源格式无效');
  }
  if (origin !== undefined) meta.origin = origin;
  if (prebakeTrigger === null) delete meta.prebakeTrigger;
  else if (prebakeTrigger !== undefined) meta.prebakeTrigger = prebakeTrigger;
}

const realDirCache = new Map();
const REAL_DIR_TTL_MS = 10_000;

function cachedRealDir(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return null;
  const now = Date.now();
  const cached = realDirCache.get(target);
  if (cached && now - cached.atMs < REAL_DIR_TTL_MS) return cached.value;
  const resolved = readOptional(() => (fs.statSync(target).isDirectory() ? fs.realpathSync(target) : null));
  if (resolved) {
    if (realDirCache.size > 512) realDirCache.clear();
    realDirCache.set(target, { value: resolved, atMs: now });
  }
  return resolved;
}

function workspaceFor(root, grants) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
  const resolved = cachedRealDir(root);
  if (!resolved) return null;
  return grants.filter(grant => typeof grant?.root === 'string' && path.isAbsolute(grant.root) &&
    within(grant.root, root) && within(grant.root, resolved))
    .sort((a, b) => b.root.length - a.root.length)[0] ?? null;
}

// The installed JSONL host encodes UTF-16 code units and groups sessions by cwd.
function safeSegment(value) {
  return value.replace(/[^A-Za-z0-9._-]/g, char => '~' + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
}
function sessionSegment(id) {
  if (id === '.') return '~002E';
  if (id === '..') return '~002E~002E';
  return safeSegment(id);
}
function projectDirectory(cwd) {
  return cwd ? '--' + (safeSegment(cwd.replace(/[/\\:]+/g, '-')).replace(/^-+/, '') || 'root').slice(0, 251) + '--' : '_no-cwd';
}

const sessionLogName = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/;
const sessionDirs = dir => readOptional(() => fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isDirectory()), []);

function nativeLogEncoding(directories) {
  let observed;
  for (const copies of directories.values()) {
    for (const dir of copies) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const generation = entry.isFile() && sessionLogName.exec(entry.name);
        if (!generation) continue;
        const compressed = Boolean(generation[2]);
        if (observed !== undefined && observed !== compressed) {
          throw storageError('SESSION_ENCODING_CONFLICT', '原生会话目录包含不同存储格式，请先在 Mac 上确认会话设置');
        }
        observed = compressed;
      }
    }
  }
  // The packaged Desktop host defaults to Zstandard and accepts only one encoding per root.
  return observed ?? true;
}

function encodeNativeLog(lines, compressed) {
  const records = lines.map((line) => JSON.stringify(line) + '\n');
  if (!compressed) return records.join('');
  if (typeof zlib.zstdCompressSync !== 'function') {
    throw storageError('SESSION_ENCODING_UNSUPPORTED', '当前桥接运行环境不支持本机的压缩会话格式');
  }
  const options = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  return Buffer.concat(records.map((record) => zlib.zstdCompressSync(record, options)));
}

function findLog(home, dir, version = null) {
  return readOptional(() => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => ({ name: entry.name, match: sessionLogName.exec(entry.name) }))
      .filter(entry => entry.match && (version === null || Number(entry.match[1]) === version))
      .sort((a, b) => Number(b.match[1] ?? 0) - Number(a.match[1] ?? 0));
    if (!entries.length) return null;
    const { name, match } = entries[0];
    const entry = readOwnedFile(home, path.join(dir, name), 128 * 1024 * 1024);
    if (!entry) return null;
    const bytes = match[2] ? zlib.zstdDecompressSync?.(entry.bytes, { maxOutputLength: 128 * 1024 * 1024 }) : entry.bytes;
    if (!bytes) return null;
    const lines = bytes.toString('utf8').split('\n');
    const header = JSON.parse(lines.shift());
    if (header?.type !== 'session' || !count(header.version) || header.version !== Number(match[1] ?? 0) ||
        !validId(header.id) || !isoDate(header.createdAt)) return null;
    // The offline JSONL adapter has a single root for the entire transcript.
    // Do not attribute history or relative artifacts to a stale session header.
    for (const line of lines) {
      if (!line.includes('change') && !line.includes('\\u')) continue;
      const event = readOptional(() => JSON.parse(line));
      if (event?.type !== 'workspace-root/change' && event?.type !== 'working-directory/change') continue;
      if (event.data?.host !== undefined || typeof event.data?.cwd !== 'string' || event.data.cwd !== header.cwd) {
        header[changedScope] = true;
        lines.length = 0;
        break;
      }
    }
    return { header, lines, signature: createHash('sha256').update(entry.bytes).digest('hex') };
  });
}

function* nativeEvents(log) {
  for (const line of log?.lines ?? []) {
    if (!line.trim()) continue;
    const event = readOptional(() => JSON.parse(line));
    if (record(event)) yield event;
  }
}

function parseTranscript(log) {
  const messages = [];
  const compaction = { count: 0, lastSeq: -1 };
  let checklist = [];
  let todoAt = null;
  let document = null;
  let presentedThisTurn = false;
  let title = '';
  let lastEventAt = isoDate(log?.header?.createdAt) ?? null;
  let turnRunning = false;
  let turnReason = null;
  for (const event of nativeEvents(log)) {
    if (event.type === 'compaction/summary') {
      compaction.count += 1;
      if (Number.isSafeInteger(event.seq)) compaction.lastSeq = Math.max(compaction.lastSeq, event.seq);
    }
    const eventTime = isoDate(event.time);
    if (eventTime && (!lastEventAt || eventTime > lastEventAt)) lastEventAt = eventTime;
    if (event.type === 'turn/start') { turnRunning = true; turnReason = null; presentedThisTurn = false; }
    if (event.type === 'turn/end') { turnRunning = false; turnReason = event.data?.reason?.kind ?? null; }
    const data = event.data;
    if (!data) continue;
    if (event.type === 'session/title' && typeof data.title === 'string') title = data.title;
    if (event.type === 'todo/write' && Array.isArray(data.todos)) {
      checklist = data.todos.filter(todo => typeof todo?.content === 'string').map((todo, index) => {
        const status = TODO_STATES.includes(todo.status) ? todo.status : todo.checked === true ? 'completed' : 'pending';
        return { id: 'native-' + event.seq + '-' + index, text: todo.content, status, checked: status === 'completed' };
      });
      todoAt = isoDate(event.time);
    }
    if (event.type === 'deliverables/presented' && Array.isArray(data.files)) {
      const file = data.files.find(item => typeof item?.path === 'string' && /\.(?:md|markdown)$/i.test(item.path));
      if (file) {
        document = { path: file.path, updatedAt: isoDate(event.time), seq: event.seq };
        presentedThisTurn = true;
      }
    }
    const message = event.type === 'user/message' ? data : event.type === 'assistant/message' ? data.message : null;
    if (!['assistant', 'user'].includes(message?.role) || !Array.isArray(message.content)) continue;
    if (message.role === 'user' && ![undefined, 'user', 'prompt'].includes(message.source?.kind)) continue;
    const text = message.content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n');
    if (!text.trim()) continue;
    messages.push({
      id: validId(message.id) ? message.id : 'native-' + event.seq, role: message.role, text,
      createdAt: isoDate(event.time, isoDate(log.header.createdAt)),
    });
  }
  return { messages, checklist, todoAt, document, presentedThisTurn, title, lastEventAt, turnRunning, turnReason, compaction };
}

function pendingNativeInput(log) {
  const pending = new Map();
  const observedApprovals = new Set();
  for (const { type, data, time } of nativeEvents(log)) {
    if (type === 'turn/start' || type === 'turn/end') pending.clear();
    if (!record(data)) continue;
    if (type === 'approval/asked' || type === 'approval/decided') {
      if (!validId(data.id)) continue;
      observedApprovals.add(data.id);
      if (type === 'approval/asked') pending.set('approval:' + data.id, { id: data.id, at: isoDate(time) });
      else pending.delete('approval:' + data.id);
    }
    const callId = data.message?.source?.callId ?? data.callId ?? data.toolCallId ?? data.id;
    if (!validId(callId)) continue;
    if (type === 'tool/call' && (data.name ?? data.toolName) === 'ask_user_question') {
      pending.set('question:' + callId, { id: callId, at: isoDate(time) });
    }
    if (type === 'tool/result') pending.delete('question:' + callId);
  }
  return { pending: [...pending.values()], observedApprovals };
}

function progressLabel(value, now) {
  const delta = Math.max(0, new Date(now).getTime() - Date.parse(value));
  if (!Number.isFinite(delta) || delta < 60_000) return '刚刚';
  if (delta < 3_600_000) return Math.floor(delta / 60_000) + ' 分钟前';
  if (delta < 86_400_000) return Math.floor(delta / 3_600_000) + ' 小时前';
  return Math.floor(delta / 86_400_000) === 1 ? '昨天' : Math.floor(delta / 86_400_000) + ' 天前';
}

function normalizeMessage(value, now) {
  if (!validId(value?.id) || !['user', 'assistant', 'system'].includes(value.role) ||
      typeof value.text !== 'string' || !value.text.trim()) return null;
  return { ...value, createdAt: isoDate(value.createdAt, now) };
}

function mergeMessages(projected, additional, now) {
  const merged = new Map(projected.map(message => [message.id, message]));
  for (const message of additional ?? []) {
    const clean = normalizeMessage(message, now);
    if (clean && !merged.has(clean.id)) merged.set(clean.id, clean);
  }
  return [...merged.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

function safeCaption(value, limit) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function memoryText(value, max = 500) {
  if (typeof value !== 'string') return '';
  return safeCaption(value.replace(/<[^>]*>/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\x60([^\x60]+)\x60/g, '$1'), max);
}

// An iCloud open can wait for File Provider or a system authorization.
// Never open these documents on the bridge event loop or on every SSE push.
const cloudWorkspace = root => /\/Library\/(?:Mobile Documents|CloudStorage)(?:\/|$)/.test(root);
async function cloudExperience(root) {
  const parent = path.join(root, '.agent', 'memory');
  if (await fs.promises.realpath(parent) !== parent) return null;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const handle = await fs.promises.open(path.join(parent, 'experience.md'), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024 ||
        await fs.promises.realpath(parent) !== parent) return null;
    return { bytes: await handle.readFile(), mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

function experienceEntries(text, fallbackAt) {
  const metadata = ['id', '标识', 'created', 'updatedat', 'last_hit', '更新日期', 'tags', 'hit_count', 'promoted'];
  const effects = ['effect', '效果', '生效', '如何生效'];
  const headings = [];
  const bullets = [];
  let current = null;
  let fenced = false;
  for (const raw of text.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:\x60\x60\x60|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line) continue;
    const heading = /^#{2,6}\s+(.+)$/u.exec(line);
    if (heading) {
      const match = /^(EXP-\d{4}-\d{2}-\d{2}-[A-Za-z0-9_-]+)\s*[·：:\-]?\s*(.*)$/iu.exec(heading[1]);
      const caption = memoryText(match?.[2] || heading[1]);
      current = !caption || /^(?:已确认|待确认|进行中|项目经验|经验记录|待审候选|历史记录)$/u.test(caption)
        ? null
        : { text: caption, key: match?.[1] ?? caption, at: isoDate(match?.[1].slice(4, 14), fallbackAt) };
      if (current) headings.push(current);
      continue;
    }
    const content = line.replace(/^(?:[-*+]\s+|\d+\.\s+)/u, '');
    const detail = /^\x60?([^:：\x60]+)\x60?[:：]\s*(.+)$/u.exec(content);
    if (detail) {
      const label = detail[1].trim().toLowerCase();
      if (current && effects.includes(label)) current.effect = memoryText(detail[2], 240);
      if (current && ['id', '标识'].includes(label)) current.key = memoryText(detail[2], 240) || current.key;
      if (current && ['created', 'updatedat', 'last_hit', '更新日期'].includes(label)) current.at = isoDate(detail[2], current.at);
      if (metadata.includes(label) || effects.includes(label)) continue;
    }
    if (content !== line) {
      const caption = memoryText(content);
      if (caption) bullets.push({ text: caption, key: caption, at: fallbackAt });
    }
  }
  return (headings.length ? headings : bullets).slice(0, 8);
}

function isArchivedBySidecar(row, meta) {
  if (!row || row.state === 'handled') return false;
  const prior = meta?.archivedFrom?.row;
  if (!prior || typeof prior !== 'object') return false;
  return row.revision === prior.revision && row.lastEventAt === prior.lastEventAt;
}

function statusFor(row, meta, markdown) {
  if (row.state === 'handled' || isArchivedBySidecar(row, meta)) return ['done', '已办妥', true];
  if (['needs_you', 'stuck'].includes(row.state)) return ['wait', '待你拍板', false];
  if (row.state === 'done' && markdown) return ['done', '成稿就绪', false];
  if (row.state === 'doing' && !(meta.quiet === true && meta.ledgerRevision === row.revision)) return ['run', '推进中', false];
  return ['quiet', '跟进中', false];
}

export function createDshSessionAdapter({
  dshHome, getWorkspaces = () => [], getContextMode = () => 'full_local', getFlomoItems = () => [],
  clock = () => new Date(),
} = {}) {
  const home = path.resolve(dshHome);
  const sessionRoot = path.join(home, 'sessions');
  const privateRoot = path.join(fs.existsSync(home) ? fs.realpathSync(home) : home, 'sessions');
  const stores = path.join(home, 'storages');
  const forgottenTraits = new Map();
  const nowIso = () => isoDate(clock(), new Date().toISOString());
  const ledger = () => {
    const domain = readDomain(home, LEDGER);
    return { domain, row: checkedLedger(domain.row ?? emptyLedger()) };
  };
  const grants = () => {
    const rows = readOptional(getWorkspaces, []);
    return Array.isArray(rows) ? rows : [];
  };
  const homeRoot = () => cachedRealDir(os.homedir()) || os.homedir();
  const rawCache = new Map();
  const rawProjectionCache = new Map();
  let nativeListSnapshotCache = null;
  let dirIndexCache = null;
  function clearProjectionCaches() {
    rawProjectionCache.clear();
    realDirCache.clear();
    nativeListSnapshotCache = null;
    dirIndexCache = null;
  }
  function invalidateSessionCache(dir = null) {
    nativeListSnapshotCache = null;
    dirIndexCache = null;
    if (dir) {
      rawCache.delete(dir);
      rawProjectionCache.delete(`${dir}|0`);
      rawProjectionCache.delete(`${dir}|1`);
      return;
    }
    clearProjectionCaches();
  }
  function eligibleRawWorkspace(cwd, workspaces) {
    if (cwd === undefined || cwd === null) return { label: '个人事务', root: null, isHomeFallback: true };
    const granted = workspaceFor(cwd, workspaces);
    if (granted) return { ...granted, isHomeFallback: false };
    if (getContextMode() === 'full_local' && workspaces.length > 0 && typeof cwd === 'string' && path.isAbsolute(cwd)) {
      const resolvedCwd = cachedRealDir(cwd) || path.resolve(cwd);
      if (resolvedCwd === homeRoot()) {
        return { label: '本机主目录', root: resolvedCwd, isHomeFallback: true };
      }
    }
    return null;
  }
  function pickLogFileStat(dir, version = null) {
    return readOptional(() => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
        .map(entry => ({ name: entry.name, match: sessionLogName.exec(entry.name) }))
        .filter(entry => entry.match && (version === null || Number(entry.match[1]) === version))
        .sort((a, b) => Number(b.match[1] ?? 0) - Number(a.match[1] ?? 0));
      if (!entries.length) return null;
      const filePath = path.join(dir, entries[0].name);
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.nlink !== 1) return null;
      return {
        filePath,
        version: Number(entries[0].match[1] ?? 0),
        ino: st.ino,
        ctimeMs: st.ctimeMs,
        mtimeMs: st.mtimeMs,
        size: st.size,
      };
    });
  }
  function peekCachedRawEntry(dir, picked) {
    if (!picked) return null;
    const cached = rawCache.get(dir);
    if (
      cached &&
      cached.filePath === picked.filePath &&
      cached.ino === picked.ino &&
      cached.ctimeMs === picked.ctimeMs &&
      cached.mtimeMs === picked.mtimeMs &&
      cached.size === picked.size
    ) {
      return cached;
    }
    return null;
  }
  function statFindEntry(dir, version = null, prePicked = null) {
    const picked = prePicked ?? pickLogFileStat(dir, version);
    if (!picked) return null;
    const cached = peekCachedRawEntry(dir, picked);
    if (cached) return cached;
    const native = findLog(home, dir, picked.version);
    if (!native) return null;
    const parsed = parseTranscript(native);
    const pending = pendingNativeInput(native);
    const entry = {
      filePath: picked.filePath,
      ino: picked.ino,
      ctimeMs: picked.ctimeMs,
      mtimeMs: picked.mtimeMs,
      size: picked.size,
      native: { header: native.header, signature: native.signature },
      parsed,
      pending,
    };
    if (rawCache.size > 1500) rawCache.clear();
    rawCache.set(dir, entry);
    return entry;
  }
  function index(forceRefresh = false) {
    const nowMs = Date.now();
    if (!forceRefresh && dirIndexCache && nowMs - dirIndexCache.atMs < 400) {
      return dirIndexCache.candidates;
    }
    const candidates = new Map();
    for (const project of sessionDirs(sessionRoot)) {
      const parent = path.join(sessionRoot, project.name);
      for (const session of sessionDirs(parent)) {
        const known = candidates.get(session.name) ?? [];
        known.push(path.join(parent, session.name));
        candidates.set(session.name, known);
      }
    }
    dirIndexCache = { atMs: nowMs, candidates };
    return candidates;
  }
  function dirsForSegment(segment) {
    const first = index().get(segment);
    if (first?.length) return first;
    return index(true).get(segment) ?? [];
  }
  function locateNative(id, requireLocal = false) {
    if (!validId(id) || familySession(id)) return null;
    for (const dir of dirsForSegment(sessionSegment(id))) {
      const native = findLog(home, dir, 4);
      if (native?.header.id !== id) continue;
      if (excludedSession(native.header)) {
        if (requireLocal) throw storageError('WORKSPACE_NOT_AUTHORIZED', '会话目录或执行主机无法核对');
        return null;
      }
      return { dir, native };
    }
    return null;
  }
  function locate(row, workspaces, directories) {
    const workspace = workspaceFor(row.root, workspaces);
    const local = row.root === privateRoot;
    if (!workspace && !local) return null;
    const segment = sessionSegment(row.sessionId);
    const direct = path.join(sessionRoot, projectDirectory(local ? null : row.root), segment);
    const dirs = [direct, ...(directories.get(segment) ?? []).filter(dir => dir !== direct)];
    for (const dir of dirs) {
      const found = statFindEntry(dir);
      const native = found?.native ?? null;
      if (!native || native.header.id !== row.sessionId) continue;
      if (excludedSession(native.header)) return null;
      if (local ? native.header.cwd !== undefined : !workspaceFor(native.header.cwd, [workspace])) continue;
      return { dir, native: found.native, parsed: found?.parsed ?? null, pending: found?.pending ?? null, workspace };
    }
    return local ? null : { dir: direct, native: null, parsed: null, workspace };
  }
  function metaOf(dir, id, strict = false) {
    const read = () => {
      const raw = readOwnedJson(home, path.join(dir, SIDECAR), 128 * 1024 * 1024);
      if (!raw) return { version: 1, id };
      if (raw.version !== 1 || raw.id !== id || (raw.messages !== undefined && !Array.isArray(raw.messages))) {
        throw invalidLedger();
      }
      return raw;
    };
    return strict ? read() : readOptional(read, { version: 1, id });
  }
  function sessionMarkdown(row, linked, transcript, meta, { nativeOnly = false } = {}) {
    const mobileMarkdown = row.artifact?.kind === 'doc' ? row.artifact.markdown : null;
    const mobileAt = mobileMarkdown ? Date.parse(meta.artifactUpdatedAt ?? row.lastEventAt) : NaN;
    const todoAt = Date.parse(transcript.todoAt);
    const documentAt = Date.parse(transcript.document?.updatedAt);
    const nativeMarkdown = linked.workspace && transcript.document && getContextMode() !== 'curated_only' &&
      !(mobileAt >= documentAt) && !(todoAt > documentAt)
      ? readOptional(() => {
        const file = path.resolve(linked.native.header.cwd, transcript.document.path);
        return readOwnedFile(linked.workspace.root, file)?.bytes.toString('utf8') || null;
      }) : null;
    return nativeMarkdown || (nativeOnly || todoAt > mobileAt ? null : mobileMarkdown);
  }
  function project(
    row,
    linked,
    now = nowIso(),
    transcript = linked?.parsed ?? (linked?.native?.lines ? parseTranscript(linked.native) : parseTranscript(linked?.dir ? findLog(home, linked.dir) : null))
  ) {
    const meta = metaOf(linked.dir, row.sessionId);
    const markdown = sessionMarkdown(row, linked, transcript, meta);
    const checklist = markdown ? [] : transcript.checklist;
    const [status, statusLabel, archived] = statusFor(row, meta, markdown);
    const updatedAt = [row.lastEventAt, meta.updatedAt, ...transcript.messages.map(message => message.createdAt)]
      .filter(timestamp).reduce((mostRecent, at) => at > mostRecent ? at : mostRecent, row.lastEventAt);
    const summary = meta.detailsAt === row.lastEventAt ? meta.summary ?? row.what : row.what || row.lastAssistant || '';
    return {
      id: row.sessionId, title: row.title || transcript.title || '未命名会话', summary,
      whyHere: (meta.detailsAt === row.lastEventAt ? meta.whyHere : null) || summary,
      workspaceTitle: linked.workspace?.label || row.projectLabel || '个人事务',
      status, statusLabel, artifactKind: markdown ? 'doc' : checklist.length ? 'todo' : 'none', archived,
      progress: checklist.length ? checklist.filter(item => item.checked).length / checklist.length : markdown ? 1 : 0,
      checklist, artifactMarkdown: markdown, artifactWordCount: markdown ? [...markdown].length : null, draftText: null,
      category: meta.category === 'personal' ? 'personal' : 'work', source: row.sessionId,
      updatedAt, relativeTime: progressLabel(updatedAt, now), timeline: [],
      messages: mergeMessages(transcript.messages, meta.messages, now),
      origin: SESSION_ORIGINS.includes(meta.origin) ? meta.origin : 'user',
      ...(validPrebakeTrigger(meta.prebakeTrigger) ? { prebakeTrigger: meta.prebakeTrigger } : {}),
    };
  }
  function readDossiers() {
    const data = readOptional(ledger);
    if (!data) return [];
    const workspaces = grants();
    const dirs = index();
    const proactive = readSharedProactive();
    const now = nowIso();
    return data.row.sessions.flatMap(row => {
      if (hiddenInternalSession(row.sessionId)) return [];
      const prebake = proactive && Object.hasOwn(proactive.prebakes, row.sessionId)
        ? proactive.prebakes[row.sessionId] : null;
      if (prebake?.hidden === true) return [];
      const linked = locate(row, workspaces, dirs);
      if (!linked) return [];
      const projected = project(row, linked, now, linked.parsed ?? undefined);
      return [prebake ? { ...projected, origin: prebake.origin, prebakeTrigger: prebake.prebakeTrigger } : projected];
    });
  }
  function readDossierById(id) {
    if (!validId(id) || hiddenInternalSession(id)) return null;
    const data = readOptional(ledger);
    if (!data) return null;
    const row = data.row.sessions.find(item => item.sessionId === id);
    if (!row) return null;
    const proactive = readSharedProactive();
    const prebake = proactive && Object.hasOwn(proactive.prebakes, row.sessionId)
      ? proactive.prebakes[row.sessionId] : null;
    if (prebake?.hidden === true) return null;
    const linked = locate(row, grants(), index());
    if (!linked) return null;
    const projected = project(row, linked, nowIso(), linked.parsed ?? undefined);
    return prebake ? { ...projected, origin: prebake.origin, prebakeTrigger: prebake.prebakeTrigger } : projected;
  }
  function readSessionPrebakeSource(id) {
    if (!validId(id) || familySession(id)) return null;
    const proactive = readSharedProactive();
    const prebake = proactive && Object.hasOwn(proactive.prebakes, id) ? proactive.prebakes[id] : null;
    if (prebake?.prebakeTrigger?.source) return prebake.prebakeTrigger.source;
    for (const dir of index().get(sessionSegment(id)) ?? []) {
      const sidecarPath = path.join(dir, SIDECAR);
      if (!fs.existsSync(sidecarPath)) continue;
      const meta = metaOf(dir, id);
      if (validPrebakeTrigger(meta.prebakeTrigger)) return meta.prebakeTrigger.source;
    }
    return null;
  }
  function readCompactHistory(id) {
    if (!validId(id) || hiddenInternalSession(id)) return null;
    const row = readOptional(ledger)?.row.sessions.find(item => item.sessionId === id);
    const linked = row ? locate(row, grants(), index()) : null;
    const fullNative = linked?.native && linked?.dir ? findLog(home, linked.dir) : null;
    if (!fullNative) return null;
    const events = compactHistoryEvents([...nativeEvents(fullNative)]);
    const cursor = events.reduce((last, event) => count(event.seq) ? Math.max(last, event.seq) : last, -1);
    return { events, cursor };
  }
  function readNeedsUserInput() {
    const data = readOptional(ledger);
    if (!data) return [];
    const workspaces = grants();
    const dirs = index();
    return data.row.sessions.flatMap(row => {
      if (hiddenInternalSession(row.sessionId) || !['doing', 'needs_you'].includes(row.state)) return [];
      const linked = locate(row, workspaces, dirs);
      if (!linked) return [];
      const { pending, observedApprovals } = linked.pending ?? pendingNativeInput(linked.native);
      if (row.state === 'needs_you' && row.needs?.kind === 'approval') {
        const id = row.needs.id || row.needs.callId || 'approval-' + digest([row.sessionId, row.needs.askedAt]).slice(0, 24);
        if (!observedApprovals.has(id) && !pending.some(item => item.id === id)) pending.push({ id, at: row.needs.askedAt });
      }
      return pending.map(({ id, at }) => ({
        id, sessionId: row.sessionId, title: row.title || '待确认的会话', state: 'needs_user_input',
        updatedAt: at ?? row.lastEventAt, askedAt: at ?? row.lastEventAt, workspace: linked.workspace?.label || row.projectLabel,
      }));
    });
  }
  function writeLedger(domain, state, row, now) {
    state.revision++;
    const project = state.projects.find(item => item.root === row.root);
    if (project) {
      project.label = row.projectLabel;
      project.lastMovedAt = now;
    } else if (state.projects.length < 500) state.projects.push({ root: row.root, label: row.projectLabel, lastMovedAt: now });
    domain.write(checkedLedger(state));
  }
  function writeMeta(dir, meta, previous) {
    const file = path.join(dir, SIDECAR);
    publishPrivateFile(home, file, JSON.stringify(meta, null, 2) + '\n', () => {
      if (digest(metaOf(dir, meta.id, true)) !== previous) {
        throw storageError('DSH_STORAGE_CHANGED', '共享会话刚刚更新，请重试');
      }
    });
  }
  function requireWorkspace(root, workspaces) {
    const workspace = workspaceFor(root, workspaces);
    if (!workspace) throw storageError('WORKSPACE_NOT_AUTHORIZED', '该工作区未授权');
    return workspace;
  }
  function chooseWorkspace(input, workspaces) {
    if (typeof input.workspacePath === 'string') return requireWorkspace(input.workspacePath, workspaces);
    return workspaces.find(grant => input.workspaceTitle && grant.label === input.workspaceTitle) ??
      workspaces.find(grant => ['Agent', '个人事务'].includes(grant.label)) ?? null;
  }
  function workspaceRootForSession(id, workspacePath) {
    const workspaces = grants();
    const explicit = workspacePath === undefined ? null : requireWorkspace(workspacePath, workspaces);
    const linked = locateNative(id, true);
    const row = linked ? null : readOptional(ledger)?.row.sessions.find(item => item.sessionId === id);
    const root = linked ? linked.native.header.cwd : row?.root ?? workspacePath;
    if (root === undefined || (!linked && root === privateRoot)) return null;
    const workspace = requireWorkspace(root, workspaces);
    if (explicit && explicit.root !== workspace.root) requireWorkspace(root, [explicit]);
    const cwd = row ? workspace.root : readOptional(() => fs.realpathSync(root));
    return cwd ? { root: cwd, workspaceTitle: workspace.label || path.basename(workspace.root) } : null;
  }
  function syncNativeSession(id, { workspacePath, title, summary, status, markPresentedDocumentReady, origin, prebakeTrigger,
    workerCursor, settleWorker } = {}) {
    if (!validId(id) || hiddenInternalSession(id)) throw storageError('SESSION_INVALID', '会话编号无效');
    const linked = locateNative(id);
    if (!linked) throw storageError('SESSION_NOT_FOUND', '找不到原生会话');
    const workspaces = grants();
    const explicit = workspacePath === undefined ? null : requireWorkspace(workspacePath, workspaces);
    const { cwd, createdAt } = linked.native.header;
    const workspace = cwd === undefined ? null : requireWorkspace(cwd, workspaces);
    if (explicit && workspace && explicit.root !== workspace.root) requireWorkspace(cwd, [explicit]);
    linked.workspace = workspace;
    const { domain, row: state } = ledger();
    const now = nowIso();
    let row = state.sessions.find(item => item.sessionId === id);
    if (!row) {
      if (state.sessions.length >= 500) throw storageError('SESSION_LIMIT', '会话账本已满');
      row = {
        sessionId: id, lastAssistant: '', turnAssistant: '', needs: null, startedAt: isoDate(createdAt, now),
        revision: 0, seenRevision: 0, pushedRevision: 0, snoozeUntil: null,
      };
      state.sessions.push(row);
    }
    const transcript = parseTranscript(linked.native);
    const firstUserText = transcript.messages.find(message => message.role === 'user')?.text;
    const latestAssistantText = transcript.messages.findLast(message => message.role === 'assistant')?.text;
    const meta = metaOf(linked.dir, id, true);
    const previousMeta = digest(meta);
    applyPrebakeMetadata(meta, { origin, prebakeTrigger });
    row.root = workspace?.root ?? privateRoot;
    row.projectLabel = safeCaption(workspace?.label || '个人事务', 120);
    row.title = safeCaption(title || row.title || transcript.title || firstUserText || '工作会话', 300);
    if (settleWorker) {
      const fresh = transcript.presentedThisTurn && Number.isSafeInteger(transcript.document?.seq)
        && transcript.document.seq > workerCursor && !transcript.turnRunning
        && (!transcript.turnReason || transcript.turnReason === 'completed');
      // A prior mobile draft can still be displayed but cannot prove this turn's delivery.
      const documentReady = fresh && Boolean(sessionMarkdown(row, linked, transcript, meta, { nativeOnly: true })?.trim());
      const pending = row.needs?.kind === 'approval' || pendingNativeInput(linked.native).pending.length > 0;
      ({ status, summary } = settleWorker({ documentReady, pending }));
    }
    row.what = safeCaption(summary || latestAssistantText || row.what || '', 160);
    if (row.state !== 'handled') {
      const documentReady = status === 'quiet' && markPresentedDocumentReady && transcript.document
        && sessionMarkdown(row, linked, transcript, meta);
      if (documentReady) status = 'done';
      row.state = status === 'done' ? 'done' : status === 'wait' ? 'needs_you' : 'doing';
      if (row.state !== 'needs_you') row.needs = null;
    }
    if (row.artifact?.kind === 'todo') delete row.artifact;
    row.lastEventAt = now;
    row.revision++;
    meta.quiet = status === 'quiet';
    if (summary !== undefined) {
      meta.summary = summary;
      meta.detailsAt = now;
    }
    meta.ledgerRevision = row.revision;
    meta.updatedAt = now;
    writeMeta(linked.dir, meta, previousMeta);
    writeLedger(domain, state, row, now);
    invalidateSessionCache(linked.dir);
    return project(row, linked, now, transcript);
  }
  function save(input) {
    const id = input?.id;
    if (!validId(id) || hiddenInternalSession(id)) throw storageError('SESSION_INVALID', '会话编号无效');
    const { domain, row: state } = ledger();
    const workspaces = grants();
    const directories = index();
    const now = nowIso();
    let row = state.sessions.find(item => item.sessionId === id);
    const creating = !row;
    if (creating) {
      if (state.sessions.length >= 500) throw storageError('SESSION_LIMIT', '会话账本已满');
      if (sessionSegment(id).length > 255
          || (!id.startsWith('session-') && !id.startsWith('dot-mobile-') && !id.startsWith('dos-') && !id.startsWith('dsh-t-'))) {
        throw storageError('SESSION_INVALID', '新会话编号无效');
      }
      const workspace = chooseWorkspace(input, workspaces);
      row = {
        sessionId: id, root: workspace?.root ?? privateRoot, projectLabel: safeCaption(workspace?.label || '个人事务', 120),
        title: '', state: 'doing', what: '', lastAssistant: '', turnAssistant: '', needs: null,
        startedAt: now, lastEventAt: now, revision: 0, seenRevision: 0, pushedRevision: 0, snoozeUntil: null,
      };
      state.sessions.push(row);
    }
    let linked = locate(row, workspaces, directories);
    if (creating && !linked) linked = { dir: path.join(sessionRoot, projectDirectory(null), sessionSegment(id)), native: null, workspace: null };
    if (!linked) throw storageError('SESSION_NOT_FOUND', '当前工作区中的会话不可用');
    if (input.initialTodo !== undefined && (!creating || linked.native || input.origin !== 'proactive_prebake' ||
        !Array.isArray(input.initialTodo) || input.initialTodo.length > 100 ||
        !input.initialTodo.every(step => stringWithin(step, 500) && Boolean(step.trim())))) {
      throw storageError('SESSION_INVALID', '原生清单只能随新建预办会话一起登记');
    }
    const meta = metaOf(linked.dir, row.sessionId, true);
    const previousMeta = digest(meta);
    applyPrebakeMetadata(meta, input);
    const artifactChanged = input.artifactKind !== 'todo' &&
      (input.artifactMarkdown !== undefined || ['doc', 'none'].includes(input.artifactKind));
    const rowChanged = creating || artifactChanged || ['title', 'summary', 'whyHere', 'status', 'category'].some(key => input[key] !== undefined);
    for (const field of ['summary', 'whyHere', 'category']) {
      if (input[field] !== undefined) meta[field] = input[field];
    }
    if (input.title !== undefined) row.title = safeCaption(input.title, 300);
    if (input.summary !== undefined) row.what = safeCaption(input.summary, 160);
    if (artifactChanged) {
      const markdown = input.artifactMarkdown ?? (input.artifactKind === 'doc' ? row.artifact?.markdown : null);
      const artifact = markdown ? { kind: 'doc', markdown } : null;
      if (artifact && !validArtifact(artifact)) throw storageError('SESSION_ARTIFACT_INVALID', '会话产物格式或长度超出范围');
      if (artifact) row.artifact = artifact;
      else delete row.artifact;
      meta.artifactUpdatedAt = now;
    }
    if (Array.isArray(input.messages)) meta.messages = mergeMessages(meta.messages ?? [], input.messages, now);
    if (rowChanged) {
      if (row.state !== 'handled' && ['run', 'quiet', 'wait', 'done'].includes(input.status)) {
        const nextState = { run: 'doing', quiet: 'doing', wait: 'needs_you', done: 'done' }[input.status];
        row.state = nextState;
        if (nextState !== 'needs_you') row.needs = null;
        meta.quiet = input.status === 'quiet';
      }
      row.revision++;
      if (meta.detailsAt === row.lastEventAt || input.summary !== undefined || input.whyHere !== undefined) meta.detailsAt = now;
      row.lastEventAt = now;
      meta.ledgerRevision = row.revision;
    }
    meta.updatedAt = now;
    if (creating && !linked.native) {
      const compressed = nativeLogEncoding(directories);
      const file = path.join(linked.dir, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
      const header = { type: 'session', version: 4, id, createdAt: Date.parse(now),
        ...(linked.workspace ? { cwd: linked.workspace.root } : {}), isSeeded: false, delegationDepth: 0 };
      const title = { type: 'session/title', seq: 0, time: Date.parse(now),
        data: { title: row.title, messageSeqs: [], source: { kind: 'user' } } };
      const lines = row.title ? [header, title] : [header];
      if (input.initialTodo?.length) {
        lines.push({ type: 'todo/write', seq: lines.length - 1, time: Date.parse(now),
          data: { todos: input.initialTodo.map(content => ({ content: content.trim(), status: 'pending' })) } });
      }
      publishPrivateFile(home, file, encodeNativeLog(lines, compressed), () => {
        if (fs.existsSync(file)) throw storageError('DSH_STORAGE_CHANGED', '原生会话刚刚创建，请重试');
      });
      const createdNative = findLog(home, linked.dir);
      linked = {
        ...linked,
        native: createdNative ? { header: createdNative.header, signature: createdNative.signature } : null,
        parsed: createdNative ? parseTranscript(createdNative) : undefined,
      };
    }
    writeMeta(linked.dir, meta, previousMeta);
    if (rowChanged) writeLedger(domain, state, row, now);
    invalidateSessionCache(linked.dir);
    return project(row, linked, now, linked.parsed ?? undefined);
  }
  const stateSignature = (row, linked, { messages, updatedAt, ...meta }) =>
    digest([row, linked.native?.signature ?? null, meta]);
  function transition(id, action, expected = null) {
    if (!validId(id) || hiddenInternalSession(id)) return { changed: false, dossier: null };
    const { domain, row: state } = ledger();
    const row = state.sessions.find(item => item.sessionId === id);
    const linked = row ? locate(row, grants(), index()) : null;
    if (!linked || !['complete', 'reopen', 'restore'].includes(action)) return { changed: false, dossier: null };
    const now = nowIso();
    const meta = metaOf(linked.dir, row.sessionId, true);
    const previousMeta = digest(meta);
    const currentSignature = stateSignature(row, linked, meta);
    const active = row.state !== 'handled' && !isArchivedBySidecar(row, meta);
    let previous;
    if (action === 'complete') {
      if (!active) {
        if (row.state !== 'handled') {
          row.archivedFrom = row.state;
          row.state = 'handled';
          row.revision = Math.max(row.revision + 1, Number(meta.archivedFrom?.archivedRevision) || 0);
          writeLedger(domain, state, row, now);
        }
        return { changed: false, dossier: project(row, linked, nowIso(), linked.parsed ?? undefined) };
      }
      previous = structuredClone(row);
      row.archivedFrom = row.state;
      row.state = 'handled';
      meta.archivedFrom = { row: previous, archivedRevision: row.revision + 1, quiet: meta.quiet === true };
    } else {
      if (active || (action === 'restore' && (expected?.id !== id || expected.signature !== currentSignature ||
            !ledgerSession(expected.previous) || expected.previous.sessionId !== id || expected.previous.root !== row.root))) {
        return { changed: false, dossier: project(row, linked, nowIso(), linked.parsed ?? undefined) };
      }
      const prior = action === 'restore' ? expected.previous : meta.archivedFrom?.row;
      if (ledgerSession(prior) && prior.sessionId === id && prior.root === row.root && prior.state !== 'handled' &&
          (action === 'restore' || meta.archivedFrom?.archivedRevision === row.revision || isArchivedBySidecar(row, meta))) {
        row.state = prior.state;
        row.needs = prior.needs;
        row.snoozeUntil = prior.snoozeUntil;
        meta.quiet = (action === 'restore' ? expected.quiet : meta.archivedFrom?.quiet) === true;
      } else {
        row.state = row.archivedFrom ?? 'done';
        if (row.state !== 'needs_you') row.needs = null;
        if (row.state !== 'snoozed') row.snoozeUntil = null;
      }
      delete row.archivedFrom;
      delete meta.archivedFrom;
    }
    if (meta.detailsAt === row.lastEventAt) meta.detailsAt = now;
    row.lastEventAt = now;
    row.revision++;
    meta.ledgerRevision = row.revision;
    meta.updatedAt = now;
    writeMeta(linked.dir, meta, previousMeta);
    writeLedger(domain, state, row, now);
    invalidateSessionCache(linked.dir);
    return {
      changed: true, dossier: project(row, linked, now, linked.parsed ?? undefined),
      ...(previous ? { undoState: { id, previous, quiet: meta.quiet === true, signature: stateSignature(row, linked, meta) } } : {}),
    };
  }

  const memoryProfile = () => {
    const domain = readDomain(home, PROFILE);
    return { domain, row: checkedProfile(domain.row ?? emptyProfile()) };
  };
  const stage4Fields = row => Object.fromEntries(STAGE4_PROFILE_FIELDS.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
  function readStage4Profile() {
    return readOptional(() => stage4Fields(memoryProfile().row));
  }
  function saveStage4Profile(patch, { expected } = {}) {
    if (!shape(patch, [], STAGE4_PROFILE_FIELDS)) throw storageError('DSH_STORAGE_INVALID', '共享记忆格式无法识别');
    if (!fs.existsSync(home)) return null;
    const { domain, row } = memoryProfile();
    const before = stage4Fields(row);
    if (expected !== undefined && digest(expected ?? {}) !== digest(before)) {
      throw storageError('DSH_STORAGE_CHANGED', '共享记忆刚刚更新，请重试');
    }
    const next = checkedProfile({ ...row, ...patch });
    const after = stage4Fields(next);
    if (digest(before) === digest(after)) return after;
    next.revision++;
    next.updatedAt = nowIso();
    domain.write(next);
    return after;
  }
  const experienceCache = new Map();
  const experienceListeners = new Set();
  const grantKey = grant => JSON.stringify([grant.root, grant.workspaceId, grant.id, grant.grantedAt, grant.label]);
  let refreshQueue = Promise.resolve();
  function projectExperience(grant, content, now) {
    if (!content) return [];
    const at = isoDate(content.mtimeMs, now);
    const workspace = memoryText(grant.label, 80) || path.basename(grant.root);
    return experienceEntries(content.bytes.toString('utf8'), at).map(entry => ({
      id: 'workspace-' + digest([grant.id ?? grant.workspaceId, entry.key]).slice(0, 32), text: entry.text, active: true,
      category: 'context', sourceKind: 'workspace',
      provenance: '来自 ' + workspace + ' · .agent/memory/experience.md',
      effect: entry.effect || '作为工作区经验参考', updatedAt: entry.at,
    }));
  }
  function experience(workspaces, now) {
    const active = new Set(workspaces.map(grantKey));
    for (const key of experienceCache.keys()) {
      if (!active.has(key)) experienceCache.delete(key);
    }
    return workspaces.flatMap(grant => {
      if (!cloudWorkspace(grant.root)) {
        const file = path.join(grant.root, '.agent', 'memory', 'experience.md');
        return readOptional(() => projectExperience(grant, readOwnedFile(grant.root, file, 1024 * 1024), now), []);
      }
      const key = grantKey(grant);
      const entry = experienceCache.get(key) ?? { rows: [], due: 0 };
      if (Date.parse(now) >= entry.due) {
        entry.due = Infinity;
        experienceCache.set(key, entry);
        // One outstanding filesystem request across all grants. A stalled
        // provider must not exhaust the host's shared libuv thread pool.
        const current = () => experienceCache.get(key) === entry &&
          getContextMode() !== 'curated_only' && grants().some(g => grantKey(g) === key);
        refreshQueue = refreshQueue.then(async () => {
          if (!current()) return;
          let rows = [];
          try {
            rows = projectExperience(grant, await cloudExperience(grant.root), now);
          } catch (error) {
            if (['EINTR', 'ETIMEDOUT', 'EAGAIN', 'EBUSY'].includes(error.code)) return;
          }
          if (!current() || JSON.stringify(rows) === JSON.stringify(entry.rows)) return;
          entry.rows = rows;
          for (const notify of experienceListeners) Promise.resolve(notify()).catch(() => {});
        }).catch(() => {}).finally(() => { entry.due = Date.parse(nowIso()) + 60_000; });
      }
      return entry.rows;
    });
  }
  function baseMemoryItems(now, profile = readOptional(() => memoryProfile().row, emptyProfile())) {
    const curated = getContextMode() === 'curated_only';
    const flomo = readOptional(getFlomoItems, []);
    return [
      ...profile.traits.map(item => ({
        id: item.id, text: item.label + '：' + item.value, active: item.active !== false, category: 'preference',
        sourceKind: item.sourceKind ?? 'manual', provenance: item.provenance ?? '个人偏好 · ' + item.label,
        effect: item.effect ?? '作为后续对话的个人偏好', updatedAt: isoDate(item.updatedAt, now),
      })),
      ...profile.notes.map(item => ({
        id: item.id, text: item.text, active: item.active !== false, category: item.category,
        sourceKind: item.sourceKind ?? (item.source === 'desktop' ? 'manual' : 'chat'),
        provenance: item.provenance ?? (item.source === 'desktop' ? '个人随记' : item.source === 'wechat' ? '来自微信对话' : '来自对话'),
        effect: item.effect ?? '为相关对话提供背景', updatedAt: isoDate(item.updatedAt, now),
      })),
      ...experience(curated ? [] : grants(), now),
      ...(Array.isArray(flomo) ? flomo : []).filter(item => validId(item?.id) && typeof item.text === 'string' && item.text.trim())
        .map(item => ({
          id: 'flomo-' + digest([item.id]).slice(0, 32), text: item.text, active: item.active !== false, category: 'note',
          sourceKind: 'flomo', provenance: '来自已授权的 flomo 笔记',
          effect: '为相关对话提供背景', updatedAt: isoDate(item.updatedAt, now),
        })),
    ];
  }
  function readMemoryItems() {
    const now = nowIso();
    const profile = readOptional(() => memoryProfile().row, emptyProfile());
    const preferences = new Map(profile.memoryOverrides?.map(item => [item.id, item]));
    const merged = new Map();
    for (const item of baseMemoryItems(now, profile)) {
      const preference = preferences.get(item.id);
      if (preference?.removed) continue;
      const next = { ...item };
      if (typeof preference?.active === 'boolean') next.active = preference.active;
      if (preference) next.updatedAt = isoDate(profile.updatedAt, item.updatedAt);
      next.relativeTime = progressLabel(next.updatedAt, now);
      if (!merged.has(next.id)) merged.set(next.id, next);
    }
    return [...merged.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }
  function saveMemoryItem(input = {}) {
    const now = nowIso();
    const nowMs = Date.parse(now);
    for (const [priorId, entry] of forgottenTraits) {
      if (entry.expiresAt <= nowMs) forgottenTraits.delete(priorId);
    }
    const id = input.id ?? 'note-' + randomUUID();
    const patchFields = ['active', 'remove', 'text', 'category', 'sourceKind', 'provenance', 'effect'];
    if (!validId(id) || id.length > 64 || !patchFields.some(key => input[key] !== undefined) ||
        (input.active !== undefined && typeof input.active !== 'boolean') ||
        (input.remove !== undefined && typeof input.remove !== 'boolean') ||
        patchFields.slice(2).some(key => input[key] !== undefined && typeof input[key] !== 'string')) {
      throw storageError('MEMORY_INVALID', '记忆内容无效');
    }
    const { domain, row: profile } = memoryProfile();
    let trait = profile.traits.find(item => item.id === id);
    let note = profile.notes.find(item => item.id === id);
    const current = baseMemoryItems(now, profile).find(item => item.id === id);
    const imported = !trait && !note && ['workspace', 'flomo'].includes(current?.sourceKind);
    const clean = input.text?.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
    let deletedTrait = null;
    let restoredTrait = false;
    if (imported) {
      if (patchFields.slice(2).some(key => input[key] !== undefined && input[key] !== current[key])) {
        throw storageError('MEMORY_IMPORTED', '请在原工作区或笔记中修改内容');
      }
      const overrides = profile.memoryOverrides ?? [];
      const prior = overrides.find(item => item.id === id);
      const active = input.active ?? prior?.active ?? current.active;
      profile.memoryOverrides = overrides.filter(item => item.id !== id);
      if (input.remove || active !== current.active) profile.memoryOverrides.push({ id, active, removed: input.remove === true });
    } else if (input.remove) {
      if (!trait && !note) throw storageError('MEMORY_NOT_FOUND', '找不到这条记忆');
      deletedTrait = trait;
      profile.notes = profile.notes.filter(item => item.id !== id);
      profile.traits = profile.traits.filter(item => item.id !== id);
    } else {
      if (!trait && !note) {
        if (!clean || ['workspace', 'flomo'].includes(input.sourceKind)) throw storageError('MEMORY_NOT_FOUND', '找不到这条记忆');
        const prior = forgottenTraits.get(id);
        if (prior) {
          trait = { ...prior.trait };
          profile.traits.push(trait);
          restoredTrait = true;
        } else {
          note = { id, text: clean, category: 'note', source: input.sourceKind === 'chat' ? 'agent' : 'desktop', createdAt: now, updatedAt: now };
          profile.notes.unshift(note);
        }
      }
      const item = trait ?? note;
      if (clean !== undefined) {
        const labelPrefix = trait ? trait.label + '：' : '';
        const body = trait && clean.startsWith(labelPrefix) ? clean.slice(labelPrefix.length) : clean;
        if (!body || body.length > (trait ? 120 : 500)) throw storageError('MEMORY_INVALID', '记忆内容为空或超过长度限制');
        item[trait ? 'value' : 'text'] = body;
      }
      const categories = trait ? ['rhythm', 'tone', 'focus', 'custom'] : NOTE_CATEGORIES;
      if (categories.includes(input.category)) item.category = input.category;
      if (input.active !== undefined) item.active = input.active;
      if (MEMORY_SOURCES.includes(input.sourceKind)) item.sourceKind = input.sourceKind;
      for (const key of ['provenance', 'effect']) {
        if (typeof input[key] !== 'string') continue;
        const value = safeCaption(input[key], 240);
        if (value) item[key] = value;
        else delete item[key];
      }
      item.updatedAt = now;
    }
    profile.revision++;
    profile.updatedAt = now;
    domain.write(checkedProfile(profile));
    if (deletedTrait) {
      // Retain the native trait shape only for the same two-minute Undo
      // interval as Desktop personal profile. No second on-disk copy.
      forgottenTraits.set(id, { trait: deletedTrait, expiresAt: nowMs + 120_000 });
    }
    if (restoredTrait) forgottenTraits.delete(id);
    return readMemoryItems().find(item => item.id === id) ?? null;
  }
  const sharedProactiveDomain = () => {
    const domain = readDomain(home, PROACTIVE);
    return { domain, row: domain.row ? checkedProactive(domain.row) : null };
  };
  function readSharedProactive() {
    return readOptional(() => sharedProactiveDomain().row, null);
  }
  function updateSharedProactiveInsight(id, action) {
    if (!['dismiss', 'mark_read'].includes(action) || !fs.existsSync(home)) return { ok: false, shared: false };
    const { domain, row } = sharedProactiveDomain();
    if (!row) return { ok: false, shared: false };
    const current = row.liveInsight;
    const targetId = id || current?.id;
    if (!current?.id || current.id !== targetId) return { ok: false, shared: false };
    const dismiss = action === 'dismiss';
    const patternKey = row.insightPattern || `insight:${current.category}`;
    const entry = {
      id: targetId,
      kind: 'dismiss',
      patternKey,
      summary: `减少「${patternKey}」类主动提醒`,
      quote: `用户忽略了这类主动建议（${patternKey}）`,
      quoteSource: `Dot 操作回执 ${targetId}`,
      sourceKind: 'manual',
    };
    const next = checkedProactive({
      ...row,
      liveInsight: { ...current, unread: false },
      feedback: dismiss ? [...row.feedback.filter(item => item.id !== targetId), entry].slice(-60) : row.feedback,
    });
    domain.write(next);
    return { ok: true, shared: true, liveInsight: dismiss ? null : next.liveInsight };
  }
  function updateSharedProactivePrebake(id, action) {
    if (!['dismiss_prebake', 'adopt_prebake', 'restore_prebake'].includes(action) || !id || !fs.existsSync(home)) {
      return { ok: false, shared: false };
    }
    const { domain, row } = sharedProactiveDomain();
    if (!row) return { ok: false, shared: false };
    const current = Object.hasOwn(row.prebakes, id) ? row.prebakes[id] : null;
    if (!current) return { ok: false, shared: false };
    if (action === 'restore_prebake') {
      if (current.origin !== 'adopted_prebake') return { ok: false, shared: true };
      domain.write(checkedProactive({
        ...row,
        prebakes: { ...row.prebakes, [id]: { ...current, origin: 'proactive_prebake', hidden: false } },
      }));
      return { ok: true, shared: true };
    }
    if (current.origin !== 'proactive_prebake' || current.hidden) return { ok: false, shared: true };
    const dismiss = action === 'dismiss_prebake';
    const patternKey = current.patternKey || `prebake:${current.prebakeTrigger.source}:${current.prebakeTrigger.workspace}`;
    const entry = {
      id,
      kind: 'dismiss',
      patternKey,
      summary: `减少「${patternKey}」类预办`,
      quote: `用户忽略了这类主动建议（${patternKey}）`,
      quoteSource: `Dot 操作回执 ${id}`,
      sourceKind: 'manual',
    };
    const next = checkedProactive({
      ...row,
      prebakes: {
        ...row.prebakes,
        [id]: { ...current, origin: dismiss ? current.origin : 'adopted_prebake', hidden: dismiss },
      },
      feedback: dismiss ? [...row.feedback.filter(item => item.id !== id), entry].slice(-60) : row.feedback,
    });
    domain.write(next);
    return { ok: true, shared: true };
  }

  function watch(callback) {
    const files = [LEDGER, PROFILE, PROACTIVE, 'project_companion_workspace_access', 'workspace']
      .map(name => path.join(stores, name + '.json'));
    const stop = watchStorage(home, [sessionRoot, ...files], (...args) => {
      // Do not wipe rawProjectionCache/realDirCache across all untouched sessions on every file event:
      // statFindEntry checks ino/ctimeMs/mtimeMs/size and projectRawEntry checks filePath/mtimeMs/size/metaStatKey/rowKey/workspaceSig/contextMode/docKey.
      return callback(...args);
    }, () => grants().filter(g => !cloudWorkspace(g.root)).map(grant => path.join(grant.root, '.agent', 'memory', 'experience.md')));
    experienceListeners.add(callback);
    return () => {
      experienceListeners.delete(callback);
      stop();
    };
  }
  // Presence is just a hint. Read only the existing primary session in its
  // authorized directory. Never seed it, open the model or acquire a writer.
  function warmButlerSession(id, cwd) {
    if (!validId(id) || !butlerSession(id) || getContextMode() !== 'full_local') return false;
    const workspace = workspaceFor(cwd, grants());
    if (!workspace || workspace.root !== cwd) return false;
    const dir = path.join(sessionRoot, projectDirectory(workspace.root), sessionSegment(id));
    const entry = statFindEntry(dir, 4);
    return entry?.native.header.id === id && !excludedSession(entry.native.header)
      && Boolean(workspaceFor(entry.native.header.cwd, [workspace]));
  }

  function ensureButlerSession(id, cwd) {
    if (!validId(id) || !butlerSession(id)) throw storageError('SESSION_INVALID', '管家会话编号无效');
    const workspace = requireWorkspace(cwd, grants());
    // Always recheck grants, placement and log identity on the real turn.
    const directories = index();
    for (const dir of directories.get(sessionSegment(id)) ?? []) {
      const entry = statFindEntry(dir, 4);
      if (entry?.native.header.id !== id) continue;
      if (excludedSession(entry.native.header) || !workspaceFor(entry.native.header.cwd, [workspace])) {
        throw storageError('WORKSPACE_NOT_AUTHORIZED', '管家工作区授权已变更');
      }
      return { id, dir, created: false, cwd: entry.native.header.cwd,
        hasConversation: entry.parsed.messages.length > 0, compaction: { ...entry.parsed.compaction } };
    }
    const compressed = nativeLogEncoding(directories);
    const dir = path.join(sessionRoot, projectDirectory(workspace.root), sessionSegment(id));
    const file = path.join(dir, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
    const header = {
      type: 'session',
      version: 4,
      id,
      createdAt: Date.now(),
      cwd: workspace.root,
      isSeeded: false,
      delegationDepth: 0,
    };
    publishPrivateFile(home, file, encodeNativeLog([header], compressed), () => {
      if (fs.existsSync(file)) throw storageError('DSH_STORAGE_CHANGED', '管家会话刚刚创建，请重试');
    });
    invalidateSessionCache(dir);
    return { id, dir, created: true, cwd: workspace.root, hasConversation: false, compaction: { count: 0, lastSeq: -1 } };
  }

  function seedWorkerSession({ id = null, workspacePath, workspaceTitle, title, summary } = {}) {
    const workerId = id || `dot-mobile-${randomUUID()}`;
    return save({
      id: workerId,
      ...(workspacePath ? { workspacePath } : {}),
      ...(workspaceTitle ? { workspaceTitle } : {}),
      title,
      summary,
      status: 'run',
    });
  }

  function upgradeLegacyDossierToNative({
    id,
    title,
    summary,
    status = 'wait',
    workspacePath,
    workspaceTitle,
    artifactMarkdown,
    messages = [],
  } = {}) {
    if (!validId(id) || hiddenInternalSession(id)) throw storageError('SESSION_INVALID', '会话编号无效');
    const resolvedWorkspace = workspacePath
      ? workspaceFor(workspacePath, grants())?.root
      : undefined;
    if (locateNative(id)) {
      return syncNativeSession(id, {
        ...(resolvedWorkspace ? { workspacePath: resolvedWorkspace } : {}),
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        status: ['run', 'quiet', 'wait', 'done'].includes(status) ? status : 'wait',
      });
    }
    return save({
      id,
      ...(resolvedWorkspace ? { workspacePath: resolvedWorkspace } : {}),
      ...(workspaceTitle ? { workspaceTitle } : {}),
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      status: ['run', 'quiet', 'wait', 'done'].includes(status) ? status : 'wait',
      ...(artifactMarkdown ? { artifactKind: 'doc', artifactMarkdown } : {}),
      ...(Array.isArray(messages) && messages.length ? { messages } : {}),
    });
  }

  function sessionChannelFor(id, meta, butlerSessionId) {
    if ((butlerSessionId && id === butlerSessionId)
      || id.startsWith('dot-mobile-')
      || id.startsWith('dos-')
      || meta?.origin === 'mobile') {
      return 'mobile';
    }
    return 'desktop';
  }

  function rawMarkdown(nativeHeaderCwd, workspace, transcript, meta, row) {
    const mobileMarkdown = row?.artifact?.kind === 'doc' ? row.artifact.markdown : null;
    const mobileAt = mobileMarkdown ? Date.parse(meta?.artifactUpdatedAt ?? row?.lastEventAt) : NaN;
    const todoAt = Date.parse(transcript.todoAt);
    const documentAt = Date.parse(transcript.document?.updatedAt);
    const nativeMarkdown = workspace && !workspace.isHomeFallback && workspace.root && transcript.document && getContextMode() !== 'curated_only'
      && !(mobileAt >= documentAt) && !(todoAt > documentAt)
      ? readOptional(() => {
        const file = path.resolve(nativeHeaderCwd, transcript.document.path);
        return readOwnedFile(workspace.root, file)?.bytes.toString('utf8') || null;
      }) : null;
    return nativeMarkdown || (todoAt > mobileAt ? null : mobileMarkdown);
  }

  function projectRawEntry(
    dir,
    entry,
    row,
    workspaces,
    now,
    { butlerSessionId = null, includeMessages = false, workspaceSig = null, contextMode = null } = {}
  ) {
    if (!entry?.native) return null;
    const id = entry.native.header.id;
    const isButler = Boolean(butlerSessionId && id === butlerSessionId);
    if (familySession(id) || excludedSession(entry.native.header)) return null;
    if (butlerSession(id) && !isButler) return null;

    const effectiveContextMode = contextMode ?? getContextMode();
    const effectiveWorkspaceSig = workspaceSig ?? workspaces.map(w => `${w?.id || ''}:${w?.root || ''}`).join('|');
    const metaStatKey = readOptional(() => {
      const st = fs.statSync(path.join(dir, SIDECAR));
      return `${st.mtimeMs}:${st.size}`;
    }, 'none');
    const rowKey = row
      ? `${row.revision}:${row.lastEventAt}:${row.state}:${row.title}:${row.what}:${row.needs?.askedAt || ''}:${row.artifact?.kind || ''}:${row.artifact?.markdown?.length || 0}`
      : 'none';
    const docKey = (entry.parsed.document && entry.native.header.cwd && effectiveContextMode !== 'curated_only')
      ? readOptional(() => {
        const st = fs.statSync(path.resolve(entry.native.header.cwd, entry.parsed.document.path));
        return `${st.mtimeMs}:${st.size}`;
      }, 'none')
      : 'none';
    const cacheSlot = `${dir}|${includeMessages ? 1 : 0}`;
    const projKey = `${entry.filePath}|${entry.mtimeMs}|${entry.size}|${metaStatKey}|${rowKey}|${effectiveWorkspaceSig}|${effectiveContextMode}|${butlerSessionId || ''}|${docKey}`;
    const cachedProj = rawProjectionCache.get(cacheSlot);
    if (cachedProj && cachedProj.key === projKey) {
      if (!cachedProj.result) return null;
      return { ...cachedProj.result, relativeTime: progressLabel(cachedProj.result.updatedAt, now) };
    }

    const storeProjection = (result) => {
      if (rawProjectionCache.size > 3000) rawProjectionCache.clear();
      rawProjectionCache.set(cacheSlot, { key: projKey, result });
      return result;
    };

    const workspace = eligibleRawWorkspace(entry.native.header.cwd, workspaces);
    if (!workspace) return storeProjection(null);
    const meta = metaOf(dir, id);
    const transcript = entry.parsed;
    const markdown = rawMarkdown(entry.native.header.cwd, workspace, transcript, meta, row);
    const checklist = markdown ? [] : transcript.checklist;
    const sessionChannel = sessionChannelFor(id, meta, butlerSessionId);
    if (row && workspace.root && !workspace.isHomeFallback) {
      const projected = project(row, { dir, native: entry.native, workspace }, now, transcript);
      return storeProjection({
        ...projected,
        sessionChannel,
        ...(includeMessages ? {} : { messages: [] }),
      });
    }
    let status = 'quiet';
    let statusLabel = '历史会话';
    let archived = row?.state === 'handled';
    if (row) {
      [status, statusLabel, archived] = statusFor(row, meta, markdown);
    } else if (entry.pending.pending.length > 0) {
      status = 'wait';
      statusLabel = '待你拍板';
    } else if (transcript.turnRunning) {
      status = 'run';
      statusLabel = '推进中';
    } else if (markdown) {
      status = 'done';
      statusLabel = '成稿就绪';
    }
    const firstUserText = transcript.messages.find(message => message.role === 'user')?.text || '';
    const lastAssistantText = [...transcript.messages].reverse().find(message => message.role === 'assistant')?.text || '';
    const updatedAt = [
      row?.lastEventAt,
      meta.updatedAt,
      transcript.lastEventAt,
      isoDate(entry.native.header.createdAt),
    ].filter(timestamp).reduce((mostRecent, at) => !mostRecent || at > mostRecent ? at : mostRecent, null)
      ?? isoDate(entry.mtimeMs)
      ?? now;
    const title = isButler
      ? '手机主对话'
      : (row?.title || transcript.title || meta.title || safeCaption(firstUserText, 80) || '未命名会话');
    const summary = safeCaption(
      (meta.detailsAt && row?.lastEventAt === meta.detailsAt ? meta.summary : null)
      || row?.what || meta.summary || lastAssistantText || firstUserText || '',
      160,
    );
    const messages = includeMessages ? mergeMessages(transcript.messages, meta.messages, now) : [];
    return storeProjection({
      id,
      title,
      summary,
      whyHere: meta.whyHere || summary,
      workspaceTitle: isButler ? '主对话' : (workspace.label || row?.projectLabel || '个人事务'),
      status,
      statusLabel,
      artifactKind: markdown ? 'doc' : checklist.length ? 'todo' : 'none',
      archived,
      progress: checklist.length ? checklist.filter(item => item.checked).length / checklist.length : markdown ? 1 : 0,
      checklist,
      artifactMarkdown: markdown,
      artifactWordCount: markdown ? [...markdown].length : null,
      draftText: null,
      category: meta.category === 'personal' ? 'personal' : 'work',
      source: id,
      updatedAt,
      relativeTime: progressLabel(updatedAt, now),
      timeline: [],
      messages,
      origin: SESSION_ORIGINS.includes(meta.origin) ? meta.origin : 'user',
      sessionChannel,
      ...(validPrebakeTrigger(meta.prebakeTrigger) ? { prebakeTrigger: meta.prebakeTrigger } : {}),
    });
  }

  function readAllNativeSessions({
    butlerSessionId = null,
    includeMessages = false,
    coldReadBudgetMs = null,
    coldReadOut = null,
  } = {}) {
    if (!fs.existsSync(sessionRoot)) return [];
    const workspaces = grants();
    const workspaceSig = workspaces.map(w => `${w?.id || ''}:${w?.root || ''}`).join('|');
    const contextMode = getContextMode();
    const useColdBudget = Number.isFinite(coldReadBudgetMs) && coldReadBudgetMs > 0;
    const nowWallMs = Date.now();
    const ledgerStatSig = readOptional(() => {
      const st = fs.statSync(path.join(stores, `${LEDGER}.json`));
      return `${st.mtimeMs}:${st.size}`;
    }, 'none');
    const proactiveStatSig = readOptional(() => {
      const st = fs.statSync(path.join(stores, `${PROACTIVE}.json`));
      return `${st.mtimeMs}:${st.size}`;
    }, 'none');
    const sessionRootStatSig = readOptional(() => {
      const st = fs.statSync(sessionRoot);
      return `${st.mtimeMs}`;
    }, 'none');
    const listCacheKey = `${butlerSessionId || ''}|${includeMessages ? 1 : 0}|${workspaceSig}|${contextMode}|${ledgerStatSig}|${proactiveStatSig}|${sessionRootStatSig}`;
    if (
      !includeMessages &&
      nativeListSnapshotCache &&
      nativeListSnapshotCache.key === listCacheKey &&
      !nativeListSnapshotCache.deferred &&
      nowWallMs - nativeListSnapshotCache.atMs < 1_200
    ) {
      return nativeListSnapshotCache.results;
    }

    const dirs = index();
    const ledgerSessions = readOptional(ledger)?.row.sessions ?? [];
    const rowById = new Map(ledgerSessions.map(row => [row.sessionId, row]));
    const ledgerSegmentSet = new Set(ledgerSessions.map(row => sessionSegment(row.sessionId)));
    const proactive = readSharedProactive();
    const now = nowIso();
    const results = [];
    const butlerSeg = butlerSessionId ? sessionSegment(butlerSessionId) : null;

    const pushProjected = (dir, entry) => {
      if (!entry) return;
      const id = entry.native.header.id;
      const prebake = proactive && Object.hasOwn(proactive.prebakes, id) ? proactive.prebakes[id] : null;
      if (prebake?.hidden === true) return;
      const row = rowById.get(id) ?? null;
      const projected = projectRawEntry(dir, entry, row, workspaces, now, {
        butlerSessionId,
        includeMessages,
        workspaceSig,
        contextMode,
      });
      if (!projected) return;
      results.push(prebake ? { ...projected, origin: prebake.origin, prebakeTrigger: prebake.prebakeTrigger } : projected);
    };

    if (!useColdBudget) {
      for (const [segment, dirList] of dirs.entries()) {
        if (familySession(segment) || (butlerSession(segment) && (!butlerSeg || segment !== butlerSeg))) {
          continue;
        }
        for (const dir of dirList) {
          pushProjected(dir, statFindEntry(dir));
        }
      }
      const sortedFull = results.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      if (!includeMessages) {
        nativeListSnapshotCache = { key: listCacheKey, atMs: Date.now(), deferred: false, results: sortedFull };
      }
      return sortedFull;
    }

    const coldCandidates = [];
    for (const [segment, dirList] of dirs.entries()) {
      if (familySession(segment) || (butlerSession(segment) && (!butlerSeg || segment !== butlerSeg))) {
        continue;
      }
      const inLedger = ledgerSegmentSet.has(segment);
      for (const dir of dirList) {
        const picked = pickLogFileStat(dir);
        if (!picked) continue;
        const cached = peekCachedRawEntry(dir, picked);
        if (cached) {
          pushProjected(dir, cached);
        } else {
          coldCandidates.push({ dir, picked, inLedger });
        }
      }
    }

    let anyDeferred = false;
    if (coldCandidates.length > 0) {
      coldCandidates.sort((a, b) => {
        if (a.inLedger !== b.inLedger) return a.inLedger ? -1 : 1;
        return b.picked.mtimeMs - a.picked.mtimeMs;
      });
      const coldStartMs = performance.now();
      let coldReadsDone = 0;
      const COLD_LARGE_LOG_BYTES = 1536 * 1024;
      for (const cand of coldCandidates) {
        const elapsed = performance.now() - coldStartMs;
        if (coldReadsDone >= 4 && elapsed >= coldReadBudgetMs) {
          anyDeferred = true;
          if (coldReadOut) coldReadOut.deferred = true;
          break;
        }
        if (cand.picked.size > COLD_LARGE_LOG_BYTES && coldReadsDone >= 2) {
          anyDeferred = true;
          if (coldReadOut) coldReadOut.deferred = true;
          continue;
        }
        pushProjected(cand.dir, statFindEntry(cand.dir, null, cand.picked));
        coldReadsDone += 1;
      }
    }
    const sortedBudgeted = results.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    if (!includeMessages && !anyDeferred) {
      nativeListSnapshotCache = { key: listCacheKey, atMs: Date.now(), deferred: false, results: sortedBudgeted };
    }
    return sortedBudgeted;
  }

  function readNativeSessionById(id, { butlerSessionId = null } = {}) {
    if (!validId(id) || familySession(id)) return null;
    const isButler = Boolean(butlerSessionId && id === butlerSessionId);
    if (butlerSession(id) && !isButler) return null;
    const workspaces = grants();
    const proactive = readSharedProactive();
    const prebake = proactive && Object.hasOwn(proactive.prebakes, id) ? proactive.prebakes[id] : null;
    if (prebake?.hidden === true) return null;
    const row = readOptional(ledger)?.row.sessions.find(item => item.sessionId === id) ?? null;
    const now = nowIso();
    for (const dir of dirsForSegment(sessionSegment(id))) {
      const entry = statFindEntry(dir);
      if (entry?.native.header.id !== id || excludedSession(entry.native.header)) continue;
      const projected = projectRawEntry(dir, entry, row, workspaces, now, { butlerSessionId, includeMessages: true });
      if (!projected) return null;
      return prebake ? { ...projected, origin: prebake.origin, prebakeTrigger: prebake.prebakeTrigger } : projected;
    }
    return null;
  }

  function resolveSessionWorkspace(id) {
    try {
      const granted = workspaceRootForSession(id);
      return granted ? { ...granted, isHomeFallback: false } : null;
    } catch (error) {
      if (error?.code !== 'WORKSPACE_NOT_AUTHORIZED') throw error;
    }
    const linked = locateNative(id);
    if (!linked) return null;
    const eligible = eligibleRawWorkspace(linked.native.header.cwd, grants());
    if (!eligible) throw storageError('WORKSPACE_NOT_AUTHORIZED', '该工作区未授权');
    if (eligible.isHomeFallback) {
      return { root: eligible.root || os.homedir(), workspaceTitle: eligible.label, isHomeFallback: true };
    }
    const cwd = readOptional(() => fs.realpathSync(linked.native.header.cwd), eligible.root);
    return { root: cwd, workspaceTitle: eligible.label || path.basename(eligible.root), isHomeFallback: false };
  }

  async function warmRawCacheChunked({ butlerSessionId = null, chunkBudgetMs = 12, shouldStop = () => false } = {}) {
    if (!fs.existsSync(sessionRoot) || shouldStop()) return { scanned: 0, stopped: Boolean(shouldStop()) };
    const dirs = index();
    const butlerSeg = butlerSessionId ? sessionSegment(butlerSessionId) : null;
    const queue = [];
    for (const [segment, dirList] of dirs.entries()) {
      if (familySession(segment) || (butlerSession(segment) && (!butlerSeg || segment !== butlerSeg))) {
        continue;
      }
      for (const dir of dirList) queue.push(dir);
    }
    const budget = Math.max(1, Number(chunkBudgetMs) || 12);
    let scanned = 0;
    let sliceStart = performance.now();
    for (const dir of queue) {
      if (shouldStop()) return { scanned, stopped: true };
      statFindEntry(dir);
      scanned += 1;
      if (performance.now() - sliceStart >= budget) {
        await new Promise((resolve) => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
    return { scanned, stopped: false };
  }

  return {
    readDossiers, readDossierById, readSessionPrebakeSource, readAllNativeSessions, readNativeSessionById, resolveSessionWorkspace, warmRawCacheChunked,
    readMemoryItems, saveMemoryItem, save, transition, watch, workspaceRootForSession, syncNativeSession,
    warmButlerSession, ensureButlerSession, seedWorkerSession, upgradeLegacyDossierToNative,
    readStage4Profile, saveStage4Profile, readCompactHistory, readNeedsUserInput,
    readSharedProactive, updateSharedProactiveInsight, updateSharedProactivePrebake,
    hasNativeSession: id => Boolean(locateNative(id)),
    nativeEventCursor(id) {
      let seq = -1;
      for (const event of nativeEvents(locateNative(id)?.native)) {
        if (Number.isSafeInteger(event.seq)) seq = Math.max(seq, event.seq);
      }
      return seq;
    },
    hasNativeConversation: id => parseTranscript(locateNative(id)?.native).messages.length > 0,
    nativeCompactionState: id => {
      const log = locateNative(id)?.native;
      if (!log) return { count: 0, lastSeq: -1 };
      let count = 0;
      let lastSeq = -1;
      for (const event of nativeEvents(log)) {
        if (event.type !== 'compaction/summary') continue;
        count += 1;
        if (Number.isSafeInteger(event.seq) && event.seq > lastSeq) lastSeq = event.seq;
      }
      return { count, lastSeq };
    },
    nativeSignature: id => locateNative(id)?.native.signature ?? null,
  };
}
