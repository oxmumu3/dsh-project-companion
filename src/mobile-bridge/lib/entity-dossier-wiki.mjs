/**
 * Lightweight local Entity Dossier Wiki for DSH.dot (zero PostgreSQL, zero Docker).
 *
 * Stores typed entity pages (`project`, `contact`, `client`, `topic`, `session`)
 * as deterministic JSON-frontmatter Markdown files under `<stateDir>/entity-wiki/`.
 *
 * Anti-corruption invariants:
 * 1. Summary updates MUST either declare `{ keep: true }` or `{ text, reason, removedRefs? }`.
 *    Every `[[ref:<id>]]` citation present in the prior summary must survive in the updated
 *    summary or newly written list entries unless explicitly listed in `removedRefs` with `reason`.
 * 2. Tracked lists (`facts`, `openItems`, `decisions`) bind each entry to a permanent
 *    monotonic ID (`i1`, `i2`, ...). Entries omitted from an update payload stay verbatim.
 *    Entries may only be added (`{ text }`), edited (`{ id, text }`), retracted
 *    (`{ id, retracted }`), or merged (`{ merge: [id1, id2], text }`).
 * 3. `Change Log` is always generated deterministically by code from structural diffs,
 *    never free-written by a model, and capped to the newest 20 entries.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rankHybridLexical } from './hybrid-search.mjs';
import { isValidCalendarDate, normalizeCalendarDate, sliceUnicodeSafe } from './text-hygiene.mjs';

export const ENTITY_TYPES = Object.freeze(['project', 'contact', 'client', 'topic', 'session']);
export const TRACKED_LIST_KEYS = Object.freeze(['facts', 'openItems', 'decisions']);
export const HASH_PREFIX_CHARS = 16;

export const MAX_LIST_ITEMS = 20;
const MAX_SUMMARY_CHARS = 3000;
const MAX_ITEM_CHARS = 500;
const MAX_CHANGELOG_LINES = 20;
const REF_MARKER_RE = /\[\[ref:([A-Za-z0-9_.:/-]{1,80})\]\]/gu;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const ITEM_ID_RE = /^i[1-9]\d*$/u;
const HEX_HASH_RE = /^[a-f0-9]+$/u;

export function computeContentHash(raw) {
  return createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex');
}

export function hashPrefix(hash) {
  return String(hash ?? '').slice(0, HASH_PREFIX_CHARS);
}

export function hashMatches(actual, expected) {
  const clean = String(expected ?? '').trim().toLowerCase();
  if (clean.length < HASH_PREFIX_CHARS || clean.length > 64 || !HEX_HASH_RE.test(clean)) {
    throw new EntityWikiValidationError(
      'INVALID_EXPECTED_HASH',
      `expectedHash 必须为完整 64 位或其前 ${HASH_PREFIX_CHARS}+ 位小写十六进制哈希`,
    );
  }
  return String(actual ?? '').toLowerCase().startsWith(clean);
}

function normalizeTriggers(triggers) {
  if (!Array.isArray(triggers)) return [];
  return [...new Set(triggers.map((item) => squash(item)).filter((item) => item.length >= 2 && item.length <= 60))].slice(0, 12);
}

function runIsolatedGit(rootDir, args, { timeout = 3000 } = {}) {
  const gitDir = path.join(rootDir, '.git');
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  return execFileSync(
    'git',
    [
      '--no-pager',
      `--git-dir=${gitDir}`,
      `--work-tree=${rootDir}`,
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.splitIndex=false',
      '-c', 'core.sparseCheckout=false',
      '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false',
      ...args,
    ],
    {
      cwd: rootDir,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...cleanEnv,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Dot Wiki',
        GIT_AUTHOR_EMAIL: 'dot-wiki@local',
        GIT_COMMITTER_NAME: 'Dot Wiki',
        GIT_COMMITTER_EMAIL: 'dot-wiki@local',
      },
    },
  ).trimEnd();
}

function commitWikiCheckpoint(rootDir, { message, relPaths = [] } = {}) {
  if (process.env.DOT_WIKI_NO_GIT === '1') return { committed: false, reason: 'disabled' };
  try {
    const gitDir = path.join(rootDir, '.git');
    if (!fs.existsSync(gitDir)) {
      fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      runIsolatedGit(rootDir, ['init', '-q']);
    }
    if (relPaths.length > 0) {
      runIsolatedGit(rootDir, ['add', '-A', '--', ...relPaths]);
    } else {
      runIsolatedGit(rootDir, ['add', '-A']);
    }
    const status = runIsolatedGit(rootDir, ['status', '--porcelain']);
    if (!status) return { committed: false, reason: 'unchanged' };
    runIsolatedGit(rootDir, ['commit', '-q', '-m', String(message || 'wiki checkpoint').slice(0, 140)]);
    const sha = runIsolatedGit(rootDir, ['rev-parse', '--short=12', 'HEAD']);
    return { committed: true, sha };
  } catch (err) {
    return { committed: false, reason: String(err?.code || err?.message || 'git_unavailable').slice(0, 120) };
  }
}

export class EntityWikiValidationError extends Error {
  constructor(code, message, issues = []) {
    super(message);
    this.name = 'EntityWikiValidationError';
    this.code = code;
    this.issues = issues;
  }
}

function squash(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

function extractRefs(text) {
  const refs = [];
  for (const match of String(text ?? '').matchAll(REF_MARKER_RE)) {
    refs.push(match[1]);
  }
  return refs;
}

function normalizeSlug(raw) {
  const clean = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '');
  if (!clean || !SLUG_RE.test(clean)) {
    throw new EntityWikiValidationError(
      'INVALID_SLUG',
      '实体 slug 必须为 1–64 位小写字母、数字、连字符或下划线',
      [{ path: 'slug', code: 'INVALID_SLUG', message: `invalid slug: ${raw}` }],
    );
  }
  return clean;
}

function validateType(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!ENTITY_TYPES.includes(clean)) {
    throw new EntityWikiValidationError(
      'INVALID_ENTITY_TYPE',
      `实体类型必须为 ${ENTITY_TYPES.join(' / ')}`,
      [{ path: 'type', code: 'INVALID_ENTITY_TYPE', message: `invalid type: ${raw}` }],
    );
  }
  return clean;
}

function normalizeAliases(aliases) {
  if (!Array.isArray(aliases)) return [];
  return [...new Set(aliases.map((item) => squash(item)).filter((item) => item.length > 0 && item.length <= 80))].slice(0, 20);
}

function normalizeRelations(relations) {
  if (!Array.isArray(relations)) return [];
  const valid = [];
  const seen = new Set();
  for (const rel of relations) {
    const target = typeof rel === 'string' ? rel.trim() : '';
    const [type, slug] = target.split('/');
    if (!type || !slug || !ENTITY_TYPES.includes(type) || !SLUG_RE.test(slug)) continue;
    const key = `${type}/${slug}`;
    if (!seen.has(key)) {
      seen.add(key);
      valid.push(key);
    }
  }
  return valid.slice(0, 40);
}

function normalizeSources(sources) {
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) return {};
  const out = {};
  for (const [id, label] of Object.entries(sources)) {
    if (!/^[A-Za-z0-9_.:/-]{1,80}$/u.test(id)) continue;
    const clean = squash(label);
    if (clean) out[id] = sliceUnicodeSafe(clean, 240);
  }
  return out;
}

function parseMarkdownPage(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(String(raw ?? ''));
  if (!match) return null;
  let meta;
  try {
    meta = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object') return null;

  const body = match[2];
  const sectionMap = {};
  const headings = [...body.matchAll(/^##\s+(.+?)\s*$/gmu)];
  for (let i = 0; i < headings.length; i += 1) {
    const h = headings[i];
    sectionMap[h[1]] = body.slice(h.index + h[0].length, headings[i + 1]?.index ?? body.length).trim();
  }

  const readItems = (heading, ids = []) => {
    const text = sectionMap[heading] ?? '';
    if (!text || text === 'None observed.') return [];
    const lines = text.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2).trim());
    return lines.map((line, index) => ({
      id: ids[index] ?? `i${index + 1}`,
      text: line,
    }));
  };

  const changeLog = (sectionMap['Change Log'] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '));

  const contentHash = computeContentHash(raw);
  return {
    type: meta.type,
    slug: meta.slug,
    key: `${meta.type}/${meta.slug}`,
    title: meta.title,
    aliases: Array.isArray(meta.aliases) ? meta.aliases : [],
    triggers: Array.isArray(meta.triggers) ? meta.triggers : [],
    relations: Array.isArray(meta.relations) ? meta.relations : [],
    date: meta.date ?? null,
    sources: meta.sources && typeof meta.sources === 'object' ? meta.sources : {},
    ...(meta.localSync?.hashes && typeof meta.localSync.hashes === 'object' ? { localSync: {
      hashes: meta.localSync.hashes,
      suppressed: Array.isArray(meta.localSync.suppressed) ? meta.localSync.suppressed : [],
      ...(Number.isFinite(meta.localSync.sourceAt) ? { sourceAt: meta.localSync.sourceAt } : {}),
    } } : {}),
    summary: sectionMap.Summary ?? '',
    facts: readItems('Facts', meta.itemIds?.facts),
    openItems: readItems('Open Items', meta.itemIds?.openItems),
    decisions: readItems('Decisions', meta.itemIds?.decisions),
    changeLog,
    updatedAt: meta.updatedAt ?? null,
    nextId: Number.isInteger(meta.nextId) && meta.nextId > 0 ? meta.nextId : 1,
    contentHash,
    hashPrefix: hashPrefix(contentHash),
  };
}

function stripCitationsForReading(raw) {
  return String(raw ?? '')
    .replace(REF_MARKER_RE, '')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim();
}

function sortTrackedItemsNewestFirst(items) {
  return [...items].reverse().sort((a, b) => {
    const numA = Number(String(a?.id || '').replace(/^i/u, '')) || 0;
    const numB = Number(String(b?.id || '').replace(/^i/u, '')) || 0;
    return numB - numA;
  });
}

/**
 * Renders a quiet, human-readable Markdown view of an Entity Wiki page without
 * mutating the lossless on-disk file: strips inline `[[ref:...]]` markers, omits
 * empty sections, hides `Change Log` by default, and caps list sections to the
 * newest entries with a quiet overflow note.
 */
