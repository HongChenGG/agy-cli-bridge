import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findNodeExecutable, inspectWorkspaceDiff, killProcessTree, SUPPORTED_ENGINES, syncDshHeadlessConfig } from '../lib/adapters.mjs';
import { clampMcpWaitMs, createCliBridgeRunner } from '../lib/runner.mjs';
import { clearFinishedTasks, isProcessAlive, issueDashboardTicket, readPluginVersion, readState, resolveDataDir, writeSettings } from '../lib/store.mjs';
import { handleMonitorApiRequest, renderHtml } from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const MONITOR_SCRIPT = join(PLUGIN_ROOT, 'sidecars', 'monitor', 'main.mjs');
const WEB_LAUNCHER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs');
let CURRENT_MONITOR_MTIME_MS = 0;
try {
  CURRENT_MONITOR_MTIME_MS = Math.round(statSync(MONITOR_SCRIPT).mtimeMs);
} catch {}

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

function probeLocalPort(port, timeoutMs = 180) {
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

function openExternalBrowser(url) {
  if (!url || !/^https?:\/\/127\.0\.0\.1:\d+\//i.test(url)) return false;
  try {
    if (process.platform === 'win32') {
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref?.();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function quoteWinArg(arg) {
  return `"${String(arg).replace(/"/g, '\\"')}"`;
}

function spawnViaWmiWindows(cmdLine, cwd, env) {
  return new Promise(resolveWmi => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolveWmi(ok);
    };
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle', 'Hidden',
        '-Command',
        '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AGY_BG_CMD; CurrentDirectory = $env:AGY_BG_CWD }; if ($r.ReturnValue -ne 0) { exit 1 }'
      ], {
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...env,
          AGY_BG_CMD: cmdLine,
          AGY_BG_CWD: cwd
        }
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(false);
      }, 6000);
      timer.unref?.();
      child.once('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        finish(code === 0);
      });
    } catch {
      finish(false);
    }
  });
}

async function spawnDetachedDaemon(nodeBin, scriptArgs, { cwd = PLUGIN_ROOT, dataDir = resolveDataDir(), extraEnv = null } = {}) {
  const isNodeExe = /^node(?:\.exe)?$/i.test(nodeBin.split(/[\\/]/).pop() || '');
  const baseEnv = {
    ...process.env,
    ...(isNodeExe ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
    ...(extraEnv || {}),
    AGY_CLI_BRIDGE_DATA_DIR: dataDir
  };

  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const conhostExe = join(sysRoot, 'System32', 'conhost.exe');
    const useConhost = isNodeExe && existsSync(conhostExe);
    const cmdLine = useConhost
      ? `${quoteWinArg(conhostExe)} --headless ${quoteWinArg(nodeBin)} ${scriptArgs.map(quoteWinArg).join(' ')}`
      : `${quoteWinArg(nodeBin)} ${scriptArgs.map(quoteWinArg).join(' ')}`;

    const wmiOk = await spawnViaWmiWindows(cmdLine, cwd, baseEnv);
    if (wmiOk) return true;

    const spawnBin = useConhost ? conhostExe : nodeBin;
    const spawnArgs = useConhost ? ['--headless', nodeBin, ...scriptArgs] : scriptArgs;
    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: baseEnv
    });
    child.unref?.();
    return Boolean(child.pid);
  }

  const child = spawn(nodeBin, scriptArgs, {
    cwd,
    detached: true,
    stdio: 'ignore',
    env: baseEnv
  });
  child.unref?.();
  return Boolean(child.pid);
}

export function probeMonitorHealth(port, timeoutMs = 450) {
  return new Promise(resolveHealth => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (body.length < 2048) body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
          return;
        }
        try {
          const parsed = JSON.parse(body);
          resolveHealth({
            ok: Boolean(parsed?.ok),
            ticketAuth: Boolean(parsed?.ticketAuth),
            version: typeof parsed?.version === 'string' ? parsed.version.trim() : '',
            scriptMtimeMs: Number(parsed?.scriptMtimeMs || 0) || 0,
            activeTasks: Number(parsed?.activeTasks || 0) || 0
          });
        } catch {
          resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
        }
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
    });
    req.on('error', () => resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 }));
  });
}

