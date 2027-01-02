const STAGE_LABELS = {
  local_chief: '本机主动参谋',
  google_chief: '邮件与日程巡检',
  routine: '定时例行巡检',
  memory_dream: '夜间记忆整理',
  entity_wiki: '实体档案同步',
};

const STAGE_PRIORITY = ['google_chief', 'local_chief', 'routine', 'memory_dream', 'entity_wiki'];

function redactFailureText(raw) {
  return String(raw || '')
    .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})/gi, '[已脱敏]')
    .replace(/(?:\/Users\/|\/home\/|C:\\Users\\)[^\s"'`]+/g, '[本机路径]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function classifyBackgroundFailure(error) {
  const message = String(error?.message || error || '');
  // A provider error can follow several lines of CLI startup diagnostics.
  // Classify before display truncation, but never retain those diagnostics.
  if (/\bno api key for provider\b/i.test(message)) return {
    code: 'model_auth_missing',
    hint: '这台 Mac 的后台巡检没有可用的模型授权。请在电脑端核对模型配置，恢复后会自动复查。',
    detail: 'Missing model authorization',
  };
  if (/\bACCOUNT_QUOTA\b|\binsufficient balance\b|余额不足/i.test(message)) return {
    code: 'balance_insufficient',
    hint: '当前模型账号余额不足。请在电脑上查看账号与余额，恢复后会自动复查。',
    detail: 'Insufficient model account balance',
  };
  if (/\busage_guard_stopped\b|\bmax_tool_calls\b|\bmax_steps\b|已达到用量限制/i.test(message)) return {
    code: 'usage_guard_stopped',
    hint: '本轮后台核查达到单轮工具或步数上限，未计为系统故障；可在电脑端查看用量明细或缩窄例行范围。',
    detail: 'Per-run usage guard reached',
  };
  if (message === 'chief_delivery_failed') return {
    code: 'delivery_failed', hint: '主动提醒未能交给通知通道，请在电脑端检查连接。', detail: message,
  };
  if (message === 'empty_follow_up_result') return {
    code: 'empty_result', hint: '复查没有返回有效结果，请在电脑端检查模型运行状态。', detail: message,
  };
  const raw = redactFailureText(message);
  const low = raw.toLowerCase();
  if (/401|403|unauthori|invalid_grant|token.*expir|auth.*fail|keychain|needs_authorization|未授权|登录失效/.test(low)) {
    return {
      code: 'auth_expired',
      hint: '授权或密钥可能已失效，请前往「连接」检查并重新授权后自动恢复。',
      detail: raw,
    };
  }
  if (/429|quota|rate.?limit|resource_exhausted|余额|限流/.test(low)) {
    return {
      code: 'quota_limited',
      hint: '上游接口触发限流或配额不足，系统将自动退避重试，也可稍后检查配额。',
      detail: raw,
    };
  }
  if (/enotfound|econnrefused|econnreset|etimedout|network|fetch failed|offline|socket|dns|proxy|502|503|504/.test(low)) {
    return {
      code: 'network_offline',
      hint: '本机网络或代理暂时不可达，网络恢复后下次巡检将自动清零。',
      detail: raw,
    };
  }
  if (/timeout|aborted|timed out|超时/.test(low)) {
    return {
      code: 'timeout',
      hint: '后台任务响应超时，系统已安排退避重试。',
      detail: raw,
    };
  }
  if (/404|model_not_found|model.*unavail|not found|incompatible|版本过旧/.test(low)) {
    return {
      code: 'model_unavailable',
      hint: '当前后台服务配置或可用模型异常，请检查电脑端连接与运行状态。',
      detail: raw,
    };
  }
  return {
    code: 'runtime_error',
    hint: '后台巡检多次未顺利完成，可在电脑端检查运行日志或稍后手动触发重试。',
    detail: raw,
  };
}

export function createBackgroundHealthTracker({
  threshold = 3,
  initialState = null,
} = {}) {
  const minThreshold = Math.max(1, Number(threshold) || 3);
  const stages = {};

  if (initialState && typeof initialState === 'object' && initialState.stages && typeof initialState.stages === 'object') {
    for (const [k, v] of Object.entries(initialState.stages)) {
      if (!v || typeof v !== 'object') continue;
      stages[k] = {
        stage: k,
        consecutiveFailures: Math.max(0, Number(v.consecutiveFailures) || 0),
        reasonCode: typeof v.reasonCode === 'string' ? v.reasonCode : null,
        hint: typeof v.hint === 'string' ? v.hint : '',
        firstFailedAt: typeof v.firstFailedAt === 'string' ? v.firstFailedAt : null,
        lastFailedAt: typeof v.lastFailedAt === 'string' ? v.lastFailedAt : null,
        lastSuccessAt: typeof v.lastSuccessAt === 'string' ? v.lastSuccessAt : null,
        dismissedAtCount: Math.max(0, Number(v.dismissedAtCount) || 0),
        dismissedReasonCode: typeof v.dismissedReasonCode === 'string' ? v.dismissedReasonCode : null,
      };
    }
  }

  function ensureStage(stage) {
    const key = String(stage || 'runtime').trim() || 'runtime';
    if (!stages[key]) {
      stages[key] = {
        stage: key,
        consecutiveFailures: 0,
        reasonCode: null,
        hint: '',
        firstFailedAt: null,
        lastFailedAt: null,
        lastSuccessAt: null,
        dismissedAtCount: 0,
        dismissedReasonCode: null,
      };
    }
    return stages[key];
  }

  function recordFailure(stage, error, now = new Date()) {
    const entry = ensureStage(stage);
    const iso = new Date(now).toISOString();
    const classified = classifyBackgroundFailure(error);
    if (entry.consecutiveFailures === 0) entry.firstFailedAt = iso;
    entry.consecutiveFailures += 1;
    entry.reasonCode = classified.code;
    entry.hint = classified.hint;
    entry.lastFailedAt = iso;
    // Re-surface if the failure cause changed after a prior dismiss.
    if (entry.dismissedReasonCode && entry.dismissedReasonCode !== classified.code) {
      entry.dismissedAtCount = 0;
      entry.dismissedReasonCode = null;
    }
    return { ...entry };
  }

  function recordSuccess(stage, now = new Date()) {
    const entry = ensureStage(stage);
    const hadFailures = entry.consecutiveFailures > 0;
    entry.consecutiveFailures = 0;
    entry.reasonCode = null;
    entry.hint = '';
    entry.firstFailedAt = null;
    entry.dismissedAtCount = 0;
    entry.dismissedReasonCode = null;
    entry.lastSuccessAt = new Date(now).toISOString();
    return hadFailures;
  }

  function resetAll(now = new Date()) {
    let changed = false;
    for (const key of Object.keys(stages)) {
      if (recordSuccess(key, now)) changed = true;
    }
    return changed;
  }

  function dismiss(stage = null) {
    let changed = false;
    const targets = stage ? [String(stage)] : Object.keys(stages);
    for (const key of targets) {
      const entry = stages[key];
      if (!entry || entry.consecutiveFailures < minThreshold) continue;
      if (entry.dismissedAtCount !== entry.consecutiveFailures || entry.dismissedReasonCode !== entry.reasonCode) {
        entry.dismissedAtCount = entry.consecutiveFailures;
        entry.dismissedReasonCode = entry.reasonCode;
        changed = true;
      }
    }
    return changed;
  }

  function activeBanner() {
    const candidates = Object.values(stages)
      .filter((entry) =>
        entry.consecutiveFailures >= minThreshold
        && !(entry.dismissedAtCount >= entry.consecutiveFailures && entry.dismissedReasonCode === entry.reasonCode),
      )
      .sort((a, b) => {
        const pa = STAGE_PRIORITY.indexOf(a.stage);
        const pb = STAGE_PRIORITY.indexOf(b.stage);
        const ra = pa === -1 ? 99 : pa;
        const rb = pb === -1 ? 99 : pb;
        return ra - rb || b.consecutiveFailures - a.consecutiveFailures;
      });
    const top = candidates[0];
    if (!top) return null;
    const stageLabel = STAGE_LABELS[top.stage] || '后台巡检';
    return {
      id: `bg-fail-${top.stage}-${top.consecutiveFailures}`,
      stage: top.stage,
      stageLabel,
      consecutiveFailures: top.consecutiveFailures,
      reasonCode: top.reasonCode || 'runtime_error',
      summary: `${stageLabel}已连续 ${top.consecutiveFailures} 次未成功`,
      hint: top.hint || '请检查电脑端连接与授权状态，恢复后将自动消失。',
      lastFailedAt: top.lastFailedAt,
    };
  }

  function serialize() {
    return { stages: JSON.parse(JSON.stringify(stages)) };
  }

  function summary() {
    const failingStages = Object.values(stages)
      .filter((e) => e.consecutiveFailures > 0)
      .map((e) => ({
        stage: e.stage,
        consecutiveFailures: e.consecutiveFailures,
        reasonCode: e.reasonCode,
        lastFailedAt: e.lastFailedAt,
      }));
    return {
      threshold: minThreshold,
      failingStages,
      banner: activeBanner(),
    };
  }

  return {
    recordFailure,
    recordSuccess,
    resetAll,
    dismiss,
    activeBanner,
    serialize,
    summary,
  };
}
