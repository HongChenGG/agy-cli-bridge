import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSpawnSpec,
  extractFilesFromTool,
  killProcessTree,
  pushTimeline,
  shortPreview,
  updateUsage
} from './adapters.mjs';

const MAX_STDOUT_LINE_CHARS = 8 * 1024 * 1024;
const READ_ONLY_DENY_RE = /\b(edit|write|patch|create|delete|remove|rename|move|execute|bash|shell|terminal|command|run)\b/i;
const READ_ONLY_SAFE_RE = /\b(read|search|glob|grep|find|list|fetch|think|view|inspect)\b/i;
const EXEC_KIND_RE = /\b(execute|bash|shell|terminal|command|run)\b/i;
const NON_FILE_URI_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function formatAcpError(err) {
  if (!err || typeof err !== 'object') return String(err || 'Unknown ACP error');
  const parts = [];
  const msg = String(err.message || '').trim();
  if (msg) parts.push(msg);
  if (typeof err.data === 'string' && err.data.trim() && !msg.includes(err.data.trim())) {
    parts.push(err.data.trim());
  } else if (err.data && typeof err.data === 'object') {
    const detail = err.data.details || err.data.detail || err.data.reason || err.data.message;
    if (typeof detail === 'string' && detail.trim() && !msg.includes(detail.trim())) {
      parts.push(detail.trim());
    }
  }
  return parts.join('; ') || JSON.stringify(err);
}

function flattenConfigChoices(option) {
  const flat = [];
  for (const item of (Array.isArray(option?.options) ? option.options : [])) {
    if (Array.isArray(item?.options)) flat.push(...item.options);
    else if (item) flat.push(item);
  }
  return flat;
}

function pickConfigChoice(choices, target) {
  const raw = String(target || '').trim();
  const low = raw.toLowerCase();
  const byExact = choices.filter(c => c && (c.value === raw || c.name === raw));
  if (byExact.length === 1) return byExact[0];
  const byCase = choices.filter(c => c && (String(c.value || '').toLowerCase() === low || String(c.name || '').toLowerCase() === low));
  if (byCase.length === 1) return byCase[0];
  const bySub = choices.filter(c => c && String(c.value || '').toLowerCase().includes(low));
  if (bySub.length === 1) return bySub[0];
  return null;
}

export function isPermissionAllowedInReadOnly(toolCall = {}) {
  const kind = String(toolCall.kind || '').trim();
  const title = String(toolCall.title || '').trim();
  if (READ_ONLY_SAFE_RE.test(kind) && !READ_ONLY_DENY_RE.test(kind)) return true;
  if (READ_ONLY_DENY_RE.test(kind) || READ_ONLY_DENY_RE.test(title)) return false;
  return READ_ONLY_SAFE_RE.test(title);
}

function normalizeCandidateFsPath(rawPath) {
  let s = String(rawPath ?? '').trim().replace(/^["']|["']$/g, '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    try {
      return fileURLToPath(s);
    } catch {
      const fallback = s.replace(/^file:\/\/\/?/i, process.platform === 'win32' ? '' : '/');
      try { return decodeURIComponent(fallback); } catch { return fallback; }
    }
  }
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return join(homedir(), s.slice(2));
  }
  return s;
}

const nativeRealpath = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

function resolveRealOrLexical(targetPath) {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try { return nativeRealpath(abs); } catch { return abs; }
  }
  const tail = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(basename(cur));
    cur = parent;
    if (existsSync(cur)) {
      try {
        return join(nativeRealpath(cur), ...tail);
      } catch {
        return abs;
      }
    }
  }
}

export function isWithinWorkspace(candidatePath, baseDir) {
  const cleanBase = normalizeCandidateFsPath(baseDir);
  const cleanCandidate = normalizeCandidateFsPath(candidatePath);
  if (!cleanBase || !cleanCandidate) return false;
  const realBase = resolveRealOrLexical(cleanBase);
  const realTarget = resolveRealOrLexical(resolve(realBase, cleanCandidate));
  const normBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
  const normAbs = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normBase, normAbs);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

function parseMaybeJsonObject(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try { return JSON.parse(trimmed); } catch { return null; }
    }
  }
  return null;
}

