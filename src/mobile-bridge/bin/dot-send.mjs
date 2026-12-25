#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  MAX_INBOX_ATTACHMENT_BYTES,
  MAX_INBOX_ATTACHMENTS,
  openVerifiedRegularFileSync,
} from '../lib/media-inbox.mjs';
import { computeStreamingUploadSha256, readPeerMeshConfigSafe, signPeerRequest } from '../lib/peer-mesh.mjs';

const DUAL_PUSH_TIMEOUT_MS = 8_000;
const STREAM_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;

const SUPPORTED_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic']);
const naturalCompare = new Intl.Collator('zh-Hans-u-kn-true', { numeric: true, sensitivity: 'base' }).compare;

function isSupportedImageName(fileName) {
  const ext = path.extname(String(fileName || '')).slice(1).toLowerCase();
  return SUPPORTED_IMAGE_EXTS.has(ext);
}

function collectImagePaths(rawArgs, { forceNaturalSort = false } = {}) {
  const seen = new Set();
  const resolved = [];
  let singleDirName = '';

  for (const raw of rawArgs) {
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) {
      throw new Error(`图片路径不存在: ${raw}`);
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      if (rawArgs.length === 1) singleDirName = path.basename(abs);
      const entries = fs.readdirSync(abs, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && isSupportedImageName(entry.name))
        .map((entry) => entry.name)
        .sort(naturalCompare);
      for (const name of entries) {
        const full = path.join(abs, name);
        const fstat = fs.statSync(full);
        if (fstat.isFile() && !seen.has(full)) {
          seen.add(full);
          resolved.push(full);
        }
      }
    } else if (stat.isFile()) {
      if (!isSupportedImageName(abs)) {
        throw new Error(`不支持的图片格式: ${path.basename(abs)}（支持 png/jpg/jpeg/webp/gif/heic）`);
      }
      if (!seen.has(abs)) {
        seen.add(abs);
        resolved.push(abs);
      }
    } else {
      throw new Error(`仅支持图片文件或目录: ${raw}`);
    }
  }

  if (forceNaturalSort) {
    resolved.sort((a, b) => naturalCompare(path.basename(a), path.basename(b)));
  }
  if (resolved.length === 0) {
    throw new Error('未找到可发送的图片文件');
  }
  if (resolved.length > MAX_INBOX_ATTACHMENTS) {
    throw new Error(`单组最多支持 ${MAX_INBOX_ATTACHMENTS} 张图片（当前 ${resolved.length} 张），请分批发送或筛选后再推`);
  }
  return { paths: resolved, singleDirName };
}

function getStateDir() {
  return process.env.DOT_BRIDGE_STATE_DIR
    || process.env.DOT_MOBILE_STATE_DIR
    || path.join(os.homedir(), '.dsh', 'dot-mobile-bridge');
}

