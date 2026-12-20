import {basename} from 'node:path';
import {z} from 'zod';

const noResult = {ok: false, error: '桌面会话状态已变化，请刷新后再试。'};
const unavailable = {ok: false, status: 503, fallbackHeadless: true, error: '桌面会话服务不可用。'};
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
const isButlerId = value => typeof value === 'string' && /^dot-butler-[A-Za-z0-9._-]+$/.test(value) && value.length <= 200;
const isMobileWorkerId = value => typeof value === 'string' && /^dot-mobile-[A-Za-z0-9._-]+$/.test(value) && value.length <= 200;
const cleanLine = (value, max = 240) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : '';
function cleanQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 6).map((item, idx) => {
    if (!isRecord(item)) return null;
    const id = validId(item.id) ? item.id.trim() : `q-${idx + 1}`;
    const prompt = cleanLine(item.question ?? item.prompt ?? item.title ?? item.label ?? '', 260);
    const header = cleanLine(item.header ?? '', 80);
    const options = Array.isArray(item.options)
      ? item.options.slice(0, 10).map((opt, optIdx) => {
          if (typeof opt === 'string') {
            const label = cleanLine(opt, 120);
            return label ? {id: label, label} : null;
          }
          if (!isRecord(opt)) return null;
          const label = cleanLine(opt.label ?? opt.title ?? opt.value ?? '', 120);
          const optId = validId(opt.id) ? opt.id.trim() : (validId(opt.value) ? opt.value.trim() : (label || `opt-${optIdx + 1}`));
          const description = cleanLine(opt.description ?? '', 180);
          return label ? {id: optId, label, ...(description ? {description} : {})} : null;
        }).filter(Boolean)
      : [];
    if (!prompt && options.length === 0) return null;
    return {
      id,
      ...(header ? {header} : {}),
      prompt: prompt || header || '请确认选项',
      options,
      multiple: item.multiple === true || item.multiSelect === true,
      allowCustom: item.allowCustom !== false,
    };
  }).filter(Boolean);
}
const timingFields = {after_seconds: 'after', at: 'at', every_seconds: 'every', daily: 'daily', weekly: 'weekly', cron: 'cron', rrule: 'rrule'};
const createRequest = z.object({title: z.string().trim().min(1).max(120), prompt: z.string().min(1).max(20_000)
  .refine(text => Boolean(text.trim()))});
const questionAnswer = z.object({answers: z.array(z.object({id: z.string().min(1).max(200),
  selected: z.array(z.string()).max(100), custom: z.string().max(20_000).optional()}).strict()).min(1).max(100)}).strict();

function scheduleInput(input) {
  const request = input.request ?? input.schedule;
  if (!isRecord(request)) return null;
  const details = createRequest.safeParse(request);
  const typed = isRecord(request.timing);
  const source = typed ? request.timing : request;
  const selectors = Object.keys(timingFields).filter(key => Object.hasOwn(source, key));
  if (!details.success || selectors.length !== 1) return null;
  const selector = selectors[0];
  const kind = timingFields[selector];
  if (typed && (source.kind !== kind || Object.keys(source).length !== 2)) return null;
  const sessionId = input.sessionId ?? request.sessionId ?? request.target?.sessionId;
  if (sessionId != null && !validId(sessionId)) return null;
  if (request.target && (!isRecord(request.target) || request.target.kind !== 'session' ||
    request.target.sessionId !== sessionId || Object.keys(request.target).length !== 2)) return null;
  return {sessionId, request: {...details.data, timing: {kind, [selector]: source[selector]}}};
}

function questionInput(input) {
  const callId = input.callId ?? input.questionId ?? input.requestId;
  const result = questionAnswer.safeParse(input.answer ?? (Array.isArray(input.answers) ? {answers: input.answers} : null));
  if (!validId(callId) || !result.success) return null;
  return {callId, answer: result.data};
}

