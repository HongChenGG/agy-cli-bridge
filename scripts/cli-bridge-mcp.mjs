import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectWorkspaceDiff, SUPPORTED_ENGINES, syncDshHeadlessConfig } from '../lib/adapters.mjs';
import { createCliBridgeRunner, DEFAULT_WAIT_MS } from '../lib/runner.mjs';
import { clearFinishedTasks, resolveDataDir, writeSettings } from '../lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '1.0.0';
}

export const SERVER_INFO = {
  name: 'agy-cli-bridge_bridge',
  version: readPluginVersion()
};

export const TOOLS = [
  {
    name: 'cli_list_engines',
    description: 'Detect locally installed native coding-agent CLIs (dsh / pi / codex / claude / opencode / gemini), report versions, active model routes, DSH headless config readiness, cumulative today/allTime token & cost stats, and active/recent CLI worker tasks. Active tasks carry stillRunning: true and can be awaited with cli_worker_run({ taskId, waitOnly: true }).',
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
    description: 'Delegate a local coding, debugging, refactoring, or testing task to a native coding-agent CLI (defaults to DeepSeek Harness `dsh` in full-power headless JSON mode; also supports `pi`, `codex`, `claude`, `opencode`, and `gemini`). Supports background decoupled execution (waitMs/async/waitOnly), native session resume via sessionId, and live progress telemetry in the CLI 引擎桥 side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          enum: [...SUPPORTED_ENGINES],
          description: 'Target local CLI engine: dsh (DeepSeek Harness, default), pi (Pi Coding Agent), codex, claude, opencode, or gemini. Omit to use configured defaultEngine.'
        },
        prompt: {
          type: 'string',
          description: 'Clear engineering task instructions for the CLI worker. Required unless waitOnly is true.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute project workspace directory. Always pass on launch or resume.'
        },
        role: {
          type: 'string',
          description: 'Short 2-8 word task title shown in the CLI 引擎桥 monitor panel.'
        },
        permission: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'full-access'],
          description: 'Permission mode (defaults to workspace-write).'
        },
        model: {
          type: 'string',
          description: 'Optional model override for engines that support CLI model flags (pi/codex/claude/opencode/gemini).'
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
          description: 'Per-call wait time in milliseconds (default 120000, max 150000). Use 0 for immediate async launch or status check.'
        },
        async: {
          type: 'boolean',
          description: 'When true, launch immediately in the background (waitMs: 0) for parallel fan-out.'
        },
        timeoutMs: {
          type: 'integer',
          description: 'Total background worker execution ceiling in milliseconds (default 1800000 = 30 min, max 3600000).'
        },
        parentConversationId: {
          type: 'string',
          description: 'Optional owning Antigravity conversation ID.'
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
    description: 'Sync provider routes and default model from ~/.dsh/profiles/desktop (or web) into ~/.dsh/profiles/headless/cordis.patch.yml without exposing any secret keys, and optionally set the default engine.',
    inputSchema: {
      type: 'object',
      properties: {
        defaultEngine: {
          type: 'string',
          enum: [...SUPPORTED_ENGINES],
          description: 'Optional: also persist the preferred default CLI engine.'
        },
        clearHistory: {
          type: 'boolean',
          description: 'Optional: clear finished task history from the monitor panel.'
        },
        syncDsh: {
          type: 'boolean',
          description: 'Optional: force syncing ~/.dsh/profiles/desktop (or web) into headless even when combined with defaultEngine/clearHistory. Defaults to true when no other option is specified.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'cli_workspace_diff',
    description: 'Fast read-only Git review tool returning branch, git status --short, diff --stat, and unified git diff for reviewing CLI worker changes (ideal for Web AI / main-model final diff acceptance without extra LLM turns).',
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

function sendJson(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch {}
}

/**
 * Shape a single task response for the LLM context window:
 * - Full `timeline` stays on disk (`state.json`) for the visual Sidecar UI.
 * - Completed MCP tool results omit bulky intermediate `timeline`/`stderrTail` to save ~3k-5k main-model tokens per call.
 * - Running/failed/stopped results retain the latest 10 timeline events for progress/error inspection.
 */
function compactTaskForMcp(task, { isList = false } = {}) {
  if (!task || typeof task !== 'object') return task;
  const maxFinal = isList ? MAX_LIST_PREVIEW_TEXT : MAX_MCP_FINAL_TEXT;
  const rawFinal = typeof task.finalText === 'string' ? task.finalText : '';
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
      step: task.step || 0,
      durationMs: task.durationMs || 0,
      usage: task.usage,
      touchedFiles: task.touchedFiles || [],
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
    return {
      ...payload,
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

export function createBridgeMcpServer({ dataDir = resolveDataDir() } = {}) {
  const runner = createCliBridgeRunner({ dataDir });

  async function handleToolCall(name, args = {}) {
    if (name === 'cli_list_engines') {
      const res = runner.listStatus({ forceProbe: Boolean(args.forceProbe) });
      return makeToolResult(res, false);
    }
    if (name === 'cli_worker_run') {
      if (args.waitOnly) {
        const key = args.taskId || args.sessionId;
        const res = await runner.waitForTask(key, args.waitMs ?? DEFAULT_WAIT_MS);
        return makeToolResult(res, !res.ok);
      }
      const res = await runner.runTask(args);
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_worker_stop') {
      const res = runner.stopTask(args.taskId);
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_sync_dsh_config') {
      const out = { ok: true };
      if (args.defaultEngine) {
        out.settings = writeSettings({ defaultEngine: args.defaultEngine }, dataDir);
      }
      if (args.clearHistory) {
        out.remainingRunning = clearFinishedTasks(dataDir);
      }
      const shouldSyncDsh = args.syncDsh === true || (args.syncDsh !== false && !args.defaultEngine && !args.clearHistory);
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
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO
          }
        });
      }
      return;
    }

    if (method === 'ping') {
      if (hasId) sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (hasId) sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'resources/list') {
      if (hasId) sendJson({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      if (hasId) sendJson({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
        if (hasId) sendJson({ jsonrpc: '2.0', id, result });
      } catch (err) {
        if (hasId) {
          sendJson({
            jsonrpc: '2.0',
            id,
            result: makeToolResult({ ok: false, error: err?.message || String(err) }, true)
          });
        }
      }
      return;
    }

    if (hasId) {
      sendJson({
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

if (isMainModule()) {
  const server = createBridgeMcpServer({ dataDir: resolveDataDir() });
  const inFlight = new Set();
  let buffer = '';
  let closing = false;

  const handleRawLine = raw => {
    const line = raw.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const p = server.dispatchMessage(parsed).catch(err => {
      if (Object.hasOwn(parsed, 'id')) {
        sendJson({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message || 'Internal error' } });
      }
    }).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  process.stdout.on('error', () => {});
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (closing) return;
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const raw of lines) handleRawLine(raw);
  });

  const gracefulExit = async () => {
    if (closing) return;
    closing = true;
    if (buffer.trim()) {
      handleRawLine(buffer);
      buffer = '';
    }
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
}
