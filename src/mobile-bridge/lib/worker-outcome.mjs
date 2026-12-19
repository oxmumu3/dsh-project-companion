// A successful runtime turn proves transport, not delivery. Only use evidence
// from this run. The assistant's prose is never parsed to infer success.
export function workerOutcome(result, { pending = false, documentReady = false, receipt = '' } = {}) {
  const reason = result?.reason?.kind || result?.code;
  const stalled = (cause, label, detail) => ({
    outcome: 'stalled_90', status: 'wait', cause, label, detail,
  });
  if (pending || ['approval', 'needs_user_input', 'blocked'].includes(reason)) {
    return stalled('permission_pending', '待确认', '请在工作会话中查看待确认的事项。');
  }
  if (['interrupted', 'aborted', 'turn_aborted'].includes(reason)) {
    return stalled('user_takeover', '已中断', '本轮已停止，已提交的操作请查看原回执。');
  }
  if (!result?.ok || (reason && !['completed', 'markdown'].includes(reason))) {
    return stalled('runtime_error', '未能确认结果', '请打开工作会话核对最新进展。');
  }
  // A verified result supersedes earlier failed attempts. A transport ACK,
  // tool success, approval, or a previous document is never enough on its own.
  if (documentReady || receipt) {
    return {
      outcome: 'completed_100', status: documentReady ? 'done' : 'quiet', cause: null,
      label: documentReady ? '成稿就绪' : '已有执行回执',
      detail: receipt || '本轮成稿可在事项详情中查看。',
    };
  }
  const steps = Array.isArray(result.toolSteps) ? result.toolSteps : [];
  if (steps.some(step => ['wait', 'error', 'failed', 'run'].includes(step?.status))) {
    return stalled('worker_tool_issue', '有步骤未确认', '有工具执行异常或缺少回执，请查看工作会话。');
  }
  if (!result.replyText?.trim()) {
    return stalled('model_empty', '未收到结果', '本轮没有返回文字或可核对的结果。');
  }
  return { outcome: 'replied', status: 'quiet', cause: null, label: '已回复', detail: '已收到工作会话回复。' };
}

export function belongsToSession(action, sessionId) {
  return Boolean(sessionId && (action?.sessionId === sessionId || action?.resumeContext?.sessionId === sessionId));
}

// Exclude generic approval, queue admission and simulated or in-flight work.
// These receipt types are produced by Dot's own action executor.
export function workerActionEvidence(actions, sessionId, previousIds) {
  let receipt = '';
  for (const action of actions) {
    if (!belongsToSession(action, sessionId)) continue;
    if (action.status === 'pending' || action.status === 'executing') return { pending: true };
    if (previousIds.has(action.id) || action.status !== 'executed' || !action.receiptText?.trim()) continue;
    if (action.verifiedReceipt || ['sp_task_write', 'micro_card_enable'].includes(action.actionType)) {
      receipt = action.receiptText;
    }
  }
  return { receipt };
}
