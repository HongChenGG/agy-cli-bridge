import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNodeExecutable, killProcessTree, syncDshHeadlessConfig } from '../../lib/adapters.mjs';
import { createCliBridgeRunner } from '../../lib/runner.mjs';
import { clearFinishedTasks, consumeDashboardTicket, isProcessAlive, readPluginVersion, readSettings, readState, resetUsageStats, resolveDataDir, writeSettings } from '../../lib/store.mjs';

process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});

const MONITOR_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(MONITOR_FILE), '..', '..');
const MONITOR_VERSION = readPluginVersion(PLUGIN_ROOT);
let MONITOR_SCRIPT_MTIME_MS = 0;
try {
  MONITOR_SCRIPT_MTIME_MS = Math.round(statSync(MONITOR_FILE).mtimeMs);
} catch {}
const WEB_LAUNCHER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs');
const MCP_APP_BRIDGE_FILE = join(PLUGIN_ROOT, 'lib', 'mcp-app-bridge.min.js');
let cachedMcpAppBridgeJs = '';

function loadMcpAppBridgeJs() {
  if (cachedMcpAppBridgeJs) return cachedMcpAppBridgeJs;
  try {
    if (existsSync(MCP_APP_BRIDGE_FILE)) {
      cachedMcpAppBridgeJs = readFileSync(MCP_APP_BRIDGE_FILE, 'utf8');
      return cachedMcpAppBridgeJs;
    }
  } catch {}
  return '';
}

const AUTOSTART_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_VALUE_NAME = 'AgyCodePilotWebBridge';
let autoStartCache = { checkedAt: 0, enabled: false };

function getLegacyStartupVbsPath() {
  if (process.platform !== 'win32') return '';
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'agy-cli-bridge-web.vbs');
}

function queryRegistryAutoStart() {
  if (process.platform !== 'win32') return false;
  try {
    const res = spawnSync('reg.exe', ['query', AUTOSTART_REG_KEY, '/v', AUTOSTART_VALUE_NAME], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000
    });
    if (res.status === 0) return true;
  } catch {}
  const legacyVbs = getLegacyStartupVbsPath();
  return Boolean(legacyVbs && existsSync(legacyVbs));
}

function isAutoStartEnabled({ force = false } = {}) {
  if (process.platform !== 'win32') return false;
  const now = Date.now();
  if (!force && autoStartCache.checkedAt > 0 && (now - autoStartCache.checkedAt) < 300_000) {
    return autoStartCache.enabled;
  }
  const enabled = queryRegistryAutoStart();
  autoStartCache = { checkedAt: now, enabled };
  return enabled;
}

function resolvePreferredLauncherScript() {
  const installedLauncher = join(homedir(), '.gemini', 'config', 'plugins', 'agy-cli-bridge', 'scripts', 'web-mcp-launcher.mjs');
  if (existsSync(installedLauncher)) return installedLauncher;
  return WEB_LAUNCHER_SCRIPT;
}

function setAutoStartEnabled(enabled) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '当前系统暂不支持 Windows 开机自启配置' };
  }

  const legacyVbs = getLegacyStartupVbsPath();
  if (!enabled) {
    try {
      spawnSync('reg.exe', ['delete', AUTOSTART_REG_KEY, '/v', AUTOSTART_VALUE_NAME, '/f'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000
      });
      spawnSync('schtasks.exe', ['/Delete', '/TN', AUTOSTART_VALUE_NAME, '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000
      });
      if (legacyVbs && existsSync(legacyVbs)) {
        try { unlinkSync(legacyVbs); } catch {}
      }
      autoStartCache = { checkedAt: Date.now(), enabled: false };
      return { ok: true, autoStart: false };
    } catch (err) {
      return { ok: false, error: err?.message || '移除开机自启项失败' };
    }
  }

  const nodeInfo = findNodeExecutable();
  const nodeBin = nodeInfo.command;
  const launcherScript = resolvePreferredLauncherScript();
  const bootstrapScript = join(dirname(launcherScript), 'node-bootstrap.cjs');
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const conhostExe = join(sysRoot, 'System32', 'conhost.exe');
  // Use Microsoft built-in `conhost.exe --headless` so node.exe starts with zero console window and zero .vbs antivirus false positives
  const scriptArgs = existsSync(bootstrapScript)
    ? `"${bootstrapScript}" "${launcherScript}" --use-saved`
    : `"${launcherScript}" --use-saved`;
  const runCmd = existsSync(conhostExe)
    ? `"${conhostExe}" --headless "${nodeBin}" ${scriptArgs}`
    : `"${nodeBin}" ${scriptArgs}`;

  // 1. Primary: HKCU\Software\Microsoft\Windows\CurrentVersion\Run (Huorong/Defender friendly, visible in Task Manager -> Startup)
  const regRes = spawnSync('reg.exe', [
    'add', AUTOSTART_REG_KEY,
    '/v', AUTOSTART_VALUE_NAME,
    '/t', 'REG_SZ',
    '/d', runCmd,
    '/f'
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  });

  if (regRes.status === 0) {
    autoStartCache = { checkedAt: Date.now(), enabled: true };
    return { ok: true, autoStart: true, method: 'HKCU\\Run', command: runCmd };
  }

  // 2. Fallback: Windows Task Scheduler ONLOGON
  const schRes = spawnSync('schtasks.exe', [
    '/Create',
    '/TN', AUTOSTART_VALUE_NAME,
    '/TR', runCmd,
    '/SC', 'ONLOGON',
    '/F'
  ], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 6000
  });

  if (schRes.status === 0) {
    autoStartCache = { checkedAt: Date.now(), enabled: true };
    return { ok: true, autoStart: true, method: 'TaskScheduler', command: runCmd };
  }

  const errDetail = String(regRes.stderr || schRes.stderr || regRes.error?.message || '权限被安全软件拦截').trim();
  return { ok: false, error: `写入开机自启失败: ${errDetail}` };
}

function inspectWebBridge(dataDir) {
  const stateFile = join(dataDir, 'web-bridge.json');
  if (!existsSync(stateFile)) return { running: false, port: 3006, workspaces: [] };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    const pid = Number(parsed?.pid) || 0;
    const launcherPid = Number(parsed?.launcherPid) || 0;
    const alive = (pid > 0 && isProcessAlive(pid)) || (launcherPid > 0 && isProcessAlive(launcherPid));
    if (!alive) {
      try { unlinkSync(stateFile); } catch {}
      return { running: false, port: 3006, workspaces: [] };
    }
    return {
      running: true,
      pid: pid || launcherPid,
      launcherPid,
      port: Number(parsed?.port) || 3006,
      workspaces: Array.isArray(parsed?.workspaces) ? parsed.workspaces : [],
      startedAt: Number(parsed?.startedAt) || 0
    };
  } catch {
    return { running: false, port: 3006, workspaces: [] };
  }
}

function stopWebBridge(dataDir) {
  const stateFile = join(dataDir, 'web-bridge.json');
  const cur = inspectWebBridge(dataDir);
  if (cur.launcherPid) killProcessTree(cur.launcherPid);
  if (cur.pid && cur.pid !== cur.launcherPid) killProcessTree(cur.pid);
  try { unlinkSync(stateFile); } catch {}
  return { running: false, port: 3006, workspaces: [] };
}

function pickFolderNativeDialog() {
  return new Promise(resolvePick => {
    if (process.platform === 'win32') {
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "选择要挂载给 驭码 / 网页版 AI 的工作区文件夹"',
        '$dlg.ShowNewFolderButton = $true',
        '$top = New-Object System.Windows.Forms.Form',
        '$top.TopMost = $true',
        'if ($dlg.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
        '$top.Dispose()'
      ].join('; ');
      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.once('error', () => resolvePick(''));
      child.once('close', () => resolvePick(out.trim()));
      return;
    }
    if (process.platform === 'darwin') {
      const child = spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择工作区文件夹")'], {
        stdio: ['ignore', 'pipe', 'ignore']
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.once('error', () => resolvePick(''));
      child.once('close', () => resolvePick(out.trim()));
      return;
    }
    resolvePick('');
  });
}

function parseWorkspaceList(raw, fallbackList = []) {
  const items = [];
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (typeof r === 'string') {
        for (const part of r.split(/[;\r\n]+/)) {
          if (part.trim()) items.push(part.trim());
        }
      }
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    for (const part of raw.split(/[;\r\n]+/)) {
      if (part.trim()) items.push(part.trim());
    }
  }
  const source = items.length ? items : (Array.isArray(fallbackList) ? fallbackList : []);
  const valid = [];
  for (const p of source) {
    try {
      const abs = resolve(String(p).trim());
      if (existsSync(abs) && statSync(abs).isDirectory() && !valid.includes(abs)) {
        valid.push(abs);
      }
    } catch {}
  }
  return valid;
}

async function startWebBridge(targetWorkspaces, dataDir) {
  const dirs = Array.isArray(targetWorkspaces) ? targetWorkspaces : [targetWorkspaces];
  stopWebBridge(dataDir);
  const nodeInfo = findNodeExecutable();
  const nodeBin = nodeInfo.command;
  const isNodeExe = /^node(?:\.exe)?$/i.test(nodeBin.split(/[\\/]/).pop() || '');
  const launcherArgs = [WEB_LAUNCHER_SCRIPT, '--no-monitor'];
  for (const d of dirs) launcherArgs.push('--workspace', d);
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const conhostExe = process.platform === 'win32' ? join(sysRoot, 'System32', 'conhost.exe') : '';
  const useConhost = Boolean(conhostExe && existsSync(conhostExe));
  const spawnBin = useConhost ? conhostExe : nodeBin;
  const spawnArgs = useConhost ? ['--headless', nodeBin, ...launcherArgs] : launcherArgs;
  const child = spawn(spawnBin, spawnArgs, {
    cwd: dirs[0],
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ...(nodeInfo.extraEnv || {}),
      ...((useConhost || isNodeExe) ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
      AGY_CLI_BRIDGE_DATA_DIR: dataDir
    }
  });
  child.unref?.();
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 100));
    const snap = inspectWebBridge(dataDir);
    if (snap.running) return snap;
  }
  return {
    running: Boolean(child.pid && isProcessAlive(child.pid)),
    pid: child.pid || 0,
    launcherPid: child.pid || 0,
    port: 3006,
    workspaces: dirs,
    startedAt: Date.now()
  };
}

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', err => fail(err));
  });
}

