import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { publishPrivateFile, readOptional } from './dsh-storage.mjs';
import { tokenizeBilingual } from './hybrid-search.mjs';
import { resolveAttachmentForStreaming } from './media-inbox.mjs';

export const AUTO_OFFLINE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACT_READ_BYTES = 256 * 1024;
const MAX_VERSIONS_PER_ITEM = 10;
const MAX_GALLERY_ATTACHMENTS = 20;
const MAX_LIBRARY_TOMBSTONES = 500;
const UNCLASSIFIED_PROJECT = '未归类';

const TEXT_EXTENSIONS = new Set([
  'html', 'htm', 'md', 'markdown', 'txt', 'csv', 'json', 'xml', 'yaml', 'yml', 'log', 'rtf',
]);

const HTML_ENTITY_MAP = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (m) => HTML_ENTITY_MAP[m.toLowerCase()] || ' ')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    });
}

function cleanSnippet(raw, maxLen = 240) {
  const clean = String(raw || '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen).trim()}…`;
}

/**
 * Normalizes a display filename for same-document version stacking by lowercasing
 * and stripping trailing duplicate-copy suffixes such as " (1)" or " (2)".
 */
export function normalizeLibraryNameKey(displayName) {
  const raw = path.basename(String(displayName || '').trim()).toLowerCase();
  if (!raw) return '';
  const dotIdx = raw.lastIndexOf('.');
  const stem = dotIdx > 0 ? raw.slice(0, dotIdx) : raw;
  const ext = dotIdx > 0 ? raw.slice(dotIdx) : '';
  const normalizedStem = stem
    .replace(/(?:\s*\(\d+\)|\s*副本(?:\s*\d+)?|\s*-\s*copy(?:\s*\d+)?)+$/iu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `${normalizedStem || stem}${ext}`;
}

/**
 * Safely extracts a clean title hint, short summary, and searchable plain text
 * from local UTF-8 HTML or text-based attachments (up to 256 KB).
 */
export function extractTextExcerptFromFile(absPath, kind = '', mimeType = '') {
  const fallback = { titleHint: '', summary: '', searchText: '' };
  if (!absPath || typeof absPath !== 'string') return fallback;

  const lowerExt = path.extname(absPath).replace(/^\./, '').toLowerCase();
  const lowerMime = String(mimeType || '').toLowerCase();
  const lowerKind = String(kind || '').toLowerCase();
  const isHtml = lowerKind === 'html' || lowerExt === 'html' || lowerExt === 'htm' || lowerMime.includes('text/html');
  const isReadableText = isHtml
    || lowerMime.startsWith('text/')
    || lowerMime.includes('application/json')
    || TEXT_EXTENSIONS.has(lowerExt);

  if (!isReadableText) return fallback;

  let buf;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size <= 0) return fallback;
    const readLen = Math.min(stat.size, MAX_EXTRACT_READ_BYTES);
    const fd = fs.openSync(absPath, 'r');
    try {
      buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      buf = buf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return fallback;
  }

  const rawText = buf.toString('utf8');
  if (!rawText.trim()) return fallback;

  if (isHtml) {
    const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const h1Match = rawText.match(/<h[12][^>]*>([\s\S]*?)<\/h[12]>/i);
    const rawTitle = decodeHtmlEntities((titleMatch?.[1] || h1Match?.[1] || '').replace(/<[^>]+>/g, ' '));
    const titleHint = cleanSnippet(rawTitle, 100).replace(/…$/, '');

    const stripped = decodeHtmlEntities(
      rawText
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript|svg|template)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' '),
    ).replace(/\s+/gu, ' ').trim();

    return {
      titleHint,
      summary: cleanSnippet(stripped, 240),
      searchText: stripped.slice(0, 4000),
    };
  }

  const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const headingLine = lines.find((line) => /^#{1,3}\s+/.test(line));
  const titleHint = headingLine
    ? cleanSnippet(headingLine.replace(/^#{1,3}\s+/, ''), 100).replace(/…$/, '')
    : '';
  const plain = rawText
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`>|]/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

  return {
    titleHint,
    summary: cleanSnippet(plain, 240),
    searchText: plain.slice(0, 4000),
  };
}

function sanitizeAttachmentObject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const previewUrl = typeof raw.previewUrl === 'string' ? raw.previewUrl.trim() : '';
  const fileMatch = /^\/api\/attachments\/(att-[A-Za-z0-9_-]+\.[a-z0-9]{1,12})$/i.exec(previewUrl);
  if (!fileMatch) return null;
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fileMatch[1].replace(/\.[^.]+$/, ''),
    fileName: fileMatch[1],
    kind: typeof raw.kind === 'string' && raw.kind.trim() ? raw.kind.trim().toLowerCase() : 'file',
    mimeType: typeof raw.mimeType === 'string' && raw.mimeType.trim() ? raw.mimeType.trim() : 'application/octet-stream',
    previewUrl: `/api/attachments/${fileMatch[1]}`,
    downloadUrl: `/api/attachments/${fileMatch[1]}?download=1`,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : fileMatch[1],
    ...(Number.isFinite(Number(raw.sizeBytes)) && Number(raw.sizeBytes) > 0 ? { sizeBytes: Number(raw.sizeBytes) } : {}),
    ...(Number.isFinite(Number(raw.durationSec)) && Number(raw.durationSec) > 0 ? { durationSec: Number(raw.durationSec) } : {}),
    ...(typeof raw.sourceTag === 'string' && raw.sourceTag.trim() ? { sourceTag: raw.sourceTag.trim().slice(0, 48) } : {}),
    ...(Number.isInteger(raw.width) && raw.width > 0 ? { width: raw.width } : {}),
    ...(Number.isInteger(raw.height) && raw.height > 0 ? { height: raw.height } : {}),
  };
}

function sanitizeVersionEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const attachment = sanitizeAttachmentObject(raw.attachment);
  if (!attachment) return null;
  return {
    version: Number.isInteger(Number(raw.version)) && Number(raw.version) > 0 ? Number(raw.version) : 1,
    attachment,
    savedAt: typeof raw.savedAt === 'string' && raw.savedAt ? raw.savedAt : new Date().toISOString(),
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 240) : '',
  };
}

function sanitizeTombstoneMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [id, ts] of Object.entries(raw)) {
    const cleanId = String(id || '').trim();
    if (!cleanId || !/^lib-[A-Za-z0-9_-]{4,80}$/.test(cleanId)) continue;
    const parsedMs = Date.parse(String(ts || ''));
    if (!Number.isFinite(parsedMs)) continue;
    entries.push([cleanId, new Date(parsedMs).toISOString(), parsedMs]);
  }
  entries.sort((a, b) => b[2] - a[2]);
  const out = {};
  for (const [id, iso] of entries.slice(0, MAX_LIBRARY_TOMBSTONES)) {
    out[id] = iso;
  }
  return out;
}

function buildProjectCandidates(context = {}) {
  const candidates = new Map();

  const register = (name, tokensSource, weight = 1.0) => {
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName === UNCLASSIFIED_PROJECT || cleanName === '个人事务') return;
    const key = cleanName.toLowerCase();
    const existing = candidates.get(key) || {
      name: cleanName,
      tokenSet: new Set(),
      nameTokens: new Set(tokenizeBilingual(cleanName)),
      weight,
    };
    for (const tok of tokenizeBilingual(tokensSource)) {
      if (tok.length >= 2) existing.tokenSet.add(tok);
    }
    existing.weight = Math.max(existing.weight, weight);
    candidates.set(key, existing);
  };

  for (const ws of Array.isArray(context.workspaces) ? context.workspaces : []) {
    const label = String(ws?.label || ws?.title || (ws?.root ? path.basename(ws.root) : '')).trim();
    if (!label) continue;
    const rootBase = ws?.root ? path.basename(ws.root) : '';
    register(label, `${label} ${rootBase} ${ws?.id || ''}`, 1.2);
  }

  for (const page of Array.isArray(context.wikiPages) ? context.wikiPages : []) {
    if (!page || typeof page !== 'object') continue;
    if (page.type === 'session') continue;
    const rawHay = `${page.key || ''} ${page.title || ''} ${page.summary || ''}`.toLowerCase();
    if (rawHay.includes('google_isolated')) continue;
    const name = String(page.title || page.slug || '').trim();
    if (!name) continue;
    const aliases = Array.isArray(page.aliases) ? page.aliases.join(' ') : '';
    const facts = Array.isArray(page.facts) ? page.facts.slice(0, 6).map((f) => f?.text || '').join(' ') : '';
    register(name, `${name} ${page.slug || ''} ${aliases} ${page.summary || ''} ${facts}`, 1.0);
  }

  for (const dossier of Array.isArray(context.dossiers) ? context.dossiers : []) {
    if (!dossier || typeof dossier !== 'object') continue;
    if (dossier.privacyScope === 'google_isolated') continue;
    const wsName = String(dossier.workspaceTitle || '').trim();
    const targetName = wsName && wsName !== '个人事务' ? wsName : String(dossier.title || '').trim();
    if (!targetName) continue;
    register(targetName, `${targetName} ${dossier.title || ''} ${dossier.summary || ''}`, 0.95);
  }

  return [...candidates.values()];
}

function classifyItemProject(item, context = {}) {
  const candidates = buildProjectCandidates(context);
  if (candidates.length === 0) {
    return { projectTag: UNCLASSIFIED_PROJECT, projectConfidence: 0 };
  }

  const titleTokens = new Set(tokenizeBilingual(`${item.title || ''} ${item.primaryAttachment?.displayName || ''}`));
  const bodyTokens = new Set(tokenizeBilingual(`${item.summary || ''} ${item.sourceTitle || ''} ${item.sourceText || ''} ${item.searchText || ''} ${(item.tags || []).join(' ')}`));

  let bestName = UNCLASSIFIED_PROJECT;
  let bestScore = 0;

  for (const candidate of candidates) {
    let score = 0;
    for (const tok of candidate.nameTokens) {
      if (tok.length < 2) continue;
      if (titleTokens.has(tok)) score += 1.4;
      else if (bodyTokens.has(tok)) score += 0.85;
    }
    for (const tok of candidate.tokenSet) {
      if (candidate.nameTokens.has(tok)) continue;
      if (titleTokens.has(tok)) score += 0.6;
      else if (bodyTokens.has(tok)) score += 0.25;
    }
    score *= candidate.weight;
    if (score > bestScore) {
      bestScore = score;
      bestName = candidate.name;
    }
  }

  if (bestScore < 1.2) {
    return { projectTag: UNCLASSIFIED_PROJECT, projectConfidence: 0 };
  }
  const confidence = Number(Math.min(0.99, bestScore / 5).toFixed(2));
  return { projectTag: bestName, projectConfidence: confidence };
}

function defaultKindTags(kind) {
  switch (kind) {
    case 'html': return ['网页资料'];
    case 'gallery': return ['图集'];
    case 'image': return ['图片'];
    case 'video': return ['视频'];
    case 'audio': return ['音频'];
    case 'pdf': return ['PDF'];
    default: return ['文件'];
  }
}

function computeRelevance(item, context = {}, nowMs = Date.now()) {
  let score = 0;
  let reason = '';

  if (item.pinned) {
    score += 1000;
    reason = '已置顶';
  }

  const itemTokens = new Set(
    tokenizeBilingual(`${item.title || ''} ${item.projectTag || ''} ${item.summary || ''} ${(item.tags || []).join(' ')}`),
  );

  const schedules = Array.isArray(context.scheduleItems) ? context.scheduleItems : [];
  for (const sched of schedules) {
    if (!sched) continue;
    const schedTs = Date.parse(sched.startAt || sched.time || '');
    if (Number.isFinite(schedTs)) {
      const delta = schedTs - nowMs;
      if (delta < -3_600_000 || delta > 86_400_000) continue;
    }
    const schedTokens = tokenizeBilingual(`${sched.title || ''} ${sched.note || ''} ${sched.location || ''}`);
    const hits = schedTokens.filter((t) => t.length >= 2 && itemTokens.has(t)).length;
    if (hits >= 2 || (item.projectTag && item.projectTag !== UNCLASSIFIED_PROJECT && String(sched.title || '').includes(item.projectTag))) {
      score += 120;
      if (!reason) reason = '关联近期日程';
      break;
    }
  }

  const dossiers = Array.isArray(context.dossiers) ? context.dossiers : [];
  for (const dossier of dossiers) {
    if (!dossier || dossier.archived) continue;
    if (item.projectTag && item.projectTag !== UNCLASSIFIED_PROJECT && dossier.workspaceTitle === item.projectTag) {
      score += 80;
      if (!reason) reason = `关联在办 · ${dossier.workspaceTitle}`;
      break;
    }
    const dTokens = tokenizeBilingual(`${dossier.title || ''} ${dossier.workspaceTitle || ''}`);
    const hits = dTokens.filter((t) => t.length >= 2 && itemTokens.has(t)).length;
    if (hits >= 2) {
      score += 80;
      if (!reason) reason = '关联活跃在办';
      break;
    }
  }

  const updatedMs = Date.parse(item.updatedAt || item.savedAt || '');
  if (Number.isFinite(updatedMs) && nowMs - updatedMs <= 48 * 3_600_000) {
    score += 40;
  }

  return { relevanceScore: score, relevanceReason: reason };
}

function toPublicItem(item, context = null, nowMs = Date.now()) {
  const { searchText: _searchText, preparationMeta: _preparationMeta, ...rest } = item;
  const versionCount = 1 + (Array.isArray(item.versions) ? item.versions.length : 0);
  const relevance = context ? computeRelevance(item, context, nowMs) : {
    relevanceScore: item.relevanceScore || 0,
    relevanceReason: item.relevanceReason || '',
  };
  return {
    ...rest,
    versionCount,
    autoOfflineRecommended: Number(item.sizeBytes || 0) <= AUTO_OFFLINE_MAX_BYTES,
    relevanceScore: relevance.relevanceScore,
    relevanceReason: relevance.relevanceReason,
  };
}

// Only fingerprints and opaque library references travel between paired Macs.
function preparationMetadata(item) {
  const meta = item.preparationMeta;
  if (!item.id?.startsWith('lib-prep-') || !meta || !Number.isSafeInteger(meta.length) ||
      meta.length < 1 || meta.length > MAX_EXTRACT_READ_BYTES) return {};
  const { body, title, summary, basis, length } = meta;
  if (![body,title,summary,basis].every(s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s))) return {};
  const references = (Array.isArray(meta.references) ? meta.references : []).slice(0,16)
    .filter(ref => /^lib-[A-Za-z0-9_-]{4,80}$/.test(ref?.id) && /^att-[A-Za-z0-9_-]{6,80}$/.test(ref?.attachmentId))
    .map(({id,attachmentId}) => ({id,attachmentId}));
  return { preparationMeta: {body, title, summary, basis, length, references} };
}

export class DotLibraryStore {
  constructor({ stateDir } = {}) {
    if (!stateDir) throw new Error('stateDir is required');
    this.stateDir = stateDir;
    this.indexPath = path.join(stateDir, 'library-index.json');
    this.data = this.#load();
  }

  #load() {
    const fallback = { version: 1, lastOrganizedAt: null, items: [], removedItems: {} };
    const parsed = readOptional(() => JSON.parse(fs.readFileSync(this.indexPath, 'utf8')), null);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
      return fallback;
    }
    const removedItems = sanitizeTombstoneMap(parsed.removedItems);
    const items = parsed.items
      .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
      .map((item) => {
        const primary = sanitizeAttachmentObject(item.primaryAttachment);
        const attachments = Array.isArray(item.attachments)
          ? item.attachments.map(sanitizeAttachmentObject).filter(Boolean)
          : (primary ? [primary] : []);
        if (!primary && attachments.length === 0) return null;
        return {
          ...item,
          primaryAttachment: primary || attachments[0],
          attachments: attachments.length ? attachments : [primary],
          versions: Array.isArray(item.versions)
            ? item.versions.map(sanitizeVersionEntry).filter(Boolean).slice(0, MAX_VERSIONS_PER_ITEM)
            : [],
          tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string').slice(0, 8) : [],
          projectTag: typeof item.projectTag === 'string' && item.projectTag.trim() ? item.projectTag.trim() : UNCLASSIFIED_PROJECT,
          projectLocked: item.projectLocked === true,
          pinned: item.pinned === true,
        };
      })
      .filter(Boolean);

    return {
      version: 1,
      lastOrganizedAt: typeof parsed.lastOrganizedAt === 'string' ? parsed.lastOrganizedAt : null,
      items,
      removedItems,
    };
  }

  #save() {
    this.data.removedItems = sanitizeTombstoneMap(this.data.removedItems);
    publishPrivateFile(this.stateDir, this.indexPath, `${JSON.stringify(this.data, null, 2)}\n`);
  }

  count() {
    return this.data.items.length;
  }

  savedPreviewUrls() {
    const urls = new Set();
    for (const item of this.data.items) {
      if (item.primaryAttachment?.previewUrl) urls.add(item.primaryAttachment.previewUrl);
      for (const att of item.attachments || []) {
        if (att?.previewUrl) urls.add(att.previewUrl);
      }
      for (const ver of item.versions || []) {
        if (ver?.attachment?.previewUrl) urls.add(ver.attachment.previewUrl);
      }
    }
    return [...urls];
  }

  #resolveVerifiedAttachments(rawInputs = [], allowedAttachmentsByPreviewUrl = null) {
    const verified = [];
    for (const raw of rawInputs) {
      const sanitized = sanitizeAttachmentObject(raw);
      if (!sanitized) continue;
      const fileName = path.basename(sanitized.previewUrl);
      const resolved = resolveAttachmentForStreaming(this.stateDir, fileName);
      if (resolved) {
        verified.push({
          publicAtt: {
            ...sanitized,
            fileName: resolved.fileName,
            kind: resolved.kind || sanitized.kind,
            mimeType: resolved.mimeType || sanitized.mimeType,
            displayName: sanitized.displayName || resolved.displayName,
            sizeBytes: resolved.sizeBytes,
          },
          absPath: resolved.absPath,
        });
        continue;
      }
      if (allowedAttachmentsByPreviewUrl instanceof Map && allowedAttachmentsByPreviewUrl.has(sanitized.previewUrl)) {
        const known = sanitizeAttachmentObject(allowedAttachmentsByPreviewUrl.get(sanitized.previewUrl)) || sanitized;
        verified.push({
          publicAtt: {
            ...known,
            ...sanitized,
            previewUrl: sanitized.previewUrl,
            downloadUrl: `${sanitized.previewUrl}?download=1`,
          },
          absPath: null,
        });
      }
    }
    return verified;
  }

  saveItem({
    attachment = null,
    attachments = null,
    title = '',
    sourceMessageId = null,
    sourceTitle = '',
    sourceText = '',
    projectTag = '',
    tags = null,
    summary = '',
    context = {},
    allowedAttachmentsByPreviewUrl = null,
  } = {}) {
    const rawInputs = Array.isArray(attachments) && attachments.length > 0
      ? attachments.slice(0, MAX_GALLERY_ATTACHMENTS)
      : (attachment ? [attachment] : []);
    const verified = this.#resolveVerifiedAttachments(rawInputs, allowedAttachmentsByPreviewUrl);
    if (verified.length === 0) {
      return { ok: false, status: 400, error: '未找到有效的可收藏附件' };
    }

    const isGallery = verified.length > 1 && verified.every((v) => v.publicAtt.kind === 'image');
    const selected = isGallery ? verified : [verified[0]];
    const publicAttachments = selected.map((v) => v.publicAtt);
    const primary = publicAttachments[0];
    const primaryAbsPath = selected[0].absPath;
    const totalBytes = publicAttachments.reduce((acc, a) => acc + (Number(a.sizeBytes) || 0), 0);
    const resolvedKind = isGallery ? 'gallery' : primary.kind;

    // Idempotency check
    if (isGallery) {
      const targetKey = publicAttachments.map((a) => a.previewUrl).sort().join('|');
      const dup = this.data.items.find((item) => item.kind === 'gallery'
        && (item.attachments || []).map((a) => a.previewUrl).sort().join('|') === targetKey);
      if (dup) {
        return { ok: true, alreadySaved: true, item: toPublicItem(dup, context) };
      }
    } else {
      const dup = this.data.items.find((item) => item.primaryAttachment?.previewUrl === primary.previewUrl
        || (item.versions || []).some((v) => v?.attachment?.previewUrl === primary.previewUrl)
        || (item.kind !== 'gallery' && (item.attachments || []).some((a) => a.previewUrl === primary.previewUrl)));
      if (dup) {
        return { ok: true, alreadySaved: true, item: toPublicItem(dup, context) };
      }
    }

    const extracted = extractTextExcerptFromFile(primaryAbsPath, primary.kind, primary.mimeType);
    const nowIso = new Date().toISOString();
    const nameKey = isGallery ? '' : normalizeLibraryNameKey(primary.displayName);

    // Same-name version stacking for non-gallery items
    if (!isGallery && nameKey) {
      const stackTarget = this.data.items.find(
        (item) => item.kind === resolvedKind && item.normalizedNameKey === nameKey && item.kind !== 'gallery',
      );
      if (stackTarget) {
        const previousVersionNumber = 1 + (stackTarget.versions?.length || 0);
        const archivedVersion = {
          version: previousVersionNumber,
          attachment: stackTarget.primaryAttachment,
          savedAt: stackTarget.updatedAt || stackTarget.savedAt || nowIso,
          summary: stackTarget.summary || '',
        };
        stackTarget.versions = [archivedVersion, ...(stackTarget.versions || [])].slice(0, MAX_VERSIONS_PER_ITEM);
        stackTarget.primaryAttachment = primary;
        stackTarget.attachments = [primary];
        stackTarget.sizeBytes = totalBytes;
        stackTarget.autoOfflineRecommended = totalBytes <= AUTO_OFFLINE_MAX_BYTES;
        if (extracted.titleHint && (!stackTarget.title || stackTarget.title === stackTarget.primaryAttachment?.displayName)) {
          stackTarget.title = extracted.titleHint;
        }
        if (extracted.summary) stackTarget.summary = extracted.summary;
        if (extracted.searchText) stackTarget.searchText = extracted.searchText;
        if (sourceMessageId) stackTarget.sourceMessageId = String(sourceMessageId);
        if (sourceTitle) stackTarget.sourceTitle = String(sourceTitle).slice(0, 120);
        if (sourceText) stackTarget.sourceText = String(sourceText).slice(0, 400);
        stackTarget.updatedAt = nowIso;
        if (!stackTarget.projectLocked) {
          const classified = classifyItemProject(stackTarget, context);
          stackTarget.projectTag = classified.projectTag;
          stackTarget.projectConfidence = classified.projectConfidence;
        }
        this.#save();
        return {
          ok: true,
          stackedVersion: true,
          versionCount: 1 + stackTarget.versions.length,
          item: toPublicItem(stackTarget, context),
        };
      }
    }

    const cleanExplicitTitle = String(title || '').trim().slice(0, 120);
    const cleanSourceTitle = String(sourceTitle || '').trim().slice(0, 120);
    const cleanSourceText = String(sourceText || '').trim().slice(0, 400);
    const resolvedTitle = cleanExplicitTitle
      || extracted.titleHint
      || (isGallery ? `${cleanSourceTitle || '图集收藏'} (${publicAttachments.length}张)` : primary.displayName)
      || '已收藏资料';
    const resolvedSummary = String(summary || '').trim().slice(0, 240)
      || extracted.summary
      || cleanSnippet(cleanSourceText || cleanSourceTitle, 200)
      || (isGallery ? `共 ${publicAttachments.length} 张图片` : primary.displayName);

    const explicitProject = String(projectTag || '').trim().slice(0, 60);
    const baseTags = Array.isArray(tags) && tags.length
      ? tags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean).slice(0, 6)
      : defaultKindTags(resolvedKind);

    const newItem = {
      id: `lib-${crypto.randomUUID()}`,
      kind: resolvedKind,
      title: resolvedTitle,
      summary: resolvedSummary,
      searchText: `${resolvedTitle} ${cleanSourceTitle} ${cleanSourceText} ${extracted.searchText}`.trim().slice(0, 4000),
      normalizedNameKey: nameKey,
      primaryAttachment: primary,
      attachments: publicAttachments,
      versions: [],
      sizeBytes: totalBytes,
      autoOfflineRecommended: totalBytes <= AUTO_OFFLINE_MAX_BYTES,
      projectTag: explicitProject || UNCLASSIFIED_PROJECT,
      projectLocked: Boolean(explicitProject),
      projectConfidence: explicitProject ? 1 : 0,
      tags: baseTags,
      pinned: false,
      sourceMessageId: sourceMessageId ? String(sourceMessageId) : null,
      sourceTitle: cleanSourceTitle || null,
      sourceText: cleanSourceText || null,
      savedAt: nowIso,
      updatedAt: nowIso,
    };

    if (!newItem.projectLocked) {
      const classified = classifyItemProject(newItem, context);
      newItem.projectTag = classified.projectTag;
      newItem.projectConfidence = classified.projectConfidence;
    }

    this.data.items.unshift(newItem);
    this.#save();
    return { ok: true, item: toPublicItem(newItem, context) };
  }

  listPublic({
    kind = null,
    project = null,
    query = '',
    limit = 200,
    context = {},
    now = new Date(),
  } = {}) {
    const nowMs = new Date(now).getTime();
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    const normKind = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : null;
    const normProject = typeof project === 'string' && project.trim() ? project.trim() : null;
    const normQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';

    const collectionMap = new Map();
    for (const item of this.data.items) {
      const pName = item.projectTag || UNCLASSIFIED_PROJECT;
      const prev = collectionMap.get(pName) || { name: pName, count: 0, latestAt: item.updatedAt || item.savedAt };
      prev.count += 1;
      if ((Date.parse(item.updatedAt || '') || 0) > (Date.parse(prev.latestAt || '') || 0)) {
        prev.latestAt = item.updatedAt;
      }
      collectionMap.set(pName, prev);
    }

    const collections = [...collectionMap.values()].sort((a, b) => {
      if (a.name === UNCLASSIFIED_PROJECT && b.name !== UNCLASSIFIED_PROJECT) return 1;
      if (b.name === UNCLASSIFIED_PROJECT && a.name !== UNCLASSIFIED_PROJECT) return -1;
      if (b.count !== a.count) return b.count - a.count;
      return (Date.parse(b.latestAt || '') || 0) - (Date.parse(a.latestAt || '') || 0);
    });

    const filtered = this.data.items
      .filter((item) => {
        if (normKind) {
          if (normKind === 'document') {
            if (!['pdf', 'file'].includes(item.kind)) return false;
          } else if (item.kind !== normKind) {
            return false;
          }
        }
        if (normProject && (item.projectTag || UNCLASSIFIED_PROJECT) !== normProject) {
          return false;
        }
        if (normQuery) {
          const hay = [
            item.title,
            item.summary,
            item.projectTag,
            item.sourceTitle,
            item.primaryAttachment?.displayName,
            ...(item.tags || []),
            item.searchText,
          ].filter(Boolean).join('\n').toLowerCase();
          if (!hay.includes(normQuery)) return false;
        }
        return true;
      })
      .map((item) => toPublicItem(item, context, nowMs))
      .sort((a, b) => (b.relevanceScore - a.relevanceScore)
        || ((Date.parse(b.updatedAt || b.savedAt || '') || 0) - (Date.parse(a.updatedAt || a.savedAt || '') || 0)))
      .slice(0, safeLimit);

    return {
      ok: true,
      totalCount: this.data.items.length,
      filteredCount: filtered.length,
      lastOrganizedAt: this.data.lastOrganizedAt,
      collections,
      items: filtered,
    };
  }

  getPublic(id, context = {}) {
    const cleanId = String(id || '').trim();
    const found = this.data.items.find((item) => item.id === cleanId);
    if (!found) return null;
    return toPublicItem(found, context);
  }

  // The owner is an accepted local tracking item, never a display name supplied by a model.
  // Keep manual organization and pinned state across updates. A deletion is an opt-out.
  savePreparation({ id, attachment, title, summary, projectTag, category, meta, now }) {
    const [verified] = this.#resolveVerifiedAttachments([attachment]);
    if (!verified || !/^lib-prep-[a-f0-9]{32}$/.test(id) || this.data.removedItems[id]) return null;
    const primary = verified.publicAtt;
    const old = this.data.items.find(row => row.id === id);
    const extracted = extractTextExcerptFromFile(verified.absPath, primary.kind, primary.mimeType);
    const stamp = new Date(Math.max(+now, (Date.parse(old?.updatedAt) || 0) + 1)).toISOString();
    const versions = old ? [{
      version: (old.versions?.[0]?.version || 0) + 1, attachment: old.primaryAttachment,
      savedAt: old.updatedAt, summary: old.summary,
    }, ...old.versions].slice(0, MAX_VERSIONS_PER_ITEM) : [];
    const item = {
      id, kind: primary.kind, normalizedNameKey: '', pinned: false, tags: [category],
      savedAt: stamp, projectTag: projectTag || UNCLASSIFIED_PROJECT, projectLocked: !!projectTag,
      projectConfidence: projectTag ? 1 : 0, sourceTitle: category, sourceMessageId: null, sourceText: null,
      ...old, title, summary, primaryAttachment: primary, attachments: [primary], versions,
      sizeBytes: primary.sizeBytes, autoOfflineRecommended: primary.sizeBytes <= AUTO_OFFLINE_MAX_BYTES,
      searchText: extracted.searchText, updatedAt: stamp, preparationMeta: meta,
    };
    const before = this.data.items;
    this.data.items = [item, ...before.filter(row => row.id !== id)];
    try { this.#save(); } catch (error) { this.data.items = before; throw error; }
    return toPublicItem(item);
  }

  getForButler(id, context = {}) {
    const cleanId = String(id || '').trim();
    const found = this.data.items.find((item) => item.id === cleanId);
    if (!found) return null;
    const pub = toPublicItem(found, context);
    const fileName = path.basename(found.primaryAttachment?.previewUrl || '');
    const resolved = fileName ? resolveAttachmentForStreaming(this.stateDir, fileName) : null;
    return {
      ...pub,
      ...(resolved?.absPath ? { localFilePath: resolved.absPath } : {}),
    };
  }

  updateItem(id, patch = {}, context = {}) {
    const cleanId = String(id || '').trim();
    const found = this.data.items.find((item) => item.id === cleanId);
    if (!found) return { ok: false, status: 404, error: '未找到该收藏资料' };

    if (typeof patch.title === 'string' && patch.title.trim()) {
      found.title = patch.title.trim().slice(0, 120);
    }
    if (typeof patch.summary === 'string') {
      found.summary = patch.summary.trim().slice(0, 240);
    }
    if (typeof patch.pinned === 'boolean') {
      found.pinned = patch.pinned;
    }
    if (Array.isArray(patch.tags)) {
      found.tags = patch.tags.map((t) => String(t || '').trim().slice(0, 24)).filter(Boolean).slice(0, 8);
    }
    if (typeof patch.projectTag === 'string') {
      const nextProject = patch.projectTag.trim().slice(0, 60) || UNCLASSIFIED_PROJECT;
      found.projectTag = nextProject;
      if (typeof patch.projectLocked === 'boolean') {
        found.projectLocked = patch.projectLocked;
      } else {
        found.projectLocked = nextProject !== UNCLASSIFIED_PROJECT;
      }
      found.projectConfidence = found.projectLocked ? 1 : 0;
    } else if (typeof patch.projectLocked === 'boolean') {
      found.projectLocked = patch.projectLocked;
    }

    found.updatedAt = new Date().toISOString();
    this.#save();
    return { ok: true, item: toPublicItem(found, context) };
  }

  removeItem(id) {
    const cleanId = String(id || '').trim();
    const idx = this.data.items.findIndex((item) => item.id === cleanId);
    if (idx < 0) return { ok: false, status: 404, error: '未找到该收藏资料' };
    const [removed] = this.data.items.splice(idx, 1);
    const removedAt = new Date().toISOString();
    this.data.removedItems ??= {};
    this.data.removedItems[removed.id] = removedAt;
    this.#save();
    return { ok: true, removedId: removed.id, removedAt };
  }

  getRawItem(id) {
    const cleanId = String(id || '').trim();
    const found = this.data.items.find((item) => item.id === cleanId);
    return found ? JSON.parse(JSON.stringify(found)) : null;
  }

  getRemovedItems() {
    return { ...(this.data.removedItems || {}) };
  }

  listRawItems() {
    return this.data.items.map((item) => JSON.parse(JSON.stringify(item)));
  }

  exportPortableLibrary({ isProtectedItem = () => false, stripPaths = (s) => String(s ?? '') } = {}) {
    const items = [];
    for (const item of this.data.items) {
      if (!item || typeof item !== 'object' || isProtectedItem(item)) continue;
      const primary = sanitizeAttachmentObject(item.primaryAttachment);
      const attachments = Array.isArray(item.attachments)
        ? item.attachments.map(sanitizeAttachmentObject).filter(Boolean)
        : (primary ? [primary] : []);
      if (!primary && attachments.length === 0) continue;
      items.push({
        id: String(item.id).slice(0, 100),
        ...preparationMetadata(item),
        kind: String(item.kind || (primary || attachments[0]).kind || 'file').toLowerCase(),
        title: stripPaths(item.title || '').slice(0, 120),
        summary: stripPaths(item.summary || '').slice(0, 240),
        searchText: stripPaths(item.searchText || '').slice(0, 4000),
        normalizedNameKey: typeof item.normalizedNameKey === 'string'
          ? item.normalizedNameKey.slice(0, 160)
          : normalizeLibraryNameKey((primary || attachments[0]).displayName),
        primaryAttachment: primary || attachments[0],
        attachments: attachments.length ? attachments : [primary],
        versions: Array.isArray(item.versions)
          ? item.versions.map((v) => {
              const sv = sanitizeVersionEntry(v);
              return sv ? { ...sv, summary: stripPaths(sv.summary || '').slice(0, 240) } : null;
            }).filter(Boolean).slice(0, MAX_VERSIONS_PER_ITEM)
          : [],
        sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Number(item.sizeBytes) : 0,
        autoOfflineRecommended: Number(item.sizeBytes || 0) <= AUTO_OFFLINE_MAX_BYTES,
        projectTag: typeof item.projectTag === 'string' && item.projectTag.trim()
          ? stripPaths(item.projectTag.trim()).slice(0, 60)
          : UNCLASSIFIED_PROJECT,
        projectLocked: item.projectLocked === true,
        projectConfidence: Number.isFinite(Number(item.projectConfidence)) ? Number(item.projectConfidence) : 0,
        tags: Array.isArray(item.tags)
          ? item.tags.map((t) => stripPaths(String(t || '')).trim().slice(0, 24)).filter(Boolean).slice(0, 8)
          : [],
        pinned: item.pinned === true,
        sourceMessageId: typeof item.sourceMessageId === 'string' ? item.sourceMessageId.slice(0, 100) : null,
        sourceTitle: typeof item.sourceTitle === 'string' ? stripPaths(item.sourceTitle).slice(0, 120) : null,
        sourceText: typeof item.sourceText === 'string' ? stripPaths(item.sourceText).slice(0, 400) : null,
        savedAt: typeof item.savedAt === 'string' && item.savedAt ? item.savedAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : new Date().toISOString(),
      });
    }
    return {
      version: 1,
      lastOrganizedAt: this.data.lastOrganizedAt || null,
      items,
      removedItems: sanitizeTombstoneMap(this.data.removedItems),
    };
  }

  mergePortableLibrary(portable = {}, { isProtectedItem = () => false, stripPaths = (s) => String(s ?? '') } = {}) {
    if (!portable || typeof portable !== 'object') {
      return { ok: false, changed: false, mergedItems: 0, appliedTombstones: 0 };
    }
    this.data.removedItems ??= {};
    let changed = false;
    let mergedItems = 0;
    let appliedTombstones = 0;

    // 1. Apply explicit delete tombstones first so deleted items never resurrect
    const incomingTombstones = sanitizeTombstoneMap(portable.removedItems);
    for (const [remId, remIso] of Object.entries(incomingTombstones)) {
      const remMs = Date.parse(remIso) || 0;
      const prevTombMs = Date.parse(this.data.removedItems[remId] || '') || 0;
      if (remMs > prevTombMs) {
        this.data.removedItems[remId] = remIso;
        changed = true;
      }
      const existingIdx = this.data.items.findIndex((item) => item.id === remId);
      if (existingIdx >= 0) {
        const existingItem = this.data.items[existingIdx];
        const existingMs = Date.parse(existingItem.updatedAt || existingItem.savedAt || '') || 0;
        if (remMs >= existingMs) {
          this.data.items.splice(existingIdx, 1);
          appliedTombstones += 1;
          changed = true;
        }
      }
    }

    // 2. Upsert incoming non-protected library items preserving exact IDs and attachment previewUrls
    const incomingItems = Array.isArray(portable.items) ? portable.items : [];
    for (const raw of incomingItems) {
      if (!raw || typeof raw !== 'object' || isProtectedItem(raw)) continue;
      const cleanId = String(raw.id || '').trim().slice(0, 100);
      if (!cleanId || !/^lib-[A-Za-z0-9_-]{4,80}$/.test(cleanId)) continue;
      const primary = sanitizeAttachmentObject(raw.primaryAttachment);
      const attachments = Array.isArray(raw.attachments)
        ? raw.attachments.map(sanitizeAttachmentObject).filter(Boolean).slice(0, MAX_GALLERY_ATTACHMENTS)
        : (primary ? [primary] : []);
      if (!primary && attachments.length === 0) continue;
      const resolvedPrimary = primary || attachments[0];
      const resolvedAttachments = attachments.length ? attachments : [resolvedPrimary];

      const savedAt = typeof raw.savedAt === 'string' && Number.isFinite(Date.parse(raw.savedAt))
        ? new Date(raw.savedAt).toISOString()
        : new Date().toISOString();
      const updatedAt = typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt))
        ? new Date(raw.updatedAt).toISOString()
        : savedAt;
      const incomingMs = Date.parse(updatedAt) || 0;

      const tombIso = this.data.removedItems[cleanId];
      if (tombIso) {
        const tombMs = Date.parse(tombIso) || 0;
        if (tombMs >= incomingMs) {
          // Tombstone is newer or equal — skip so deleted item does not resurrect!
          continue;
        }
        delete this.data.removedItems[cleanId];
        changed = true;
      }

      const kind = String(raw.kind || (resolvedAttachments.length > 1 ? 'gallery' : resolvedPrimary.kind) || 'file').toLowerCase();
      const totalBytes = Number.isFinite(Number(raw.sizeBytes)) && Number(raw.sizeBytes) > 0
        ? Number(raw.sizeBytes)
        : resolvedAttachments.reduce((acc, a) => acc + (Number(a.sizeBytes) || 0), 0);
      const cleanVersions = Array.isArray(raw.versions)
        ? raw.versions.map((v) => {
            const sv = sanitizeVersionEntry(v);
            return sv ? { ...sv, summary: stripPaths(sv.summary || '').slice(0, 240) } : null;
          }).filter(Boolean).slice(0, MAX_VERSIONS_PER_ITEM)
        : [];
      const normalizedItem = {
        id: cleanId,
        ...preparationMetadata(raw),
        kind,
        title: stripPaths(raw.title || resolvedPrimary.displayName || '已收藏资料').trim().slice(0, 120) || '已收藏资料',
        summary: stripPaths(raw.summary || '').trim().slice(0, 240),
        searchText: stripPaths(raw.searchText || '').trim().slice(0, 4000),
        normalizedNameKey: typeof raw.normalizedNameKey === 'string'
          ? raw.normalizedNameKey.slice(0, 160)
          : (kind === 'gallery' ? '' : normalizeLibraryNameKey(resolvedPrimary.displayName)),
        primaryAttachment: resolvedPrimary,
        attachments: resolvedAttachments,
        versions: cleanVersions,
        sizeBytes: totalBytes,
        autoOfflineRecommended: totalBytes <= AUTO_OFFLINE_MAX_BYTES,
        projectTag: typeof raw.projectTag === 'string' && raw.projectTag.trim()
          ? stripPaths(raw.projectTag.trim()).slice(0, 60)
          : UNCLASSIFIED_PROJECT,
        projectLocked: raw.projectLocked === true,
        projectConfidence: Number.isFinite(Number(raw.projectConfidence)) ? Number(raw.projectConfidence) : 0,
        tags: Array.isArray(raw.tags) && raw.tags.length
          ? raw.tags.map((t) => stripPaths(String(t || '')).trim().slice(0, 24)).filter(Boolean).slice(0, 8)
          : defaultKindTags(kind),
        pinned: raw.pinned === true,
        sourceMessageId: typeof raw.sourceMessageId === 'string' && raw.sourceMessageId.trim()
          ? raw.sourceMessageId.trim().slice(0, 100)
          : null,
        sourceTitle: typeof raw.sourceTitle === 'string' && raw.sourceTitle.trim()
          ? stripPaths(raw.sourceTitle.trim()).slice(0, 120)
          : null,
        sourceText: typeof raw.sourceText === 'string' && raw.sourceText.trim()
          ? stripPaths(raw.sourceText.trim()).slice(0, 400)
          : null,
        savedAt,
        updatedAt,
      };

      const galleryKey = kind === 'gallery'
        ? resolvedAttachments.map((a) => a.previewUrl).sort().join('|')
        : null;
      const existingIdx = this.data.items.findIndex((item) => {
        if (item.id === cleanId) return true;
        if (kind === 'gallery' && item.kind === 'gallery') {
          return (item.attachments || []).map((a) => a.previewUrl).sort().join('|') === galleryKey;
        }
        if (kind !== 'gallery' && item.kind !== 'gallery') {
          return item.primaryAttachment?.previewUrl === resolvedPrimary.previewUrl;
        }
        return false;
      });

      if (existingIdx < 0) {
        this.data.items.push(normalizedItem);
        mergedItems += 1;
        changed = true;
      } else {
        const existing = this.data.items[existingIdx];
        const existingMs = Date.parse(existing.updatedAt || existing.savedAt || '') || 0;
        if (incomingMs > existingMs || (incomingMs === existingMs && existing.id === cleanId)) {
          // Merge version stack losslessly across nodes
          const mergedVersionMap = new Map();
          for (const v of [...cleanVersions, ...(existing.versions || [])]) {
            if (v?.attachment?.previewUrl && v.attachment.previewUrl !== normalizedItem.primaryAttachment.previewUrl) {
              if (!mergedVersionMap.has(v.attachment.previewUrl)) {
                mergedVersionMap.set(v.attachment.previewUrl, v);
              }
            }
          }
          const nextItem = {
            ...existing,
            ...normalizedItem,
            id: existing.id === cleanId ? cleanId : (incomingMs > existingMs ? cleanId : existing.id),
            searchText: normalizedItem.searchText || existing.searchText || '',
            versions: [...mergedVersionMap.values()].slice(0, MAX_VERSIONS_PER_ITEM),
          };
          if (JSON.stringify(existing) !== JSON.stringify(nextItem)) {
            this.data.items[existingIdx] = nextItem;
            mergedItems += 1;
            changed = true;
          }
        }
      }
    }

    if (typeof portable.lastOrganizedAt === 'string' && Number.isFinite(Date.parse(portable.lastOrganizedAt))) {
      const incOrgMs = Date.parse(portable.lastOrganizedAt);
      const curOrgMs = Date.parse(this.data.lastOrganizedAt || '') || 0;
      if (incOrgMs > curOrgMs) {
        this.data.lastOrganizedAt = new Date(incOrgMs).toISOString();
        changed = true;
      }
    }

    if (changed) {
      this.data.items.sort(
        (a, b) => ((Date.parse(b.updatedAt || b.savedAt || '') || 0) - (Date.parse(a.updatedAt || a.savedAt || '') || 0)),
      );
      this.#save();
    }
    return { ok: true, changed, mergedItems, appliedTombstones };
  }

  organizeAll({
    workspaces = [],
    wikiPages = [],
    dossiers = [],
    scheduleItems = [],
    now = new Date(),
  } = {}) {
    const context = { workspaces, wikiPages, dossiers, scheduleItems };
    const nowIso = new Date(now).toISOString();
    const nowMs = new Date(now).getTime();
    let updatedCount = 0;

    for (const item of this.data.items) {
      let itemChanged = false;
      if (!item.searchText || !item.summary) {
        const fileName = path.basename(item.primaryAttachment?.previewUrl || '');
        const resolved = fileName ? resolveAttachmentForStreaming(this.stateDir, fileName) : null;
        if (resolved?.absPath) {
          const extracted = extractTextExcerptFromFile(resolved.absPath, resolved.kind, resolved.mimeType);
          if (extracted.summary && !item.summary) {
            item.summary = extracted.summary;
            itemChanged = true;
          }
          if (extracted.searchText && !item.searchText) {
            item.searchText = `${item.title} ${extracted.searchText}`.trim().slice(0, 4000);
            itemChanged = true;
          }
        }
      }

      if (!item.projectLocked) {
        const classified = classifyItemProject(item, context);
        if (classified.projectTag !== item.projectTag || classified.projectConfidence !== item.projectConfidence) {
          item.projectTag = classified.projectTag;
          item.projectConfidence = classified.projectConfidence;
          itemChanged = true;
        }
      }

      const relevance = computeRelevance(item, context, nowMs);
      if (relevance.relevanceScore !== item.relevanceScore || relevance.relevanceReason !== item.relevanceReason) {
        item.relevanceScore = relevance.relevanceScore;
        item.relevanceReason = relevance.relevanceReason;
      }

      if (itemChanged) updatedCount += 1;
    }

    this.data.lastOrganizedAt = nowIso;
    this.#save();
    const listed = this.listPublic({ context, now });
    return {
      ok: true,
      organizedCount: this.data.items.length,
      updatedCount,
      lastOrganizedAt: nowIso,
      totalCount: listed.totalCount,
      collections: listed.collections,
    };
  }
}