export function renderWikiReadingMarkdown(
  page,
  { maxOpenItems = 5, maxDecisions = 5, maxFacts = 12, includeChangeLog = false } = {},
) {
  if (!page || typeof page !== 'object') return '';
  const title = stripCitationsForReading(page.title || page.slug || page.key || '实体档案');
  const lines = [`# ${title}`];

  const cleanSummary = stripCitationsForReading(page.summary);
  if (cleanSummary && cleanSummary !== 'None observed.') {
    lines.push('', '## 当前脉络', '', cleanSummary);
  }

  const pushTrackedSection = (heading, rawItems, limit) => {
    const items = (Array.isArray(rawItems) ? rawItems : [])
      .map((item) => ({ ...item, cleanText: stripCitationsForReading(item?.text) }))
      .filter((item) => Boolean(item.cleanText));
    if (items.length === 0) return;
    const cap = Math.max(1, Number(limit) || 5);
    const ordered = sortTrackedItemsNewestFirst(items);
    const visible = ordered.slice(0, cap);
    lines.push('', `## ${heading}`, '');
    for (const item of visible) {
      lines.push(`- ${item.cleanText}`);
    }
    const hiddenCount = ordered.length - visible.length;
    if (hiddenCount > 0) {
      lines.push('', `> 其余 ${hiddenCount} 条已收录于完整实体档案，可在对话中追问全部明细。`);
    }
  };

  pushTrackedSection('待决与推进中', page.openItems, maxOpenItems);
  pushTrackedSection('已定决策', page.decisions, maxDecisions);
  pushTrackedSection('关键事实', page.facts, maxFacts);

  if (includeChangeLog && Array.isArray(page.changeLog) && page.changeLog.length > 0) {
    lines.push('', '## 变更记录', '');
    for (const entry of page.changeLog.slice(0, 20)) {
      const cleanEntry = stripCitationsForReading(String(entry || '').replace(/^-\s*/, ''));
      if (cleanEntry) lines.push(`- ${cleanEntry}`);
    }
  }

  return lines.join('\n').trim();
}

