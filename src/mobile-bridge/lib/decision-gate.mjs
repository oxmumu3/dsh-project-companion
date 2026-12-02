/**
 * Pluggable Typed Decision Gate (Boolean / Choice / Score) with Shadow Telemetry.
 *
 * Clean-room P2-1 foundation inspired by OpenClaw's `src/decisions` + Knowledge recallGate:
 * - Separates fast binary/scoring triage from heavy conversational LLMs.
 * - Defaults to `shadow` mode: runs at ~0ms with a zero-dependency local heuristic provider,
 *   records structured telemetry to `<stateDir>/decision-shadow.jsonl` (strictly excluding
 *   Google-isolated raw payloads), and lets future local ONNX / Apple FM providers drop in
 *   without touching caller code.
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_SHADOW_LINES = 500;
const VALID_MODES = new Set(['off', 'shadow', 'live']);

export const defaultLocalDecisionProvider = Object.freeze({
  id: 'local-heuristic-v1',
  evaluate({ kind, features = {}, options = [] }) {
    if (kind === 'score') {
      const topScore = Number(features.topScore ?? 0);
      const hitCount = Number(features.hitCount ?? 0);
      const urgency = Number(features.urgency ?? 0);
      const raw = Math.max(topScore, Math.min(1, hitCount * 0.25 + urgency * 0.5));
      return { score: Number(Math.max(0, Math.min(1, raw)).toFixed(4)), confidence: 0.7 };
    }
    if (kind === 'boolean') {
      const score = Number(features.score ?? 0);
      const threshold = Number(features.threshold ?? 0.5);
      const forceTrue = features.crossSource === true || features.urgent === true || features.dueFollowUp === true;
      const decision = forceTrue || score >= threshold;
      return { decision, score: Number((forceTrue ? Math.max(score, 0.85) : score).toFixed(4)), confidence: 0.72 };
    }
    if (kind === 'choice') {
      const choice = Array.isArray(options) && options.length > 0 ? options[0] : null;
      return { choice, score: choice ? 0.7 : 0, confidence: 0.6 };
    }
    return { score: 0, confidence: 0 };
  },
});

function sanitizeTelemetryValue(value) {
  if (typeof value === 'string') return value.slice(0, 120);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return undefined;
}

function sanitizeFeatures(features = {}) {
  const out = {};
  if (!features || typeof features !== 'object') return out;
  for (const [k, v] of Object.entries(features)) {
    if (/email|body|raw|secret|token|google/iu.test(k)) continue;
    const clean = sanitizeTelemetryValue(v);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

export function createDecisionGate({
  stateDir = null,
  mode = 'shadow',
  provider = defaultLocalDecisionProvider,
  maxLines = MAX_SHADOW_LINES,
} = {}) {
  let currentMode = VALID_MODES.has(mode) ? mode : 'shadow';
  let currentProvider = provider || defaultLocalDecisionProvider;
  const logPath = stateDir ? path.join(stateDir, 'decision-shadow.jsonl') : null;

  function appendShadow(entry) {
    if (!logPath) return;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      // Periodic bounded ring-trim to avoid unbounded disk growth.
      const stat = fs.statSync(logPath);
      if (stat.size > maxLines * 260) {
        const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
        if (lines.length > maxLines) {
          fs.writeFileSync(logPath, lines.slice(-maxLines).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
        }
      }
    } catch {
      // Shadow telemetry must never interrupt live runtime.
    }
  }

  function run(kind, { task = 'unknown', subject = '', features = {}, options = [], actualOutcome = null, privacyScope = 'local', now = new Date() } = {}) {
    if (currentMode === 'off') {
      return { ok: true, mode: 'off', applied: false, providerId: currentProvider.id, result: null };
    }
    if (privacyScope === 'google_isolated') {
      return { ok: true, mode: currentMode, applied: false, skipped: 'google_isolated', providerId: currentProvider.id, result: null };
    }
    const result = currentProvider.evaluate({ kind, task, features, options });
    const record = {
      ts: (now instanceof Date ? now : new Date(now)).toISOString(),
      task: String(task).slice(0, 64),
      kind,
      mode: currentMode,
      provider: currentProvider.id,
      subject: String(subject || '').slice(0, 80),
      features: sanitizeFeatures(features),
      result,
      ...(actualOutcome !== null && actualOutcome !== undefined ? { actualOutcome } : {}),
    };
    if (currentMode === 'shadow') {
      appendShadow(record);
    }
    return {
      ok: true,
      mode: currentMode,
      applied: currentMode === 'live',
      providerId: currentProvider.id,
      result,
    };
  }

  return {
    get mode() { return currentMode; },
    get providerId() { return currentProvider.id; },
    setMode(nextMode) {
      if (VALID_MODES.has(nextMode)) currentMode = nextMode;
    },
    setProvider(nextProvider) {
      if (nextProvider && typeof nextProvider.evaluate === 'function' && nextProvider.id) {
        currentProvider = nextProvider;
      }
    },
    evaluateBoolean(req) { return run('boolean', req); },
    evaluateScore(req) { return run('score', req); },
    evaluateChoice(req) { return run('choice', req); },
    readRecentShadow(limit = 30) {
      if (!logPath || !fs.existsSync(logPath)) return [];
      try {
        return fs.readFileSync(logPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .slice(-Math.max(1, Math.min(limit, 200)))
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}
