/**
 * Cross-Agent Read-Only Activity Projection (`dot-memory/handoffs/*.jsonl` -> Mobile / Desktop UI).
 * Aggregates raw per-turn handoff entries from external coding/desktop agents (Antigravity, Codex,
 * Claude Code, Hermes, WorkBuddy, Cursor) into workspace-grouped session threads and curated
 * active tasks without ever mutating external agent logs or breaking local privacy fences.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CROSS_AGENT_LABELS = Object.freeze({
  antigravity: 'Antigravity',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  qoder: 'Qoder',
  hermes: 'Hermes',
  workbuddy: 'WorkBuddy',
  cursor: 'Cursor',
  custom: '外部工具',
});

const PENDING_CUE_RE = /WAITING_FOR_REVIEW|等待审核|待拍板|待确认|待定|待复核|待过一遍|待终定|需补齐|准备在|卡住|阻塞|blocked|待处理|下一步|待验收/iu;
const CONCLUDED_CUE_RE = /彻底治好了|已全部落地并实时生效|已全部渲染验收完毕|已按原定.*全部落盘|已正式发布|独立复核.*都已生效|已全部完成并验真|已提交.*并完成验收|搞定了/iu;
const ACTIVE_STATUSES = new Set(['blocked', 'error', 'waiting', 'running']);

function stripLocalPathTokens(text) {
  return String(text || '')
    // Full markdown links [label](file:///...), [label](</path/with spaces>), or [label](https://...) -> label
    .replace(/\[([^\]]+)\]\(<?(?:file:\/\/\/|https?:\/\/|\/)[^>)]*>?\)/gu, '$1')
    // Truncated dangling markdown links at end of summary: [label](file:///... or [label](</Users/...
    .replace(/\[([^\]]+)\]\(<?(?:file:\/\/\/|https?:\/\/|\/)[^)\s>]*$/gu, '$1')
    // Bare file:// URIs -> basename
    .replace(/file:\/\/\/[^\s)\]>]+/gu, (match) => {
      try {
        const decoded = decodeURIComponent(match.replace(/^file:\/\//u, '').split('#')[0]);
        return path.basename(decoded) || '本地文件';
      } catch {
        return '本地文件';
      }
    })
    // Bare macOS/Linux home paths -> basename
    .replace(/(?:\/Users|\/home)\/[^\s"'`)\],;，。；>]+/gu, (match) => {
      const cleaned = match.replace(/[.,:;!?]+$/u, '');
      const base = path.basename(cleaned);
      return base && base.length <= 64 ? base : '本地路径';
    });
}

export function sanitizeCrossAgentText(raw, fallback = '', maxLen = 280) {
  const cleaned = stripLocalPathTokens(raw)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatCrossAgentTime(tsIso, nowMs = Date.now()) {
  const ms = Date.parse(String(tsIso || ''));
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const d = new Date(ms);
  const now = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return hhmm;
  }
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hhmm}`;
}

function resolveAgentLabel(agent) {
  const key = String(agent || 'custom').trim().toLowerCase();
  return CROSS_AGENT_LABELS[key] || '外部工具';
}

function deriveThreadTitle(turns, fallbackWorkspace) {
  // Prefer earliest substantive non-trivial prompt/title so follow-up "1" or "OK" doesn't clobber the topic.
  for (const turn of turns) {
    const candidate = sanitizeCrossAgentText(turn.title || '', '', 72)
      .replace(/^(?:OK[，,。\s]*|好的[，,。\s]*|可以[，,。\s]*|嗯[，,。\s]*|诶[，,。\s]*|哈喽[，,。\s]*)/iu, '')
      .trim();
    if (candidate.length >= 6) {
      return candidate.length > 48 ? `${candidate.slice(0, 47).trimEnd()}…` : candidate;
    }
  }
  const latest = turns[turns.length - 1];
  const fromSummary = sanitizeCrossAgentText(latest?.summary || latest?.title || '', '', 48);
  return fromSummary || `${fallbackWorkspace || '工作区'}跨端会话`;
}

function classifyActiveTask({
  status,
  lastTsMs,
  nowMs,
  turnCount,
  mutatedTotal,
  toolsTotal,
  latestSummary,
  nextSteps,
  isDismissed,
  isHandedOff,
}) {
  if (isDismissed || isHandedOff) return false;
  const ageMs = Math.max(0, nowMs - lastTsMs);
  if (ACTIVE_STATUSES.has(status)) {
    return ageMs <= 7 * 86_400_000;
  }
  if (ageMs > 48 * 3_600_000) return false;

  const hasNextSteps = Array.isArray(nextSteps) && nextSteps.length > 0;
  const hasPendingCue = hasNextSteps || PENDING_CUE_RE.test(latestSummary);
  if (hasPendingCue) return true;

  const hasConcludedCue = CONCLUDED_CUE_RE.test(latestSummary);
  if (hasConcludedCue) return false;

  const isPureQa = mutatedTotal === 0 && turnCount <= 2 && toolsTotal <= 16;
  if (isPureQa) return false;

  return mutatedTotal >= 1 || turnCount >= 3;
}

const CODEX_MUTATING_TOOL_RE = /write|edit|replace|apply_patch|run_command|shell|exec|bash/iu;
const CODEX_PREAMBLE_RE = /^\s*(?:#\s*AGENTS\.md\s+instructions\s+for\b|<(?:app-context|environment_context|permissions\s+instructions|collaboration_mode|codex_apps_client_time_context|multi_agent_role|multi_agent_mode|tools)\b)/iu;

function extractCodexText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string' && part.trim()) {
      parts.push(part.trim());
    } else if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) {
      parts.push(part.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function collectCodexDateDirs(sessionsRoot, sinceDays, nowMs) {
  const dirs = [];
  const seen = new Set();
  const days = Math.max(1, Number(sinceDays) || 7) + 1;
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 0; i <= days; i += 1) {
    const d = new Date(nowMs - i * 86_400_000);
    const variants = [
      path.join(sessionsRoot, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())),
      path.join(sessionsRoot, String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())),
    ];
    for (const dir of variants) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      try {
        if (fs.statSync(dir).isDirectory()) dirs.push(dir);
      } catch {}
    }
  }
  return dirs;
}

function parseCodexRolloutFile(filePath, st) {
  const headBytes = Math.min(65_536, st.size);
  const tailStart = Math.max(0, st.size - 131_072);
  const tailBytes = st.size - tailStart;
  if (headBytes <= 0 || tailBytes <= 0) return null;

  const fd = fs.openSync(filePath, 'r');
  let headRaw = '';
  let tailRaw = '';
  try {
    const headBuf = Buffer.alloc(headBytes);
    fs.readSync(fd, headBuf, 0, headBytes, 0);
    headRaw = headBuf.toString('utf8');
    if (tailStart === 0 && tailBytes === headBytes) {
      tailRaw = headRaw;
    } else {
      const tailBuf = Buffer.alloc(tailBytes);
      fs.readSync(fd, tailBuf, 0, tailBytes, tailStart);
      tailRaw = tailBuf.toString('utf8');
    }
  } finally {
    fs.closeSync(fd);
  }

  const headLines = headRaw.split('\n').filter((l) => l.trim());
  const tailAllLines = tailRaw.split('\n');
  const tailLines = (tailStart > 0 ? tailAllLines.slice(1) : tailAllLines).filter((l) => l.trim());

  let sessionId = '';
  let cwd = '';
  let isSubagent = false;
  let initialPrompt = '';
  let metaSnapshot = '';

  for (const line of headLines) {
    try {
      const row = JSON.parse(line);
      const rType = String(row?.type || '').toLowerCase();
      const pl = row?.payload && typeof row.payload === 'object' ? row.payload : null;
      if (rType === 'session_meta' && pl) {
        if (!sessionId && (pl.id || pl.session_id)) {
          sessionId = String(pl.id || pl.session_id).trim();
        }
        if (typeof pl.cwd === 'string' && pl.cwd.trim()) {
          cwd = pl.cwd.trim();
        }
        if (pl.source && typeof pl.source === 'object' && pl.source.subagent) {
          isSubagent = true;
        }
        metaSnapshot += ` ${String(pl.cwd || '')} ${String(pl.originator || '')}`;
      } else if (!initialPrompt) {
        if (rType === 'event_msg' && pl && pl.type === 'user_message' && typeof pl.message === 'string' && pl.message.trim()) {
          if (!CODEX_PREAMBLE_RE.test(pl.message)) initialPrompt = pl.message.trim();
        } else if (rType === 'response_item' && pl && pl.type === 'message' && String(pl.role || '').toLowerCase() === 'user') {
          const t = extractCodexText(pl.content);
          if (t && !CODEX_PREAMBLE_RE.test(t)) initialPrompt = t;
        }
      }
    } catch {}
  }

  if (isSubagent) return null;

  let turnTrigger = '';
  let lastUserPrompt = '';
  let lastAssistantReply = '';
  let lastTs = '';
  let toolCalls = 0;
  let mutatedFiles = 0;
  let aborted = false;

  for (const line of tailLines) {
    try {
      const row = JSON.parse(line);
      if (typeof row?.timestamp === 'string' && row.timestamp.trim()) {
        lastTs = row.timestamp.trim();
      }
      const rType = String(row?.type || '').toLowerCase();
      const pl = row?.payload && typeof row.payload === 'object' ? row.payload : null;
      if (!pl) continue;

      if (rType === 'turn_context' && typeof pl.cwd === 'string' && pl.cwd.trim()) {
        cwd = pl.cwd.trim();
      } else if (rType === 'event_msg') {
        const eType = String(pl.type || '').toLowerCase();
        if (eType === 'task_started' && pl.turn_attribution?.turn_trigger) {
          turnTrigger = String(pl.turn_attribution.turn_trigger);
        } else if (eType === 'user_message' && typeof pl.message === 'string' && pl.message.trim()) {
          if (!CODEX_PREAMBLE_RE.test(pl.message)) {
            if (!initialPrompt) initialPrompt = pl.message.trim();
            lastUserPrompt = pl.message.trim();
          }
          aborted = false;
        } else if (eType === 'task_complete' || eType === 'agent_message') {
          const msg = pl.last_agent_message || pl.message || '';
          if (typeof msg === 'string' && msg.trim()) {
            lastAssistantReply = msg.trim();
            aborted = false;
          }
        } else if (eType === 'turn_aborted') {
          aborted = true;
        }
      } else if (rType === 'response_item') {
        const pType = String(pl.type || '').toLowerCase();
        if (pType === 'message') {
          const role = String(pl.role || '').toLowerCase();
          const t = extractCodexText(pl.content);
          if (role === 'user' && t && !CODEX_PREAMBLE_RE.test(t)) {
            if (!initialPrompt) initialPrompt = t;
            lastUserPrompt = t;
            aborted = false;
          } else if (role === 'assistant' && t) {
            lastAssistantReply = t;
            aborted = false;
          }
        } else if (pType === 'function_call' || pType === 'custom_tool_call') {
          toolCalls += 1;
          if (CODEX_MUTATING_TOOL_RE.test(String(pl.name || ''))) mutatedFiles += 1;
        }
      }
    } catch {}
  }

  if (turnTrigger === 'automation_heartbeat_scheduled' && !initialPrompt && !lastUserPrompt) {
    return null;
  }
  if (!lastAssistantReply && !lastUserPrompt && !initialPrompt) {
    return null;
  }
  if (/google_isolated/iu.test(`${cwd} ${metaSnapshot}`)) {
    return null;
  }

  if (!sessionId) {
    const m = path.basename(filePath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu);
    sessionId = m ? m[1] : path.basename(filePath, '.jsonl');
  }

  return {
    id: `codex-rollout:${sessionId}`,
    agent: 'codex',
    sessionId,
    workspace: path.basename(cwd || '') || 'Codex',
    workspacePath: cwd || '',
    ts: lastTs || new Date(st.mtimeMs).toISOString(),
    status: aborted ? 'blocked' : 'done',
    title: initialPrompt || lastUserPrompt || lastAssistantReply.slice(0, 80),
    summary: lastAssistantReply || lastUserPrompt || initialPrompt,
    toolCalls,
    mutatedFiles,
    nextSteps: [],
  };
}

/**
 * Read-only scan of recent Codex session rollouts (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * Keeps external trust boundaries intact (never modifies `~/.codex/config.toml`) while still
 * surfacing active and recent Codex sessions in read-only cross-agent projection.
 */
