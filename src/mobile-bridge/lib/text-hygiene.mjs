/**
 * Pure text-hygiene, Unicode-safe slicing, calendar-date validation,
 * cross-script language drift detection, and deterministic consolidation
 * stop-loss helpers for DSH Dot memory, entity wiki, and flashback pipelines.
 */

const MIN_SECONDARY_SCRIPT_SHARE = 0.2;
const MIN_SOURCE_DOMINANT_SHARE = 0.5;
const MIN_SCRIPT_CHECK_UNITS = 2;

export const LANGUAGE_DRIFT_CORRECTION_PROMPT =
  '纠偏提示：上一轮提取把部分内容擅自翻译成了与原文不同的文字脚本。请严格保留每段原文的原始语言与文字重新提取，不要翻译。';

const UNSPACED_SCRIPTS = new Set(['Han', 'Hiragana', 'Katakana', 'Hangul', 'Thai']);

const SCRIPT_PATTERNS = [
  ['Han', /\p{Script=Han}/gu],
  ['Hiragana', /\p{Script=Hiragana}/gu],
  ['Katakana', /\p{Script=Katakana}/gu],
  ['Hangul', /\p{Script=Hangul}/gu],
  ['Thai', /\p{Script=Thai}/gu],
  ['Latin', /\p{Script=Latin}+/gu],
  ['Cyrillic', /\p{Script=Cyrillic}+/gu],
  ['Arabic', /\p{Script=Arabic}+/gu],
];

/**
 * Slices a string to at most `maxChars` UTF-16 code units WITHOUT ever splitting
 * a surrogate pair (e.g. Emoji or CJK Extension B characters).
 * If `maxChars` lands on a high surrogate, backs up by 1 code unit cleanly.
 */
