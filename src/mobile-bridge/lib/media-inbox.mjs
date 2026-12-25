import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureSecureDir } from './config.mjs';
import { publishPrivateFile, readOptional, within } from './dsh-storage.mjs';

export const MAX_INBOX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const MAX_UPLOAD_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_INBOX_ATTACHMENTS = 20;
export const ATTACHMENT_ID_RE = /^att-[A-Za-z0-9_-]{6,80}$/i;
export const ATTACHMENT_FILE_RE = /^att-[A-Za-z0-9_-]+\.([a-z0-9]{1,12})$/i;
const LOCAL_READ_CHUNK_BYTES = 256 * 1024;
const INBOX_COPY_SLICE_BYTES = 2 * 1024 * 1024;

/**
 * Opens a regular non-symlink file using O_NOFOLLOW and verifies post-open
 * (dev, ino, nlink, size) against lstat to prevent TOCTOU swaps.
 */
export function openVerifiedRegularFileSync(
  filePath,
  { withinDir = null, maxBytes = MAX_INBOX_ATTACHMENT_BYTES, requireSingleLink = false } = {},
) {
  const target = path.resolve(String(filePath || ''));
  const lstat = fs.lstatSync(target);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    const err = new Error(`仅支持普通文件作为附件（拒绝符号链接或目录）: ${path.basename(target)}`);
    err.code = 'UNSAFE_ATTACHMENT';
    throw err;
  }
  if (requireSingleLink && lstat.nlink !== 1) {
    const err = new Error(`附件硬链接计数异常: ${path.basename(target)}`);
    err.code = 'UNSAFE_ATTACHMENT';
    throw err;
  }
  let realFile = target;
  if (withinDir) {
    const realDir = fs.realpathSync(withinDir);
    realFile = fs.realpathSync(target);
    if (!within(realDir, realFile)) {
      const err = new Error(`附件位置超出授权目录范围: ${path.basename(target)}`);
      err.code = 'UNSAFE_ATTACHMENT';
      throw err;
    }
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(target, openFlags);
  try {
    const fstat = fs.fstatSync(fd);
    if (
      !fstat.isFile()
      || fstat.dev !== lstat.dev
      || fstat.ino !== lstat.ino
      || (requireSingleLink && fstat.nlink !== 1)
    ) {
      const err = new Error(`附件读取校验失败（文件发生变化）: ${path.basename(target)}`);
      err.code = 'UNSAFE_ATTACHMENT';
      throw err;
    }
    if (fstat.size <= 0) {
      const err = new Error(`附件文件为空: ${path.basename(target)}`);
      err.code = 'EMPTY_ATTACHMENT';
      throw err;
    }
    if (fstat.size > maxBytes) {
      const err = new Error(`单个附件需小于 ${Math.round(maxBytes / (1024 * 1024))}MB（当前 ${Math.round(fstat.size / (1024 * 1024))}MB）`);
      err.code = 'ATTACHMENT_TOO_LARGE';
      throw err;
    }
    return { fd, stat: fstat, realPath: realFile };
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    throw err;
  }
}