function renderMarkdownPage(page) {
  const frontmatter = {
    version: 1,
    type: page.type,
    slug: page.slug,
    title: page.title,
    aliases: page.aliases,
    ...(Array.isArray(page.triggers) && page.triggers.length > 0 ? { triggers: page.triggers } : {}),
    relations: page.relations,
    ...(page.date ? { date: page.date } : {}),
    sources: page.sources,
    ...(page.localSync ? { localSync: page.localSync } : {}),
    itemIds: {
      facts: page.facts.map((item) => item.id),
      openItems: page.openItems.map((item) => item.id),
      decisions: page.decisions.map((item) => item.id),
    },
    nextId: page.nextId,
    updatedAt: page.updatedAt,
  };

  const renderList = (items) => (items.length > 0 ? items.map((item) => `- ${item.text}`).join('\n') : 'None observed.');
  const changeLogText = page.changeLog.length > 0 ? page.changeLog.join('\n') : '- Initialized.';

  return [
    '---',
    JSON.stringify(frontmatter, null, 2),
    '---',
    '',
    `# ${page.title}`,
    '',
    '## Summary',
    '',
    page.summary || 'None observed.',
    '',
    '## Facts',
    '',
    renderList(page.facts),
    '',
    '## Open Items',
    '',
    renderList(page.openItems),
    '',
    '## Decisions',
    '',
    renderList(page.decisions),
    '',
    '## Change Log',
    '',
    changeLogText,
    '',
  ].join('\n');
}

