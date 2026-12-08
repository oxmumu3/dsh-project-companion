#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileMarkdownToStudyDeck,
  renderStudyDeckPortableHtml,
  STUDY_DECK_PRESETS,
} from '../lib/study-decks.mjs';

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

function loadBridgeConfig() {
  const stateDir = getStateDir();
  const cfgPath = path.join(stateDir, 'config.json');
  const cfg = readJsonOptional(cfgPath);
  const token = process.env.DOT_BRIDGE_TOKEN?.trim() || String(cfg?.bearerToken || '').trim();
  if (!token) throw new Error(`未找到 DSH Dot Bridge 凭证: ${cfgPath}`);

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
  return { stateDir, port, token };
}

function usage(code = 0) {
  const presets = Object.keys(STUDY_DECK_PRESETS).join('|');
  const msg = `dot-study-deck — 将任意 Markdown 目录编译为 DSH Dot 随身学习本（.dotdeck.json + 便携宣纸 HTML）

用法:
  dot-study-deck build --input <目录或MD路径> [选项]   编译学习本（可同时发布到手机 & 导出 HTML）
  dot-study-deck list                                查看已同步的随身学习本
  dot-study-deck export-html --id <id> --out <路径>  导出单文件宣纸便携 HTML

选项:
  --input <路径>       输入目录或 Markdown 文件（可多次传 --input）
  --title <标题>       学习本标题
  --subtitle <副标题>  学习本副标题
  --workspace <名称>   所属工作区/主题名称
  --preset <类型>      预设：${presets}（默认 general）
  --id <ID>            自定义学习本 ID（更新同 ID 自动保留学习进度）
  --out-json <路径>    写入 .dotdeck.json 文件
  --out-html <路径>    写入宣纸便携 HTML 文件
  --publish            发布到本机 DSH Dot Bridge（手机端立即可刷）
  --pin                发布时置顶到「今天」焦点卡组（与微卡片共享 <=2 配额）
  --json               输出完整 JSON
`;
  process.stdout.write(msg);
  process.exit(code);
}

const BOOL_FLAGS = new Set(['publish', 'pin', 'json', 'help']);

function parseArgs(argv) {
  const positionals = [];
  const flags = { inputs: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') usage(0);
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const key = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      const val = eq === -1 ? undefined : tok.slice(eq + 1);
      if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        const nextVal = val !== undefined ? val : argv[++i];
        if (nextVal === undefined) throw new Error(`参数 --${key} 缺少值`);
        if (key === 'input') flags.inputs.push(nextVal);
        else flags[key] = nextVal;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] || '';
  if (!cmd) usage(1);

  if (cmd === 'build') {
    if (flags.inputs.length === 0) throw new Error('请通过 --input 提供 Markdown 文件或目录');
    const deck = compileMarkdownToStudyDeck({
      inputPaths: flags.inputs,
      title: flags.title || '',
      subtitle: flags.subtitle || '',
      workspaceTitle: flags.workspace || '知识学习',
      preset: flags.preset || 'general',
      deckId: flags.id || null,
      pinnedToToday: Boolean(flags.pin),
    });

    if (flags['out-json']) {
      const outJson = path.resolve(flags['out-json']);
      fs.mkdirSync(path.dirname(outJson), { recursive: true });
      fs.writeFileSync(outJson, JSON.stringify(deck, null, 2), 'utf8');
    }
    if (flags['out-html']) {
      const outHtml = path.resolve(flags['out-html']);
      fs.mkdirSync(path.dirname(outHtml), { recursive: true });
      fs.writeFileSync(outHtml, renderStudyDeckPortableHtml(deck), 'utf8');
    }

    let publishRes = null;
    if (flags.publish) {
      const { port, token } = loadBridgeConfig();
      const res = await fetch(`http://127.0.0.1:${port}/api/study-decks`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ deck }),
      });
      publishRes = await res.json();
      if (!res.ok || !publishRes?.ok) {
        throw new Error(publishRes?.error || `发布失败 HTTP ${res.status}`);
      }
    }

    const summary = {
      ok: true,
      id: deck.id,
      title: deck.title,
      sections: deck.sections.length,
      drills: deck.drills.length,
      cards: deck.cards.length,
      published: Boolean(publishRes?.ok),
      pinnedToToday: publishRes?.summary?.pinnedToToday ?? deck.pinnedToToday,
    };
    process.stdout.write(JSON.stringify(flags.json ? { ...summary, deck } : summary, null, 2) + '\n');
    return;
  }

  if (cmd === 'list') {
    const { port, token } = loadBridgeConfig();
    const res = await fetch(`http://127.0.0.1:${port}/api/study-decks`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    if (!res.ok || !json?.ok) throw new Error(json?.error || `HTTP ${res.status}`);
    process.stdout.write(JSON.stringify(json, null, 2) + '\n');
    return;
  }

  if (cmd === 'export-html') {
    if (!flags.id) throw new Error('请提供 --id');
    const { port, token } = loadBridgeConfig();
    const res = await fetch(`http://127.0.0.1:${port}/api/study-decks/${encodeURIComponent(flags.id)}/export-html`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`导出失败 HTTP ${res.status}`);
    const html = await res.text();
    const outPath = path.resolve(flags.out || `${flags.id}.html`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html, 'utf8');
    process.stdout.write(JSON.stringify({ ok: true, id: flags.id, out: outPath, bytes: Buffer.byteLength(html) }) + '\n');
    return;
  }

  throw new Error(`未知子命令：${cmd}`);
}

main().catch((err) => {
  process.stderr.write(`${err?.message || err}\n`);
  process.exit(1);
});
