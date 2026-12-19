import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STALL_CAUSE_LABELS = Object.freeze({
  auth_expired: '授权或密钥失效',
  no_api_web_gap: '网页/后台缺 API 阻断闭环',
  permission_pending: '等待人工审批或准奏',
  timeout_or_transport: '网络波动或长任务超时',
  sentinel_blocked: 'Sentinel 安全门拦截',
  dismissed_prebake: '用户拒绝了预办方向',
  cancelled_action: '用户取消了外写确认',
  user_takeover: '用户手动中断或中途改向',
  model_empty: '模型返回空结果',
  worker_tool_issue: '工具执行结果待核对',
  runtime_error: '运行时异常',
});

function redactDetail(raw) {
  return String(raw || '')
    .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})/giu, '[已脱敏]')
    .replace(/file:\/\/\/[^\s，。；、)"'`]+/giu, '[本地路径]')
    .replace(/(?:\/Users\/|\/home\/|\/var\/folders\/|~\/)[^\s，。；、)"'`]+/gu, '[本地路径]')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/gu, '[本地路径]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 180);
}

/**
 * Classifies a stalled or failed delegation reason into structured blocker taxonomy.
 */
export function classifyDelegationStall(reason) {
  const detail = redactDetail(reason);
  const low = detail.toLowerCase();
  if (/sentinel|secret_blocked|安全门/.test(low)) {
    return { cause: 'sentinel_blocked', label: STALL_CAUSE_LABELS.sentinel_blocked, detail };
  }
  if (/401|403|unauthori|invalid_grant|token.*expir|auth.*fail|keychain|needs_authorization|未授权|未开启|失效/.test(low)) {
    return { cause: 'auth_expired', label: STALL_CAUSE_LABELS.auth_expired, detail };
  }
  if (/captcha|cloudflare|login|sign in|no_api|mcp|playwright|selenium|网页|登录态|手动/.test(low)) {
    return { cause: 'no_api_web_gap', label: STALL_CAUSE_LABELS.no_api_web_gap, detail };
  }
  if (/approval|pending|waiting|needs_user_input|confirm|拍板|确认/.test(low)) {
    return { cause: 'permission_pending', label: STALL_CAUSE_LABELS.permission_pending, detail };
  }
  if (/dismiss|拒绝预办/.test(low)) {
    return { cause: 'dismissed_prebake', label: STALL_CAUSE_LABELS.dismissed_prebake, detail };
  }
  if (/cancel|已取消/.test(low)) {
    return { cause: 'cancelled_action', label: STALL_CAUSE_LABELS.cancelled_action, detail };
  }
  if (/interrupt|abort|steer|改向|停止/.test(low)) {
    return { cause: 'user_takeover', label: STALL_CAUSE_LABELS.user_takeover, detail };
  }
  if (/timeout|aborted|timed out|enotfound|econnrefused|econnreset|network|transport|502|503|504|超时/.test(low)) {
    return { cause: 'timeout_or_transport', label: STALL_CAUSE_LABELS.timeout_or_transport, detail };
  }
  if (/empty|no result|未生成|空结果/.test(low)) {
    return { cause: 'model_empty', label: STALL_CAUSE_LABELS.model_empty, detail };
  }
  return { cause: 'runtime_error', label: STALL_CAUSE_LABELS.runtime_error, detail };
}

function atomicWriteJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Tracks 90% -> 100% real-world task delegation completion and blocker causes.
 */
export function createDelegationLedger(filePath, { maxEntries = 200 } = {}) {
  const cap = Math.max(20, Number(maxEntries) || 200);
  let entries = [];

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed?.entries)) {
        entries = parsed.entries.slice(-cap);
      }
    } catch {
      entries = [];
    }
  }

  function persist() {
    if (!filePath) return;
    atomicWriteJsonFile(filePath, { version: 1, entries });
  }

  function record({
    source = 'worker_session',
    outcome = 'completed_100',
    cause = null,
    label = '',
    detail = '',
    durationMs = null,
    now = new Date(),
  } = {}) {
    const replied = source === 'worker_session' && outcome === 'replied';
    const validOutcome = replied || ['completed_100', 'stalled_90', 'failed'].includes(outcome) ? outcome : 'stalled_90';
    let resolvedCause = cause || null;
    let resolvedLabel = redactDetail(label);
    let resolvedDetail = redactDetail(detail);

    if (replied) {
      resolvedLabel ||= '已回复';
    } else if (validOutcome !== 'completed_100' && !resolvedCause) {
      const classified = classifyDelegationStall(detail || label);
      resolvedCause = classified.cause;
      resolvedLabel = resolvedLabel || classified.label;
      resolvedDetail = resolvedDetail || classified.detail;
    } else if (resolvedCause && !resolvedLabel) {
      resolvedLabel = STALL_CAUSE_LABELS[resolvedCause] || resolvedCause;
    }

    const entry = {
      id: `dlg-${crypto.randomUUID().slice(0, 12)}`,
      ts: new Date(now).toISOString(),
      source: String(source || 'worker_session'),
      outcome: validOutcome,
      cause: validOutcome === 'completed_100' || replied ? null : (resolvedCause || 'runtime_error'),
      label: resolvedLabel || (validOutcome === 'completed_100' ? '完整闭环' : STALL_CAUSE_LABELS.runtime_error),
      detail: resolvedDetail,
      durationMs: Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Math.round(Number(durationMs)) : null,
    };

    entries.push(entry);
    if (entries.length > cap) {
      entries = entries.slice(-cap);
    }
    try {
      persist();
    } catch {
      // Non-fatal persistence failure
    }
    return entry;
  }

  function getSummary({ windowDays = 7, now = new Date() } = {}) {
    const days = Math.max(1, Math.min(90, Number(windowDays) || 7));
    const cutoffMs = new Date(now).getTime() - days * 86_400_000;
    const recent = entries.filter((e) => {
      const ts = Date.parse(e?.ts || '');
      return Number.isFinite(ts) && ts >= cutoffMs;
    });

    const total = recent.length;
    const completed100 = recent.filter((e) => e.outcome === 'completed_100').length;
    const stalled90 = recent.filter((e) => e.outcome === 'stalled_90').length;
    const failed = recent.filter((e) => e.outcome === 'failed').length;
    const replied = recent.filter((e) => e.outcome === 'replied').length;
    const assessed = total - replied;
    const completionRate = assessed > 0 ? Number((completed100 / assessed).toFixed(3)) : null;

    const blockerMap = new Map();
    const bySource = {};
    for (const item of recent) {
      bySource[item.source] ??= { total: 0, completed100: 0, stalled90: 0, failed: 0 };
      bySource[item.source].total += 1;
      if (item.outcome === 'replied') {
        bySource[item.source].replied = (bySource[item.source].replied || 0) + 1;
        continue;
      }
      if (item.outcome === 'completed_100') bySource[item.source].completed100 += 1;
      else if (item.outcome === 'stalled_90') bySource[item.source].stalled90 += 1;
      else bySource[item.source].failed += 1;

      if (item.outcome !== 'completed_100') {
        const key = item.cause || 'runtime_error';
        const cur = blockerMap.get(key) || { cause: key, label: STALL_CAUSE_LABELS[key] || item.label || key, count: 0 };
        cur.count += 1;
        blockerMap.set(key, cur);
      }
    }

    const topBlockers = [...blockerMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    return {
      windowDays: days,
      total,
      completed100,
      stalled90,
      failed,
      replied,
      completionRate,
      topBlockers,
      bySource,
      recentEntries: recent.slice(-15).reverse(),
    };
  }

  return {
    record,
    getSummary,
    listEntries: () => [...entries],
  };
}
