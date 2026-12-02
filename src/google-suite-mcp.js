/** Official Google Workspace remote MCP reads & writes (with Gmail REST for full inbox fidelity).
 * Maintains bounded read-only & approval-gated write contracts; no arbitrary discovery.
 */
import { randomBytes } from 'node:crypto';
import { validateContextCall } from './context-contracts.js';
import { withAuthDiagnostic } from './auth-diagnostics.js';
import { safeGoogleReadDiagnostic } from './google-suite-rest.js';

const PROTOCOL_VERSION = '2025-03-26';
const MAX_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * MAX_BYTES;
const MAX_TEXT = 16000;
const REQUEST_MS = 20000;
const GMAIL_HISTORY_PAGE_SIZE = 500;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const CODES = new Set([
  'CONTEXT_ARGUMENTS_INVALID',
  'CONTEXT_CANCELLED',
  'CONTEXT_AUTH_REQUIRED',
  'CONTEXT_ACCOUNT_REQUIRED',
  'CONTEXT_ABORTED',
  'CONTEXT_TIMEOUT',
  'CONTEXT_CLOSED',
  'CONTEXT_HTTP_ERROR',
  'CONTEXT_REDIRECT',
  'CONTEXT_PROTOCOL_INVALID',
  'CONTEXT_RESPONSE_TOO_LARGE',
  'CONTEXT_CREDENTIALS_CHANGED',
  'CONTEXT_APPROVAL_REQUIRED',
]);

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const statusNumber = (v) => (Number.isInteger(v) && v >= 0 && v <= 599 ? v : null);
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,512}$/u.test(v);
const clean = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '') : '');

function clipped(value, maximum, coverage) {
  const v = clean(value);
  if (v.length > maximum) coverage.truncated = true;
  return v.slice(0, maximum);
}

function officialLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || CONTROL.test(value)) return undefined;
  try {
    const u = new URL(value);
    if (
      u.protocol === 'https:'
      && !u.username
      && !u.password
      && !u.port
      && ['drive.google.com', 'docs.google.com', 'mail.google.com'].includes(u.hostname)
      && ![...u.searchParams.keys()].some((k) => /token|auth|secret|credential|signature|key/i.test(k))
    ) {
      return u.href;
    }
  } catch {}
  return undefined;
}

const STREAM_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

function knownStreamNetworkError(value, depth = 0, seen = new Set()) {
  if (!value || typeof value !== 'object' || depth >= 4 || seen.has(value)) return false;
  seen.add(value);
  if (STREAM_NETWORK_CODES.has(value.code)) return true;
  return value instanceof TypeError && value.cause ? knownStreamNetworkError(value.cause, depth + 1, seen) : false;
}

const error = (code, previous, diagnostic) => {
  const result = Object.assign(new Error(code), { code });
  if (Number.isInteger(previous?.status)) result.status = previous.status;
  const readDiagnostic = safeGoogleReadDiagnostic(diagnostic ?? previous?.readDiagnostic);
  if (readDiagnostic) result.readDiagnostic = readDiagnostic;
  return code === 'CONTEXT_AUTH_REQUIRED' && previous?.authDiagnostic
    ? withAuthDiagnostic(result, previous.authDiagnostic)
    : result;
};
const fail = (code) => { throw error(code); };
const readFail = (code, operation, stage, reason, status = null) => {
  const err = error(code, null, { operation, stage, reason, ...(Number.isInteger(status) ? { responseStatus: status } : {}) });
  if (Number.isInteger(status)) err.status = status;
  throw err;
};

function responseDiagnostic(response) {
  const responseShape = response == null ? 'missing' : typeof response === 'object' ? 'object' : 'other';
  const status = responseShape === 'object' ? response?.status : undefined;
  const headers = responseShape === 'object' ? response?.headers : undefined;
  const body = responseShape === 'object' ? response?.body : undefined;
  return {
    responseStatus: statusNumber(status),
    bodyShape: body === undefined ? 'missing' : body === null ? 'null' : typeof body?.getReader === 'function' ? 'stream' : 'other',
    headersShape: headers === undefined ? 'missing' : typeof headers?.get === 'function' ? 'get' : 'other',
    responseShape,
  };
}

const str = { type: 'string', minLength: 1, maxLength: 512 };
const ident = { ...str, pattern: '^[A-Za-z0-9_-]{1,512}$' };
const fixed = (v) => ({ enum: [v] });
const page = { type: 'integer', minimum: 1, maximum: 10 };
const tool = (name, properties) => ({
  name,
  inputSchema: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties },
});

function recentDriveQuery(query) {
  const m = /^modifiedTime >= '(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)' and modifiedTime <= '(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)'$/.exec(query);
  if (!m) return false;
  const from = Date.parse(m[1]);
  const to = Date.parse(m[2]);
  return (
    Number.isFinite(from)
    && Number.isFinite(to)
    && new Date(from).toISOString() === m[1]
    && new Date(to).toISOString() === m[2]
    && to > from
    && to - from <= 7 * 86400000
  );
}

const CATALOGS = {
  gmail: [
    tool('search_threads', { query: { ...str, maxLength: 500 }, pageSize: { type: 'integer', minimum: 1, maximum: 30 }, includeTrash: fixed(false), view: fixed('THREAD_VIEW_METADATA_ONLY') }),
    tool('get_message', { messageId: ident, messageFormat: fixed('FULL_CONTENT') }),
  ],
  drive: [
    tool('search_files', { query: { ...str, maxLength: 1100 }, pageSize: page, excludeContentSnippets: fixed(true) }),
    tool('read_file_content', { fileId: ident, includeComments: fixed(false) }),
  ],
  docs: [tool('read_doc', { documentId: ident, commentsIncluded: fixed(false) })],
  sheets: [tool('get_values', { spreadsheetId: ident, range: { ...str, maxLength: 180 } })],
  slides: [tool('read_presentation', { presentationId: ident, fields: fixed(['presentationId', 'title', 'slides.pageElements(objectId,shape.text)']), commentsIncluded: fixed(false) })],
};

function rangeSize(value) {
  const m = /^(?:(?:'[^'\r\n]+(?:''[^'\r\n]*)*'|[\p{L}\p{N}_ .-]+)!)?([A-Z]{1,3})([1-9]\d{0,5})(?::([A-Z]{1,3})([1-9]\d{0,5}))?$/u.exec(value);
  if (!m) fail('CONTEXT_ARGUMENTS_INVALID');
  const col = (s) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const width = col(m[3] || m[1]) - col(m[1]) + 1;
  const height = Number(m[4] || m[2]) - Number(m[2]) + 1;
  if (width < 1 || height < 1 || width > 26 || height > 200 || width * height > 2000) fail('CONTEXT_ARGUMENTS_INVALID');
  return { width, height };
}

const WRITE_SOURCES = {
  gmail: new Set(['create_draft', 'send_message']),
  docs: new Set(['update_doc', 'append_doc_text']),
  sheets: new Set(['update_values', 'append_values']),
  slides: new Set(['update_presentation', 'append_slide_text']),
};

const safeTextArg = (v, max = MAX_TEXT) => (
  typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v)
);

