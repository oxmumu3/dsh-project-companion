import {randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {basename, dirname, relative, resolve, sep} from 'node:path';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
import {effectiveCwd} from './coordination.js';
import {grantForCwd} from './session-ledger.js';
import {compactHistoryEvents, createWireTextStream, dossierStatusRank} from './mobile-wire.js';
import {createNativeMuseGateway} from './muse-native-gateway.js';

const undoWindow = 12_000;
const messageLimit = 30;
const markdownLimit = 512 * 1024;
const isButlerId = id => typeof id === 'string' && /^dot-butler-[A-Za-z0-9._-]+$/.test(id) && id.length <= 200;
const BUTLER_CTL_LABELS = {
  status: '全局状态',
  reminder: '随手提醒',
  memory: '活体记忆',
  routine: '例行安排',
  delegate: '后台专办',
  confirm: '准奏确认',
  search: '检索档案',
  wiki: '实体档案',
  track: '待跟进悬念',
  device: '手机端能力',
  dossier: '在办事项',
  worker: '后台进度',
  doc: '整理文稿',
  microcard: '微卡片',
  ledger: '委派台账',
};
const FILE_DETAIL_TOOLS = new Set([
  'read', 'read_file', 'view_file', 'glob', 'grep', 'list_dir', 'ls',
  'edit', 'write', 'edit_file', 'write_file', 'apply_patch', 'multi_edit',
]);
const SECRET_DETAIL_RE = /\b(?:secret|password|passwd|apikey|api_key|access_token|refresh_token|private[_-]?key|bearer|authorization)\b|xox[a-z]-|sk-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|-----BEGIN\s|[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\s*=\s*['"]?[A-Za-z0-9_.+/-]{6,}/i;

function sanitizeSafeDetail(raw, max = 64) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || SECRET_DETAIL_RE.test(cleaned)) return '';
  const chars = [...cleaned];
  return chars.length <= max ? cleaned : `${chars.slice(0, max).join('')}…`;
}

function safeToolDetail(step, rawArgs) {
  let args = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      args = null;
    }
  }
  if (!args || typeof args !== 'object') return '';
  if ((step === 'todo_write' || step === 'todowrite') && Array.isArray(args.todos)) {
    return `${args.todos.length} 步`;
  }
  if (FILE_DETAIL_TOOLS.has(step)) {
    const rawPath = args.path ?? args.file_path ?? args.filePath ?? args.directory;
    if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
    const cleaned = basename(rawPath.trim()).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!cleaned || /^\.env|^credentials|\.credentials/i.test(cleaned)) return '';
    return cleaned.slice(0, 48);
  }
  if (step === 'bash' || step === 'run_command' || step === 'shell') {
    const cmd = typeof (args.command ?? args.cmd) === 'string' ? (args.command ?? args.cmd).trim() : '';
    if (cmd) {
      const ctlMatch = cmd.match(/(?:^|\/)dot-butler-ctl(?:\.mjs)?\s+(status|reminder|memory|routine|delegate|confirm|search|wiki|track|device|dossier|worker|doc|microcard|ledger)\b/);
      if (ctlMatch) return BUTLER_CTL_LABELS[ctlMatch[1]] || '';
      if (/^git\s+(status|log|diff|show)\b/.test(cmd)) return '版本记录';
    }
    const desc = sanitizeSafeDetail(args.description, 56);
    if (desc) return desc;
    if (!cmd) return '';
    const firstLine = cmd.split(/\r?\n/, 1)[0];
    return sanitizeSafeDetail(firstLine, 56);
  }
  if (step === 'web_search' || step === 'search_web') {
    return sanitizeSafeDetail(args.query, 52);
  }
  if (step === 'web_fetch' || step === 'fetch') {
    if (typeof args.url === 'string' && args.url.trim()) {
      try {
        return sanitizeSafeDetail(new URL(args.url.trim()).hostname, 52);
      } catch {
        return sanitizeSafeDetail(args.url, 52);
      }
    }
    return '';
  }
  if (step === 'cua_run_code') {
    return sanitizeSafeDetail(args.description, 52);
  }
  if (step === 'skill') {
    return sanitizeSafeDetail(args.name, 48);
  }
  if (step === 'plugin_manager') {
    const targetName = typeof args.target === 'string' && args.target.trim() ? basename(args.target.trim()) : '';
    return sanitizeSafeDetail([args.action, targetName].filter(Boolean).join(' '), 52);
  }
  if (step === 'finder_lookup' || step === 'finder_search' || step === 'finder_create') {
    return sanitizeSafeDetail(args.goal ?? args.query ?? args.name ?? '', 52);
  }
  if (typeof step === 'string' && step.startsWith('mcp__')) {
    return sanitizeSafeDetail(args.description ?? args.query ?? args.channel ?? step.slice(5).replace(/__/g, ':'), 52);
  }
  if (typeof args.description === 'string') {
    return sanitizeSafeDetail(args.description, 52);
  }
  return '';
}
const stale = () => ({ok: false, error: '会话状态已变化，请刷新后再试。'});
const emptyTranscript = () => ({messages: [], checklist: [], markdown: null});
const textBlocks = blocks => Array.isArray(blocks) ? blocks
  .filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text).join('\n') : '';
const cleanWorkspace = value => String(value ?? '').replace(/(?:电脑同源|电脑原有|主会话新建)/g, '').trim();
const statusLabels = {wait: '待你拍板', run: '推进中', done: '成稿就绪', quiet: '跟进中'};
const ranks = {wait: 0, run: 1, done: 2, quiet: 3};
export const isProjectSessionHeader = header => Boolean(header && !header.isSeeded &&
  !header.parentSession && !header.parentSessionId && header.origin !== 'subagent');