export function readCodexDirectSessions({
  codexHome,
  sinceDays = 7,
  maxFiles = 40,
  nowMs = Date.now(),
  cache = null,
} = {}) {
  if (!codexHome) return [];
  const sessionsRoot = path.join(path.resolve(codexHome), 'sessions');
  try {
    if (!fs.statSync(sessionsRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  const cutoffMs = nowMs - Math.max(1, Number(sinceDays) || 7) * 86_400_000;
  const dirs = collectCodexDateDirs(sessionsRoot, sinceDays, nowMs);
  const candidates = [];
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const filePath = path.join(dir, name);
        try {
          const st = fs.statSync(filePath);
          if (!st.isFile() || st.size <= 0 || st.mtimeMs < cutoffMs) continue;
          candidates.push({ filePath, st });
        } catch {}
      }
    } catch {}
  }

  candidates.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const out = [];
  for (const { filePath, st } of candidates.slice(0, Math.max(1, Number(maxFiles) || 40))) {
    const cached = cache instanceof Map ? cache.get(filePath) : null;
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      if (cached.entry) out.push(cached.entry);
      continue;
    }
    let entry = null;
    try {
      entry = parseCodexRolloutFile(filePath, st);
    } catch {
      entry = null;
    }
    if (cache instanceof Map) {
      cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, entry });
      if (cache.size > 200) {
        const firstKey = cache.keys().next().value;
        if (firstKey) cache.delete(firstKey);
      }
    }
    if (entry) out.push(entry);
  }
  return out;
}

