#!/usr/bin/env node
/**
 * Web MCP Bridge + Live Monitor One-Click Launcher
 *
 * Bridges web-based AI chat interfaces (Google Gemini Web, AI Studio, ChatGPT, Grok, Perplexity)
 * via the `MCP SuperAssistant` browser extension (`http://localhost:3006/sse`) directly to:
 *   1. `@modelcontextprotocol/server-filesystem` (for reading project architecture & diffs)
 *   2. `agy-cli-bridge` MCP server (for delegating multi-step coding & testing to local CLIs: dsh / pi / codex / claude / opencode)
 * Plus launches the live visual monitor dashboard on `http://127.0.0.1:3890/?token=...`.
 *
 * Zero personal paths are stored in the repository; runtime config is generated dynamically.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnSpec } from '../lib/adapters.mjs';
import { resolveDataDir } from '../lib/store.mjs';
import { startMonitorServer } from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const MCP_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'cli-bridge-mcp.mjs');

function parseArgs(argv) {
  const workspaces = [];
  let proxyPort = Number(process.env.AGY_WEB_MCP_PORT || 3006);
  let monitorPort = Number(process.env.AGY_CLI_BRIDGE_PORT || 3890);
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      workspaces.push(resolve(argv[++i]));
    } else if (arg === '--port' && argv[i + 1]) {
      proxyPort = Number(argv[++i]) || 3006;
    } else if (arg === '--monitor-port' && argv[i + 1]) {
      monitorPort = Number(argv[++i]) || 3890;
    } else if (arg === '--no-monitor') {
      monitorPort = 0;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (!arg.startsWith('-')) {
      workspaces.push(resolve(arg));
    }
  }

  if (workspaces.length === 0) {
    workspaces.push(process.cwd());
  }

  const validWorkspaces = [];
  for (const dir of workspaces) {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) {
        validWorkspaces.push(dir);
      }
    } catch {}
  }
  if (validWorkspaces.length === 0) {
    validWorkspaces.push(process.cwd());
  }

  return { workspaces: validWorkspaces, proxyPort, monitorPort, dryRun };
}

function findNpxBinary() {
  if (process.platform === 'win32') {
    const alongsideNode = join(dirname(process.execPath), 'npx.cmd');
    if (existsSync(alongsideNode)) return alongsideNode;
    return 'npx.cmd';
  }
  const alongsideNode = join(dirname(process.execPath), 'npx');
  if (existsSync(alongsideNode)) return alongsideNode;
  return 'npx';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });

  const npxBin = findNpxBinary();
  const runtimeConfigPath = join(dataDir, 'web-mcp-runtime.json');
  const mcpConfig = {
    mcpServers: {
      filesystem: {
        command: npxBin,
        args: ['-y', '@modelcontextprotocol/server-filesystem', ...opts.workspaces]
      },
      'cli-bridge': {
        command: process.execPath,
        args: [MCP_SCRIPT],
        env: {
          AGY_CLI_BRIDGE_DATA_DIR: dataDir
        }
      }
    }
  };

  writeFileSync(runtimeConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

  process.stdout.write('\n============================================================\n');
  process.stdout.write('  CLI 引擎桥 · 网页版大模型 MCP 桥接启动器\n');
  process.stdout.write('============================================================\n');
  process.stdout.write(`[工作区目录] ${opts.workspaces.join(', ')}\n`);
  process.stdout.write(`[运行时配置] ${runtimeConfigPath}\n`);

  if (opts.dryRun) {
    process.stdout.write('[DRY-RUN] 配置生成校验成功，退出。\n');
    return;
  }

  let monitor = null;
  if (opts.monitorPort > 0) {
    try {
      monitor = await startMonitorServer({ port: opts.monitorPort, dataDir });
      process.stdout.write(`[监控面板]   http://127.0.0.1:${monitor.port}/?token=${monitor.token}\n`);
    } catch (err) {
      process.stderr.write(`[提示] 监控面板端口 ${opts.monitorPort} 启动跳过 (${err.message})\n`);
    }
  }

  process.stdout.write(`[网页端连接] http://localhost:${opts.proxyPort}/sse  (在 Chrome 插件 MCP SuperAssistant 中连接)\n`);
  process.stdout.write('------------------------------------------------------------\n');

  const proxyArgs = [
    '-y',
    '@srbhptl39/mcp-superassistant-proxy@latest',
    '--config', runtimeConfigPath,
    '--port', String(opts.proxyPort),
    '--outputTransport', 'sse'
  ];
  const spec = buildSpawnSpec(npxBin, proxyArgs);
  const child = spawn(spec.command, spec.args, {
    cwd: opts.workspaces[0],
    shell: spec.useShell,
    windowsVerbatimArguments: Boolean(spec.verbatimArgs),
    stdio: 'inherit'
  });

  const cleanup = async () => {
    try { child.kill('SIGTERM'); } catch {}
    if (monitor) {
      try { await monitor.close(); } catch {}
    }
    process.exit(0);
  };

  process.once('SIGINT', () => { void cleanup(); });
  process.once('SIGTERM', () => { void cleanup(); });

  child.on('exit', async code => {
    if (monitor) {
      try { await monitor.close(); } catch {}
    }
    process.exit(code ?? 0);
  });
}

main().catch(err => {
  process.stderr.write(`[启动失败] ${err?.message || err}\n`);
  process.exit(1);
});