function extractTranscriptSignals(records, {id, cwd, grant, contextMode, throughSeq, beforeSeq, includeMessages, clock}, signals) {
  const events = records.filter(record => record?.type === 'event').map(record => record.event)
    .filter(event => Number.isSafeInteger(event?.seq) && event.seq >= 0 && event.seq <= throughSeq && event.seq < beforeSeq)
    .sort((a, b) => b.seq - a.seq);
  const includeDocument = grant && contextMode !== 'curated_only';
  // Pages arrive newest first. Resolve a relative file using the cwd at its event.
  for (const event of events) {
    if (event.type === 'deliverables/presented' && event.data?.files?.length) signals.hasDeliverables = true;
    if (grant && signals.todoAt === undefined && event.type === 'todo/write' && Array.isArray(event.data?.todos)) {
      signals.checklist = event.data.todos
        .filter(todo => typeof todo?.content === 'string' && todo.content.trim())
        .map((todo, index) => {
          const status = ['pending', 'in_progress', 'completed'].includes(todo.status)
            ? todo.status : (todo.checked === true ? 'completed' : 'pending');
          return {id: `native-${event.seq}-${index}`, text: todo.content, checked: status === 'completed', status};
        });
      signals.todoAt = Number(event.time) || 0;
      if (!signals.cwdChanged) signals.todoCwd = cwd;
    } else if (includeDocument && signals.documentAt === undefined && event.type === 'deliverables/presented' && Array.isArray(event.data?.files)) {
      signals.nativeDocumentPath = event.data.files.find(file => typeof file?.path === 'string' && /\.(?:md|markdown)$/i.test(file.path))?.path;
      signals.documentAt = Number(event.time) || 0;
      if (!signals.cwdChanged) signals.documentCwd = cwd;
    } else if (grant && (event.type === 'workspace-root/change' || event.type === 'working-directory/change')) {
      const local = event.data?.host === undefined && typeof event.data?.cwd === 'string' ? event.data.cwd : '';
      signals.cwdChanged = true;
      if (signals.checklist?.length && signals.todoCwd === undefined) signals.todoCwd = local;
      if (signals.nativeDocumentPath && signals.documentCwd === undefined) signals.documentCwd = local;
    } else if (includeMessages && signals.messages.length < messageLimit) {
      const isUser = event.type === 'user/message' && event.data?.source?.kind === 'user';
      const isAssistant = event.type === 'assistant/message' && event.data?.interrupted !== true;
      if (!isUser && !isAssistant) continue;
      const text = textBlocks(isUser ? event.data.content : event.data?.message?.content);
      if (!text.trim()) continue;
      const time = Number.isFinite(event.time) ? event.time : Number(clock());
      signals.messages.push({id: `${id}:${event.seq}`, role: isUser ? 'user' : 'assistant', text, createdAt: new Date(time).toISOString()});
    }
  }
  return events.at(-1)?.seq;
}

