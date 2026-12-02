import crypto from 'node:crypto';
import path from 'node:path';
import { GOOGLE_PULSE_SOURCES } from './proactive-watermark.mjs';
import { stripForbiddenTerms } from './router-llm.mjs';

function cleanText(raw, fallback = '') {
  const cleaned = stripForbiddenTerms(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned || fallback;
}

function stableProposalId(seed) {
  return `prop-${crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 10)}`;
}

function matchesWorkspace(text, workspaceTitle) {
  const hay = String(text || '').toLowerCase();
  const needle = String(workspaceTitle || '').trim().toLowerCase();
  return Boolean(needle && hay.includes(needle));
}

function hasActiveRoutineCovering(routines, predicate) {
  return (Array.isArray(routines) ? routines : []).some((r) => r && r.active !== false && predicate(r));
}

/**
 * Generates up to 3 grounded "first delegation" proposals from real local context
 * (workspace progress, reminders, calendar, enabled connectors). Zero fabrication.
 */
export function buildFirstDelegationProposals({
  authorizedWorkspaces = [],
  workspaceProgress = [],
  activeDossiers = [],
  reminders = [],
  scheduleItems = [],
  routines = [],
  connectors = [],
  acceptedProposalIds = [],
} = {}) {
  const acceptedSet = new Set(Array.isArray(acceptedProposalIds) ? acceptedProposalIds : []);
  const proposals = [];

  const safeWorkspaces = (Array.isArray(authorizedWorkspaces) ? authorizedWorkspaces : [])
    .map((ws) => ({
      id: cleanText(ws?.id || ws?.label || ''),
      label: cleanText(ws?.label || ws?.title || (ws?.root ? path.basename(ws.root) : '')),
    }))
    .filter((ws) => ws.label);

  const safeProgress = (Array.isArray(workspaceProgress) ? workspaceProgress : [])
    .filter((item) => item && !GOOGLE_PULSE_SOURCES.has(item.sourceKind))
    .map((item) => ({
      topic: cleanText(item.topic, ''),
      text: cleanText(item.text, ''),
      quote: cleanText(item.quote, ''),
    }))
    .filter((item) => item.topic && (item.quote || item.text));

  // 1. Workspace progress watch routine
  const progressCandidate = safeProgress.find((item) => !hasActiveRoutineCovering(
    routines,
    (r) => matchesWorkspace(`${r.title || ''} ${r.instruction || ''} ${r.watchQuery || ''}`, item.topic),
  ));
  if (progressCandidate) {
    const wsTitle = progressCandidate.topic;
    const excerpt = (progressCandidate.quote || progressCandidate.text).slice(0, 56);
    const id = stableProposalId(`watch-ws:${wsTitle}`);
    proposals.push({
      id,
      title: `替你盯着「${wsTitle}」每日进展`,
      observation: `刚读到近期记录：「${excerpt}${excerpt.length >= 56 ? '…' : ''}」`,
      offer: '每天 09:00 只读巡检工作区进展与卡点，无新变化不打扰，有变化再推给你。',
      requirementLabel: '已读工作区 · 点一下建守候',
      actionKind: 'routine',
      workspaceTitle: wsTitle,
      prompt: `只读巡检「${wsTitle}」工作区近期进展与未决卡点，对比昨日变化；若无实质推进请静默，若有重要阻塞或关键推进再简明汇报。`,
      triggerKind: 'daily',
      timeOfDay: '09:00',
      scheduleLabel: '每天 09:00',
      accepted: acceptedSet.has(id),
    });
  }

  // 2. Pending reminders cleanup routine OR blank authorized workspace read-only triage session
  const openReminders = (Array.isArray(reminders) ? reminders : []).filter((r) => r && !r.done && cleanText(r.text));
  const hasReminderRoutine = hasActiveRoutineCovering(
    routines,
    (r) => /提醒|待办|清单|收尾/.test(`${r.title || ''} ${r.instruction || ''}`),
  );
  if (openReminders.length >= 2 && !hasReminderRoutine) {
    const sample = openReminders.slice(0, 2).map((r) => `「${cleanText(r.text).slice(0, 18)}」`).join('、');
    const id = stableProposalId('evening-reminders-triage');
    proposals.push({
      id,
      title: '每晚帮你收口未勾销的随手提醒',
      observation: `当前有 ${openReminders.length} 条未完成提醒（如 ${sample}）。`,
      offer: '每天 20:30 帮你把零散提醒归拢为明日优先顺序，能由我顺手垫半步的会标出来。',
      requirementLabel: '已连提醒事项 · 点一下建守候',
      actionKind: 'routine',
      workspaceTitle: null,
      prompt: '每晚 20:30 只读检查当前未勾销的随手提醒与明日日程，挑出最需要优先处理的 1–3 件事与可代劳线索；若全都已清空请静默。',
      triggerKind: 'daily',
      timeOfDay: '20:30',
      scheduleLabel: '每天 20:30',
      accepted: acceptedSet.has(id),
    });
  } else {
    const activeSet = new Set(
      (Array.isArray(activeDossiers) ? activeDossiers : [])
        .map((d) => cleanText(d?.workspaceTitle || '').toLowerCase())
        .filter(Boolean),
    );
    const progressSet = new Set(safeProgress.map((p) => p.topic.toLowerCase()));
    const freshWs = safeWorkspaces.find((ws) => !progressSet.has(ws.label.toLowerCase()) && !activeSet.has(ws.label.toLowerCase()))
      || safeWorkspaces.find((ws) => !activeSet.has(ws.label.toLowerCase()));
    if (freshWs && freshWs.label !== progressCandidate?.topic) {
      const id = stableProposalId(`triage-ws:${freshWs.label}`);
      proposals.push({
        id,
        title: `先摸清「${freshWs.label}」最值得接手的 3 件事`,
        observation: `已授权工作区「${freshWs.label}」，目前还没有正在跟进的后台会话。`,
        offer: '立刻开一条只读工作会话翻一遍目录与近况，给你理出 3 件可直接交给 Dot 推进的事。',
        requirementLabel: '只读梳理 · 不改文件',
        actionKind: 'session',
        workspaceTitle: freshWs.label,
        prompt: `请只读梳理工作区「${freshWs.label}」的上下文、近况文档与待办结构，不要修改任何文件；为我列出当前最值得由 Dot 长期接手推进的 3 件事，以及各自需要确认的前提。`,
        triggerKind: null,
        timeOfDay: null,
        scheduleLabel: '立即梳理',
        accepted: acceptedSet.has(id),
      });
    }
  }

  // 3. Cross-source morning brief
  const enabledNonCoreSources = (Array.isArray(connectors) ? connectors : [])
    .filter((c) => c && c.enabled && c.connected && ['flomo', 'dida', 'apple_calendar', 'apple_reminders'].includes(c.id))
    .map((c) => cleanText(c.title || c.id));
  const safeSchedule = (Array.isArray(scheduleItems) ? scheduleItems : []).filter((s) => s && cleanText(s.title));
  const hasMorningRoutine = hasActiveRoutineCovering(
    routines,
    (r) => (r.timeOfDay === '08:30' || r.timeOfDay === '08:00') && /早报|速览|对齐|日程/.test(`${r.title || ''} ${r.instruction || ''}`),
  );
  if ((safeSchedule.length > 0 || enabledNonCoreSources.length > 0) && !hasMorningRoutine) {
    const sourceLabels = [...new Set([
      ...(safeSchedule.length > 0 ? ['今日日程'] : []),
      ...enabledNonCoreSources,
    ])].slice(0, 3);
    const id = stableProposalId('morning-cross-source-brief');
    proposals.push({
      id,
      title: '每天 08:30 送一份跨源早间速览',
      observation: `已接入 ${sourceLabels.join('、') || '本机日程与工作区'}。`,
      offer: '每天早上把今日日程、未完提醒与工作区重点交叉对齐，只挑真正需要你拍板的事提醒你。',
      requirementLabel: '零打扰 · 仅在有事时推送',
      actionKind: 'routine',
      workspaceTitle: safeWorkspaces[0]?.label || null,
      prompt: '每天 08:30 只读对齐今日日程、未勾销提醒与已授权工作区重点，合并生成一份极简干练的早间速览（最多 3 个要点）；若今日无明显冲突或重点则静默。',
      triggerKind: 'daily',
      timeOfDay: '08:30',
      scheduleLabel: '每天 08:30',
      accepted: acceptedSet.has(id),
    });
  }

  return proposals.slice(0, 3);
}