function validateBatchRequests(reqs) {
  if (!Array.isArray(reqs) || reqs.length < 1 || reqs.length > 50 || reqs.some((r) => !plain(r))) {
    fail('CONTEXT_ARGUMENTS_INVALID');
  }
}

function validateWrite(source, name, args) {
  if (!plain(args) || !WRITE_SOURCES[source]?.has(name)) fail('CONTEXT_ARGUMENTS_INVALID');
  if (source === 'gmail') {
    if (Object.keys(args).some((k) => !['to', 'subject', 'body', 'threadId'].includes(k))) fail('CONTEXT_ARGUMENTS_INVALID');
    if (!safeTextArg(args.to, 500) || CONTROL.test(args.to) || /[\r\n]/.test(args.to) || !args.to.includes('@')) fail('CONTEXT_ARGUMENTS_INVALID');
    if (!safeTextArg(args.subject, 500) || CONTROL.test(args.subject) || /[\r\n]/.test(args.subject)) fail('CONTEXT_ARGUMENTS_INVALID');
    if (!safeTextArg(args.body, MAX_TEXT)) fail('CONTEXT_ARGUMENTS_INVALID');
    if (args.threadId !== undefined && !validId(args.threadId)) fail('CONTEXT_ARGUMENTS_INVALID');
    return structuredClone(args);
  }
  if (name === 'append_doc_text') {
    if (Object.keys(args).some((k) => !['documentId', 'text'].includes(k)) || !validId(args.documentId) || !safeTextArg(args.text, MAX_TEXT)) {
      fail('CONTEXT_ARGUMENTS_INVALID');
    }
    return structuredClone(args);
  }
  if (name === 'update_doc') {
    if (Object.keys(args).some((k) => !['documentId', 'requests', 'writeControl'].includes(k)) || !validId(args.documentId)) {
      fail('CONTEXT_ARGUMENTS_INVALID');
    }
    validateBatchRequests(args.requests);
    if (args.writeControl !== undefined && !plain(args.writeControl)) fail('CONTEXT_ARGUMENTS_INVALID');
    return structuredClone(args);
  }
  if (name === 'update_values' || name === 'append_values') {
    if (Object.keys(args).some((k) => !['spreadsheetId', 'range', 'values'].includes(k)) || !validId(args.spreadsheetId) || typeof args.range !== 'string') {
      fail('CONTEXT_ARGUMENTS_INVALID');
    }
    const bounds = rangeSize(args.range);
    if (!Array.isArray(args.values) || !args.values.length || args.values.length > bounds.height) fail('CONTEXT_ARGUMENTS_INVALID');
    for (const row of args.values) {
      if (!Array.isArray(row) || row.length > bounds.width) fail('CONTEXT_ARGUMENTS_INVALID');
      for (const cell of row) {
        if (!['string', 'number', 'boolean'].includes(typeof cell)) fail('CONTEXT_ARGUMENTS_INVALID');
        if (typeof cell === 'string' && cell.length > 2000) fail('CONTEXT_ARGUMENTS_INVALID');
      }
    }
    return structuredClone(args);
  }
  if (name === 'append_slide_text') {
    if (Object.keys(args).some((k) => !['presentationId', 'text', 'slideId', 'objectId'].includes(k)) || !validId(args.presentationId) || !safeTextArg(args.text, MAX_TEXT)) {
      fail('CONTEXT_ARGUMENTS_INVALID');
    }
    if (args.slideId !== undefined && !validId(args.slideId)) fail('CONTEXT_ARGUMENTS_INVALID');
    if (args.objectId !== undefined && !validId(args.objectId)) fail('CONTEXT_ARGUMENTS_INVALID');
    return structuredClone(args);
  }
  if (name === 'update_presentation') {
    if (Object.keys(args).some((k) => !['presentationId', 'requests', 'writeControl'].includes(k)) || !validId(args.presentationId)) {
      fail('CONTEXT_ARGUMENTS_INVALID');
    }
    validateBatchRequests(args.requests);
    if (args.writeControl !== undefined && !plain(args.writeControl)) fail('CONTEXT_ARGUMENTS_INVALID');
    return structuredClone(args);
  }
  fail('CONTEXT_ARGUMENTS_INVALID');
}

function isWriteCall(source, name) {
  return Boolean(WRITE_SOURCES[source]?.has(name));
}

function validate(source, name, args) {
  if (!Object.hasOwn(CATALOGS, source) || !plain(args)) fail('CONTEXT_ARGUMENTS_INVALID');
  if (isWriteCall(source, name)) return validateWrite(source, name, args);
  try { validateContextCall({ name, args }, { tools: CATALOGS[source] }); } catch { fail('CONTEXT_ARGUMENTS_INVALID'); }
  if (name === 'search_threads' && (CONTROL.test(args.query) || !args.query.trim())) fail('CONTEXT_ARGUMENTS_INVALID');
  if (name === 'search_files' && !/^title contains '(?:[^'\\\u0000-\u001f\u007f]|\\['\\])*'$/u.test(args.query) && !recentDriveQuery(args.query)) fail('CONTEXT_ARGUMENTS_INVALID');
  if (name === 'get_values') rangeSize(args.range);
  return structuredClone(args);
}

function wait(promise, signal) {
  const aborted = () => error(signal.reason === 'suite-timeout' ? 'CONTEXT_TIMEOUT' : 'CONTEXT_ABORTED');
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(aborted()); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener('abort', abort); signal.aborted ? abort() : resolve(v); },
      (e) => { signal.removeEventListener('abort', abort); signal.aborted ? abort() : reject(e); },
    );
  });
}

function cancelled(settings) {
  if (typeof settings.authorize !== 'function' || typeof settings.authorizeSync !== 'function') fail('CONTEXT_CANCELLED');
  let allowed;
  try { allowed = settings.authorizeSync(); } catch { fail('CONTEXT_CANCELLED'); }
  if (allowed !== true) fail('CONTEXT_CANCELLED');
}

async function authorized(settings, signal) {
  if (typeof settings.authorize !== 'function' || typeof settings.authorizeSync !== 'function') fail('CONTEXT_CANCELLED');
  try {
    if (await wait(Promise.resolve().then(() => settings.authorize()), signal) === false) fail('CONTEXT_CANCELLED');
  } catch (e) {
    if (CODES.has(e?.code)) throw error(e.code);
    fail('CONTEXT_CANCELLED');
  }
  return true;
}

function parseSseResult(rawText, expectedId, operation) {
  const events = rawText.split(/\r?\n\r?\n/);
  const payloads = [];
  for (const chunk of events) {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (!dataLines.length) continue;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') continue;
    try {
      payloads.push(JSON.parse(joined));
    } catch {
      readFail('CONTEXT_PROTOCOL_INVALID', operation, 'json_parse', 'json_invalid');
    }
  }
  if (!payloads.length) readFail('CONTEXT_PROTOCOL_INVALID', operation, 'json_parse', 'json_invalid');
  if (expectedId !== undefined && expectedId !== null) {
    const match = payloads.find((p) => plain(p) && p.id === expectedId);
    if (match) return match;
  }
  return payloads[payloads.length - 1];
}