export function renderHtml({ mcpApp = false } = {}) {
  const baseHtml = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>驭码 CodePilot · 多引擎实时监控与 Token 看板</title>
<script src="/preload.js"></script>
<style>
  :root {
    --bg: #0b0d13;
    --bg-elev: #121622;
    --bg-card: rgba(20, 25, 37, 0.84);
    --bg-card-hover: rgba(28, 35, 52, 0.92);
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.16);
    --text: #eef2fb;
    --text-dim: #9aa6be;
    --text-muted: #657189;
    --dsh: #38e8ff;
    --pi: #f472b6;
    --codex: #34d399;
    --claude: #fb923c;
    --opencode: #a78bfa;
    --gemini: #60a5fa;
    --acp: #2dd4bf;
    --ok: #34d399;
    --err: #fb7185;
    --warn: #fbbf24;
    --radius: 12px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    background:
      radial-gradient(circle at 12% 0%, rgba(56, 232, 255, 0.08), transparent 42%),
      radial-gradient(circle at 88% 8%, rgba(108, 139, 255, 0.09), transparent 46%),
      var(--bg) !important;
    color: var(--text) !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
    font-size: 12.5px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    max-width: 920px;
    margin: 0 auto;
    padding: 12px 12px 24px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Header */
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    padding: 10px 12px;
    border-radius: var(--radius);
    background: linear-gradient(145deg, rgba(22, 28, 44, 0.92), rgba(14, 17, 27, 0.88));
    border: 1px solid var(--border);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    flex: 1 1 210px;
    min-width: 0;
  }
  .brand-text {
    min-width: 0;
    overflow: hidden;
  }
  .brand-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.18), rgba(108, 139, 255, 0.22));
    border: 1px solid rgba(56, 232, 255, 0.32);
    flex: 0 0 auto;
  }
  .brand-text h1 {
    font-size: 13.5px;
    font-weight: 650;
    letter-spacing: 0.3px;
    display: flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
  }
  .brand-sub {
    font-size: 11px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1.5px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    background: rgba(52, 211, 153, 0.12);
    color: var(--ok);
    border: 1px solid rgba(52, 211, 153, 0.28);
  }
  .live-pill.busy {
    background: rgba(56, 232, 255, 0.14);
    color: var(--dsh);
    border-color: rgba(56, 232, 255, 0.38);
  }
  .pulse-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .live-pill.busy .pulse-dot {
    animation: pulse 1.3s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.35; transform: scale(0.75); }
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    flex: 0 1 auto;
  }
  .icon-btn {
    height: 26px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text-dim);
    font-size: 11.5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    transition: all 0.16s ease;
    white-space: nowrap;
  }
  .icon-btn:hover {
    background: rgba(255, 255, 255, 0.09);
    color: var(--text);
    border-color: var(--border-strong);
  }
  .icon-btn.primary {
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.2), rgba(108, 139, 255, 0.22));
    border-color: rgba(56, 232, 255, 0.42);
    color: #dffaff;
  }
  .icon-btn.primary:hover {
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.3), rgba(108, 139, 255, 0.32));
  }

  /* Token & Cost Analytics Panel */
  .stats-card {
    padding: 9px 11px;
    border-radius: var(--radius);
    background: linear-gradient(155deg, rgba(18, 24, 38, 0.9), rgba(12, 16, 26, 0.88));
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .stats-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .stats-title {
    font-size: 11px;
    font-weight: 650;
    color: var(--text-dim);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .stats-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }
  .mini-btn {
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text-muted);
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 5px;
    cursor: pointer;
  }
  .mini-btn:hover { color: var(--text); border-color: var(--border-strong); }
  .mini-btn.on { background: rgba(56, 232, 255, 0.14); color: #dffaff; border-color: rgba(56, 232, 255, 0.36); }
  .mini-btn.danger { background: rgba(251, 113, 133, 0.2); color: #fecdd3; border-color: rgba(251, 113, 133, 0.55); }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .stat-tile {
    padding: 7px 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
    min-width: 0;
  }
  .stat-k { font-size: 10px; color: var(--text-muted); white-space: nowrap; }
  .stat-v {
    font-size: 12.5px;
    font-weight: 700;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stat-s {
    font-size: 9.5px;
    color: var(--text-muted);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .eng-breakdown {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 6px;
    border-top: 1px solid var(--border);
  }
  .eng-breakdown[hidden] { display: none; }
  .eb-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .eb-left { display: flex; align-items: center; gap: 5px; min-width: 72px; font-weight: 600; }
  .eb-right { color: var(--text-muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10px; }
  .resume-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 7px;
    background: rgba(56, 232, 255, 0.1);
    border: 1px solid rgba(56, 232, 255, 0.3);
    color: #ccf7ff;
    font-size: 11px;
  }
  .resume-pill[hidden] { display: none; }
  .resume-btn {
    padding: 3px 7px;
    border-radius: 6px;
    border: 1px solid rgba(56, 232, 255, 0.35);
    background: rgba(56, 232, 255, 0.1);
    color: #aef4ff;
    font-size: 10.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .resume-btn:hover { background: rgba(56, 232, 255, 0.22); }
  .final-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--text-muted);
    margin-bottom: -4px;
  }

  /* Engine Strip */
  .engine-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(98px, 1fr));
    gap: 6px;
  }
  .eng-card {
    position: relative;
    padding: 8px 9px;
    border-radius: 10px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    cursor: pointer;
    transition: all 0.16s ease;
    text-align: left;
    color: inherit;
    min-width: 0;
  }
  .eng-card:hover:not(.disabled) {
    background: var(--bg-card-hover);
    border-color: var(--border-strong);
    transform: translateY(-1px);
  }
  .eng-card.active {
    border-color: var(--eng-color, var(--dsh));
    box-shadow: 0 0 0 1px rgba(56, 232, 255, 0.16), 0 6px 18px rgba(0, 0, 0, 0.28);
    background: linear-gradient(160deg, rgba(28, 36, 54, 0.95), rgba(16, 20, 32, 0.9));
  }
  .eng-card.disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }
  .eng-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    margin-bottom: 3px;
  }
  .eng-name {
    font-size: 12px;
    font-weight: 650;
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .eng-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-muted);
  }
  .eng-card.installed .eng-dot {
    background: var(--eng-color, var(--ok));
    box-shadow: 0 0 8px var(--eng-color, var(--ok));
  }
  .eng-default-tag {
    font-size: 9.5px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    color: var(--eng-color, var(--dsh));
    font-weight: 600;
  }
  .eng-meta {
    font-size: 10.5px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .eng-meta.custom {
    color: #dffaff;
  }
  .icon-btn.bridge-on {
    background: rgba(52, 211, 153, 0.16);
    border-color: rgba(52, 211, 153, 0.45);
    color: #a7f3d0;
  }

  /* Smart Routing & Model Config Bar */
  .routing-card {
    padding: 8px 11px;
    border-radius: var(--radius);
    background: linear-gradient(155deg, rgba(18, 24, 38, 0.88), rgba(12, 16, 26, 0.86));
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .routing-desc {
    font-size: 10.5px;
    color: var(--text-muted);
    line-height: 1.35;
  }
  .routing-slots {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    padding-top: 4px;
    border-top: 1px dashed rgba(255, 255, 255, 0.07);
  }
  .routing-slots[hidden] { display: none; }
  .slot-box {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
    min-width: 0;
  }
  .slot-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 10.5px;
    color: var(--text-dim);
    font-weight: 600;
  }
  .slot-sub-tag {
    font-size: 9.5px;
    font-weight: 500;
    color: var(--text-muted);
    white-space: nowrap;
  }
  .esc-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    color: #fde68a;
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.45);
    flex: 0 0 auto;
  }
  .ask-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    color: #a5f3fc;
    background: rgba(56, 232, 255, 0.14);
    border: 1px solid rgba(56, 232, 255, 0.42);
    flex: 0 0 auto;
  }

  .model-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 7px 9px;
    border-radius: 10px;
    background: var(--bg-card);
    border: 1px solid var(--border);
  }
  .mbar-eng-sel, .mbar-effort-sel {
    height: 27px;
    border-radius: 7px;
    border: 1px solid var(--border-strong);
    background: rgba(8, 10, 16, 0.9);
    color: var(--text);
    font-size: 11px;
    font-weight: 600;
    padding: 0 7px;
    outline: none;
    flex: 0 0 auto;
  }
  .mbar-combo {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
  }
  .mbar-input {
    width: 100%;
    height: 27px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: rgba(8, 10, 16, 0.88);
    color: var(--text);
    padding: 0 9px;
    font-size: 11.5px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    outline: none;
  }
  .mbar-input:focus {
    border-color: rgba(56, 232, 255, 0.58);
  }
  .mbar-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    max-height: 330px;
    overflow-y: auto;
    border-radius: 9px;
    background: #101522;
    border: 1px solid rgba(56, 232, 255, 0.38);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.65);
    z-index: 40;
    padding: 4px;
  }
  .mbar-menu[hidden] { display: none; }
  .mbar-group {
    font-size: 9.5px;
    font-weight: 700;
    color: var(--text-muted);
    padding: 4px 7px 2px;
    letter-spacing: 0.3px;
  }
  .mbar-opt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 5px 7px;
    border-radius: 6px;
    cursor: pointer;
    font-size: 11px;
    color: var(--text-dim);
  }
  .mbar-opt:hover, .mbar-opt.sel {
    background: rgba(56, 232, 255, 0.13);
    color: var(--text);
  }
  .mbar-opt-lbl {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .mbar-star {
    border: none;
    background: transparent;
    color: var(--text-muted);
    font-size: 12px;
    cursor: pointer;
    padding: 0 3px;
    flex: 0 0 auto;
  }
  .mbar-star.on { color: #fbbf24; }
  .mbar-star:hover { transform: scale(1.15); }

  .ws-card {
    padding: 8px 10px;
    border-radius: 10px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ws-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .ws-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2.5px 7px;
    border-radius: 6px;
    background: rgba(56, 232, 255, 0.09);
    border: 1px solid rgba(56, 232, 255, 0.28);
    color: #d7f8ff;
    font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    max-width: 100%;
  }
  .ws-chip span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 240px;
  }
  .ws-chip-del {
    border: none;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: 12px;
    line-height: 1;
    padding: 0 1px;
  }
  .ws-chip-del:hover { color: var(--err); }
  .ws-add-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }

  @media (max-width: 540px) {
    .stats-grid, .metrics { grid-template-columns: repeat(2, 1fr); }
    .routing-slots, .composer-row { grid-template-columns: 1fr; }
    .mbar-combo { flex: 1 1 180px; }
  }

  /* Banner */
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 11px;
    border-radius: 10px;
    background: rgba(251, 191, 36, 0.1);
    border: 1px solid rgba(251, 191, 36, 0.32);
    color: #fde68a;
    font-size: 11.5px;
  }
  .banner[hidden] { display: none; }

  /* Quick Launch Composer */
  .composer {
    padding: 11px;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid rgba(56, 232, 255, 0.28);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .composer[hidden] { display: none; }
  .composer-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .field label {
    display: block;
    font-size: 10.5px;
    color: var(--text-muted);
    margin-bottom: 3px;
  }
  .field input, .field select, .field textarea {
    width: 100%;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: rgba(8, 10, 16, 0.85);
    color: var(--text);
    padding: 6px 8px;
    font-size: 12px;
    font-family: inherit;
    outline: none;
  }
  .field input:focus, .field select:focus, .field textarea:focus {
    border-color: rgba(56, 232, 255, 0.55);
  }
  .field textarea {
    resize: vertical;
    min-height: 64px;
    line-height: 1.45;
  }
  .composer-foot {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }

  /* Section header */
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 2px 2px 0;
  }
  .sec-title {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text-dim);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .count-badge {
    padding: 0 6px;
    border-radius: 999px;
    font-size: 10.5px;
    background: rgba(255, 255, 255, 0.08);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .filter-tabs {
    display: flex;
    gap: 3px;
    background: rgba(255, 255, 255, 0.04);
    padding: 2px;
    border-radius: 7px;
    border: 1px solid var(--border);
  }
  .ftab {
    border: none;
    background: transparent;
    color: var(--text-muted);
    font-size: 10.5px;
    padding: 2px 7px;
    border-radius: 5px;
    cursor: pointer;
  }
  .ftab.on {
    background: rgba(255, 255, 255, 0.11);
    color: var(--text);
    font-weight: 600;
  }

  /* Task List */
  .task-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .empty-state {
    padding: 28px 16px;
    text-align: center;
    border-radius: var(--radius);
    border: 1px dashed var(--border);
    background: rgba(16, 20, 30, 0.45);
    color: var(--text-muted);
  }
  .empty-state strong {
    display: block;
    color: var(--text-dim);
    margin-bottom: 5px;
    font-size: 13px;
  }
  .task-card {
    border-radius: 11px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    overflow: hidden;
    transition: border-color 0.16s ease, background 0.16s ease;
  }
  .task-card:hover {
    border-color: var(--border-strong);
  }
  .task-card.running {
    border-color: rgba(56, 232, 255, 0.34);
    box-shadow: 0 0 22px rgba(56, 232, 255, 0.07);
  }
  .task-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 10px;
    cursor: pointer;
  }
  .status-ic {
    width: 18px;
    height: 18px;
    flex: 0 0 auto;
    display: grid;
    place-items: center;
  }
  .spin { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .task-main {
    flex: 1 1 auto;
    min-width: 0;
  }
  .task-title-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .task-role {
    font-weight: 600;
    font-size: 12.5px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .eng-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    letter-spacing: 0.4px;
    flex: 0 0 auto;
    border: 1px solid currentColor;
    background: rgba(255, 255, 255, 0.04);
  }
  .task-sub {
    margin-top: 2px;
    font-size: 11px;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-variant-numeric: tabular-nums;
  }
  .task-right {
    display: flex;
    align-items: center;
    gap: 7px;
    flex: 0 0 auto;
  }
  .ring-wrap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--dsh);
  }
  .model-tag {
    max-width: 116px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 2px 6px;
    border-radius: 6px;
    font-size: 10.5px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .stop-btn {
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid rgba(251, 113, 133, 0.45);
    background: rgba(251, 113, 133, 0.14);
    color: #fda4af;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .stop-btn:hover {
    background: rgba(251, 113, 133, 0.26);
  }

  /* Expanded Detail */
  .task-detail {
    border-top: 1px solid var(--border);
    background: rgba(9, 11, 17, 0.72);
    padding: 10px 11px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .metrics {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .metric-box {
    padding: 6px 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
  }
  .metric-k {
    font-size: 10px;
    color: var(--text-muted);
  }
  .metric-v {
    font-size: 12px;
    font-weight: 650;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    margin-top: 1px;
  }
  .meta-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--text-muted);
  }
  .code-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 10.5px;
    cursor: pointer;
  }
  .code-chip:hover { border-color: var(--border-strong); color: var(--text); }
  .files-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .file-chip {
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(52, 211, 153, 0.1);
    border: 1px solid rgba(52, 211, 153, 0.26);
    color: #6ee7b7;
    font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .timeline {
    max-height: 220px;
    overflow-y: auto;
    border-radius: 8px;
    background: rgba(5, 7, 12, 0.85);
    border: 1px solid var(--border);
    padding: 7px 8px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 11px;
  }
  .tl-item {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    line-height: 1.4;
    word-break: break-word;
  }
  .tl-tag {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 4px;
    font-size: 9.5px;
    font-weight: 600;
    margin-top: 1px;
  }
  .tl-tag.thinking { background: rgba(167, 139, 250, 0.16); color: #c4b5fd; }
  .tl-tag.tool_call { background: rgba(56, 232, 255, 0.14); color: #67e8f9; }
  .tl-tag.tool_result { background: rgba(52, 211, 153, 0.14); color: #6ee7b7; }
  .tl-tag.text { background: rgba(251, 191, 36, 0.14); color: #fde68a; }
  .tl-tag.status { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
  .tl-text { color: var(--text-dim); flex: 1; }
  .final-box {
    padding: 8px 9px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 11.5px;
    color: var(--text);
    max-height: 180px;
    overflow-y: auto;
  }
  .err-box {
    padding: 8px 9px;
    border-radius: 8px;
    background: rgba(251, 113, 133, 0.1);
    border: 1px solid rgba(251, 113, 133, 0.32);
    color: #fecdd3;
    font-size: 11.5px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .toast {
    position: fixed;
    bottom: 14px;
    left: 50%;
    transform: translateX(-50%);
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(18, 24, 38, 0.96);
    border: 1px solid rgba(56, 232, 255, 0.4);
    color: #e0f7ff;
    font-size: 11.5px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease;
    z-index: 50;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <div class="brand-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path d="M5 7L10 12L5 17" stroke="#38e8ff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M12 17H19" stroke="#fbbf24" stroke-width="2.3" stroke-linecap="round"/>
          <circle cx="17.5" cy="7.5" r="2.5" fill="#6c8bff"/>
        </svg>
      </div>
      <div class="brand-text">
        <h1>驭码 <span style="font-weight:500;font-size:11.5px;color:var(--text-dim);">CodePilot</span> <span id="live-pill" class="live-pill"><span class="pulse-dot"></span><span id="live-text">就绪</span></span></h1>
        <div class="brand-sub" id="brand-sub">主脑规划验收 · 本地满血执行</div>
      </div>
    </div>
    <div class="actions">
      <button class="icon-btn primary" id="toggle-compose-btn" title="快速发起任务">＋ 派发</button>
      <button class="icon-btn" id="web-bridge-btn" title="一键启动/停止网页版 Gemini/ChatGPT 本地 3006 桥接服务">🌐 网页桥</button>
      <button class="icon-btn" id="autostart-btn" hidden title="开机无黑框静默自启本地 3006 网页桥服务">🚀 自启</button>
      <button class="icon-btn" id="copy-web-prompt-btn" title="复制给网页版 Gemini / ChatGPT 的最佳分工指令">📋 指令</button>
      <button class="icon-btn" id="export-web-prompt-btn" title="导出 .md 指令文件（可在 MCP-SuperAssistant-G 点「导入」一键加载）">⬇ 导出.md</button>
      <button class="icon-btn" id="sound-btn" title="后台任务完成时播放轻提示音">🔔</button>
      <button class="icon-btn" id="sync-dsh-btn" title="同步 DSH 桌面配置到 headless">↻ 同步</button>
      <button class="icon-btn" id="clear-btn" title="清空已完成的历史记录（不清除累计 Token 统计）">清空</button>
    </div>
  </header>

  <section class="stats-card" id="stats-card">
    <div class="stats-head">
      <div class="stats-title">📊 Token 与缓存统计 <span class="count-badge" id="stats-date-tag">今日</span></div>
      <div class="stats-controls">
        <button class="mini-btn on" data-scope="today">今日</button>
        <button class="mini-btn" data-scope="allTime">累计</button>
        <button class="mini-btn" id="toggle-eb-btn">分引擎</button>
        <button class="mini-btn" id="reset-stats-btn" title="重置累计统计账本">重置</button>
      </div>
    </div>
    <div class="stats-grid" id="stats-grid">
      <div class="stat-tile"><div class="stat-k">任务 / 步数</div><div class="stat-v">0 次 · 0 步</div><div class="stat-s">等待统计</div></div>
      <div class="stat-tile"><div class="stat-k">新增输入 / 输出</div><div class="stat-v">0 / 0</div><div class="stat-s">实际计费 Token</div></div>
      <div class="stat-tile"><div class="stat-k">缓存命中读取</div><div class="stat-v" style="color:var(--dsh)">0</div><div class="stat-s">命中率 0%</div></div>
      <div class="stat-tile"><div class="stat-k">估算费用 (参考)</div><div class="stat-v">$0.000</div><div class="stat-s">≈ ¥0.00</div></div>
    </div>
    <div class="eng-breakdown" id="eng-breakdown" hidden></div>
  </section>

  <section class="routing-card" id="routing-card">
    <div class="stats-head">
      <div class="stats-title">🧠 协同模式 <span class="count-badge" id="routing-badge">主从协同</span></div>
      <div class="stats-controls" id="routing-modes">
        <button class="mini-btn on" data-rmode="smart" title="Orchestrator 一主一从：高难核心/单文件归主脑亲写，工程编码统一交单一本地执行官全程同会话完成">🎯 主从协同</button>
        <button class="mini-btn" data-rmode="delegate" title="主脑只做蓝图规划和 diff 验收，编码全程交本地默认执行官">⚡ 省额全派</button>
        <button class="mini-btn" data-rmode="manual" title="平时全部由主脑亲自写，仅点名时调用本地 CLI">✋ 仅手动</button>
        <button class="mini-btn on" id="toggle-escalate-btn" title="开启后：本地模型遇到硬骨头会主动举手 [ESCALATE_TO_MAIN] 交回主脑（如 Gemini 4 Carbon）亲自兜底解决">🙋 遇难退回</button>
        <select class="mini-btn" id="routing-timeout-sel" style="background:rgba(8,10,16,0.9);padding:0 6px;" title="全局默认单次超时上限（默认 60 分钟，最高支持 4 小时）">
          <option value="1800000">⏱️ 超时: 30分</option>
          <option value="3600000">⏱️ 超时: 60分</option>
          <option value="5400000">⏱️ 超时: 90分</option>
          <option value="7200000">⏱️ 超时: 2小时</option>
          <option value="10800000">⏱️ 超时: 3小时</option>
          <option value="14400000">⏱️ 超时: 4小时</option>
        </select>
      </div>
    </div>
    <div class="routing-desc" id="routing-desc">主脑规划攻坚 · 单一本地执行官连续缓存干活 · 干不了自动退回主脑</div>
    <div class="routing-slots" id="routing-slots">
      <div class="slot-box" title="当前执行官的主力模型（支持搜索全部本地模型或输入自定义模型回车；默认跟随下方引擎默认模型）">
        <div class="slot-head"><span>🛠️ 主力执行模型</span><span class="slot-sub-tag" id="slot-heavy-eng-tag">DSH · 同会话保缓存</span></div>
        <div class="mbar-combo" id="slot-heavy-combo">
          <input id="slot-heavy-input" class="mbar-input" style="height:25px;font-size:11px;" autocomplete="off" placeholder="↺ 跟随默认模型（点击搜全量模型或自定义）..." />
          <div class="mbar-menu" id="slot-heavy-menu" hidden></div>
        </div>
      </div>
      <div class="slot-box" title="默认不拆分（推荐）：同一任务绝不混用两个编译器，全程复用同一缓存！仅当你想让完全独立的单次小杂活改用同引擎下的轻量模型时才需选择">
        <div class="slot-head"><span>⚡ 独立轻活子模型</span><span class="slot-sub-tag" id="slot-fast-eng-tag">同引擎 · 默认不拆分</span></div>
        <div class="mbar-combo" id="slot-fast-combo">
          <input id="slot-fast-input" class="mbar-input" style="height:25px;font-size:11px;" autocomplete="off" placeholder="↺ 不拆分 · 跟随主力模型保缓存（推荐）" />
          <div class="mbar-menu" id="slot-fast-menu" hidden></div>
        </div>
      </div>
    </div>
  </section>

  <section class="engine-grid" id="engine-grid"></section>

  <section class="model-bar" id="model-bar">
    <select id="mbar-eng" class="mbar-eng-sel" title="选择要配置默认模型的引擎"></select>
    <div class="mbar-combo" id="mbar-combo">
      <input id="mbar-input" class="mbar-input" autocomplete="off" placeholder="点击搜索或输入模型名（留空跟随默认）..." />
      <div class="mbar-menu" id="mbar-menu" hidden></div>
    </div>
    <select id="mbar-effort" class="mbar-effort-sel" title="DSH 推理思考强度">
      <option value="">思考: 默认</option>
      <option value="off">思考: off</option>
      <option value="low">思考: low</option>
      <option value="medium">思考: medium</option>
      <option value="high">思考: high</option>
      <option value="xhigh">思考: xhigh</option>
      <option value="max">思考: max</option>
    </select>
    <button class="mini-btn" id="mbar-reset" hidden title="恢复该引擎原生默认模型">↺ 默认</button>
  </section>

  <section class="ws-card" id="ws-bar">
    <div class="stats-head">
      <div class="stats-title" title="网页版 Gemini/ChatGPT 文件工具允许直接读写的文件夹，以及派发任务的默认工作区">📁 工作区目录 <span class="count-badge" id="ws-count">0</span></div>
      <div class="stats-controls">
        <button class="mini-btn on" id="ws-browse-btn" title="弹出系统文件夹窗口，点选任意项目文件夹直接挂载">📂 浏览选目录</button>
        <button class="mini-btn" id="ws-add-desktop" title="一键把系统桌面加入允许读写目录">＋ 桌面</button>
      </div>
    </div>
    <div class="ws-chips" id="ws-chips"></div>
    <div class="ws-add-row">
      <input id="ws-input" class="mbar-input" style="flex:1 1 auto;height:25px;font-size:11px;" placeholder="也可直接粘贴文件夹路径按回车添加（支持同时挂多个项目）..." />
      <button class="mini-btn" id="ws-apply-btn" title="添加输入框里的目录并同步挂载">添加</button>
    </div>
  </section>

  <div class="banner" id="auth-banner" hidden style="background:rgba(251,113,133,0.12);border-color:rgba(251,113,133,0.38);color:#fecdd3;">
    <span>独立安全模式：请调用 <code>codepilot_dashboard</code> 获取一次性登录链接打开，或粘贴终端访问令牌：</span>
    <div style="display:flex;gap:5px;align-items:center;">
      <input id="auth-token-input" placeholder="粘贴 token" style="width:130px;height:26px;padding:0 7px;border-radius:6px;border:1px solid var(--border-strong);background:rgba(8,10,16,0.9);color:var(--text);font-size:11px;" />
      <button class="icon-btn primary" id="auth-save-btn">解锁</button>
    </div>
  </div>

  <div class="banner" id="dsh-banner" hidden>
    <span id="dsh-banner-text">检测到 DSH 尚未配置 headless 模型路由</span>
    <button class="icon-btn primary" id="banner-sync-btn">一键同步配置</button>
  </div>

  <section class="composer" id="composer" hidden>
    <div class="resume-pill" id="c-resume-bar" hidden>
      <span id="c-resume-text">续接会话: -</span>
      <button class="mini-btn" id="c-resume-clear">取消续接</button>
    </div>
    <div class="composer-row">
      <div class="field">
        <label>执行引擎</label>
        <select id="c-engine"></select>
      </div>
      <div class="field">
        <label>权限级别</label>
        <select id="c-perm">
          <option value="workspace-write">workspace-write（读写+执行）</option>
          <option value="read-only">read-only（只读查验）</option>
          <option value="full-access">full-access（完全访问）</option>
        </select>
      </div>
    </div>
    <div class="composer-row">
      <div class="field">
        <label>任务标题</label>
        <input id="c-role" placeholder="例如：DSH 连通性测试" value="快速执行任务" />
      </div>
      <div class="field">
        <label>模型覆盖 (可选)</label>
        <input id="c-model" list="c-model-list" placeholder="留空使用面板配置的默认模型" />
        <datalist id="c-model-list"></datalist>
      </div>
    </div>
    <div class="composer-row">
      <div class="field" style="flex:2 1 0;">
        <label>工作目录 (cwd)</label>
        <input id="c-cwd" placeholder="项目绝对路径" />
      </div>
      <div class="field" style="flex:1 1 0;">
        <label>超时上限 (可选)</label>
        <select id="c-timeout">
          <option value="">跟随全局默认</option>
          <option value="1800000">30 分钟</option>
          <option value="3600000">60 分钟（1小时）</option>
          <option value="5400000">90 分钟</option>
          <option value="7200000">2 小时</option>
          <option value="10800000">3 小时</option>
          <option value="14400000">4 小时</option>
        </select>
      </div>
    </div>
    <div class="field">
      <label>任务指令 (Prompt)</label>
      <textarea id="c-prompt" placeholder="输入交给本地 CLI 执行的具体任务..."></textarea>
    </div>
    <div class="composer-foot">
      <button class="icon-btn" id="c-cancel">取消</button>
      <button class="icon-btn primary" id="c-submit">立即派发</button>
    </div>
  </section>

  <div class="sec-head">
    <div class="sec-title">子智能体任务 <span class="count-badge" id="task-count">0</span></div>
    <div class="filter-tabs" id="filter-tabs">
      <button class="ftab on" data-f="all">全部</button>
      <button class="ftab" data-f="running">运行中</button>
      <button class="ftab" data-f="done">已结束</button>
    </div>
  </div>

  <section class="task-list" id="task-list"></section>

  <footer style="margin-top:6px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.05);display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;font-size:10.5px;color:var(--text-muted);">
    <span>驭码 CodePilot · Zero-Dependency MIT Open Source</span>
    <span>社区友链：<a href="https://linux.do" target="_blank" rel="noopener noreferrer" style="color:#fbbf24;text-decoration:none;font-weight:600;">LINUX DO</a> · <a href="https://github.com/HongChenGG/agy-cli-bridge" target="_blank" rel="noopener noreferrer" style="color:var(--dsh);text-decoration:none;">GitHub</a></span>
  </footer>
</div>
<div class="toast" id="toast"></div>

<script>
(() => {
  function resolveInitialToken() {
    try { sessionStorage.removeItem('agy_cli_bridge_token'); } catch {}
    const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) return cfg.token.trim();
    const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__)
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : (location.search || '');
    const q = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : ('?' + rawSearch));
    const fromUrl = (q.get('token') || '').trim();
    if (fromUrl) {
      try {
        const isTopWindow = window.top === window.self;
        if (isTopWindow && location.search && (location.search.includes('token=') || location.search.includes('ticket='))) {
          const cleanUrl = new URL(location.href);
          cleanUrl.searchParams.delete('token');
          cleanUrl.searchParams.delete('ticket');
          history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
        }
      } catch {}
      return fromUrl;
    }
    return '';
  }

  let token = resolveInitialToken();
  const authUrl = p => p;
  const authHeaders = json => {
    const h = { 'x-requested-with': 'codepilot' };
    if (json) h['Content-Type'] = 'application/json';
    if (token) h['x-sidecar-token'] = token;
    return h;
  };
  async function apiFetch(path, opts = {}) {
    if (window.__AGY_MCP_APP__ && typeof window.__AGY_MCP_APP__.callApi === 'function') {
      let parsedBody = {};
      if (opts && typeof opts.body === 'string' && opts.body.trim()) {
        try { parsedBody = JSON.parse(opts.body); } catch {}
      }
      const rpcRes = await window.__AGY_MCP_APP__.callApi(path, parsedBody);
      const st = Number(rpcRes && rpcRes.status) || 200;
      const payload = (rpcRes && rpcRes.data !== undefined) ? rpcRes.data : (rpcRes || {});
      return {
        ok: st >= 200 && st < 300,
        status: st,
        json: async () => payload
      };
    }
    const targetUrl = authUrl(path);
    return fetch(targetUrl, opts);
  }

  function fileUriToPath(uri) {
    if (!uri || typeof uri !== 'string') return '';
    if (!uri.startsWith('file://')) return uri;
    try {
      const u = new URL(uri);
      let p = decodeURIComponent(u.pathname || '');
      if (u.hostname) {
        return '\\\\' + u.hostname + p.replace(/\//g, '\\');
      }
      if (/^\/[a-zA-Z]:(\/|$)/.test(p)) p = p.slice(1).replace(/\//g, '\\');
      return p;
    } catch {
      return '';
    }
  }

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange(uris => {
      const cwdEl = document.getElementById('c-cwd');
      if (cwdEl && !cwdEl.value && Array.isArray(uris) && uris[0]) {
        const parsed = fileUriToPath(uris[0]);
        if (parsed) cwdEl.value = parsed;
      }
    });
  }

  let state = null;
  let filter = 'all';
  let statsScope = 'today';
  let showBreakdown = false;
  let resumeSessionId = '';
  let soundEnabled = (() => {
    try { return localStorage.getItem('agy_cli_bridge_sound') !== '0'; } catch { return true; }
  })();
  let prevRunningIds = new Set();
  let expandedId = '';
  let toastTimer = null;
  let lastEnginesSig = '';
  let lastRoutingSig = '';
  let lastModelBarSig = '';
  let lastWsBarSig = '';
  let lastStatsSig = '';
  let lastTasksSig = '';
  let lastActiveCount = -1;
  let pollInFlight = false;
  let submittingRun = false;
  let resetConfirmTimer = null;
  let resetConfirmArmed = false;
  let selectedCfgEngine = '';
  let activeComboId = '';
  let togglingBridge = false;
  let permTouchedByUser = false;

  const ENGINE_COLORS = { dsh: '#38e8ff', pi: '#f472b6', codex: '#34d399', claude: '#fb923c', opencode: '#a78bfa', gemini: '#60a5fa', acp: '#2dd4bf' };
  const WEB_AI_PROMPT = [
    '你是总架构师与代码验收官。接到编码任务时请严格按以下分工协作：',
    '1. 先用 filesystem 只读查看关键目录和核心代码，制定清晰的修改方案；',
    '2. 所有多文件编码、重构、ESLint 检查、单测编写与排错闭环，一律调用 cli-bridge 的 cli_worker_run 派发给本地 dsh 引擎执行（务必传入绝对路径 cwd；若返回 stillRunning: true，继续调 cli_worker_run({ taskId, waitOnly: true }) 等待收尾），不要在网页端逐行输出长文件；',
    '3. 本地引擎完成后，优先调用 cli_workspace_diff({ cwd }) 秒级查看完整 git diff 进行严格代码验收；如需返工，传回原 sessionId 让原引擎带上下文修复。'
  ].join('\n');

  function playChime(ok = true) {
    if (!soundEnabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      const notes = ok ? [587.33, 880] : [440, 311.13];
      notes.forEach((freq, idx) => {
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t0 = ac.currentTime + idx * 0.11;
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(0.08, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.start(t0);
        osc.stop(t0 + 0.24);
      });
      setTimeout(() => ac.close().catch(() => {}), 600);
    } catch {}
  }

  function syncSoundBtn() {
    const b = document.getElementById('sound-btn');
    if (b) {
      b.textContent = soundEnabled ? '🔔' : '🔇';
      b.title = soundEnabled ? '后台任务完成提示音：已开启（点击静音）' : '后台任务完成提示音：已静音（点击开启）';
    }
  }
  syncSoundBtn();

  function setResumeSession(sid, label = '') {
    resumeSessionId = String(sid || '').trim();
    const bar = document.getElementById('c-resume-bar');
    const txt = document.getElementById('c-resume-text');
    if (bar && txt) {
      bar.hidden = !resumeSessionId;
      txt.textContent = resumeSessionId ? ('续接会话: ' + resumeSessionId.slice(0, 28) + (label ? (' · ' + label) : '')) : '';
    }
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  async function copyText(text, okMsg = '已复制') {
    const payload = String(text ?? '');
    if (!payload) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(payload);
        showToast(okMsg);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = payload;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) {
        showToast(okMsg);
        return true;
      }
    } catch {}
    showToast('复制失败，请手动选中复制');
    return false;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    if (s < 60) return ((ms || 0) / 1000).toFixed(s < 10 ? 1 : 0) + 's';
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + 'm ' + rem + 's';
  }

  function fmtNum(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(v);
  }

  function statusIcon(status, timedOut, needsInput) {
    if (status === 'running') {
      return '<svg class="spin" width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="rgba(56,232,255,0.22)" stroke-width="2.6"/><path d="M21 12a9 9 0 0 0-9-9" stroke="#38e8ff" stroke-width="2.6" stroke-linecap="round"/></svg>';
    }
    if (status === 'completed' && needsInput) {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(56,232,255,0.16)" stroke="#38e8ff" stroke-width="1.8"/><path d="M9.7 9.4a2.4 2.4 0 0 1 4.6.8c0 1.4-2.3 1.7-2.3 3.1" stroke="#38e8ff" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="16.5" r="1.1" fill="#38e8ff"/></svg>';
    }
    if (status === 'completed') {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(52,211,153,0.16)" stroke="#34d399" stroke-width="1.8"/><path d="M8.5 12.2l2.3 2.4 4.8-5" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (status === 'stopped' || timedOut) {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(251,191,36,0.14)" stroke="#fbbf24" stroke-width="1.8"/>'
        + (timedOut
          ? '<path d="M12 7.8v4.6l3 1.8" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
          : '<rect x="9" y="9" width="6" height="6" rx="1" fill="#fbbf24"/>')
        + '</svg>';
    }
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(251,113,133,0.16)" stroke="#fb7185" stroke-width="1.8"/><path d="M9.5 9.5l5 5m0-5l-5 5" stroke="#fb7185" stroke-width="2" stroke-linecap="round"/></svg>';
  }

  function ringGauge(pct, color) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 6.5, c = 2 * Math.PI * r;
    const off = c * (1 - p / 100);
    return '<span class="ring-wrap" style="color:' + color + '" title="提示词缓存命中率">'
      + '<svg width="16" height="16" viewBox="0 0 18 18"><circle cx="9" cy="9" r="' + r + '" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="2.2"/>'
      + '<circle cx="9" cy="9" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="2.2" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 9 9)" stroke-linecap="round"/></svg>'
      + '<span>' + Math.round(p) + '%</span></span>';
  }

  function phaseLabel(task) {
    if (task.status === 'completed' && task.needsInput && !task.escalated) {
      return '待回复确认 · ' + (task.step || 1) + ' 步' + (task.touchedFiles?.length ? (' · ' + task.touchedFiles.length + ' 文件') : '');
    }
    if (task.status === 'completed') return '已完成 · ' + (task.step || 1) + ' 步' + (task.touchedFiles?.length ? (' · ' + task.touchedFiles.length + ' 文件') : '');
    if (task.status === 'stopped') return '已手动停止 · 第 ' + (task.step || 0) + ' 步';
    if (task.timedOut || task.phase === 'timeout') return '已达时长上限 · 已完成 ' + (task.step || 0) + ' 步' + (task.touchedFiles?.length ? (' · ' + task.touchedFiles.length + ' 文件') : '');
    if (task.status === 'failed') return '失败 · ' + (task.error || '执行异常').slice(0, 48);
    const map = {
      starting: '正在启动',
      thinking: '深度思考中',
      tool: '正在调用工具',
      responding: '正在汇总结果',
      retrying: '断流重连等待中',
      stopping: '正在停止'
    };
    return 'Step ' + (task.step || 1) + ' · ' + (map[task.phase] || '执行中');
  }

  function hasSelectionIn(container) {
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString()) return false;
      return Boolean(sel.anchorNode && container.contains(sel.anchorNode));
    } catch {
      return false;
    }
  }

  function render(forceDom = false) {
    if (!state) return;
    const engines = state.engines || {};
    const settings = state.settings || {};
    const active = state.activeTasks || [];
    const recent = state.recentTasks || [];
    const all = [...active, ...recent];

    // Top live pill & auxiliary pane tab badge
    const pill = document.getElementById('live-pill');
    const liveText = document.getElementById('live-text');
    pill.classList.toggle('busy', active.length > 0);
    liveText.textContent = active.length > 0 ? (active.length + ' 运行中') : '就绪';
    if (active.length !== lastActiveCount) {
      lastActiveCount = active.length;
      try {
        window.sidecar?.ui?.setTabTitle?.(active.length > 0 ? ('驭码 (' + active.length + ')') : null);
      } catch {}
    }

    // Detect running -> terminal transition for gentle completion chime
    const curRunningIds = new Set(active.map(t => t.id));
    if (prevRunningIds.size > 0) {
      for (const oldId of prevRunningIds) {
        if (!curRunningIds.has(oldId)) {
          const finished = recent.find(t => t.id === oldId);
          if (finished) playChime(finished.status === 'completed');
          break;
        }
      }
    }
    prevRunningIds = curRunningIds;

    // Token & Cost Analytics Card
    const stats = state.stats || {};
    const bucket = (statsScope === 'allTime' ? stats.allTime : stats.today) || {};
    const statsSig = JSON.stringify({ scope: statsScope, eb: showBreakdown, bucket, byEngine: stats.byEngine || {} });
    if (forceDom || statsSig !== lastStatsSig) {
      const dateTag = document.getElementById('stats-date-tag');
      if (dateTag) dateTag.textContent = statsScope === 'allTime' ? '历史累计' : ('今日 ' + (stats.todayKey || ''));
      const usd = Number(bucket.estimatedCostUsd || 0);
      const cny = usd * 7.25;
      const savPct = Number(bucket.cacheSavingsPercent || 0);
      const statsGrid = document.getElementById('stats-grid');
      if (statsGrid) {
        statsGrid.innerHTML =
          '<div class="stat-tile" title="成功 ' + (bucket.completed || 0) + ' / 失败 ' + (bucket.failed || 0) + ' / 停止 ' + (bucket.stopped || 0) + '">'
          + '<div class="stat-k">任务 / 步数</div>'
          + '<div class="stat-v">' + (bucket.tasks || 0) + ' 次 · ' + (bucket.steps || 0) + ' 步</div>'
          + '<div class="stat-s">耗时 ' + fmtDuration(bucket.durationMs || 0) + '</div></div>'
          + '<div class="stat-tile" title="新增输入 ' + (bucket.inputTokens || 0) + ' · 累计输出 ' + (bucket.outputTokens || 0) + '">'
          + '<div class="stat-k">新增输入 / 输出</div>'
          + '<div class="stat-v">' + fmtNum(bucket.inputTokens || 0) + ' / ' + fmtNum(bucket.outputTokens || 0) + '</div>'
          + '<div class="stat-s">总消耗 ' + fmtNum((bucket.inputTokens || 0) + (bucket.outputTokens || 0)) + ' 净 Token</div></div>'
          + '<div class="stat-tile" title="累计缓存命中读取 ' + (bucket.cacheReadTokens || 0) + ' Token">'
          + '<div class="stat-k">缓存命中读取</div>'
          + '<div class="stat-v" style="color:var(--dsh)">' + fmtNum(bucket.cacheReadTokens || 0) + '</div>'
          + '<div class="stat-s">综合命中 ' + (bucket.cacheHitPercent || 0) + '%</div></div>'
          + '<div class="stat-tile" title="按官方 API 参考单价估算，未计入平台折扣">'
          + '<div class="stat-k">参考估算费用</div>'
          + '<div class="stat-v">$' + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)) + '</div>'
          + '<div class="stat-s">≈ ¥' + cny.toFixed(2) + (savPct > 1 ? (' · 缓存省 ' + savPct + '%') : '') + '</div></div>';
      }
      const ebEl = document.getElementById('eng-breakdown');
      if (ebEl) {
        ebEl.hidden = !showBreakdown;
        if (showBreakdown) {
          const rows = Object.entries(stats.byEngine || {})
            .filter(([, b]) => (b?.tasks || 0) > 0)
            .sort((a, b) => ((b[1].inputTokens + b[1].cacheReadTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].cacheReadTokens + a[1].outputTokens)));
          ebEl.innerHTML = rows.length
            ? rows.map(([engId, b]) => {
              const col = ENGINE_COLORS[engId] || '#38e8ff';
              const eUsd = Number(b.estimatedCostUsd || 0);
              return '<div class="eb-row"><span class="eb-left"><span class="eng-dot" style="background:' + col + '"></span>' + esc(engId.toUpperCase()) + ' (' + b.tasks + '次)</span>'
                + '<span class="eb-right">入 ' + fmtNum(b.inputTokens) + ' · 缓存 ' + fmtNum(b.cacheReadTokens) + ' (' + (b.cacheHitPercent || 0) + '%) · 出 ' + fmtNum(b.outputTokens) + ' · ~$' + eUsd.toFixed(3) + '</span></div>';
            }).join('')
            : '<div class="eb-row"><span class="eb-right">暂无分引擎记录</span></div>';
        }
      }
      lastStatsSig = statsSig;
    }

    // Web bridge & silent startup topbar buttons
    const wb = state.webBridge || {};
    const wbBtn = document.getElementById('web-bridge-btn');
    if (wbBtn && !togglingBridge) {
      wbBtn.classList.toggle('bridge-on', Boolean(wb.running));
      wbBtn.textContent = wb.running ? ('🟢 ' + (wb.port || 3006)) : '🌐 网页桥';
      wbBtn.title = wb.running
        ? ('网页版桥接运行中: http://localhost:' + (wb.port || 3006) + '/sse\n目录: ' + ((wb.workspaces || []).join(', ') || '-') + '\n（点击可关闭服务）')
        : '点击一键启动 http://localhost:3006/sse 网页版 Gemini/ChatGPT 桥接服务（无需开黑框终端）';
    }
    const autoBtn = document.getElementById('autostart-btn');
    if (autoBtn) {
      autoBtn.hidden = !wb.autoStartSupported;
      autoBtn.classList.toggle('bridge-on', Boolean(wb.autoStart));
      autoBtn.textContent = wb.autoStart ? '🚀 已自启' : '🚀 自启';
      autoBtn.title = wb.autoStart
        ? '已开启开机无黑框静默自启 3006 网页桥（点击取消开机自启）'
        : '点击开启：以后电脑开机自动在后台静默启动 3006 网页桥，无需手动点启动';
    }

    // Orchestrator Smart Routing Card (Single-Compiler Continuity)
    const routing = state.routing || {};
    const rMode = settings.routingMode || 'smart';
    const autoEsc = settings.autoEscalate !== false;
    const defTimeoutMs = Number(settings.defaultTimeoutMs) || 3600000;
    const installedEngines = Object.values(engines).filter(e => e.installed);
    const defEngId = settings.defaultEngine || 'dsh';
    const defEngObj = engines[defEngId] || {};
    const defEngShort = (defEngObj.shortName || defEngId || 'DSH').toUpperCase();
    const defBaseModel = settings.engineModels?.[defEngId] || defEngObj.nativeModel || defEngObj.model || defEngId;
    const curHeavyModel = settings.heavyModel || '';
    const curFastModel = settings.fastModel || '';
    const routingSig = JSON.stringify({
      rMode,
      autoEsc,
      defTimeoutMs,
      def: defEngId,
      defBaseModel,
      curHeavyModel,
      curFastModel,
      summary: routing.summary || '',
      inst: installedEngines.map(e => [e.id, e.model])
    });
    if (!activeComboId && (forceDom || routingSig !== lastRoutingSig)) {
      const rBadge = document.getElementById('routing-badge');
      const modeNames = { smart: '主从协同', delegate: '省额全派', manual: '仅手动' };
      if (rBadge) rBadge.textContent = modeNames[rMode] || '主从协同';
      document.querySelectorAll('#routing-modes [data-rmode]').forEach(btn => {
        btn.classList.toggle('on', btn.dataset.rmode === rMode);
      });
      const escBtn = document.getElementById('toggle-escalate-btn');
      if (escBtn) {
        escBtn.classList.toggle('on', autoEsc);
        escBtn.textContent = autoEsc ? '🙋 遇难退回' : '🙋 退回:关';
      }
      const toSel = document.getElementById('routing-timeout-sel');
      if (toSel && document.activeElement !== toSel) {
        const valStr = String(defTimeoutMs);
        if (!Array.from(toSel.options).some(o => o.value === valStr)) {
          const mins = Math.max(1, Math.round(defTimeoutMs / 60000));
          const opt = document.createElement('option');
          opt.value = valStr;
          opt.textContent = '⏱️ 超时: ' + mins + '分';
          toSel.appendChild(opt);
        }
        toSel.value = valStr;
      }
      const rDesc = document.getElementById('routing-desc');
      if (rDesc && routing.summary) rDesc.textContent = routing.summary;
      const rSlots = document.getElementById('routing-slots');
      if (rSlots) rSlots.hidden = rMode !== 'smart';

      const heavyTag = document.getElementById('slot-heavy-eng-tag');
      if (heavyTag) heavyTag.textContent = defEngShort + ' · 单编译器保缓存';
      const fastTag = document.getElementById('slot-fast-eng-tag');
      if (fastTag) fastTag.textContent = curFastModel ? (defEngShort + ' · 仅独立轻活') : '默认不拆分（推荐）';

      const heavyInp = document.getElementById('slot-heavy-input');
      if (heavyInp && document.activeElement !== heavyInp) {
        heavyInp.value = curHeavyModel ? ('✦ ' + curHeavyModel) : ('跟随默认: ' + defBaseModel);
      }
      const fastInp = document.getElementById('slot-fast-input');
      if (fastInp && document.activeElement !== fastInp) {
        const effHeavy = curHeavyModel || defBaseModel;
        fastInp.value = curFastModel ? ('✦ ' + curFastModel) : ('不拆分 · 同主力 (' + effHeavy + ')');
      }
      lastRoutingSig = routingSig;
    }

    // Engines strip (only re-render when engine metadata or defaultEngine changes)
    const grid = document.getElementById('engine-grid');
    const cEngine = document.getElementById('c-engine');
    const enginesSig = JSON.stringify({
      def: settings.defaultEngine,
      list: Object.values(engines).map(e => [e.id, e.installed, e.model, e.configuredModel, e.version, e.path])
    });
    if (forceDom || enginesSig !== lastEnginesSig) {
      const prevSel = cEngine.value || settings.defaultEngine || 'dsh';
      grid.innerHTML = Object.values(engines).map(e => {
        const isActive = settings.defaultEngine === e.id;
        const cls = ['eng-card', e.installed ? 'installed' : 'disabled', isActive ? 'active' : ''].filter(Boolean).join(' ');
        const hasCustom = Boolean(e.installed && e.configuredModel);
        const sub = e.installed ? ((hasCustom ? '✦ ' : '') + (e.model || e.version || '已安装')) : '未安装';
        const tip = e.name
          + (e.path ? ('\n' + e.path) : '\n未在 PATH 中检测到')
          + (e.configuredModel ? ('\n面板指定模型: ' + e.configuredModel) : '');
        return '<button class="' + cls + '" data-eng="' + esc(e.id) + '" style="--eng-color:' + esc(e.color) + '" title="' + esc(tip) + '">'
          + '<div class="eng-top"><span class="eng-name"><span class="eng-dot"></span>' + esc(e.shortName) + '</span>'
          + (isActive ? '<span class="eng-default-tag">默认</span>' : '')
          + '</div><div class="eng-meta' + (hasCustom ? ' custom' : '') + '">' + esc(sub) + '</div></button>';
      }).join('');

      if (document.activeElement !== cEngine) {
        cEngine.innerHTML = installedEngines.length
          ? installedEngines
              .map(e => '<option value="' + esc(e.id) + '"' + (e.id === prevSel ? ' selected' : '') + '>' + esc(e.shortName + ' — ' + (e.model || e.name)) + '</option>')
              .join('')
          : '<option value="" disabled selected>未检测到已安装的本地编程 CLI</option>';
        refreshComposerDatalist();
      }
      lastEnginesSig = enginesSig;
    }

    // Per-engine model configuration bar
    if (!selectedCfgEngine || !engines[selectedCfgEngine]?.installed) {
      selectedCfgEngine = engines[settings.defaultEngine]?.installed
        ? settings.defaultEngine
        : (installedEngines[0]?.id || 'dsh');
    }
    const mbarEng = document.getElementById('mbar-eng');
    const mbarInput = document.getElementById('mbar-input');
    const mbarEffort = document.getElementById('mbar-effort');
    const mbarReset = document.getElementById('mbar-reset');
    const curCfgEng = engines[selectedCfgEngine] || {};
    const curConfigured = (settings.engineModels && settings.engineModels[selectedCfgEngine]) || '';
    const curEffort = settings.dshReasoningEffort || '';
    const activeDshKey = selectedCfgEngine === 'dsh'
      ? (curConfigured || (curCfgEng.dshConfig?.activeProvider && curCfgEng.dshConfig?.activeModel
          ? (curCfgEng.dshConfig.activeProvider + '::' + curCfgEng.dshConfig.activeModel)
          : (curCfgEng.nativeModel || curCfgEng.model || '')))
      : '';
    const matchedDshModel = selectedCfgEngine === 'dsh'
      ? (curCfgEng.availableModels || []).find(m => m && (m.value === activeDshKey || m.model === activeDshKey))
      : null;
    const declaredEfforts = matchedDshModel && Array.isArray(matchedDshModel.reasoningEfforts)
      ? matchedDshModel.reasoningEfforts.filter(x => x && x !== 'off')
      : null;
    const modelBarSig = JSON.stringify({
      sel: selectedCfgEngine,
      cfg: curConfigured,
      eff: curEffort,
      effOpts: declaredEfforts ? declaredEfforts.join(',') : 'all',
      native: curCfgEng.nativeModel || curCfgEng.model || '',
      cnt: (curCfgEng.availableModels || []).length,
      inst: installedEngines.map(e => e.id)
    });
    if (!activeComboId && document.activeElement !== mbarInput && (forceDom || modelBarSig !== lastModelBarSig)) {
      if (mbarEng && document.activeElement !== mbarEng) {
        const listForCfg = installedEngines.length ? installedEngines : Object.values(engines);
        mbarEng.innerHTML = listForCfg
          .map(e => '<option value="' + esc(e.id) + '"' + (e.id === selectedCfgEngine ? ' selected' : '') + '>模型 · ' + esc(e.shortName) + '</option>')
          .join('');
      }
      if (mbarInput) {
        const nativeName = curCfgEng.nativeModel || curCfgEng.model || selectedCfgEngine;
        mbarInput.value = curConfigured ? ('✦ ' + curConfigured) : ('默认: ' + nativeName);
      }
      if (mbarEffort) {
        mbarEffort.hidden = selectedCfgEngine !== 'dsh';
        if (selectedCfgEngine === 'dsh') {
          if (declaredEfforts && declaredEfforts.length === 0) {
            mbarEffort.disabled = true;
            mbarEffort.title = '当前所选 DSH 模型未声明思考档位，运行时会自动关闭 reasoningEffort';
            mbarEffort.innerHTML = '<option value="">思考: 模型不支持</option>';
            mbarEffort.value = '';
          } else {
            mbarEffort.disabled = false;
            mbarEffort.title = 'DSH 推理思考强度（按当前模型声明自动过滤）';
            const effortRank = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
            const rankOf = k => {
              const idx = effortRank.indexOf(k);
              return idx === -1 ? effortRank.length : idx;
            };
            const orderedDeclared = declaredEfforts
              ? [...declaredEfforts].sort((a, b) => rankOf(a) - rankOf(b))
              : null;
            const allowList = orderedDeclared ? ['off', ...orderedDeclared] : ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
            const opts = ['<option value="">思考: 默认</option>'];
            for (const k of allowList) {
              opts.push('<option value="' + esc(k) + '">' + esc('思考: ' + k) + '</option>');
            }
            if (curEffort && !allowList.includes(curEffort)) {
              opts.push('<option value="' + esc(curEffort) + '">' + esc('思考: ' + curEffort + ' (将自动降级)') + '</option>');
            }
            mbarEffort.innerHTML = opts.join('');
            if (document.activeElement !== mbarEffort) mbarEffort.value = curEffort;
          }
        }
      }
      if (mbarReset) {
        mbarReset.hidden = !(curConfigured || (selectedCfgEngine === 'dsh' && curEffort));
      }
      lastModelBarSig = modelBarSig;
    }

    // Multi-workspace chips sync
    const activeDirs = (wb.running && Array.isArray(wb.workspaces) && wb.workspaces.length)
      ? wb.workspaces
      : (Array.isArray(settings.lastWorkspaces) ? settings.lastWorkspaces : []);
    const wsSig = JSON.stringify({ dirs: activeDirs, running: Boolean(wb.running) });
    if (forceDom || wsSig !== lastWsBarSig) {
      const wsCnt = document.getElementById('ws-count');
      if (wsCnt) wsCnt.textContent = activeDirs.length + (wb.running ? ' · 已挂载' : ' · 待挂载');
      const chipsEl = document.getElementById('ws-chips');
      if (chipsEl) {
        chipsEl.innerHTML = activeDirs.length
          ? activeDirs.map(d => {
              const short = d.split(/[\\/]/).filter(Boolean).slice(-2).join('\\') || d;
              return '<span class="ws-chip" title="' + esc(d + '（点击复制路径）') + '" data-copy-ws="' + esc(d) + '">'
                + '<span>' + esc(short) + '</span>'
                + '<button type="button" class="ws-chip-del" data-del-ws="' + esc(d) + '" title="移除此目录">×</button></span>';
            }).join('')
          : '<span style="font-size:10.5px;color:var(--text-muted);">暂未挂载目录，点击右上角「📂 浏览选目录」或「＋ 桌面」一键添加</span>';
      }
      lastWsBarSig = wsSig;
    }

    const cwdEl = document.getElementById('c-cwd');
    if (cwdEl && !cwdEl.value) {
      cwdEl.value = all[0]?.cwd || settings.lastWorkspaces?.[0] || '';
    }
    const permEl = document.getElementById('c-perm');
    if (permEl && !permTouchedByUser && settings.defaultPermission && document.activeElement !== permEl) {
      permEl.value = settings.defaultPermission;
    }

    // DSH config banner
    const dsh = engines.dsh;
    const banner = document.getElementById('dsh-banner');
    if (dsh?.installed && dsh.dshConfig && !dsh.dshConfig.headlessConfigured) {
      banner.hidden = false;
      document.getElementById('dsh-banner-text').textContent = dsh.dshConfig.syncSource
        ? ('检测到 DSH ' + dsh.dshConfig.syncSource.profile + ' 已配 ' + dsh.dshConfig.syncSource.model + '，可一键同步给 headless')
        : 'DSH headless 尚未配置模型路由，请先在 dsh web 配置模型';
    } else {
      banner.hidden = true;
    }

    // Filtered tasks
    const list = all.filter(t => filter === 'all' ? true : (filter === 'running' ? t.status === 'running' : t.status !== 'running'));
    document.getElementById('task-count').textContent = String(list.length);

    const listEl = document.getElementById('task-list');
    if (!forceDom && hasSelectionIn(listEl)) {
      return;
    }

    const tasksSig = JSON.stringify({
      filter,
      expandedId,
      items: list.map(t => [
        t.id,
        t.status,
        t.phase,
        t.step,
        Math.floor((t.durationMs || 0) / 500),
        t.usage?.cacheHitPercent || 0,
        t.usage?.contextTokens || t.usage?.totalTokens || 0,
        t.usage?.outputTokens || 0,
        t.touchedFiles?.length || 0,
        expandedId === t.id ? (t.timeline?.length || 0) : 0,
        expandedId === t.id ? (t.timeline?.[t.timeline.length - 1]?.at || 0) : 0,
        expandedId === t.id ? (t.timeline?.[t.timeline.length - 1]?.text || '') : '',
        expandedId === t.id ? (t.finalText?.length || 0) : 0,
        Boolean(t.escalated),
        Boolean(t.needsInput),
        Boolean(t.timedOut),
        Array.isArray(t.guardrailWarnings) ? t.guardrailWarnings.length : 0,
        t.error || ''
      ])
    });
    if (!forceDom && tasksSig === lastTasksSig) {
      return;
    }
    lastTasksSig = tasksSig;

    if (!list.length) {
      listEl.innerHTML = '<div class="empty-state"><strong>暂无执行任务</strong>在对话中下达编码任务，或点击右上角「＋ 派发」直接驱动本地满血 CLI（DSH / Pi / Codex / Claude / OpenCode / Gemini）。</div>';
      return;
    }

    // Capture scroll state of expanded card before replacing DOM
    let prevTlScrollTop = 0;
    let tlStickBottom = true;
    let prevFinalScrollTop = 0;
    if (expandedId) {
      const openCard = listEl.querySelector('.task-card[data-id="' + CSS.escape(expandedId) + '"]');
      if (openCard) {
        const tlEl = openCard.querySelector('.timeline');
        if (tlEl) {
          prevTlScrollTop = tlEl.scrollTop;
          tlStickBottom = (tlEl.scrollHeight - tlEl.scrollTop - tlEl.clientHeight) < 28;
        }
        const fbEl = openCard.querySelector('.final-box');
        if (fbEl) prevFinalScrollTop = fbEl.scrollTop;
      }
    }

    listEl.innerHTML = list.map(t => {
      const col = ENGINE_COLORS[t.engine] || '#38e8ff';
      const isOpen = expandedId === t.id;
      const cachePct = t.usage?.cacheHitPercent || 0;
      const ctxTok = t.usage?.contextTokens || t.usage?.totalTokens || 0;
      const outTok = t.usage?.outputTokens || 0;
      const tokTip = '上下文峰值: ' + fmtNum(ctxTok)
        + ' · 新增输入: ' + fmtNum(t.usage?.inputTokens || 0)
        + ' · 缓存命中读取: ' + fmtNum(t.usage?.cacheReadTokens || 0)
        + ' · 累计输出: ' + fmtNum(outTok);
      const tlMap = { thinking: '思考', tool_call: '工具', tool_result: '结果', text: '输出', status: '状态' };

      let detailHtml = '';
      if (isOpen) {
        const tlHtml = (t.timeline || []).map(item =>
          '<div class="tl-item"><span class="tl-tag ' + esc(item.kind || 'status') + '">' + esc(item.tool || tlMap[item.kind] || '日志') + '</span>'
          + '<span class="tl-text">' + esc(item.text || '') + '</span></div>'
        ).join('') || '<div class="tl-item"><span class="tl-text">暂无事件日志</span></div>';

        const filesHtml = (t.touchedFiles || []).length
          ? '<div class="files-row">' + t.touchedFiles.map(f => '<span class="file-chip">' + esc(f) + '</span>').join('') + '</div>'
          : '';

        detailHtml = '<div class="task-detail">'
          + '<div class="metrics">'
          + '<div class="metric-box"><div class="metric-k">步数</div><div class="metric-v">' + (t.step || 0) + ' 步</div></div>'
          + '<div class="metric-box"><div class="metric-k">缓存命中</div><div class="metric-v" style="color:' + col + '">' + cachePct + '%</div></div>'
          + '<div class="metric-box" title="' + esc(tokTip) + '"><div class="metric-k">上下文 / 输出</div><div class="metric-v">' + fmtNum(ctxTok) + ' / ' + fmtNum(outTok) + '</div></div>'
          + '<div class="metric-box"><div class="metric-k">耗时</div><div class="metric-v">' + fmtDuration(t.durationMs) + '</div></div>'
          + '</div>'
          + '<div class="meta-line">'
          + (t.sessionId ? '<span class="code-chip" data-copy="' + esc(t.sessionId) + '" title="点击复制 Session ID">ID: ' + esc(t.sessionId.slice(0, 26)) + '</span>' : '')
          + '<span class="code-chip" data-copy="' + esc(t.cwd) + '" title="点击复制工作目录">' + esc(t.cwd) + '</span>'
          + '</div>'
          + filesHtml
          + '<div class="timeline">' + tlHtml + '</div>'
          + (t.error ? '<div class="err-box">' + esc(t.error) + '</div>' : '')
          + (Array.isArray(t.guardrailWarnings) && t.guardrailWarnings.length ? '<div class="err-box" style="background:rgba(251,191,36,0.12);border-color:rgba(251,191,36,0.35);color:#fde68a;">⚠️ 安全护栏提醒：' + esc(t.guardrailWarnings.join('；')) + '</div>' : '')
          + (t.finalText ? '<div class="final-head"><span>最终输出</span><button class="mini-btn" data-copy-final="' + esc(t.id) + '">复制结果</button></div><div class="final-box">' + esc(t.finalText) + '</div>' : '')
          + '</div>';
      }

      return '<article class="task-card ' + esc(t.status) + '" data-id="' + esc(t.id) + '">'
        + '<div class="task-row" data-toggle="' + esc(t.id) + '">'
        + '<div class="status-ic">' + statusIcon(t.status, t.timedOut, t.needsInput && !t.escalated) + '</div>'
        + '<div class="task-main">'
        + '<div class="task-title-line"><span class="task-role" title="' + esc(t.promptPreview || t.role) + '">' + esc(t.role) + '</span>'
        + '<span class="eng-pill" style="color:' + col + '">' + esc((t.engine || '').toUpperCase()) + '</span>'
        + (t.timedOut ? '<span class="esc-pill" title="已达单次执行时长上限（并非报错崩溃），可点击右侧「↻ 续聊」或由主脑接手收尾">⏱️ 时长到限</span>' : '')
        + (t.escalated ? '<span class="esc-pill" title="本地模型遇到硬骨头，已请求交回主脑亲自处理">🙋 交回主脑</span>' : '')
        + (t.needsInput && !t.escalated ? '<span class="ask-pill" title="本地模型发起了澄清反问 ([ASK_MAIN])，可由主脑带原 sessionId 回复或点击右侧「💬 回复」回答">💬 待回复</span>' : '')
        + (Array.isArray(t.guardrailWarnings) && t.guardrailWarnings.length ? '<span class="esc-pill" title="' + esc(t.guardrailWarnings.join('；')) + '">⚠️ 护栏提醒</span>' : '')
        + '</div>'
        + '<div class="task-sub"><span>' + esc(phaseLabel(t)) + '</span><span>·</span><span>' + fmtDuration(t.durationMs) + '</span></div>'
        + '</div>'
        + '<div class="task-right">'
        + (cachePct > 0 ? ringGauge(cachePct, col) : '')
        + '<span class="model-tag" title="' + esc(t.model) + '">' + esc(t.model || t.engine) + '</span>'
        + (t.status !== 'running' && t.sessionId ? '<button class="resume-btn" data-resume="' + esc(t.id) + '" title="' + (t.needsInput && !t.escalated ? '带原上下文回复澄清问题继续执行' : '带原上下文续聊追问') + '">' + (t.needsInput && !t.escalated ? '💬 回复' : '↻ 续聊') + '</button>' : '')
        + (t.status === 'running' ? '<button class="stop-btn" data-stop="' + esc(t.id) + '">停止</button>' : '')
        + '</div>'
        + '</div>'
        + detailHtml
        + '</article>';
    }).join('');

    // Restore scroll positions on expanded card
    if (expandedId) {
      const openCard = listEl.querySelector('.task-card[data-id="' + CSS.escape(expandedId) + '"]');
      if (openCard) {
        const tlEl = openCard.querySelector('.timeline');
        if (tlEl) {
          tlEl.scrollTop = tlStickBottom ? tlEl.scrollHeight : prevTlScrollTop;
        }
        const fbEl = openCard.querySelector('.final-box');
        if (fbEl) fbEl.scrollTop = prevFinalScrollTop;
      }
    }
  }

  async function poll(force = false) {
    if (pollInFlight) return;
    if (!force && document.hidden) return;
    pollInFlight = true;
    try {
      const res = await apiFetch('/api/status', { headers: authHeaders(false), cache: 'no-store' });
      const authBanner = document.getElementById('auth-banner');
      if (res.status === 401) {
        if (authBanner) authBanner.hidden = false;
        return;
      }
      if (authBanner) authBanner.hidden = true;
      if (!res.ok) return;
      state = await res.json();
      render(false);
    } catch {} finally {
      pollInFlight = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll(true);
  });

  document.getElementById('auth-save-btn')?.addEventListener('click', async () => {
    const val = (document.getElementById('auth-token-input')?.value || '').trim();
    if (!val) return;
    token = val;
    await poll(true);
  });

  async function saveSettingsPatch(patch, okMsg = '') {
    try {
      const res = await apiFetch('/api/settings', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify(patch)
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (state && data.settings) state.settings = data.settings;
        if (okMsg) showToast(okMsg);
        await poll(true);
        return true;
      }
      showToast('保存设置失败 (' + res.status + ')');
    } catch {
      showToast('连接面板服务失败');
    }
    return false;
  }

  function refreshComposerDatalist() {
    const dl = document.getElementById('c-model-list');
    const cEng = document.getElementById('c-engine');
    if (!dl || !cEng || !state?.engines) return;
    const avail = state.engines[cEng.value]?.availableModels || [];
    dl.innerHTML = avail.map(m => '<option value="' + esc(m.value) + '">' + esc(m.label || m.value) + '</option>').join('');
  }
  document.getElementById('c-engine')?.addEventListener('change', refreshComposerDatalist);
  document.getElementById('c-perm')?.addEventListener('change', () => { permTouchedByUser = true; });

  const comboControllers = [];

  function closeAllCombos() {
    if (!activeComboId) return;
    activeComboId = '';
    for (const c of comboControllers) {
      if (c.menuEl) c.menuEl.hidden = true;
    }
    lastModelBarSig = '';
    lastRoutingSig = '';
    render(false);
  }

  function bindModelCombo({ comboId, inputId, menuId, getEngineId, getCurrentVal, getDefaultOptionLabel, onSelect }) {
    const comboEl = document.getElementById(comboId);
    const inputEl = document.getElementById(inputId);
    const menuEl = document.getElementById(menuId);
    if (!comboEl || !inputEl || !menuEl) return;

    function renderMenu(queryText = '') {
      if (!state) return;
      const engId = getEngineId();
      const engObj = state.engines?.[engId] || {};
      const avail = Array.isArray(engObj.availableModels) ? engObj.availableModels : [];
      const favList = Array.isArray(state.settings?.favoriteModels?.[engId]) ? state.settings.favoriteModels[engId] : [];
      const favSet = new Set(favList);
      const curVal = getCurrentVal() || '';
      const q = String(queryText || '').trim().toLowerCase();

      let html = '';
      if (!q) {
        html += '<div class="mbar-opt' + (!curVal ? ' sel' : '') + '" data-mval="">'
          + '<span class="mbar-opt-lbl">' + esc(getDefaultOptionLabel(engObj, engId)) + '</span></div>';
      } else {
        const exactHit = avail.some(m => m.value.toLowerCase() === q || (m.model || '').toLowerCase() === q);
        if (!exactHit) {
          html += '<div class="mbar-opt" data-mval="' + esc(queryText.trim()) + '">'
            + '<span class="mbar-opt-lbl">➕ 使用自定义模型: ' + esc(queryText.trim()) + '</span></div>';
        }
      }

      const matchFn = item => !q
        || item.value.toLowerCase().includes(q)
        || (item.label || '').toLowerCase().includes(q);

      const favItems = favList
        .map(v => avail.find(a => a.value === v) || { value: v, label: v })
        .filter(matchFn);

      if (favItems.length) {
        html += '<div class="mbar-group">⭐ 常用 / 收藏 (' + favItems.length + ')</div>';
        for (const item of favItems) {
          html += '<div class="mbar-opt' + (curVal === item.value ? ' sel' : '') + '" data-mval="' + esc(item.value) + '">'
            + '<span class="mbar-opt-lbl" title="' + esc(item.value) + '">' + esc(item.label || item.value) + '</span>'
            + '<button type="button" class="mbar-star on" data-star="' + esc(item.value) + '" title="取消收藏">★</button></div>';
        }
      }

      const restItems = avail.filter(a => !favSet.has(a.value) && matchFn(a));
      if (restItems.length) {
        html += '<div class="mbar-group">全部本地可用模型 (' + restItems.length + ')</div>';
        for (const item of restItems) {
          html += '<div class="mbar-opt' + (curVal === item.value ? ' sel' : '') + '" data-mval="' + esc(item.value) + '">'
            + '<span class="mbar-opt-lbl" title="' + esc(item.value) + '">' + esc(item.label || item.value) + '</span>'
            + '<button type="button" class="mbar-star" data-star="' + esc(item.value) + '" title="收藏置顶">☆</button></div>';
        }
      } else if (!favItems.length && !q) {
        html += '<div class="mbar-group">未扫描到预设列表，可直接输入模型名后按回车保存</div>';
      }
      menuEl.innerHTML = html;
      menuEl.hidden = false;
    }

    inputEl.addEventListener('focus', () => {
      for (const c of comboControllers) {
        if (c.comboId !== comboId && c.menuEl) c.menuEl.hidden = true;
      }
      activeComboId = comboId;
      const engId = getEngineId();
      const cnt = state?.engines?.[engId]?.availableModels?.length || 0;
      inputEl.value = '';
      inputEl.placeholder = cnt
        ? ('搜索全部 ' + cnt + ' 个本地模型，或输入自定义模型按回车…')
        : '输入自定义模型名后按回车保存…';
      renderMenu('');
    });
    inputEl.addEventListener('input', () => {
      activeComboId = comboId;
      renderMenu(inputEl.value);
    });
    inputEl.addEventListener('keydown', async e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        inputEl.blur();
        closeAllCombos();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const raw = inputEl.value.trim();
        const engId = getEngineId();
        const avail = state?.engines?.[engId]?.availableModels || [];
        const hit = avail.find(m => m.value.toLowerCase() === raw.toLowerCase() || (m.model || '').toLowerCase() === raw.toLowerCase());
        const chosen = raw ? (hit ? hit.value : raw) : '';
        inputEl.blur();
        activeComboId = '';
        menuEl.hidden = true;
        await onSelect(chosen, engId);
      }
    });
    menuEl.addEventListener('mousedown', e => {
      e.preventDefault();
    });
    menuEl.addEventListener('click', async e => {
      const starBtn = e.target.closest('[data-star]');
      if (starBtn) {
        e.stopPropagation();
        const val = starBtn.dataset.star;
        const engId = getEngineId();
        const curFavs = Array.isArray(state?.settings?.favoriteModels?.[engId]) ? [...state.settings.favoriteModels[engId]] : [];
        const nextFavs = curFavs.includes(val) ? curFavs.filter(x => x !== val) : [val, ...curFavs].slice(0, 12);
        await saveSettingsPatch({ favoriteModels: { [engId]: nextFavs } });
        renderMenu(inputEl.value || '');
        return;
      }
      const opt = e.target.closest('[data-mval]');
      if (!opt) return;
      const chosen = opt.dataset.mval || '';
      const engId = getEngineId();
      inputEl.blur();
      activeComboId = '';
      menuEl.hidden = true;
      await onSelect(chosen, engId);
    });

    comboControllers.push({ comboId, comboEl, inputEl, menuEl });
  }

  bindModelCombo({
    comboId: 'mbar-combo',
    inputId: 'mbar-input',
    menuId: 'mbar-menu',
    getEngineId: () => selectedCfgEngine || state?.settings?.defaultEngine || 'dsh',
    getCurrentVal: () => {
      const engId = selectedCfgEngine || state?.settings?.defaultEngine || 'dsh';
      return state?.settings?.engineModels?.[engId] || '';
    },
    getDefaultOptionLabel: (engObj, engId) => '↺ 跟随 CLI 原生默认 (' + (engObj.nativeModel || engObj.model || engId) + ')',
    onSelect: async (chosen, engId) => {
      await saveSettingsPatch(
        { engineModels: { [engId]: chosen } },
        chosen ? ('已将 ' + engId.toUpperCase() + ' 默认模型设为 ' + chosen) : ('已恢复 ' + engId.toUpperCase() + ' 原生默认模型')
      );
    }
  });

  bindModelCombo({
    comboId: 'slot-heavy-combo',
    inputId: 'slot-heavy-input',
    menuId: 'slot-heavy-menu',
    getEngineId: () => state?.settings?.defaultEngine || 'dsh',
    getCurrentVal: () => state?.settings?.heavyModel || '',
    getDefaultOptionLabel: (engObj, engId) => {
      const base = state?.settings?.engineModels?.[engId] || engObj.nativeModel || engObj.model || engId;
      return '↺ 跟随默认模型 (' + base + ')';
    },
    onSelect: async (chosen, engId) => {
      await saveSettingsPatch(
        { fastEngine: '', heavyEngine: '', heavyModel: chosen },
        chosen ? ('主力执行模型已设为 ' + chosen + '（' + engId.toUpperCase() + '）') : '主力执行模型已恢复跟随默认'
      );
    }
  });

  bindModelCombo({
    comboId: 'slot-fast-combo',
    inputId: 'slot-fast-input',
    menuId: 'slot-fast-menu',
    getEngineId: () => state?.settings?.defaultEngine || 'dsh',
    getCurrentVal: () => state?.settings?.fastModel || '',
    getDefaultOptionLabel: (engObj, engId) => {
      const effHeavy = state?.settings?.heavyModel || state?.settings?.engineModels?.[engId] || engObj.nativeModel || engObj.model || engId;
      return '↺ 不拆分 · 全程同主力模型保缓存 (' + effHeavy + ')';
    },
    onSelect: async (chosen, engId) => {
      await saveSettingsPatch(
        { fastEngine: '', heavyEngine: '', fastModel: chosen },
        chosen ? ('独立轻活子模型已设为 ' + chosen + '（仅限独立杂活，同引擎 ' + engId.toUpperCase() + '）') : '已恢复不拆分（全程统一用主力模型保缓存）'
      );
    }
  });

  document.addEventListener('mousedown', e => {
    if (!activeComboId) return;
    const cur = comboControllers.find(c => c.comboId === activeComboId);
    if (cur && !cur.comboEl.contains(e.target)) {
      closeAllCombos();
    }
  });

  document.getElementById('mbar-eng')?.addEventListener('change', e => {
    selectedCfgEngine = e.target.value;
    lastModelBarSig = '';
    render(true);
  });
  document.getElementById('mbar-effort')?.addEventListener('change', async e => {
    const val = e.target.value;
    await saveSettingsPatch({ dshReasoningEffort: val }, val ? ('DSH 思考档位已设为 ' + val) : 'DSH 思考档位已恢复默认');
  });
  document.getElementById('mbar-reset')?.addEventListener('click', async () => {
    const engId = selectedCfgEngine || state?.settings?.defaultEngine || 'dsh';
    const patch = { engineModels: { [engId]: '' } };
    if (engId === 'dsh') patch.dshReasoningEffort = '';
    await saveSettingsPatch(patch, '已恢复 ' + engId.toUpperCase() + ' 原生默认配置');
  });

  document.getElementById('routing-timeout-sel')?.addEventListener('change', async e => {
    const val = Number(e.target.value);
    if (!Number.isFinite(val) || val <= 0) return;
    const mins = Math.round(val / 60000);
    await saveSettingsPatch({ defaultTimeoutMs: val }, '全局默认单次超时已设为 ' + (mins >= 60 && mins % 60 === 0 ? (mins / 60) + ' 小时' : mins + ' 分钟'));
  });

  document.getElementById('routing-modes')?.addEventListener('click', async e => {
    if (e.target.closest('#toggle-escalate-btn')) {
      const nextEsc = !(state?.settings?.autoEscalate !== false);
      await saveSettingsPatch(
        { autoEscalate: nextEsc },
        nextEsc ? '已开启「遇难退回主脑」：本地模型搞不定时将自动举手交回主脑接管' : '已关闭遇难自动退回提示'
      );
      return;
    }
    const btn = e.target.closest('[data-rmode]');
    if (!btn) return;
    const mode = btn.dataset.rmode;
    const labels = { smart: 'Orchestrator 主从协同（一主一从）', delegate: '省额全派', manual: '仅手动派发' };
    await saveSettingsPatch({ routingMode: mode }, '已切换为：' + (labels[mode] || mode));
  });

  document.getElementById('engine-grid').addEventListener('click', async e => {
    const card = e.target.closest('.eng-card');
    if (!card || card.classList.contains('disabled')) return;
    const eng = card.dataset.eng;
    selectedCfgEngine = eng;
    lastModelBarSig = '';
    lastRoutingSig = '';
    await saveSettingsPatch(
      { defaultEngine: eng, fastEngine: '', heavyEngine: '', fastModel: '', heavyModel: '' },
      '唯一本地执行官已切换为 ' + eng.toUpperCase() + '（单编译器同会话）'
    );
  });

  function currentWorkspacesList() {
    const wb = state?.webBridge || {};
    if (wb.running && Array.isArray(wb.workspaces) && wb.workspaces.length) return [...wb.workspaces];
    if (Array.isArray(state?.settings?.lastWorkspaces)) return [...state.settings.lastWorkspaces];
    return [];
  }

  async function saveAndMountWorkspaces(nextList) {
    const clean = nextList.map(s => String(s || '').trim()).filter(Boolean);
    if (!clean.length) {
      await saveSettingsPatch({ lastWorkspaces: [] });
      if (state?.webBridge?.running) {
        await apiFetch('/api/web-bridge', {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({ action: 'stop' })
        }).catch(() => {});
      }
      lastWsBarSig = '';
      await poll(true);
      showToast('已清空工作区目录并停止网页桥');
      return;
    }
    try {
      const res = await apiFetch('/api/web-bridge', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({ action: 'start', workspaces: clean })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        const cwdEl = document.getElementById('c-cwd');
        if (cwdEl && (!cwdEl.value || !clean.includes(cwdEl.value)) && data.webBridge?.workspaces?.[0]) {
          cwdEl.value = data.webBridge.workspaces[0];
        }
        showToast('已挂载 ' + (data.webBridge?.workspaces?.length || clean.length) + ' 个目录（网页端若已打开，点一下扩展 ↻ 即可生效）');
        lastWsBarSig = '';
        await poll(true);
      } else {
        showToast(data.error || '目录不存在或无法挂载');
      }
    } catch {
      showToast('请求面板服务失败');
    }
  }

  async function addWorkspaceInput() {
    const inp = document.getElementById('ws-input');
    if (!inp) return;
    const added = inp.value.split(/[;\r\n]+/).map(s => s.trim()).filter(Boolean);
    if (!added.length) {
      showToast('请先粘贴文件夹路径，或点击上方「📂 浏览选目录」');
      return;
    }
    const cur = currentWorkspacesList();
    for (const p of added) {
      if (!cur.some(x => x.toLowerCase() === p.toLowerCase())) cur.push(p);
    }
    inp.value = '';
    await saveAndMountWorkspaces(cur);
  }

  document.getElementById('ws-apply-btn')?.addEventListener('click', () => { void addWorkspaceInput(); });
  document.getElementById('ws-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void addWorkspaceInput();
    }
  });
  document.getElementById('ws-browse-btn')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '选择中…';
    try {
      const res = await apiFetch('/api/pick-folder', { method: 'POST', headers: authHeaders(true), body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (data.ok && data.path) {
        const cur = currentWorkspacesList();
        if (!cur.some(x => x.toLowerCase() === data.path.toLowerCase())) cur.push(data.path);
        await saveAndMountWorkspaces(cur);
      } else if (data.error) {
        showToast(data.error);
      }
    } catch {
      showToast('无法调起系统文件夹选择框，请在下方直接粘贴路径');
    } finally {
      btn.disabled = false;
      btn.textContent = '📂 浏览选目录';
    }
  });
  document.getElementById('ws-add-desktop')?.addEventListener('click', () => {
    const desk = state?.webBridge?.desktopDir || '';
    if (!desk) { showToast('未检测到桌面路径'); return; }
    const cur = currentWorkspacesList();
    if (!cur.some(p => p.toLowerCase() === desk.toLowerCase())) cur.push(desk);
    void saveAndMountWorkspaces(cur);
  });
  document.getElementById('ws-chips')?.addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-del-ws]');
    if (delBtn) {
      e.stopPropagation();
      const target = delBtn.dataset.delWs;
      const next = currentWorkspacesList().filter(x => x.toLowerCase() !== target.toLowerCase());
      await saveAndMountWorkspaces(next);
      return;
    }
    const chip = e.target.closest('[data-copy-ws]');
    if (chip) {
      const p = chip.dataset.copyWs;
      const cwdEl = document.getElementById('c-cwd');
      if (cwdEl) cwdEl.value = p;
      await copyText(p, '已复制路径并设为派发默认目录');
    }
  });

  document.getElementById('web-bridge-btn')?.addEventListener('click', async () => {
    if (togglingBridge) return;
    const running = Boolean(state?.webBridge?.running);
    const curList = currentWorkspacesList();
    const fallbackCwd = (document.getElementById('c-cwd')?.value || '').trim();
    const parts = curList.length ? curList : (fallbackCwd ? [fallbackCwd] : []);
    if (!running && !parts.length) {
      document.getElementById('ws-browse-btn')?.focus();
      showToast('请先点「📂 浏览选目录」或「＋ 桌面」添加要挂载的文件夹');
      return;
    }
    togglingBridge = true;
    const btn = document.getElementById('web-bridge-btn');
    if (btn) btn.textContent = running ? '关闭中…' : '启动中…';
    try {
      const res = await apiFetch('/api/web-bridge', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify(running ? { action: 'stop' } : { action: 'start', workspaces: parts })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        showToast(running ? '已关闭本地 3006 网页桥接服务' : '网页桥接已启动 (localhost:3006/sse)，去浏览器点 ↻ 即可绿灯连接！');
      } else {
        showToast(data.error || '操作网页桥接服务失败');
      }
    } catch {
      showToast('请求网页桥接服务失败');
    } finally {
      togglingBridge = false;
      await poll(true);
    }
  });

  async function doSyncDsh() {
    try {
      const res = await apiFetch('/api/sync-dsh', { method: 'POST', headers: authHeaders(true), body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (data.ok) showToast('已从 ' + data.sourceProfile + ' 同步 ' + data.model + ' 到 DSH headless');
      else showToast(data.error || '同步失败');
      await poll(true);
    } catch {
      showToast('同步请求失败，请检查面板服务');
    }
  }
  document.getElementById('sync-dsh-btn').addEventListener('click', doSyncDsh);
  document.getElementById('banner-sync-btn').addEventListener('click', doSyncDsh);

  document.getElementById('copy-web-prompt-btn')?.addEventListener('click', async () => {
    const promptText = state?.routing?.webPrompt || WEB_AI_PROMPT;
    await copyText(promptText, '已复制当前分工模式的网页版 AI 指令，粘贴进 Custom Instructions 即可');
  });

  document.getElementById('export-web-prompt-btn')?.addEventListener('click', () => {
    const promptText = state?.routing?.webPrompt || WEB_AI_PROMPT;
    const mdText = '# 驭码 CodePilot · Orchestrator 网页端协作指令\n\n' + promptText + '\n';
    try {
      const blob = new Blob([mdText], { type: 'text/markdown;charset=utf-8' });
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = 'agy-codepilot-instructions.md';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
      showToast('已导出 agy-codepilot-instructions.md（可在 MCP-SuperAssistant-G 点「导入」一键加载）');
    } catch {
      void copyText(promptText, '导出受限，已自动复制指令文本到剪贴板');
    }
  });

  document.getElementById('autostart-btn')?.addEventListener('click', async () => {
    const curAuto = Boolean(state?.webBridge?.autoStart);
    try {
      const res = await apiFetch('/api/startup', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({ enabled: !curAuto })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        showToast(data.autoStart ? '已开启开机无黑框静默自启 3006 网页桥！' : '已取消开机自启');
        await poll(true);
      } else {
        showToast(data.error || '设置开机自启失败');
      }
    } catch {
      showToast('请求面板服务失败');
    }
  });

  document.getElementById('sound-btn')?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    try { localStorage.setItem('agy_cli_bridge_sound', soundEnabled ? '1' : '0'); } catch {}
    syncSoundBtn();
    if (soundEnabled) playChime(true);
    showToast(soundEnabled ? '已开启任务完成提示音' : '已静音提示音');
  });

  function disarmResetBtn() {
    resetConfirmArmed = false;
    clearTimeout(resetConfirmTimer);
    resetConfirmTimer = null;
    const btn = document.getElementById('reset-stats-btn');
    if (btn) {
      btn.textContent = '重置';
      btn.classList.remove('danger');
    }
  }

  document.getElementById('stats-card')?.addEventListener('click', async e => {
    const scopeBtn = e.target.closest('[data-scope]');
    if (scopeBtn) {
      statsScope = scopeBtn.dataset.scope;
      document.querySelectorAll('#stats-card [data-scope]').forEach(x => x.classList.toggle('on', x === scopeBtn));
      render(true);
      return;
    }
    if (e.target.closest('#toggle-eb-btn')) {
      showBreakdown = !showBreakdown;
      document.getElementById('toggle-eb-btn')?.classList.toggle('on', showBreakdown);
      render(true);
      return;
    }
    const resetBtn = e.target.closest('#reset-stats-btn');
    if (resetBtn) {
      // Two-click inline confirmation (works reliably in sandboxed iframes where window.confirm is blocked)
      if (!resetConfirmArmed) {
        resetConfirmArmed = true;
        resetBtn.textContent = '再点清零';
        resetBtn.classList.add('danger');
        clearTimeout(resetConfirmTimer);
        resetConfirmTimer = setTimeout(disarmResetBtn, 4000);
        showToast('再次点击「再点清零」以重置 Token 累计账本');
        return;
      }
      disarmResetBtn();
      try {
        const res = await apiFetch('/api/stats/reset', { method: 'POST', headers: authHeaders(true), body: '{}' });
        if (res.ok) {
          showToast('已重置 Token 统计账本');
          await poll(true);
        } else {
          showToast('重置失败 (' + res.status + ')');
        }
      } catch {
        showToast('重置请求失败，请检查面板服务');
      }
    }
  });

  document.getElementById('clear-btn').addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/clear', { method: 'POST', headers: authHeaders(true), body: '{}' });
      if (res.ok) {
        expandedId = '';
        showToast('已清空已完成的历史记录');
        await poll(true);
      } else {
        showToast('清空失败 (' + res.status + ')');
      }
    } catch {
      showToast('连接面板服务失败');
    }
  });

  document.getElementById('filter-tabs').addEventListener('click', e => {
    const b = e.target.closest('.ftab');
    if (!b) return;
    filter = b.dataset.f;
    document.querySelectorAll('#filter-tabs .ftab').forEach(x => x.classList.toggle('on', x === b));
    render(true);
  });

  document.getElementById('task-list').addEventListener('click', async e => {
    const stopBtn = e.target.closest('[data-stop]');
    if (stopBtn) {
      e.stopPropagation();
      const id = stopBtn.dataset.stop;
      stopBtn.disabled = true;
      try {
        const res = await apiFetch('/api/stop', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ taskId: id }) });
        showToast(res.ok ? '已发送中止指令' : '中止失败 (' + res.status + ')');
        await poll(true);
      } catch {
        showToast('中止请求失败');
        stopBtn.disabled = false;
      }
      return;
    }
    const resumeBtn = e.target.closest('[data-resume]');
    if (resumeBtn) {
      e.stopPropagation();
      const tid = resumeBtn.dataset.resume;
      const allTasks = [...(state?.activeTasks || []), ...(state?.recentTasks || [])];
      const target = allTasks.find(t => t.id === tid);
      if (target && target.sessionId) {
        composer.hidden = false;
        const cEng = document.getElementById('c-engine');
        if (cEng && target.engine) cEng.value = target.engine;
        const cPerm = document.getElementById('c-perm');
        if (cPerm && target.permission) {
          cPerm.value = target.permission;
          permTouchedByUser = true;
        }
        const cModel = document.getElementById('c-model');
        if (cModel) cModel.value = '';
        const cCwd = document.getElementById('c-cwd');
        if (cCwd && target.cwd) cCwd.value = target.cwd;
        const cRole = document.getElementById('c-role');
        if (cRole) cRole.value = ('续接: ' + (target.role || '')).slice(0, 48);
        setResumeSession(target.sessionId, target.engine?.toUpperCase() || '');
        document.getElementById('c-prompt')?.focus();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        showToast('已载入会话上下文，输入追问即可续聊');
      }
      return;
    }
    const copyFinalBtn = e.target.closest('[data-copy-final]');
    if (copyFinalBtn) {
      e.stopPropagation();
      const tid = copyFinalBtn.dataset.copyFinal;
      const allTasks = [...(state?.activeTasks || []), ...(state?.recentTasks || [])];
      const target = allTasks.find(t => t.id === tid);
      if (target?.finalText) {
        await copyText(target.finalText, '已复制完整结果');
      }
      return;
    }
    const copyEl = e.target.closest('[data-copy]');
    if (copyEl) {
      e.stopPropagation();
      await copyText(copyEl.dataset.copy, '已复制');
      return;
    }
    const row = e.target.closest('[data-toggle]');
    if (row) {
      const id = row.dataset.toggle;
      expandedId = expandedId === id ? '' : id;
      render(true);
    }
  });

  const composer = document.getElementById('composer');
  document.getElementById('toggle-compose-btn').addEventListener('click', () => {
    composer.hidden = !composer.hidden;
    if (composer.hidden) setResumeSession('');
  });
  document.getElementById('c-resume-clear')?.addEventListener('click', () => setResumeSession(''));
  document.getElementById('c-cancel').addEventListener('click', () => {
    composer.hidden = true;
    setResumeSession('');
  });
  const submitBtn = document.getElementById('c-submit');
  submitBtn.addEventListener('click', async () => {
    if (submittingRun) return;
    const prompt = document.getElementById('c-prompt').value.trim();
    const cwd = document.getElementById('c-cwd').value.trim();
    const engine = document.getElementById('c-engine').value;
    const permission = document.getElementById('c-perm').value;
    const role = document.getElementById('c-role').value.trim() || '快速执行任务';
    const model = (document.getElementById('c-model')?.value || '').trim();
    const timeoutVal = Number(document.getElementById('c-timeout')?.value || 0);
    if (!engine) { showToast('未检测到可用 CLI 引擎，请先安装 dsh / codex / claude 等'); return; }
    if (!prompt) { showToast('请先输入任务指令'); return; }
    if (!cwd) { showToast('请先填写有效的工作目录 (cwd)'); return; }
    submittingRun = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '派发中...';
    try {
      const res = await apiFetch('/api/run', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({
          engine,
          permission,
          role,
          cwd,
          model: model || undefined,
          ...(Number.isFinite(timeoutVal) && timeoutVal > 0 ? { timeoutMs: timeoutVal } : {}),
          sessionId: resumeSessionId || undefined,
          prompt
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        composer.hidden = true;
        document.getElementById('c-prompt').value = '';
        setResumeSession('');
        expandedId = data.id || '';
        showToast('已派发至 ' + (engine || 'CLI').toUpperCase());
        await poll(true);
      } else {
        showToast(data.error || '派发失败');
      }
    } catch {
      showToast('派发请求失败，请检查面板服务');
    } finally {
      submittingRun = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '立即派发';
    }
  });

  if (window.__AGY_MCP_APP__ && typeof window.__AGY_MCP_APP__.onInitialStatus === 'function') {
    window.__AGY_MCP_APP__.onInitialStatus(initData => {
      if (initData && initData.engines) {
        state = initData;
        render(true);
      }
    });
  }

  poll(true);
  setInterval(() => poll(false), 1200);
})();
</script>
</body>
</html>`;
  if (!mcpApp) return baseHtml;
  const bridgeJs = loadMcpAppBridgeJs();
  return baseHtml
    .replace('<script src="/preload.js"></script>', () => '<script>' + bridgeJs + '</script>')
    .replace('max-width: 720px;', 'max-width: 1080px; padding: 18px 20px 32px;');
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isAllowedHost(req) {
  const rawHost = String(req.headers.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  try {
    const u = new URL(`http://${rawHost}`);
    return LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isAllowedOrigin(req) {
  const rawOrigin = String(req.headers.origin || '').trim();
  if (rawOrigin && rawOrigin !== 'null' && !rawOrigin.startsWith('vscode-webview://') && !rawOrigin.startsWith('file://')) {
    try {
      const u = new URL(rawOrigin);
      if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site' && !req.headers['x-sidecar-token']) {
    return false;
  }
  return true;
}

export async function handleMonitorApiRequest({ route, body = {}, runner, dataDir = resolveDataDir() }) {
  const cleanRoute = String(route || '').trim();
  const pathname = cleanRoute.split('?')[0];

  if (pathname === '/api/status') {
    const forceProbe = cleanRoute.includes('force=1') || Boolean(body?.force);
    const desktopCandidate = join(homedir(), 'Desktop');
    return {
      status: 200,
      data: {
        ...runner.listStatus({ forceProbe }),
        webBridge: {
          ...inspectWebBridge(dataDir),
          desktopDir: existsSync(desktopCandidate) ? desktopCandidate : '',
          autoStartSupported: process.platform === 'win32',
          autoStart: isAutoStartEnabled()
        }
      }
    };
  }

  if (pathname === '/api/pick-folder') {
    const picked = await pickFolderNativeDialog();
    return { status: 200, data: { ok: true, path: picked || '' } };
  }

  if (pathname === '/api/startup') {
    const result = setAutoStartEnabled(Boolean(body?.enabled));
    return { status: result.ok ? 200 : 400, data: result };
  }

  if (pathname === '/api/web-bridge') {
    try {
      if (body?.action === 'stop') {
        return { status: 200, data: { ok: true, webBridge: stopWebBridge(dataDir) } };
      }
      const fallbackList = readSettings(dataDir).lastWorkspaces || [];
      const validDirs = parseWorkspaceList(body?.workspaces ?? body?.cwd, fallbackList);
      if (!validDirs.length) {
        return { status: 400, data: { ok: false, error: '未找到有效的本地文件夹路径，请检查目录是否存在' } };
      }
      writeSettings({ lastWorkspaces: validDirs }, dataDir);
      const wb = await startWebBridge(validDirs, dataDir);
      return { status: 200, data: { ok: true, webBridge: wb } };
    } catch (err) {
      return { status: 400, data: { ok: false, error: err?.message || String(err) } };
    }
  }

  if (pathname === '/api/settings') {
    try {
      const saved = writeSettings(body, dataDir);
      return { status: 200, data: { ok: true, settings: saved } };
    } catch (err) {
      return { status: 400, data: { ok: false, error: err?.message || String(err) } };
    }
  }

  if (pathname === '/api/sync-dsh') {
    const result = syncDshHeadlessConfig();
    return { status: result.ok ? 200 : 400, data: result };
  }

  if (pathname === '/api/stop') {
    const result = runner.stopTask(body?.taskId);
    return { status: result.ok ? 200 : 404, data: result };
  }

  if (pathname === '/api/clear') {
    return { status: 200, data: { ok: true, remaining: clearFinishedTasks(dataDir) } };
  }

  if (pathname === '/api/stats/reset') {
    return { status: 200, data: { ok: true, stats: resetUsageStats(dataDir) } };
  }

  if (pathname === '/api/run') {
    try {
      const fallbackCwd = readSettings(dataDir).lastWorkspaces?.[0] || '';
      const targetCwd = typeof body?.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : fallbackCwd;
      if (!targetCwd) {
        return { status: 400, data: { ok: false, code: 'invalid-cwd', error: '请先填写有效的工作目录 (cwd)' } };
      }
      const result = await runner.runTask({
        engine: body.engine,
        prompt: body.prompt,
        cwd: targetCwd,
        role: body.role || '面板快速任务',
        permission: typeof body?.permission === 'string' && body.permission.trim() ? body.permission.trim() : undefined,
        allowReadOnlyDowngrade: Boolean(body?.allowReadOnlyDowngrade),
        ...(Number.isFinite(Number(body?.timeoutMs)) && Number(body?.timeoutMs) > 0 ? { timeoutMs: Number(body.timeoutMs) } : {}),
        model: body.model || '',
        sessionId: body.sessionId || '',
        async: true
      });
      return { status: result.ok ? 200 : 400, data: result };
    } catch (err) {
      return { status: 400, data: { ok: false, error: err?.message || String(err) } };
    }
  }

  return { status: 404, data: { ok: false, error: 'Not found' } };
}

function parseCookieValue(cookieHeader, name) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return '';
}

