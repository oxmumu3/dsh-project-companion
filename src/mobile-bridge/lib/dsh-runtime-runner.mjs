import { createHeadlessUsageGuard } from './headless-usage-guard.mjs';
import { localChiefAccount, localChiefPatch } from './local-chief-account.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { isoDate, readOptional, readOwnedJson, record } from './dsh-storage.mjs';
import { createMobileTextStream, readDeepSeekApiKey, stripForbiddenTerms } from './router-llm.mjs';

export const DEFAULT_DSH_CLI_PATH = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';

const toolLabels = new Map([
  ['todo_write', '规划执行步骤'],
  ['todowrite', '规划执行步骤'],
  ...['read', 'read_file', 'view_file', 'glob', 'grep', 'list_dir', 'ls', 'find_by_name', 'grep_search'].map(name => [name, '查阅工作区文件']),
  ...['edit', 'write', 'edit_file', 'write_file', 'apply_patch', 'multi_edit'].map(name => [name, '更新工作区文档']),
  ...['bash', 'run_command', 'shell'].map(name => [name, '执行本机核查']),
  ...['web_search', 'search_web', 'web_fetch', 'fetch'].map(name => [name, '检索公开资料']),
  ...['subagent', 'subagent_codex', 'subagent_fork', 'task', 'agent'].map(name => [name, '协同子代理']),
  ['plugin_manager', '管理插件'],
  ...['finder_lookup', 'finder_search', 'finder_create', 'finder_activate', 'finder_status'].map(name => [name, '检索插件能力']),
  ['cua_run_code', '操作桌面应用'],
  ...['dot_memory_search', 'dot_memory_wiki_read', 'dot_memory_handoffs', 'dot_memory_flashback', 'dot_memory_propose'].map(name => [name, '检索长期记忆']),
  ['skill', '读取技能指引'],
  ...['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'].map(name => [name, '管理例行计划']),
  ...['sa_list', 'sa_get', 'sa_create', 'sa_move', 'sa_comment', 'sa_dispatch', 'sa_check', 'sa_checklist', 'sa_depend', 'sa_report'].map(name => [name, '协同任务看板']),
]);