function reconcileTrackedList(listKey, priorItems, operations, nextIdRef, changes, writtenRefs) {
  if (operations === undefined) {
    return priorItems.map((item) => ({ ...item }));
  }
  if (!Array.isArray(operations)) {
    throw new EntityWikiValidationError('INVALID_LIST_OPS', `${listKey} 必须是操作数组`);
  }

  const knownIds = new Set(priorItems.map((item) => item.id));
  const claimed = new Map();
  const added = [];
  const mergedTarget = new Map();

  const validateItemText = (rawText) => {
    const clean = squash(rawText);
    if (!clean) {
      throw new EntityWikiValidationError('EMPTY_ITEM', `${listKey} 条目文本不能为空`);
    }
    if (clean.length > MAX_ITEM_CHARS) {
      throw new EntityWikiValidationError('ITEM_TOO_LONG', `${listKey} 单条内容不能超过 ${MAX_ITEM_CHARS} 字符`);
    }
    return clean;
  };

  const claimId = (id, op) => {
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id) || !knownIds.has(id) || claimed.has(id)) {
      throw new EntityWikiValidationError(
        'UNKNOWN_OR_DUPLICATE_ITEM_ID',
        `${listKey} 中的条目 ID ${String(id)} 不存在或被重复操作；新增条目请省略 id`,
      );
    }
    claimed.set(id, op);
  };

  for (const op of operations) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      throw new EntityWikiValidationError('INVALID_ITEM_OP', `${listKey} 中存在无效操作对象`);
    }
    if (Array.isArray(op.merge)) {
      if (op.merge.length < 2) {
        throw new EntityWikiValidationError('INVALID_MERGE', `${listKey} merge 至少需要 2 个条目 ID`);
      }
      const uniqueMerge = [...new Set(op.merge)];
      if (uniqueMerge.length !== op.merge.length) {
        throw new EntityWikiValidationError('DUPLICATE_MERGE_ID', `${listKey} merge 包含重复条目 ID`);
      }
      uniqueMerge.forEach((id) => claimId(id, op));
      const mergedItem = { id: `i${nextIdRef.value++}`, text: validateItemText(op.text) };
      mergedTarget.set(uniqueMerge[0], mergedItem);
      extractRefs(mergedItem.text).forEach((ref) => writtenRefs.add(ref));
      changes.push(`Merged ${uniqueMerge.join(', ')} in ${listKey} -> ${mergedItem.id}`);
    } else if (op.id === undefined) {
      const addedItem = { id: `i${nextIdRef.value++}`, text: validateItemText(op.text) };
      added.push(addedItem);
      extractRefs(addedItem.text).forEach((ref) => writtenRefs.add(ref));
    } else if (typeof op.retracted === 'string') {
      const reason = squash(op.retracted);
      if (!reason) {
        throw new EntityWikiValidationError('MISSING_RETRACT_REASON', `${listKey} 撤回条目 ${op.id} 必须说明原因`);
      }
      claimId(op.id, { ...op, retracted: reason });
    } else if (typeof op.text === 'string') {
      claimId(op.id, { id: op.id, text: validateItemText(op.text) });
    } else {
      throw new EntityWikiValidationError('INVALID_ITEM_OP', `${listKey} 条目 ${op.id} 缺少 text 或 retracted`);
    }
  }

  const nextItems = [];
  for (const item of priorItems) {
    const op = claimed.get(item.id);
    if (!op) {
      // Untouched entries survive verbatim.
      nextItems.push(item);
    } else if (Array.isArray(op.merge)) {
      if (mergedTarget.has(item.id)) nextItems.push(mergedTarget.get(item.id));
    } else if (typeof op.retracted === 'string') {
      changes.push(`Retracted ${item.id} from ${listKey}: ${item.text.slice(0, 80)} (${op.retracted})`);
    } else {
      if (squash(item.text) !== squash(op.text)) {
        changes.push(`Updated ${item.id} in ${listKey}`);
      }
      extractRefs(op.text).forEach((ref) => writtenRefs.add(ref));
      nextItems.push({ id: item.id, text: op.text });
    }
  }

  nextItems.push(...added);
  if (added.length > 0) {
    changes.push(`Added ${added.length} item(s) to ${listKey}`);
  }

  if (nextItems.length > MAX_LIST_ITEMS) {
    throw new EntityWikiValidationError(
      'LIST_LIMIT_EXCEEDED',
      `${listKey} 条目数达到 ${nextItems.length}，超过上限 ${MAX_LIST_ITEMS}；请用 { merge: [最老ID...], text: "合并摘要" } 归并旧条目而非直接删除`,
    );
  }

  return nextItems;
}

export class EntityDossierWiki {
  constructor(rootDir) {
    this.rootDir = path.resolve(rootDir);
  }

