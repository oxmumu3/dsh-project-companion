#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStdioServer } from '../mcp/dot-iphone-mcp-server.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || '';

if (!cmd) {
  runStdioServer();
} else {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const bridgeBin = path.join(__dirname, 'dot-mobile-bridge.mjs');
  const reqPkg = createRequire(import.meta.url);
  let version;
  try {
    ({ version } = reqPkg('../package.json'));
  } catch {
    ({ version } = reqPkg('../../../package.json'));
  }

  if (cmd === '--version' || cmd === '-v') {
    console.log(`dot-iphone-mcp/${version}`);
  } else if (cmd === 'pair' || cmd === 'pin' || cmd === 'doctor' || cmd === 'install-agent' || cmd === 'uninstall-agent') {
    const res = spawnSync(process.execPath, [bridgeBin, ...args], { stdio: 'inherit' });
    process.exitCode = res.status ?? 0;
  } else if (cmd === 'setup') {
    const nodeBin = process.execPath;
    console.log(
      [
        `dot-iphone-mcp v${version}`,
        '',
        '1) Claude Code (~/.claude.json) / Antigravity (~/.gemini/config/mcp_config.json) / Cursor (.cursor/mcp.json):',
        JSON.stringify(
          {
            mcpServers: {
              iphone: {
                command: nodeBin,
                args: [__filename],
              },
            },
          },
          null,
          2,
        ),
        '',
        '2) Codex (~/.codex/config.toml):',
        '[mcp_servers.iphone]',
        `command = "${nodeBin}"`,
        `args = ["${__filename}"]`,
        '',
        '3) Pair iPhone once: run `dot-iphone-mcp pair` (or `dot-mobile-bridge pair`) and enter the 6-digit PIN in App Store DSH Dot.',
      ].join('\n'),
    );
  } else {
    console.log(
      [
        `dot-iphone-mcp v${version} — Stdio MCP Server & CLI`,
        '',
        'Usage:',
        '  dot-iphone-mcp                 Start stdio JSON-RPC 2.0 MCP server (default)',
        '  dot-iphone-mcp setup           Print ready-to-paste config snippets for Claude/Codex/Cursor/Antigravity',
        '  dot-iphone-mcp pair            Show 6-digit pairing PIN for iPhone DSH Dot',
        '  dot-iphone-mcp doctor          Check local dot-mobile-bridge health & tunnel status',
        '  dot-iphone-mcp install-agent   Install macOS LaunchAgent auto-start for dot-mobile-bridge',
      ].join('\n'),
    );
  }
}
