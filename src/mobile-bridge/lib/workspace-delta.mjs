import { createHash } from 'node:crypto';
import { runWorkspaceContext } from './context-linker.mjs';
import { tokenizeBilingual } from './hybrid-search.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revisionOf = (row, text) => hash([row.binding, text]);
const MAX_EXCERPT = 24_000 - 300; // Leave room for the file name and instructions.

// Compare whole lines in ordinary files. Keep only bounded, in-memory hashes.
// A cold start or a large document with no usable index falls back to a preview.
function linesOf(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}
function lineIndex(text) {
  if (text.length > 300_000) return null;
  const lines = linesOf(text);
  // One byte per digest byte instead of two hex characters. Keep the full
  // SHA-256 comparison and the same 512 KiB ceiling for digest payloads.
  return lines.length <= 16_384
    ? lines.map((line) => createHash('sha256').update(line).digest('latin1'))
    : null;
}
function excerpt(text) {
  if (text.length <= MAX_EXCERPT) return text;
  return (
    text.slice(0, 11_500) +
    '\n…中间内容未展开，可能包含变动。判断前须按文件路径分页补查原文…\n' +
    text.slice(-11_500)
  );
}

// Bounded Myers search. Advance only the furthest match on each diagonal,
// so sparse insertions and deletions do not misalign thousands of unchanged
// lines. Cap edit distance to keep dense rewrites linear in the file size.
function sparseEdits(before, after, start, a, b, lines) {
  const limit = 64;
  if (a === start || Math.abs(a - b) > limit) return null;
  let frontier = new Map([[0, { x: start, last: null }]]);
  for (let distance = 1; distance <= limit; distance++) {
    const next = new Map();
    for (const [diagonal, { x, last }] of frontier) {
      const y = x - diagonal;
      for (const remove of [true, false]) {
        if (remove ? x >= a : y >= b) continue;
        let i = remove ? x + 1 : x;
        let j = remove ? y : y + 1;
        const key = i - j;
        const edit = { remove, index: remove ? x : y, last };
        while (i < a && j < b && before[i] === after[j]) {
          i++;
          j++;
        }
        if (i === a && j === b) {
          const result = [];
          for (let item = edit; item; item = item.last) {
            const line = item.index + 1;
            result.push(
              item.remove ? '删除原第 ' + line + ' 行' : line + ' | ' + lines[item.index].replace(/\r?\n$/, ''),
            );
          }
          return result.reverse();
        }
        if (i > (next.get(key)?.x ?? -1)) next.set(key, { x: i, last: edit });
      }
    }
    frontier = next;
  }
  return null;
}

// The ephemeral line index disappears on restart. Reserve any spare cursor
// entries for *coarse* grant-bound page hashes, after all file digests. No
// body, path, reference or per-line hash is written to disk.
const PAGE_LINES = 128;
function pageHashes(row, text) {
  if (text.length <= MAX_EXCERPT || !row.lines || row.lines.length <= PAGE_LINES) return [];
  const pages = [];
  for (let i = 0; i < row.lines.length; i += PAGE_LINES) {
    pages.push(hash([row.binding, row.lines.slice(i, i + PAGE_LINES)]));
  }
  return pages;
}
const pageKey = (key, digest, total, index) => hash(['blocks-v1', key, digest, total, index]);

function restartExcerpt(row, text, key, prior) {
  if (!prior?.[key]) return excerpt(text);
  const changedPages = [];
  const count = row.pages.length;
  for (const [index, digest] of row.pages.entries()) {
    const recorded = prior[pageKey(key, prior[key], count, index)];
    // Legacy, resized, or capped cursor. Never guess which pages were read.
    if (!recorded) return excerpt(text);
    if (recorded !== digest) changedPages.push(index);
  }
  if (!changedPages.length || changedPages.length === count) return excerpt(text);
  const lines = linesOf(text);
  const parts = changedPages.map(i => {
    const start = i * PAGE_LINES;
    return '从第 ' + (start + 1) + ' 行起\n' + lines.slice(start, start + PAGE_LINES).join('');
  });
  return '变化所在区段，含未改动的上下文。必要时按路径补查原文。\n' + excerpt(parts.join('\n'));
}