export function startMonitorServer({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_CLI_BRIDGE_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  dataDir = resolveDataDir()
} = {}) {
  const runner = createCliBridgeRunner({ dataDir });
  const preloadJs = findPreloadJs(process.env);
  const injectedToken = typeof token === 'string' ? token.trim() : '';
  const standaloneMode = !injectedToken;
  let effectiveToken = injectedToken;
  if (!effectiveToken) {
    if (Number.isInteger(port) && port > 0) {
      const tokenFile = join(dataDir, 'standalone-token.txt');
      try {
        if (existsSync(tokenFile)) {
          const savedTok = readFileSync(tokenFile, 'utf8').trim();
          if (savedTok.length >= 32) effectiveToken = savedTok;
        }
        if (!effectiveToken) {
          effectiveToken = randomBytes(24).toString('hex');
          mkdirSync(dataDir, { recursive: true });
          writeFileSync(tokenFile, effectiveToken, 'utf8');
        }
      } catch {
        effectiveToken = randomBytes(24).toString('hex');
      }
    } else {
      effectiveToken = randomBytes(24).toString('hex');
    }
  }

  const SESSION_COOKIE_NAME = 'agy_cp_sess';
  const expectedSessionCookie = createHmac('sha256', effectiveToken)
    .update('agy-codepilot-cookie-v1')
    .digest('hex');
  const buildSessionCookieHeader = () => `${SESSION_COOKIE_NAME}=${expectedSessionCookie}; HttpOnly; SameSite=Strict; Path=/`;

  const verifyToken = candidate => {
    const a = Buffer.from(String(candidate || ''), 'utf8');
    const b = Buffer.from(effectiveToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const verifySessionCookie = req => {
    const rawCookie = req.headers.cookie;
    const cookieStr = Array.isArray(rawCookie) ? rawCookie.join('; ') : String(rawCookie || '');
    const candidate = parseCookieValue(cookieStr, SESSION_COOKIE_NAME);
    if (!candidate) return false;
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(expectedSessionCookie, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const authorized = (req, url) => {
    if (req.method === 'GET' && (url.pathname === '/preload.js' || url.pathname === '/' || url.pathname === '/healthz')) {
      return true;
    }
    const rawHeader = req.headers['x-sidecar-token'];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (headerToken && verifyToken(headerToken)) {
      return true;
    }
    if (req.method === 'GET') {
      if (verifySessionCookie(req)) return true;
      return verifyToken(url.searchParams.get('token'));
    }
    if (verifySessionCookie(req)) {
      const secSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (secSite && secSite !== 'same-origin' && secSite !== 'none') {
        return false;
      }
      const hasCustomHdr = String(req.headers['x-requested-with'] || '').trim().toLowerCase() === 'codepilot'
        || Object.hasOwn(req.headers, 'x-sidecar-token')
        || String(req.headers['content-type'] || '').toLowerCase().includes('application/json');
      return hasCustomHdr && isAllowedOrigin(req);
    }
    return false;
  };

  const server = createServer(async (req, res) => {
    if (!isAllowedHost(req) || !isAllowedOrigin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden origin or host' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('ticket')) {
      const ticket = url.searchParams.get('ticket') || '';
      if (consumeDashboardTicket(ticket, dataDir)) {
        res.writeHead(302, {
          'Set-Cookie': buildSessionCookieHeader(),
          'Location': '/',
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      const wantsJson = String(req.headers.accept || '').includes('application/json');
      res.writeHead(401, {
        'Content-Type': wantsJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        wantsJson
          ? JSON.stringify({
              ok: false,
              code: 'invalid-ticket',
              error: '一次性登录链接已过期或已使用，请重新调用 codepilot_dashboard 获取新链接'
            })
          : '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>链接已失效 · 驭码 CodePilot</title></head><body style="background:#0b0d13;color:#fecdd3;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'Microsoft YaHei\',sans-serif;padding:36px;"><h3>一次性登录链接已过期或已使用</h3><p style="margin-top:8px;color:#9aa6be;">一次性登录链接已过期或已使用，请重新调用 <code>codepilot_dashboard</code> 获取新链接。</p></body></html>'
      );
      return;
    }

    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/_sidecar/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ response: {} }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      let activeTasks = 0;
      try {
        const st = readState(dataDir);
        activeTasks = Array.isArray(st?.tasks)
          ? st.tasks.filter(t => t && (t.status === 'running' || t.status === 'retrying')).length
          : 0;
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        ticketAuth: true,
        version: MONITOR_VERSION,
        scriptMtimeMs: MONITOR_SCRIPT_MTIME_MS,
        activeTasks
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs || '// standalone mode');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const hasValidQueryToken = url.searchParams.has('token') && verifyToken(url.searchParams.get('token'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...(hasValidQueryToken ? { 'Set-Cookie': buildSessionCookieHeader() } : {})
      });
      res.end(renderHtml());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const apiRes = await handleMonitorApiRequest({
        route: url.pathname + url.search,
        body: {},
        runner,
        dataDir
      });
      res.writeHead(apiRes.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(apiRes.data));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      try {
        const maxBytes = url.pathname === '/api/run' ? (512 * 1024) : (64 * 1024);
        const body = await readJsonBody(req, maxBytes);
        const apiRes = await handleMonitorApiRequest({
          route: url.pathname,
          body,
          runner,
          dataDir
        });
        res.writeHead(apiRes.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(apiRes.data));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    const listenPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      const monitorPidFile = join(dataDir, 'standalone-monitor.json');
      if (standaloneMode && listenPort > 0) {
        try {
          mkdirSync(dataDir, { recursive: true });
          writeFileSync(monitorPidFile, JSON.stringify({ pid: process.pid, port: boundPort, startedAt: Date.now() }, null, 2), 'utf8');
        } catch {}
      }
      resolveStart({
        port: boundPort,
        token: effectiveToken,
        standaloneMode,
        close: () => new Promise(done => {
          if (standaloneMode && listenPort > 0) {
            try {
              if (existsSync(monitorPidFile)) {
                const cur = JSON.parse(readFileSync(monitorPidFile, 'utf8'));
                if (Number(cur?.pid) === process.pid) unlinkSync(monitorPidFile);
              }
            } catch {}
          }
          runner.shutdown();
          server.close(() => done());
        })
      });
    });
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
  // Parse optional CLI `--port <num>` for standalone testing
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 0;
  const targetPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || cliPort || process.env.AGY_CLI_BRIDGE_PORT || 0);

  if (targetPort > 0) {
    const started = await startMonitorServer({ port: targetPort });
    if (cliPort > 0 || started.standaloneMode) {
      try {
        process.stdout.write(`驭码 CodePilot 面板已启动: http://127.0.0.1:${started.port}/?token=${started.token}\n`);
      } catch {}
    }
    const stop = async () => {
      await started.close();
      process.exit(0);
    };
    // Auto-exit on self file update when managed by Antigravity (`restart_policy: "always"`) so UI hot-reloads
    if (!started.standaloneMode && cliPort === 0) {
      const selfFile = fileURLToPath(import.meta.url);
      let bootMtime = 0;
      try { bootMtime = statSync(selfFile).mtimeMs; } catch {}
      if (bootMtime > 0) {
        setInterval(() => {
          try {
            if (statSync(selfFile).mtimeMs > bootMtime + 50) void stop();
          } catch {}
        }, 2500).unref?.();
      }
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const bootstrapParentPid = Number(process.env.AGY_BOOTSTRAP_PARENT_PID || 0);
    if (bootstrapParentPid > 0 && bootstrapParentPid !== process.pid) {
      setInterval(() => {
        if (!isProcessAlive(bootstrapParentPid)) void stop();
      }, 2500).unref?.();
    }
  } else {
    // Keep alive quietly if launched without a web port
    const keep = setInterval(() => {}, 60_000);
    process.once('SIGINT', () => { clearInterval(keep); process.exit(0); });
    process.once('SIGTERM', () => { clearInterval(keep); process.exit(0); });
  }
}
