/**
 * Clean-room messaging channel pipeline helpers for DSH.dot:
 * - Persistent At-Most-Once outbound delivery guard (delivered / uncertain fencing)
 * - Strictly linear-time Markdown -> plain-text projection & Unicode-safe chunking
 * - Human-readable document filename resolution
 * - Mobile-safe OAuth URL guard (never leaks loopback callbacks to paired phones)
 */

import fs from 'node:fs';
import path from 'node:path';
import { publishPrivateFile, readOptional } from './dsh-storage.mjs';
import { sliceUnicodeSafe } from './text-hygiene.mjs';

const DEFAULT_MAX_DELIVERY_RECORDS = 200;
const FENCE_OPEN_RE = /^\s{0,3}(?:(`{3,})[^`\n]*|(~{3,}).*)$/;
const FENCE_CLOSE_RE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const ATX_HEADING_OPEN_RE = /^\s{0,3}(#{1,6})\s+/;
const BULLET_PREFIX_RE = /^(\s*)[*+-]\s+/;
const BLOCKQUOTE_PREFIX_RE = /^\s{0,3}>\s?/;
const REF_MARKER_RE = /\[\[ref:[A-Za-z0-9_.:/-]{1,80}\]\]/gu;
const GENERIC_DOC_BASENAMES = new Set([
  'latest',
  'document',
  'export',
  'content',
  'attachment',
  'file',
  'output',
  'untitled',
]);
const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '0.0.0.0',
]);

function pruneBoundedObject(entriesMap, limit) {
  const arr = [...entriesMap.entries()];
  if (arr.length <= limit) {
    return Object.fromEntries(arr);
  }
  const sliced = arr.slice(arr.length - limit);
  entriesMap.clear();
  for (const [k, v] of sliced) entriesMap.set(k, v);
  return Object.fromEntries(sliced);
}

/**
 * Persistent At-Most-Once delivery ledger preventing duplicate sends on ambiguous
 * process timeouts or post-dispatch failures.
 */
export class OutboundDeliveryGuard {
  #stateDir;
  #filePath;
  #maxRecords;
  #delivered = new Map();
  #uncertain = new Map();
  #inFlight = new Map();

  constructor(stateDir, { maxRecords = DEFAULT_MAX_DELIVERY_RECORDS } = {}) {
    if (!stateDir) throw new Error('OutboundDeliveryGuard requires stateDir');
    this.#stateDir = path.resolve(stateDir);
    this.#filePath = path.join(this.#stateDir, 'outbound-delivery.json');
    this.#maxRecords = Math.max(10, Number(maxRecords) || DEFAULT_MAX_DELIVERY_RECORDS);
    this.#load();
  }