  #pagePath(type, slug) {
    return path.join(this.rootDir, `${type}s`, `${slug}.md`);
  }

  readPage(keyOrType, maybeSlug) {
    let type = keyOrType;
    let slug = maybeSlug;
    if (maybeSlug === undefined && typeof keyOrType === 'string' && keyOrType.includes('/')) {
      [type, slug] = keyOrType.split('/');
    }
    const cleanType = validateType(type);
    const cleanSlug = normalizeSlug(slug);
    const filePath = this.#pagePath(cleanType, cleanSlug);
    if (!fs.existsSync(filePath)) return null;
    return parseMarkdownPage(fs.readFileSync(filePath, 'utf8'));
  }

  listPages({ type = null } = {}) {
    const types = type ? [validateType(type)] : [...ENTITY_TYPES];
    const pages = [];
    for (const kind of types) {
      const dir = path.join(this.rootDir, `${kind}s`);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.md')) continue;
        const parsed = parseMarkdownPage(fs.readFileSync(path.join(dir, entry), 'utf8'));
        if (parsed) pages.push(parsed);
      }
    }
    pages.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return pages;
  }

  /**
   * Deterministic JSON -> Markdown upsert with citation conservation, ID-locked lists,
   * optional 16-char SHA-256 hash write fence (`expectedHash`), and silent local Git checkpoint.
   */
  upsertPage(payload = {}, { now = new Date(), gitCheckpoint = true, localSync = null } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new EntityWikiValidationError('INVALID_PAYLOAD', '实体档案提交必须为 JSON 对象');
    }
    const type = validateType(payload.type);
    const slug = normalizeSlug(payload.slug);
    const prior = this.readPage(type, slug);

    // 0. Optimistic concurrency write fence (16+ hex prefix or full SHA-256).
    if (payload.expectedHash !== undefined && payload.expectedHash !== null) {
      if (!prior) {
        if (String(payload.expectedHash).trim().toLowerCase() !== 'new') {
          throw new EntityWikiValidationError(
            'HASH_MISMATCH',
            `目标档案 ${type}/${slug} 尚不存在，expectedHash 不匹配`,
          );
        }
      } else if (!hashMatches(prior.contentHash, payload.expectedHash)) {
        throw new EntityWikiValidationError(
          'HASH_MISMATCH',
          `实体档案 ${type}/${slug} 已被并发更新（当前 hash 前缀 ${prior.hashPrefix}），请重新读取后再提交`,
        );
      }
    }

    const title = squash(payload.title ?? prior?.title);
    if (!title || title.length > 140) {
      throw new EntityWikiValidationError('INVALID_TITLE', '实体标题不能为空且不超过 140 字');
    }

    const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
    const dayStr = nowIso.slice(0, 10);
    const changes = [];
    const writtenRefs = new Set();

    // 1. Reconcile Summary with strict citation conservation.
    let nextSummary;
    let summaryKept = false;
    const removedRefs = new Set();
    const summaryInput = payload.summary;
    if (summaryInput === undefined) {
      if (!prior) {
        throw new EntityWikiValidationError('MISSING_SUMMARY', '新建实体页必须提供 summary: { text, reason }');
      }
      nextSummary = prior.summary;
      summaryKept = true;
    } else if (summaryInput && typeof summaryInput === 'object' && summaryInput.keep === true) {
      if (!prior) {
        throw new EntityWikiValidationError('NO_PRIOR_SUMMARY', '新建实体页不能使用 summary.keep=true');
      }
      nextSummary = prior.summary;
      summaryKept = true;
    } else if (summaryInput && typeof summaryInput === 'object' && typeof summaryInput.text === 'string') {
      const cleanText = summaryInput.text.trim();
      const reason = squash(summaryInput.reason);
      if (!cleanText) {
        throw new EntityWikiValidationError('EMPTY_SUMMARY', 'summary.text 不能为空');
      }
      if (cleanText.length > MAX_SUMMARY_CHARS) {
        throw new EntityWikiValidationError('SUMMARY_TOO_LONG', `summary.text 超过 ${MAX_SUMMARY_CHARS} 字符上限`);
      }
      if (!reason) {
        throw new EntityWikiValidationError('MISSING_SUMMARY_REASON', '改写 summary 必须填写 reason');
      }
      if (Array.isArray(summaryInput.removedRefs)) {
        summaryInput.removedRefs.forEach((ref) => {
          if (typeof ref === 'string' && ref.trim()) removedRefs.add(ref.trim());
        });
      }
      extractRefs(cleanText).forEach((ref) => writtenRefs.add(ref));
      if (prior && squash(prior.summary) !== squash(cleanText)) {
        changes.push(`Rewrote Summary: ${reason}`);
      }
      nextSummary = cleanText;
    } else {
      throw new EntityWikiValidationError('INVALID_SUMMARY', 'summary 必须为 { keep: true } 或 { text, reason, removedRefs? }');
    }

    // 2. Reconcile ID-locked tracked lists (omitted old items are preserved verbatim).
    const maxPriorId = prior
      ? Math.max(
          prior.nextId - 1,
          ...[...prior.facts, ...prior.openItems, ...prior.decisions].map((item) => Number(item.id.slice(1)) || 0),
        )
      : 0;
    const nextIdRef = { value: maxPriorId + 1 };

    const nextFacts = reconcileTrackedList('facts', prior?.facts ?? [], payload.facts, nextIdRef, changes, writtenRefs);
    const nextOpenItems = reconcileTrackedList('openItems', prior?.openItems ?? [], payload.openItems, nextIdRef, changes, writtenRefs);
    const nextDecisions = reconcileTrackedList('decisions', prior?.decisions ?? [], payload.decisions, nextIdRef, changes, writtenRefs);

    // 3. Enforce citation conservation across summary rewrite.
    if (prior && !summaryKept) {
      const priorRefs = [...new Set(extractRefs(prior.summary))];
      const dropped = priorRefs.filter((ref) => !writtenRefs.has(ref) && !removedRefs.has(ref));
      if (dropped.length > 0) {
        throw new EntityWikiValidationError(
          'LOST_CITATIONS',
          `改写 Summary 丢失了旧引用 ${dropped.join(', ')}；请保留对应事实与 [[ref:...]] 标记，或在 summary.removedRefs 中显式声明并在 reason 说明原因`,
          dropped.map((ref) => ({ path: 'summary', code: 'LOST_CITATIONS', message: `dropped ref ${ref}` })),
        );
      }
    }

    // 4. Validate every cited ref exists in merged sources catalog.
    const mergedSources = {
      ...(prior?.sources ?? {}),
      ...normalizeSources(payload.sources),
    };
    const allTexts = [
      nextSummary,
      ...nextFacts.map((i) => i.text),
      ...nextOpenItems.map((i) => i.text),
      ...nextDecisions.map((i) => i.text),
    ];
    const citedSet = new Set(allTexts.flatMap((t) => extractRefs(t)));
    const unbound = [...citedSet].filter((ref) => !Object.hasOwn(mergedSources, ref));
    if (unbound.length > 0) {
      throw new EntityWikiValidationError(
        'UNBOUND_CITATION',
        `正文中引用了未在 sources 注册的出处：${unbound.join(', ')}`,
        unbound.map((ref) => ({ path: 'sources', code: 'UNBOUND_CITATION', message: `unbound ref ${ref}` })),
      );
    }

    // 5. Merge aliases, triggers, relations, date, and deterministically generate Change Log.
    const nextAliases = payload.aliases !== undefined ? normalizeAliases(payload.aliases) : (prior?.aliases ?? []);
    const nextTriggers = payload.triggers !== undefined ? normalizeTriggers(payload.triggers) : (prior?.triggers ?? []);
    const nextRelations = payload.relations !== undefined ? normalizeRelations(payload.relations) : (prior?.relations ?? []);
    const validPayloadDate = typeof payload.date === 'string' && isValidCalendarDate(payload.date.trim())
      ? payload.date.trim()
      : null;
    const validPriorDate = typeof prior?.date === 'string' && isValidCalendarDate(prior.date.trim())
      ? prior.date.trim()
      : null;
    const nextDate = validPayloadDate ?? validPriorDate ?? (type === 'session' ? dayStr : null);

    const newLogEntries = !prior
      ? [`- ${dayStr} Created ${type}/${slug}.`]
      : changes.map((entry) => `- ${dayStr} ${entry}`);
    const nextChangeLog = [...newLogEntries, ...(prior?.changeLog ?? [])].slice(0, MAX_CHANGELOG_LINES);

    const nextPage = {
      type,
      slug,
      key: `${type}/${slug}`,
      title,
      aliases: nextAliases,
      triggers: nextTriggers,
      relations: nextRelations,
      date: nextDate,
      sources: mergedSources,
      summary: nextSummary,
      facts: nextFacts,
      openItems: nextOpenItems,
      decisions: nextDecisions,
      changeLog: nextChangeLog,
      updatedAt: nowIso,
      nextId: nextIdRef.value,
    };

    // Keep ownership separate from visible markdown. CLI edits, manual retractions
    // and external text edits must not become targets of the next automatic refresh.
    if (localSync || prior?.localSync) {
      const hashes = {};
      const suppressed = new Set(prior?.localSync?.suppressed || []);
      const previous = prior?.localSync?.hashes ?? {};
      const current = new Map([['summary', nextPage.summary], ['title', title]]);
      for (const key of TRACKED_LIST_KEYS) {
        for (const item of nextPage[key]) current.set(item.id, item.text);
      }
      for (const [id, text] of current) {
        const digest = hashPrefix(computeContentHash(text));
        const generated = localSync && (localSync.owned.has(id) ||
          (ITEM_ID_RE.test(id) && Number(id.slice(1)) >= (prior?.nextId ?? 1)));
        if (generated || previous[id] === digest) hashes[id] = digest;
      }
      for (const [id, digest] of Object.entries(previous)) {
        if (!hashes[id] && ITEM_ID_RE.test(id) && (!localSync || current.has(id))) suppressed.add(digest);
      }
      const sourceAt = localSync?.sourceAt ?? prior?.localSync?.sourceAt;
      nextPage.localSync = {
        hashes, suppressed: [...suppressed].slice(-MAX_LIST_ITEMS * TRACKED_LIST_KEYS.length),
        ...(Number.isFinite(sourceAt) ? { sourceAt } : {}),
      };
    }

    const filePath = this.#pagePath(type, slug);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const markdown = renderMarkdownPage(nextPage);
    const contentHash = computeContentHash(markdown);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, markdown, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);

    const relPath = path.relative(this.rootDir, filePath);
    const checkpoint = gitCheckpoint
      ? commitWikiCheckpoint(this.rootDir, {
          message: `${!prior ? 'create' : 'update'} ${type}/${slug}`,
          relPaths: [relPath],
        })
      : { committed: false, reason: 'skipped' };

    return {
      page: { ...nextPage, contentHash, hashPrefix: hashPrefix(contentHash) },
      created: !prior,
      changes: newLogEntries,
      checkpoint,
    };
  }

  /**
   * Derives a chronological entity timeline from dated records, related sessions,
   * change logs, and external handoffs without bloating page prose.
   */
  deriveTimeline(keyOrType, { handoffs = [], limit = 20 } = {}) {
    const page = this.readPage(keyOrType);
    if (!page) return null;
    const entries = [];
    const seen = new Set();
    const pushItem = (date, kind, summary, sourceRef = null) => {
      const cleanDate = normalizeCalendarDate(String(date || ''));
      const cleanSummary = sliceUnicodeSafe(squash(summary), 220);
      if (!cleanDate || !cleanSummary) return;
      const sig = `${cleanDate}|${kind}|${sliceUnicodeSafe(cleanSummary, 80)}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      entries.push({ date: cleanDate, kind, summary: cleanSummary, ...(sourceRef ? { sourceRef } : {}) });
    };

    for (const line of page.changeLog ?? []) {
      const m = /^-\s+(\d{4}-\d{2}-\d{2}):?\s+(.+)$/u.exec(line);
      if (m) pushItem(m[1], 'change', m[2], page.key);
    }

    const allPages = this.listPages();
    const needles = [page.title, page.slug, ...(page.aliases ?? [])]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter((s) => s.length >= 2);
    for (const other of allPages) {
      if (other.key === page.key) continue;
      const linked = (other.relations ?? []).includes(page.key) || (page.relations ?? []).includes(other.key);
      const bodyLower = `${other.title}\n${other.summary}`.toLowerCase();
      const mentioned = other.type === 'session' && needles.some((n) => bodyLower.includes(n));
      if (!linked && !mentioned) continue;
      const dt = other.date || String(other.updatedAt || '').slice(0, 10);
      pushItem(dt, other.type === 'session' ? 'session' : 'relation', `${other.title}：${other.summary.slice(0, 140)}`, other.key);
    }

    for (const h of Array.isArray(handoffs) ? handoffs : []) {
      const hay = `${h?.workspace || ''} ${h?.title || ''} ${h?.summary || ''}`.toLowerCase();
      if (!needles.some((n) => hay.includes(n))) continue;
      const dt = String(h?.ts || '').slice(0, 10);
      pushItem(dt, 'handoff', `[${h.agent || 'agent'}] ${h.title || ''}${h.summary ? ` — ${h.summary}` : ''}`, h.id || null);
    }

    entries.sort((a, b) => b.date.localeCompare(a.date) || a.kind.localeCompare(b.kind));
    return {
      key: page.key,
      title: page.title,
      hashPrefix: page.hashPrefix,
      items: entries.slice(0, Math.max(1, Math.min(limit, 50))),
    };
  }

  /**
   * Lists recent local Git checkpoints for a specific page or the whole wiki.
   */
  history(key = null, { limit = 10 } = {}) {
    if (!fs.existsSync(path.join(this.rootDir, '.git'))) return [];
    try {
      const max = Math.max(1, Math.min(Number(limit) || 10, 50));
      const args = ['log', `-n${max}`, '--format=%H%x09%aI%x09%s'];
      if (key) {
        const [rawType, rawSlug] = String(key).split('/');
        const rel = path.relative(this.rootDir, this.#pagePath(validateType(rawType), normalizeSlug(rawSlug)));
        args.push('--', rel);
      }
      const out = runIsolatedGit(this.rootDir, args);
      if (!out) return [];
      return out.split('\n').filter(Boolean).map((line) => {
        const [commit, at, subject] = line.split('\t');
        return { commit: commit.slice(0, 12), at, subject };
      });
    } catch {
      return [];
    }
  }

  /**
   * Anti-entropy metabolism: moves dormant `session/*` pages untouched for `maxIdleDays`
   * (with 0 open items and not pinned in `keepKeys`) into an undoable `_archive/sessions/` folder.
   */
  archiveDormantPages({ maxIdleDays = 30, now = new Date(), keepKeys = [], gitCheckpoint = true } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now) || Date.now();
    const cutoffMs = nowMs - Math.max(1, Number(maxIdleDays) || 30) * 86_400_000;
    const pinned = new Set(keepKeys);
    const archived = [];
    const sessionPages = this.listPages({ type: 'session' });
    const archiveDir = path.join(this.rootDir, '_archive', 'sessions');

    for (const page of sessionPages) {
      if (pinned.has(page.key)) continue;
      if (Array.isArray(page.openItems) && page.openItems.length > 0) continue;
      const activityMs = Math.max(
        Date.parse(page.updatedAt || '') || 0,
        page.date ? (Date.parse(`${page.date}T00:00:00Z`) || 0) : 0,
      );
      if (!activityMs || activityMs > cutoffMs) continue;
      const src = this.#pagePath('session', page.slug);
      const dst = path.join(archiveDir, `${page.slug}.md`);
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
      fs.renameSync(src, dst);
      archived.push({ key: page.key, slug: page.slug, title: page.title });
    }

    if (archived.length > 0 && gitCheckpoint) {
      commitWikiCheckpoint(this.rootDir, { message: `archive ${archived.length} dormant session page(s)` });
    }
    return { archivedCount: archived.length, archived };
  }

  restoreArchivedPage(slug, { gitCheckpoint = true } = {}) {
    const cleanSlug = normalizeSlug(slug);
    const archivedPath = path.join(this.rootDir, '_archive', 'sessions', `${cleanSlug}.md`);
    if (!fs.existsSync(archivedPath)) {
      return { ok: false, error: '未找到可恢复的归档会话档案' };
    }
    const targetPath = this.#pagePath('session', cleanSlug);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.renameSync(archivedPath, targetPath);
    if (gitCheckpoint) {
      commitWikiCheckpoint(this.rootDir, { message: `restore session/${cleanSlug}` });
    }
    return { ok: true, page: this.readPage('session', cleanSlug) };
  }

  /**
   * Deterministic anti-bloat diet: deduplicates verbatim/normalized duplicate list items
   * while strictly preserving earliest IDs and all `[[ref:...]]` citations.
   */
  dietPage(keyOrType, { now = new Date(), gitCheckpoint = true } = {}) {
    const page = this.readPage(keyOrType);
    if (!page) return { ok: false, error: '未找到实体档案页' };
    const beforeTotal = page.facts.length + page.openItems.length + page.decisions.length;
    const opsByKey = {};
    let retractedCount = 0;

    for (const listKey of TRACKED_LIST_KEYS) {
      const seen = new Set();
      const ops = [];
      for (const item of page[listKey]) {
        const norm = squash(item.text).toLowerCase();
        if (seen.has(norm)) {
          ops.push({ id: item.id, retracted: 'auto-diet duplicate' });
          retractedCount += 1;
        } else {
          seen.add(norm);
        }
      }
      if (ops.length > 0) opsByKey[listKey] = ops;
    }

    if (retractedCount === 0) {
      return { ok: true, changed: false, removedDuplicates: 0, page };
    }
    const res = this.upsertPage(
      {
        type: page.type,
        slug: page.slug,
        title: page.title,
        expectedHash: page.hashPrefix,
        summary: { keep: true },
        ...opsByKey,
      },
      { now, gitCheckpoint },
    );
    return { ok: true, changed: true, removedDuplicates: retractedCount, beforeTotal, page: res.page };
  }

  /**
   * Searches entity wiki pages using hybrid bilingual BM25 + RRF ranking.
   */
  searchPages({ query, alternates = [], limit = 8, type = null } = {}) {
    const pages = this.listPages({ type });
    if (pages.length === 0) return [];
    const docs = pages.map((page) => ({
      id: page.key,
      title: [page.title, ...page.aliases].join(' '),
      text: [
        page.summary,
        ...page.facts.map((i) => i.text),
        ...page.openItems.map((i) => i.text),
        ...page.decisions.map((i) => i.text),
      ].join('\n'),
      timestampMs: page.date ? Date.parse(`${page.date}T00:00:00Z`) : Date.parse(page.updatedAt || ''),
      value: page,
    }));
    const { matches } = rankHybridLexical(docs, { query, alternates, limit });
    return matches.map((hit) => ({
      key: hit.value.key,
      type: hit.value.type,
      title: hit.value.title,
      date: hit.value.date,
      score: Number(hit.rrfScore.toFixed(4)),
      summary: hit.value.summary.slice(0, 260),
      openItemsCount: hit.value.openItems.length,
      openItems: hit.value.openItems.slice(0, 5),
      relations: hit.value.relations,
    }));
  }
}