function inspectShellCommandWorkspaceBounds(cmdText, baseDir) {
  const raw = String(cmdText || '').trim();
  if (!raw) return { allowed: true, reason: '' };

  let simCwd = resolveRealOrLexical(normalizeCandidateFsPath(baseDir));
  const segments = raw.split(/\s*(?:&&|\|\||;|\r?\n|\|)\s*/);
  const mutatingCmdRe = /^(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|tee|touch|mkdir|Remove-Item|Copy-Item|Move-Item|Out-File|Set-Content|Add-Content)\b/i;

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;

    // 1. Check directory changes (`cd`, `pushd`, `Set-Location`)
    if (/^(?:cd|pushd|Set-Location|sl)\s*$/i.test(trimmed)) {
      if (!isWithinWorkspace(homedir(), baseDir)) {
        return { allowed: false, reason: 'Shell 切换至主目录越出当前工作区' };
      }
      simCwd = homedir();
      continue;
    }
    const cdMatch = trimmed.match(/^(?:cd|pushd|Set-Location|sl)\s+(?:\/d\s+)?("[^"]+"|'[^']+'|[^\s]+)/i);
    if (cdMatch?.[1]) {
      const rawTarget = cdMatch[1].replace(/^["']|["']$/g, '').trim();
      if (rawTarget && rawTarget !== '-' && !rawTarget.includes('$') && !/%[^%]+%/.test(rawTarget)) {
        const nextDir = resolve(simCwd, normalizeCandidateFsPath(rawTarget));
        if (!isWithinWorkspace(nextDir, baseDir)) {
          return { allowed: false, reason: `目标路径越出当前工作区: ${rawTarget}` };
        }
        simCwd = nextDir;
      }
    }

    // 2. Check output redirections (`> path`, `>> path`)
    for (const redir of trimmed.matchAll(/(?:^|[^0-9&])[12]?>{1,2}\s*("[^"]+"|'[^']+'|[^\s;|&><]+)/g)) {
      const target = String(redir[1] || '').replace(/^["']|["']$/g, '').trim();
      if (!target || target.startsWith('&') || /^(?:\/dev\/null|nul)$/i.test(target)) continue;
      if (target.includes('$') || /%[^%]+%/.test(target)) continue;
      const resolvedRedir = resolve(simCwd, normalizeCandidateFsPath(target));
      if (!isWithinWorkspace(resolvedRedir, baseDir)) {
        return { allowed: false, reason: `目标路径越出当前工作区: ${target}` };
      }
    }

    // 3. Check explicit path arguments on destructive/mutating shell commands
    if (mutatingCmdRe.test(trimmed)) {
      const tokens = trimmed.match(/"[^"]+"|'[^']+'|\S+/g) || [];
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i].replace(/^["']|["']$/g, '').trim();
        if (!tok || tok.startsWith('-')) continue;
        if (process.platform === 'win32' && /^\/[a-z?]$/i.test(tok)) continue;
        if (/^(?:\/dev\/null|nul)$/i.test(tok) || tok.includes('$') || /%[^%]+%/.test(tok)) continue;
        if (/^(?:\.\.(?:[\\/]|$)|~(?:[\\/]|$)|\/|[a-zA-Z]:[\\/]|\\\\)/.test(tok)) {
          const resolvedTok = resolve(simCwd, normalizeCandidateFsPath(tok));
          if (!isWithinWorkspace(resolvedTok, baseDir)) {
            return { allowed: false, reason: `目标路径越出当前工作区: ${tok}` };
          }
        }
      }
    }
  }

  return { allowed: true, reason: '' };
}

export function isPermissionAllowedInWorkspaceWrite(toolCall = {}, workspaceCwd = '') {
  // Permission monotonicity: any pure read/search/inspect call allowed in `read-only` is also allowed in `workspace-write`
  if (isPermissionAllowedInReadOnly(toolCall)) {
    return { allowed: true, reason: '' };
  }

  const baseDir = String(workspaceCwd || '').trim();
  if (!baseDir) {
    return { allowed: false, reason: '缺少有效工作区目录 (cwd)' };
  }

  const candidatePaths = [];
  const pushCandidate = val => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    if (NON_FILE_URI_RE.test(trimmed) && !/^file:\/\//i.test(trimmed)) return;
    candidatePaths.push(trimmed);
  };
  const pushLocationItem = item => {
    if (!item) return;
    if (typeof item === 'string') {
      pushCandidate(item);
      return;
    }
    if (typeof item === 'object') {
      pushCandidate(item.path);
      pushCandidate(item.file_path);
      pushCandidate(item.filePath);
      pushCandidate(item.target);
      pushCandidate(item.uri);
    }
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) pushLocationItem(loc);
  }
  pushLocationItem(toolCall);

  const kind = String(toolCall.kind || '').trim();
  const isCopyOrMove = /\b(move|rename|copy|cp|mv)\b/i.test(kind);
  const singlePathKeys = [
    'path', 'file_path', 'filePath', 'target', 'target_file',
    'cwd', 'directory', 'workdir', 'destination', 'dest',
    'to', 'uri',
    ...(isCopyOrMove ? ['source', 'src', 'from'] : [])
  ];
  const listPathKeys = ['paths', 'files', 'locations', 'edits'];
  const shellCommands = [];

  for (const rawField of [toolCall.rawInput, toolCall.input, toolCall.arguments, toolCall.params]) {
    const obj = parseMaybeJsonObject(rawField);
    if (!obj) continue;
    if (Array.isArray(obj)) {
      for (const item of obj) pushLocationItem(item);
      continue;
    }
    for (const key of singlePathKeys) {
      if (typeof obj[key] === 'string') pushCandidate(obj[key]);
    }
    for (const key of listPathKeys) {
      if (Array.isArray(obj[key])) {
        for (const item of obj[key]) pushLocationItem(item);
      }
    }
    for (const cmdKey of ['command', 'cmd']) {
      if (typeof obj[cmdKey] === 'string' && obj[cmdKey].trim()) {
        shellCommands.push(obj[cmdKey]);
      } else if (Array.isArray(obj[cmdKey]) && obj[cmdKey].length) {
        shellCommands.push(obj[cmdKey].map(x => String(x ?? '')).join(' '));
      }
    }
  }

  for (const p of candidatePaths) {
    if (!isWithinWorkspace(p, baseDir)) {
      return { allowed: false, reason: `目标路径越出当前工作区: ${p}` };
    }
  }

  if (shellCommands.length === 0 && EXEC_KIND_RE.test(kind) && typeof toolCall.title === 'string' && toolCall.title.trim()) {
    shellCommands.push(toolCall.title);
  }
  for (const cmdStr of shellCommands) {
    const cmdCheck = inspectShellCommandWorkspaceBounds(cmdStr, baseDir);
    if (!cmdCheck.allowed) return cmdCheck;
  }

  return { allowed: true, reason: '' };
}

/**
 * Run a single ACP (Agent Client Protocol) stdio JSON-RPC 2.0 session and stream
 * updates into `record` so `agy-cli-bridge` dashboard, token stats, and stop controls
 * work identically to native engines.
 */
export function startAcpSession({
  binPath,
  binArgs = [],
  cwd,
  env,
  prompt,
  permission = 'workspace-write',
  sessionId = '',
  subModel = '',
  reasoningEffort = '',
  record,
  onPersist,
  onFinished
}) {
  const spec = buildSpawnSpec(binPath, binArgs);
  const mergedEnv = spec.extraEnv ? { ...env, ...spec.extraEnv } : env;

  const child = spawn(spec.command, spec.args, {
    cwd,
    shell: spec.useShell,
    detached: process.platform !== 'win32',
    windowsHide: true,
    windowsVerbatimArguments: Boolean(spec.verbatimArgs),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: mergedEnv
  });

  let nextId = 0;
  let settled = false;
  let stopRequested = false;
  let mutedReplay = false;
  let stdoutBuf = '';
  let stderrBuf = '';
  let thoughtBuf = '';
  const textParts = [''];
  const pending = new Map();

  const flushThought = () => {
    const clean = thoughtBuf.trim();
    if (!clean) return;
    thoughtBuf = '';
    pushTimeline(record, { kind: 'thinking', text: shortPreview(clean, 240) });
    onPersist?.(false);
  };

  const writeRpc = msg => {
    if (!child.stdin || child.stdin.destroyed) return;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n', 'utf8');
    } catch {}
  };

  const request = (method, params) => {
    const id = ++nextId;
    return new Promise((resolveReq, rejectReq) => {
      pending.set(id, { resolve: resolveReq, reject: rejectReq, method });
      writeRpc({ id, method, params });
    });
  };

  const cleanupProcess = () => {
    try { child.stdin?.end(); } catch {}
    if (child.pid) killProcessTree(child.pid);
    try { child.kill('SIGTERM'); } catch {}
  };

  const settle = (status, errMsg = '') => {
    if (settled) return;
    settled = true;
    flushThought();
    for (const req of pending.values()) {
      req.reject(new Error(errMsg || `ACP session ended (${status})`));
    }
    pending.clear();
    cleanupProcess();
    onFinished?.({ status, error: errMsg });
  };

  const handleIncoming = msg => {
    if (!msg || typeof msg !== 'object') return;
    if (Object.hasOwn(msg, 'id') && !msg.method) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(`${entry.method}: ${formatAcpError(msg.error)}`));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }

    const method = msg.method;
    const params = msg.params || {};

    if (method === 'session/update' && !mutedReplay) {
      const update = params.update || {};
      const kind = update.sessionUpdate;
      if (kind === 'agent_thought_chunk' && update.content?.type === 'text') {
        record.phase = 'thinking';
        thoughtBuf += String(update.content.text || '');
        if (thoughtBuf.length >= 260) flushThought();
        return;
      }
      if (kind === 'agent_message_chunk' && update.content?.type === 'text') {
        flushThought();
        record.phase = 'responding';
        textParts[textParts.length - 1] += String(update.content.text || '');
        const joined = textParts.map(p => p.trim()).filter(Boolean);
        record.finalText = joined[joined.length - 1] || textParts.join('');
        onPersist?.(false);
        return;
      }
      if (kind === 'tool_call') {
        flushThought();
        record.step = (record.step || 0) + 1;
        record.phase = 'tool';
        const toolName = String(update.kind || update.toolName || 'tool');
        extractFilesFromTool(toolName, update.rawInput || update.input, '', record);
        pushTimeline(record, {
          kind: 'tool_call',
          tool: toolName,
          text: shortPreview(update.title || update.rawInput || toolName, 180)
        });
        textParts.push('');
        onPersist?.(false);
        return;
      }
      if (kind === 'tool_call_update') {
        if (update.status === 'completed' || update.status === 'failed') {
          extractFilesFromTool(update.kind || 'tool', update.rawInput || update.input, update.title || '', record);
          pushTimeline(record, {
            kind: 'tool_result',
            tool: String(update.kind || 'tool'),
            status: update.status === 'failed' ? 'error' : 'completed',
            text: shortPreview(update.title || update.status, 180)
          });
          onPersist?.(false);
        }
        return;
      }
      if (kind === 'usage_update' || update.usage) {
        updateUsage(record, update.usage || update);
        onPersist?.(false);
        return;
      }
    }

    if (method === 'session/request_permission') {
      const toolCall = params.toolCall || {};
      const opts = Array.isArray(params.options) ? params.options : [];
      const selectRejectOutcome = () => {
        const rejectOpt = opts.find(o => o.kind === 'reject_once' || o.kind === 'reject_always');
        return rejectOpt
          ? { outcome: 'selected', optionId: rejectOpt.optionId }
          : { outcome: 'cancelled' };
      };

      if (permission === 'read-only') {
        if (!isPermissionAllowedInReadOnly(toolCall)) {
          pushTimeline(record, {
            kind: 'status',
            text: `🛡️ 只读模式已拒绝 ACP 权限请求: ${shortPreview(toolCall.title || toolCall.kind || 'tool', 120)}`
          });
          onPersist?.(false);
          writeRpc({ id: msg.id, result: { outcome: selectRejectOutcome() } });
          return;
        }
        const allowOnce = opts.find(o => o.kind === 'allow_once');
        const outcome = allowOnce ? { outcome: 'selected', optionId: allowOnce.optionId } : selectRejectOutcome();
        writeRpc({ id: msg.id, result: { outcome } });
        return;
      }

      if (permission === 'workspace-write') {
        const wsCheck = isPermissionAllowedInWorkspaceWrite(toolCall, cwd);
        if (!wsCheck.allowed) {
          pushTimeline(record, {
            kind: 'status',
            text: `🛡️ 工作区模式已拒绝越界权限请求: ${shortPreview(`${toolCall.title || toolCall.kind || 'tool'} (${wsCheck.reason})`, 160)}`
          });
          onPersist?.(false);
          writeRpc({ id: msg.id, result: { outcome: selectRejectOutcome() } });
          return;
        }
        // Only grant allow_once in workspace-write so future calls still go through per-call path containment
        const allowOnce = opts.find(o => o.kind === 'allow_once');
        const outcome = allowOnce ? { outcome: 'selected', optionId: allowOnce.optionId } : selectRejectOutcome();
        writeRpc({ id: msg.id, result: { outcome } });
        return;
      }

      // full-access: unrestricted paths, prefer allow_always then allow_once
      const allowFull = opts.find(o => o.kind === 'allow_always') || opts.find(o => o.kind === 'allow_once');
      const outcome = allowFull ? { outcome: 'selected', optionId: allowFull.optionId } : { outcome: 'cancelled' };
      writeRpc({ id: msg.id, result: { outcome } });
      return;
    }

    if (method && Object.hasOwn(msg, 'id')) {
      writeRpc({ id: msg.id, error: { code: -32601, message: 'Method not offered by agy-cli-bridge ACP client' } });
    }
  };

  child.stdin?.on?.('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('error', () => {});
  child.stdout.on('data', chunk => {
    if (settled) return;
    stdoutBuf += chunk;
    if (!stdoutBuf.includes('\n')) {
      if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) stdoutBuf = stdoutBuf.slice(-65536);
      return;
    }
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        handleIncoming(JSON.parse(line));
      } catch {}
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('error', () => {});
  child.stderr.on('data', chunk => {
    if (settled) return;
    stderrBuf += chunk;
    if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
    record.stderrTail = stderrBuf.trim().slice(-1200);
    onPersist?.(false);
  });

  child.once('error', err => settle('failed', err?.message || String(err)));
  child.once('close', (code, sig) => {
    if (settled) return;
    if (stopRequested) {
      settle('stopped', record.error || 'Stopped by user.');
      return;
    }
    const tail = (record.stderrTail || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    settle('failed', tail || `ACP process closed unexpectedly (code ${code}${sig ? `, ${sig}` : ''}).`);
  });

  (async () => {
    try {
      const hello = await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agy-cli-bridge', version: '1.6.0' }
      });

      const where = { cwd, mcpServers: [] };
      let opened;
      let activeSession = String(sessionId || '').trim();
      if (activeSession) {
        const caps = hello.agentCapabilities || {};
        if (caps.sessionCapabilities && typeof caps.sessionCapabilities.resume === 'object' && caps.sessionCapabilities.resume) {
          opened = await request('session/resume', { ...where, sessionId: activeSession });
        } else if (caps.loadSession) {
          mutedReplay = true;
          opened = await request('session/load', { ...where, sessionId: activeSession });
          mutedReplay = false;
          textParts.splice(0, textParts.length, '');
        } else {
          throw new Error('This ACP agent does not support resuming sessions.');
        }
      } else {
        opened = await request('session/new', where);
        activeSession = String(opened.sessionId || '');
      }
      if (activeSession) {
        record.sessionId = activeSession;
        onPersist?.(false);
      }

      const configOptions = Array.isArray(opened?.configOptions) ? opened.configOptions : [];
      const findOptionAndChoices = (cats, legacyArr, legacyMethod, legacyKey) => {
        const opt = configOptions.find(o => cats.includes(o.category) || cats.includes(o.id));
        if (opt) {
          return {
            choices: flattenConfigChoices(opt),
            apply: val => request('session/set_config_option', { sessionId: activeSession, configId: opt.id, value: val })
          };
        }
        return {
          choices: (legacyArr || []).map(v => ({ value: v })),
          apply: val => request(legacyMethod, { sessionId: activeSession, [legacyKey]: val })
        };
      };

      if (subModel) {
        const mSpec = findOptionAndChoices(
          ['model'],
          (opened?.models?.availableModels || []).map(m => m.modelId).filter(Boolean),
          'session/set_model',
          'modelId'
        );
        const hit = pickConfigChoice(mSpec.choices, subModel);
        if (hit) {
          await mSpec.apply(hit.value);
          record.model = `${record.model.split('::')[0]}::${hit.value}`;
        } else if (mSpec.choices.length > 0) {
          throw new Error(`ACP model "${subModel}" not found. Available: ${mSpec.choices.map(c => c.value).join(', ')}`);
        }
      }

      if (reasoningEffort && reasoningEffort !== 'off') {
        const eSpec = findOptionAndChoices(['thought_level', 'effort', 'reasoning_effort'], [], '', '');
        const hit = pickConfigChoice(eSpec.choices, reasoningEffort);
        if (hit) await eSpec.apply(hit.value);
      }

      record.step = Math.max(record.step || 1, 1);
      onPersist?.(false);

      const promptRes = await request('session/prompt', {
        sessionId: activeSession,
        prompt: [{ type: 'text', text: prompt }]
      });
      if (promptRes?.usage) {
        updateUsage(record, promptRes.usage, { cumulative: true });
      }
      const joined = textParts.map(p => p.trim()).filter(Boolean);
      record.finalText = joined[joined.length - 1] || record.finalText || '';
      if (promptRes?.stopReason && !['end_turn', 'stop_sequence'].includes(promptRes.stopReason)) {
        settle('failed', `ACP ended with stopReason: ${promptRes.stopReason}`);
        return;
      }
      settle('completed', '');
    } catch (err) {
      if (stopRequested) {
        settle('stopped', record.error || 'Stopped by user.');
      } else {
        settle('failed', err?.message || String(err));
      }
    }
  })();

  return {
    child,
    requestStop: reason => {
      stopRequested = true;
      if (record.sessionId) {
        writeRpc({ method: 'session/cancel', params: { sessionId: record.sessionId } });
      }
      setTimeout(() => settle('stopped', reason || 'Stopped by user.'), 250).unref?.();
    }
  };
}