export function createNativeMuseGateway({ctx, lifecycle, canRun, foregroundSession, gatewaySession, createSession, ledger, streamChat}) {
  const service = key => ctx.get(key, false) ?? ctx.root?.get?.(key, false);
  let ownerPeer;
  let peerPromise;
  const liveApprovals = new Map();
  const withdrawn = new Set();
  const cancelling = new Set();
  const approvalKeys = (sid, approvalId, callId) =>
    [approvalId, callId].flatMap((id, kind) => validId(id) ? [JSON.stringify([sid, kind, id])] : []);
  const wasWithdrawn = (sid, approvalId, callId) =>
    approvalKeys(sid, approvalId, callId).some(key =>
      withdrawn.has(key) || [...cancelling].some(request => request.has(key)));
  const recentToolCalls = new Map();

  const disposeEvents = typeof ctx?.on === 'function'
    ? ctx.on('session/event', (session, event) => {
        const sid = typeof session?.id === 'string' ? session.id : '';
        if (!sid || !event || isButlerId(sid) || /^family[_-]/.test(sid)) return;
        if (event.type === 'tool/call') {
          const callId = validId(event.data?.callId) ? event.data.callId : (validId(event.data?.id) ? event.data.id : '');
          const toolName = cleanLine(event.data?.toolName ?? event.data?.name ?? '', 80);
          const rawArgs = event.data?.arguments ?? event.data?.input ?? {};
          let argObj = isRecord(rawArgs) ? rawArgs : null;
          if (!argObj && typeof rawArgs === 'string') {
            try {
              const parsed = JSON.parse(rawArgs);
              if (isRecord(parsed)) argObj = parsed;
            } catch {}
          }
          const detail = cleanLine(
            argObj?.description ?? argObj?.command ?? argObj?.cmd ?? argObj?.path ?? argObj?.file_path ?? argObj?.url ?? '',
            220,
          );
          if (callId && (toolName || detail)) {
            let map = recentToolCalls.get(sid);
            if (!map) {
              map = new Map();
              recentToolCalls.set(sid, map);
            }
            map.set(callId, {toolName, detail});
            if (map.size > 20) map.delete(map.keys().next().value);
          }
        } else if (event.type === 'approval/asked') {
          const approvalId = validId(event.data?.id) ? event.data.id : undefined;
          const callId = validId(event.data?.callId) ? event.data.callId : undefined;
          const callMeta = callId ? recentToolCalls.get(sid)?.get(callId) : null;
          const toolName = cleanLine(event.data?.toolName ?? callMeta?.toolName ?? '', 80);
          const reason = cleanLine(event.data?.reason ?? '', 220);
          const detail = [reason, callMeta?.detail && !reason.includes(callMeta.detail) ? callMeta.detail : ''].filter(Boolean).join(' · ');
          const summary = cleanLine([toolName, detail].filter(Boolean).join('：'), 260);
          const askedAt = Number.isFinite(event.time) ? new Date(event.time).toISOString() : new Date().toISOString();
          const title = cleanLine(session?.title ?? session?.header?.title ?? '', 140);
          liveApprovals.set(sid, {
            sessionId: sid,
            id: approvalId ?? callId ?? 'approval',
            ...(approvalId ? {approvalId} : {}),
            ...(callId ? {callId} : {}),
            kind: 'approval',
            ...(toolName ? {toolName} : {}),
            ...(summary ? {summary} : {}),
            ...(title ? {sessionTitle: title} : {}),
            askedAt,
          });
        } else if (event.type === 'approval/decided') {
          const cur = liveApprovals.get(sid);
          const decidedId = validId(event.data?.id) ? event.data.id : null;
          if (cur && (!decidedId || !cur.approvalId || cur.approvalId === decidedId)) {
            liveApprovals.delete(sid);
          }
        } else if (event.type === 'turn/end') {
          liveApprovals.delete(sid);
          recentToolCalls.delete(sid);
        }
      })
    : null;

  function peer() {
    if (ownerPeer || lifecycle?.aborted) return Promise.resolve(ownerPeer);
    peerPromise ??= (async () => {
      const options = {principal: {kind: 'owner'}, interactions: 'answer'};
      const connection = service('connection');
      if (typeof connection?.createPeer === 'function') return connection.createPeer(options);
      const sdk = await import('@deepseek-ai/dsh-client-connection').catch(() => null);
      const Peer = sdk?.Peer ?? sdk?.OperatorPeer;
      return typeof Peer === 'function' ? new Peer(ctx, options) : null;
    })().then(async candidate => {
      if (lifecycle?.aborted) await candidate?.dispose?.();
      else ownerPeer = candidate;
      return ownerPeer;
    }).catch(() => null).finally(() => { peerPromise = null; });
    return peerPromise;
  }

  lifecycle?.addEventListener('abort', () => {
    if (typeof disposeEvents === 'function') disposeEvents();
    liveApprovals.clear();
    withdrawn.clear();
    cancelling.clear();
    recentToolCalls.clear();
    void Promise.resolve().then(() => ownerPeer?.dispose?.()).catch(() => {});
  }, {once: true});

  async function native() {
    const gateway = service('typertGateway');
    if (typeof gateway?.invoke !== 'function' || typeof gateway.stream !== 'function' || lifecycle?.aborted) return null;
    const owner = await peer();
    if (!owner || lifecycle?.aborted) return null;
    return {
      gateway, owner,
      invoke: (namespace, method, args, signal) => gateway.invoke({namespace, method, args, signal, peer: owner}),
      stream: (namespace, method, args, signal) => gateway.stream({namespace, method, args, signal, peer: owner}),
    };
  }

  async function pendingProjection(api, signal) {
    try {
      const stream = await api.stream('session', 'control', {}, signal);
      for await (const frame of stream) {
        return frame?.type === 'baseline' && isRecord(frame.value?.projections) ? frame.value.projections : {};
      }
    } catch { /* Ledger evidence is still available when this service does not expose Control. */ }
    return {};
  }

  async function health() {
    const api = await native();
    if (!api) return unavailable;
    const timeout = AbortSignal.timeout(750);
    const signal = lifecycle ? AbortSignal.any([lifecycle, timeout]) : timeout;
    const [projections, rows, foregroundSessionId] = await Promise.all([
      pendingProjection(api, signal),
      ledger.internal().then(value => value.sessions ?? []).catch(() => []),
      Promise.resolve().then(() => foregroundSession?.()).catch(() => null),
    ]);
    const pending = new Map();
    const rowBySession = new Map();
    for (const row of rows) {
      if (validId(row?.sessionId)) rowBySession.set(row.sessionId, row);
    }
    const remoteEvents = Array.isArray(api.gateway.getPendingRemoteEvents?.()) ? api.gateway.getPendingRemoteEvents() : [];
    function add(value) {
      if (value.kind === 'approval' && wasWithdrawn(value.sessionId, value.approvalId, value.callId)) return;
      const key = JSON.stringify([value.sessionId, value.callId ?? value.approvalId ?? value.id]);
      const prior = pending.get(key) ?? {};
      const row = rowBySession.get(value.sessionId);
      const sessionTitle = cleanLine(value.sessionTitle ?? prior.sessionTitle ?? row?.title ?? '', 140);
      const workspaceTitle = cleanLine(value.workspaceTitle ?? prior.workspaceTitle ?? row?.projectLabel ?? '', 80);
      pending.set(key, {
        ...prior,
        ...value,
        ...(sessionTitle ? {sessionTitle} : {}),
        ...(workspaceTitle ? {workspaceTitle} : {}),
        state: 'needs_user_input',
      });
    }
    for (const row of rows) {
      if (isButlerId(row?.sessionId) || /^family[_-]/.test(String(row?.sessionId || ''))) continue;
      if (row.state === 'needs_you' && row.needs?.kind === 'approval') {
        const {id, callId, askedAt} = row.needs;
        const summary = cleanLine(row.what, 240);
        const toolFromSummary = summary.includes('：') ? cleanLine(summary.split('：')[0], 80) : '';
        add({
          sessionId: row.sessionId,
          id: id ?? callId ?? 'approval',
          approvalId: id,
          callId,
          kind: 'approval',
          ...(toolFromSummary ? {toolName: toolFromSummary} : {}),
          ...(summary ? {summary} : {}),
          ...(askedAt ? {askedAt} : {}),
        });
      }
    }
    for (const liveItem of liveApprovals.values()) {
      if (isButlerId(liveItem.sessionId) || /^family[_-]/.test(liveItem.sessionId)) continue;
      const match = [...pending.values()].find(item => item.sessionId === liveItem.sessionId && item.kind === 'approval' &&
        (!liveItem.callId || !item.callId || item.callId === liveItem.callId) &&
        (!liveItem.approvalId || !item.approvalId || item.approvalId === liveItem.approvalId));
      if (match) {
        add({
          ...match,
          ...(liveItem.approvalId && !match.approvalId ? {approvalId: liveItem.approvalId} : {}),
          ...(liveItem.callId && !match.callId ? {callId: liveItem.callId} : {}),
          ...(liveItem.toolName && !match.toolName ? {toolName: liveItem.toolName} : {}),
          ...(liveItem.summary && (!match.summary || liveItem.summary.length > match.summary.length) ? {summary: liveItem.summary} : {}),
          ...(liveItem.sessionTitle && !match.sessionTitle ? {sessionTitle: liveItem.sessionTitle} : {}),
          ...(liveItem.askedAt && !match.askedAt ? {askedAt: liveItem.askedAt} : {}),
        });
      } else {
        add(liveItem);
      }
    }
    for (const [sessionId, projection] of Object.entries(projections)) {
      if (isButlerId(sessionId) || /^family[_-]/.test(sessionId)) continue;
      for (const question of Array.isArray(projection.values?.userQuestions?.active) ? projection.values.userQuestions.active : []) {
        if (!validId(question?.callId) || !['open', 'continued'].includes(question.state)) continue;
        const qs = cleanQuestions(question.questions);
        const summary = cleanLine(qs[0]?.prompt ?? question.title ?? question.prompt ?? '', 240);
        add({
          sessionId,
          id: question.callId,
          callId: question.callId,
          kind: 'question',
          questionState: question.state,
          ...(summary ? {summary} : {}),
          ...(qs.length ? {questions: qs} : {}),
        });
      }
    }
    for (const row of remoteEvents) {
      if (!validId(row?.agentId) || !['approval/request', 'user-questions/request'].includes(row.event)) continue;
      if (isButlerId(row.agentId) || /^family[_-]/.test(row.agentId)) continue;
      const kind = row.event === 'approval/request' ? 'approval' : 'question';
      const req = isRecord(row.request) ? row.request : {};
      const callId = validId(req.callId) ? req.callId : (validId(req.wait?.callId) ? req.wait.callId : undefined);
      const approvalId = kind === 'approval' && validId(row.eventId) ? row.eventId : undefined;
      const toolName = kind === 'approval' ? cleanLine(req.toolName ?? req.tool ?? req.name ?? '', 80) : '';
      const rawDetail = kind === 'approval'
        ? cleanLine(req.summary ?? req.reason ?? req.description ?? req.command ?? (isRecord(req.input) ? req.input.command ?? req.input.path ?? '' : ''), 260)
        : '';
      const qs = kind === 'question' ? cleanQuestions(req.questions) : [];
      const summary = kind === 'approval'
        ? cleanLine([toolName, rawDetail].filter(Boolean).join('：'), 260)
        : cleanLine(qs[0]?.prompt ?? '', 240);
      const existing = [...pending.values()].find(item => item.sessionId === row.agentId && item.kind === kind &&
        (!callId || !item.callId || item.callId === callId));
      const tracked = kind === 'approval' && !existing && !callId && !approvalId ? liveApprovals.get(row.agentId) : null;
      if (existing) {
        add({
          ...existing,
          ...(approvalId && !existing.approvalId ? {approvalId} : {}),
          ...(callId && !existing.callId ? {callId} : {}),
          ...(toolName && !existing.toolName ? {toolName} : {}),
          ...(summary && !existing.summary ? {summary} : {}),
          ...(qs.length && !(existing.questions?.length) ? {questions: qs} : {}),
        });
      } else if (tracked) {
        add({
          ...tracked,
          ...(approvalId && !tracked.approvalId ? {approvalId} : {}),
          ...(callId && !tracked.callId ? {callId} : {}),
          ...(toolName && !tracked.toolName ? {toolName} : {}),
          ...(summary && !tracked.summary ? {summary} : {}),
        });
      } else {
        if (kind === 'approval' && !validId(approvalId) && !validId(callId)) continue;
        add({
          sessionId: row.agentId,
          id: approvalId ?? callId ?? row.event,
          ...(approvalId ? {approvalId} : {}),
          ...(callId ? {callId} : {}),
          kind,
          ...(toolName ? {toolName} : {}),
          ...(summary ? {summary} : {}),
          ...(qs.length ? {questions: qs} : {}),
        });
      }
    }
    const scoped = await Promise.all([...pending.values()].slice(0, 100).map(async item => {
      if (isButlerId(item.sessionId) || /^family[_-]/.test(item.sessionId)) return null;
      if (item.kind === 'approval' && !validId(item.approvalId) && !validId(item.callId)) return null;
      try {
        const selected = await gatewaySession(item.sessionId, signal);
        if (!selected?.live) return null;
        const fallbackWs = cleanLine(selected.prepared?.grant?.label || (typeof selected.cwd === 'string' ? basename(selected.cwd) : ''), 80);
        return !item.workspaceTitle && fallbackWs ? {...item, workspaceTitle: fallbackWs} : item;
      } catch { return null; }
    }));
    const pendingInput = scoped.filter(Boolean);
    return {ok: true, foregroundSessionId: foregroundSessionId || null, pendingInput, needsInputSessionIds: [...new Set(pendingInput.map(row => row.sessionId))]};
  }

  async function preflight(route, input, signal) {
    if (!await canRun()) return {ok: false, status: 409, error: 'Dot 已暂停，请先恢复。'};
    if (['proactiveCursor', 'proactiveDelta'].includes(route)) {
      if (!['flomo', 'dida', 'google_suite'].includes(input?.source)) {
        return {ok: false, status: 400, error: '不支持的资料来源。'};
      }
      return null;
    }
    if (route === 'schedule') {
      if (!scheduleInput(input)) return {ok: false, status: 400, error: '请提供有效的例行设置。'};
      return typeof service('schedule')?.create === 'function' ? null : unavailable;
    }
    if (route === 'prompt' && (typeof input.text !== 'string' || !input.text.trim() ||
      (input.sessionId != null && !validId(input.sessionId)) ||
      (input.cwd != null && (typeof input.cwd !== 'string' || !input.cwd.startsWith('/'))) ||
      (input.butler != null && typeof input.butler !== 'boolean') ||
      (input.agentPreset != null && !['standard', 'cordis'].includes(input.agentPreset)) ||
      (input.butler === true && input.sessionId != null && !isButlerId(input.sessionId)))) {
      return {ok: false, status: 400, error: '请提供会话与消息。'};
    }
    if (route === 'control' && (!validId(input.sessionId) || !['interrupt', 'approve', 'reject', 'deny'].includes(input.action))) {
      return {ok: false, status: 400, error: '请选择可用的会话操作。'};
    }
    if (route === 'answer' && (!validId(input.sessionId) || !questionInput(input))) {
      return {ok: false, status: 400, error: '缺少问题或回答。'};
    }
    if (!await native()) return unavailable;
    if (route === 'prompt' && input.butler === true) {
      const target = input.sessionId ? await gatewaySession(input.sessionId, signal) : null;
      if (target) return null;
      if (input.cwd) return null;
      return {ok: false, status: 404, error: '当前会话不可访问。'};
    }
    if (route === 'prompt' && isMobileWorkerId(input.sessionId)) {
      const target = await gatewaySession(input.sessionId, signal);
      if (target) return null;
      if (input.cwd) return null;
      return {ok: false, status: 404, error: '当前会话不可访问。'};
    }
    if (route === 'prompt' && (input.sessionId || !input.cwd)) {
      const target = await gatewaySession(input.sessionId, signal);
      if (!target) return {ok: false, status: 404, error: '当前会话不可访问。'};
      if (!target.live) return {...unavailable, status: 404};
    }
    return null;
  }

  async function prompt({sessionId, cwd, butler = false, agentPreset = null, text, operationId, signal, onEvent}) {
    const api = await native();
    if (!api) return unavailable;
    if (!await canRun()) return noResult;
    const presetOpt = agentPreset ? {agentPreset} : {};
    let selected;
    if (butler === true) {
      if (sessionId != null && !isButlerId(sessionId)) return noResult;
      selected = sessionId ? await gatewaySession(sessionId, signal) : null;
      if (!selected && cwd) selected = await createSession?.({cwd, sessionId, butler: true, signal});
    } else if (isMobileWorkerId(sessionId)) {
      selected = await gatewaySession(sessionId, signal);
      if (!selected && cwd) selected = await createSession?.({cwd, sessionId, butler: false, ...presetOpt, signal});
    } else {
      selected = !sessionId && cwd ? await createSession?.({cwd, ...presetOpt, signal}) : await gatewaySession(sessionId, signal);
    }
    if (!selected || !await selected.allowed()) return noResult;
    const reply = await streamChat({sessionId: selected.foreground ? null : selected.id,
      text, onEvent, signal, operationId, native: api, prepared: selected.prepared});
    return {...reply, sessionId: selected.id, cwd: selected.cwd};
  }

  async function settleRemoteEvent(api, selected, signal, match, value) {
    if (typeof api.gateway.wireStream?.open !== 'function' || typeof api.gateway.dispatchRpc !== 'function') return noResult;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    const stream = await api.gateway.wireStream.open('$events', {args: {}}, [], api.owner, timeout);
    let clientId;
    for await (const frame of stream) {
      if (frame.type === 'ready') clientId = frame.clientId;
      if (frame.type !== 'waterfall' || frame.agentId !== selected.id || !match(frame) || !validId(clientId)) continue;
      if (!await selected.allowed() || !await canRun() || !match(frame)) return noResult;
      const result = await api.gateway.dispatchRpc('$events/result', {args: {clientId, eventId: frame.eventId,
        outcome: {kind: 'result', value}}}, timeout, api.owner);
      return result?.ok === true ? {ok: true, accepted: true} : noResult;
    }
    return noResult;
  }

  async function control({sessionId, action, callId, approvalId, signal}) {
    const api = await native();
    const selected = await gatewaySession(sessionId, signal);
    if (!api || !selected || !await selected.allowed() || !await canRun()) return noResult;
    if (action === 'interrupt') {
      const live = liveApprovals.get(sessionId);
      const keys = [
        ...approvalKeys(sessionId, selected.needs?.id, selected.needs?.callId),
        ...approvalKeys(sessionId, live?.approvalId, live?.callId),
      ];
      for (const item of api.gateway.getPendingRemoteEvents?.() ?? []) {
        if (item.agentId === sessionId && item.event === 'approval/request') {
          keys.push(...approvalKeys(sessionId, item.eventId, item.request?.callId));
        }
      }
      // Block only these IDs while cancel is in flight. An explicit refusal
      // releases this attempt, never an earlier or concurrent stop. A lost
      // receipt remains uncertain and must not revive an old approval.
      const request = new Set(keys);
      cancelling.add(request);
      let result;
      try {
        result = await api.invoke('session', 'cancel', {request: {sessionId}}, signal);
        return result?.accepted === true ? {ok: true, accepted: true} : noResult;
      } finally {
        cancelling.delete(request);
        if (result?.accepted !== false && !lifecycle?.aborted) {
          for (const key of request) withdrawn.add(key);
          while (withdrawn.size > 2048) withdrawn.delete(withdrawn.values().next().value);
        }
      }
    }
    if (!['approve', 'reject', 'deny'].includes(action)) return noResult;
    if ((!validId(callId) && !validId(approvalId)) || (callId != null && !validId(callId)) ||
        (approvalId != null && !validId(approvalId)) || wasWithdrawn(sessionId, approvalId, callId)) return noResult;
    // The host may use different IDs for approval/asked and the wire event.
    // Resolve an alias only through the exact current approval/call pair.
    const recorded = liveApprovals.get(sessionId) ?? selected.needs;
    const recordedId = recorded?.approvalId ?? recorded?.id;
    if (recorded && ((approvalId && recordedId && recordedId !== approvalId) ||
        (callId && recorded.callId && recorded.callId !== callId))) return noResult;
    const mappedCall = approvalId && approvalId === recordedId ? recorded.callId : null;
    const targetCall = callId ?? mappedCall;
    return settleRemoteEvent(api, selected, signal, frame => {
      if (frame.event !== 'approval/request' || !validId(frame.eventId) ||
          wasWithdrawn(sessionId, frame.eventId, frame.request?.callId) ||
          wasWithdrawn(sessionId, approvalId, targetCall)) return false;
      const current = liveApprovals.get(sessionId);
      if (current && ((approvalId && current.approvalId && approvalId !== current.approvalId) ||
          (targetCall && current.callId && targetCall !== current.callId))) return false;
      if (targetCall && frame.request?.callId !== targetCall) return false;
      return !approvalId || frame.eventId === approvalId || Boolean(mappedCall);
    }, action === 'approve' ? 'allowed-once' : 'rejected');
  }

  async function answer(input) {
    const {sessionId, signal} = input;
    const question = questionInput(input);
    const api = await native();
    const selected = await gatewaySession(sessionId, signal);
    if (!question || !api || !selected || !await selected.allowed() || !await canRun()) return noResult;
    const {callId, answer} = question;
    const result = await api.invoke('userQuestions', 'answer', {agentId: sessionId, callId, answer}, signal);
    if (result === true) return {ok: true, accepted: true};
    const wait = new AbortController();
    const waitSignal = AbortSignal.any([signal, wait.signal, AbortSignal.timeout(2_000)]);
    try {
      const stream = await api.stream('userQuestions', 'attachWait', {agentId: sessionId, callId}, waitSignal);
      for await (const frame of stream) {
        if (!Number.isFinite(frame?.remainingMs) || frame.remainingMs <= 0) return noResult;
        const ids = new Set(answer.answers.map(item => item.id));
        return await settleRemoteEvent(api, selected, waitSignal, event => event.event === 'user-questions/request' &&
          event.request?.wait?.callId === callId && Array.isArray(event.request.questions) &&
          ids.size === answer.answers.length && ids.size === event.request.questions.length &&
          event.request.questions.every(item => ids.has(item.id)), answer);
      }
      return noResult;
    } finally { wait.abort(); }
  }

  async function schedule(input) {
    const schedule = service('schedule');
    const value = scheduleInput(input);
    if (!value || !await canRun() || typeof schedule?.create !== 'function') return noResult;
    const selected = await gatewaySession(value.sessionId, input.signal);
    if (!selected || !await selected.allowed()) return noResult;
    const saved = await schedule.create({...value.request, target: {kind: 'session', sessionId: selected.id}}, selected.id, input.signal);
    return saved ? {ok: true, accepted: true, schedule: saved} : noResult;
  }

  function approvalStale(sessionId, approvalId, callId) {
    const current = liveApprovals.get(sessionId);
    return wasWithdrawn(sessionId, approvalId, callId) || Boolean(current && (
      (approvalId && current.approvalId && approvalId !== current.approvalId) ||
      (callId && current.callId && callId !== current.callId)
    ));
  }

  return {preflight, health, prompt, control, answer, schedule, approvalStale};
}