async function readMcpHttpBody(response, signal, budget, expectedId, operation, isNotification = false) {
  const cancel = () => { try { void response?.body?.cancel().catch(() => {}); } catch {} };
  if (!response || typeof response.status !== 'number' || typeof response.headers?.get !== 'function') {
    readFail('CONTEXT_PROTOCOL_INVALID', operation, 'response_headers', 'response_shape');
  }
  if (signal.aborted) { cancel(); fail('CONTEXT_ABORTED'); }
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    cancel();
    readFail('CONTEXT_REDIRECT', operation, 'response_headers', 'redirect');
  }
  if ([401, 403].includes(response.status)) {
    cancel();
    readFail('CONTEXT_AUTH_REQUIRED', operation, 'response_headers', 'http_status', response.status);
  }
  if (!response.ok) {
    cancel();
    readFail('CONTEXT_HTTP_ERROR', operation, 'response_headers', 'http_status', response.status);
  }
  if (isNotification && response.status === 202) {
    cancel();
    return null;
  }
  if (typeof response.body?.getReader !== 'function') {
    if (isNotification) return null;
    readFail('CONTEXT_PROTOCOL_INVALID', operation, 'body_read', 'response_shape');
  }
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!isNotification && !['application/json', 'text/event-stream'].includes(type)) {
    cancel();
    readFail('CONTEXT_PROTOCOL_INVALID', operation, 'response_headers', 'content_type');
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && (length > MAX_BYTES || budget.bytes + length > MAX_TOTAL_BYTES)) {
    cancel();
    readFail('CONTEXT_RESPONSE_TOO_LARGE', operation, 'response_headers', 'size_limit');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      let part;
      try {
        part = await wait(reader.read(), signal);
      } catch (failure) {
        const code = CODES.has(failure?.code)
          ? failure.code
          : knownStreamNetworkError(failure)
            ? 'CONTEXT_HTTP_ERROR'
            : 'CONTEXT_PROTOCOL_INVALID';
        throw error(code, failure, { operation, stage: 'body_read', reason: 'stream_failed' });
      }
      if (part.done) break;
      bytes += part.value.byteLength;
      budget.bytes += part.value.byteLength;
      if (bytes > MAX_BYTES || budget.bytes > MAX_TOTAL_BYTES) {
        readFail('CONTEXT_RESPONSE_TOO_LARGE', operation, 'body_read', 'size_limit');
      }
      try {
        text += decoder.decode(part.value, { stream: true });
      } catch {
        readFail('CONTEXT_PROTOCOL_INVALID', operation, 'utf8_decode', 'utf8_invalid');
      }
    }
    try {
      text += decoder.decode();
    } catch {
      readFail('CONTEXT_PROTOCOL_INVALID', operation, 'utf8_decode', 'utf8_invalid');
    }
    if (!text.trim()) return null;
    if (type === 'text/event-stream') return parseSseResult(text, expectedId, operation);
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && expectedId !== undefined && expectedId !== null) {
        return parsed.find((p) => plain(p) && p.id === expectedId) ?? parsed[parsed.length - 1];
      }
      return parsed;
    } catch {
      readFail('CONTEXT_PROTOCOL_INVALID', operation, 'json_parse', 'json_invalid');
    }
  } finally {
    cancel();
    try { reader.releaseLock(); } catch {}
  }
}

function unwrapMcpToolResult(result, operation) {
  if (!plain(result)) readFail('CONTEXT_PROTOCOL_INVALID', operation, 'json_parse', 'response_shape');
  if (result.isError === true) {
    const errText = typeof result.content?.[0]?.text === 'string' ? result.content[0].text : '';
    if (/permission|unauthoriz|scope|developer preview|auth/i.test(errText)) {
      readFail('CONTEXT_AUTH_REQUIRED', operation, 'response_headers', 'http_status');
    }
    readFail('CONTEXT_HTTP_ERROR', operation, 'response_headers', 'http_status');
  }
  if (plain(result.structuredContent)) return result.structuredContent;
  const text = result.content?.[0]?.text;
  if (typeof text === 'string' && text.trim()) {
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }
  return {};
}

function formatIsoHeader(raw) {
  if (typeof raw?.date === 'string' && Number.isFinite(Date.parse(raw.date))) {
    return new Date(Date.parse(raw.date)).toISOString();
  }
  if (typeof raw?.internalDate === 'string' && /^\d{1,15}$/u.test(raw.internalDate)) {
    const d = new Date(Number(raw.internalDate));
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  return undefined;
}

function formatSender(raw) {
  const sender = typeof raw?.sender === 'string' ? raw.sender.trim() : '';
  const names = Array.isArray(raw?.addressDisplayNames) ? raw.addressDisplayNames : [];
  const hit = names.find((n) => n?.emailAddress && n.emailAddress.toLowerCase() === sender.toLowerCase());
  return hit?.displayName ? `${hit.displayName} <${hit.emailAddress}>` : sender;
}

function projectGmailMsg(raw, expectedId, full, coverage) {
  if (!plain(raw) || !validId(raw.id) || (expectedId && raw.id !== expectedId)) {
    readFail('CONTEXT_PROTOCOL_INVALID', full ? 'gmail_read' : 'gmail_metadata', 'message_shape', 'message_invalid');
  }
  const row = { id: raw.id, snippet: clipped(raw.snippet ?? '', 1200, coverage) };
  const receivedAt = formatIsoHeader(raw);
  if (receivedAt) row.receivedAt = receivedAt;
  if (validId(raw.threadId)) row.threadId = raw.threadId;
  const from = formatSender(raw);
  const headers = [];
  if (typeof raw.subject === 'string') headers.push({ name: 'Subject', value: clipped(raw.subject, 1000, coverage) });
  if (from) headers.push({ name: 'From', value: clipped(from, 1000, coverage) });
  if (typeof raw.date === 'string' && raw.date) headers.push({ name: 'Date', value: clipped(raw.date, 200, coverage) });
  row.payload = { headers };
  if (!full) return row;
  const bodySrc = typeof raw.plaintextBody === 'string' && raw.plaintextBody
    ? raw.plaintextBody
    : typeof raw.body === 'string'
      ? raw.body
      : row.snippet;
  row.plaintextBody = clipped(bodySrc, MAX_TEXT, coverage);
  row.content_truncated = coverage.truncated;
  return row;
}

function extractTextDeep(node, chunks = [], depth = 0) {
  if (depth > 20 || node == null) return chunks;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (trimmed) chunks.push(trimmed);
    return chunks;
  }
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 500)) extractTextDeep(item, chunks, depth + 1);
    return chunks;
  }
  if (typeof node === 'object') {
    if (typeof node.content === 'string') {
      extractTextDeep(node.content, chunks, depth + 1);
    } else if (typeof node.text === 'string') {
      extractTextDeep(node.text, chunks, depth + 1);
    } else {
      for (const key of ['title', 'body', 'tabs', 'documentTab', 'slides', 'pageElements', 'shape', 'text', 'textElements', 'textRun', 'paragraph', 'elements', 'table', 'tableRows', 'tableCells', 'content']) {
        if (Object.hasOwn(node, key)) extractTextDeep(node[key], chunks, depth + 1);
      }
    }
  }
  return chunks;
}

