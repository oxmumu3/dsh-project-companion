import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { toChannelPlainText } from './channel-pipeline.mjs';
import { forwardSummaryToWeChat } from './notify.mjs';
import { stripForbiddenTerms } from './router-llm.mjs';
import { classifyActionRisk, scanSensitiveOutboundPayload } from './sentinel-guard.mjs';

const execFileAsync = promisify(execFile);
const GOG_BIN = process.env.DOT_MOBILE_GOG_BIN || '';

export function buildActionConfirmWidget(pendingAction) {
  if (!pendingAction) return null;
  const payload = {};
  for (const [k, v] of Object.entries(pendingAction.payload || {})) {
    if (v != null && String(v).trim() !== '') {
      payload[k] = String(v);
    }
  }
  return {
    id: `wdg-act-${pendingAction.id}`,
    kind: 'action_confirm',
    title: stripForbiddenTerms(pendingAction.title || '待确认动作'),
    subtitle: stripForbiddenTerms(pendingAction.subtitle || ''),
    actionId: pendingAction.id,
    actionType: pendingAction.actionType,
    riskLevel: pendingAction.riskLevel || classifyActionRisk(pendingAction.actionType),
    status: pendingAction.status || 'pending',
    ...(pendingAction.expiresAt ? { expiresAt: pendingAction.expiresAt } : {}),
    primaryLabel: pendingAction.primaryLabel || '准奏执行',
    fields: Array.isArray(pendingAction.fields) ? pendingAction.fields : [],
    payload,
    receiptText: pendingAction.receiptText ? stripForbiddenTerms(pendingAction.receiptText) : null,
  };
}

/**
 * Deterministic Sentinel executor outside LLM prompt context.
 * All Gmail operations strictly enforce `--gmail-no-send` (draft-only safety).
 */
export async function executeMacPendingAction(
  pendingAction,
  { sendWeChatImpl = forwardSummaryToWeChat, execFileImpl = null, dispatchDesktopImpl = null, outboundDeliveryGuard = null } = {}
) {
  if (!pendingAction || typeof pendingAction !== 'object') {
    return { ok: false, error: '未找到待执行动作记录' };
  }

  const type = pendingAction.actionType;
  const payload = pendingAction.payload || {};

  if (type === 'gmail_draft' || type === 'wechat_send') {
    const secretScan = scanSensitiveOutboundPayload({ actionType: type, payload });
    if (secretScan.blocked) {
      return { ok: false, code: secretScan.code, error: secretScan.error };
    }
  }

  if (type === 'gmail_draft') {
    const subject = String(payload.subject || pendingAction.title || '工作沟通草稿').trim();
    const body = String(payload.body || '').trim();
    const to = String(payload.to || '').trim();
    const account = String(payload.account || '').trim();
    if (!body) {
      return { ok: false, error: '邮件草稿正文为空，未能写入草稿箱' };
    }
    const inTestWithoutMock =
      (process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT)) && !execFileImpl;
    if (inTestWithoutMock) {
      return { ok: false, error: '测试环境未注入邮箱草稿执行器' };
    }
    if (!execFileImpl && (!GOG_BIN || !fs.existsSync(GOG_BIN))) {
      return { ok: false, error: '本机未配置外部邮件草稿工具' };
    }
    const runner = execFileImpl || execFileAsync;
    // CRITICAL SAFETY: always pass `--gmail-no-send` so no outbound email can ever leave autonomously.
    const args = [
      ...(account ? ['--account', account] : []),
      '--gmail-no-send',
      'gmail',
      'drafts',
      'create',
      ...(to ? ['--to', to] : []),
      '--subject',
      subject,
      '--body',
      body,
      '-j',
    ];
    try {
      const { stdout } = await runner(GOG_BIN, args, { timeout: 15_000 });
      let draftId = '';
      try {
        const parsed = JSON.parse(String(stdout || '{}'));
        draftId = parsed?.draft?.id || parsed?.id || '';
      } catch {
        draftId = '';
      }
      const idNote = draftId ? ` · 草稿 ID ${String(draftId).slice(0, 14)}` : '';
      return {
        ok: true,
        ...(draftId ? { verifiedReceipt: true } : {}),
        receiptText: `已真实存入${account ? ` ${account} ` : ''}草稿箱（仅存草稿未发送${idNote}）`,
      };
    } catch (err) {
      return {
        ok: false,
        error: stripForbiddenTerms(err?.message || '创建 Gmail 草稿失败'),
      };
    }
  }

  if (type === 'wechat_send') {
    const title = toChannelPlainText(String(payload.title || pendingAction.title || 'Dot 手机摘要').trim(), { includeLinkUrls: false })
      || 'Dot 手机摘要';
    const body = toChannelPlainText(String(payload.body || '').trim(), { includeLinkUrls: true });
    if (!body) {
      return { ok: false, error: '待发微信内容为空' };
    }
    const dispatch = () => sendWeChatImpl({ title, body });
    const res = outboundDeliveryGuard && pendingAction.id
      ? await outboundDeliveryGuard.deliver({
          deliveryKey: `sentinel:wechat:${pendingAction.id}`,
          maxAttempts: 2,
          backoffMs: 300,
          sendFn: async () => {
            const out = await dispatch();
            if (out && typeof out === 'object') return out;
            return { ok: false, outcome: 'uncertain', retrySafe: false, error: 'wechat_send_unknown' };
          },
        })
      : await dispatch();
    if (!res?.ok) {
      return { ok: false, error: stripForbiddenTerms(res?.error || '微信推送失败') };
    }
    return {
      ok: true,
      ...(!res.simulated && res.outcome === 'sent' ? { verifiedReceipt: true } : {}),
      receiptText: res?.simulated
        ? '微信推送通道模拟核验通过（测试环境）'
        : `已通过本机 dsh-wechat 真实投递至微信（${title.slice(0, 18)}）`,
    };
  }

  if (type === 'desktop_agent_run') {
    if (typeof dispatchDesktopImpl !== 'function') {
      return { ok: false, error: '当前未挂载桌面工位派工器' };
    }
    const res = await dispatchDesktopImpl(payload);
    if (!res?.ok) {
      return { ok: false, error: stripForbiddenTerms(res?.error || '桌面派工未就绪') };
    }
    return {
      ok: true,
      receiptText: stripForbiddenTerms(res.receiptText || '已真实派发至电脑工作台执行'),
    };
  }

  if (type === 'ios_calendar_event' || type === 'ios_reminder') {
    return {
      ok: false,
      error: '该动作需由 iPhone 原生系统日历/提醒事项写库回执完成',
    };
  }

  return { ok: false, error: `未知待确认动作类型：${path.basename(String(type || ''))}` };
}
