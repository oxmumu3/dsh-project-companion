import path from 'node:path';
import { GOOGLE_PULSE_SOURCES } from './proactive-watermark.mjs';
import { stripForbiddenMarkdown, stripForbiddenTerms } from './router-llm.mjs';

function cleanText(raw, fallback = '') {
  const cleaned = stripForbiddenTerms(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned || fallback;
}

function cleanMarkdown(raw) {
  return stripForbiddenMarkdown(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .trim();
}

function makeExcerpt(markdown, maxLen = 140) {
  const plain = cleanText(
    String(markdown ?? '')
      .replace(/^#{1,6}\s+/gmu, '')
      .replace(/```[\s\S]*?```/gu, ' ')
      .replace(/\[\[ref:[^\]]+\]\]/gu, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
      .replace(/[*_>`~|-]/gu, ' '),
  );
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen).trim()}…`;
}

function renderWikiMarkdown(page) {
  const lines = [`# ${cleanText(page.title, page.key)}`];
  if (cleanText(page.summary)) {
    lines.push('', '## 当前脉络', '', cleanMarkdown(page.summary));
  }
  if (Array.isArray(page.openItems) && page.openItems.length > 0) {
    lines.push('', '## 待决与推进中', '');
    for (const item of page.openItems) {
      const txt = cleanText(item?.text);
      if (txt) lines.push(`- ${txt}`);
    }
  }
  if (Array.isArray(page.decisions) && page.decisions.length > 0) {
    lines.push('', '## 已定决策', '');
    for (const item of page.decisions) {
      const txt = cleanText(item?.text);
      if (txt) lines.push(`- ${txt}`);
    }
  }
  if (Array.isArray(page.facts) && page.facts.length > 0) {
    lines.push('', '## 关键事实', '');
    for (const item of page.facts) {
      const txt = cleanText(item?.text);
      if (txt) lines.push(`- ${txt}`);
    }
  }
  return lines.join('\n').trim();
}

function isProtectedDossier(dossier) {
  if (!dossier || typeof dossier !== 'object') return true;
  if (typeof dossier.id === 'string' && dossier.id.startsWith('dot-butler-')) return true;
  if (GOOGLE_PULSE_SOURCES.has(dossier.prebakeTrigger?.source)) return true;
  if (dossier.privacyScope === 'google_isolated') return true;
  return false;
}

function isProtectedMessage(msg) {
  if (!msg || typeof msg !== 'object') return true;
  if (GOOGLE_PULSE_SOURCES.has(msg.privacyScope) || msg.privacyScope === 'google_isolated') return true;
  if (msg.proactiveSource && GOOGLE_PULSE_SOURCES.has(msg.proactiveSource)) return true;
  return false;
}

function isProtectedWikiPage(page) {
  if (!page || typeof page !== 'object') return true;
  if (page.type === 'session') return true;
  const hay = `${page.key || ''} ${page.title || ''} ${page.summary || ''}`.toLowerCase();
  if (hay.includes('google_isolated')) return true;
  return false;
}

function collectRawOutputs({ dossiers = [], messages = [], wikiPages = [], soloDocuments = [] } = {}) {
  const entries = [];

  for (const doc of Array.isArray(soloDocuments) ? soloDocuments : []) {
    if (!doc || typeof doc !== 'object') continue;
    const rawMd = String(doc.markdown || '');
    if (!rawMd.trim()) continue;
    if (/google_isolated/i.test(`${doc.id || ''} ${doc.title || ''} ${rawMd}`)) continue;
    const md = cleanMarkdown(rawMd);
    if (!md) continue;
    const idSlug = String(doc.id || '').replace(/[^A-Za-z0-9_-]/g, '') || 'solo';
    const title = cleanText(doc.title, '手机随手文稿');
    entries.push({
      id: `out-solo-${idSlug}`,
      kind: 'document',
      title,
      summary: cleanText(doc.summary, '') || makeExcerpt(md, 100),
      excerpt: makeExcerpt(md, 140),
      workspaceTitle: cleanText(doc.workspaceTitle || '手机随手文稿', '手机随手文稿'),
      sourceId: doc.id || idSlug,
      wordCount: md.length,
      updatedAt: doc.updatedAt || doc.createdAt || new Date().toISOString(),
      hasFullMarkdown: true,
      markdown: md,
    });
  }

  for (const d of Array.isArray(dossiers) ? dossiers : []) {
    if (isProtectedDossier(d)) continue;
    const md = cleanMarkdown(d.realMarkdown || d.artifactMarkdown || '');
    if (!md) continue;
    const title = cleanText(d.title, '工作区文稿');
    const workspaceTitle = cleanText(d.workspaceTitle || '', '个人事务');
    const summary = cleanText(d.summary, '') || makeExcerpt(md, 100);
    entries.push({
      id: `out-doc-${d.id}`,
      kind: 'document',
      title,
      summary,
      excerpt: makeExcerpt(md, 140),
      workspaceTitle,
      sourceId: d.id,
      wordCount: Number.isFinite(Number(d.artifactWordCount)) && Number(d.artifactWordCount) > 0
        ? Number(d.artifactWordCount)
        : md.length,
      updatedAt: d.updatedAt || new Date().toISOString(),
      hasFullMarkdown: true,
      markdown: md,
    });
  }

  for (const m of Array.isArray(messages) ? messages : []) {
    if (isProtectedMessage(m)) continue;
    if (m.role !== 'assistant' || m.proactive !== true) continue;
    const md = cleanMarkdown(m.text || '');
    if (md.length < 60) continue;
    const firstLine = md.split('\n').map((l) => cleanText(l)).find(Boolean) || '参谋简报';
    const title = cleanText(m.proactiveTitle || firstLine, '参谋简报').slice(0, 60);
    entries.push({
      id: `out-brief-${m.id}`,
      kind: 'brief',
      title,
      summary: makeExcerpt(md, 100),
      excerpt: makeExcerpt(md, 140),
      workspaceTitle: cleanText(m.workspaceTitle || '参谋速览', '参谋速览'),
      sourceId: m.id,
      wordCount: md.length,
      updatedAt: m.createdAt || new Date().toISOString(),
      hasFullMarkdown: true,
      markdown: md,
    });
  }

  for (const page of Array.isArray(wikiPages) ? wikiPages : []) {
    if (isProtectedWikiPage(page)) continue;
    const md = renderWikiMarkdown(page);
    if (!md) continue;
    const title = cleanText(page.title || page.slug || page.key, '实体档案');
    entries.push({
      id: `out-wiki-${String(page.key || '').replace('/', '-')}`,
      kind: 'wiki',
      title,
      summary: cleanText(page.summary, '') || makeExcerpt(md, 100),
      excerpt: makeExcerpt(md, 140),
      workspaceTitle: title,
      sourceId: page.key,
      wordCount: md.length,
      updatedAt: page.updatedAt || new Date().toISOString(),
      hasFullMarkdown: true,
      markdown: md,
    });
  }

  entries.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  return entries;
}

/**
 * Builds the lightweight list of readable deliverables, proactive briefs, and entity wiki archives.
 */
export function buildOutputArchive({
  dossiers = [],
  messages = [],
  wikiPages = [],
  soloDocuments = [],
  limit = 40,
  kind = null,
  workspace = null,
  query = '',
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  const normKind = typeof kind === 'string' && ['document', 'brief', 'wiki'].includes(kind.trim())
    ? kind.trim()
    : null;
  const normWs = typeof workspace === 'string' ? workspace.trim().toLowerCase() : '';
  const normQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';

  const filtered = collectRawOutputs({ dossiers, messages, wikiPages, soloDocuments })
    .filter((item) => {
      if (normKind && item.kind !== normKind) return false;
      if (normWs && item.workspaceTitle.toLowerCase() !== normWs) return false;
      if (normQuery) {
        const hay = `${item.title}\n${item.summary}\n${item.workspaceTitle}\n${item.excerpt}`.toLowerCase();
        if (!hay.includes(normQuery)) return false;
      }
      return true;
    })
    .slice(0, safeLimit)
    .map(({ markdown: _omitted, ...meta }) => meta);

  return filtered;
}

/**
 * Finds a single archived output by id and returns its complete zero-truncation markdown.
 */
export function findOutputDetail({
  outputId,
  dossiers = [],
  messages = [],
  wikiPages = [],
  soloDocuments = [],
} = {}) {
  const target = String(outputId || '').trim();
  if (!target) return null;
  return collectRawOutputs({ dossiers, messages, wikiPages, soloDocuments }).find((item) => item.id === target) || null;
}

function matchWikiPageForWorkspace(workspaceTitle, wikiPages) {
  const norm = workspaceTitle.trim().toLowerCase();
  if (!norm) return null;
  const candidates = (Array.isArray(wikiPages) ? wikiPages : []).filter((p) => !isProtectedWikiPage(p));
  return candidates.find((p) => cleanText(p.title).toLowerCase() === norm)
    || candidates.find((p) => String(p.slug || '').toLowerCase() === norm)
    || candidates.find((p) => Array.isArray(p.aliases) && p.aliases.some((a) => cleanText(a).toLowerCase() === norm))
    || candidates.find((p) => {
      const t = cleanText(p.title).toLowerCase();
      return t && (t.includes(norm) || norm.includes(t));
    })
    || null;
}

/**
 * Aggregates authorized workspaces, sessions, Entity Wiki pages, routines, and outputs
 * into unified long-lived workstreams without exposing multiple bot personas.
 */
export function buildWorkstreams({
  authorizedWorkspaces = [],
  allSessions = [],
  routines = [],
  wikiPages = [],
  recentOutputs = [],
} = {}) {
  const grouped = new Map();

  const ensureStream = (wsTitle) => {
    const label = cleanText(wsTitle, '个人事务');
    const key = label.toLowerCase();
    if (!grouped.has(key)) {
      grouped.set(key, {
        workspaceTitle: label,
        sessions: [],
      });
    }
    return grouped.get(key);
  };

  for (const ws of Array.isArray(authorizedWorkspaces) ? authorizedWorkspaces : []) {
    const label = cleanText(ws?.label || ws?.title || (ws?.root ? path.basename(ws.root) : ''), '');
    if (label) ensureStream(label);
  }

  for (const session of Array.isArray(allSessions) ? allSessions : []) {
    if (isProtectedDossier(session)) continue;
    const label = cleanText(session.workspaceTitle || '', '个人事务');
    ensureStream(label).sessions.push(session);
  }

  const workstreams = [];
  for (const [, bucket] of grouped.entries()) {
    const wsTitle = bucket.workspaceTitle;
    const sessions = bucket.sessions;
    const waitCount = sessions.filter((s) => !s.archived && (s.status === 'wait' || s.status === 'stuck')).length;
    const runCount = sessions.filter((s) => !s.archived && s.status === 'run').length;
    const activeSessionCount = sessions.filter((s) => !s.archived).length;
    const matchedWiki = matchWikiPageForWorkspace(wsTitle, wikiPages);
    const matchedRoutines = (Array.isArray(routines) ? routines : []).filter((r) => {
      if (!r || r.active === false) return false;
      const hay = `${r.title || ''} ${r.instruction || ''} ${r.watchQuery || ''}`.toLowerCase();
      return hay.includes(wsTitle.toLowerCase());
    });
    const outputCount = (Array.isArray(recentOutputs) ? recentOutputs : [])
      .filter((o) => cleanText(o?.workspaceTitle).toLowerCase() === wsTitle.toLowerCase())
      .length;

    const latestTs = [
      ...sessions.map((s) => Date.parse(s.updatedAt || 0) || 0),
      matchedWiki?.updatedAt ? (Date.parse(matchedWiki.updatedAt) || 0) : 0,
    ].reduce((max, cur) => Math.max(max, cur), 0);

    const wikiSummary = matchedWiki ? cleanText(matchedWiki.summary, '').slice(0, 160) : '';
    const openItems = matchedWiki && Array.isArray(matchedWiki.openItems)
      ? matchedWiki.openItems.map((item) => cleanText(item?.text)).filter(Boolean).slice(0, 3)
      : [];

    workstreams.push({
      id: `ws-${wsTitle.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, '-')}`,
      workspaceTitle: wsTitle,
      wikiKey: matchedWiki?.key || null,
      summary: wikiSummary || (activeSessionCount > 0 ? `当前有 ${activeSessionCount} 条活跃工作会话` : '工作区已挂载，随时可推进'),
      openItems,
      activeSessionCount,
      waitCount,
      runCount,
      totalSessionCount: sessions.length,
      activeRoutineCount: matchedRoutines.length,
      routineTitles: matchedRoutines.map((r) => cleanText(r.title)).filter(Boolean).slice(0, 3),
      outputCount,
      updatedAt: latestTs > 0 ? new Date(latestTs).toISOString() : null,
    });
  }

  workstreams.sort((a, b) => {
    const aLive = a.activeSessionCount > 0 ? 1 : 0;
    const bLive = b.activeSessionCount > 0 ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    const aRoutine = a.activeRoutineCount > 0 ? 1 : 0;
    const bRoutine = b.activeRoutineCount > 0 ? 1 : 0;
    if (aRoutine !== bRoutine) return bRoutine - aRoutine;
    return (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0);
  });

  return workstreams.slice(0, 20);
}