function projectDriveFile(raw, expectedId, coverage) {
  const title = raw?.title ?? raw?.name;
  if (!plain(raw) || !validId(raw.id) || (expectedId && raw.id !== expectedId) || typeof title !== 'string') {
    fail('CONTEXT_PROTOCOL_INVALID');
  }
  const mime = typeof raw.mimeType === 'string' && raw.mimeType.length <= 200 ? raw.mimeType : 'application/octet-stream';
  const row = { id: raw.id, name: clipped(title, 500, coverage), mimeType: mime };
  if (typeof raw.modifiedTime === 'string' && raw.modifiedTime.length <= 60 && Number.isFinite(Date.parse(raw.modifiedTime))) {
    row.modifiedTime = raw.modifiedTime;
  }
  const link = officialLink(raw.viewUrl ?? raw.webViewLink);
  if (link) row.webViewLink = link;
  return row;
}

function projectGmailRestMsg(raw, expectedId, full, coverage, accountEmail) {
  if (!plain(raw) || !validId(raw.id) || (expectedId && raw.id !== expectedId)) {
    readFail('CONTEXT_PROTOCOL_INVALID', full ? 'gmail_read' : 'gmail_metadata', 'message_shape', 'message_invalid');
  }
  const row = { id: raw.id, snippet: clipped(raw.snippet ?? '', 1200, coverage) };
  if (typeof accountEmail === 'string' && accountEmail) row.accountEmail = accountEmail;
  if (typeof raw.internalDate === 'string' && /^\d{1,15}$/u.test(raw.internalDate)) {
    const d = new Date(Number(raw.internalDate));
    if (Number.isFinite(d.getTime())) row.receivedAt = d.toISOString();
  }
  if (validId(raw.threadId)) row.threadId = raw.threadId;
  const headers = Array.isArray(raw.payload?.headers) ? raw.payload.headers : [];
  if (headers.length > 100) coverage.truncated = true;
  row.payload = {
    headers: headers
      .slice(0, 100)
      .filter((h) => plain(h) && typeof h.name === 'string' && ['subject', 'from', 'date'].includes(h.name.toLowerCase()) && typeof h.value === 'string')
      .slice(0, 3)
      .map((h) => ({ name: h.name, value: clipped(h.value, 1000, coverage) })),
  };
  if (!full) return row;
  let parts = 0;
  const texts = [];
  const visit = (p, depth) => {
    if (!plain(p)) return;
    if (depth > 12 || ++parts > 200) { coverage.truncated = true; return; }
    if (p.filename || p.body?.attachmentId) { coverage.truncated = true; return; }
    if (p.mimeType === 'text/plain' && typeof p.body?.data === 'string') {
      if (!/^[A-Za-z0-9_-]*={0,2}$/u.test(p.body.data) || p.body.data.length > MAX_BYTES) {
        readFail('CONTEXT_PROTOCOL_INVALID', 'gmail_read', 'message_shape', 'message_invalid');
      }
      try {
        texts.push(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(p.body.data, 'base64url')));
      } catch {
        readFail('CONTEXT_PROTOCOL_INVALID', 'gmail_read', 'message_shape', 'message_invalid');
      }
    } else if (p.mimeType === 'text/html') {
      coverage.truncated = true;
    }
    if (Array.isArray(p.parts)) {
      if (p.parts.length > 200) coverage.truncated = true;
      for (const child of p.parts.slice(0, 200)) visit(child, depth + 1);
    }
  };
  visit(raw.payload, 0);
  if (!texts.length) coverage.truncated = true;
  row.plaintextBody = clipped(texts.length ? texts.join('\n') : row.snippet, MAX_TEXT, coverage);
  row.content_truncated = coverage.truncated;
  return row;
}

function projectGmailHistory(value) {
  if (!plain(value) || Object.hasOwn(value, 'error')) return null;
  const { history = [], nextPageToken = '' } = value;
  if (!Array.isArray(history) || history.length > GMAIL_HISTORY_PAGE_SIZE || typeof nextPageToken !== 'string') return null;
  const ids = new Set();
  for (const record of history) {
    if (!plain(record)) return null;
    const { messagesAdded = [] } = record;
    if (!Array.isArray(messagesAdded)) return null;
    for (const addition of messagesAdded) {
      if (!plain(addition) || !plain(addition.message)) return null;
      const { id } = addition.message;
      if (typeof id !== 'string' || !id) return null;
      ids.add(id);
    }
  }
  return { count: ids.size, hasMore: Boolean(nextPageToken) };
}

