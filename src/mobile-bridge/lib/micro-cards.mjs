import fs from 'node:fs';
import path from 'node:path';
import { stripForbiddenTerms } from './router-llm.mjs';

export const MAX_PINNED_TO_TODAY = 2;
export const MIN_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
export const REFRESH_TIMEOUT_MS = 15_000;
export const MAX_CONSECUTIVE_FAILURES = 3;

const ALLOWED_BLOCK_TYPES = new Set(['metric_strip', 'sparkline', 'status_list', 'progress_bar']);
const ALLOWED_COLLECTOR_KINDS = new Set(['workspace_json', 'static_snapshot']);
const ALLOWED_DOT_STATES = new Set(['done', 'wait', 'run', 'stuck', 'quiet', 'ai-inline']);

function cleanStr(raw, fallback = '', maxLen = 180) {
  const cleaned = stripForbiddenTerms(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\s+/gu, ' ')
    .trim();
  const out = cleaned || fallback;
  return out.length > maxLen ? `${out.slice(0, maxLen).trim()}…` : out;
}

function clockUpdatedLabel(iso) {
  const ts = Date.parse(String(iso || ''));
  if (!Number.isFinite(ts)) return '待刷新';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())} 更新`;
}

function sanitizeCardId(raw) {
  const base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return base || `card_${Date.now().toString(36)}`;
}

export function sanitizeMicroCardBlocks(rawBlocks) {
  if (!Array.isArray(rawBlocks)) return [];
  const out = [];
  for (let i = 0; i < rawBlocks.length && out.length < 6; i += 1) {
    const b = rawBlocks[i];
    if (!b || typeof b !== 'object') continue;
    const type = String(b.type || '').trim();
    if (!ALLOWED_BLOCK_TYPES.has(type)) continue;
    const label = cleanStr(b.label, '指标', 48);
    if (type === 'metric_strip') {
      const items = (Array.isArray(b.items) ? b.items : [])
        .filter((it) => it && typeof it === 'object')
        .slice(0, 4)
        .map((it) => ({
          value: cleanStr(it.value, '—', 24),
          label: cleanStr(it.label, '指标', 24),
          delta: cleanStr(it.delta, '', 28),
          tone: ['done', 'wait', 'stuck', 'neutral'].includes(it.tone) ? it.tone : 'neutral',
        }));
      if (items.length > 0) out.push({ id: `blk-${i}-${type}`, type, label, items });
    } else if (type === 'sparkline') {
      const points = (Array.isArray(b.points) ? b.points : [])
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n))
        .slice(0, 30);
      const labels = (Array.isArray(b.labels) ? b.labels : [])
        .map((s) => cleanStr(s, '', 16))
        .slice(0, points.length);
      if (points.length >= 2) {
        out.push({
          id: `blk-${i}-${type}`,
          type,
          label,
          points,
          labels,
          caption: cleanStr(b.caption, '', 120),
        });
      }
    } else if (type === 'status_list') {
      const rows = (Array.isArray(b.rows) ? b.rows : [])
        .filter((r) => r && typeof r === 'object')
        .slice(0, 16)
        .map((r) => ({
          dot: ALLOWED_DOT_STATES.has(r.dot) ? r.dot : 'quiet',
          name: cleanStr(r.name, '项目', 40),
          value: cleanStr(r.value, '—', 36),
        }));
      if (rows.length > 0) out.push({ id: `blk-${i}-${type}`, type, label, rows });
    } else if (type === 'progress_bar') {
      const bars = (Array.isArray(b.bars) ? b.bars : [])
        .filter((r) => r && typeof r === 'object')
        .slice(0, 6)
        .map((r) => ({
          name: cleanStr(r.name, '进度', 40),
          pct: Math.max(0, Math.min(100, Number(r.pct) || 0)),
          label: cleanStr(r.label, `${Math.round(Number(r.pct) || 0)}%`, 20),
        }));
      if (bars.length > 0) out.push({ id: `blk-${i}-${type}`, type, label, bars });
    }
  }
  return out;
}

function sanitizeCollector(raw) {
  if (!raw || typeof raw !== 'object') return { kind: 'static_snapshot' };
  const kind = ALLOWED_COLLECTOR_KINDS.has(raw.kind) ? raw.kind : 'static_snapshot';
  if (kind === 'workspace_json') {
    const rel = String(raw.relativePath || '').trim().replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return { kind: 'static_snapshot' };
    return { kind, relativePath: rel.slice(0, 160) };
  }
  return { kind: 'static_snapshot' };
}

function resolveInsideWorkspace(workspaces, relativePath) {
  const cleanRel = String(relativePath || '').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || typeof ws.root !== 'string' || !ws.root.trim()) continue;
    const root = path.resolve(ws.root);
    const candidate = path.resolve(root, cleanRel);
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) continue;
    if (fs.existsSync(candidate)) {
      return { root, filePath: candidate };
    }
  }
  return null;
}

export function createMicroCardsStore({
  statePath,
  getAuthorizedWorkspaces = () => [],
} = {}) {
  let state = { version: 1, cards: [] };

  function save() {
    if (!statePath) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const tmp = `${statePath}.tmp-${process.pid}-${Date.now().toString(36)}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  }

  function sanitizeCardForPublic(card) {
    return {
      id: card.id,
      title: cleanStr(card.title, '个人微卡片', 48),
      sourceSummary: cleanStr(card.sourceSummary, '本机只读数据源', 80),
      cadenceLabel: cleanStr(card.cadenceLabel, '按日程刷新', 40),
      refreshIntervalMinutes: Math.max(30, Number(card.refreshIntervalMinutes) || 60),
      status: ['pending', 'active', 'paused'].includes(card.status) ? card.status : 'active',
      pinnedToToday: card.pinnedToToday === true,
      collectorKind: card.collector?.kind || 'static_snapshot',
      updatedAt: card.updatedAt || null,
      updatedLabel: card.updatedAt ? clockUpdatedLabel(card.updatedAt) : '待刷新',
      consecutiveFailures: Number(card.consecutiveFailures) || 0,
      lastError: card.lastError ? cleanStr(card.lastError, '', 120) : null,
      appStorePolicy: 'PURE_DATA_NO_EXECUTABLE_CODE',
      blocks: sanitizeMicroCardBlocks(card.blocks),
      shareSummary: cleanStr(card.shareSummary || `${card.title}：${card.sourceSummary}`, '', 320),
    };
  }

  function enforcePinCap(preferredId = null) {
    const pinnedActive = state.cards.filter((c) => c.status === 'active' && c.pinnedToToday === true);
    if (pinnedActive.length <= MAX_PINNED_TO_TODAY) return;
    const candidates = pinnedActive
      .filter((c) => c.id !== preferredId)
      .sort((a, b) => Date.parse(a.pinnedAt || a.updatedAt || 0) - Date.parse(b.pinnedAt || b.updatedAt || 0));
    let excess = pinnedActive.length - MAX_PINNED_TO_TODAY;
    for (const c of candidates) {
      if (excess <= 0) break;
      c.pinnedToToday = false;
      excess -= 1;
    }
  }

  function findCard(id) {
    const key = String(id || '').trim();
    return state.cards.find((c) => c.id === key) || null;
  }

  async function collectWorkspaceJson(card) {
    const rel = card.collector?.relativePath || '';
    const resolved = resolveInsideWorkspace(getAuthorizedWorkspaces(), rel);
    if (!resolved) throw new Error('未在已授权工作区中找到对应数据文件');
    const parsed = JSON.parse(fs.readFileSync(resolved.filePath, 'utf8'));
    const blocks = sanitizeMicroCardBlocks(parsed?.blocks);
    if (blocks.length === 0) throw new Error('工作区数据文件中未包含有效宣纸积木块');
    return {
      blocks,
      shareSummary: cleanStr(parsed?.shareSummary || card.shareSummary || card.title, card.title, 320),
    };
  }

  function loadOrSeed() {
    if (statePath && fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (parsed && Array.isArray(parsed.cards)) {
          state = { version: 1, cards: parsed.cards };
        }
      } catch {
        state = { version: 1, cards: [] };
      }
    }
  }

  loadOrSeed();

  return {
    listPublicCards() {
      return state.cards.map(sanitizeCardForPublic);
    },

    getCard(id) {
      const card = findCard(id);
      return card ? sanitizeCardForPublic(card) : null;
    },

    proposeCard({
      id,
      title,
      sourceSummary,
      cadenceLabel,
      refreshIntervalMinutes = 60,
      collector,
      blocks = [],
      pinnedToToday = true,
      shareSummary = '',
    } = {}) {
      const cardId = sanitizeCardId(id || title);
      const cleanBlocks = sanitizeMicroCardBlocks(blocks);
      const safeInterval = Math.max(30, Number(refreshIntervalMinutes) || 60);
      const nowIso = new Date().toISOString();
      let card = findCard(cardId);
      if (!card) {
        card = {
          id: cardId,
          title: cleanStr(title, '个人微卡片', 48),
          sourceSummary: cleanStr(sourceSummary, '本机只读数据源', 80),
          cadenceLabel: cleanStr(cadenceLabel, `每 ${safeInterval} 分钟更新`, 40),
          refreshIntervalMinutes: safeInterval,
          status: 'pending',
          pinnedToToday: pinnedToToday !== false,
          pinnedAt: nowIso,
          collector: sanitizeCollector(collector),
          blocks: cleanBlocks,
          shareSummary: cleanStr(shareSummary, '', 320),
          updatedAt: nowIso,
          nextRefreshAt: new Date(Date.now() + safeInterval * 60_000).toISOString(),
          consecutiveFailures: 0,
          lastError: null,
        };
        state.cards.unshift(card);
      } else {
        card.title = cleanStr(title, card.title, 48);
        if (sourceSummary) card.sourceSummary = cleanStr(sourceSummary, card.sourceSummary, 80);
        if (cadenceLabel) card.cadenceLabel = cleanStr(cadenceLabel, card.cadenceLabel, 40);
        card.refreshIntervalMinutes = safeInterval;
        if (collector) card.collector = sanitizeCollector(collector);
        if (cleanBlocks.length > 0) card.blocks = cleanBlocks;
        if (shareSummary) card.shareSummary = cleanStr(shareSummary, card.shareSummary, 320);
        card.pinnedToToday = pinnedToToday !== false;
        card.status = 'pending';
        card.updatedAt = nowIso;
      }
      save();
      return sanitizeCardForPublic(card);
    },

    approveCard(id, { pinnedToToday } = {}) {
      const card = findCard(id);
      if (!card) throw new Error('未找到待启用的微卡片');
      card.status = 'active';
      card.consecutiveFailures = 0;
      card.lastError = null;
      if (typeof pinnedToToday === 'boolean') {
        card.pinnedToToday = pinnedToToday;
      }
      if (card.pinnedToToday) {
        card.pinnedAt = new Date().toISOString();
        enforcePinCap(card.id);
      }
      save();
      return sanitizeCardForPublic(card);
    },

    setPinned(id, pinned) {
      const card = findCard(id);
      if (!card) throw new Error('未找到该微卡片');
      card.pinnedToToday = Boolean(pinned);
      if (card.pinnedToToday) {
        card.pinnedAt = new Date().toISOString();
        enforcePinCap(card.id);
      }
      save();
      return sanitizeCardForPublic(card);
    },

    setStatus(id, status) {
      const card = findCard(id);
      if (!card) throw new Error('未找到该微卡片');
      if (!['active', 'paused'].includes(status)) throw new Error('状态仅支持 active 或 paused');
      card.status = status;
      if (status === 'active') {
        card.consecutiveFailures = 0;
        card.lastError = null;
      }
      save();
      return sanitizeCardForPublic(card);
    },

    removeCard(id) {
      const key = String(id || '').trim();
      const idx = state.cards.findIndex((c) => c.id === key);
      if (idx < 0) return { ok: false, removed: false };
      state.cards.splice(idx, 1);
      save();
      return { ok: true, removed: true };
    },

    getDueCardIds(nowMs = Date.now()) {
      return state.cards
        .filter((c) => {
          if (c.status !== 'active') return false;
          if (!c.collector || c.collector.kind === 'static_snapshot') return false;
          const nextTs = Date.parse(c.nextRefreshAt || 0);
          return !Number.isFinite(nextTs) || nextTs <= nowMs;
        })
        .map((c) => c.id);
    },

    async refreshCard(id) {
      const card = findCard(id);
      if (!card) throw new Error('未找到该微卡片');
      const kind = card.collector?.kind || 'static_snapshot';
      const intervalMs = Math.max(MIN_REFRESH_INTERVAL_MS, (Number(card.refreshIntervalMinutes) || 60) * 60_000);
      try {
        let result = null;
        if (kind === 'workspace_json') {
          result = await Promise.race([
            collectWorkspaceJson(card),
            new Promise((_, reject) => setTimeout(() => reject(new Error('微卡片刷新超时（15s）')), REFRESH_TIMEOUT_MS)),
          ]);
        } else {
          result = {
            blocks: sanitizeMicroCardBlocks(card.blocks),
            shareSummary: card.shareSummary || card.title,
          };
        }
        card.blocks = result.blocks;
        card.shareSummary = result.shareSummary;
        delete card.liveStarsCache;
        card.updatedAt = new Date().toISOString();
        card.nextRefreshAt = new Date(Date.now() + intervalMs).toISOString();
        card.consecutiveFailures = 0;
        card.lastError = null;
        save();
        return { ok: true, card: sanitizeCardForPublic(card) };
      } catch (error) {
        card.consecutiveFailures = (Number(card.consecutiveFailures) || 0) + 1;
        card.lastError = cleanStr(error?.message, '刷新失败', 120);
        card.nextRefreshAt = new Date(Date.now() + intervalMs).toISOString();
        if (card.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          card.status = 'paused';
        }
        save();
        return { ok: false, error: card.lastError, card: sanitizeCardForPublic(card) };
      }
    },
  };
}