const EXT_MEDIA_MAP = new Map([
  // Images
  ['png', { kind: 'image', mimeType: 'image/png' }],
  ['jpg', { kind: 'image', mimeType: 'image/jpeg' }],
  ['jpeg', { kind: 'image', mimeType: 'image/jpeg' }],
  ['webp', { kind: 'image', mimeType: 'image/webp' }],
  ['gif', { kind: 'image', mimeType: 'image/gif' }],
  ['heic', { kind: 'image', mimeType: 'image/heic' }],
  ['svg', { kind: 'image', mimeType: 'image/svg+xml' }],
  // Videos
  ['mp4', { kind: 'video', mimeType: 'video/mp4' }],
  ['mov', { kind: 'video', mimeType: 'video/quicktime' }],
  ['m4v', { kind: 'video', mimeType: 'video/x-m4v' }],
  ['webm', { kind: 'video', mimeType: 'video/webm' }],
  // Audio
  ['mp3', { kind: 'audio', mimeType: 'audio/mpeg' }],
  ['m4a', { kind: 'audio', mimeType: 'audio/mp4' }],
  ['wav', { kind: 'audio', mimeType: 'audio/wav' }],
  ['aac', { kind: 'audio', mimeType: 'audio/aac' }],
  ['ogg', { kind: 'audio', mimeType: 'audio/ogg' }],
  ['flac', { kind: 'audio', mimeType: 'audio/flac' }],
  ['opus', { kind: 'audio', mimeType: 'audio/opus' }],
  // HTML
  ['html', { kind: 'html', mimeType: 'text/html; charset=utf-8' }],
  ['htm', { kind: 'html', mimeType: 'text/html; charset=utf-8' }],
  // PDF & Documents
  ['pdf', { kind: 'pdf', mimeType: 'application/pdf' }],
  ['md', { kind: 'file', mimeType: 'text/markdown; charset=utf-8' }],
  ['txt', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['csv', { kind: 'file', mimeType: 'text/csv; charset=utf-8' }],
  ['json', { kind: 'file', mimeType: 'application/json; charset=utf-8' }],
  ['xml', { kind: 'file', mimeType: 'application/xml; charset=utf-8' }],
  ['yaml', { kind: 'file', mimeType: 'application/yaml; charset=utf-8' }],
  ['yml', { kind: 'file', mimeType: 'application/yaml; charset=utf-8' }],
  ['rtf', { kind: 'file', mimeType: 'application/rtf' }],
  ['docx', { kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
  ['xlsx', { kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
  ['pptx', { kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }],
  ['pages', { kind: 'file', mimeType: 'application/vnd.apple.pages' }],
  ['numbers', { kind: 'file', mimeType: 'application/vnd.apple.numbers' }],
  ['key', { kind: 'file', mimeType: 'application/vnd.apple.keynote' }],
  ['doc', { kind: 'file', mimeType: 'application/msword' }],
  ['xls', { kind: 'file', mimeType: 'application/vnd.ms-excel' }],
  ['ppt', { kind: 'file', mimeType: 'application/vnd.ms-powerpoint' }],
  ['epub', { kind: 'file', mimeType: 'application/epub+zip' }],
  ['ics', { kind: 'file', mimeType: 'text/calendar; charset=utf-8' }],
  ['vcf', { kind: 'file', mimeType: 'text/vcard; charset=utf-8' }],
  ['log', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['py', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['js', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['mjs', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['cjs', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['ts', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['tsx', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['jsx', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['swift', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['kt', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['go', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['rs', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['java', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['c', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['cpp', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['h', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['sh', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['sql', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['toml', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  ['ini', { kind: 'file', mimeType: 'text/plain; charset=utf-8' }],
  // Archives & packages
  ['zip', { kind: 'file', mimeType: 'application/zip' }],
  ['tar', { kind: 'file', mimeType: 'application/x-tar' }],
  ['gz', { kind: 'file', mimeType: 'application/gzip' }],
  ['7z', { kind: 'file', mimeType: 'application/x-7z-compressed' }],
  ['dmg', { kind: 'file', mimeType: 'application/x-apple-diskimage' }],
  ['apk', { kind: 'file', mimeType: 'application/vnd.android.package-archive' }],
  ['ipa', { kind: 'file', mimeType: 'application/octet-stream' }],
]);

const VALID_KINDS = new Set(['image', 'video', 'audio', 'html', 'pdf', 'file']);

/**
 * Classify a file by extension, optional explicit kind, and optional MIME type.
 */
export function classifyMediaFile(fileNameOrExt, explicitKind = 'auto', explicitMime = '') {
  const raw = String(fileNameOrExt || '').trim();
  const extFromName = raw.includes('.') ? raw.split('.').pop() : raw;
  const cleanExt = String(extFromName || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'bin';
  const mapped = EXT_MEDIA_MAP.get(cleanExt) || { kind: 'file', mimeType: 'application/octet-stream' };

  let kind = mapped.kind;
  const cleanExplicitKind = String(explicitKind || '').trim().toLowerCase();
  if (
    cleanExplicitKind
    && cleanExplicitKind !== 'auto'
    && VALID_KINDS.has(cleanExplicitKind)
    && !(cleanExplicitKind === 'file' && mapped.kind !== 'file')
  ) {
    kind = cleanExplicitKind;
  }

  let mimeType = mapped.mimeType;
  const cleanMime = String(explicitMime || '').trim().split(';')[0].trim().toLowerCase();
  if (cleanMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(cleanMime)) {
    mimeType = cleanMime.startsWith('text/') || cleanMime === 'application/json'
      ? `${cleanMime}; charset=utf-8`
      : cleanMime;
  }
  if (kind === 'file' && mimeType.includes('pdf')) {
    kind = 'pdf';
  }

  return { kind, mimeType, ext: cleanExt };
}

/**
 * Sanitize a human display filename without directory components or control chars.
 */
export function sanitizeDisplayName(rawName, fallbackExt = 'bin') {
  const base = path.basename(String(rawName || '').trim())
    .replace(/[\u0000-\u001F\u007F\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base || base === '.' || base === '..') {
    return `attachment.${fallbackExt}`;
  }
  return base.slice(0, 120);
}

/**
 * Copy a local host file into <stateDir>/attachments/ with 0600 permissions
 * and return sanitized attachment metadata containing zero host paths.
 */
export function ingestLocalAttachment(options) {
  const copy = copyLocalAttachment(options);
  let step = copy.next();
  while (!step.done) step = copy.next();
  return step.value;
}

// The bridge must keep serving other requests and SSE while importing a large file.
// Reuse the sync API's verified descriptors, cleanup and byte limits across yields.
export async function ingestLocalAttachmentAsync(options) {
  const copy = copyLocalAttachment(options);
  try {
    for (;;) {
      const step = copy.next();
      if (step.done) return step.value;
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    copy.return();
  }
}

function* copyLocalAttachment({
  stateDir,
  filePath,
  displayName = '',
  kind = 'auto',
  mimeType = '',
  durationSec = null,
  sourceTag = '',
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  const rawPath = String(filePath || '').trim();
  if (!rawPath) throw new Error('附件文件路径不能为空');
  const resolvedSource = path.resolve(rawPath);

  const classified = classifyMediaFile(displayName || resolvedSource, kind, mimeType);
  const safeDisplayName = sanitizeDisplayName(displayName || path.basename(resolvedSource), classified.ext);
  const id = `att-${crypto.randomUUID()}`;
  const fileName = `${id}.${classified.ext}`;
  const attachmentsDir = path.join(stateDir, 'attachments');
  ensureSecureDir(attachmentsDir);

  const absPath = path.join(attachmentsDir, fileName);
  const tmpPath = path.join(attachmentsDir, `.tmp-${crypto.randomUUID()}.${classified.ext}`);
  let copiedBytes = 0;
  let outFd;
  let sinceYield = 0;
  let opened;
  try {
    opened = openVerifiedRegularFileSync(resolvedSource, { maxBytes: MAX_INBOX_ATTACHMENT_BYTES });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`附件文件不存在: ${path.basename(resolvedSource)}`);
    }
    throw err;
  }

  try {
    outFd = fs.openSync(tmpPath, 'wx', 0o600);
    const chunkBuf = Buffer.allocUnsafe(Math.min(LOCAL_READ_CHUNK_BYTES, opened.stat.size));
    for (;;) {
      const bytesRead = fs.readSync(opened.fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead <= 0) break;
      copiedBytes += bytesRead;
      if (copiedBytes > MAX_INBOX_ATTACHMENT_BYTES) {
        throw new Error(`单个附件需小于 200MB（当前 ${Math.round(copiedBytes / (1024 * 1024))}MB）`);
      }
      if (copiedBytes > opened.stat.size) {
        throw new Error('附件复制时发生变化，请等文件保存完成后重试');
      }
      let offset = 0;
      while (offset < bytesRead) {
        const written = fs.writeSync(outFd, chunkBuf, offset, bytesRead - offset);
        if (written <= 0) throw new Error('附件写入失败');
        offset += written;
      }
      sinceYield += bytesRead;
      if (sinceYield >= INBOX_COPY_SLICE_BYTES && copiedBytes < opened.stat.size) {
        sinceYield = 0;
        yield;
      }
    }
    const current = fs.fstatSync(opened.fd);
    if (copiedBytes !== opened.stat.size || current.size !== opened.stat.size
        || current.mtimeMs !== opened.stat.mtimeMs || current.ctimeMs !== opened.stat.ctimeMs) {
      throw new Error('附件复制时发生变化，请等文件保存完成后重试');
    }
    if (copiedBytes <= 0) {
      throw new Error(`附件文件为空: ${path.basename(resolvedSource)}`);
    }
    fs.fchmodSync(outFd, 0o600);
    fs.closeSync(outFd);
    outFd = undefined;
    fs.renameSync(tmpPath, absPath);
  } finally {
    if (outFd !== undefined) {
      try { fs.closeSync(outFd); } catch {}
    }
    try { fs.closeSync(opened.fd); } catch {}
    fs.rmSync(tmpPath, { force: true });
  }

  const cleanSourceTag = String(sourceTag || '').trim().slice(0, 48);
  const cleanDuration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(Number(durationSec).toFixed(2))
    : null;
  const createdAt = new Date().toISOString();

  const meta = {
    id,
    kind: classified.kind,
    mimeType: classified.mimeType,
    fileName,
    displayName: safeDisplayName,
    sizeBytes: copiedBytes,
    ...(cleanDuration ? { durationSec: cleanDuration } : {}),
    ...(cleanSourceTag ? { sourceTag: cleanSourceTag } : {}),
    createdAt,
  };
  try {
    publishPrivateFile(stateDir, `${absPath}.meta.json`, JSON.stringify(meta, null, 2));
  } catch (err) {
    removeAttachmentFiles(stateDir, fileName);
    throw err;
  }

  return {
    id,
    kind: classified.kind,
    mimeType: classified.mimeType,
    fileName,
    displayName: safeDisplayName,
    sizeBytes: copiedBytes,
    previewUrl: `/api/attachments/${fileName}`,
    downloadUrl: `/api/attachments/${fileName}?download=1`,
    ...(cleanDuration ? { durationSec: cleanDuration } : {}),
    ...(cleanSourceTag ? { sourceTag: cleanSourceTag } : {}),
  };
}

function resolveTargetAttachmentIdentity(classified, { preferredId = null, preferredFileName = null } = {}) {
  const cleanFile = typeof preferredFileName === 'string' ? preferredFileName.trim() : '';
  if (cleanFile) {
    const fileMatch = ATTACHMENT_FILE_RE.exec(cleanFile);
    if (fileMatch) {
      const ext = fileMatch[1].toLowerCase();
      const baseId = cleanFile.slice(0, -(ext.length + 1));
      if (ATTACHMENT_ID_RE.test(baseId)) {
        return { id: baseId, storedFileName: `${baseId}.${ext}`, ext };
      }
    }
  }
  const cleanId = typeof preferredId === 'string' ? preferredId.trim() : '';
  if (cleanId && ATTACHMENT_ID_RE.test(cleanId)) {
    return { id: cleanId, storedFileName: `${cleanId}.${classified.ext}`, ext: classified.ext };
  }
  const generatedId = `att-${crypto.randomUUID()}`;
  return { id: generatedId, storedFileName: `${generatedId}.${classified.ext}`, ext: classified.ext };
}

function assertSafeAttachmentDestination(absPath) {
  const existing = readOptional(() => fs.lstatSync(absPath));
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
    const err = new Error(`目标附件路径存在不安全链接或非普通文件: ${path.basename(absPath)}`);
    err.code = 'UNSAFE_ATTACHMENT';
    err.statusCode = 400;
    throw err;
  }
}

function finalizeUploadedAttachment({
  stateDir,
  classified,
  safeDisplayName,
  id,
  fileName,
  sizeBytes,
  sourceTag,
  durationSec = null,
  width = null,
  height = null,
  createdAt = null,
}) {
  const cleanSourceTag = String(sourceTag || '').trim().slice(0, 48);
  const cleanDuration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(Number(durationSec).toFixed(2))
    : null;
  const cleanWidth = Number.isInteger(Number(width)) && Number(width) > 0 ? Number(width) : null;
  const cleanHeight = Number.isInteger(Number(height)) && Number(height) > 0 ? Number(height) : null;
  const resolvedCreatedAt = typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))
    ? new Date(createdAt).toISOString()
    : new Date().toISOString();
  const absPath = path.join(stateDir, 'attachments', fileName);
  const meta = {
    id,
    kind: classified.kind,
    mimeType: classified.mimeType,
    fileName,
    displayName: safeDisplayName,
    sizeBytes,
    ...(cleanDuration ? { durationSec: cleanDuration } : {}),
    ...(cleanWidth ? { width: cleanWidth } : {}),
    ...(cleanHeight ? { height: cleanHeight } : {}),
    ...(cleanSourceTag ? { sourceTag: cleanSourceTag } : {}),
    createdAt: resolvedCreatedAt,
  };
  publishPrivateFile(stateDir, `${absPath}.meta.json`, JSON.stringify(meta, null, 2));

  return {
    id,
    kind: classified.kind,
    mimeType: classified.mimeType,
    fileName,
    displayName: safeDisplayName,
    sizeBytes,
    previewUrl: `/api/attachments/${fileName}`,
    downloadUrl: `/api/attachments/${fileName}?download=1`,
    ...(cleanDuration ? { durationSec: cleanDuration } : {}),
    ...(cleanWidth ? { width: cleanWidth } : {}),
    ...(cleanHeight ? { height: cleanHeight } : {}),
    ...(cleanSourceTag ? { sourceTag: cleanSourceTag } : {}),
  };
}

/**
 * Persist an uploaded Buffer into <stateDir>/attachments/ with 0600 permissions
 * and return sanitized attachment metadata containing zero host paths.
 */
export function ingestUploadedAttachmentBuffer({
  stateDir,
  bytes,
  fileName = 'attachment.bin',
  kind = 'auto',
  mimeType = '',
  sourceTag = 'mobile_upload',
  maxBytes = MAX_UPLOAD_ATTACHMENT_BYTES,
  preferredId = null,
  preferredFileName = null,
  durationSec = null,
  width = null,
  height = null,
  createdAt = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    const err = new Error('上传文件内容为空');
    err.statusCode = 400;
    throw err;
  }
  if (bytes.length > maxBytes) {
    const err = new Error(`单个文件需小于 ${Math.round(maxBytes / (1024 * 1024))}MB`);
    err.statusCode = 413;
    throw err;
  }

  const baseClassified = classifyMediaFile(fileName || preferredFileName, kind, mimeType);
  const identity = resolveTargetAttachmentIdentity(baseClassified, { preferredId, preferredFileName });
  const classified = identity.ext === baseClassified.ext
    ? baseClassified
    : classifyMediaFile(`x.${identity.ext}`, kind, mimeType);
  const safeDisplayName = sanitizeDisplayName(fileName, classified.ext);
  const { id, storedFileName } = identity;
  const attachmentsDir = path.join(stateDir, 'attachments');
  ensureSecureDir(attachmentsDir);

  const absPath = path.join(attachmentsDir, storedFileName);
  assertSafeAttachmentDestination(absPath);
  const tmpPath = path.join(attachmentsDir, `.tmp-${crypto.randomUUID()}.${classified.ext}`);
  try {
    fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    assertSafeAttachmentDestination(absPath);
    fs.renameSync(tmpPath, absPath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }

  return finalizeUploadedAttachment({
    stateDir,
    classified,
    safeDisplayName,
    id,
    fileName: storedFileName,
    sizeBytes: bytes.length,
    sourceTag,
    durationSec,
    width,
    height,
    createdAt,
  });
}

/**
 * Stream an HTTP/Readable upload directly to <stateDir>/attachments/ with 0600 permissions
 * and zero full-file memory buffering, enforcing maxBytes and returning sanitized metadata.
 */
export async function ingestUploadedAttachmentStream({
  stateDir,
  stream,
  fileName = 'attachment.bin',
  kind = 'auto',
  mimeType = '',
  sourceTag = 'mobile_upload',
  maxBytes = MAX_UPLOAD_ATTACHMENT_BYTES,
  preferredId = null,
  preferredFileName = null,
  durationSec = null,
  width = null,
  height = null,
  createdAt = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  if (!stream || typeof stream.on !== 'function') {
    const err = new Error('上传流无效');
    err.statusCode = 400;
    throw err;
  }

  const baseClassified = classifyMediaFile(fileName || preferredFileName, kind, mimeType);
  const identity = resolveTargetAttachmentIdentity(baseClassified, { preferredId, preferredFileName });
  const classified = identity.ext === baseClassified.ext
    ? baseClassified
    : classifyMediaFile(`x.${identity.ext}`, kind, mimeType);
  const safeDisplayName = sanitizeDisplayName(fileName, classified.ext);
  const { id, storedFileName } = identity;
  const attachmentsDir = path.join(stateDir, 'attachments');
  ensureSecureDir(attachmentsDir);

  const absPath = path.join(attachmentsDir, storedFileName);
  assertSafeAttachmentDestination(absPath);
  const tmpPath = path.join(attachmentsDir, `.tmp-${crypto.randomUUID()}.${classified.ext}`);
  const writeStream = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

  let sizeBytes = 0;
  let settled = false;
  let streamEnded = false;

  try {
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { stream.unpipe?.(writeStream); } catch {}
        try { stream.destroy?.(); } catch {}
        try { writeStream.destroy(); } catch {}
        reject(err);
      };

      stream.on('data', (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sizeBytes += buf.length;
        if (sizeBytes > maxBytes) {
          const err = new Error(`单个文件需小于 ${Math.round(maxBytes / (1024 * 1024))}MB`);
          err.statusCode = 413;
          fail(err);
          return;
        }
        if (!writeStream.write(buf)) {
          stream.pause?.();
        }
      });

      writeStream.on('drain', () => {
        if (!settled) stream.resume?.();
      });

      stream.on('end', () => {
        streamEnded = true;
        if (!settled) writeStream.end();
      });

      stream.on('aborted', () => {
        if (!settled && !streamEnded) {
          const err = new Error('上传连接意外中断');
          err.statusCode = 400;
          fail(err);
        }
      });

      stream.on('close', () => {
        if (!settled && !streamEnded) {
          const err = new Error('上传连接未完成即关闭');
          err.statusCode = 400;
          fail(err);
        }
      });

      stream.on('error', (err) => {
        if (!err.statusCode) err.statusCode = 400;
        fail(err);
      });

      writeStream.on('error', (err) => {
        fail(err);
      });

      writeStream.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });
    });

    if (sizeBytes <= 0) {
      const err = new Error('上传文件内容为空');
      err.statusCode = 400;
      throw err;
    }

    fs.chmodSync(tmpPath, 0o600);
    assertSafeAttachmentDestination(absPath);
    fs.renameSync(tmpPath, absPath);

    return finalizeUploadedAttachment({
      stateDir,
      classified,
      safeDisplayName,
      id,
      fileName: storedFileName,
      sizeBytes,
      sourceTag,
      durationSec,
      width,
      height,
      createdAt,
    });
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

/**
 * Safely read sidecar `.meta.json` for an attachment under `<stateDir>/attachments/`
 * using O_NOFOLLOW even when the binary file itself was pruned by rolling GC.
 */
export function readAttachmentSidecarMeta(stateDir, rawFileName) {
  const fileName = String(rawFileName || '').trim();
  if (!ATTACHMENT_FILE_RE.test(fileName)) return null;
  const attachmentsDir = path.join(stateDir, 'attachments');
  const realDir = readOptional(() => fs.realpathSync(attachmentsDir));
  if (!realDir) return null;
  const metaPath = path.join(realDir, `${fileName}.meta.json`);
  const lstat = readOptional(() => fs.lstatSync(metaPath));
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > 65_536) return null;
  let fd;
  try {
    fd = fs.openSync(metaPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) return null;
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Prune ONLY the heavy binary file `<stateDir>/attachments/<fileName>` while preserving
 * its sidecar `.meta.json` (`prunedBinaryAt`) so catalog/message metadata never shrinks.
 */
export function pruneAttachmentBinaryKeepMeta(stateDir, rawFileName, { nowIso = new Date().toISOString() } = {}) {
  const fileName = String(rawFileName || '').trim();
  const match = ATTACHMENT_FILE_RE.exec(fileName);
  if (!match) return false;
  const attachmentsDir = path.join(stateDir, 'attachments');
  const realDir = readOptional(() => fs.realpathSync(attachmentsDir));
  if (!realDir) return false;
  const absPath = path.join(realDir, fileName);
  const lstat = readOptional(() => fs.lstatSync(absPath));
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) return false;
  const realFile = readOptional(() => fs.realpathSync(absPath));
  if (!realFile || !within(realDir, realFile)) return false;

  const ext = match[1].toLowerCase();
  const fallback = classifyMediaFile(`x.${ext}`);
  const existingMeta = readAttachmentSidecarMeta(stateDir, fileName);
  const nextMeta = {
    id: existingMeta?.id || fileName.slice(0, -(ext.length + 1)),
    kind: typeof existingMeta?.kind === 'string' && VALID_KINDS.has(existingMeta.kind) ? existingMeta.kind : fallback.kind,
    mimeType: typeof existingMeta?.mimeType === 'string' ? existingMeta.mimeType : fallback.mimeType,
    fileName,
    displayName: sanitizeDisplayName(existingMeta?.displayName || fileName, ext),
    sizeBytes: lstat.size,
    ...(existingMeta?.sourceTag ? { sourceTag: String(existingMeta.sourceTag).slice(0, 48) } : {}),
    createdAt: typeof existingMeta?.createdAt === 'string' ? existingMeta.createdAt : new Date(lstat.mtimeMs).toISOString(),
    prunedBinaryAt: nowIso,
  };
  publishPrivateFile(stateDir, `${realFile}.meta.json`, JSON.stringify(nextMeta, null, 2));
  fs.rmSync(realFile, { force: true });
  return true;
}

/**
 * Safely resolve an attachment under <stateDir>/attachments/ without symlinks or path traversal.
 */
export function resolveAttachmentForStreaming(stateDir, rawFileName) {
  const fileName = String(rawFileName || '').trim();
  const match = ATTACHMENT_FILE_RE.exec(fileName);
  if (!match) return null;

  const attachmentsDir = path.join(stateDir, 'attachments');
  const realDir = readOptional(() => fs.realpathSync(attachmentsDir));
  if (!realDir) return null;

  const absPath = path.join(realDir, fileName);
  const lstat = readOptional(() => fs.lstatSync(absPath));
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) {
    return null;
  }
  const realFile = readOptional(() => fs.realpathSync(absPath));
  if (!realFile || !within(realDir, realFile)) {
    return null;
  }

  const ext = match[1].toLowerCase();
  const fallback = classifyMediaFile(`x.${ext}`);
  const metaPath = `${realFile}.meta.json`;
  const meta = readOptional(() => {
    const mlstat = fs.lstatSync(metaPath);
    if (!mlstat || mlstat.isSymbolicLink() || !mlstat.isFile()) return null;
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  });

  return {
    absPath: realFile,
    attachmentsDir: realDir,
    fileName,
    displayName: sanitizeDisplayName(meta?.displayName || fileName, ext),
    mimeType: typeof meta?.mimeType === 'string' && meta.mimeType.trim() ? meta.mimeType.trim() : fallback.mimeType,
    kind: typeof meta?.kind === 'string' && VALID_KINDS.has(meta.kind) ? meta.kind : fallback.kind,
    sizeBytes: lstat.size,
  };
}

// Only possible retries pay for a comparison. Never depend on a filename or length alone.
export async function sameInboxAttachment(stateDir, previous, next, comparedFiles) {
  if (!previous || !next) return false;
  for (const key of ['displayName', 'kind', 'mimeType', 'sizeBytes', 'durationSec', 'sourceTag']) {
    if (previous[key] !== next[key]) return false;
  }
  if (previous.previewUrl === next.previewUrl) return true;

  const opened = [];
  try {
    for (const item of [previous, next]) {
      if (item.previewUrl !== '/api/attachments/' + item.fileName) return false;
      const stored = resolveAttachmentForStreaming(stateDir, item.fileName);
      if (!stored || stored.sizeBytes !== item.sizeBytes) return false;
      const input = openVerifiedRegularFileSync(stored.absPath, {
        withinDir: stored.attachmentsDir, requireSingleLink: true, maxBytes: MAX_INBOX_ATTACHMENT_BYTES,
      });
      opened.push(input);
      if (input.stat.size !== item.sizeBytes) return false;
    }
    const size = next.sizeBytes;
    const buffers = opened.map(() => Buffer.allocUnsafe(Math.min(size, LOCAL_READ_CHUNK_BYTES)));
    for (let pos = 0; pos < size;) {
      const length = Math.min(size - pos, buffers[0].length);
      for (let k = 0; k < 2; k++) {
        if (fs.readSync(opened[k].fd, buffers[k], 0, length, pos) !== length) return false;
      }
      if (buffers[0].compare(buffers[1], 0, length, 0, length) !== 0) return false;
      pos += length;
      if (pos < size && (2 * pos) % INBOX_COPY_SLICE_BYTES === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    for (const { stat, realPath } of opened) comparedFiles.push({ stat, realPath });
    return true;
  } catch {
    // A missing, changed or unreadable old copy must not hide a new delivery.
    return false;
  } finally {
    for (const { fd } of opened) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

// Earlier gallery items may have disappeared while later ones were compared.
// Revalidate the entire group in the same turn as the deduplication decision.
export function comparedFilesUnchanged(comparedFiles) {
  return comparedFiles.every(({ stat, realPath }) => {
    const end = readOptional(() => fs.lstatSync(realPath));
    return end?.isFile() && end.nlink === 1 && end.dev === stat.dev && end.ino === stat.ino
      && end.size === stat.size && end.mtimeMs === stat.mtimeMs && end.ctimeMs === stat.ctimeMs;
  });
}

/**
 * Remove an attachment file and its sidecar metadata from <stateDir>/attachments/.
 */
export function removeAttachmentFiles(stateDir, fileName) {
  const match = ATTACHMENT_FILE_RE.exec(String(fileName || '').trim());
  if (!match) return false;
  const target = path.join(stateDir, 'attachments', match[0]);
  try { fs.rmSync(target, { force: true }); } catch {}
  try { fs.rmSync(`${target}.meta.json`, { force: true }); } catch {}
  return true;
}

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { unsatisfiable: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { unsatisfiable: true };
  if (totalSize <= 0) return { unsatisfiable: true };

  if (rawStart === '') {
    const suffixLen = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { unsatisfiable: true };
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1, unsatisfiable: false };
  }

  const start = Number(rawStart);
  const end = rawEnd === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(rawEnd));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
    return { unsatisfiable: true };
  }
  return { start, end, unsatisfiable: false };
}

function buildContentDisposition(displayName, forceDownload, kind) {
  const mode = (forceDownload || kind === 'file') ? 'attachment' : 'inline';
  const asciiFallback = String(displayName || 'attachment')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(displayName || 'attachment')
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Stream an attachment with HEAD, HTTP 206 Range requests, Content-Disposition,
 * and sandbox CSP for HTML files.
 */
export function streamAttachmentResponse(req, res, fileInfo, { forceDownload = false } = {}) {
  if (!fileInfo) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '未找到该附件' }));
    return;
  }

  let opened;
  try {
    opened = openVerifiedRegularFileSync(fileInfo.absPath, {
      withinDir: fileInfo.attachmentsDir || path.dirname(fileInfo.absPath),
      maxBytes: MAX_INBOX_ATTACHMENT_BYTES,
      requireSingleLink: true,
    });
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '未找到该附件' }));
    return;
  }

  const totalSize = Number(opened.stat.size);
  const parsedRange = parseByteRange(req.headers?.range, totalSize);
  const baseHeaders = {
    'Content-Type': fileInfo.mimeType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': buildContentDisposition(fileInfo.displayName, forceDownload, fileInfo.kind),
    ...(fileInfo.kind === 'html' ? { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms' } : {}),
  };

  if (parsedRange?.unsatisfiable) {
    try { fs.closeSync(opened.fd); } catch {}
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${totalSize}`,
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  const start = parsedRange ? parsedRange.start : 0;
  const end = parsedRange ? parsedRange.end : Math.max(0, totalSize - 1);
  const chunkLen = totalSize === 0 ? 0 : (end - start + 1);
  const status = parsedRange ? 206 : 200;

  res.writeHead(status, {
    ...baseHeaders,
    ...(parsedRange ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
    'Content-Length': String(chunkLen),
  });

  if (String(req.method || 'GET').toUpperCase() === 'HEAD' || chunkLen === 0) {
    try { fs.closeSync(opened.fd); } catch {}
    res.end();
    return;
  }

  const stream = fs.createReadStream('', { fd: opened.fd, start, end, autoClose: true });
  stream.on('error', () => {
    try { stream.destroy(); } catch {}
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '读取附件失败' }));
    } else {
      res.destroy();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}