function buildGmailMimeRaw({ to, subject, body }) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
  const encodedBody = Buffer.from(body, 'utf8').toString('base64');
  const mime = [
    `To: ${to}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    encodedBody,
  ].join('\r\n');
  return Buffer.from(mime, 'utf8').toString('base64url');
}

export function createGoogleSuiteMcp({
  getToken,
  listAccounts,
  fetch: fetchImpl = globalThis.fetch,
  clock = () => new Date(),
  useSelfEndpoint = true,
} = {}) {
  let closed = false;
  const active = new Set();
  const sessions = new Map();
  const messageAccountCache = new Map();
  let nextRpcId = 1;

  const cacheMessageAccount = (msgId, accountId) => {
    if (!msgId || !accountId) return;
    if (messageAccountCache.size >= 500) {
      const oldest = messageAccountCache.keys().next().value;
      if (oldest !== undefined) messageAccountCache.delete(oldest);
    }
    messageAccountCache.set(msgId, accountId);
  };

  const endpointFor = (server, write = false) => {
    const map = {
      gmail: useSelfEndpoint && !write ? 'https://gmailmcp.googleapis.com/mcp/v1self' : 'https://gmailmcp.googleapis.com/mcp/v1',
      drive: useSelfEndpoint && !write ? 'https://drivemcp.googleapis.com/mcp/v1self' : 'https://drivemcp.googleapis.com/mcp/v1',
      docs: 'https://docsmcp.googleapis.com/mcp/v1',
      sheets: 'https://sheetsmcp.googleapis.com/mcp/v1',
      slides: 'https://slidesmcp.googleapis.com/mcp/v1',
    };
    const url = map[server];
    if (!url) fail('CONTEXT_ARGUMENTS_INVALID');
    return url;
  };

  function resolveTargets(source, settings = {}) {
    if (settings?.accountId || settings?.email) {
      return [{
        id: typeof settings.accountId === 'string' ? settings.accountId : '',
        email: typeof settings.email === 'string' ? settings.email.trim().toLowerCase() : '',
      }];
    }
    if (typeof listAccounts === 'function') {
      const enabled = listAccounts(source);
      if (Array.isArray(enabled) && enabled.length > 0) {
        return enabled.map((a) => ({ id: a.id || '', email: typeof a.email === 'string' ? a.email : '' }));
      }
    }
    return [{}];
  }

  function ensureSingleAccountWrite(source, settings = {}) {
    if (typeof listAccounts !== 'function') return;
    const enabled = listAccounts(source);
    if (Array.isArray(enabled) && enabled.length > 1 && !settings?.accountId && !settings?.email) {
      fail('CONTEXT_ACCOUNT_REQUIRED');
    }
  }

  async function acquireToken(source, acc, signal, settings, operation) {
    let bearer;
    try {
      bearer = await wait(
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          cancelled(settings);
          return getToken?.(source, {
            ...(acc?.id ? { accountId: acc.id } : {}),
            ...(acc?.email ? { email: acc.email } : {}),
            signal,
            authorizeMutation: () => authorized(settings, signal),
          });
        }),
        signal,
      );
    } catch (e) {
      throw error(CODES.has(e?.code) ? e.code : 'CONTEXT_AUTH_REQUIRED', e, { operation, stage: 'token', reason: 'auth_failed' });
    }
    if (typeof bearer !== 'string' || !bearer.length || bearer.length > 8192 || /\s/u.test(bearer) || CONTROL.test(bearer)) {
      readFail('CONTEXT_AUTH_REQUIRED', operation, 'token', 'auth_failed');
    }
    return bearer;
  }

  async function operate(settings, fn) {
    if (closed) fail('CONTEXT_CLOSED');
    const controller = new AbortController();
    const stop = () => controller.abort('suite-external');
    if (settings.signal?.aborted) stop();
    else settings.signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => controller.abort('suite-timeout'), REQUEST_MS);
    active.add(controller);
    try {
      controller.signal.throwIfAborted();
      return await fn(controller.signal);
    } catch (e) {
      if (controller.signal.aborted) {
        throw error(controller.signal.reason === 'suite-timeout' ? 'CONTEXT_TIMEOUT' : 'CONTEXT_ABORTED', e);
      }
      if (CODES.has(e?.code)) throw error(e.code, e);
      throw error('CONTEXT_PROTOCOL_INVALID', e, { operation: 'unknown', stage: 'unknown', reason: 'unexpected' });
    } finally {
      clearTimeout(timer);
      settings.signal?.removeEventListener('abort', stop);
      active.delete(controller);
    }
  }

  async function gmailRestRequest(bearer, path, { method = 'GET', params = {}, jsonBody, signal, settings, budget, operation }) {
    const url = new URL(path, 'https://gmail.googleapis.com');
    for (const [k, v] of Object.entries(params)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item !== undefined && item !== null) url.searchParams.append(k, String(item));
      }
    }
    await authorized(settings, signal);
    signal.throwIfAborted();
    cancelled(settings);
    let response;
    try {
      const pending = Promise.resolve(fetchImpl(url.href, {
        method,
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: 'application/json',
          ...(jsonBody !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {}),
        signal,
      }));
      const owned = pending.then((r) => {
        if (signal.aborted) { try { void r.body?.cancel().catch(() => {}); } catch {} }
        return r;
      });
      response = await wait(owned, signal);
    } catch (e) {
      throw error(CODES.has(e?.code) ? e.code : 'CONTEXT_HTTP_ERROR', e, { operation, stage: 'request', reason: 'transport_failed' });
    }
    let value;
    try {
      value = await readMcpHttpBody(response, signal, budget, null, operation, false);
    } catch (failure) {
      const diagnostic = safeGoogleReadDiagnostic(failure?.readDiagnostic) ?? { operation, stage: 'response_headers', reason: 'response_shape' };
      const wrapped = error(CODES.has(failure?.code) ? failure.code : 'CONTEXT_PROTOCOL_INVALID', failure, { ...diagnostic, ...responseDiagnostic(response) });
      if (Number.isInteger(response?.status)) wrapped.status = response.status;
      throw wrapped;
    }
    await authorized(settings, signal);
    cancelled(settings);
    return value ?? {};
  }

  async function callMcpServer(source, server, method, params, { bearer, accountKey = 'default', signal, settings, budget, operation, isNotification = false, write = false }) {
    await authorized(settings, signal);
    signal.throwIfAborted();
    cancelled(settings);
    const id = isNotification ? undefined : nextRpcId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
      ...(isNotification ? {} : { id }),
    });
    const sessionKey = `${accountKey}:${server}:${write ? 'write' : 'read'}`;
    const existing = sessions.get(sessionKey);
    const sessionId = existing?.sessionId ?? null;
    let response;
    try {
      const pending = Promise.resolve(fetchImpl(endpointFor(server, write), {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${bearer}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body,
        signal,
      }));
      const owned = pending.then((r) => {
        if (signal.aborted) {
          try { void r.body?.cancel().catch(() => {}); } catch {}
        }
        return r;
      });
      response = await wait(owned, signal);
    } catch (e) {
      throw error(CODES.has(e?.code) ? e.code : 'CONTEXT_HTTP_ERROR', e, { operation, stage: 'request', reason: 'transport_failed' });
    }
    const newSession = response.headers?.get?.('mcp-session-id');
    if (typeof newSession === 'string' && newSession.length > 0 && newSession.length <= 512) {
      sessions.set(sessionKey, { initialized: existing?.initialized === true, sessionId: newSession });
    }
    if ([401, 403, 404].includes(response.status)) {
      sessions.delete(sessionKey);
    }
    let envelope;
    try {
      envelope = await readMcpHttpBody(response, signal, budget, id, operation, isNotification);
    } catch (failure) {
      const diagnostic = safeGoogleReadDiagnostic(failure?.readDiagnostic) ?? { operation, stage: 'response_headers', reason: 'response_shape' };
      const wrapped = error(CODES.has(failure?.code) ? failure.code : 'CONTEXT_PROTOCOL_INVALID', failure, { ...diagnostic, ...responseDiagnostic(response) });
      if (Number.isInteger(response?.status)) wrapped.status = response.status;
      throw wrapped;
    }
    await authorized(settings, signal);
    cancelled(settings);
    if (isNotification) return null;
    if (!plain(envelope) || envelope.jsonrpc !== '2.0' || envelope.id !== id) {
      readFail('CONTEXT_PROTOCOL_INVALID', operation, 'json_parse', 'response_shape');
    }
    if (Object.hasOwn(envelope, 'error')) {
      const errCode = Number.isInteger(envelope.error?.code) ? envelope.error.code : null;
      const errMsg = typeof envelope.error?.message === 'string' ? envelope.error.message : '';
      const mappedStatus = /not found|404/i.test(errMsg) || errCode === 404 ? 404 : /permission|403/i.test(errMsg) ? 403 : null;
      readFail(mappedStatus === 403 ? 'CONTEXT_AUTH_REQUIRED' : 'CONTEXT_HTTP_ERROR', operation, 'response_headers', 'http_status', mappedStatus);
    }
    return envelope.result;
  }

  async function invokeTool(source, server, toolName, toolArgs, { bearer, accountKey = 'default', signal, settings, budget, operation, write = false }) {
    const sessionKey = `${accountKey}:${server}:${write ? 'write' : 'read'}`;
    if (!sessions.get(sessionKey)?.initialized) {
      await callMcpServer(source, server, 'initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-dot', version: '1.0.0' },
      }, { bearer, accountKey, signal, settings, budget, operation, write });
      await callMcpServer(source, server, 'notifications/initialized', undefined, {
        bearer, accountKey, signal, settings, budget, operation, isNotification: true, write,
      }).catch(() => {});
      const cur = sessions.get(sessionKey);
      sessions.set(sessionKey, { initialized: true, sessionId: cur?.sessionId ?? null });
    }
    return callMcpServer(source, server, 'tools/call', {
      name: toolName,
      arguments: toolArgs,
    }, { bearer, accountKey, signal, settings, budget, operation, write });
  }

  return {
    async catalog(source, settings = {}) {
      if (!Object.hasOwn(CATALOGS, source)) fail('CONTEXT_ARGUMENTS_INVALID');
      return operate(settings, async () => ({
        provenance: 'google-workspace-mcp',
        tools: structuredClone(CATALOGS[source]),
        fetchedAt: new Date(clock()).toISOString(),
      }));
    },

    async call(source, name, input, settings = {}) {
      const args = validate(source, name, input);
      const isWrite = isWriteCall(source, name);
      if (isWrite && settings?.userApproved !== true) fail('CONTEXT_APPROVAL_REQUIRED');
      if (isWrite) ensureSingleAccountWrite(source, settings);
      const initialOperation = ({
        search_threads: 'gmail_list',
        get_message: 'gmail_read',
        create_draft: 'gmail_write',
        send_message: 'gmail_write',
        search_files: 'drive_list',
        read_file_content: 'drive_content',
        read_doc: 'drive_content',
        update_doc: 'docs_write',
        append_doc_text: 'docs_write',
        read_presentation: 'drive_content',
        update_presentation: 'slides_write',
        append_slide_text: 'slides_write',
        get_values: 'sheets_values',
        update_values: 'sheets_write',
        append_values: 'sheets_write',
      })[name] ?? 'unknown';

      return operate(settings, async (signal) => {
        await authorized(settings, signal);
        cancelled(settings);
        const budget = { bytes: 0 };
        const coverage = { truncated: false };
        const targets = resolveTargets(source, settings);
        let value;

        if (name === 'search_threads') {
          const perAccount = await Promise.allSettled(targets.map(async (acc) => {
            const bearer = await acquireToken('gmail', acc, signal, settings, 'gmail_list');
            const listRaw = await gmailRestRequest(bearer, '/gmail/v1/users/me/messages', {
              params: {
                q: args.query,
                maxResults: args.pageSize,
                includeSpamTrash: 'false',
                fields: 'messages(id,threadId),nextPageToken,resultSizeEstimate',
              },
              signal, settings, budget, operation: 'gmail_list',
            });
            if (!plain(listRaw) || (listRaw.messages !== undefined && !Array.isArray(listRaw.messages)) || (listRaw.nextPageToken !== undefined && typeof listRaw.nextPageToken !== 'string')) {
              readFail('CONTEXT_PROTOCOL_INVALID', 'gmail_list', 'list_shape', 'list_invalid');
            }
            const rows = listRaw.messages ?? [];
            if (rows.length > 1000 || rows.some((r) => !plain(r) || !validId(r.id))) {
              readFail('CONTEXT_PROTOCOL_INVALID', 'gmail_list', 'list_shape', 'list_invalid');
            }
            const hasMore = Boolean(listRaw.nextPageToken) || rows.length > args.pageSize;
            const localItems = [];
            for (const row of rows.slice(0, args.pageSize)) {
              const rawMsg = await gmailRestRequest(bearer, `/gmail/v1/users/me/messages/${encodeURIComponent(row.id)}`, {
                params: {
                  format: 'metadata',
                  metadataHeaders: ['Subject', 'From', 'Date'],
                  fields: 'id,threadId,snippet,internalDate,payload(headers)',
                },
                signal, settings, budget, operation: 'gmail_metadata',
              });
              if (acc.id) cacheMessageAccount(row.id, acc.id);
              localItems.push(projectGmailRestMsg(rawMsg, row.id, false, coverage, acc.email));
            }
            return { items: localItems, hasMore };
          }));
          const fulfilled = perAccount.filter((r) => r.status === 'fulfilled').map((r) => r.value);
          const rejected = perAccount.filter((r) => r.status === 'rejected').map((r) => r.reason);
          if (!fulfilled.length) {
            const authErr = rejected.find((e) => e?.code === 'CONTEXT_AUTH_REQUIRED');
            throw authErr || rejected[0];
          }
          if (rejected.length > 0) coverage.truncated = true;
          const seenKeys = new Set();
          const merged = [];
          for (const entry of fulfilled) {
            if (entry.hasMore) coverage.truncated = true;
            for (const item of entry.items) {
              const key = `${item.accountEmail || ''}:${item.id}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              merged.push(item);
            }
          }
          if (targets.length > 1) {
            merged.sort((a, b) => (Date.parse(b.receivedAt || '') || 0) - (Date.parse(a.receivedAt || '') || 0));
          }
          if (merged.length > args.pageSize) coverage.truncated = true;
          value = { items: merged.slice(0, args.pageSize) };
        } else if (name === 'get_message') {
          const cachedId = !settings?.accountId && !settings?.email ? messageAccountCache.get(args.messageId) : null;
          const ordered = cachedId
            ? [...targets.filter((a) => a.id === cachedId), ...targets.filter((a) => a.id !== cachedId)]
            : targets;
          let lastErr = null;
          for (let i = 0; i < ordered.length; i += 1) {
            const acc = ordered[i];
            try {
              const bearer = await acquireToken('gmail', acc, signal, settings, 'gmail_read');
              const rawMsg = await gmailRestRequest(bearer, `/gmail/v1/users/me/messages/${encodeURIComponent(args.messageId)}`, {
                params: { format: 'full', fields: 'id,threadId,snippet,internalDate,payload' },
                signal, settings, budget, operation: 'gmail_read',
              });
              if (acc.id) cacheMessageAccount(args.messageId, acc.id);
              value = projectGmailRestMsg(rawMsg, args.messageId, true, coverage, acc.email);
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              const canTryNext = ordered.length > 1 && i < ordered.length - 1 && e?.code === 'CONTEXT_HTTP_ERROR' && e?.status === 404;
              if (!canTryNext) throw e;
            }
          }
          if (lastErr) throw lastErr;
        } else if (name === 'create_draft' || name === 'send_message') {
          const acc = targets[0];
          const bearer = await acquireToken('gmail', acc, signal, settings, 'gmail_write');
          const rawMime = buildGmailMimeRaw({ to: args.to, subject: args.subject, body: args.body });
          const payload = { raw: rawMime, ...(args.threadId ? { threadId: args.threadId } : {}) };
          const result = name === 'create_draft'
            ? await gmailRestRequest(bearer, '/gmail/v1/users/me/drafts', {
              method: 'POST', jsonBody: { message: payload }, signal, settings, budget, operation: 'gmail_write',
            })
            : await gmailRestRequest(bearer, '/gmail/v1/users/me/messages/send', {
              method: 'POST', jsonBody: payload, signal, settings, budget, operation: 'gmail_write',
            });
          value = { ok: true, operation: name, ...(acc.email ? { accountEmail: acc.email } : {}), result };
        } else if (name === 'search_files') {
          const recent = recentDriveQuery(args.query);
          const perAccount = await Promise.allSettled(targets.map(async (acc) => {
            const bearer = await acquireToken('drive', acc, signal, settings, 'drive_list');
            const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, budget, operation: 'drive_list' };
            const result = await invokeTool(source, 'drive', 'search_files', {
              query: args.query,
              pageSize: args.pageSize,
              excludeContentSnippets: true,
              ...(recent ? { orderBy: 'modifiedTime desc' } : {}),
            }, ctxArg);
            const raw = unwrapMcpToolResult(result, 'drive_list');
            if (!plain(raw) || (raw.files !== undefined && !Array.isArray(raw.files))) {
              fail('CONTEXT_PROTOCOL_INVALID');
            }
            const files = raw.files ?? [];
            return {
              hasMore: Boolean(raw.nextPageToken) || files.length > args.pageSize,
              items: files.slice(0, args.pageSize).map((f) => ({
                ...projectDriveFile(f, null, coverage),
                ...(acc.email ? { accountEmail: acc.email } : {}),
              })),
            };
          }));
          const fulfilled = perAccount.filter((r) => r.status === 'fulfilled').map((r) => r.value);
          const rejected = perAccount.filter((r) => r.status === 'rejected').map((r) => r.reason);
          if (!fulfilled.length) {
            const authErr = rejected.find((e) => e?.code === 'CONTEXT_AUTH_REQUIRED');
            throw authErr || rejected[0];
          }
          if (rejected.length > 0) coverage.truncated = true;
          const merged = [];
          for (const entry of fulfilled) {
            if (entry.hasMore) coverage.truncated = true;
            merged.push(...entry.items);
          }
          if (targets.length > 1) {
            merged.sort((a, b) => (Date.parse(b.modifiedTime || '') || 0) - (Date.parse(a.modifiedTime || '') || 0));
          }
          if (merged.length > args.pageSize) coverage.truncated = true;
          value = { items: merged.slice(0, args.pageSize) };
        } else if (['read_file_content', 'read_doc', 'get_values', 'read_presentation'].includes(name)) {
          let lastErr = null;
          for (let i = 0; i < targets.length; i += 1) {
            const acc = targets[i];
            try {
              const bearer = await acquireToken(source, acc, signal, settings, initialOperation);
              const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, budget, operation: initialOperation };
              if (name === 'read_file_content') {
                const result = await invokeTool(source, 'drive', 'read_file_content', {
                  fileId: args.fileId,
                  includeComments: false,
                }, ctxArg);
                if (result?.isError === true && /unsupported|format|mime|binary/i.test(result?.content?.[0]?.text || '')) {
                  value = { id: args.fileId, name: '', mimeType: 'application/octet-stream', textFormattingNotSupported: true, ...(acc.email ? { accountEmail: acc.email } : {}) };
                } else {
                  const raw = unwrapMcpToolResult(result, 'drive_content');
                  const content = raw.fileContent ?? raw.content ?? raw.text ?? '';
                  const base = validId(raw.id) && typeof (raw.title ?? raw.name) === 'string'
                    ? projectDriveFile(raw, args.fileId, coverage)
                    : { id: args.fileId, name: clipped(String(raw.title ?? raw.name ?? ''), 500, coverage), mimeType: String(raw.mimeType || 'text/plain') };
                  value = { ...base, ...(acc.email ? { accountEmail: acc.email } : {}), fileContent: clipped(String(content), MAX_TEXT, coverage) };
                }
              } else if (name === 'read_doc') {
                const result = await invokeTool(source, 'docs', 'read_doc', {
                  documentId: args.documentId,
                  commentsIncluded: false,
                }, ctxArg);
                const raw = unwrapMcpToolResult(result, 'drive_content');
                const extracted = extractTextDeep(raw).join('\n');
                const link = officialLink(raw.viewUrl ?? raw.webViewLink);
                value = {
                  id: args.documentId,
                  name: clipped(String(raw.title ?? raw.name ?? args.documentId), 500, coverage),
                  mimeType: 'application/vnd.google-apps.document',
                  ...(acc.email ? { accountEmail: acc.email } : {}),
                  ...(link ? { webViewLink: link } : {}),
                  text: clipped(extracted, MAX_TEXT, coverage),
                };
              } else if (name === 'get_values') {
                const bounds = rangeSize(args.range);
                const result = await invokeTool(source, 'sheets', 'get_values', {
                  spreadsheetId: args.spreadsheetId,
                  range: args.range,
                }, ctxArg);
                const raw = unwrapMcpToolResult(result, 'sheets_values');
                if (!plain(raw) || (raw.values !== undefined && !Array.isArray(raw.values)) || (raw.range !== undefined && typeof raw.range !== 'string')) {
                  fail('CONTEXT_PROTOCOL_INVALID');
                }
                const rows = raw.values ?? [];
                if (rows.length > 1000 || rows.some((r) => !Array.isArray(r) || r.some((c) => !['string', 'number', 'boolean'].includes(typeof c)))) {
                  fail('CONTEXT_PROTOCOL_INVALID');
                }
                if (rows.length > bounds.height || rows.some((r) => r.length > bounds.width)) coverage.truncated = true;
                value = {
                  spreadsheetId: args.spreadsheetId,
                  range: clipped(raw.range ?? args.range, 180, coverage),
                  ...(acc.email ? { accountEmail: acc.email } : {}),
                  values: rows.slice(0, bounds.height).map((r) => r.slice(0, bounds.width).map((c) => (typeof c === 'string' ? clipped(c, 2000, coverage) : c))),
                };
              } else if (name === 'read_presentation') {
                const result = await invokeTool(source, 'slides', 'read_presentation', {
                  presentationId: args.presentationId,
                  fields: args.fields,
                  commentsIncluded: false,
                }, ctxArg);
                const raw = unwrapMcpToolResult(result, 'drive_content');
                const pres = plain(raw.content) ? raw.content : raw;
                const extracted = extractTextDeep(pres).join('\n');
                value = {
                  id: args.presentationId,
                  name: clipped(String(pres.title ?? args.presentationId), 500, coverage),
                  mimeType: 'application/vnd.google-apps.presentation',
                  ...(acc.email ? { accountEmail: acc.email } : {}),
                  text: clipped(extracted, MAX_TEXT, coverage),
                };
              }
              lastErr = null;
              break;
            } catch (e) {
              lastErr = e;
              const isNotFoundOrDenied = e?.code === 'CONTEXT_AUTH_REQUIRED' || (e?.code === 'CONTEXT_HTTP_ERROR' && [403, 404].includes(e?.status));
              if (!(targets.length > 1 && i < targets.length - 1 && isNotFoundOrDenied)) throw e;
            }
          }
          if (lastErr) throw lastErr;
        } else if (name === 'update_doc' || name === 'append_doc_text') {
          const acc = targets[0];
          const bearer = await acquireToken('docs', acc, signal, settings, 'docs_write');
          const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, budget, operation: 'docs_write', write: true };
          const requests = name === 'update_doc'
            ? args.requests
            : [{ insertText: { endOfSegmentLocation: { segmentId: '' }, text: args.text } }];
          const result = await invokeTool(source, 'docs', 'update_doc', {
            documentId: args.documentId,
            requests,
            ...(args.writeControl ? { writeControl: args.writeControl } : {}),
          }, ctxArg);
          const raw = unwrapMcpToolResult(result, 'docs_write');
          value = { ok: true, documentId: args.documentId, ...(acc.email ? { accountEmail: acc.email } : {}), result: raw };
        } else if (name === 'update_values' || name === 'append_values') {
          const acc = targets[0];
          const bearer = await acquireToken('sheets', acc, signal, settings, 'sheets_write');
          const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, budget, operation: 'sheets_write', write: true };
          const result = await invokeTool(source, 'sheets', name, {
            spreadsheetId: args.spreadsheetId,
            range: args.range,
            values: args.values,
          }, ctxArg);
          const raw = unwrapMcpToolResult(result, 'sheets_write');
          value = { ok: true, operation: name, spreadsheetId: args.spreadsheetId, range: args.range, ...(acc.email ? { accountEmail: acc.email } : {}), result: raw };
        } else if (name === 'update_presentation' || name === 'append_slide_text') {
          const acc = targets[0];
          const bearer = await acquireToken('slides', acc, signal, settings, 'slides_write');
          const ctxArg = { bearer, accountKey: acc.id || 'default', signal, settings, budget, operation: 'slides_write', write: true };
          let requests;
          if (name === 'update_presentation') {
            requests = args.requests;
          } else if (args.objectId) {
            requests = [{ insertText: { objectId: args.objectId, insertionIndex: 0, text: args.text } }];
          } else {
            const boxId = `dot_txt_${randomBytes(6).toString('hex')}`;
            let pageObjectId = args.slideId;
            requests = [];
            if (!pageObjectId) {
              pageObjectId = `dot_sld_${randomBytes(6).toString('hex')}`;
              requests.push({ createSlide: { objectId: pageObjectId } });
            }
            requests.push({
              createShape: {
                objectId: boxId,
                shapeType: 'TEXT_BOX',
                elementProperties: {
                  pageObjectId,
                  size: { width: { magnitude: 6000000, unit: 'EMU' }, height: { magnitude: 1500000, unit: 'EMU' } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 457200, translateY: 457200, unit: 'EMU' },
                },
              },
            });
            requests.push({ insertText: { objectId: boxId, insertionIndex: 0, text: args.text } });
          }
          const result = await invokeTool(source, 'slides', 'update_presentation', {
            presentationId: args.presentationId,
            requests,
            ...(args.writeControl ? { writeControl: args.writeControl } : {}),
          }, ctxArg);
          const raw = unwrapMcpToolResult(result, 'slides_write');
          value = { ok: true, presentationId: args.presentationId, ...(acc.email ? { accountEmail: acc.email } : {}), result: raw };
        } else {
          fail('CONTEXT_ARGUMENTS_INVALID');
        }

        await authorized(settings, signal);
        cancelled(settings);
        return { value: { ...value, truncated: coverage.truncated }, fetchedAt: new Date(clock()).toISOString() };
      });
    },

    async diagnose(name, settings = {}) {
      if (!['history', 'history_cursor'].includes(name)) fail('CONTEXT_UNSUPPORTED_OPERATION');
      return operate(settings, async (signal) => {
        await authorized(settings, signal);
        cancelled(settings);
        const budget = { bytes: 0 };
        const targets = resolveTargets('gmail', settings);

        if (targets.length > 1 && !settings?.accountId && !settings?.email) {
          const results = await Promise.allSettled(targets.map(async (acc, idx) => {
            const bearer = await acquireToken('gmail', acc, signal, settings, 'gmail_list');
            const profile = await gmailRestRequest(bearer, '/gmail/v1/users/me/profile', {
              params: { fields: 'historyId' }, signal, settings, budget, operation: 'gmail_list',
            });
            const hid = typeof profile?.historyId === 'string' && /^\d{1,64}$/u.test(profile.historyId) ? profile.historyId : null;
            let page = null;
            if (name === 'history' && hid) {
              const hist = await gmailRestRequest(bearer, '/gmail/v1/users/me/history', {
                params: {
                  startHistoryId: hid,
                  historyTypes: 'messageAdded',
                  maxResults: GMAIL_HISTORY_PAGE_SIZE,
                  fields: 'history(messagesAdded(message(id))),nextPageToken',
                },
                signal, settings, budget, operation: 'gmail_list',
              }).catch(() => null);
              if (hist) page = projectGmailHistory(hist);
            }
            return { key: acc.id || acc.email || `acc${idx}`, historyId: hid, page };
          }));
          const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
          if (!fulfilled.length) {
            const rejected = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
            throw rejected.find((e) => e?.code === 'CONTEXT_AUTH_REQUIRED') || rejected[0];
          }
          const validPairs = fulfilled
            .filter((r) => Boolean(r.historyId))
            .sort((a, b) => a.key.localeCompare(b.key));
          const combinedCursor = validPairs.length ? validPairs.map((r) => `${r.key}:${r.historyId}`).join('|') : null;
          if (name === 'history_cursor') {
            return { value: { cursor: combinedCursor }, fetchedAt: new Date(clock()).toISOString() };
          }
          return {
            value: {
              historyId: validPairs.length > 0,
              profileStatus: 200,
              historyList: fulfilled.some((r) => r.page !== null),
              historyStatus: 200,
              count: fulfilled.reduce((sum, r) => sum + (r.page?.count ?? 0), 0),
              hasMore: fulfilled.some((r) => r.page?.hasMore === true),
            },
            fetchedAt: new Date(clock()).toISOString(),
          };
        }

        const acc = targets[0];
        const bearer = await acquireToken('gmail', acc, signal, settings, 'gmail_list');
        const profile = await gmailRestRequest(bearer, '/gmail/v1/users/me/profile', {
          params: { fields: 'historyId' }, signal, settings, budget, operation: 'gmail_list',
        });
        const rawCursor = typeof profile?.historyId === 'string' && /^\d{1,64}$/u.test(profile.historyId) ? profile.historyId : null;
        if (name === 'history_cursor') {
          return { value: { cursor: rawCursor }, fetchedAt: new Date(clock()).toISOString() };
        }
        let page = null;
        let historyStatus = null;
        if (rawCursor) {
          try {
            const hist = await gmailRestRequest(bearer, '/gmail/v1/users/me/history', {
              params: {
                startHistoryId: rawCursor,
                historyTypes: 'messageAdded',
                maxResults: GMAIL_HISTORY_PAGE_SIZE,
                fields: 'history(messagesAdded(message(id))),nextPageToken',
              },
              signal, settings, budget, operation: 'gmail_list',
            });
            historyStatus = 200;
            page = projectGmailHistory(hist);
          } catch (e) {
            historyStatus = Number.isInteger(e?.status) ? e.status : null;
          }
        }
        return {
          value: {
            historyId: Boolean(rawCursor),
            profileStatus: 200,
            historyList: page !== null,
            historyStatus,
            count: page?.count ?? 0,
            hasMore: page?.hasMore ?? false,
          },
          fetchedAt: new Date(clock()).toISOString(),
        };
      });
    },

    async close() {
      closed = true;
      sessions.clear();
      messageAccountCache.clear();
      for (const controller of active) controller.abort('suite-close');
    },
  };
}