const isDescendant = (root, target) => target !== root && target.startsWith(root.endsWith(sep) ? root : root + sep);
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function readPresentedMarkdown({grant, cwd, docPath, contextMode, workspaceAccess, snapshot, maxBytes = markdownLimit}) {
  let fd;
  try {
    if (!grant || !docPath || contextMode === 'curated_only' || workspaceAccess.authorizeSync(snapshot) !== true) return null;
    const grantStat = lstatSync(grant.root);
    if (!grantStat.isDirectory()) return null;
    const root = realpathSync(grant.root);
    // macOS exposes /tmp and /var as system aliases under /private.
    const systemAlias = process.platform === 'darwin' && /^\/(?:tmp|var)\//.test(grant.root) && root === '/private' + grant.root;
    if (root !== grant.root && !systemAlias) return null;
    const candidate = resolve(cwd, docPath);
    const target = isDescendant(grant.root, candidate) ? resolve(root, relative(grant.root, candidate)) : candidate;
    const parent = dirname(target);
    if (!isDescendant(root, target) || realpathSync(parent) !== parent) return null;
    const expected = lstatSync(target);
    if (!expected.isFile() || expected.nlink !== 1 || expected.size > maxBytes) return null;
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes || !sameFile(expected, opened)) return null;
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (length !== opened.size || after.size !== opened.size || after.nlink !== 1 ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
      !sameFile(grantStat, lstatSync(grant.root)) || realpathSync(grant.root) !== root ||
      realpathSync(parent) !== parent || !sameFile(opened, lstatSync(target)) ||
      workspaceAccess.authorizeSync(snapshot) !== true) return null;
    return buffer.subarray(0, length).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function projectMuseDossier(row, grant, messages = [], nativeOverlay = {}, metadata = {}) {
  const archived = row.state === 'handled';
  const rowDocMarkdown = row.artifact?.kind === 'doc' ? row.artifact.markdown : null;
  const artifactMarkdown = nativeOverlay.markdown ?? rowDocMarkdown;
  const checklist = artifactMarkdown ? [] : (Array.isArray(nativeOverlay.checklist) ? nativeOverlay.checklist : []);
  const artifactKind = artifactMarkdown ? 'doc' : checklist.length > 0 ? 'todo' : 'none';
  // Projection only. A completed consultation is neither a live task nor a
  // user-confirmed completion. Unknown transcript coverage stays visible.
  const historyOnly = row.state === 'done' && Boolean(row.turnAssistant?.trim()) && !row.needs &&
    !row.followup && !row.snoozeUntil && (!metadata.origin || metadata.origin === 'user') &&
    nativeOverlay.checkedForWork === true && !nativeOverlay.hasDeliverables &&
    !artifactMarkdown && !checklist.some(item => !item.checked);
  const status = archived || (row.state === 'done' && artifactMarkdown) ? 'done'
    : ['needs_you', 'stuck'].includes(row.state) ? 'wait'
    : row.state === 'doing' && metadata.origin !== 'proactive_prebake' ? 'run' : 'quiet';
  return {
    id: row.sessionId, title: row.title || '工作会话', summary: row.what, whyHere: row.what,
    workspaceTitle: cleanWorkspace(row.projectLabel) || cleanWorkspace(grant.label) || cleanWorkspace(basename(grant.root)) || '工作区',
    state: row.state, status, statusLabel: archived ? '已办妥' : statusLabels[status], archived,
    ...(row.state === 'needs_you' && row.needs?.kind === 'approval'
      ? {pendingApproval: {id: row.needs.id ?? null, callId: row.needs.callId ?? null}} : {}),
    ...(historyOnly ? {historyOnly: true} : {}),
    artifactKind, artifactMarkdown, checklist,
    artifactWordCount: artifactMarkdown ? [...artifactMarkdown.trim().matchAll(/\p{Script=Han}|[\p{L}\p{N}]+/gu)]
      .reduce((count, [word]) => count + (/\p{Script=Han}/u.test(word) ? [...word].length : 1), 0) : null,
    progress: checklist.length ? checklist.filter(item => item.checked).length / checklist.length : artifactMarkdown ? 1 : null,
    draftText: artifactMarkdown, updatedAt: row.lastEventAt, category: 'work', source: row.sessionId,
    timeline: [], messages, origin: metadata.origin ?? 'user',
    ...(metadata.prebakeTrigger ? {prebakeTrigger: metadata.prebakeTrigger} : {}),
  };
}

export function createMuseSessionHost({ctx, ledger, workspaceAccess, foregroundSession, isForeground, canRun,
  signal: lifecycle, clock = () => new Date(), onChange = () => {}, waitForLedger = () => {}, readForegroundIds,
  getPrebakeMetadata = () => null, mutatePrebake}) {
  const controller = () => ctx.get('sessionController', false);
  const pending = new Set();
  const undo = new Map();
  const mobileAdmissions = new Map();
  const nativeRequests = new Map();

  async function scope(id) {
    if (typeof id !== 'string' || /^family[_-]/.test(id) || isButlerId(id)) return null;
    const [snapshot, state] = await Promise.all([workspaceAccess.capture(), ledger.internal()]);
    const row = state.sessions.find(item => item.sessionId === id);
    const grant = row && grantForCwd(row.root, snapshot.grants);
    if (!grant || !workspaceAccess.authorizeSync(snapshot) || await isForeground(id)) return null;
    await workspaceAccess.assertCurrent(snapshot);
    return {row, grant, snapshot};
  }

  async function nativeHeader(id, signal) {
    const persistence = ctx.get('sessionPersistence', false);
    const stat = await persistence?.stat?.(id, {signal});
    const header = stat?.header;
    if (header?.id !== id || !isProjectSessionHeader(header) || stat.formatStatus === 'migration-required' ||
      typeof header.cwd !== 'string') return null;
    return header;
  }

  const canInspect = api => typeof api?.projections === 'function' && typeof api?.page === 'function';

  async function inspectSession(id, permits, signal = AbortSignal.timeout(8000), {includeMessages = true, selected} = {}) {
    try {
      const api = controller();
      if (!canInspect(api) || signal.aborted) return emptyTranscript();
      const header = await nativeHeader(id, signal);
      if (!header || !await permits(header)) return emptyTranscript();
      const projection = await api.projections({sessionId: id}, signal);
      const cwd = projection?.values?.workingDirectory;
      if (projection?.kind !== 'sequenced' || !Number.isSafeInteger(projection.asOfSeq) ||
        projection.asOfSeq < 0 || projection.values?.workingDirectoryHost != null || typeof cwd !== 'string' ||
        (cwd !== header.cwd && (!selected || !await permits({...header, cwd})))) return emptyTranscript();
      const contextMode = selected?.snapshot.contextMode;
      const grant = selected?.grant;
      const includeDocument = grant && contextMode !== 'curated_only';
      const signals = {messages: []};
      let checkedForWork = false;
      let beforeSeq;
      // The host caps pages by messages, so native events may precede the newest page.
      while (true) {
        signal.throwIfAborted();
        const page = await api.page({
          address: {kind: 'session', sessionId: id}, throughSeq: projection.asOfSeq, maxMessages: messageLimit,
          ...(beforeSeq === undefined ? {} : {beforeSeq}),
        }, signal);
        if (!Array.isArray(page?.records)) return emptyTranscript();
        const firstSeq = extractTranscriptSignals(compactHistoryEvents(page.records), {
          id, cwd, grant, contextMode, throughSeq: projection.asOfSeq, beforeSeq: beforeSeq ?? Infinity, includeMessages, clock,
        }, signals);
        const needsChecklist = grant && (signals.todoAt === undefined ||
          (signals.checklist.length > 0 && signals.todoCwd === undefined));
        const needsDocument = includeDocument && (signals.documentAt === undefined ||
          (signals.nativeDocumentPath && signals.documentCwd === undefined));
        const needsMessages = includeMessages && signals.messages.length < messageLimit;
        if (page.hasMore === false && firstSeq !== undefined) checkedForWork = true;
        if (!page.hasMore || !firstSeq || !(needsChecklist || needsDocument || needsMessages)) break;
        beforeSeq = firstSeq;
      }
      const current = await nativeHeader(id, signal);
      if (current?.cwd !== header.cwd || !await permits(current) || signal.aborted) return emptyTranscript();
      const permitsArtifactCwd = cwd => grant && grantForCwd(cwd, selected.snapshot.grants)?.root === grant.root;
      const documentCwd = signals.documentCwd ?? header.cwd;
      const markdown = signals.nativeDocumentPath && permitsArtifactCwd(documentCwd) ? readPresentedMarkdown({
        grant, cwd: documentCwd, docPath: signals.nativeDocumentPath, contextMode,
        workspaceAccess, snapshot: selected.snapshot,
      }) : null;
      const checklist = permitsArtifactCwd(signals.todoCwd ?? header.cwd) ? signals.checklist ?? [] : [];
      return {messages: signals.messages.reverse(), checklist, markdown,
        checkedForWork: checkedForWork && (!signals.checklist?.length || checklist.length > 0),
        hasDeliverables: signals.hasDeliverables === true};
    } catch {
      return emptyTranscript();
    }
  }

  const workspacePermits = selected => async header => {
    await workspaceAccess.assertCurrent(selected.snapshot);
    return grantForCwd(header.cwd, selected.snapshot.grants)?.root === selected.grant.root;
  };

  async function readSession(id) {
    try {
      const selected = await scope(id);
      if (!selected || getPrebakeMetadata(id)?.hidden) return null;
      const transcript = await inspectSession(id, workspacePermits(selected), undefined, {selected});
      await workspaceAccess.assertCurrent(selected.snapshot);
      const metadata = getPrebakeMetadata(id);
      return metadata?.hidden ? null : projectMuseDossier(selected.row, selected.grant, transcript.messages, transcript, metadata ?? {});
    } catch { return null; }
  }

  async function readForegroundMessages() {
    const id = await foregroundSession();
    if (!id || /^family[_-]/.test(id) || isButlerId(id) || typeof controller()?.page !== 'function') return undefined;
    const {messages} = await inspectSession(id, async () => !lifecycle?.aborted && await foregroundSession() === id);
    return messages;
  }

  async function snapshot({includeMessages = false} = {}) {
    try {
      const [access, state, foreground] = await Promise.all([
        workspaceAccess.capture(), ledger.internal(),
        readForegroundIds?.() ?? foregroundSession().then(id => new Set([id])),
      ]);
      const entries = state.sessions.flatMap(row => {
        if (foreground.has(row.sessionId) || /^family[_-]/.test(row.sessionId) || isButlerId(row.sessionId) || getPrebakeMetadata(row.sessionId)?.hidden) return [];
        const grant = grantForCwd(row.root, access.grants);
        return grant ? [{row, grant, snapshot: access}] : [];
      });
      const dossiers = [];
      if (canInspect(controller())) {
        // Bound simultaneous transcript reads. A delayed session cannot flood
        // the host with one request for every row in a large workspace.
        const signal = AbortSignal.timeout(8000);
        for (let offset = 0; offset < entries.length; offset += 8) {
          dossiers.push(...await Promise.all(entries.slice(offset, offset + 8).map(async selected => {
            const transcript = await inspectSession(selected.row.sessionId, workspacePermits(selected), signal, {includeMessages, selected});
            const metadata = getPrebakeMetadata(selected.row.sessionId);
            return metadata?.hidden ? null : projectMuseDossier(selected.row, selected.grant, transcript.messages, transcript, metadata ?? {});
          })));
        }
      } else {
        for (const entry of entries) dossiers.push(projectMuseDossier(entry.row, entry.grant, undefined, undefined,
          getPrebakeMetadata(entry.row.sessionId) ?? {}));
      }
      await workspaceAccess.assertCurrent(access);
      const visible = dossiers.filter(row => row && !getPrebakeMetadata(row.id)?.hidden);
      const parsedClockMs = new Date(clock()).getTime();
      const nowMs = Number.isFinite(parsedClockMs) ? parsedClockMs : Date.now();
      visible.sort((a, b) => Number(b.origin === 'proactive_prebake') - Number(a.origin === 'proactive_prebake') ||
        dossierStatusRank(a, nowMs) - dossierStatusRank(b, nowMs) || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      const carouselCards = visible.filter(row => !row.archived && !row.historyOnly);
      return {dossiers: visible, carouselCards, todayFocus: carouselCards[0] ?? null};
    } catch { return {dossiers: [], carouselCards: [], todayFocus: null}; }
  }

  async function act({id, action, previous} = {}) {
    if (action === 'toggle_checklist') return {ok: false, error: '执行步骤由会话自动推进，请在对话中直接回复。'};
    if (!await canRun()) return {ok: false, error: 'Dot 已暂停，请恢复后再修改会话。'};
    const selected = await scope(id).catch(() => null);
    if (!selected) return stale();
    const {row, snapshot} = selected;
    await workspaceAccess.assertCurrent(snapshot);
    const authorize = () => workspaceAccess.authorizeSync(snapshot);
    const metadata = getPrebakeMetadata(id);
    if (metadata?.hidden) return stale();
    if (['adopt_prebake', 'dismiss_prebake', 'restore_prebake'].includes(action)) {
      const origin = action === 'restore_prebake' ? 'adopted_prebake' : 'proactive_prebake';
      if (metadata?.origin !== origin || typeof mutatePrebake !== 'function') return stale();
      const result = await mutatePrebake({id, action, authorize});
      if (!result?.ok) return result;
      onChange();
      if (action === 'adopt_prebake') return {ok: true, text: '已采纳预办，转入在办。', undoState: {id, kind: action}};
      if (action === 'restore_prebake') return {ok: true, text: '已撤回采纳，回到预办。'};
      return result;
    }
    if (action === 'complete') {
      const result = await ledger.setState(id, 'handled', {...row, authorize}, {archive: true});
      if (!result.changed) return stale();
      onChange();
      return {ok: true, undoState: {id, root: row.root, state: 'handled', revision: result.rowRevision}};
    }
    if (action === 'reopen' || action === 'undo') {
      if (row.state !== 'handled' || (action === 'undo' && previous?.id !== id)) return stale();
      const result = await ledger.restoreState(id, null, {...(action === 'undo' ? previous : row), authorize});
      if (!result.changed) return stale();
      onChange();
      return {ok: true};
    }
    return {ok: false, error: '这项操作暂不适用于当前会话。'};
  }

  async function desktopAct(input) {
    if (input?.action === 'restore_prebake') return stale();
    const {undoState, ...result} = await act(input);
    if (!undoState) return result;
    const now = Number(clock());
    for (const [token, entry] of undo) if (entry.until < now) undo.delete(token);
    const undoToken = randomUUID();
    undo.set(undoToken, {until: now + undoWindow, previous: undoState});
    return {...result, undoToken, undoExpiresAt: new Date(now + undoWindow).toISOString()};
  }

  async function desktopUndo({undoToken} = {}) {
    const entry = undo.get(undoToken);
    undo.delete(undoToken);
    if (!entry || entry.until <= Number(clock())) return stale();
    return act({id: entry.previous.id, action: entry.previous.kind === 'adopt_prebake' ? 'restore_prebake' : 'undo', previous: entry.previous});
  }

  async function replySession({id, text} = {}) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.length > 4000) return {ok: false, error: '请输入 1 到 4000 字的回复。'};
    const selected = await scope(id).catch(() => null);
    if (!selected || selected.row.state === 'handled' || getPrebakeMetadata(id)?.hidden || !await canRun()) return stale();
    const failure = '消息发送未完成，可打开完整会话查看。';
    try {
      let res = await gateway.prompt({sessionId: id, text: trimmed, operationId: randomUUID(), signal: lifecycle});
      if (res?.fallbackHeadless || res?.status === 503) res = await streamChat({sessionId: id, text: trimmed});
      if (!res?.ok) return {ok: false, error: res?.error || failure};
      onChange();
      const session = await readSession(id);
      return {ok: true, reply: res.reply ?? '', session, text: '已发往该事项会话。'};
    } catch { return {ok: false, error: failure}; }
  }

  async function approveSession({id, approvalId, callId} = {}) {
    const fallback = {ok: false, fallback: 'open_session', sessionId: id, error: '当前宿主需在完整会话中批准。'};
    const currentRequest = async () => {
      const selected = await scope(id).catch(() => null);
      const needs = selected?.row.needs;
      if (selected?.row.state !== 'needs_you' || needs?.kind !== 'approval' || getPrebakeMetadata(id)?.hidden ||
        !await canRun() || !workspaceAccess.authorizeSync(selected.snapshot) ||
        (approvalId != null && approvalId !== needs.id) || (callId != null && callId !== needs.callId)) return null;
      return needs;
    };
    const needs = await currentRequest();
    if (!needs) return stale();
    if (!needs.id && !needs.callId) return fallback;
    const signal = lifecycle ?? AbortSignal.timeout(8000);
    const result = await gateway.control({sessionId: id, action: 'approve', approvalId: needs.id, callId: needs.callId, signal})
      .catch(() => null);
    if (!result?.ok) {
      // The approvals service is host-wide. Only settle the same ledger request after the gateway attempt.
      const current = await currentRequest();
      if (!current?.id || current.id !== needs.id || current.callId !== needs.callId ||
          gateway.approvalStale(id, current.id, current.callId)) return fallback;
      const approvals = ctx.get('approvals', false);
      const decide = approvals?.decide ?? approvals?.resolve ?? approvals?.respond;
      if (typeof decide !== 'function') return fallback;
      try {
        const accepted = await decide.call(approvals, current.id, 'allow-once');
        if (accepted !== true && accepted?.ok !== true) return fallback;
      } catch { return fallback; }
    }
    await waitForLedger();
    onChange();
    return {ok: true, approvedSessionId: id, text: '已允许一次，事项继续推进。'};
  }

  async function artifactFor(agent, artifact) {
    const id = agent?.id;
    if (typeof id !== 'string' || agent?.session?.id !== id ||
      !isProjectSessionHeader(agent.session.header) || !await canRun()) return null;
    const selected = await scope(id);
    if (!selected || selected.row.state === 'handled' ||
      grantForCwd(effectiveCwd(ctx, agent), selected.snapshot.grants)?.root !== selected.grant.root) return null;
    if (artifact === undefined) {
      return selected.row.artifact?.kind === 'doc' ? selected.row.artifact : {kind: 'none'};
    }
    if (artifact?.kind !== 'doc') return null;
    await workspaceAccess.assertCurrent(selected.snapshot);
    const result = await ledger.setArtifact(id, artifact, {...selected.row,
      authorize: () => workspaceAccess.authorizeSync(selected.snapshot)});
    if (!result.changed && JSON.stringify(selected.row.artifact) !== JSON.stringify(artifact)) return null;
    onChange();
    return artifact;
  }

  async function streamChat({sessionId, text, onEvent, signal, operationId, native, prepared}) {
    if (!await canRun()) return {ok: false, error: 'Dot 已暂停，请先恢复。'};
    const id = sessionId || await foregroundSession();
    if (!id || /^family[_-]/.test(id)) return {ok: false, error: '请先在电脑上选择 Dot 会话。'};
    if (pending.has(id)) return {ok: false, error: '本会话正在回复，请稍后再试。'};
    pending.add(id);
    try {
      const selected = sessionId ? prepared ?? await scope(id) : null;
      if (sessionId && (!selected || selected.row?.state === 'handled' || getPrebakeMetadata(id)?.hidden)) return stale();
      const timeoutSignal = AbortSignal.timeout(600_000);
      const cancelled = AbortSignal.any([lifecycle, timeoutSignal, ...(signal ? [signal] : [])].filter(Boolean));
      const getAgent = () => ctx.get('agents', false)?.get?.(id);
      let agent = getAgent();
      if (!agent && native && !prepared) return {ok: false, status: 404, fallbackHeadless: true};
      if (!agent) {
        const header = await nativeHeader(id, cancelled);
        if (!header || (selected && grantForCwd(header.cwd, selected.snapshot.grants)?.root !== selected.grant.root)) return stale();
        if (cancelled.aborted || (selected ? !workspaceAccess.authorizeSync(selected.snapshot) : await foregroundSession() !== id)) return stale();
        const activated = await controller()?.resolveAgent?.(id);
        agent = activated?.agent;
      }
      if (agent?.id !== id || agent?.session?.id !== id || typeof agent.followup !== 'function' ||
        agent.status !== 'idle' || !isProjectSessionHeader(agent.session.header)) return {ok: false, error: '会话暂不能接收消息，请稍后再试。'};
      const cwd = effectiveCwd(ctx, agent);
      const inScope = () => !cancelled.aborted &&
        (!selected || (workspaceAccess.authorizeSync(selected.snapshot) &&
          grantForCwd(effectiveCwd(ctx, agent), selected.snapshot.grants)?.root === selected.grant.root));
      if (!cwd || !inScope() || (!selected && await foregroundSession() !== id)) return stale();
      if (!inScope() || cancelled.aborted || agent.status !== 'idle') return stale();
      function recordAdmission(message) {
        mobileAdmissions.set(message.id, id);
        if (mobileAdmissions.size > 200) mobileAdmissions.delete(mobileAdmissions.keys().next().value);
      }
      const message = native ? null : createUserMessage({content: [{type: 'text', text}], source: {kind: 'user'}});
      if (message) recordAdmission(message);
      const followLifetime = new AbortController();
      const followSignal = AbortSignal.any([cancelled, followLifetime.signal]);
      let follow;
      if (native) {
        follow = (await native.stream('session', 'follow', {request: {address: {kind: 'session', sessionId: id},
          maxMessages: 1, assistantStream: true}}, followSignal))[Symbol.asyncIterator]();
        try {
          if ((await follow.next()).value?.type !== 'snapshot') {
            followLifetime.abort();
            await follow.return?.();
            return stale();
          }
        } catch (error) {
          followLifetime.abort();
          void follow.return?.().catch(() => {});
          throw error;
        }
      }
      const result = await new Promise(resolve => {
        let turn = null;
        let mixed = false;
        let settled = false;
        let sideEffect = false;
        const completed = [];
        let attempt = null;
        const disposers = [];
        const competingTurns = new Set();
        const toolCalls = new Map();
        const emitText = createWireTextStream(delta => onEvent?.({type: 'text_delta', delta}));
        const finish = result => {
          if (settled) return;
          settled = true;
          cancelled.removeEventListener('abort', abort);
          followLifetime.abort();
          for (const dispose of disposers) if (typeof dispose === 'function') dispose();
          resolve(result);
        };
        const abort = () => finish(timeoutSignal.aborted && !signal?.aborted && !lifecycle?.aborted
          ? {ok: false, code: 'turn_timeout', error: '后台仍在继续推进，稍后可打开会话查看结果。'}
          : {ok: false, error: '等候回复已结束，可打开原会话查看进展。'});
        const matchesInput = input => native ? input?.source?.rpcId === operationId : input?.id === message.id;
        const isCompetingUserInput = input => Boolean(input && [undefined, 'user', 'prompt'].includes(input.source?.kind));
        if (native) disposers.push(ctx.on('agent/inbox/inserted', payload => {
          if (payload?.agent === agent && matchesInput(payload.message)) recordAdmission(payload.message);
        }));
        disposers.push(ctx.on('agent/inbox/claimed', payload => {
          if (payload?.agent !== agent || !Number.isSafeInteger(payload.turn)) return;
          if (matchesInput(payload.message)) {
            turn = payload.turn;
            mixed ||= competingTurns.has(turn);
          } else if (isCompetingUserInput(payload.message)) {
            competingTurns.add(payload.turn);
            mixed ||= payload.turn === turn;
          }
        }));
        const consumeAssistantFrame = frame => {
          if (turn === null || !frame) return;
          if (!inScope() || mixed) return finish(stale());
          if (frame.type === 'start' && frame.turn === turn) {
            attempt = {id: frame.attemptId, revision: frame.revision, text: ''};
          } else if (frame.type === 'chunk' && attempt?.id === frame.attemptId &&
            attempt.revision === frame.revision && frame.chunk?.type === 'text-delta' &&
            typeof frame.chunk.text === 'string' && frame.chunk.text) {
            sideEffect = true;
            emitText(!attempt.text && completed.length ? `\n${frame.chunk.text}` : frame.chunk.text);
            attempt.text += frame.chunk.text;
          }
        };
        const consumeSessionEvent = event => {
          if (turn === null || event?.data?.turn !== turn) return;
          if (!inScope() || mixed) return finish(stale());
          if (event.type === 'assistant/message' && event.data.interrupted !== true) {
            const chunk = textBlocks(event.data.message?.content);
            if (!chunk) return;
            sideEffect = true;
            if (!attempt?.text) emitText(completed.length ? `\n${chunk}` : chunk);
            else if (chunk.startsWith(attempt.text)) emitText(chunk.slice(attempt.text.length));
            emitText('', true);
            completed.push(chunk);
            attempt = null;
          } else if (event.type === 'turn/end') {
            const reason = event.data.reason?.kind;
            if (reason === 'completed') {
              return finish({ok: true, reply: completed.join('\n')});
            }
            const failure = event.data?.reason?.error ?? event.data?.reason?.failure;
            const failureCode = typeof failure?.code === 'string' ? failure.code : '';
            if (reason === 'error' && ['TRANSPORT', 'TIMEOUT', 'SERVER', 'EMPTY_RESPONSE', 'RATE_LIMIT', 'AUTH', 'UNAUTHORIZED'].includes(failureCode)) {
              if (failureCode === 'RATE_LIMIT') {
                return finish({
                  ok: false,
                  code: 'llm_rate_limit',
                  error: '电脑端模型请求较密集，请稍后再试。',
                  ...(!sideEffect ? {fallbackHeadless: true} : {}),
                });
              }
              return finish({
                ok: false,
                code: 'llm_transport_failed',
                error: '电脑端模型连接暂时中断，请稍后再试。',
                ...(!sideEffect ? {fallbackHeadless: true} : {}),
              });
            }
            if (reason === 'aborted') {
              return finish({
                ok: false,
                code: 'turn_aborted',
                error: isButlerId(id) ? '本轮对话已中断，请重发一次。' : '本轮已中断，可重发或打开原会话查看。',
              });
            }
            return finish({
              ok: false,
              code: reason || 'turn_incomplete',
              error: isButlerId(id) ? '本轮未能完成回复，请稍后再试。' : '本轮已暂停，请打开原会话查看进展。',
            });
          } else if (event.type === 'tool/call') {
            sideEffect = true;
            const rawCallId = event.data?.callId ?? event.data?.id ?? event.data?.call?.id;
            const callId = typeof rawCallId === 'string' ? rawCallId.trim().slice(0, 80) : '';
            const rawTool = event.data?.toolName ?? event.data?.name ?? event.data?.call?.toolName;
            const step = typeof rawTool === 'string'
              ? rawTool.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : '';
            const detail = step
              ? safeToolDetail(step, event.data?.arguments ?? event.data?.input ?? event.data?.call?.arguments) : '';
            if (callId && step) toolCalls.set(callId, step);
            if (step) {
              onEvent?.({
                type: 'tool_start',
                step,
                ...(callId ? {callId} : {}),
                ...(detail ? {detail} : {}),
              });
            }
          } else if (event.type === 'tool/result') {
            if (event.surfaceOp && event.surfaceOp !== 'append') return;
            const rawCallId = event.data?.message?.toolCallId ?? event.data?.callId ?? event.data?.toolCallId;
            const callId = typeof rawCallId === 'string' ? rawCallId.trim().slice(0, 80) : '';
            const rawTool = event.data?.toolName ?? event.data?.name ?? event.data?.call?.toolName
              ?? (callId ? toolCalls.get(callId) : '');
            const step = typeof rawTool === 'string'
              ? rawTool.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : '';
            const failed = event.data?.message?.isError === true || Boolean(event.data?.error);
            if (step || callId) {
              onEvent?.({
                type: 'tool_done',
                ...(step ? {step} : {}),
                ...(callId ? {callId} : {}),
                status: failed ? 'error' : 'completed',
              });
            }
          }
        };
        if (!native) {
          disposers.push(ctx.on('agent/assistant-stream', ({agent: source, frame} = {}) => {
            if (source === agent) consumeAssistantFrame(frame);
          }));
          disposers.push(ctx.on('session/event', (session, event) => {
            if (session === agent.session) consumeSessionEvent(event);
          }));
        }
        cancelled.addEventListener('abort', abort, {once: true});
        if (!inScope()) return abort();
        if (native) {
          nativeRequests.set(operationId, id);
          void (async () => {
            while (!settled) {
              const next = await follow.next();
              if (next.done) break;
              if (next.value?.type === 'assistant-stream') consumeAssistantFrame(next.value.frame);
              if (next.value?.type === 'event') consumeSessionEvent(next.value.event);
            }
            if (!settled) finish(stale());
          })().catch(() => finish(stale())).finally(() => follow.return?.()).catch(() => {});
          void native.invoke('session', 'prompt', {request: {sessionId: id, requestId: operationId,
            mode: 'queue', content: [{type: 'text', text}]}}, cancelled).then(result => {
            if (result?.accepted !== true) finish(stale());
          }).catch(() => finish(stale()));
        } else {
          try { agent.followup(message); } catch { finish(stale()); }
        }
      });
      if (!inScope()) return stale();
      await waitForLedger();
      return inScope() ? result : stale();
    } catch {
      return stale();
    } finally {
      pending.delete(id);
      nativeRequests.delete(operationId);
    }
  }

  async function gatewaySession(sessionId, signal) {
    const foregroundId = await foregroundSession();
    const id = sessionId || foregroundId;
    if (typeof id !== 'string' || /^family[_-]/.test(id) || getPrebakeMetadata(id)?.hidden) return null;
    const isMobileWorker = typeof id === 'string' && /^dot-mobile-[A-Za-z0-9._-]+$/.test(id) && id.length <= 200;
    if ((isButlerId(id) || isMobileWorker) && id !== foregroundId) {
      const selected = isMobileWorker ? await scope(id) : null;
      if (selected && selected.row.state !== 'handled') {
        const allowed = async () => {
          if (signal?.aborted || lifecycle?.aborted || getPrebakeMetadata(id)?.hidden) return false;
          const agent = ctx.get('agents', false)?.get?.(id);
          return workspaceAccess.authorizeSync(selected.snapshot) && !await isForeground(id) &&
            (!agent || grantForCwd(effectiveCwd(ctx, agent), selected.snapshot.grants)?.root === selected.grant.root);
        };
        const header = await nativeHeader(id, signal);
        if (header && grantForCwd(header.cwd, selected.snapshot.grants)?.root === selected.grant.root && await allowed()) {
          const live = ctx.get('agents', false)?.get?.(id);
          return {id, allowed, needs: selected.row.needs, cwd: header.cwd, foreground: false, butler: false,
            prepared: {grant: selected.grant, snapshot: selected.snapshot}, live: live?.id === id && live.session?.id === id};
        }
      }
      const access = await workspaceAccess.capture();
      if (access.contextMode !== 'full_local' || !workspaceAccess.authorizeSync(access)) return null;
      const header = await nativeHeader(id, signal);
      const grant = header && grantForCwd(header.cwd, access.grants);
      if (!header || !grant || header.cwd !== grant.root || !isProjectSessionHeader(header)) return null;
      await workspaceAccess.assertCurrent(access);
      const allowed = async () => !signal?.aborted && !lifecycle?.aborted &&
        workspaceAccess.authorizeSync(access) && await canRun();
      if (!await allowed()) return null;
      const live = ctx.get('agents', false)?.get?.(id);
      return {id, allowed, needs: null, cwd: header.cwd, foreground: false, butler: isButlerId(id),
        prepared: {grant, snapshot: access}, live: live?.id === id && live.session?.id === id};
    }
    const selected = id === foregroundId ? null : await scope(id);
    if (id !== foregroundId && (!selected || selected.row.state === 'handled')) {
      if (isButlerId(id)) return null;
      const access = await workspaceAccess.capture();
      if (access.contextMode !== 'full_local' || !workspaceAccess.authorizeSync(access) || await isForeground(id)) return null;
      const header = await nativeHeader(id, signal);
      const grant = header && grantForCwd(header.cwd, access.grants);
      if (!header || !grant || !isProjectSessionHeader(header)) return null;
      await workspaceAccess.assertCurrent(access);
      const allowed = async () => {
        if (signal?.aborted || lifecycle?.aborted || getPrebakeMetadata(id)?.hidden) return false;
        const agent = ctx.get('agents', false)?.get?.(id);
        return workspaceAccess.authorizeSync(access) && !await isForeground(id) && await canRun() &&
          (!agent || grantForCwd(effectiveCwd(ctx, agent), access.grants)?.root === grant.root);
      };
      if (!await allowed()) return null;
      const live = ctx.get('agents', false)?.get?.(id);
      return {id, allowed, needs: selected?.row.needs ?? null, cwd: header.cwd, foreground: false, butler: false,
        prepared: {grant, snapshot: access}, live: live?.id === id && live.session?.id === id};
    }
    const allowed = async () => {
      if (signal?.aborted || lifecycle?.aborted || getPrebakeMetadata(id)?.hidden) return false;
      if (!selected) return await foregroundSession() === id;
      const agent = ctx.get('agents', false)?.get?.(id);
      return workspaceAccess.authorizeSync(selected.snapshot) && !await isForeground(id) &&
        (!agent || grantForCwd(effectiveCwd(ctx, agent), selected.snapshot.grants)?.root === selected.grant.root);
    };
    const header = await nativeHeader(id, signal);
    if (!header || (selected && grantForCwd(header.cwd, selected.snapshot.grants)?.root !== selected.grant.root) ||
      !await allowed()) return null;
    const live = ctx.get('agents', false)?.get?.(id);
    return {id, allowed, needs: selected?.row.needs, cwd: header.cwd, foreground: !selected,
      live: live?.id === id && live.session?.id === id};
  }

  async function createGatewaySession({cwd, sessionId: requestedId, butler = false, agentPreset = null, signal}) {
    if (butler && requestedId != null && !isButlerId(requestedId)) return null;
    const snapshot = await workspaceAccess.capture();
    const grant = grantForCwd(cwd, snapshot.grants);
    const api = controller();
    if (!grant || cwd !== grant.root || snapshot.contextMode !== 'full_local' ||
      typeof api?.create !== 'function' || realpathSync(cwd) !== cwd) return null;
    const isMobileReq = typeof requestedId === 'string' && /^dot-mobile-[A-Za-z0-9._-]+$/.test(requestedId) && requestedId.length <= 200;
    const id = butler && isButlerId(requestedId)
      ? requestedId
      : (!butler && isMobileReq ? requestedId : `dot-mobile-${randomUUID()}`);
    const allowed = () => !signal?.aborted && !lifecycle?.aborted && workspaceAccess.authorizeSync(snapshot);
    await workspaceAccess.assertCurrent(snapshot);
    if (!allowed() || !await canRun()) return null;
    const resolvedPreset = agentPreset === 'cordis' ? 'cordis' : 'standard';
    const created = await api.create({sessionId: id, cwd, ...(butler ? {} : {agentPreset: resolvedPreset})}, signal);
    if (created?.sessionId !== id || !allowed()) return null;
    return {id, cwd, allowed, butler: Boolean(butler), prepared: {grant, snapshot}};
  }

  const gateway = createNativeMuseGateway({ctx, lifecycle, canRun, foregroundSession, gatewaySession, createSession: createGatewaySession, ledger, streamChat});
  return {snapshot, readSession, replySession, approveSession, readForegroundMessages, act, desktopAct, desktopUndo, streamChat, artifactFor, gateway,
    isMobileAdmission: (id, messageId, requestId) => mobileAdmissions.get(messageId) === id || nativeRequests.get(requestId) === id};
}