export function sliceUnicodeSafe(value, maxChars, ellipsis = '') {
  const str = String(value ?? '');
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (str.length <= limit) return str;
  const suffix = String(ellipsis || '');
  const budget = suffix && limit > suffix.length ? limit - suffix.length : limit;
  let end = Math.min(budget, str.length);
  if (end > 0 && end < str.length) {
    const code = str.charCodeAt(end - 1);
    // High surrogate (0xD800–0xDBFF) left dangling without its low surrogate
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  const head = str.slice(0, end);
  return suffix && limit > suffix.length ? `${head}${suffix}` : head;
}

/**
 * Strictly validates that `ymd` is a real Gregorian calendar day (`YYYY-MM-DD`),
 * rejecting rolled-over impossible dates such as `2026-02-30` or `2025-02-29`.
 */
export function isValidCalendarDate(ymd) {
  if (typeof ymd !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(ymd.trim());
  if (!match) return false;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (year < 1970 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

/**
 * Normalizes a candidate date/timestamp string into a real `YYYY-MM-DD` calendar day,
 * or returns `null` if invalid or impossible.
 */
export function normalizeCalendarDate(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
    return isValidCalendarDate(trimmed) ? trimmed : null;
  }
  // Extract leading YYYY-MM-DD if ISO-like, verify it is a real calendar date first
  // so `2026-02-30T10:00:00Z` does not silently roll over to March 2.
  const prefix = /^(\d{4}-\d{2}-\d{2})[T\s]/u.exec(trimmed);
  if (prefix && !isValidCalendarDate(prefix[1])) {
    return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const day = new Date(ms).toISOString().slice(0, 10);
  return isValidCalendarDate(day) ? day : null;
}

function stripTechnicalTokens(text) {
  return String(text ?? '')
    .replace(/\[\[ref:[^\]]+\]\]/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gu, ' ')
    .replace(/`[^`]*`/gu, ' ');
}

function countScriptUnits(text) {
  const cleaned = stripTechnicalTokens(text);
  const counts = {};
  let total = 0;
  for (const [script, pattern] of SCRIPT_PATTERNS) {
    const matches = cleaned.match(pattern);
    if (!matches || matches.length === 0) continue;
    const units = UNSPACED_SCRIPTS.has(script) ? matches.length : matches.length;
    counts[script] = units;
    total += units;
  }
  return { counts, total };
}

function dominantScript(counts, total) {
  if (total <= 0) return { script: null, share: 0 };
  let best = null;
  let bestCount = 0;
  for (const [script, count] of Object.entries(counts)) {
    if (count > bestCount) {
      best = script;
      bestCount = count;
    }
  }
  return { script: best, share: best ? bestCount / total : 0 };
}

/**
 * Detects cross-script language drift (e.g. a Chinese conversation extracted into
 * English prose, or an English source translated into Chinese).
 * Allows mixed-script sources whenever the secondary script accounts for >= 20%
 * of lexical units in the source text.
 */
export function detectCrossScriptDrift(sourceText, extractedText, {
  minSecondaryShare = MIN_SECONDARY_SCRIPT_SHARE,
  minSourceDominantShare = MIN_SOURCE_DOMINANT_SHARE,
  minCheckUnits = MIN_SCRIPT_CHECK_UNITS,
} = {}) {
  const ext = countScriptUnits(extractedText);
  if (ext.total < minCheckUnits) {
    return { drifted: false, reason: 'too_short' };
  }
  const src = countScriptUnits(sourceText);
  if (src.total < minCheckUnits) {
    return { drifted: false, reason: 'source_too_short' };
  }
  const srcDom = dominantScript(src.counts, src.total);
  const extDom = dominantScript(ext.counts, ext.total);
  if (!srcDom.script || !extDom.script || srcDom.script === extDom.script) {
    return { drifted: false, sourceScript: srcDom.script, extractedScript: extDom.script };
  }
  const extScriptInSourceShare = (src.counts[extDom.script] || 0) / src.total;
  const drifted = srcDom.share >= minSourceDominantShare && extScriptInSourceShare < minSecondaryShare;
  return {
    drifted,
    sourceScript: srcDom.script,
    extractedScript: extDom.script,
    sourceDominantShare: Number(srcDom.share.toFixed(3)),
    extractedScriptSourceShare: Number(extScriptInSourceShare.toFixed(3)),
    ...(drifted ? { correctionPrompt: LANGUAGE_DRIFT_CORRECTION_PROMPT } : {}),
  };
}

/**
 * Runs an extraction callback and automatically performs at most one corrective
 * retry if the extracted text drifts to an unexpected script compared to `sourceText`.
 */
export async function runWithScriptDriftRetry({ sourceText, runAttempt, extractText = (r) => r } = {}) {
  if (typeof runAttempt !== 'function') {
    throw new TypeError('runWithScriptDriftRetry requires runAttempt');
  }
  const first = await runAttempt({ attempt: 1, correctionPrompt: null });
  const firstDrift = detectCrossScriptDrift(sourceText, extractText(first));
  if (!firstDrift.drifted) {
    return { result: first, retried: false, drift: firstDrift };
  }
  const second = await runAttempt({ attempt: 2, correctionPrompt: firstDrift.correctionPrompt });
  const secondDrift = detectCrossScriptDrift(sourceText, extractText(second));
  return { result: second, retried: true, drift: secondDrift, initialDrift: firstDrift };
}

/**
 * Classifies deterministic consolidation / wiki errors that would fail the exact
 * same way on an immediate blind retry (context overflow, payload too large,
 * validation cap exceeded, stalled/deadline timeout on fixed batch).
 */
export function isNonRetryableConsolidationError(error) {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  if ([
    'ITEM_TOO_LONG',
    'SUMMARY_TOO_LONG',
    'LIST_LIMIT_EXCEEDED',
    'LOST_CITATIONS',
    'UNBOUND_CITATION',
    'INVALID_ENTITY_TYPE',
    'INVALID_SLUG',
    'INVALID_TITLE',
    'MEMORY_BUDGET',
    'MEMORY_INVALID',
    'CONTEXT_LENGTH_EXCEEDED',
    'PAYLOAD_TOO_LARGE',
    'DEADLINE_EXCEEDED',
    'CONSOLIDATION_STALLED',
  ].includes(code)) {
    return true;
  }
  const status = Number(error.status ?? error.statusCode);
  if (status === 413 || status === 422) return true;
  const msg = String(error.message || error).toLowerCase();
  return /context[_ ]length|maximum context|too many tokens|prompt is too long|payload too large|stalled|did not fit|exceeds? (?:the )?(?:max|token|byte) limit/i.test(msg);
}
