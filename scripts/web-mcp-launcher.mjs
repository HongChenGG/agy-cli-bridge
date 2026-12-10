#!/usr/bin/env node
/**
 * Web MCP Bridge + Live Monitor One-Click Launcher
 *
 * Features:
 *   - Supports single or multiple workspace folders (`--workspace dir1 --workspace dir2`, or drag-and-drop onto `start-web-mcp.cmd`)
 *   - Remembers last used workspace directories in local plugin settings (outside git)
 *   - Starts live Token & Task Monitor UI (`http://127.0.0.1:3890/?ticket=...`) with optional `--open` auto-browser launch
 *   - Starts `@srbhptl39/mcp-superassistant-proxy` on `http://localhost:3006/sse` bridging `filesystem` + `cli-bridge`
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnSpec, killProcessTree } from '../lib/adapters.mjs';
import { isProcessAlive, issueDashboardTicket, readSettings, resolveDataDir, writeSettings } from '../lib/store.mjs';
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

export function parseArgs(argv, dataDir = resolveDataDir()) {
  const explicitRawInputs = [];
  let proxyPort = Number(process.env.AGY_WEB_MCP_PORT || 3006);
  let monitorPort = Number(process.env.AGY_CLI_BRIDGE_PORT || 3890);
  let dryRun = false;
  let openBrowser = false;
  let useSaved = false;

  const collectExplicitWorkspace = rawInput => {
    const rawVal = String(rawInput ?? '').trim();
    if (!rawVal) {
      explicitRawInputs.push({ raw: String(rawInput ?? ''), resolved: '' });
      return;
    }
    const directPath = resolve(rawVal);
    if (!existsSync(directPath) && rawVal.includes(',')) {
      const pieces = rawVal.split(',').map(p => p.trim()).filter(Boolean);
      if (pieces.length === 0) {
        explicitRawInputs.push({ raw: rawVal, resolved: '' });
      } else {
        for (const piece of pieces) {
          explicitRawInputs.push({ raw: piece, resolved: resolve(piece) });
        }
      }
    } else {
      explicitRawInputs.push({ raw: rawVal, resolved: directPath });
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg === '--workspace' || arg === '-w') {
      if (
        i + 1 >= argv.length ||
        (String(argv[i + 1]).startsWith('-') && !existsSync(resolve(String(argv[i + 1]))))
      ) {
        explicitRawInputs.push({ raw: '', resolved: '' });
      } else {
        collectExplicitWorkspace(argv[++i]);
      }
    } else if (arg.startsWith('--workspace=')) {
      collectExplicitWorkspace(arg.slice('--workspace='.length));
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
      const trimmed = arg.trim();
      explicitRawInputs.push({ raw: arg, resolved: trimmed ? resolve(trimmed) : '' });
    }
  }

  const isValidDir = p => {
    if (!p) return false;
    try {
      return existsSync(p) && statSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  const dedupValid = list => {
    const out = [];
    const seen = new Set();
    for (const dir of list) {
      if (!isValidDir(dir)) continue;
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(dir);
      }
    }
    return out;
  };

  if (explicitRawInputs.length > 0) {
    const invalid = explicitRawInputs.filter(item => !isValidDir(item.resolved));
    if (invalid.length > 0) {
      const invalidList = invalid.map(item => item.raw || item.resolved || '(empty)');
      const err = new Error(`Invalid workspace directory: ${invalidList.join(', ')}`);
      err.code = 'INVALID_WORKSPACE';
      err.invalidPaths = invalidList;
      throw err;
    }
    return {
      workspaces: dedupValid(explicitRawInputs.map(item => item.resolved)),
      proxyPort,
      monitorPort,
      dryRun,
      openBrowser,
      useSaved
    };
  }

  // No explicit workspace supplied: reuse saved workspaces or fall back to cwd / Desktop
  const saved = readSettings(dataDir).lastWorkspaces || [];
  const cwd = process.cwd();
  const isInsidePlugin = cwd.toLowerCase() === PLUGIN_ROOT.toLowerCase();
  const isSystemDir = process.platform === 'win32' && cwd.toLowerCase().startsWith((process.env.SystemRoot || 'c:\\windows').toLowerCase());
  let validWorkspaces = (useSaved || isInsidePlugin || isSystemDir) && saved.length > 0 ? dedupValid(saved) : dedupValid([cwd]);
  if (validWorkspaces.length === 0 && saved.length > 0) validWorkspaces = dedupValid(saved);
  if (validWorkspaces.length === 0) {
    const safeHome = existsSync(join(homedir(), 'Desktop')) ? join(homedir(), 'Desktop') : homedir();
    validWorkspaces = isSystemDir ? [safeHome] : [cwd];
  }

  return { workspaces: validWorkspaces, proxyPort, monitorPort, dryRun, openBrowser, useSaved };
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

function unlinkOwnedBridgeState(bridgeStateFile) {
  try {
    if (!existsSync(bridgeStateFile)) return;
    const cur = JSON.parse(readFileSync(bridgeStateFile, 'utf8'));
    if (!cur?.launcherPid || Number(cur.launcherPid) === process.pid) {
      unlinkSync(bridgeStateFile);
    }
  } catch {}
}

function normWs(list) {
  return (Array.isArray(list) ? list : [])
    .map(p => (process.platform === 'win32' ? resolve(String(p)).toLowerCase() : resolve(String(p))))
    .sort();
}

export async function main(argv = process.argv.slice(2)) {
  const dataDir = resolveDataDir();
  const opts = parseArgs(argv, dataDir);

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

  // --dry-run: zero side effects (never touch settings.json or web-mcp-runtime.json)
  if (opts.dryRun) {
    safeWrite(process.stdout, `${JSON.stringify(mcpConfig, null, 2)}\n`);
    return;
  }

  mkdirSync(dataDir, { recursive: true });
  const bridgeStateFile = join(dataDir, 'web-bridge.json');
  let monitorAlive = opts.monitorPort > 0 ? await probeLocalPort(opts.monitorPort) : true;
  let proxyAlive = await probeLocalPort(opts.proxyPort);

  let prev = null;
  if (existsSync(bridgeStateFile)) {
    try {
      prev = JSON.parse(readFileSync(bridgeStateFile, 'utf8'));
    } catch {}
  }

  const prevLauncherPid = Number(prev?.launcherPid) || 0;
  const prevProxyPid = Number(prev?.proxyPid || prev?.pid) || 0;
  const prevLauncherAlive = prevLauncherPid > 0 && prevLauncherPid !== process.pid && isProcessAlive(prevLauncherPid);
  const prevProxyAlive = prevProxyPid > 0 && prevProxyPid !== process.pid && isProcessAlive(prevProxyPid);
  const ownedBridgeAlive = prevLauncherAlive || prevProxyAlive;
  const sameWorkspaces = Array.isArray(prev?.workspaces) &&
    prev.workspaces.length > 0 &&
    JSON.stringify(normWs(prev.workspaces)) === JSON.stringify(normWs(opts.workspaces));

  // Case C: Port occupied by an unowned foreign process
  if (proxyAlive && !ownedBridgeAlive) {
    safeWrite(
      process.stderr,
      `[错误] 代理端口 ${opts.proxyPort} 已被其它非本插件进程占用，无法启动 Web MCP 服务。请释放该端口或通过 --port <端口号> 指定新端口。\n`
    );
    process.exit(1);
  }

  // Case A: Existing owned bridge is alive and serves the same workspaces (or --use-saved requested)
  if ((proxyAlive || prevLauncherAlive || prevProxyAlive) && (sameWorkspaces || opts.useSaved)) {
    const activeWorkspaces = Array.isArray(prev?.workspaces) && prev.workspaces.length > 0
      ? prev.workspaces
      : opts.workspaces;
    safeWrite(process.stdout, `[复用服务] Web MCP 已在端口 ${opts.proxyPort} 运行 (${activeWorkspaces.join(' | ')})\n`);
    if (opts.monitorPort > 0 && monitorAlive) {
      if (opts.openBrowser) {
        const { ticket } = issueDashboardTicket(dataDir);
        openUrlInBrowser(`http://127.0.0.1:${opts.monitorPort}/?ticket=${ticket}`);
      }
      return;
    }
    if (opts.monitorPort > 0 && !monitorAlive) {
      try {
        const monitor = await startMonitorServer({ port: opts.monitorPort, dataDir });
        const { ticket } = issueDashboardTicket(dataDir);
        const ticketUrl = `http://127.0.0.1:${monitor.port}/?ticket=${ticket}`;
        safeWrite(process.stdout, `[监控面板]   http://127.0.0.1:${monitor.port}/\n`);
        if (opts.openBrowser) openUrlInBrowser(ticketUrl);
        const closeMonitorOnly = async () => {
          try { await monitor.close(); } catch {}
          process.exit(0);
        };
        process.once('SIGINT', () => { void closeMonitorOnly(); });
        process.once('SIGTERM', () => { void closeMonitorOnly(); });
      } catch (err) {
        safeWrite(process.stderr, `[提示] 监控面板端口 ${opts.monitorPort} 启动跳过 (${err.message})\n`);
      }
    }
    return;
  }

  // Case B: Existing owned bridge is alive, but user explicitly launched with a DIFFERENT workspace set
  if (ownedBridgeAlive && !sameWorkspaces) {
    safeWrite(process.stdout, '[切换工作区] 检测到已有实例服务其它目录，正在重启切换至新工作区...\n');
    if (prevProxyAlive) {
      try { killProcessTree(prevProxyPid); } catch {}
    }
    if (prevLauncherAlive && prevLauncherPid !== prevProxyPid) {
      try { killProcessTree(prevLauncherPid); } catch {}
    }
    try { unlinkSync(bridgeStateFile); } catch {}

    const waitDeadline = Date.now() + 2_000;
    proxyAlive = await probeLocalPort(opts.proxyPort);
    while (proxyAlive && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 100));
      proxyAlive = await probeLocalPort(opts.proxyPort);
    }
    if (proxyAlive) {
      safeWrite(
        process.stderr,
        `[错误] 代理端口 ${opts.proxyPort} 在停止旧实例后仍被其它进程占用，已中止启动以保护现有工作区设置。\n`
      );
      process.exit(1);
    }
    // Re-probe monitor port in case the terminated launcher also hosted the monitor server
    monitorAlive = opts.monitorPort > 0 ? await probeLocalPort(opts.monitorPort) : true;
  }

  // Ready to serve opts.workspaces: now persist lastWorkspaces & runtime config
  try { writeSettings({ lastWorkspaces: opts.workspaces }, dataDir); } catch {}
  writeFileSync(runtimeConfigPath, JSON.stringify(mcpConfig, null, 2), 'utf8');

  safeWrite(process.stdout, '\n============================================================\n');
  safeWrite(process.stdout, '  驭码 CodePilot · 网页版大模型 MCP 启动器\n');
  safeWrite(process.stdout, '============================================================\n');
  safeWrite(process.stdout, `[工作区目录] ${opts.workspaces.join(' | ')}\n`);
  safeWrite(process.stdout, `[运行时配置] ${runtimeConfigPath}\n`);

  let monitor = null;
  if (opts.monitorPort > 0 && !monitorAlive) {
    try {
      monitor = await startMonitorServer({ port: opts.monitorPort, dataDir });
      safeWrite(process.stdout, `[监控面板]   http://127.0.0.1:${monitor.port}/\n`);
      if (opts.openBrowser) {
        const { ticket } = issueDashboardTicket(dataDir);
        openUrlInBrowser(`http://127.0.0.1:${monitor.port}/?ticket=${ticket}`);
      }
    } catch (err) {
      safeWrite(process.stderr, `[提示] 监控面板端口 ${opts.monitorPort} 启动跳过 (${err.message})\n`);
    }
  } else if (opts.monitorPort > 0 && monitorAlive && opts.openBrowser) {
    const { ticket } = issueDashboardTicket(dataDir);
    openUrlInBrowser(`http://127.0.0.1:${opts.monitorPort}/?ticket=${ticket}`);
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

  const startedAt = Date.now();
  try {
    writeFileSync(bridgeStateFile, JSON.stringify({
      pid: 0,
      proxyPid: 0,
      launcherPid: process.pid,
      port: opts.proxyPort,
      workspaces: opts.workspaces,
      startedAt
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
        proxyPid: child.pid,
        launcherPid: process.pid,
        port: opts.proxyPort,
        workspaces: opts.workspaces,
        startedAt
      }, null, 2), 'utf8');
    } catch {}
  }

  let exiting = false;
  let childExited = false;
  const cleanup = async (code = 0) => {
    if (exiting) return;
    exiting = true;
    unlinkOwnedBridgeState(bridgeStateFile);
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
    if (!monitor) {
      unlinkOwnedBridgeState(bridgeStateFile);
      void cleanup(1);
    } else {
      try {
        writeFileSync(bridgeStateFile, JSON.stringify({ pid: 0, proxyPid: 0, launcherPid: process.pid, port: opts.proxyPort, workspaces: opts.workspaces, startedAt }, null, 2), 'utf8');
      } catch {}
    }
  });

  child.once('exit', code => {
    childExited = true;
    if (exiting) return;
    if (!monitor) {
      unlinkOwnedBridgeState(bridgeStateFile);
      void cleanup(code ?? 0);
    } else {
      try {
        writeFileSync(bridgeStateFile, JSON.stringify({ pid: 0, proxyPid: 0, launcherPid: process.pid, port: opts.proxyPort, workspaces: opts.workspaces, startedAt }, null, 2), 'utf8');
      } catch {}
    }
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(fileURLToPath(import.meta.url));
    const b = realpathSync(process.argv[1]);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch(err => {
    if (err?.code === 'INVALID_WORKSPACE') {
      const detail = Array.isArray(err.invalidPaths) && err.invalidPaths.length > 0
        ? err.invalidPaths.join(', ')
        : (err?.message || String(err));
      safeWrite(process.stderr, `[错误] 指定的工作区目录不存在或不可访问: ${detail}\n`);
    } else {
      safeWrite(process.stderr, `[启动失败] ${err?.message || err}\n`);
    }
    process.exit(1);
  });
}