  #load() {
    const raw = readOptional(() => {
      if (!fs.existsSync(this.#filePath)) return null;
      return JSON.parse(fs.readFileSync(this.#filePath, 'utf8'));
    }, null);
    if (!raw || typeof raw !== 'object') return;
    if (raw.delivered && typeof raw.delivered === 'object') {
      for (const [k, v] of Object.entries(raw.delivered)) {
        if (k && v && typeof v === 'object') this.#delivered.set(k, v);
      }
    }
    if (raw.uncertain && typeof raw.uncertain === 'object') {
      for (const [k, v] of Object.entries(raw.uncertain)) {
        if (k && v && typeof v === 'object' && !this.#delivered.has(k)) {
          this.#uncertain.set(k, v);
        }
      }
    }
  }

  #save() {
    const payload = {
      version: 1,
      delivered: pruneBoundedObject(this.#delivered, this.#maxRecords),
      uncertain: pruneBoundedObject(this.#uncertain, this.#maxRecords),
    };
    publishPrivateFile(this.#stateDir, this.#filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  hasDelivered(deliveryKey) {
    return this.#delivered.has(String(deliveryKey || ''));
  }

  hasUncertain(deliveryKey) {
    return this.#uncertain.has(String(deliveryKey || ''));
  }

  snapshot() {
    return {
      deliveredCount: this.#delivered.size,
      uncertainCount: this.#uncertain.size,
      delivered: Object.fromEntries(this.#delivered),
      uncertain: Object.fromEntries(this.#uncertain),
    };
  }

  async deliver({
    deliveryKey,
    sendFn,
    maxAttempts = 2,
    backoffMs = 400,
    nowMs = Date.now(),
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {}) {
    const key = String(deliveryKey || '').trim();
    if (!key) throw new Error('OutboundDeliveryGuard.deliver requires deliveryKey');
    if (typeof sendFn !== 'function') throw new TypeError('OutboundDeliveryGuard.deliver requires sendFn');

    if (this.#delivered.has(key)) {
      return { ok: true, outcome: 'deduplicated', retrySafe: true };
    }
    if (this.#uncertain.has(key)) {
      return { ok: false, outcome: 'uncertain_blocked', retrySafe: false };
    }
    if (this.#inFlight.has(key)) {
      await this.#inFlight.get(key).catch(() => null);
      if (this.#delivered.has(key)) return { ok: true, outcome: 'deduplicated', retrySafe: true };
      if (this.#uncertain.has(key)) return { ok: false, outcome: 'uncertain_blocked', retrySafe: false };
    }

    const attemptsCap = Math.max(1, Number(maxAttempts) || 1);
    const task = (async () => {
      for (let attempt = 1; attempt <= attemptsCap; attempt += 1) {
        let res;
        try {
          res = await sendFn({ attempt, deliveryKey: key });
        } catch (err) {
          if (err?.retrySafe === true && attempt < attemptsCap) {
            await sleepImpl(Math.max(0, Number(backoffMs) || 0) * attempt);
            continue;
          }
          if (err?.retrySafe === true) {
            return {
              ok: false,
              outcome: 'permanent_failed',
              retrySafe: true,
              error: String(err?.message || 'send_failed'),
              attempts: attempt,
            };
          }
          const stamp = new Date(Number(nowMs) || Date.now()).toISOString();
          const error = String(err?.message || 'uncertain_send_error');
          this.#uncertain.set(key, { at: stamp, outcome: 'uncertain', error });
          this.#save();
          return { ok: false, outcome: 'uncertain', retrySafe: false, error, attempts: attempt };
        }

        if (res?.ok === true) {
          const stamp = new Date(Number(nowMs) || Date.now()).toISOString();
          const outcome = res.outcome || 'sent';
          this.#delivered.set(key, { at: stamp, outcome });
          this.#save();
          return { ...res, ok: true, outcome, attempts: attempt };
        }

        if (res?.outcome === 'not_running') {
          return {
            ok: false,
            outcome: 'not_running',
            retrySafe: true,
            error: String(res?.error || 'transport_not_running'),
            attempts: attempt,
          };
        }

        if (res?.retrySafe !== true) {
          const stamp = new Date(Number(nowMs) || Date.now()).toISOString();
          const error = String(res?.error || 'uncertain_outcome');
          this.#uncertain.set(key, { at: stamp, outcome: 'uncertain', error });
          this.#save();
          return { ok: false, outcome: 'uncertain', retrySafe: false, error, attempts: attempt };
        }

        if (attempt < attemptsCap) {
          await sleepImpl(Math.max(0, Number(backoffMs) || 0) * attempt);
          continue;
        }
        return {
          ok: false,
          outcome: 'permanent_failed',
          retrySafe: true,
          error: String(res?.error || 'send_failed'),
          attempts: attempt,
        };
      }
      return { ok: false, outcome: 'permanent_failed', retrySafe: true, attempts: attemptsCap };
    })();

    this.#inFlight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.#inFlight.get(key) === task) {
        this.#inFlight.delete(key);
      }
    }
  }
}

/**
 * Parses an ATX Markdown heading (`## Title ##`) in strict O(n) time without
 * regex backtracking on trailing hashes or whitespace.
 */
export function parseAtxHeadingLinear(line) {
  const open = ATX_HEADING_OPEN_RE.exec(String(line || ''));
  if (!open) return null;
  let text = String(line).slice(open[0].length).trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  if (end < text.length && (end === 0 || /\s/.test(text[end - 1]))) {
    text = text.slice(0, end).trimEnd();
  }
  return { level: open[1].length, text };
}

function stripBalancedLinksLinear(text, includeLinkUrls) {
  const src = String(text || '');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const isImage = src[i] === '!' && src[i + 1] === '[';
    const bracketStart = isImage ? i + 1 : (src[i] === '[' ? i : -1);
    if (bracketStart < 0) {
      out += src[i];
      i += 1;
      continue;
    }
    const labelEnd = src.indexOf(']', bracketStart + 1);
    const lineBreak = src.indexOf('\n', bracketStart + 1);
    if (labelEnd < 0 || (lineBreak >= 0 && lineBreak < labelEnd) || src[labelEnd + 1] !== '(') {
      out += src[i];
      i += 1;
      continue;
    }
    // Check nested '[' inside label: if found, keep linear advance.
    const nestedOpen = src.indexOf('[', bracketStart + 1);
    if (nestedOpen >= 0 && nestedOpen < labelEnd) {
      out += src[i];
      i += 1;
      continue;
    }
    let j = labelEnd + 2;
    while (j < src.length && (src[j] === ' ' || src[j] === '\t')) j += 1;
    let url = '';
    let closedAt = -1;
    if (src[j] === '<') {
      const gt = src.indexOf('>', j + 1);
      if (gt > j && src.indexOf('\n', j + 1) === -1) {
        url = src.slice(j + 1, gt).trim();
        let after = gt + 1;
        while (after < src.length && (src[after] === ' ' || src[after] === '\t')) after += 1;
        if (src[after] === ')') closedAt = after;
      }
    } else {
      let depth = 0;
      const urlStart = j;
      while (j < src.length) {
        const ch = src[j];
        if (ch === '\n' || ch === '\r') break;
        if (ch === '(') {
          if (depth >= 1) break;
          depth += 1;
          j += 1;
          continue;
        }
        if (ch === ')') {
          if (depth === 0) {
            url = src.slice(urlStart, j).trim();
            closedAt = j;
            break;
          }
          depth -= 1;
          j += 1;
          continue;
        }
        if (ch === ' ' || ch === '\t') {
          url = src.slice(urlStart, j).trim();
          // Skip optional "title" before ')'
          let k = j + 1;
          while (k < src.length && src[k] !== ')' && src[k] !== '\n') k += 1;
          if (src[k] === ')') closedAt = k;
          break;
        }
        j += 1;
      }
    }
    if (closedAt < 0 || !url) {
      out += src[i];
      i += 1;
      continue;
    }
    const label = src.slice(bracketStart + 1, labelEnd).trim();
    if (!label || label === url) {
      out += isImage ? '' : url;
    } else {
      out += includeLinkUrls ? `${label} (${url})` : label;
    }
    i = closedAt + 1;
  }
  return out;
}

function stripDelimitedEmphasisLinear(text, marker) {
  const src = String(text || '');
  const len = marker.length;
  const parts = [];
  let i = 0;
  while (i < src.length) {
    const start = src.indexOf(marker, i);
    if (start < 0) {
      parts.push(src.slice(i));
      break;
    }
    parts.push(src.slice(i, start));
    const afterOpen = start + len;
    if (afterOpen >= src.length || /\s/.test(src[afterOpen])) {
      parts.push(marker);
      i = afterOpen;
      continue;
    }
    if (len === 1 && (marker === '*' || marker === '_') && start > 0 && /[\w]/.test(src[start - 1])) {
      parts.push(marker);
      i = afterOpen;
      continue;
    }
    let searchFrom = afterOpen;
    let close = -1;
    while (searchFrom < src.length) {
      const candidate = src.indexOf(marker, searchFrom);
      if (candidate < 0) break;
      if (candidate > afterOpen && !/\s/.test(src[candidate - 1])) {
        if (len === 1 && (marker === '*' || marker === '_') && candidate + 1 < src.length && /[\w]/.test(src[candidate + 1])) {
          searchFrom = candidate + 1;
          continue;
        }
        close = candidate;
        break;
      }
      searchFrom = candidate + 1;
    }
    if (close < 0) {
      // No valid closing marker on this line; emit rest of text verbatim in O(1) extra work.
      parts.push(src.slice(start));
      break;
    }
    parts.push(src.slice(afterOpen, close));
    i = close + len;
  }
  return parts.join('');
}

function formatInlinePlainLinear(line, includeLinkUrls) {
  const src = String(line || '').replace(REF_MARKER_RE, '');
  let out = '';
  let i = 0;
  let buf = '';

  const flushPlain = () => {
    if (!buf) return;
    let seg = stripBalancedLinksLinear(buf, includeLinkUrls);
    seg = stripDelimitedEmphasisLinear(seg, '**');
    seg = stripDelimitedEmphasisLinear(seg, '__');
    seg = stripDelimitedEmphasisLinear(seg, '~~');
    seg = stripDelimitedEmphasisLinear(seg, '*');
    seg = stripDelimitedEmphasisLinear(seg, '_');
    out += seg;
    buf = '';
  };

  while (i < src.length) {
    if (src[i] !== '`') {
      buf += src[i];
      i += 1;
      continue;
    }
    let runLen = 1;
    while (i + runLen < src.length && src[i + runLen] === '`') runLen += 1;
    const delim = '`'.repeat(runLen);
    // Find matching closing backtick run of exact length runLen
    let searchFrom = i + runLen;
    let closeAt = -1;
    while (searchFrom < src.length) {
      const found = src.indexOf(delim, searchFrom);
      if (found < 0) break;
      const prevBacktick = found > 0 && src[found - 1] === '`';
      const nextBacktick = found + runLen < src.length && src[found + runLen] === '`';
      if (!prevBacktick && !nextBacktick) {
        closeAt = found;
        break;
      }
      searchFrom = found + 1;
    }
    if (closeAt < 0) {
      buf += delim;
      i += runLen;
      continue;
    }
    flushPlain();
    out += src.slice(i + runLen, closeAt);
    i = closeAt + runLen;
  }
  flushPlain();
  return out;
}

/**
 * Converts Markdown into clean plain text in strict O(n) linear time,
 * stripping internal `[[ref:...]]` markers and Markdown syntax without losing content.
 */
export function toChannelPlainText(markdown, { includeLinkUrls = true } = {}) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;

  for (const rawLine of lines) {
    if (fence) {
      const close = FENCE_CLOSE_RE.exec(rawLine);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = null;
      } else {
        out.push(rawLine);
      }
      continue;
    }
    const open = FENCE_OPEN_RE.exec(rawLine);
    if (open) {
      fence = open[1] || open[2];
      continue;
    }
    const heading = parseAtxHeadingLinear(rawLine);
    if (heading) {
      out.push(formatInlinePlainLinear(heading.text, includeLinkUrls));
      continue;
    }
    let line = rawLine.replace(BLOCKQUOTE_PREFIX_RE, '');
    line = line.replace(BULLET_PREFIX_RE, '$1• ');
    out.push(formatInlinePlainLinear(line, includeLinkUrls));
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits plain text into chunks `<= maxChars`, preserving paragraph, line,
 * sentence boundaries, and UTF-16 surrogate pairs.
 */
export function splitChannelChunks(text, maxChars = 1800) {
  const clean = String(text ?? '').trim();
  if (!clean) return [];
  const cap = Math.max(64, Number(maxChars) || 1800);
  if (clean.length <= cap) return [clean];

  const chunks = [];
  let remaining = clean;
  while (remaining.length > cap) {
    const window = sliceUnicodeSafe(remaining, cap);
    let cut = -1;

    const para = window.lastIndexOf('\n\n');
    if (para >= cap * 0.4) cut = para;

    if (cut < 0) {
      const line = window.lastIndexOf('\n');
      if (line >= cap * 0.45) cut = line;
    }

    if (cut < 0) {
      let bestSent = -1;
      for (let idx = window.length - 1; idx >= Math.floor(cap * 0.45); idx -= 1) {
        const ch = window[idx];
        if (ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '!' || ch === '?') {
          bestSent = idx + 1;
          break;
        }
      }
      if (bestSent > 0) cut = bestSent;
    }

    const piece = cut > 0 ? remaining.slice(0, cut).trim() : window.trim();
    if (piece) chunks.push(piece);
    const consumed = cut > 0 ? cut : window.length;
    remaining = remaining.slice(consumed).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Chooses a readable document filename instead of generic stubs like `latest.md`.
 */
export function chooseReadableDocumentFilename(downloadedFilename, label, fallbackExt = 'md') {
  const sanitizeChars = (raw) => Array.from(String(raw || ''), (ch) => {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || '/\\:*?"<>|'.includes(ch)) return '_';
    return ch;
  }).join('').replace(/\s+/g, ' ').trim();

  const dlClean = sanitizeChars(path.basename(String(downloadedFilename || '').replace(/\\/g, '/')));
  const dlExt = path.extname(dlClean);
  const dlBase = (dlExt ? dlClean.slice(0, -dlExt.length) : dlClean).trim();

  // Preserve full human label context by mapping slashes to '_' instead of basename-truncating.
  const labelClean = sanitizeChars(label);
  const labelExt = path.extname(labelClean);
  const labelBase = (labelExt ? labelClean.slice(0, -labelExt.length) : labelClean).trim();

  const isGeneric = !dlBase || GENERIC_DOC_BASENAMES.has(dlBase.toLowerCase());
  const chosenBase = (isGeneric && labelBase) ? labelBase : (dlBase || labelBase || 'document');
  const safeBase = chosenBase === '.' || chosenBase === '..' ? 'document' : chosenBase;

  const cleanFallbackExt = String(fallbackExt || 'md').replace(/^\.+/, '').replace(/[^a-zA-Z0-9]/g, '') || 'md';
  const chosenExt = dlExt || labelExt || `.${cleanFallbackExt}`;
  const full = `${safeBase}${chosenExt}`;
  if (full.length <= 160) return full;
  return `${sliceUnicodeSafe(safeBase, Math.max(16, 160 - chosenExt.length))}${chosenExt}`;
}

/**
 * Blocks loopback/non-HTTPS OAuth callback URLs from ever being presented to a paired mobile client.
 */
export function sanitizeRemoteAuthUrl(rawUrl) {
  const text = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!text) {
    return {
      safe: false,
      url: null,
      reason: 'invalid_auth_url',
      hint: '请在电脑端 DSH Dot「连接」页完成授权',
    };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return {
      safe: false,
      url: null,
      reason: 'invalid_auth_url',
      hint: '请在电脑端 DSH Dot「连接」页完成授权',
    };
  }
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')) {
    return {
      safe: false,
      url: null,
      reason: 'loopback_oauth_not_reachable_from_mobile',
      hint: '请在电脑端 DSH Dot「连接」页完成授权',
    };
  }
  if (parsed.protocol !== 'https:') {
    return {
      safe: false,
      url: null,
      reason: 'non_https_auth_url',
      hint: '请在电脑端 DSH Dot「连接」页完成授权',
    };
  }
  return {
    safe: true,
    url: parsed.toString(),
    reason: null,
    hint: null,
  };
}