// Use only an exact shared alphanumeric reference to retrieve context from
// this same authorized file. It cannot create an event or choose a disposition.
function referenceContext(lines, start, end, change) {
  if (!change || change.length > 4000) return '';
  const ids = new Set(tokenizeBilingual(change).filter(t =>
    /^[a-z0-9_]{4,40}$/.test(t) && /[a-z]/.test(t) && /[0-9]/.test(t)
  ).slice(0, 8));
  if (!ids.size) return '';
  const matches = [];
  for (const [index, line] of lines.entries()) {
    if (index >= start - 1 && index <= end) continue;
    if (line.length > 400 || !tokenizeBilingual(line).some(t => ids.has(t))) continue;
    matches.push('第 ' + (index + 1) + ' 行 | ' + line.trim());
    if (matches.length > 2) return ''; // ambiguous or ubiquitous
  }
  return matches.length ? '\n相同编号的背景摘录（未变动，须核对是否相关）\n' + matches.join('\n') : '';
}

function deltaText(row, text, previous, key, prior) {
  const before = previous?.lines;
  const after = row.lines;
  if (!before || !after) return row.relativePath + '\n' + restartExcerpt(row, text, key, prior);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let a = before.length,
    b = after.length;
  while (a > start && b > start && before[a - 1] === after[b - 1]) {
    a--;
    b--;
  }
  const lines = linesOf(text);
  const changed = lines.slice(start, b).join('');
  if (b - start > 3 || changed.length > MAX_EXCERPT) {
    let edits = sparseEdits(before, after, start, a, b, lines);
    if (!edits && before.length === after.length) {
      // Beyond the alignment limit, retain the same-position comparison.
      edits = [];
      for (let i = start; i < b; i++) {
        if (before[i] !== after[i]) edits.push(i + 1 + ' | ' + lines[i].replace(/\r?\n$/, ''));
      }
    }
    const compact = edits?.join('\n');
    if (
      edits &&
      ((edits.length < (b - start) / 2 && compact.length <= MAX_EXCERPT) ||
        (changed.length > MAX_EXCERPT && compact.length < changed.length))
    ) {
      return (
        row.relativePath +
        ' · 变动行（行号 | 当前内容，删除按原行号标注）。缺少背景时按路径补查原文。\n' +
        excerpt(compact)
      );
    }
  }
  const label =
    b === start
      ? '删除原第 ' + (start + 1) + '–' + a + ' 行'
      : '变更为第 ' + (start + 1) + '–' + b + ' 行（原 ' + (a - start) + ' 行）';
  const context = (lines[start - 1] || '') + changed + (lines[b] || '');
  if (context.length > MAX_EXCERPT) {
    // A very long unchanged neighbor must not displace the changed lines.
    return row.relativePath + ' · ' + label + '。相邻行未展开，按路径补查原文。\n' + excerpt(changed);
  }
  const extra = context.length < MAX_EXCERPT - 1000 ? referenceContext(lines, start, b, changed) : '';
  return row.relativePath + ' · ' + label + '，含相邻行。缺少背景时按路径补查原文。\n' + context + extra;
}

// Only supplementary (unchanged) evidence is ranked. Real changes and promised
// follow-ups do not depend on a term match or on this search being available.
function supplement(text, events) {
  const query = new Set(
    events.flatMap((e) => tokenizeBilingual(e.text).slice(0, 120)).filter((term) => term.length > 1),
  );
  if (!query.size) return '';
  let bestScore = 0,
    bestLine = 0,
    best = '';
  for (const [i, line] of linesOf(text).entries()) {
    const matched = new Set(tokenizeBilingual(line).filter((term) => query.has(term)));
    if (matched.size <= bestScore) continue;
    bestScore = matched.size;
    bestLine = i + 1;
    const pos = Math.max(0, line.toLowerCase().indexOf(matched.values().next().value) - 200);
    best = line.slice(pos, pos + 640).trim();
  }
  return best ? '第 ' + bestLine + ' 行背景摘录（未发生变化，可按需搜索原文）\n' + best : '';
}