export function isMonitorHealthCurrent(
  health,
  { expectedVersion = readPluginVersion(PLUGIN_ROOT), expectedMtimeMs = CURRENT_MONITOR_MTIME_MS } = {}
) {
  if (!health?.ok || !health?.ticketAuth) return false;
  if (expectedVersion && health.version !== expectedVersion) return false;
  if (expectedMtimeMs > 0 && health.scriptMtimeMs > 0 && Math.abs(health.scriptMtimeMs - expectedMtimeMs) > 1000) {
    return false;
  }
  return true;
}

export async function ensureStandaloneDashboardUrl(
  dataDir,
  { autoSpawn = false, startWebMcp = false, openBrowser = false, issueTicket = true } = {}
) {
  const port = Number(process.env.AGY_CLI_BRIDGE_PORT || 3890) || 3890;
  const proxyPort = Number(process.env.AGY_WEB_MCP_PORT || 3006) || 3006;
  let alive = await probeLocalPort(port);
  let proxyAlive = startWebMcp ? await probeLocalPort(proxyPort) : true;
  if (alive && (autoSpawn || openBrowser)) {
    const health = await probeMonitorHealth(port);
    if (!isMonitorHealthCurrent(health)) {
      const forcePreTicketRecycle = !health.ticketAuth;
      let hasActiveTasks = health.activeTasks > 0;
      if (!hasActiveTasks) {
        try {
          const st = readState(dataDir);
          hasActiveTasks = Array.isArray(st?.tasks)
            && st.tasks.some(t => t && (t.status === 'running' || t.status === 'retrying'));
        } catch {}
      }
      let webProxyActive = false;
      if (!forcePreTicketRecycle) {
        try {
          const wbFile = join(dataDir, 'web-bridge.json');
          if (existsSync(wbFile)) {
            const wb = JSON.parse(readFileSync(wbFile, 'utf8'));
            const pxPid = Number(wb?.proxyPid || wb?.pid || 0);
            if (pxPid > 0 && isProcessAlive(pxPid)) webProxyActive = true;
          }
        } catch {}
      }
      // Auto-recycle stale monitor daemon on upgrade (safely skipped while workers or Web MCP SSE proxy are active)
      if (forcePreTicketRecycle || (!hasActiveTasks && !webProxyActive)) {
        try {
          const candidatePids = new Set();
          for (const stateName of ['web-bridge.json', 'standalone-monitor.json']) {
            const sf = join(dataDir, stateName);
            if (!existsSync(sf)) continue;
            try {
              const prev = JSON.parse(readFileSync(sf, 'utf8'));
              for (const p of [Number(prev?.pid), Number(prev?.proxyPid), Number(prev?.launcherPid)]) {
                if (p > 0 && p !== process.pid && isProcessAlive(p)) candidatePids.add(p);
              }
            } catch {}
          }
          if (candidatePids.size === 0 && process.platform === 'win32') {
            const ps = spawnSync('powershell.exe', [
              '-NoProfile', '-NonInteractive', '-Command',
              `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine -match 'agy-cli-bridge') { $p.ProcessId } }`
            ], { encoding: 'utf8', timeout: 3500, windowsHide: true });
            const foundPid = Number(String(ps.stdout || '').trim());
            if (foundPid > 0 && foundPid !== process.pid) candidatePids.add(foundPid);
          }
          if (candidatePids.size > 0) {
            for (const p of candidatePids) killProcessTree(p);
            for (let i = 0; i < 18; i++) {
              await new Promise(r => setTimeout(r, 100));
              if (!(await probeLocalPort(port))) {
                alive = false;
                proxyAlive = startWebMcp ? await probeLocalPort(proxyPort) : true;
                break;
              }
            }
          }
        } catch {}
      }
    }
  }
  if ((autoSpawn || openBrowser) && (!alive || (startWebMcp && !proxyAlive))) {
    try {
      const nodeInfo = findNodeExecutable();
      if (startWebMcp && !proxyAlive) {
        await spawnDetachedDaemon(nodeInfo.command, [WEB_LAUNCHER_SCRIPT, '--use-saved'], { cwd: PLUGIN_ROOT, dataDir, extraEnv: nodeInfo.extraEnv });
      } else {
        await spawnDetachedDaemon(nodeInfo.command, [MONITOR_SCRIPT, '--port', String(port)], { cwd: PLUGIN_ROOT, dataDir, extraEnv: nodeInfo.extraEnv });
      }
      if (!alive) {
        for (let i = 0; i < 25; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (await probeLocalPort(port)) {
            alive = true;
            break;
          }
        }
      }
    } catch {}
  }
  if (!alive) return { alive: false, url: '', ticketUrl: '', opened: false };
  const baseUrl = `http://127.0.0.1:${port}/`;
  if (!issueTicket && !openBrowser) {
    return { alive: true, url: baseUrl, ticketUrl: '', opened: false };
  }
  const { ticket } = issueDashboardTicket(dataDir, { ttlMs: 90_000 });
  const ticketUrl = `${baseUrl}?ticket=${ticket}`;
  if (openBrowser) {
    const opened = openExternalBrowser(ticketUrl);
    return { alive, url: baseUrl, ticketUrl: opened ? '' : ticketUrl, opened };
  }
  return { alive, url: baseUrl, ticketUrl, opened: false };
}

