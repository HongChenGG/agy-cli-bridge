#!/usr/bin/env node
/**
 * Web MCP Bridge + Live Monitor One-Click Launcher
 *
 * Features:
 *   - Supports single or multiple workspace folders (`--workspace dir1 --workspace dir2`, or drag-and-drop onto `start-web-mcp.cmd`)
 *   - Remembers last used workspace directories in local plugin settings (outside git)
 *   - Starts live Token & Task Monitor UI (`http://127.0.0.1:3890/?token=...`) with optional `--open` auto-browser launch
 *   - Starts `@srbhptl39/mcp-superassistant-proxy` on `http://localhost:3006/sse` bridging `filesystem` + `cli-bridge`
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnSpec, killProcessTree } from '../lib/adapters.mjs';
import { isProcessAlive, readSettings, resolveDataDir, writeSettings } from '../lib/store.mjs';
import { startMonitorServer } from '../sidecars/monitor/main.mjs';

process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});

function safeWrite(stream, text) {
  try {
    stream?.write?.(text);
  } catch {}
}

function probeHostPort(host, port, timeoutMs) {
  return new Promise(resolveProbe => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolveProbe(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function probeLocalPort(port, timeoutMs = 200) {
  if (!Number.isInteger(port) || port <= 0) {
    return Promise.resolve(false);
  }
  return new Promise(resolveAll => {
    let settled = false;
    let remaining = 2;
    for (const host of ['127.0.0.1', '::1']) {
      probeHostPort(host, port, timeoutMs).then(ok => {
        if (settled) return;
        if (ok) {
          settled = true;
          resolveAll(true);
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolveAll(false);
        }
      });
    }
  });
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const MCP_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'cli-bridge-mcp.mjs');

function parseArgs(argv, dataDir) {
  const workspaces = [];
  let proxyPort = Number(process.env.AGY_WEB_MCP_PORT || 3006);
  let monitorPort = Number(process.env.AGY_CLI_BRIDGE_PORT || 3890);
  let dryRun = false;
  let openBrowser = false;
  let useSaved = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--workspace' || arg === '-w') && argv[i + 1]) {
      const rawVal = String(argv[++i]).trim();
      if (rawVal) {
        const directPath = resolve(rawVal);
        if (existsSync(directPath)) {
          workspaces.push(directPath);
        } else {
          for (const piece of rawVal.split(',')) {
            if (piece.trim()) workspaces.push(resolve(piece.trim()));
          }
        }
      }
    } else if (arg === '--port' && argv[i + 1]) {
      proxyPort = Number(argv[++i]) || 3006;
    } else if (arg === '--monitor-port' && argv[i + 1]) {
      monitorPort = Number(argv[++i]) || 3890;
    } else if (arg === '--no-monitor') {
      monitorPort = 0;
    } else if (arg === '--use-saved') {
      useSaved = true;
    } else if (arg === '--open') {
      openBrowser = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (!arg.startsWith('-')) {
      workspaces.push(resolve(arg));
    }
  }

  const dedupValid = list => {
    const out = [];
    for (const dir of list) {
      try {
        if (existsSync(dir) && statSync(dir).isDirectory() && !out.includes(dir)) {
          out.push(dir);
        }
      } catch {}
    }
    return out;
  };

  let validWorkspaces = dedupValid(workspaces);
  if (validWorkspaces.length === 0) {
    // Reuse last saved workspaces if launched with --use-saved or from inside the plugin folder
    const saved = readSettings(dataDir).lastWorkspaces || [];
    const cwd = process.cwd();
    const isInsidePlugin = cwd.toLowerCase() === PLUGIN_ROOT.toLowerCase();
    const isSystemDir = process.platform === 'win32' && cwd.toLowerCase().startsWith((process.env.SystemRoot || 'c:\\windows').toLowerCase());
    validWorkspaces = (useSaved || isInsidePlugin || isSystemDir) && saved.length > 0 ? dedupValid(saved) : dedupValid([cwd]);
    if (validWorkspaces.length === 0 && saved.length > 0) validWorkspaces = dedupValid(saved);
    if (validWorkspaces.length === 0) {
      const safeHome = existsSync(join(homedir(), 'Desktop')) ? join(homedir(), 'Desktop') : homedir();
      validWorkspaces = isSystemDir ? [safeHome] : [cwd];
    }
  }

  return { workspaces: validWorkspaces, proxyPort, monitorPort, dryRun, openBrowser };
}

function findNpxRunner() {
  const nodeDir = dirname(process.execPath);
  // Prefer invoking npx-cli.js directly via node.exe to avoid extra cmd.exe wrapper processes on Windows
  const npxCliCandidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')
  ];
  for (const cliJs of npxCliCandidates) {
    if (existsSync(cliJs)) {
      return { command: process.execPath, prefixArgs: [cliJs], directNode: true };
    }
  }
  if (process.platform === 'win32') {
    const alongsideNode = join(nodeDir, 'npx.cmd');
    return { command: existsSync(alongsideNode) ? alongsideNode : 'npx.cmd', prefixArgs: [], directNode: false };
  }
  const alongsideNode = join(nodeDir, 'npx');
  return { command: existsSync(alongsideNode) ? alongsideNode : 'npx', prefixArgs: [], directNode: false };
}

function openUrlInBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const safeUrl = String(url).replace(/&/g, '^&');
      spawn('cmd.exe', ['/d', '/c', 'start', '', safeUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

async function main() {
  const dataDir = resolveDataDir();
  mkdirSync(dataDir, { recursive: true });
  const opts = parseArgs(process.argv.slice(2), dataDir);

  if (!opts.dryRun) {
    try { writeSettings({ lastWorkspaces: opts.workspaces }, dataDir); } catch {}
  }

  const npx = findNpxRunner();
  const runtimeConfigPath = join(dataDir, 'web-mcp-runtime.json');
  const mcpConfig = {
    mcpServers: {
      filesystem: {
        command: npx.command,
        args: [...npx.prefixArgs, '-y', '@modelcontextprotocol/server-filesystem', ...opts.workspaces]
      },
      'cli-bridge': {
        command: process.execPath,
        args: [MCP_SCRIPT],
        env: {
          AGY_CLI_BRIDGE_DATA_DIR: dataDir,
          AGY_WEB_MCP_MODE: '1'
        }
      }
    }
  };

  writeFileSync(runtimeConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

  safeWrite(process.stdout, '\n============================================================\n');
  safeWrite(process.stdout, '  驭码 CodePilot · 网页版大模型 MCP 启动器\n');
  safeWrite(process.stdout, '============================================================\n');
  safeWrite(process.stdout, `[工作区目录] ${opts.workspaces.join(' | ')}\n`);
  safeWrite(process.stdout, `[运行时配置] ${runtimeConfigPath}\n`);

  if (opts.dryRun) {
    safeWrite(process.stdout, '[DRY-RUN] 配置生成校验成功，退出。\n');
    return;
  }

  const bridgeStateFile = join(dataDir, 'web-bridge.json');
  const monitorAlive = opts.monitorPort > 0 ? await probeLocalPort(opts.monitorPort) : true;
  const proxyAlive = await probeLocalPort(opts.proxyPort);

  let otherLauncherAlive = false;
  if (existsSync(bridgeStateFile)) {
    try {
      const prev = JSON.parse(readFileSync(bridgeStateFile, 'utf8'));
      const prevLauncherPid = Number(prev?.launcherPid) || 0;
      if (prevLauncherPid > 0 && prevLauncherPid !== process.pid && isProcessAlive(prevLauncherPid)) {
        otherLauncherAlive = true;
      }
    } catch {}
  }

  if ((proxyAlive && monitorAlive) || (otherLauncherAlive && monitorAlive)) {
    return;
  }

  let monitor = null;
  if (opts.monitorPort > 0 && !monitorAlive) {
    try {
      monitor = await startMonitorServer({ port: opts.monitorPort, dataDir });
      const monitorUrl = `http://127.0.0.1:${monitor.port}/?token=${monitor.token}`;
      safeWrite(process.stdout, `[监控面板]   ${monitorUrl}\n`);
      if (opts.openBrowser) openUrlInBrowser(monitorUrl);
    } catch (err) {
      safeWrite(process.stderr, `[提示] 监控面板端口 ${opts.monitorPort} 启动跳过 (${err.message})\n`);
    }
  }

  if (proxyAlive || otherLauncherAlive) {
    if (monitor) {
      const closeMonitorOnly = async () => {
        try { await monitor.close(); } catch {}
        process.exit(0);
      };
      process.once('SIGINT', () => { void closeMonitorOnly(); });
      process.once('SIGTERM', () => { void closeMonitorOnly(); });
      return;
    }
    return;
  }

  safeWrite(process.stdout, `[网页端连接] http://localhost:${opts.proxyPort}/sse  (在 Chrome 插件 MCP SuperAssistant 中连接)\n`);
  safeWrite(process.stdout, '------------------------------------------------------------\n');

  const proxyArgs = [
    ...npx.prefixArgs,
    '-y',
    '@srbhptl39/mcp-superassistant-proxy@latest',
    '--config', runtimeConfigPath,
    '--port', String(opts.proxyPort),
    '--outputTransport', 'sse'
  ];
  const spec = npx.directNode
    ? { command: npx.command, args: proxyArgs, useShell: false, verbatimArgs: false }
    : buildSpawnSpec(npx.command, proxyArgs);

  try {
    writeFileSync(bridgeStateFile, JSON.stringify({
      pid: 0,
      launcherPid: process.pid,
      port: opts.proxyPort,
      workspaces: opts.workspaces,
      startedAt: Date.now()
    }, null, 2), 'utf8');
  } catch {}

  const child = spawn(spec.command, spec.args, {
    cwd: opts.workspaces[0],
    shell: spec.useShell,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spec.verbatimArgs),
    stdio: Boolean(process.stdout && process.stdout.isTTY) ? 'inherit' : 'ignore'
  });

  if (child.pid) {
    try {
      writeFileSync(bridgeStateFile, JSON.stringify({
        pid: child.pid,
        launcherPid: process.pid,
        port: opts.proxyPort,
        workspaces: opts.workspaces,
        startedAt: Date.now()
      }, null, 2), 'utf8');
    } catch {}
  }

  let exiting = false;
  let childExited = false;
  const cleanup = async (code = 0) => {
    if (exiting) return;
    exiting = true;
    try { unlinkSync(bridgeStateFile); } catch {}
    if (!childExited) {
      try {
        if (child.pid) killProcessTree(child.pid);
        else child.kill('SIGTERM');
      } catch {}
    }
    if (monitor) {
      try { await monitor.close(); } catch {}
    }
    process.exit(code);
  };

  process.once('SIGINT', () => { void cleanup(0); });
  process.once('SIGTERM', () => { void cleanup(0); });

  const bootstrapParentPid = Number(process.env.AGY_BOOTSTRAP_PARENT_PID || 0);
  if (bootstrapParentPid > 0 && bootstrapParentPid !== process.pid) {
    setInterval(() => {
      if (!isProcessAlive(bootstrapParentPid)) void cleanup(0);
    }, 2500).unref?.();
  }

  child.once('error', err => {
    childExited = true;
    safeWrite(process.stderr, `[代理启动失败] 无法拉起 ${npx.command}: ${err?.message || err}\n`);
    if (exiting) return;
    try { unlinkSync(bridgeStateFile); } catch {}
    if (!monitor) void cleanup(1);
  });

  child.once('exit', code => {
    childExited = true;
    if (exiting) return;
    try { unlinkSync(bridgeStateFile); } catch {}
    if (!monitor) void cleanup(code ?? 0);
  });
}

main().catch(err => {
  safeWrite(process.stderr, `[启动失败] ${err?.message || err}\n`);
  process.exit(1);
});