export function createWorkspaceDeltaReader({ grants, paths, stamp }) {
  // Keep the last successful comparison base, not the last failed attempt.
  // Neither file contents nor the per-line index are written to the ledger.
  let latest = new Map(),
    accepted = new Map(),
    token;
  let observed = [],
    missing = [];
  const current = (row) =>
    grants().find(
      (g) => g.id === row.grant.id && g.root === row.grant.root && g.grantedAt === row.grant.grantedAt,
    );
  async function content(row) {
    const grant = current(row);
    if (!grant) throw Error('workspace grant changed');
    const parts = [];
    let startLine = 1;
    do {
      const result = await runWorkspaceContext(
        {
          operation: 'read_file',
          workspace: grant.id,
          path: row.relativePath,
          startLine,
        },
        { grants: [grant], enabled: true, contextMode: 'full_local' },
      );
      if (!result.ok) throw Error('workspace unavailable');
      parts.push(result.content);
      startLine = result.nextStartLine;
    } while (startLine);
    if (!current(row) || (await stamp(grant, row.relativePath))?.revision !== row.state) {
      throw Error('workspace changed during read');
    }
    return parts.join('');
  }

  return {
    allowed: () => grants().length > 0,
    canUseDelta: () => observed.every((row) => current(row)),
    async readCursor({ previousCursor } = {}) {
      const next = new Map(),
        base = new Map(),
        unavailable = [];
      for (const grant of grants()) {
        for (const relativePath of paths) {
          const id = grant.id + ':' + relativePath;
          const key = hash(id);
          const info = await stamp(grant, relativePath);
          if (!info) {
            // We only report disappearance within grants that still exist.
            // A revoked workspace provides neither evidence nor a notification.
            if (previousCursor?.items?.[key]) {
              unavailable.push({
                id,
                grant,
                relativePath,
                state: hash(['missing', previousCursor.items[key]]),
              });
            }
            continue;
          }
          const binding = hash([grant.id, grant.root, grant.grantedAt]);
          const old = latest.get(key);
          const prior = old?.digest === previousCursor?.items?.[key] ? old : accepted.get(key);
          if (prior?.binding === binding && prior.digest === previousCursor?.items?.[key])
            base.set(key, prior);
          if (old?.binding === binding && old.state === info.revision) {
            next.set(key, old);
            continue;
          }
          const row = {
            id,
            state: info.revision,
            mtime: info.mtime,
            workspace: grant.label ?? grant.id,
            binding,
            grant,
            relativePath,
          };
          const text = await content(row);
          row.digest = revisionOf(row, text);
          row.lines = lineIndex(text);
          row.pages = pageHashes(row, text);
          next.set(key, row);
        }
      }
      const items = Object.fromEntries(
        [...next].map(([key, row]) => [key, row.digest]).sort(([a], [b]) => a.localeCompare(b)),
      );
      let remaining = 4000 - next.size; // safeCursor limit, file hashes always take priority
      for (const [key, row] of next) {
        const count = row.pages.length;
        if (!count || count > remaining) continue;
        for (const [i, digest] of row.pages.entries()) items[pageKey(key, row.digest, count, i)] = digest;
        remaining -= count;
      }
      latest = next;
      accepted = base;
      missing = unavailable;
      token = hash(items);
      return { token, items };
    },
    async readDelta({ previousCursor, cursor }) {
      if (token !== cursor) throw Error('workspace cursor changed');
      observed = [];
      const events = [];
      for (const row of missing) {
        const grant = current(row);
        if (!grant || (await stamp(grant, row.relativePath))) throw Error('workspace changed during read');
        observed.push(row);
        events.push({
          id: row.id,
          state: row.state,
          workspace: grant.label ?? grant.id,
          kind: 'workspace_unavailable',
          text: row.relativePath + ' 暂不可用。请核对文件是否移除或读取条件变化，不要据此推断项目状态。',
        });
      }
      for (const [key, row] of latest) {
        const before = previousCursor?.items?.[key];
        // Upgrade old mtime-only cursors without replaying an entire installation.
        if (before === row.digest || before === hash(String(row.mtime))) continue;
        const text = await content(row);
        if (revisionOf(row, text) !== row.digest) throw Error('workspace changed during read');
        observed.push(row);
        events.push({
          id: row.id,
          state: row.state,
          workspace: row.workspace,
          kind: 'workspace',
          text: deltaText(row, text, accepted.get(key), key, previousCursor?.items),
        });
      }
      return events;
    },
    async readContext({ events } = {}) {
      observed = [];
      const result = [];
      const candidates = [...latest.values()].sort((a, b) => b.mtime - a.mtime).slice(0, 6);
      for (const row of candidates) {
        const text = await content(row);
        const evidence = events ? supplement(text, events) : text.slice(0, 4_000);
        if (!evidence) continue;
        observed.push(row);
        result.push({
          id: row.id,
          state: row.state,
          workspace: row.workspace,
          kind: 'workspace_context',
          text: row.relativePath + ' · ' + evidence,
        });
      }
      return result;
    },
  };
}