export const SERVER_INFO = {
  name: 'agy-cli-bridge_bridge',
  version: readPluginVersion(PLUGIN_ROOT)
};

export const APP_RESOURCE_URI = 'ui://codepilot/app.html';

export const MCP_APP_TOOLS = [
  {
    name: 'codepilot_dashboard',
    title: '驭码',
    description: '打开驭码 (CodePilot) 可视化控制台（支持 VS Code 插件分栏/对话内嵌 MCP App 与 Antigravity 左侧栏全屏控制台，并自动确保独立网页控制台可用；若传入 openBrowser: true，还会直接在系统浏览器弹出全屏面板）。',
    inputSchema: {
      type: 'object',
      properties: {
        openBrowser: {
          type: 'boolean',
          description: 'Optional: also pop open the full-screen standalone dashboard (http://127.0.0.1:3890) in the system default browser.'
        }
      },
      additionalProperties: false
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '驭码控制台' },
          { type: 'global', title: '驭码' }
        ]
      }
    }
  },
  {
    name: 'codepilot_app_api',
    title: 'CodePilot App RPC',
    description: 'Internal RPC bridge for the CodePilot MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        body: { type: 'object' }
      },
      required: ['route'],
      additionalProperties: false
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  }
];

export const TOOLS = [
  {
    name: 'cli_list_engines',
    description: 'Detect locally installed native coding-agent CLIs (dsh / pi / codex / claude / opencode / gemini / acp), report versions, active model routes, DSH headless config readiness, cumulative today/allTime token & cost stats, and active/recent CLI worker tasks. Active tasks carry stillRunning: true and can be awaited with cli_worker_run({ taskId, waitOnly: true }).',
    inputSchema: {
      type: 'object',
      properties: {
        forceProbe: {
          type: 'boolean',
          description: 'Bypass the 30s binary detection cache and re-probe PATH.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cli_worker_run',
    description: 'Delegate a local coding, debugging, refactoring, review, or testing task to a native coding-agent CLI (defaults to DeepSeek Harness `dsh`; also supports `pi`, `codex`, `claude`, `opencode`, `gemini`, and universal `acp` for Kimi/Qwen/CodeBuddy/MiniMax/custom ACP agents). Supports background decoupled execution (waitMs/async/waitOnly), native session resume via sessionId, read-only cross-model review (`preset: "review"`), and live progress telemetry in the 驭码 (CodePilot) side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          enum: [...SUPPORTED_ENGINES],
          description: 'Target local CLI engine: dsh (DeepSeek Harness, default), pi, codex, claude, opencode, gemini, or acp (Universal ACP). Omit to use tier or configured defaultEngine.'
        },
        tier: {
          type: 'string',
          enum: ['fast', 'heavy'],
          description: 'Optional smart-routing slot when engine is omitted: "fast" (simple/boilerplate/CRUD/unit-tests/lint-fixes -> fastEngine) or "heavy" (multi-file feature/refactor/test-fix loop -> heavyEngine).'
        },
        preset: {
          type: 'string',
          enum: ['', 'default', 'review'],
          description: 'Optional task preset: "review" forces read-only permission, attaches current workspace diff (including untracked files), and applies structured high/medium/low code-review rubric.'
        },
        prompt: {
          type: 'string',
          description: 'Clear engineering task instructions for the CLI worker. Required unless waitOnly is true or preset is "review".'
        },
        cwd: {
          type: 'string',
          description: 'Absolute project workspace directory. Always pass on launch or resume.'
        },
        role: {
          type: 'string',
          description: 'Short 2-8 word task title shown in the 驭码 (CodePilot) monitor panel.'
        },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'full-access'],
          description: 'Permission mode (defaults to configured defaultPermission, initially workspace-write).'
        },
        allowReadOnlyDowngrade: {
          type: 'boolean',
          description: 'Optional: when true, explicitly allow engines without hard OS/CLI read-only enforcement to run with prompt-level + post-run workspace snapshot guardrails instead of rejecting.'
        },
        model: {
          type: 'string',
          description: 'Optional model override for ANY engine (including dsh via --patch, e.g. "wb::cn:glm-5.3" or "cn:glm-5.3", plus pi/codex/claude/opencode/gemini). Omit to use the user-configured per-engine model in 驭码.'
        },
        reasoningEffort: {
          type: 'string',
          enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional reasoning effort override for DSH (automatically clamped/mapped to model-supported levels).'
        },
        sessionId: {
          type: 'string',
          description: 'Native CLI session ID from a previous run to resume that conversation with full history.'
        },
        taskId: {
          type: 'string',
          description: 'Existing taskId (or sessionId) to wait on when waitOnly is true.'
        },
        waitOnly: {
          type: 'boolean',
          description: 'When true with taskId (or sessionId), wait for an already-running background task or fetch its final result without starting a new run.'
        },
        waitMs: {
          type: 'integer',
          description: 'Per-call wait time in milliseconds (default 150000 in IDE stdio MCP / 20000 in Web MCP mode; IDE MCP calls are capped at 165000 to stay below the 180s client tool-call deadline). Use 0 for immediate async launch or status check.'
        },
        async: {
          type: 'boolean',
          description: 'When true, launch immediately in the background (waitMs: 0) for parallel fan-out.'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Total background worker execution ceiling in milliseconds (default follows settings.defaultTimeoutMs, initially 3600000 = 60 min; max 14400000 = 4 hours).'
        },
        parentConversationId: {
          type: 'string',
          description: 'Optional owning Antigravity conversation ID.'
        },
        idempotencyKey: {
          type: 'string',
          description: 'Optional client-supplied idempotency key (up to 128 chars) to deduplicate retried in-flight worker requests.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cli_worker_stop',
    description: 'Stop a running CLI worker process cleanly by taskId or sessionId.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Task ID or native session ID to terminate.'
        }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'cli_sync_dsh_config',
    description: 'Sync provider routes and default model from ~/.dsh/profiles/desktop (or web) into ~/.dsh/profiles/headless/cordis.patch.yml without exposing secret keys, or update 驭码 settings (defaultEngine, routingMode, fastEngine, heavyEngine, engineModels, dshReasoningEffort).',
    inputSchema: {
      type: 'object',
      properties: {
        defaultEngine: {
          type: 'string',
          enum: [...SUPPORTED_ENGINES],
          description: 'Optional: persist the preferred default CLI engine.'
        },
        routingMode: {
          type: 'string',
          enum: ['smart', 'delegate', 'manual'],
          description: 'Optional: collaboration routing mode ("smart" = Orchestrator triage, "delegate" = delegate all coding, "manual" = only when asked).'
        },
        autoEscalate: {
          type: 'boolean',
          description: 'Optional: enable/disable Orchestrator automatic hand-back ([ESCALATE_TO_MAIN]) when local CLI hits a blocker.'
        },
        fastEngine: {
          type: 'string',
          enum: ['', ...SUPPORTED_ENGINES],
          description: 'Optional: engine assigned to tier="fast" in smart mode ("" follows defaultEngine).'
        },
        fastModel: {
          type: 'string',
          description: 'Optional: custom model override for tier="fast" ("" follows the slot engine default).'
        },
        heavyEngine: {
          type: 'string',
          enum: ['', ...SUPPORTED_ENGINES],
          description: 'Optional: engine assigned to tier="heavy" in smart mode ("" follows defaultEngine).'
        },
        heavyModel: {
          type: 'string',
          description: 'Optional: custom model override for tier="heavy" ("" follows the slot engine default).'
        },
        engineModels: {
          type: 'object',
          description: 'Optional: per-engine default model map, e.g. { "dsh": "wb::cn:glm-5.3", "codex": "gpt-5.6-sol" }. Empty string resets an engine to native default.'
        },
        dshReasoningEffort: {
          type: 'string',
          enum: ['', 'off', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional: default reasoning effort for DSH ("" follows profile config; automatically clamped to model-supported levels).'
        },
        defaultTimeoutMs: {
          type: 'integer',
          description: 'Optional: default worker execution timeout ceiling in ms (default 3600000 = 60 min; max 14400000 = 4 hours).'
        },
        clearHistory: {
          type: 'boolean',
          description: 'Optional: clear finished task history from the monitor panel.'
        },
        syncDsh: {
          type: 'boolean',
          description: 'Optional: force syncing ~/.dsh/profiles/desktop (or web) into headless even when combined with settings updates. Defaults to true when no other option is specified.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cli_workspace_diff',
    description: 'Fast read-only Git review tool returning branch, git status --short, diff --stat, unified git diff, and direct child subRepos status for reviewing CLI worker changes (ideal for Web AI / main-model final diff acceptance without extra LLM turns).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the Git workspace directory.'
        },
        file: {
          type: 'string',
          description: 'Optional relative file path to scope the diff to a single file.'
        },
        maxChars: {
          type: 'integer',
          description: 'Optional maximum diff characters to return (default 24000, max 48000).'
        }
      },
      required: ['cwd'],
      additionalProperties: false
    }
  }
];

const MAX_MCP_FINAL_TEXT = 48_000;
const MAX_LIST_PREVIEW_TEXT = 280;
const MAX_MCP_RECENT_TASKS = 8;

function sendJson(obj, useContentLength = false) {
  try {
    const body = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(body, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${body}`);
    } else {
      process.stdout.write(body + '\n');
    }
  } catch {}
}

/**
 * Shape a single task response for the LLM context window:
 * - Full `timeline` stays on disk (`state.json`) for the visual Sidecar UI.
 * - Completed MCP tool results omit bulky intermediate `timeline`/`stderrTail` to save ~3k-5k main-model tokens per call.
 * - Running/failed/stopped results retain the latest 10 timeline events for progress/error inspection.
 */
function stripAnsi(str) {
  return typeof str === 'string' ? str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '') : '';
}

function compactTaskForMcp(task, { isList = false } = {}) {
  if (!task || typeof task !== 'object') return task;
  const maxFinal = isList ? MAX_LIST_PREVIEW_TEXT : MAX_MCP_FINAL_TEXT;
  const rawFinal = stripAnsi(typeof task.finalText === 'string' ? task.finalText : '');
  const finalText = rawFinal.length > maxFinal
    ? `${rawFinal.slice(0, maxFinal)}${isList ? '…' : `\n\n...[MCP 返回已截断，完整输出共 ${rawFinal.length} 字符]`}`
    : rawFinal;

  if (isList) {
    return {
      id: task.id,
      sessionId: task.sessionId || '',
      engine: task.engine,
      model: task.model,
      role: task.role,
      status: task.status,
      stillRunning: Boolean(task.stillRunning),
      ...(task.timedOut ? { timedOut: true } : {}),
      ...(task.escalated ? { escalated: true } : {}),
      ...(task.needsInput ? { needsInput: true } : {}),
      step: task.step || 0,
      durationMs: task.durationMs || 0,
      usage: task.usage,
      touchedFiles: task.touchedFiles || [],
      ...(Array.isArray(task.guardrailWarnings) && task.guardrailWarnings.length ? { guardrailWarnings: task.guardrailWarnings } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(finalText ? { finalPreview: finalText } : {})
    };
  }

  const out = { ...task, finalText };
  if (rawFinal.length > maxFinal) out.finalTextTruncated = true;
  if (task.status === 'completed') {
    delete out.timeline;
    delete out.stderrTail;
  } else if (Array.isArray(task.timeline) && task.timeline.length > 10) {
    out.timeline = task.timeline.slice(-10);
  }
  return out;
}

function sanitizeMcpPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (Array.isArray(payload.activeTasks) || Array.isArray(payload.recentTasks)) {
    let compactEngines = payload.engines;
    if (payload.engines && typeof payload.engines === 'object') {
      compactEngines = {};
      for (const [id, eng] of Object.entries(payload.engines)) {
        if (!eng || typeof eng !== 'object') continue;
        const { availableModels, ...rest } = eng;
        compactEngines[id] = {
          ...rest,
          availableModelsCount: Array.isArray(availableModels) ? availableModels.length : 0,
          ...(Array.isArray(availableModels) && availableModels.length > 0
            ? { sampleModels: availableModels.slice(0, 6).map(m => m.value) }
            : {})
        };
      }
    }
    return {
      ...payload,
      ...(compactEngines ? { engines: compactEngines } : {}),
      ...(Array.isArray(payload.activeTasks)
        ? { activeTasks: payload.activeTasks.map(t => compactTaskForMcp(t, { isList: true })) }
        : {}),
      ...(Array.isArray(payload.recentTasks)
        ? { recentTasks: payload.recentTasks.slice(0, MAX_MCP_RECENT_TASKS).map(t => compactTaskForMcp(t, { isList: true })) }
        : {})
    };
  }
  if (typeof payload.id === 'string' && typeof payload.status === 'string') {
    return compactTaskForMcp(payload, { isList: false });
  }
  return payload;
}

function makeToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitizeMcpPayload(payload), null, 2) }],
    isError: Boolean(isError)
  };
}

export function createBridgeMcpServer({ dataDir = resolveDataDir(), send = obj => sendJson(obj, false) } = {}) {
  const runner = createCliBridgeRunner({ dataDir });

  async function handleToolCall(name, args = {}) {
    if (name === 'cli_list_engines') {
      const res = runner.listStatus({ forceProbe: Boolean(args.forceProbe) });
      return makeToolResult(res, false);
    }
    if (name === 'cli_worker_run') {
      const safeWaitMs = clampMcpWaitMs(args.waitMs);
      if (args.waitOnly) {
        const key = args.taskId || args.sessionId;
        const res = await runner.waitForTask(key, safeWaitMs);
        return makeToolResult(res, !res.ok);
      }
      const res = await runner.runTask({ ...args, waitMs: safeWaitMs });
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_worker_stop') {
      const res = runner.stopTask(args.taskId);
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_sync_dsh_config') {
      const out = { ok: true };
      const settingsPatch = {};
      for (const k of ['defaultEngine', 'defaultTimeoutMs', 'routingMode', 'autoEscalate', 'fastEngine', 'fastModel', 'heavyEngine', 'heavyModel', 'engineModels', 'dshReasoningEffort']) {
        if (args[k] !== undefined) settingsPatch[k] = args[k];
      }
      const hasSettingsPatch = Object.keys(settingsPatch).length > 0;
      if (hasSettingsPatch) {
        out.settings = writeSettings(settingsPatch, dataDir);
      }
      if (args.clearHistory) {
        out.remainingRunning = clearFinishedTasks(dataDir);
      }
      const shouldSyncDsh = args.syncDsh === true || (args.syncDsh !== false && !hasSettingsPatch && !args.clearHistory);
      if (shouldSyncDsh) {
        out.dshSync = syncDshHeadlessConfig();
        if (!out.dshSync.ok) {
          out.ok = false;
        }
      }
      return makeToolResult(out, !out.ok);
    }
    if (name === 'cli_workspace_diff') {
      const res = inspectWorkspaceDiff({
        cwd: args.cwd,
        file: args.file,
        maxChars: args.maxChars
      });
      return makeToolResult(res, !res.ok);
    }
    if (name === 'codepilot_dashboard') {
      const snap = await handleMonitorApiRequest({
        route: '/api/status',
        body: {},
        runner,
        dataDir
      });
      const isDefaultDataDir = dataDir === resolveDataDir('');
      const standalone = await ensureStandaloneDashboardUrl(dataDir, {
        autoSpawn: isDefaultDataDir,
        startWebMcp: isDefaultDataDir,
        openBrowser: Boolean(args?.openBrowser)
      });
      let linkNote = '';
      if (standalone.opened && standalone.url) {
        linkNote = `（已在系统浏览器自动弹出独立控制台：[驭码独立控制台](${standalone.url})）`;
      } else if (!standalone.opened && standalone.ticketUrl) {
        linkNote = `（也可在浏览器全屏打开：[驭码独立控制台（90秒一次性登录链接）](${standalone.ticketUrl})）`;
      } else if (standalone.url) {
        linkNote = `（也可在浏览器全屏打开：[驭码独立控制台](${standalone.url})）`;
      }
      return {
        content: [{ type: 'text', text: `驭码 CodePilot 控制台已打开${linkNote}。请直接把上述 http://127.0.0.1 独立控制台链接一并贴给用户方便点击（切勿输出在 VS Code 插件中不可点击的 sidecar:// 链接）。` }],
        structuredContent: snap.data,
        isError: false
      };
    }
    if (name === 'codepilot_app_api') {
      const apiRes = await handleMonitorApiRequest({
        route: args?.route || '/api/status',
        body: args?.body && typeof args.body === 'object' ? args.body : {},
        runner,
        dataDir
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ status: apiRes.status, ok: apiRes.data?.ok !== false }) }],
        structuredContent: apiRes,
        isError: false
      };
    }
    return makeToolResult({ ok: false, error: `Unknown tool: ${name}` }, true);
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = Object.hasOwn(msg, 'id');
    const id = msg.id;
    const method = msg.method;

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'initialize') {
      const clientProto = typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion.trim()
        ? msg.params.protocolVersion.trim()
        : '2024-11-05';
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {}, resources: {} },
            serverInfo: SERVER_INFO
          }
        });
      }
      return;
    }

    if (method === 'ping') {
      if (hasId) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const isWebMode = process.env.AGY_WEB_MCP_MODE === '1';
      const WEB_COMPACT_DESC = {
        cli_list_engines: '查询本地 CLI 引擎状态、协作策略与运行中任务。',
        cli_worker_run: '派发或等待本地 CLI 编码/测试任务（同一需求固定同一 engine 并复用 sessionId；stillRunning: true 时用 { taskId, waitOnly: true } 等待；needsInput: true 时带原 sessionId 回复澄清问题续跑；escalated: true 时由你亲自接管）。',
        cli_worker_stop: '按 taskId 中止本地 CLI 任务。',
        cli_sync_dsh_config: '同步 DSH 配置或更新驭码引擎/模型设置。',
        cli_workspace_diff: '查看工作区 git diff 或最近修改文件以验收代码。'
      };
      const listedTools = isWebMode
        ? TOOLS.map(t => ({ ...t, description: WEB_COMPACT_DESC[t.name] || t.description }))
        : [...TOOLS, ...MCP_APP_TOOLS];
      if (hasId) send({ jsonrpc: '2.0', id, result: { tools: listedTools } });
      return;
    }

    if (method === 'resources/list') {
      const isWebMode = process.env.AGY_WEB_MCP_MODE === '1';
      const resources = isWebMode
        ? []
        : [
            {
              uri: APP_RESOURCE_URI,
              name: '驭码 CodePilot',
              description: '驭码 CodePilot 全屏控制台（本地 CLI 任务监控、全量模型选择、工作区挂载与 Token 缓存统计看板）',
              mimeType: 'text/html;profile=mcp-app',
              _meta: {
                ui: {
                  prefersBorder: false
                }
              }
            }
          ];
      if (hasId) send({ jsonrpc: '2.0', id, result: { resources } });
      return;
    }

    if (method === 'resources/read') {
      const reqUri = String(msg.params?.uri || '').trim();
      if (reqUri !== APP_RESOURCE_URI) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Resource not found: ${reqUri}` }
          });
        }
        return;
      }
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: renderHtml({ mcpApp: true }),
                _meta: {
                  ui: {
                    prefersBorder: false
                  }
                }
              }
            ]
          }
        });
      }
      return;
    }

    if (method === 'prompts/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
        if (hasId) send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id,
            result: makeToolResult({ ok: false, error: err?.message || String(err) }, true)
          });
        }
      }
      return;
    }

    if (hasId) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  }

  return {
    dispatchMessage,
    handleToolCall,
    shutdown: () => runner.shutdown()
  };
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

/**
 * Dual-framing stdio stream parser supporting BOTH:
 *   1. Newline-delimited JSON (MCP 2025+ standard)
 *   2. LSP-style `Content-Length: <bytes>\r\n\r\n<payload>` framing (older Claude Desktop / Cursor / MCP Inspector)
 */
export function createStdioFrameParser(onMessage, onError) {
  let rawBuf = Buffer.alloc(0);
  let detectedContentLengthMode = false;
  const MAX_FRAME_BYTES = 16 * 1024 * 1024;

  function feed(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuf = rawBuf.length === 0 ? incoming : Buffer.concat([rawBuf, incoming]);
    if (rawBuf.length > MAX_FRAME_BYTES) {
      rawBuf = Buffer.alloc(0);
      onError?.(detectedContentLengthMode);
      return;
    }

    while (rawBuf.length > 0) {
      // Skip leading whitespace / blank CR-LF between frames
      let start = 0;
      while (start < rawBuf.length && (rawBuf[start] === 0x20 || rawBuf[start] === 0x09 || rawBuf[start] === 0x0d || rawBuf[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        rawBuf = rawBuf.subarray(start);
        if (rawBuf.length === 0) break;
      }

      // Check for Content-Length header
      const headPreview = rawBuf.subarray(0, Math.min(rawBuf.length, 64)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        detectedContentLengthMode = true;
        let sepIdx = rawBuf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx < 0) {
          sepIdx = rawBuf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx < 0) break; // Wait for full header

        const headerStr = rawBuf.subarray(0, sepIdx).toString('ascii');
        const m = headerStr.match(/content-length\s*:\s*(\d+)/i);
        if (!m) {
          rawBuf = rawBuf.subarray(sepIdx + sepLen);
          onError?.(true);
          continue;
        }
        const bodyLen = Number(m[1]);
        const bodyStart = sepIdx + sepLen;
        if (rawBuf.length < bodyStart + bodyLen) break; // Wait for full body

        const jsonText = rawBuf.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + bodyLen);
        onMessage(jsonText, true);
        continue;
      }

      // Otherwise newline-delimited JSON
      const nlIdx = rawBuf.indexOf(0x0a); // '\n'
      if (nlIdx < 0) break;
      const lineText = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (lineText) {
        onMessage(lineText, detectedContentLengthMode);
      }
    }
  }

  function flush() {
    if (rawBuf.length > 0) {
      const rem = rawBuf.toString('utf8').trim();
      rawBuf = Buffer.alloc(0);
      if (rem && rem.startsWith('{')) {
        onMessage(rem, detectedContentLengthMode);
      }
    }
  }

  return { feed, flush };
}

if (isMainModule()) {
  let useContentLengthReply = false;
  const reply = obj => sendJson(obj, useContentLengthReply);
  const server = createBridgeMcpServer({ dataDir: resolveDataDir(), send: reply });
  const inFlight = new Set();
  let closing = false;

  const handleFrame = (jsonText, isContentLength) => {
    useContentLengthReply = Boolean(isContentLength);
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const p = server.dispatchMessage(parsed).catch(err => {
      if (Object.hasOwn(parsed, 'id')) {
        reply({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message || 'Internal error' } });
      }
    }).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  const parser = createStdioFrameParser(handleFrame, isCl => {
    sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, isCl);
  });

  process.stdout.on('error', () => {});
  process.stdin.on('data', chunk => {
    if (closing) return;
    parser.feed(chunk);
  });

  const gracefulExit = async () => {
    if (closing) return;
    closing = true;
    parser.flush();
    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise(res => setTimeout(res, 3000))
      ]);
    }
    server.shutdown();
    process.exit(0);
  };

  const immediateClose = () => {
    server.shutdown();
    process.exit(0);
  };

  process.stdin.on('end', () => { void gracefulExit(); });
  process.once('SIGINT', immediateClose);
  process.once('SIGTERM', immediateClose);

  const bootstrapParentPid = Number(process.env.AGY_BOOTSTRAP_PARENT_PID || 0);
  if (bootstrapParentPid > 0 && bootstrapParentPid !== process.pid) {
    setInterval(() => {
      if (!isProcessAlive(bootstrapParentPid)) {
        immediateClose();
      }
    }, 2500).unref?.();
  }

  if (process.env.AGY_WEB_MCP_MODE !== '1' && process.env.AGY_NO_AUTO_DAEMON !== '1') {
    const autoDaemonTimer = setTimeout(() => {
      void ensureStandaloneDashboardUrl(resolveDataDir(), {
        autoSpawn: true,
        startWebMcp: true,
        openBrowser: false,
        issueTicket: false
      }).catch(() => {});
    }, 250);
    autoDaemonTimer.unref?.();
  }
}