export function mergeDirectCodexSessions(handoffs = [], directCodexHandoffs = []) {
  const existing = Array.isArray(handoffs) ? handoffs : [];
  const direct = Array.isArray(directCodexHandoffs) ? directCodexHandoffs : [];
  if (direct.length === 0) return existing;

  const latestCodexTsBySession = new Map();
  for (const item of existing) {
    if (!item || String(item.agent || '').trim().toLowerCase() !== 'codex') continue;
    const sid = String(item.sessionId || '').trim();
    const ms = Date.parse(item.ts || 0) || 0;
    if (!sid) continue;
    const prev = latestCodexTsBySession.get(sid) || 0;
    if (ms > prev) latestCodexTsBySession.set(sid, ms);
  }

  const merged = [...existing];
  for (const entry of direct) {
    if (!entry || !entry.sessionId) continue;
    const existingMs = latestCodexTsBySession.get(entry.sessionId) || 0;
    const directMs = Date.parse(entry.ts || 0) || 0;
    if (existingMs > 0 && existingMs >= directMs - 5_000) continue;
    merged.push(entry);
  }
  return merged;
}

export function buildCrossAgentActivity({
  handoffs = [],
  dismissedIds = [],
  handedOffMap = {},
  nowMs = Date.now(),
  maxSessions = 60,
  maxActiveTasks = 12,
} = {}) {
  const dismissedSet = new Set(Array.isArray(dismissedIds) ? dismissedIds.map((id) => String(id || '').trim()).filter(Boolean) : []);
  const handoffLookup = handedOffMap && typeof handedOffMap === 'object' ? handedOffMap : {};

  const groups = new Map();
  let totalRawTurns = 0;

  for (const raw of Array.isArray(handoffs) ? handoffs : []) {
    if (!raw || typeof raw !== 'object') continue;
    const agent = String(raw.agent || 'custom').trim().toLowerCase();
    if (!agent || agent === 'dsh') continue;
    if (raw.privacyScope === 'google_isolated') continue;

    const sessionId = String(raw.sessionId || raw.id || 'unknown').trim().slice(0, 120);
    const threadId = `ext:${agent}:${sessionId}`;
    totalRawTurns += 1;

    if (!groups.has(threadId)) {
      groups.set(threadId, []);
    }
    groups.get(threadId).push(raw);
  }

  const allThreads = [];
  for (const [id, rawTurns] of groups.entries()) {
    const sortedTurns = [...rawTurns].sort((a, b) => (Date.parse(a.ts || 0) || 0) - (Date.parse(b.ts || 0) || 0));
    const latest = sortedTurns[sortedTurns.length - 1];
    const agent = String(latest.agent || 'custom').trim().toLowerCase();
    const workspace = sanitizeCrossAgentText(latest.workspace || 'Agent', 'Agent', 60);
    const lastTs = typeof latest.ts === 'string' && latest.ts ? latest.ts : new Date(nowMs).toISOString();
    const lastTsMs = Date.parse(lastTs) || nowMs;
    const rawStatus = String(latest.status || 'done').trim().toLowerCase();
    const status = ACTIVE_STATUSES.has(rawStatus) ? rawStatus : 'done';
    const mutatedTotal = sortedTurns.reduce((sum, item) => sum + (Number(item.mutatedFiles) || 0), 0);
    const toolsTotal = sortedTurns.reduce((sum, item) => sum + (Number(item.toolCalls) || 0), 0);
    const title = deriveThreadTitle(sortedTurns, workspace);
    const summary = sanitizeCrossAgentText(latest.summary || latest.title || '', title, 280);
    const nextSteps = Array.isArray(latest.nextSteps)
      ? latest.nextSteps.map((s) => sanitizeCrossAgentText(s, '', 140)).filter(Boolean).slice(0, 6)
      : [];

    const isDismissed = dismissedSet.has(id);
    const handedOffSessionId = typeof handoffLookup[id] === 'string' && handoffLookup[id].trim()
      ? handoffLookup[id].trim()
      : null;
    const isHandedOff = Boolean(handedOffSessionId);

    const isActiveTask = classifyActiveTask({
      status,
      lastTsMs,
      nowMs,
      turnCount: sortedTurns.length,
      mutatedTotal,
      toolsTotal,
      latestSummary: summary,
      nextSteps,
      isDismissed,
      isHandedOff,
    });

    const recentTurns = sortedTurns.slice(-5).map((turn) => ({
      ts: typeof turn.ts === 'string' ? turn.ts : lastTs,
      relativeTime: formatCrossAgentTime(turn.ts || lastTs, nowMs),
      prompt: sanitizeCrossAgentText(turn.title || '', '工作记录', 120),
      summary: sanitizeCrossAgentText(turn.summary || turn.title || '', '', 220),
      status: String(turn.status || 'done').trim().toLowerCase(),
    }));

    const peerId = typeof latest.peerId === 'string' && latest.peerId.trim() ? latest.peerId.trim().slice(0, 80) : null;
    const peerDeviceName = peerId && typeof latest.peerDeviceName === 'string' && latest.peerDeviceName.trim()
      ? sanitizeCrossAgentText(latest.peerDeviceName, '随身工作电脑', 60)
      : null;
    const peerOnline = peerId && typeof latest.peerOnline === 'boolean' ? latest.peerOnline : null;
    const peerStatusLabel = peerId
      ? (typeof latest.peerStatusLabel === 'string' && latest.peerStatusLabel.trim()
        ? sanitizeCrossAgentText(latest.peerStatusLabel, peerOnline === false ? '待机休眠' : '在线', 24)
        : (peerOnline === false ? '待机休眠' : '在线'))
      : null;
    const effectiveStatus = peerOnline === false && status === 'running' ? 'waiting' : status;

    allThreads.push({
      id,
      agent,
      agentLabel: resolveAgentLabel(agent),
      sessionId: String(latest.sessionId || latest.id || 'unknown').trim().slice(0, 120),
      workspace,
      title,
      summary,
      status: effectiveStatus,
      isActiveTask,
      isDismissed,
      isHandedOff,
      handedOffSessionId,
      turnCount: sortedTurns.length,
      mutatedTotal,
      toolsTotal,
      nextSteps,
      lastTs,
      relativeTime: formatCrossAgentTime(lastTs, nowMs),
      turns: recentTurns,
      ...(peerId ? {
        peerId,
        peerDeviceName: peerDeviceName || '随身工作电脑',
        peerOnline: peerOnline !== false,
        peerStatusLabel,
      } : {}),
    });
  }

  allThreads.sort((a, b) => {
    const aBlocked = ACTIVE_STATUSES.has(a.status) ? 1 : 0;
    const bBlocked = ACTIVE_STATUSES.has(b.status) ? 1 : 0;
    if (bBlocked !== aBlocked) return bBlocked - aBlocked;
    if (Number(b.isActiveTask) !== Number(a.isActiveTask)) return Number(b.isActiveTask) - Number(a.isActiveTask);
    return (Date.parse(b.lastTs) || 0) - (Date.parse(a.lastTs) || 0);
  });

  const visibleSessions = allThreads.filter((item) => !item.isDismissed).slice(0, maxSessions);
  const dismissedSessions = allThreads.filter((item) => item.isDismissed).slice(0, maxSessions);
  const activeTasks = visibleSessions.filter((item) => item.isActiveTask).slice(0, maxActiveTasks);

  return {
    activeTasks,
    sessions: visibleSessions,
    dismissedSessions,
    dismissedCount: dismissedSessions.length,
    totalCount: visibleSessions.length,
    totalRawTurns,
  };
}
