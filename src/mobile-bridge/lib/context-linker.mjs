import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { within } from './dsh-storage.mjs';
import { extractBestLineExcerpt, rankHybridLexical, sanitizeAlternates } from './hybrid-search.mjs';

/**
 * Returns true if a timed calendar event has already finished (+grace window),
 * while preserving `dot` synthetic items, all-day items, and bare clock strings ('15:00').
 */
export function isPastTimedScheduleItem(item, nowDate = new Date()) {
  if (!item || typeof item !== 'object') return false;
  if (item.source === 'dot') return false;
  const label = String(item.timeLabel || '').trim();
  if (!label || /全天|今日|待办/.test(label)) return false;

  const nowMs = nowDate.getTime();
  const endTs = Number(item.endTimestamp);
  if (Number.isFinite(endTs) && endTs > 0) {
    return nowMs > endTs + 15 * 60_000;
  }
  const startTs = Number(item.startTimestamp);
  if (Number.isFinite(startTs) && startTs > 0) {
    return nowMs > startTs + 60 * 60_000;
  }

  const mmdd = label.match(/^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (mmdd) {
    const month = Number(mmdd[1]);
    const day = Number(mmdd[2]);
    const hour = Number(mmdd[3]);
    const minute = Number(mmdd[4]);
    const dt = new Date(nowDate.getFullYear(), month - 1, day, hour, minute, 0, 0);
    return nowMs > dt.getTime() + 60 * 60_000;
  }

  return false;
}

const WORKSPACE_TEXT_SUFFIXES = new Set([
  '.adoc', '.c', '.conf', '.cpp', '.css', '.csv', '.go', '.h', '.html', '.js', '.json', '.jsonl',
  '.jsx', '.log', '.md', '.mdx', '.mjs', '.plist', '.py', '.rb', '.rs', '.rst', '.sh', '.sql',
  '.swift', '.toml', '.ts', '.tsx', '.txt', '.xml', '.yaml', '.yml',
]);
const WORKSPACE_TEXT_NAMES = new Set(['dockerfile', 'license', 'makefile', 'readme']);
const WORKSPACE_EXCLUDED = new Set([
  'build', 'coverage', 'credentials', 'deriveddata', 'dist', 'node_modules', 'secrets', 'vendor',
]);
const SEARCH_ENTRY_LIMIT = 10_000;
const SEARCH_TOTAL_BYTES = 20 * 1024 * 1024;
const SEARCH_MATCH_LIMIT = 24;
const SEARCH_FILE_BYTES = 192 * 1024;
const READ_FILE_BYTES = 4 * 1024 * 1024;
const READ_PAGE_BYTES = 96 * 1024;

function validWorkspaceSegment(segment) {
  const name = segment.toLowerCase();
  return !name.startsWith('.') || name === '.agent';
}

function workspacePathSegments(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath) || /[\\\u0000-\u001f\u007f]/.test(relativePath)) {
    return null;
  }
  const segments = relativePath.split('/');
  return segments.every((name) => name && validWorkspaceSegment(name) && !WORKSPACE_EXCLUDED.has(name.toLowerCase()))
    ? segments
    : null;
}

function isWorkspaceTextFile(name) {
  const lower = name.toLowerCase();
  if (/^(credentials?|secrets?|service[-_]?account|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)/.test(lower)) return false;
  return WORKSPACE_TEXT_SUFFIXES.has(path.extname(lower)) || WORKSPACE_TEXT_NAMES.has(lower);
}

async function resolveWorkspaceFile(root, segments) {
  let target = root;
  for (const [index, segment] of segments.entries()) {
    target = path.join(target, segment);
    const info = await fsp.lstat(target);
    if (info.isSymbolicLink() || (index < segments.length - 1 ? !info.isDirectory() : !info.isFile())) return null;
  }
  const canonical = await fsp.realpath(target);
  return within(root, canonical) ? canonical : null;
}

