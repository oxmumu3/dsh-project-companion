/**
 * Deterministic zero-LLM local Entity Wiki bootstrap & incremental sync.
 *
 * Populates `<stateDir>/entity-wiki/` strictly from non-Google local sources:
 * - Authorized non-fixture workspaces -> `project/*`
 * - Non-Google, non-butler dossiers -> `session/*` (with real historical `date` for Flashback)
 * - Local `active_focus` memories & local open tracking items -> `topic/*`
 *
 * Strict privacy invariant: ZERO Google-protected sessions or `google_isolated` items
 * ever enter `entity-wiki/`.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { isNonRetryableConsolidationError, normalizeCalendarDate, sliceUnicodeSafe } from './text-hygiene.mjs';

const FIXTURE_ROOT_RE = /\/output\/[^/]*fixtures\//i;
const GOOGLE_SOURCES = new Set(['google_suite', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides']);
const ALLOWED_MEMORY_SOURCES = new Set(['manual', 'chat', 'workspace', 'flomo']);
const MAX_SAFE_LIST_ITEMS = 18;

const KNOWN_WORKSPACE_ALIASES = new Map([
  ['dot-ios-mobile', ['DSH Dot', 'DotMobile', 'Dot 手机端', 'Dot iOS']],
  ['ag-ios-mobile', ['AG Mobile', 'AG Mobile Bridge', 'AG 手机端']],
  ['dsh', ['DeepSeek Harness', '发现好插件', 'SuperAgent', 'DSH 插件']],
  ['agent', ['顶层工作区', 'Agent 协调台']],
]);

function squash(text, max = 360) {
  return sliceUnicodeSafe(String(text ?? '').replace(/\s+/gu, ' ').trim(), max);
}

function slugifyEntity(raw, prefix = 'ent') {
  const ascii = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[^a-z0-9]+|-+$/gu, '')
    .slice(0, 48);
  if (ascii && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(ascii)) {
    return ascii;
  }
  const digest = crypto.createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 12);
  return `${prefix}-${digest}`;
}

function safeRefId(prefix, raw) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9_.:/-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 56);
  if (cleaned) return `${prefix}:${cleaned}`.slice(0, 80);
  const digest = crypto.createHash('sha256').update(String(raw ?? '')).digest('hex').slice(0, 12);
  return `${prefix}:${digest}`;
}

function isoDay(raw, fallbackDate) {
  const normalized = normalizeCalendarDate(String(raw ?? ''));
  if (normalized) return normalized;
  return (fallbackDate instanceof Date ? fallbackDate : new Date(fallbackDate || Date.now())).toISOString().slice(0, 10);
}

function stripRefs(text) {
  return squash(String(text ?? '').replace(/\[\[ref:[^\]]+\]\]/gu, ''), 500).toLowerCase();
}

function buildIncrementalOps(priorItems = [], candidateTexts = []) {
  const existingNorm = new Set(priorItems.map((item) => stripRefs(item.text)));
  const remaining = Math.max(0, MAX_SAFE_LIST_ITEMS - priorItems.length);
  if (remaining === 0) return [];
  const ops = [];
  for (const rawText of candidateTexts) {
    if (ops.length >= remaining) break;
    const clean = squash(rawText, 460);
    const norm = stripRefs(clean);
    if (!clean || !norm || existingNorm.has(norm)) continue;
    existingNorm.add(norm);
    ops.push({ text: clean });
  }
  return ops;
}

function isGoogleProtectedDossier(dossier) {
  if (!dossier || typeof dossier !== 'object') return true;
  const id = String(dossier.id || '');
  if (!id || id.startsWith('dot-butler-')) return true;
  if (GOOGLE_SOURCES.has(dossier.prebakeTrigger?.source)) return true;
  if (GOOGLE_SOURCES.has(dossier.source)) return true;
  return false;
}

function isGoogleProtectedHandoffOrDoc(item) {
  if (!item || typeof item !== 'object') return true;
  if (item.privacyScope === 'google_isolated') return true;
  if (GOOGLE_SOURCES.has(String(item.source || '').toLowerCase())) return true;
  return false;
}

export function syncEntityWikiFromLocalState({
  entityWiki,
  workspaces = [],
  dossiers = [],
  memoryItems = [],
  trackingItems = [],
  handoffs = [],
  workspaceProgress = [],
  isAllowedSession = () => true,
  now = new Date(),
} = {}) {
  if (!entityWiki || typeof entityWiki.upsertPage !== 'function') {
    return { created: 0, updated: 0, totalPages: 0, skipped: [] };
  }

  let created = 0;
  let updated = 0;
  const skipped = [];

  const safeUpsert = (key, payload) => {
    try {
      const res = entityWiki.upsertPage(payload, { now });
      if (res.created) created += 1;
      else updated += 1;
      return res;
    } catch (err) {
      skipped.push({
        key,
        code: String(err?.code || 'UPSERT_FAILED'),
        error: sliceUnicodeSafe(String(err?.message || err), 180),
        repeats: isNonRetryableConsolidationError(err),
      });
      return null;
    }
  };

  const safeWorkspaces = (Array.isArray(workspaces) ? workspaces : [])
    .filter((ws) => ws && typeof ws.root === 'string' && !FIXTURE_ROOT_RE.test(ws.root));

  const safeDossiers = (Array.isArray(dossiers) ? dossiers : [])
    .filter((d) => !isGoogleProtectedDossier(d) && isAllowedSession(d.id) && squash(d.title, 120).length > 0)
    .sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0))
    .slice(0, 30);

  const safeTracking = (Array.isArray(trackingItems) ? trackingItems : [])
    .filter((item) => item && item.scope === 'local' && item.status !== 'done' && squash(item.content, 240).length > 0);

  const safeFocusMemories = (Array.isArray(memoryItems) ? memoryItems : [])
    .filter((item) => item && item.active !== false && item.category === 'active_focus' && ALLOWED_MEMORY_SOURCES.has(item.sourceKind));

  const safeHandoffs = (Array.isArray(handoffs) ? handoffs : [])
    .filter((h) => !isGoogleProtectedHandoffOrDoc(h) && squash(h.summary || h.title, 120).length > 0)
    .slice(0, 30);

  const safeProgress = (Array.isArray(workspaceProgress) ? workspaceProgress : [])
    .filter((wp) => !isGoogleProtectedHandoffOrDoc(wp) && squash(wp.text || wp.quote, 120).length > 0);

  // 1. Sync authorized local workspaces -> `project/*`
  for (const ws of safeWorkspaces.slice(0, 20)) {
    const label = squash(ws.label || path.basename(ws.root), 80);
    if (!label) continue;
    const slug = slugifyEntity(label, 'ws');
    const key = `project/${slug}`;
    const refId = safeRefId('ws', slug);
    const prior = entityWiki.readPage(key);
    const sources = { [refId]: `已授权本地工作区 ${label}` };

    const related = safeDossiers.filter((d) => {
      const wsTitle = squash(d.workspaceTitle || '', 80).toLowerCase();
      return wsTitle && (wsTitle === label.toLowerCase() || wsTitle === path.basename(ws.root).toLowerCase());
    });
    const relatedHandoffs = safeHandoffs.filter((h) => {
      const hw = squash(h.workspace || '', 80).toLowerCase();
      return hw && (hw === label.toLowerCase() || hw === path.basename(ws.root).toLowerCase());
    });
    const relatedProgress = safeProgress.filter((wp) => {
      const wt = squash(wp.topic || wp.project || '', 80).toLowerCase();
      return wt && (wt === label.toLowerCase() || wt === path.basename(ws.root).toLowerCase());
    });
    const knownAliases = KNOWN_WORKSPACE_ALIASES.get(label.toLowerCase()) || KNOWN_WORKSPACE_ALIASES.get(path.basename(ws.root).toLowerCase()) || [];
    const mergedAliases = [...new Set([...(prior?.aliases || []), label, path.basename(ws.root), ...knownAliases].filter((a) => a && a !== label))].slice(0, 16);

    const openCandidates = related
      .filter((d) => !d.archived && ['wait', 'stuck', 'run'].includes(d.status))
      .slice(0, 5)
      .map((d) => `${squash(d.title, 140)}（${d.statusLabel || d.status}）[[ref:${refId}]]`);
    for (const h of relatedHandoffs.filter((h) => ['blocked', 'error', 'waiting'].includes(h.status)).slice(0, 3)) {
      const hRef = safeRefId('hoff', h.id || `${slug}-${isoDay(h.ts, now)}`);
      sources[hRef] = `${h.agent || 'agent'} 跨端交接 (${isoDay(h.ts, now)})`;
      openCandidates.push(`[${h.agent || 'agent'}/${h.status}] ${squash(h.summary, 160)} [[ref:${hRef}]]`);
    }

    const factCandidates = related
      .slice(0, 4)
      .map((d) => `近期会话：${squash(d.title, 120)}（更新于 ${isoDay(d.updatedAt, now)}）[[ref:${refId}]]`);
    for (const h of relatedHandoffs.slice(0, 4)) {
      const hRef = safeRefId('hoff', h.id || `${slug}-${isoDay(h.ts, now)}`);
      sources[hRef] = `${h.agent || 'agent'} 跨端交接 (${isoDay(h.ts, now)})`;
      factCandidates.push(`[${h.agent || 'agent'} · ${isoDay(h.ts, now)}] ${squash(h.summary, 160)} [[ref:${hRef}]]`);
    }
    for (const wp of relatedProgress.slice(0, 2)) {
      const pRef = safeRefId('prog', `${slug}-${isoDay(wp.updatedAt, now)}`);
      sources[pRef] = squash(wp.provenance || `工作区进展 (${label})`, 120);
      factCandidates.push(`${squash(wp.text, 180)} [[ref:${pRef}]]`);
    }

    const openOps = buildIncrementalOps(prior?.openItems, openCandidates);
    const factOps = buildIncrementalOps(prior?.facts, factCandidates);
    const aliasesChanged = prior && JSON.stringify(mergedAliases) !== JSON.stringify(prior.aliases || []);

    if (prior && openOps.length === 0 && factOps.length === 0 && !aliasesChanged) {
      continue;
    }

    safeUpsert(key, {
      type: 'project',
      slug,
      title: label,
      aliases: mergedAliases,
      sources,
      summary: prior
        ? { keep: true }
        : { text: `本地工作区「${label}」项目档案，持续聚合该工作区会话进展与待决事项。[[ref:${refId}]]`, reason: '自动冷启动工作区项目档案' },
      ...(factOps.length ? { facts: factOps } : {}),
      ...(openOps.length ? { openItems: openOps } : {}),
    });
  }

  // 2. Sync non-Google dossiers -> `session/*` (with real `date` & workspace mention for Flashback)
  for (const dossier of safeDossiers) {
    const slug = slugifyEntity(`ses-${dossier.id}`, 'ses');
    const key = `session/${slug}`;
    const refId = safeRefId('dos', dossier.id);
    const prior = entityWiki.readPage(key);
    const wsLabel = squash(dossier.workspaceTitle || '个人事务', 80);
    const title = squash(dossier.title, 120);
    const day = isoDay(dossier.updatedAt, now);
    const checklist = Array.isArray(dossier.checklist) ? dossier.checklist : [];

    const openCandidates = [];
    if (!dossier.archived) {
      for (const step of checklist.filter((s) => s && !s.checked).slice(0, 5)) {
        openCandidates.push(`${squash(step.text, 200)} [[ref:${refId}]]`);
      }
      if (openCandidates.length === 0 && ['wait', 'stuck'].includes(dossier.status)) {
        openCandidates.push(`待拍板：${title} [[ref:${refId}]]`);
      }
    }

    const decisionCandidates = checklist
      .filter((s) => s && s.checked)
      .slice(0, 4)
      .map((s) => `已完成：${squash(s.text, 200)} [[ref:${refId}]]`);
    if (dossier.archived && decisionCandidates.length === 0) {
      decisionCandidates.push(`会话已归档办妥（${day}）[[ref:${refId}]]`);
    }

    const factCandidates = [];
    const summarySnippet = squash(dossier.summary, 240);
    if (summarySnippet) {
      factCandidates.push(`进展摘要：${summarySnippet} [[ref:${refId}]]`);
    }

    const openOps = buildIncrementalOps(prior?.openItems, openCandidates);
    const decisionOps = buildIncrementalOps(prior?.decisions, decisionCandidates);
    const factOps = buildIncrementalOps(prior?.facts, factCandidates);

    if (prior && openOps.length === 0 && decisionOps.length === 0 && factOps.length === 0) {
      continue;
    }

    const summaryText = `工作区「${wsLabel}」会话「${title}」（状态：${dossier.statusLabel || dossier.status}）。${summarySnippet ? `${summarySnippet} ` : ''}[[ref:${refId}]]`;
    safeUpsert(key, {
      type: 'session',
      slug,
      title,
      date: day,
      sources: { [refId]: `本地工作会话 ${title} (${wsLabel})` },
      summary: prior
        ? { keep: true }
        : { text: sliceUnicodeSafe(summaryText, 2800), reason: '从本地非 Google 会话同步归档' },
      ...(factOps.length ? { facts: factOps } : {}),
      ...(openOps.length ? { openItems: openOps } : {}),
      ...(decisionOps.length ? { decisions: decisionOps } : {}),
    });
  }

  // 3. Sync local `active_focus` memories + open local tracking items -> `topic/active-focus`
  if (safeFocusMemories.length > 0 || safeTracking.length > 0) {
    const key = 'topic/active-focus';
    const prior = entityWiki.readPage(key);
    const sources = {};
    const factCandidates = [];
    const openCandidates = [];

    for (const mem of safeFocusMemories.slice(0, 8)) {
      const refId = safeRefId('mem', mem.id || mem.text.slice(0, 24));
      sources[refId] = squash(mem.provenance || '活体记忆', 120);
      factCandidates.push(`${squash(mem.text, 240)} [[ref:${refId}]]`);
    }
    for (const trk of safeTracking.slice(0, 8)) {
      const refId = safeRefId('trk', trk.id || trk.idempotencyKey || trk.content.slice(0, 24));
      sources[refId] = `本地追踪账本 (${trk.kind || 'todo'})`;
      openCandidates.push(`${squash(trk.content, 240)} [[ref:${refId}]]`);
    }

    const factOps = buildIncrementalOps(prior?.facts, factCandidates);
    const openOps = buildIncrementalOps(prior?.openItems, openCandidates);
    if (!prior || factOps.length > 0 || openOps.length > 0) {
      const firstRef = Object.keys(sources)[0] || 'mem:active-focus';
      if (!sources[firstRef]) sources[firstRef] = '本地活体记忆与追踪账本';
      safeUpsert(key, {
        type: 'topic',
        slug: 'active-focus',
        title: '近期主线与本地待跟进',
        aliases: ['当前焦点', '近期主线', '待跟进事项'],
        sources,
        summary: prior
          ? { keep: true }
          : { text: `聚合本地活体记忆中的近期主线与未结本地追踪事项，供检索与触景生情联想。[[ref:${firstRef}]]`, reason: '自动同步近期主线与本地追踪项' },
        ...(factOps.length ? { facts: factOps } : {}),
        ...(openOps.length ? { openItems: openOps } : {}),
      });
    }
  }

  return { created, updated, totalPages: entityWiki.listPages().length, skipped };
}