function readJsonOptional(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeHttpBaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function collectDualPushTargets(mesh, localPort) {
  if (!mesh || typeof mesh !== 'object' || !mesh.instanceId) return [];
  const localSelfUrls = new Set([
    `http://127.0.0.1:${localPort}`,
    `http://localhost:${localPort}`,
    `http://[::1]:${localPort}`,
  ]);
  const targets = [];
  const seenRemoteIds = new Set();

  const registerTarget = (remoteId, label, urls, peerToken) => {
    if (!peerToken || !remoteId || remoteId === mesh.instanceId || seenRemoteIds.has(remoteId)) return;
    const cleanUrls = [];
    const seenUrl = new Set();
    for (const candidate of urls) {
      const clean = normalizeHttpBaseUrl(candidate);
      if (clean && !localSelfUrls.has(clean) && !seenUrl.has(clean)) {
        seenUrl.add(clean);
        cleanUrls.push(clean);
      }
    }
    if (cleanUrls.length === 0) return;
    seenRemoteIds.add(remoteId);
    targets.push({
      remoteId,
      label: String(label || '协同电脑').trim() || '协同电脑',
      urls: cleanUrls,
      peerAuth: { instanceId: mesh.instanceId, peerToken },
    });
  };

  if (mesh.pairedHub && typeof mesh.pairedHub === 'object' && mesh.pairedHub.peerToken) {
    registerTarget(
      mesh.pairedHub.hubId || 'paired-hub',
      mesh.pairedHub.deviceName || '常驻电脑',
      [mesh.pairedHub.primaryHubUrl, ...(Array.isArray(mesh.pairedHub.reachableUrls) ? mesh.pairedHub.reachableUrls : [])],
      mesh.pairedHub.peerToken,
    );
  }
  if (Array.isArray(mesh.peers)) {
    for (const peer of mesh.peers) {
      if (!peer || typeof peer !== 'object' || !peer.peerToken) continue;
      registerTarget(
        peer.peerId,
        peer.label || peer.deviceName || '协同电脑',
        [peer.baseUrl, ...(Array.isArray(peer.reachableUrls) ? peer.reachableUrls : [])],
        peer.peerToken,
      );
    }
  }
  return targets;
}

function loadBridgeConfig() {
  const stateDir = getStateDir();
  const cfgPath = path.join(stateDir, 'config.json');
  const cfg = readJsonOptional(cfgPath);
  const mesh = readPeerMeshConfigSafe(stateDir);
  const envHubUrl = process.env.DOT_SEND_HUB_URL?.trim() || '';
  const token = process.env.DOT_SEND_HUB_TOKEN?.trim()
    || process.env.DOT_BRIDGE_TOKEN?.trim()
    || String(cfg?.bearerToken || '').trim();
  const fallbackMeshHubUrl = !token && typeof mesh?.hubUrl === 'string' ? mesh.hubUrl.trim() : '';
  const rawHubUrl = envHubUrl || fallbackMeshHubUrl;
  const hubUrl = rawHubUrl ? rawHubUrl.replace(/\/+$/, '') : null;

  const peerAuth = hubUrl && mesh?.pairedHub?.peerToken && mesh?.instanceId
    ? { instanceId: mesh.instanceId, peerToken: mesh.pairedHub.peerToken }
    : null;
  if (!token && !peerAuth) throw new Error(`未找到 DSH Dot Bridge 凭证: ${cfgPath}`);

  let port = Number(process.env.DOT_BRIDGE_PORT || 0);
  if (!port) {
    const endpoint = readJsonOptional(path.join(stateDir, 'butler-endpoint.json'));
    if (endpoint && Number.isInteger(endpoint.port) && endpoint.port > 0) {
      let alive = false;
      try {
        if (Number.isInteger(endpoint.pid) && endpoint.pid > 0) {
          process.kill(endpoint.pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive || !cfg?.port) port = endpoint.port;
    }
  }
  if (!port) port = Number(process.env.DOT_MOBILE_PORT || cfg?.port || 58471);
  const dualPushTargets = !hubUrl ? collectDualPushTargets(mesh, port) : [];
  return { stateDir, port, token, hubUrl, peerAuth, dualPushTargets };
}

function usage(code = 0) {
  const msg = `dot-send — 推送文字 / 长文 / 图片 / 音视频 / HTML / 任意文件直达 DSH Dot（零微信噪音）

用法:
  dot-send send [标题] <正文>            推送文字通知（默认不走微信兜底）
  dot-send image <图片路径> [说明]       推送单张图片（支持原图查看、缩放、存相册）
  dot-send images <路径/目录...>         整组推送多张图片（最多 20 张，1 条聚合卡片，手机端可按原序全存相册）
  dot-send video <视频路径> [说明]       推送视频（支持 Range 流式播放、存相册/文件）
  dot-send audio <音频路径> [说明]       推送音频（支持端内播放、存文件/分享）
  dot-send file  <文件路径> [说明]       推送 PDF / Office / ZIP 等任意文件
  dot-send html  <HTML路径> [标题/说明]  推送 HTML 网页预览（端内安全沙箱渲染）
  dot-send article <MD路径> [标题]       读取 Markdown 全文推送并附带 .md 文件下载
  dot-send status                        查看 DSH Dot Bridge 在线与推送状态

选项:
  --title <标题>           指定通知/新报标题
  --text <正文>            指定正文内容
  --sort                   整组图片按文件名自然顺序重排（目录扫描默认已开启）
  --urgent                 高优即时推送（跳过 30s 合并窗口）
  --whisper                轻提醒样式（仅在无未读重卡时亮底栏流光）
  --wechat-fallback        手机长期断联时允许回落微信兜底（默认关闭）
  --quick-reply <文案>     附加快捷回复胶囊（可重复最多 3 次）
  --source <来源标记>      记录来源标签（默认 dot-send）
  --dry-run                仅校验附件与通道，不写入消息也不发推送
  --json                   输出原始 JSON 响应
`;
  process.stdout.write(msg);
  process.exit(code);
}

const BOOLEAN_FLAGS = new Set(['urgent', 'whisper', 'wechat-fallback', 'dry-run', 'json', 'sort', 'help']);

function parseArgs(argv) {
  const positionals = [];
  const flags = { quickReplies: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') usage(0);
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const val = eq === -1 ? undefined : token.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const nextVal = val !== undefined ? val : argv[++i];
        if (nextVal === undefined) throw new Error(`参数 --${key} 缺少值`);
        if (key === 'quick-reply') {
          if (flags.quickReplies.length < 3) flags.quickReplies.push(nextVal);
        } else {
          flags[key] = nextVal;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

async function callBridge(cfg, pathname, method = 'GET', body = null, { timeoutMs = 0 } = {}) {
  const baseUrl = cfg.hubUrl || `http://127.0.0.1:${cfg.port}`;
  const url = `${baseUrl}${pathname}`;
  const bodyStr = body !== null ? JSON.stringify(body) : null;
  let headers;
  if (cfg.hubUrl && pathname.startsWith('/api/peer-node/') && cfg.peerAuth) {
    headers = signPeerRequest({
      peerToken: cfg.peerAuth.peerToken,
      instanceId: cfg.peerAuth.instanceId,
      method,
      pathname,
      bodyBytes: bodyStr || '',
    });
  } else {
    headers = { Authorization: `Bearer ${cfg.token}` };
  }
  if (bodyStr !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    ...(bodyStr !== null ? { body: bodyStr } : {}),
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Bridge 返回非 JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || parsed?.ok === false) {
    throw new Error(parsed?.error || `HTTP ${res.status}`);
  }
  return parsed;
}

async function uploadRemoteFileToHub(cfg, item, { preservedAttachment = null, timeoutMs = 0 } = {}) {
  const opened = openVerifiedRegularFileSync(item.filePath, { maxBytes: MAX_INBOX_ATTACHMENT_BYTES });
  const totalBytes = opened.stat.size;
  const pathname = '/api/peer-node/inbox-upload';
  const encodedName = encodeURIComponent(preservedAttachment?.displayName || item.displayName || path.basename(item.filePath));
  const preservedId = typeof preservedAttachment?.id === 'string' && /^att-[A-Za-z0-9_-]{6,80}$/i.test(preservedAttachment.id)
    ? preservedAttachment.id
    : '';
  const preservedFileName = typeof preservedAttachment?.fileName === 'string' && /^att-[A-Za-z0-9_-]+\.[a-z0-9]{1,12}$/i.test(preservedAttachment.fileName)
    ? preservedAttachment.fileName
    : '';
  const extraHeaders = {
    'X-File-Name': encodedName,
    'X-Attachment-Kind': String(preservedAttachment?.kind || item.kind || 'auto'),
    'X-Source-Tag': String(item.sourceTag || 'dot-send'),
    'Content-Type': String(preservedAttachment?.mimeType || 'application/octet-stream'),
    'Content-Length': String(totalBytes),
    ...(preservedId ? { 'X-Attachment-Id': preservedId } : {}),
    ...(preservedFileName ? { 'X-Stored-File-Name': preservedFileName } : {}),
  };
  const uploadSha = computeStreamingUploadSha256({
    'x-file-name': encodedName,
    'content-length': String(totalBytes),
    ...(preservedId ? { 'x-attachment-id': preservedId } : {}),
  });
  const authHeaders = cfg.peerAuth
    ? signPeerRequest({
        peerToken: cfg.peerAuth.peerToken,
        instanceId: cfg.peerAuth.instanceId,
        method: 'POST',
        pathname,
        bodySha256Override: uploadSha,
      })
    : { Authorization: `Bearer ${cfg.token}` };

  let bodyPayload;
  let useHalfDuplex = false;
  if (totalBytes <= STREAM_UPLOAD_THRESHOLD_BYTES) {
    try {
      const buf = Buffer.allocUnsafe(totalBytes);
      let pos = 0;
      while (pos < totalBytes) {
        const n = fs.readSync(opened.fd, buf, pos, totalBytes - pos, pos);
        if (n <= 0) break;
        pos += n;
      }
      bodyPayload = buf.subarray(0, pos);
    } finally {
      try { fs.closeSync(opened.fd); } catch {}
    }
  } else {
    bodyPayload = Readable.toWeb(fs.createReadStream('', { fd: opened.fd, autoClose: true }));
    useHalfDuplex = true;
  }

  const res = await fetch(`${cfg.hubUrl}${pathname}`, {
    method: 'POST',
    headers: { ...authHeaders, ...extraHeaders },
    body: bodyPayload,
    ...(useHalfDuplex ? { duplex: 'half' } : {}),
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const parsed = await res.json();
  if (!res.ok || !parsed?.ok || !parsed.attachment) {
    throw new Error(parsed?.error || `跨机附件上传失败 (HTTP ${res.status})`);
  }
  return parsed.attachment;
}

async function bestEffortDualPushToTargets({
  targets = [],
  localResult,
  files = [],
  title,
  text,
  surface,
  quickReplies,
  sourceTag,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const localAttachments = Array.isArray(localResult?.attachments) ? localResult.attachments : [];
  const summary = [];

  for (const target of targets) {
    const deadlineMs = Date.now() + DUAL_PUSH_TIMEOUT_MS;
    const remainingMs = () => Math.max(150, deadlineMs - Date.now());
    let deliveredUrl = null;
    let lastErr = null;

    for (const baseUrl of target.urls) {
      if (Date.now() >= deadlineMs) {
        lastErr = new Error('连接超时');
        break;
      }
      const targetCfg = {
        hubUrl: baseUrl,
        peerAuth: target.peerAuth,
        token: '',
      };
      try {
        const uploadedAttachments = [];
        for (let i = 0; i < files.length; i += 1) {
          if (Date.now() >= deadlineMs) throw new Error('上传超时');
          uploadedAttachments.push(
            await uploadRemoteFileToHub(targetCfg, files[i], {
              preservedAttachment: localAttachments[i] || null,
              timeoutMs: remainingMs(),
            }),
          );
        }
        await callBridge(
          targetCfg,
          '/api/peer-node/inbox-push',
          'POST',
          {
            messageId: localResult?.messageId || null,
            title,
            text,
            surface,
            quickReplies,
            attachments: uploadedAttachments,
            urgent: false,
            dualPush: true,
            skipWeChatFallback: true,
            source: sourceTag,
            dryRun: false,
          },
          { timeoutMs: remainingMs() },
        );
        deliveredUrl = baseUrl;
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (deliveredUrl) {
      summary.push({ remoteId: target.remoteId, label: target.label, ok: true });
    } else {
      const reason = String(lastErr?.message || '目标未在线').slice(0, 120);
      process.stderr.write(`[dot-send] 提示：协同电脑（${target.label}）暂未在线，已完成本机推送（唤醒后将自动同步）：${reason}\n`);
      summary.push({ remoteId: target.remoteId, label: target.label, ok: false, warning: reason });
    }
  }
  return summary;
}

function extractMarkdownTitle(markdown, fallbackName) {
  const match = String(markdown || '').match(/^#\s+(.+)$/m);
  if (match && match[1].trim()) return match[1].trim().slice(0, 32);
  return path.basename(fallbackName, path.extname(fallbackName)).slice(0, 32) || '长文预览';
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) usage(0);
  const { positionals, flags } = parseArgs(argv);
  const cmd = (positionals[0] || '').toLowerCase();
  const rest = positionals.slice(1);
  if (!cmd) usage(0);

  const cfg = loadBridgeConfig();

  if (cmd === 'status') {
    const health = await callBridge(cfg, '/api/health', 'GET');
    if (flags.json) {
      console.log(JSON.stringify(health, null, 2));
      return;
    }
    console.log(`DSH Dot Bridge v${health.version} (${health.deviceName || 'Mac'}) · port=${cfg.port} · tunnel=${health.tunnelMode || 'none'}(${health.tunnelVerified ? 'ok' : 'pending'})`);
    return;
  }

  let title = flags.title ? String(flags.title) : '';
  let text = flags.text ? String(flags.text) : '';
  const files = [];
  const sourceTag = flags.source ? String(flags.source) : 'dot-send';

  if (cmd === 'send') {
    if (!text) {
      if (rest.length >= 2 && !title) {
        title = rest[0];
        text = rest.slice(1).join(' ');
      } else {
        text = rest.join(' ');
      }
    }
    if (!title) title = 'Mac 来信';
    if (!text) throw new Error('dot-send send 需要提供正文内容');
  } else if (['images', 'gallery', 'photos'].includes(cmd)) {
    if (rest.length === 0) throw new Error(`dot-send ${cmd} 需要至少指定 1 个图片路径或目录`);
    const { paths, singleDirName } = collectImagePaths(rest, { forceNaturalSort: Boolean(flags.sort) });
    for (const absFile of paths) {
      files.push({
        filePath: absFile,
        displayName: path.basename(absFile),
        kind: 'image',
        sourceTag,
      });
    }
    if (files.length >= 2) {
      if (!title) title = (singleDirName || `一组 ${files.length} 张图片`).slice(0, 32);
      if (!text) text = `已发送一组 ${files.length} 张图片（01→${String(files.length).padStart(2, '0')}），可在手机端按原序一键存相册。`;
    } else {
      const onlyFile = path.basename(files[0].filePath);
      if (!title) title = onlyFile.slice(0, 32);
      if (!text) text = `已发送图片：${onlyFile}`;
    }
  } else if (cmd === 'image' && rest.length >= 2 && fs.existsSync(path.resolve(rest[1]))) {
    const pathArgs = [];
    const noteArgs = [];
    let collectingPaths = true;
    for (const arg of rest) {
      const abs = path.resolve(arg);
      if (collectingPaths && fs.existsSync(abs)) {
        const st = fs.statSync(abs);
        if (st.isDirectory() || (st.isFile() && isSupportedImageName(abs))) {
          pathArgs.push(arg);
          continue;
        }
      }
      collectingPaths = false;
      noteArgs.push(arg);
    }
    const { paths, singleDirName } = collectImagePaths(pathArgs, { forceNaturalSort: Boolean(flags.sort) });
    for (const absFile of paths) {
      files.push({
        filePath: absFile,
        displayName: path.basename(absFile),
        kind: 'image',
        sourceTag,
      });
    }
    const note = noteArgs.join(' ').trim();
    if (files.length >= 2) {
      if (!title) title = (singleDirName || `一组 ${files.length} 张图片`).slice(0, 32);
      if (!text) text = note || `已发送一组 ${files.length} 张图片（01→${String(files.length).padStart(2, '0')}），可在手机端按原序一键存相册。`;
    } else {
      const onlyFile = path.basename(files[0].filePath);
      if (!title) title = onlyFile.slice(0, 32);
      if (!text) text = note || `已发送附件：${onlyFile}`;
    }
  } else if (['image', 'video', 'audio', 'file', 'html'].includes(cmd)) {
    const fileArg = rest[0];
    if (!fileArg) throw new Error(`dot-send ${cmd} 需要指定文件路径`);
    const absFile = path.resolve(fileArg);
    if (!fs.existsSync(absFile)) throw new Error(`文件不存在: ${absFile}`);
    files.push({
      filePath: absFile,
      displayName: path.basename(absFile),
      kind: cmd === 'file' ? 'auto' : cmd,
      sourceTag,
    });
    const note = rest.slice(1).join(' ').trim();
    if (!text) text = note || `已发送${cmd === 'html' ? '网页预览' : '附件'}：${path.basename(absFile)}`;
    if (!title) title = path.basename(absFile).slice(0, 32);
  } else if (cmd === 'article') {
    const mdArg = rest[0];
    if (!mdArg) throw new Error('dot-send article 需要指定 Markdown 文件路径');
    const absMd = path.resolve(mdArg);
    if (!fs.existsSync(absMd)) throw new Error(`Markdown 文件不存在: ${absMd}`);
    const stat = fs.statSync(absMd);
    if (!stat.isFile() || stat.size > 512 * 1024) {
      throw new Error('Markdown 文章需为 <= 512KB 的普通文件；更大文件请改用 dot-send file');
    }
    const mdBody = fs.readFileSync(absMd, 'utf8');
    if (!title) title = rest.slice(1).join(' ').trim() || extractMarkdownTitle(mdBody, absMd);
    if (!text) text = mdBody;
    files.push({
      filePath: absMd,
      displayName: path.basename(absMd),
      kind: 'file',
      sourceTag,
    });
  } else {
    throw new Error(`未知子命令: ${cmd}（支持 send / image / images / video / audio / file / html / article / status）`);
  }

  let out;
  if (cfg.hubUrl) {
    const uploadedAttachments = [];
    if (!flags['dry-run']) {
      for (const item of files) {
        uploadedAttachments.push(await uploadRemoteFileToHub(cfg, item));
      }
    }
    out = await callBridge(cfg, '/api/peer-node/inbox-push', 'POST', {
      title,
      text,
      surface: flags.whisper ? 'whisper' : 'card',
      quickReplies: flags.quickReplies,
      attachments: uploadedAttachments,
      urgent: Boolean(flags.urgent),
      skipWeChatFallback: !flags['wechat-fallback'],
      source: sourceTag,
      dryRun: Boolean(flags['dry-run']),
    });
  } else {
    out = await callBridge(cfg, '/api/inbox/push', 'POST', {
      title,
      text,
      surface: flags.whisper ? 'whisper' : 'card',
      quickReplies: flags.quickReplies,
      files,
      urgent: Boolean(flags.urgent),
      skipWeChatFallback: !flags['wechat-fallback'],
      source: sourceTag,
      dryRun: Boolean(flags['dry-run']),
    });
    if (!flags['dry-run'] && Array.isArray(cfg.dualPushTargets) && cfg.dualPushTargets.length > 0) {
      const dualReceipts = await bestEffortDualPushToTargets({
        targets: cfg.dualPushTargets,
        localResult: out,
        files,
        title,
        text,
        surface: flags.whisper ? 'whisper' : 'card',
        quickReplies: flags.quickReplies,
        sourceTag,
      });
      if (dualReceipts) {
        out = { ...out, dualPush: dualReceipts };
      }
    }
  }

  if (flags.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    const attSummary = out.attachments?.length ? ` · 附件 ${out.attachments.length} 个` : '';
    const modeTag = out.dryRun ? '[dry-run] ' : '';
    console.log(`${modeTag}已推送至 DSH Dot (${out.messageId || 'verified'})${attSummary} · wechatFallback=${!out.skipWeChatFallback}`);
  }
}

main().catch((err) => {
  console.error(`dot-send 错误: ${err?.message || err}`);
  process.exit(1);
});