async function readWorkspaceFile(root, relativePath, maxBytes) {
  const segments = workspacePathSegments(relativePath);
  if (!segments || !isWorkspaceTextFile(segments.at(-1))) return { kind: 'unavailable' };
  try {
    const target = await resolveWorkspaceFile(root, segments);
    if (!target) return { kind: 'unavailable' };
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
    const handle = await fsp.open(target, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1) return { kind: 'unavailable' };
      if (info.size > maxBytes) return { kind: 'too_large' };
      const buffer = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const current = await fsp.lstat(target);
      const canonical = await fsp.realpath(target);
      if (!within(root, canonical) || current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1 || current.isSymbolicLink()) {
        return { kind: 'unavailable' };
      }
      const bytes = buffer.subarray(0, offset);
      if (bytes.includes(0)) return { kind: 'unavailable' };
      return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
    } finally {
      await handle.close();
    }
  } catch {
    return { kind: 'unavailable' };
  }
}

async function authorizedWorkspaceRoots(grants) {
  const workspaces = [];
  for (const grant of grants) {
    const id = grant?.id || grant?.workspaceId;
    if (typeof id !== 'string' || typeof grant.root !== 'string' || !path.isAbsolute(grant.root)) continue;
    try {
      if (!(await fsp.lstat(grant.root)).isDirectory()) continue;
      const root = await fsp.realpath(grant.root);
      workspaces.push({ id, root, title: grant.label || path.basename(root), workspaceId: grant.workspaceId });
    } catch {
      // A missing or unreadable grant cannot authorize access.
    }
  }
  return workspaces;
}

async function searchWorkspaceFiles(workspaces, query, { alternates = [], mode = 'hybrid' } = {}) {
  const cleanAlternates = sanitizeAlternates(alternates);
  const useExact = mode === 'exact';
  const needle = query.toLowerCase();
  const directories = workspaces.map((workspace) => ({ workspace, directory: '' }));
  const exactMatches = [];
  const documents = [];
  let entriesVisited = 0;
  let bytesRead = 0;
  let limited = false;

  for (const { workspace, directory } of directories) {
    try {
      const target = path.join(workspace.root, directory);
      if (!(await fsp.lstat(target)).isDirectory()) continue;
      const directoryPath = await fsp.realpath(target);
      if (!within(workspace.root, directoryPath)) continue;
      const entries = await fsp.opendir(directoryPath);
      for await (const entry of entries) {
        entriesVisited++;
        if (entriesVisited > SEARCH_ENTRY_LIMIT || bytesRead >= SEARCH_TOTAL_BYTES
            || (useExact && exactMatches.length >= SEARCH_MATCH_LIMIT)) {
          limited = true;
          break;
        }
        const relativePath = directory ? directory + '/' + entry.name : entry.name;
        if (!workspacePathSegments(relativePath)) continue;
        if (entry.isDirectory()) directories.push({ workspace, directory: relativePath });
        if (!entry.isFile() || !isWorkspaceTextFile(entry.name)) continue;

        if (useExact) {
          if (relativePath.toLowerCase().includes(needle)) {
            exactMatches.push({ workspace: workspace.id, path: relativePath, line: null, excerpt: '' });
            continue;
          }
          const file = await readWorkspaceFile(workspace.root, relativePath, SEARCH_FILE_BYTES);
          limited ||= file.kind === 'too_large';
          if (file.kind !== 'text') continue;
          bytesRead += Buffer.byteLength(file.text);
          for (const [index, line] of file.text.split('\n').entries()) {
            const start = line.toLowerCase().indexOf(needle);
            if (start < 0) continue;
            const excerpt = line.slice(Math.max(0, start - 80), start + needle.length + 140).trim();
            exactMatches.push({ workspace: workspace.id, path: relativePath, line: index + 1, excerpt });
            if (exactMatches.length >= SEARCH_MATCH_LIMIT) return { ok: true, matches: exactMatches, limited: true };
          }
          continue;
        }

        const file = await readWorkspaceFile(workspace.root, relativePath, SEARCH_FILE_BYTES);
        limited ||= file.kind === 'too_large';
        if (file.kind !== 'text') {
          if (relativePath.toLowerCase().includes(needle)) {
            documents.push({
              id: `${workspace.id}:${relativePath}`,
              title: relativePath,
              text: relativePath,
              value: { workspace: workspace.id, path: relativePath, text: '' },
            });
          }
          continue;
        }
        bytesRead += Buffer.byteLength(file.text);
        documents.push({
          id: `${workspace.id}:${relativePath}`,
          title: relativePath,
          text: file.text,
          value: { workspace: workspace.id, path: relativePath, text: file.text },
        });
      }
    } catch {
      limited = true;
    }
    if (limited && (entriesVisited > SEARCH_ENTRY_LIMIT || bytesRead >= SEARCH_TOTAL_BYTES)) break;
  }

  if (useExact) return { ok: true, matches: exactMatches, limited };

  const { matches: ranked, wordings } = rankHybridLexical(documents, {
    query,
    alternates: cleanAlternates,
    limit: SEARCH_MATCH_LIMIT,
  });
  const matches = ranked.map((hit) => {
    const { workspace, path: relPath, text } = hit.value;
    if (!text) {
      return { workspace, path: relPath, line: null, excerpt: '', score: Number(hit.rrfScore.toFixed(4)) };
    }
    const { line, excerpt } = extractBestLineExcerpt(text, wordings);
    return {
      workspace,
      path: relPath,
      line,
      excerpt,
      score: Number(hit.rrfScore.toFixed(4)),
    };
  });
  return { ok: true, matches, limited, mode: 'hybrid', wordings };
}

