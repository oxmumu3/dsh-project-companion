import { createHash } from 'node:crypto';
import { runWorkspaceContext } from './context-linker.mjs';
import { tokenizeBilingual } from './hybrid-search.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revisionOf = (row, text) => hash([row.binding, text]);
const PAGE = 24_000;

// Compare whole lines in ordinary files. Keep only bounded, in-memory hashes.
// A cold start or a large document with no usable index falls back to a preview.
function linesOf(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}
function lineIndex(text) {
  if (text.length > 300_000) return null;
  const lines = linesOf(text);
  return lines.length <= 8192 ? lines.map(hash) : null;
}
function excerpt(text) {
  if (text.length <= PAGE - 300) return text;
  return text.slice(0, 11_500) + '\n…中间内容未展开，判断前请按文件路径补查原文…\n' + text.slice(-11_500);
}

function deltaText(row, text, previous) {
  const before = previous?.lines;
  const after = row.lines;
  if (!before || !after) return row.relativePath + '\n' + excerpt(text);
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let a = before.length,
    b = after.length;
  while (a > start && b > start && before[a - 1] === after[b - 1]) {
    a--;
    b--;
  }
  const lines = linesOf(text);
  if (before.length === after.length && b - start > 3) {
    // Header / footer timestamps frequently change alongside one substantive
    // line. Preserve every changed position, not just the ends of that span.
    const edits = [];
    for (let i = start; i < b; i++) {
      if (before[i] !== after[i]) edits.push(i + 1 + ' | ' + lines[i]);
    }
    if (edits.length < (b - start) / 2) {
      return (
        row.relativePath +
        ' · 变动行（行号 | 当前内容），缺少背景时按路径补查原文。\n' +
        excerpt(edits.join(''))
      );
    }
  }
  const label =
    b === start
      ? '删除原第 ' + (start + 1) + '–' + a + ' 行'
      : '变更为第 ' + (start + 1) + '–' + b + ' 行（原 ' + (a - start) + ' 行）';
  const from = Math.max(0, start - 1);
  return (
    row.relativePath +
    ' · ' +
    label +
    '，含相邻行。缺少背景时按路径补查原文。\n' +
    excerpt(lines.slice(from, b + 1).join(''))
  );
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
          next.set(key, { ...row, digest: revisionOf(row, text), lines: lineIndex(text) });
        }
      }
      const items = Object.fromEntries(
        [...next].map(([key, row]) => [key, row.digest]).sort(([a], [b]) => a.localeCompare(b)),
      );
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
          text: deltaText(row, text, accepted.get(key)),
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