const BUTLER_CTL_DETAILS = {
  status: '全局状态',
  reminder: '随手提醒',
  memory: '活体记忆',
  routine: '例行安排',
  delegate: '后台专办',
  dossier: '在办事项',
  confirm: '准奏确认',
  track: '待跟进悬念',
  search: '检索档案',
  wiki: '实体档案',
  device: '手机端能力',
  worker: '后台进度',
  doc: '整理文稿',
  microcard: '微卡片',
  ledger: '委派台账',
};
const BUTLER_CTL_DETAIL_SET = new Set(Object.values(BUTLER_CTL_DETAILS));
const SECRET_DETAIL_RE = /\b(?:secret|password|passwd|apikey|api_key|access_token|refresh_token|private[_-]?key|bearer|authorization)\b|xox[a-z]-|sk-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|-----BEGIN\s|[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\s*=\s*['"]?[A-Za-z0-9_.+/-]{6,}/i;

function sanitizeSafeToolDetail(raw, max = 56) {
  if (typeof raw !== 'string') return '';
  const cleaned = stripForbiddenTerms(raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || SECRET_DETAIL_RE.test(cleaned)) return '';
  const characters = [...cleaned];
  return characters.length <= max ? cleaned : characters.slice(0, max).join('') + '…';
}

function headlessBashDetail(command) {
  if (typeof command !== 'string') return '';
  const trimmed = command.trim();
  const ctlMatch = trimmed.match(/(?:^|\/)dot-butler-ctl(?:\.mjs)?\s+(status|reminder|memory|routine|delegate|dossier|confirm|track|search|wiki|device|worker|doc|microcard|ledger)\b/);
  if (ctlMatch) return BUTLER_CTL_DETAILS[ctlMatch[1]] || '';
  if (/^git\s+(?:status|log|diff|show)\b/.test(trimmed)) return '版本记录';
  const line = trimmed.split(/\r?\n/, 1)[0];
  return sanitizeSafeToolDetail(line, 56);
}

function toolDetail(tool, input) {
  if ((tool === 'todo_write' || tool === 'todowrite') && Array.isArray(input?.todos)) return `${input.todos.length} 步`;
  if (tool === 'bash' || tool === 'run_command' || tool === 'shell') {
    const cmd = input?.command ?? input?.cmd;
    if (typeof cmd === 'string') {
      const trimmed = cmd.trim();
      const ctlMatch = trimmed.match(/(?:^|\/)dot-butler-ctl(?:\.mjs)?\s+(status|reminder|memory|routine|delegate|dossier|confirm|track|search|wiki|device|worker|doc|microcard|ledger)\b/);
      if (ctlMatch) return BUTLER_CTL_DETAILS[ctlMatch[1]] || '';
    }
    const desc = sanitizeSafeToolDetail(input?.description, 56);
    if (desc) return desc;
    return headlessBashDetail(cmd);
  }
  if (tool === 'web_search' || tool === 'search_web') {
    return sanitizeSafeToolDetail(input?.query, 52);
  }
  if (tool === 'web_fetch' || tool === 'fetch') {
    if (typeof input?.url === 'string' && input.url.trim()) {
      try {
        return sanitizeSafeToolDetail(new URL(input.url.trim()).hostname, 52);
      } catch {
        return sanitizeSafeToolDetail(input.url, 52);
      }
    }
    return '';
  }
  if (tool === 'cua_run_code') {
    return sanitizeSafeToolDetail(input?.description, 52);
  }
  if (tool === 'skill') {
    return sanitizeSafeToolDetail(input?.name, 48);
  }
  if (tool === 'plugin_manager') {
    const targetName = typeof input?.target === 'string' && input.target.trim() ? path.basename(input.target.trim()) : '';
    return sanitizeSafeToolDetail([input?.action, targetName].filter(Boolean).join(' '), 52);
  }
  if (tool === 'finder_lookup' || tool === 'finder_search' || tool === 'finder_create') {
    return sanitizeSafeToolDetail(input?.goal ?? input?.query ?? input?.name ?? '', 52);
  }
  if (typeof tool === 'string' && tool.startsWith('mcp__')) {
    return sanitizeSafeToolDetail(input?.description ?? input?.query ?? input?.channel ?? tool.slice(5).replace(/__/g, ':'), 52);
  }
  if (toolLabels.has(tool)) {
    const file = input?.path ?? input?.file_path ?? input?.filePath ?? input?.directory;
    if (typeof file === 'string') {
      const base = stripForbiddenTerms(path.basename(file));
      if (!base || /^\.env|^credentials|\.credentials/i.test(base)) return '';
      return base;
    }
  }
  return typeof input?.description === 'string' ? sanitizeSafeToolDetail(input.description, 52) : '';
}

function resolveToolStepDisplay(toolName, rawDetail, explicitLabel) {
  const detail = sanitizeSafeToolDetail(rawDetail, 64);
  let label;
  if (detail === 'App Store Connect') {
    label = '查询应用商店状态';
  } else if (BUTLER_CTL_DETAIL_SET.has(detail)) {
    label = '同步管家台账';
  } else if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
    const server = toolName.slice(5).split('__', 1)[0];
    label = server ? `调用 ${server.charAt(0).toUpperCase()}${server.slice(1)}` : '调用外部工具';
  } else {
    label = toolLabels.get(toolName) || stripForbiddenTerms(explicitLabel) || '处理工作区事项';
  }
  return { label, detail };
}

function collectTurn(cwd, onEvent, terminalReplyOnly = false) {
  const steps = new Map();
  const stepTools = new Map();
  const stream = createMobileTextStream(delta => onEvent?.({ type: 'text_delta', delta }));
  let nativeSessionId = null;
  let nativeCwd = cwd;
  let capturedError = '';
  let capturedCode = '';
  let finalText = '';
  let hasFinalText = false;
  let reason = null;
  let textTruncated = false;
  let currentStep = { text: '', truncated: false };
  let lastTextStep = null;

  async function consume(event) {
    switch (event?.type) {
      case 'session':
        if (typeof event.sessionId === 'string' && event.sessionId) nativeSessionId = event.sessionId;
        if (typeof event.cwd === 'string' && event.cwd) nativeCwd = event.cwd;
        break;
      case 'status':
        if (event.phase === 'step_start') currentStep = { text: '', truncated: false };
        break;
      case 'text':
      case 'text_delta': {
        const delta = event.text ?? event.delta;
        lastTextStep = currentStep;
        if (!currentStep.truncated && typeof delta === 'string') {
          currentStep.text += delta;
          await stream.write(delta);
        }
        if (event.truncated === true) {
          currentStep.truncated = true;
          textTruncated = true;
        }
        break;
      }
      case 'tool_call':
      case 'tool_start': {
        currentStep.usedTool = true;
        const stepObj = event.step && typeof event.step === 'object' ? event.step : null;
        const toolName = typeof event.tool === 'string' && event.tool
          ? event.tool
          : (typeof event.step === 'string' ? event.step : '');
        const reportedId = event.callId ?? stepObj?.id;
        const id = typeof reportedId === 'string' && reportedId ? reportedId : randomUUID();
        const rawDetail = event.detail ?? stepObj?.detail ?? (stepObj ? '' : toolDetail(toolName, event.input));
        const { label, detail } = resolveToolStepDisplay(toolName, rawDetail, stepObj?.label);
        const step = { id, label, status: 'run', detail };
        steps.set(id, step);
        if (toolName) stepTools.set(id, toolName);
        await onEvent?.({ type: 'tool_start', step });
        break;
      }
      case 'tool_result':
      case 'tool_done': {
        const stepObj = event.step && typeof event.step === 'object' ? event.step : null;
        const toolName = typeof event.tool === 'string' && event.tool
          ? event.tool
          : (typeof event.step === 'string' ? event.step : '');
        const lookupId = event.callId ?? stepObj?.id;
        let pending = lookupId ? steps.get(lookupId) : undefined;
        if (!pending || pending.status !== 'run') {
          for (const candidate of steps.values()) {
            if (candidate.status !== 'run') continue;
            if (!toolName || stepTools.get(candidate.id) === toolName) {
              pending = candidate;
              break;
            }
          }
        }
        if (!pending || pending.status !== 'run') break;
        const failed = event.status === 'error' || stepObj?.status === 'wait';
        const step = {
          ...pending,
          status: failed ? 'wait' : 'done',
          detail: (failed && stripForbiddenTerms(event.error?.message)) || stripForbiddenTerms(stepObj?.detail) || pending.detail,
        };
        steps.set(pending.id, step);
        await onEvent?.({ type: 'tool_done', step });
        break;
      }
      case 'final':
      case 'done': {
        if (typeof event.sessionId === 'string' && event.sessionId) nativeSessionId = event.sessionId;
        if (typeof event.cwd === 'string' && event.cwd) nativeCwd = event.cwd;
        const text = event.text ?? event.replyText ?? event.reply;
        if (typeof text === 'string') { finalText = text; hasFinalText = true; }
        reason = event.reason ?? null;
        if (event.ok === false && typeof event.error === 'string') capturedError = event.error;
        if (event.ok === false && typeof event.code === 'string' && event.code.trim()) capturedCode = event.code.trim();
        break;
      }
      case 'error':
        if (typeof event.message === 'string') capturedError = event.message;
        break;
    }
  }

  async function finish({ failed = false, error = '', code, confirmedSessionId = null } = {}) {
    // The host bounds some text events, while its terminal answer includes the last assistant message in full.
    if (finalText && !lastTextStep) {
      await stream.write(finalText);
    } else if (lastTextStep?.truncated && finalText.startsWith(lastTextStep.text)) {
      await stream.write(finalText.slice(lastTextStep.text.length));
    }
    const streamedText = (await stream.finish()).trim();
    // The inspection protocol belongs to the final assistant message only.
    // A tool preamble is part of the chat stream, never part of the JSON.
    // Older hosts can omit final.text. Only trust a complete last answer.
    const terminal = hasFinalText ? finalText
      : currentStep.truncated || currentStep.usedTool ? '' : currentStep.text;
    const replyText = terminalReplyOnly ? stripForbiddenTerms(terminal)
      : textTruncated && finalText ? stripForbiddenTerms(finalText) : streamedText || stripForbiddenTerms(finalText);
    const toolSteps = [...steps.values()].map((step) => {
      if (step.status !== 'run') return step;
      const nextStatus = failed ? 'wait' : 'done';
      const nextLabel = !failed && (step.label === '处理工作区事项' || step.label === '在工作区处理')
        ? '已完成工作区核查'
        : step.label;
      return { ...step, label: nextLabel, status: nextStatus };
    });
    const resolvedCode = code || capturedCode;
    const sessionId = nativeSessionId || confirmedSessionId;
    if (failed || !sessionId) {
      const message = stripForbiddenTerms(capturedError) || stripForbiddenTerms(error) || 'DSH 运行未完成';
      return { ok: false, sessionId, error: message, replyText, toolSteps, reason, ...(resolvedCode && { code: resolvedCode }) };
    }
    return { ok: true, sessionId, cwd: nativeCwd, replyText, toolSteps, reason };
  }

  return { consume, finish };
}

export async function runDshHeadlessTurn(options = {}) {
  if (!options.usageGuard) return runHeadlessChild(options);
  const guard = createHeadlessUsageGuard(options);
  let result, failure;
  try {
    if (guard.stopReason) result = { ok: false, code: 'usage_guard_stopped', error: '本轮后台核查已达到用量限制' };
    else if (options.signal?.aborted) result = { ok: false, error: '后台运行已取消' };
    else result = await runHeadlessChild(options, guard);
  } catch (error) {
    failure = error;
  }
  // Settle once, after close and before the caller removes its temporary
  // session. Errors in the event consumer or settlement must not erase usage.
  const usageReceipt = guard.receipt(result?.ok === true);
  try { await options.usageGuard.onUsage?.(usageReceipt); }
  catch (error) { failure ??= error; }
  if (failure) throw Object.assign(failure, { usageReceipt });
  return { ...result, usageReceipt };
}

async function runHeadlessChild({
  dshHome,
  cwd = os.homedir(),
  sessionId = null,
  prompt,
  onEvent,
  signal,
  permissionMode = null,
  approvalPolicy = null,
  extraEnv = null,
  dshCliPath = process.env.DOT_DSH_CLI_PATH || DEFAULT_DSH_CLI_PATH,
  localChiefStateDir = null,
  terminalReplyOnly = false,
  spawnImpl = spawn,
}, guard) {
  const args = [
    '--profile',
    'headless',
    '--json',
    ...(permissionMode ? ['--permission-mode', permissionMode] : []),
    ...(approvalPolicy ? ['--approval-policy', approvalPolicy] : []),
    ...(sessionId ? ['--session-id', sessionId] : []),
    '-',
  ];
  const turn = collectTurn(cwd || os.homedir(), onEvent, terminalReplyOnly);
  const resolvedApiKey = !process.env.DEEPSEEK_API_KEY && dshHome
    && fs.existsSync(path.join(dshHome, '.credentials.yaml'))
    ? readDeepSeekApiKey(dshHome)
    : null;
  if (!process.env.DEEPSEEK_API_KEY && !extraEnv?.DEEPSEEK_API_KEY && !resolvedApiKey && localChiefAccount(localChiefStateDir)) {
    args.splice(2, 0, '--patch', localChiefPatch);
  }
  let stderr = '';
  let child;
  try {
    child = spawnImpl(dshCliPath, args, {
      cwd: cwd || os.homedir(),
      env: {
        ...process.env,
        ...(extraEnv || {}),
        ...(resolvedApiKey ? { DEEPSEEK_API_KEY: resolvedApiKey } : {}),
        DSH_HOME: dshHome,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
  } catch (error) {
    return turn.finish({ failed: true, error: error?.message });
  }

  guard?.launched(args.includes(localChiefPatch));
  let childError;
  const closed = new Promise(resolve => {
    child.on('error', error => {
      childError = error;
      if (!child.pid && error?.syscall?.startsWith('spawn')) guard?.spawnFailed();
    });
    child.once('close', resolve);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16_384); });
  // The host can fail before it reads stdin. Its own diagnostic takes precedence.
  child.stdin.on('error', error => { childError ??= error; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    child.kill();
    if (guard) {
      const force = setTimeout(() => child.kill('SIGKILL'), 1500);
      force.unref();
      closed.then(() => clearTimeout(force));
    }
  }
  try {
    child.stdin.end(String(prompt ?? ''));
    for await (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { guard?.observe(null); continue; }
      if (guard?.observe(event)) stop();
      if (!stopping) await turn.consume(event);
    }
  } catch (error) {
    stop();
    await closed;
    throw error;
  }

  const code = await closed;
  if (guard?.stopReason) return turn.finish({ failed: true, code: 'usage_guard_stopped', error: '本轮后台核查已达到用量限制' });
  if (guard && !guard.terminal) return turn.finish({ failed: true, error: stripForbiddenTerms(stderr) || childError?.message });
  return turn.finish({ failed: code !== 0 || Boolean(childError), error: stripForbiddenTerms(stderr) || childError?.message });
}

const GATEWAY_UNAVAILABLE = '桌面会话通道暂不可用';
const GATEWAY_RESULT_UNKNOWN = '桌面会话连接中断，请在 Mac 上查看这次操作的结果';
const proactiveSourceRoutes = new Set(['/gateway/proactive/cursor', '/gateway/proactive/delta']);

function desktopEndpoint(stateDir) {
  if (!stateDir) return null;
  return readOptional(() => {
    const info = readOwnedJson(stateDir, path.join(stateDir, 'desktop-gateway.json'), 4096);
    const updatedAt = isoDate(info?.updatedAt);
    if (info?.version !== 1 || info.host !== '127.0.0.1'
      || !Number.isSafeInteger(info.pid) || info.pid < 1
      || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || !updatedAt) return null;
    process.kill(info.pid, 0);
    return { version: info.version, pid: info.pid, host: info.host, port: info.port, updatedAt,
      url: `http://${info.host}:${info.port}` };
  });
}

function withDeadline(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds);
  if (!signal) return timeout;
  if (signal.aborted) return signal;
  const combined = new AbortController();
  const forward = (event) => combined.abort(event.target.reason);
  signal.addEventListener('abort', forward, { signal: combined.signal });
  timeout.addEventListener('abort', forward, { signal: combined.signal });
  return combined.signal;
}

function allowsHeadless(status) {
  return status?.ok !== true && status?.accepted !== true && (status?.fallbackHeadless === true
    || (status?.code === 'gateway_unavailable' && status?.accepted === false));
}

export function createDshDesktopRelay({ stateDir, bearerToken, fetchImpl = globalThis.fetch } = {}) {
  const token = bearerToken === undefined && stateDir
    ? readOptional(() => readOwnedJson(stateDir, path.join(stateDir, 'config.json'), 32 * 1024)?.bearerToken)
    : bearerToken;
  async function request(endpoint, route, { method = 'GET', body, signal } = {}) {
    return fetchImpl(endpoint.url + route, {
      method,
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  async function health({ signal } = {}) {
    const endpoint = typeof token === 'string' && token.trim() && desktopEndpoint(stateDir);
    if (!endpoint || signal?.aborted) return null;
    try {
      const response = await request(endpoint, '/gateway/health', { signal: withDeadline(signal, 1500) });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const status = await response.json();
      return status?.ok === true
        && (status.pid === undefined || status.pid === endpoint.pid)
        && (status.version === undefined || status.version === 1)
        ? { ...endpoint, ok: true, pendingInput: Array.isArray(status.pendingInput) ? status.pendingInput : [] } : null;
    } catch {
      return null;
    }
  }

  async function post(route, payload, { signal } = {}) {
    const endpoint = await health({ signal });
    if (!endpoint || signal?.aborted) return null;
    return request(endpoint, route, {
      method: 'POST', signal, body: { ...payload, operationId: payload.operationId || randomUUID() },
    });
  }

  async function command(route, payload, { signal } = {}) {
    try {
      const response = await post(route, payload, { signal: withDeadline(signal, 5000) });
      if (!response) return { ok: false, code: 'gateway_unavailable', error: GATEWAY_UNAVAILABLE };
      const receipt = await response.json();
      if (!record(receipt) || (response.ok && typeof receipt.ok !== 'boolean')) throw new Error('invalid gateway receipt');
      if (response.ok) return receipt;
      return { ok: false, code: receipt.code || 'gateway_rejected', error: stripForbiddenTerms(receipt.error) || GATEWAY_UNAVAILABLE };
    } catch {
      return { ok: false, code: 'gateway_result_unknown', error: GATEWAY_RESULT_UNKNOWN };
    }
  }

  return {
    health,
    prompt: (payload, options) => post('/gateway/prompt', payload, options),
    control: (payload, options) => command('/gateway/control', payload, options),
    answerQuestion: (payload, options) => command('/gateway/questions/answer', payload, options),
    createSchedule: (payload, options) => command('/gateway/schedule/create', payload, options),
    async requestProactiveSource(route, payload, options) {
      if (!proactiveSourceRoutes.has(route)) {
        throw Object.assign(new Error('不支持此桌面数据接口'), { code: 'unsupported_gateway_route' });
      }
      return command(route, payload, options);
    },
  };
}

export function readDesktopGatewayInfo({ stateDir, bearerToken, fetchImpl, signal } = {}) {
  return createDshDesktopRelay({ stateDir, bearerToken, fetchImpl }).health({ signal });
}

async function* desktopFrames(response) {
  let pending = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
  }
  if (pending.trim()) yield JSON.parse(pending);
}

export async function runDshLiveOrHeadlessTurn({
  stateDir, bearerToken, fetchImpl, operationId, fallbackHeadless = false, headlessRunner = runDshHeadlessTurn,
  allocateHeadlessSession = null,
  cwd = os.homedir(), sessionId = null, butler = false, agentPreset = null, prompt, onEvent, signal, ...headlessOptions
} = {}) {
  const turn = collectTurn(cwd || os.homedir(), onEvent, headlessOptions.terminalReplyOnly);
  const failure = () => turn.finish({ failed: true, code: 'gateway_result_unknown', error: GATEWAY_RESULT_UNKNOWN });
  const runHeadless = async (desktopTouched = false) => {
    if (signal?.aborted && !headlessOptions.usageGuard) return failure();
    const nextSessionId = desktopTouched && typeof allocateHeadlessSession === 'function'
      ? await allocateHeadlessSession()
      : sessionId;
    return headlessRunner({ ...headlessOptions, cwd, sessionId: nextSessionId, prompt, onEvent, signal });
  };
  if (fallbackHeadless) return runHeadless(false);
  const relay = createDshDesktopRelay({ stateDir, bearerToken, fetchImpl });
  let response;
  try {
    response = await relay.prompt({
      cwd,
      sessionId,
      ...(butler ? { butler: true } : {}),
      ...(agentPreset ? { agentPreset } : {}),
      text: prompt,
      operationId,
    }, { signal });
  } catch {
    // After attempting the POST, the desktop may already be executing the operation.
    return failure();
  }
  if (signal?.aborted) return failure();
  if (!response) return runHeadless(false);

  let firstFrame = true;
  let sawActivity = false;
  try {
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || contentType.includes('application/json')) {
      const status = await response.json();
      if (allowsHeadless(status)) return runHeadless(true);
      return turn.finish({ failed: true, code: status?.code, error: status?.error || GATEWAY_RESULT_UNKNOWN });
    }
    for await (const frame of desktopFrames(response)) {
      if (!record(frame)) return failure();
      if ((firstFrame || (!sawActivity && (frame.type === 'done' || frame.type === 'final'))) && allowsHeadless(frame)) {
        return runHeadless(true);
      }
      if (['text', 'text_delta', 'tool_call', 'tool_start', 'tool_result', 'tool_done'].includes(frame.type)) {
        sawActivity = true;
      }
      firstFrame = false;
      await turn.consume(frame);
      if (frame.type === 'final' || frame.type === 'done') {
        return turn.finish({ failed: frame.ok === false, confirmedSessionId: frame.ok === true ? sessionId : null });
      }
    }
  } catch {
    return failure();
  }
  return failure();
}

export class OperationIdConflictError extends Error {
  code = 'operation_id_conflict';

  constructor() {
    super('此操作编号已用于另一项操作');
  }
}

export class OperationIdLedger {
  #entries = new Map();

  constructor({ clock = Date.now, ttlMs = 10 * 60_000 } = {}) {
    this.clock = clock;
    this.ttlMs = ttlMs;
  }

  async run(operationId, work, { fingerprint, onReplay } = {}) {
    if (!operationId) return work();
    const now = this.clock();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(id);
    }
    const existing = this.#entries.get(operationId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new OperationIdConflictError();
      const result = await existing.promise;
      return onReplay ? onReplay(result) : result;
    }
    const entry = { fingerprint, expiresAt: Infinity, promise: null };
    entry.promise = Promise.resolve().then(work).finally(() => { entry.expiresAt = this.clock() + this.ttlMs; });
    this.#entries.set(operationId, entry);
    return entry.promise;
  }
}
