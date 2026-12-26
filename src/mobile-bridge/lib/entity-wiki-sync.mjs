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
import { computeContentHash, hashPrefix, MAX_LIST_ITEMS } from './entity-dossier-wiki.mjs';
import { classifyAttributionAuthority } from './context-proactivity-policy.mjs';
import { isNonRetryableConsolidationError, normalizeCalendarDate, sliceUnicodeSafe } from './text-hygiene.mjs';

const FIXTURE_ROOT_RE = /\/output\/[^/]*fixtures\//i;
const GOOGLE_SOURCES = new Set(['google_suite', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides']);
const ALLOWED_MEMORY_SOURCES = new Set(['manual', 'chat', 'workspace', 'flomo']);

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

const fingerprint = text => hashPrefix(computeContentHash(text));
const sourceOf = text => /\[\[ref:([A-Za-z0-9_.:/-]+)\]\]$/u.exec(text)?.[1];

function ownedBySync(page, id, text, legacy = false) {
  return page?.localSync ? page.localSync.hashes[id] === fingerprint(text) : legacy;
}

// A snapshot may cover just one source. Reconcile only known, unchanged generated
// rows. Remove stale assertions through the normal audited retraction operation.
function reconcile(prior, field, candidates, { owns, authoritative, skipped, key }) {
  const remaining = new Set(candidates.map(text => squash(text, 460)).filter(Boolean));
  const suppressed = new Set(prior?.localSync?.suppressed || []);
  const old = prior?.[field] ?? [];
  const ops = [];
  let count = old.length;
  for (const { id, text } of old) {
    const ref = sourceOf(text);
    const digest = prior?.localSync?.hashes[id];
    if (digest && digest !== fingerprint(text)) suppressed.add(digest);
    if (remaining.delete(text)) continue;
    if (!ref || !owns(id) || !authoritative(ref, text)) continue;
    ops.push({ id, retracted: '已由来源的最新状态取代' });
    count--;
  }
  for (const text of remaining) {
    if (suppressed.has(fingerprint(text))) continue;
    if (count >= MAX_LIST_ITEMS) {
      skipped.push({ key, field, code: 'LIST_LIMIT_EXCEEDED', error: '保留已有记录，列表已满，未写入全部新条目' });
      break;
    }
    ops.push({ text });
    count++;
  }
  return ops;
}

function isGoogleProtectedDossier(dossier) {
  if (!dossier || typeof dossier !== 'object') return true;
  const id = String(dossier.id || '');
  if (!id || id.startsWith('dot-butler-')) return true;
  return isGoogleProtectedHandoffOrDoc(dossier) ||
    Boolean(dossier.prebakeTrigger && isGoogleProtectedHandoffOrDoc(dossier.prebakeTrigger));
}

function isGoogleProtectedHandoffOrDoc(item) {
  if (!item || typeof item !== 'object') return true;
  if (item.privacyScope === 'google_isolated' || item.scope === 'google_isolated') return true;
  return [item.source, item.sourceKind].some(source => GOOGLE_SOURCES.has(String(source || '').toLowerCase()));
}

export function syncEntityWikiFromLocalState({
  entityWiki,
  workspaces = [],
  dossiers = [],
  memoryItems = [],
  trackingItems = [],
  trackingItemsComplete = false,
  memoryItemsComplete = false,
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

  const syncPage = (key, prior, legacyItem, legacySummary = false, sourceAt = null) => {
    const owned = new Set();
    for (const field of ['facts', 'openItems', 'decisions']) {
      for (const { id, text } of prior?.[field] ?? []) {
        if (ownedBySync(prior, id, text, legacyItem(field, text))) owned.add(id);
      }
    }
    if (!prior || ownedBySync(prior, 'summary', prior.summary, legacySummary)) owned.add('summary');
    if (!prior || ownedBySync(prior, 'title', prior.title, legacySummary && prior.summary.includes('「' + prior.title + '」'))) {
      owned.add('title');
    }
    const ops = (field, candidates, authoritative) => reconcile(prior, field, candidates, {
      key, owns: id => owned.has(id), authoritative, skipped,
    });
    const write = payload => safeUpsert(key, {
      ...payload,
      ...(prior && !owned.has('title') ? { title: prior.title } : {}),
      expectedHash: prior?.contentHash ?? 'new',
    }, owned, sourceAt);
    return { ops, write, canUpdateSummary: owned.has('summary') };
  };

  const safeUpsert = (key, payload, owned, sourceAt) => {
    try {
      const res = entityWiki.upsertPage(payload, { now, localSync: { owned, sourceAt } });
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
    .filter((ws) => !isGoogleProtectedHandoffOrDoc(ws) && typeof ws.root === 'string' && !FIXTURE_ROOT_RE.test(ws.root));

  // Use the same source version for a session and its project. An older
  // observation must not reopen work after a newer closing event.
  const sessions = new Map();
  const safeDossiers = (Array.isArray(dossiers) ? dossiers : [])
    .filter((d) => !isGoogleProtectedDossier(d) && isAllowedSession(d.id) && squash(d.title, 120).length > 0)
    .sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0))
    .filter(d => {
      const slug = slugifyEntity(`ses-${d.id}`, 'ses');
      const key = `session/${slug}`;
      if (sessions.size >= 30 || sessions.has(key)) return false;
      const prior = entityWiki.readPage(key);
      const sourceAt = Date.parse(d.updatedAt || '');
      if (sourceAt < prior?.localSync?.sourceAt) {
        skipped.push({ key, code: 'STALE_SOURCE', error: '忽略早于当前会话进度的记录' });
        return false;
      }
      sessions.set(key, prior);
      return true;
    });

  const localTracking = (Array.isArray(trackingItems) ? trackingItems : [])
    .filter(item => !isGoogleProtectedHandoffOrDoc(item) && item.scope === 'local');
  const safeTracking = localTracking.filter(item => item.status !== 'done' && squash(item.content, 240).length > 0);

  const safeFocusMemories = (Array.isArray(memoryItems) ? memoryItems : [])
    .filter(item => !isGoogleProtectedHandoffOrDoc(item) && item.active !== false && item.category === 'active_focus'
      && ALLOWED_MEMORY_SOURCES.has(item.sourceKind) && squash(item.text, 240));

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

    const knownRefs = new Set();
    const legacyRow = (field, text) => {
      const ref = sourceOf(text);
      if (ref === refId && prior.sources?.[refId]?.startsWith('已授权本地工作区 ')) {
        return related.some(d => text.startsWith(field === 'openItems' ? `${squash(d.title, 140)}（`
          : `近期会话：${squash(d.title, 120)}（更新于 `));
      }
      return ref?.startsWith('hoff:') && text.startsWith('[') && prior.sources?.[ref]?.includes('跨端交接');
    };
    const { ops, write } = syncPage(key, prior, legacyRow);
    for (const d of related) {
      const ref = safeRefId('dos', d.id);
      sources[ref] = `本地工作会话 ${squash(d.title, 120)} (${label})`;
      knownRefs.add(ref);
    }
    for (const h of relatedHandoffs) {
      knownRefs.add(safeRefId('hoff', h.id || `${slug}-${isoDay(h.ts, now)}`));
    }
    const openCandidates = related
      .filter((d) => !d.archived && ['wait', 'stuck', 'run'].includes(d.status))
      .map((d) => `${squash(d.title, 140)}（${d.statusLabel || d.status}）[[ref:${safeRefId('dos', d.id)}]]`);
    for (const h of relatedHandoffs.filter((h) => ['blocked', 'error', 'waiting', 'proposed', 'in_review', 'waiting_approval'].includes(h.status) || classifyAttributionAuthority(h).isProposal)) {
      const hRef = safeRefId('hoff', h.id || `${slug}-${isoDay(h.ts, now)}`);
      const attr = classifyAttributionAuthority(h);
      sources[hRef] = `${h.agent || 'agent'} 跨端交接 (${isoDay(h.ts, now)})`;
      const prefix = attr.isProposal ? attr.badgePrefix : `[${h.agent || 'agent'}/${h.status}] `;
      openCandidates.push(`${prefix}${squash(h.summary, 150)} [[ref:${hRef}]]`);
    }

    const factCandidates = related
      .slice(0, 4)
      .map((d) => `近期会话：${squash(d.title, 120)}（更新于 ${isoDay(d.updatedAt, now)}）[[ref:${safeRefId('dos', d.id)}]]`);
    for (const h of relatedHandoffs.slice(0, 4)) {
      const hRef = safeRefId('hoff', h.id || `${slug}-${isoDay(h.ts, now)}`);
      const attr = classifyAttributionAuthority(h);
      sources[hRef] = `${h.agent || 'agent'} 跨端交接 (${isoDay(h.ts, now)})`;
      const prefix = attr.isProposal
        ? `[待拍板候选 · ${h.agent || 'agent'} · ${isoDay(h.ts, now)}] `
        : `[${h.agent || 'agent'} · ${isoDay(h.ts, now)}] `;
      factCandidates.push(`${prefix}${squash(h.summary, 150)} [[ref:${hRef}]]`);
    }
    for (const wp of relatedProgress.slice(0, 2)) {
      const pRef = safeRefId('prog', `${slug}-${isoDay(wp.updatedAt, now)}`);
      sources[pRef] = squash(wp.provenance || `工作区进展 (${label})`, 120);
      factCandidates.push(`${squash(wp.text, 180)} [[ref:${pRef}]]`);
    }

    const openOps = ops('openItems', openCandidates, (ref, text) => knownRefs.has(ref) || legacyRow('openItems', text));
    const factOps = ops('facts', factCandidates, (ref, text) => knownRefs.has(ref) || legacyRow('facts', text)
      || ref.startsWith('prog:') && relatedProgress.length > 0);
    const aliasesChanged = prior && JSON.stringify(mergedAliases) !== JSON.stringify(prior.aliases || []);

    if (prior && openOps.length === 0 && factOps.length === 0 && !aliasesChanged) {
      continue;
    }

    write({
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
    const prior = sessions.get(key);
    const wsLabel = squash(dossier.workspaceTitle || '个人事务', 80);
    const title = squash(dossier.title, 120);
    const day = isoDay(dossier.updatedAt, now);
    const checklist = Array.isArray(dossier.checklist) ? dossier.checklist : [];

    const openCandidates = [];
    if (!dossier.archived && dossier.status !== 'done') {
      for (const step of checklist.filter((s) => s && !s.checked)) {
        openCandidates.push(`${squash(step.text, 200)} [[ref:${refId}]]`);
      }
      if (openCandidates.length === 0 && ['wait', 'stuck'].includes(dossier.status)) {
        openCandidates.push(`待拍板：${title} [[ref:${refId}]]`);
      }
    }

    const isUnadoptedPrebakeOrProposal = dossier.origin === 'proactive_prebake'
      || (!dossier.archived && classifyAttributionAuthority(dossier).isProposal && dossier.ownerConfirmed !== true && dossier.status === 'wait');
    const decisionCandidates = isUnadoptedPrebakeOrProposal
      ? []
      : checklist
          .filter((s) => s && s.checked)
          .map((s) => `已完成：${squash(s.text, 200)} [[ref:${refId}]]`);
    if (dossier.archived && decisionCandidates.length === 0) {
      decisionCandidates.push(`会话已归档办妥（${day}）[[ref:${refId}]]`);
    }

    const factCandidates = [];
    const summarySnippet = squash(dossier.summary, 240);
    if (summarySnippet) {
      factCandidates.push(`进展摘要：${summarySnippet} [[ref:${refId}]]`);
    }

    const summaryText = `工作区「${wsLabel}」会话「${title}」（状态：${dossier.statusLabel || dossier.status}）。${summarySnippet ? `${summarySnippet} ` : ''}[[ref:${refId}]]`;
    const legacySummary = prior?.sources?.[refId]?.startsWith('本地工作会话 ') && prior.summary.startsWith('工作区「')
      && prior.summary.includes('」会话「') && prior.summary.includes('」（状态：') && sourceOf(prior.summary) === refId;
    const checkedTexts = new Set(checklist.filter(s => s?.checked).map(s => `${squash(s.text, 200)} [[ref:${refId}]]`));
    const { ops, write, canUpdateSummary } = syncPage(key, prior, (field, text) => {
      if (!legacySummary || sourceOf(text) !== refId) return false;
      if (field === 'facts') return text.startsWith('进展摘要：');
      if (field === 'decisions') return text.startsWith('已完成：') || text.startsWith('会话已归档办妥（');
      return text.startsWith('待拍板：') || checkedTexts.has(text) || openCandidates.includes(text) || dossier.archived;
    }, legacySummary, Number.isFinite(Date.parse(dossier.updatedAt)) ? Date.parse(dossier.updatedAt) : null);
    const closed = dossier.archived || dossier.status === 'done';
    const hasChecklist = Array.isArray(dossier.checklist);
    const openOps = ops('openItems', openCandidates, (ref, text) => ref === refId
      && (closed || hasChecklist || text.startsWith('待拍板：')));
    const decisionOps = ops('decisions', decisionCandidates, (ref, text) => ref === refId
      && (hasChecklist || text.startsWith('会话已归档办妥（')));
    const factOps = ops('facts', factCandidates, ref => ref === refId && (closed || typeof dossier.summary === 'string'));
    const reviseSummary = canUpdateSummary && prior?.summary !== summaryText;

    const newerDay = prior && prior.date !== day && Number.isFinite(Date.parse(dossier.updatedAt));
    if (prior && !newerDay && !reviseSummary && !openOps.length && !decisionOps.length && !factOps.length) continue;
    write({
      type: 'session',
      slug,
      title,
      date: day,
      sources: { [refId]: `本地工作会话 ${title} (${wsLabel})` },
      summary: reviseSummary
        ? { text: sliceUnicodeSafe(summaryText, 2800), reason: '同步本地会话最新进度和状态' }
        : { keep: true },
      ...(factOps.length ? { facts: factOps } : {}),
      ...(openOps.length ? { openItems: openOps } : {}),
      ...(decisionOps.length ? { decisions: decisionOps } : {}),
    });
  }

  // 3. Sync local `active_focus` memories + open local tracking items -> `topic/active-focus`
  if (safeFocusMemories.length || localTracking.length || trackingItemsComplete || memoryItemsComplete) {
    const key = 'topic/active-focus';
    const prior = entityWiki.readPage(key);
    const sources = {};
    const factCandidates = [];
    const openCandidates = [];

    for (const mem of safeFocusMemories) {
      const refId = safeRefId('mem', mem.id || mem.text.slice(0, 24));
      sources[refId] = squash(mem.provenance || '活体记忆', 120);
      factCandidates.push(`${squash(mem.text, 240)} [[ref:${refId}]]`);
    }
    for (const trk of safeTracking) {
      const refId = safeRefId('trk', trk.id || trk.idempotencyKey || trk.content.slice(0, 24));
      sources[refId] = `本地追踪账本 (${trk.kind || 'todo'})`;
      openCandidates.push(`${squash(trk.content, 240)} [[ref:${refId}]]`);
    }

    const knownTracks = new Set(localTracking.filter(t => t.id || t.idempotencyKey)
      .map(t => safeRefId('trk', t.id || t.idempotencyKey)));
    const { ops, write } = syncPage(key, prior, (field, text) => {
      const ref = sourceOf(text);
      if (!prior.summary.startsWith('聚合本地活体记忆中的近期主线')) return false;
      if (field === 'openItems') return ref?.startsWith('trk:') && prior.sources?.[ref]?.startsWith('本地追踪账本');
      return field === 'facts' && ref?.startsWith('mem:') && Boolean(prior.sources?.[ref]);
    });
    const factOps = ops('facts', factCandidates, ref => ref.startsWith('mem:') && (memoryItemsComplete || Object.hasOwn(sources, ref)));
    const openOps = ops('openItems', openCandidates, ref => ref.startsWith('trk:') && (trackingItemsComplete || knownTracks.has(ref)));
    if (factOps.length > 0 || openOps.length > 0) {
      const firstRef = 'mem:active-focus';
      if (!sources[firstRef]) sources[firstRef] = '本地活体记忆与追踪账本';
      write({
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