export async function runWorkspaceContext({
  operation, query, alternates, mode, workspace, path: relativePath, startLine = 1, endLine,
} = {}, {
  grants = [], contextMode = 'curated_only', enabled = false,
} = {}) {
  if (enabled !== true || contextMode !== 'full_local') {
    return { ok: false, error: '当前设置未开启工作区读取。' };
  }
  const workspaces = await authorizedWorkspaceRoots(grants);
  const publicWorkspaces = workspaces.map(({ id, title }) => ({ id, title }));
  if (operation === 'list') return { ok: true, workspaces: publicWorkspaces };
  const selected = workspace
    ? workspaces.filter(({ id, workspaceId }) => id === workspace || workspaceId === workspace)
    : workspaces;

  if (operation === 'search') {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery || cleanQuery.length > 240) return { ok: false, error: '请输入要检索的关键词。' };
    if (workspace && selected.length !== 1) return { ok: false, error: '请使用已授权工作区的标识。' };
    return searchWorkspaceFiles(selected, cleanQuery, { alternates, mode });
  }
  if (operation !== 'read_file' && operation !== 'read') return { ok: false, error: '请选择列出工作区、检索或读取文件。' };
  if (selected.length !== 1 || !workspace) return { ok: false, error: '请使用已授权工作区的标识。' };
  if (!Number.isSafeInteger(startLine) || startLine < 1 ||
      (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))) {
    return { ok: false, error: '请使用有效的起止行号。' };
  }
  const file = await readWorkspaceFile(selected[0].root, relativePath, READ_FILE_BYTES);
  if (file.kind === 'too_large') return { ok: false, error: '这份文件超过了可读取的大小。' };
  if (file.kind !== 'text') return { ok: false, error: '无法读取此路径下的工作区文本文件。' };

  const lines = file.text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const page = [];
  let bytes = 0;
  for (const line of lines.slice(startLine - 1, endLine)) {
    bytes += Buffer.byteLength(line);
    if (bytes > READ_PAGE_BYTES) break;
    page.push(line);
  }
  if (bytes > READ_PAGE_BYTES && !page.length) return { ok: false, error: '所选行超过了单次可读取的大小。' };
  const lastLine = startLine - 1 + page.length;
  return {
    ok: true,
    workspace: selected[0].id,
    path: relativePath,
    content: page.join(''),
    startLine,
    endLine: lastLine,
    totalLines: lines.length,
    nextStartLine: lastLine < lines.length ? lastLine + 1 : null,
  };
}
