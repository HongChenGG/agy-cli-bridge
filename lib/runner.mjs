import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startAcpSession } from './acp-client.mjs';
import {
  applyEngineJsonEvent,
  buildEngineLaunch,
  captureWorkspaceSnapshot,
  detectAllEngines,
  diffWorkspaceSnapshots,
  inspectWorkspaceDiff,
  killProcessTree,
  parseDshModelOverride,
  resolveAcpLaunch,
  SUPPORTED_ENGINES,
  syncDshHeadlessConfig
} from './adapters.mjs';
import {
  buildRoutingPolicy,
  getTask,
  getUsageStats,
  readSettings,
  reconcileStaleTasks,
  resolveDataDir,
  upsertTask
} from './store.mjs';

export const DEFAULT_WAIT_MS = 120_000;
export const WEB_DEFAULT_WAIT_MS = 20_000; // Safely below MCP SuperAssistant's 30s SSE request timeout
export const MAX_WAIT_MS = 150_000;
export const MIN_TIMEOUT_MS = 1_000;
export const DEFAULT_TIMEOUT_MS = 1_800_000; // 30 min
export const MAX_TIMEOUT_MS = 3_600_000;     // 60 min

const ESCALATION_PROTOCOL_SUFFIX = [
  '',
  '[Orchestrator 协作与防断流规范]',
  '1. 大文件分步写入：若需新建超过 250 行的长文件（如完整单页 HTML/SVG 动画或大型源码），严禁在单次 write 工具调用里一次性输出数万字符（会触发网关流超时断连）；必须先用 write 写入基础骨架（控制在 180 行内），再用 edit 工具分 2～3 步依次填入样式、图形与交互脚本。',
  '2. 遇难自动退回：若遇到同一编译/测试报错连续尝试 2 次仍未解决、实际代码结构与假设严重冲突、或缺少关键权限，请立即停止盲改，保持代码干净，在最终回复首行输出 `[ESCALATE_TO_MAIN]` 并简述卡点，交回主脑模型接手。',
  '3. 闭环优先防内耗：优先推进核心功能实现、构建验证、自动化测试与临时文件清理闭环；文档中的单文件行数上限等属于软性参考，切勿为了凑行数或微调非关键排版反复编辑已成型文件而耗尽执行时长。'
].join('\n');

const HOST_SESSION_VARS = Object.freeze([
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_SANDBOX'
]);

const REVIEW_PROTOCOL_RUBRIC = [
  '',
  '[代码审查标准（只看不改）]',
  '1. 只审查本次改动及其直接上下文：提出疑点前先核对项目里的调用方、设计取舍、文档与已有检查，勿凭空猜测或报纯代码风格问题。',
  '2. 仅输出真实可触发的问题，按 [高/中/低] 分级，每条写明「文件:行号 + 怎么发生 + 后果/同类位置」，同源问题合并为一条；若未发现问题请明确写“没有发现问题”。',
  '3. 严格保持只读：不得修改文件、不得执行 git commit / checkout / reset。'
].join('\n');

export function detectEscalationSignal(text) {
  return typeof text === 'string' && /\[\s*ESCALATE_TO_MAIN\s*\]/i.test(text);
}

export function normalizeWorkerEnv(baseEnv = process.env, extraEnv = {}) {
  const merged = {
    ...baseEnv
  };
  for (const hostVar of HOST_SESSION_VARS) {
    delete merged[hostVar];
  }
  Object.assign(merged, extraEnv || {}, {
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  });
  if (merged.AGY_CLI_BRIDGE_WORKER === undefined) {
    merged.AGY_CLI_BRIDGE_WORKER = '1';
  }
  const httpFallback = [merged.HTTPS_PROXY, merged.https_proxy, merged.HTTP_PROXY, merged.http_proxy]
    .find(v => typeof v === 'string' && /^https?:\/\//i.test(v.trim()));
  for (const key of ['ALL_PROXY', 'all_proxy']) {
    if (typeof merged[key] === 'string' && /^socks/i.test(merged[key].trim())) {
      if (httpFallback) merged[key] = httpFallback.trim();
      else delete merged[key];
    }
  }
  // Node.js 22.18+ / 24 built-in fetch (undici) ignores HTTP_PROXY/HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set.
  // Enabling it automatically when an HTTP(S) proxy is present prevents Cloudflare China TLS ECONNRESET drops in DSH / Pi / Gemini.
  if (httpFallback && merged.NODE_USE_ENV_PROXY === undefined) {
    merged.NODE_USE_ENV_PROXY = '1';
    if (!merged.NO_PROXY && !merged.no_proxy) {
      merged.NO_PROXY = 'localhost,127.0.0.1,::1';
    }
  }
  return merged;
}

export function isRecoverableStreamDrop(errorText) {
  const msg = String(errorText || '');
  if (!msg) return false;
  if (/\b40[1234]\b|payment required|invalid.*api[-_ ]?key|unrecognized_model|model_not_found/i.test(msg)) {
    return false;
  }
  return /finish_reason:\s*(?:error|length)|connection error|network error|stream.*(?:closed|aborted|error|premature)|terminated|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|fetch failed|502\b|503\b|504\b|overloaded/i.test(msg);
}

const AUTO_CONTINUE_PROMPT = '刚才上游流式连接中断（可能是单次输出过长触发网关截断）。请基于当前会话已保存的上下文接着上一步继续完成剩余任务；若需写入体积较大的文件（如长 HTML/SVG/长源码），请先用 write 写入基础骨架，再用 edit 工具分 2~3 次分段补全，避免单次超长输出再次断流。';

function defaultWaitWindowMs() {
  return process.env.AGY_WEB_MCP_MODE === '1' ? WEB_DEFAULT_WAIT_MS : DEFAULT_WAIT_MS;
}

const MAX_STDOUT_LINE_CHARS = 8 * 1024 * 1024; // Guard against OOM on huge un-newlined blobs

export function createCliBridgeRunner({ dataDir = resolveDataDir() } = {}) {
  const activeProcesses = new Map(); // taskId -> entry

  function sanitizeRecord(record) {
    const now = Date.now();
    const durationMs = record.finishedAt
      ? Math.max(0, record.finishedAt - record.startedAt)
      : Math.max(0, now - record.startedAt);
    const escalated = Boolean(record.escalated || detectEscalationSignal(record.finalText));
    const timedOut = Boolean(record.timedOut || record.phase === 'timeout' || /^Timed out after \d+s\./i.test(record.error || ''));
    const hasGuardrail = Array.isArray(record.guardrailWarnings) && record.guardrailWarnings.length > 0;
    return {
      ...record,
      escalated,
      timedOut,
      durationMs,
      stopped: record.status === 'stopped',
      stillRunning: record.status === 'running',
      ...((escalated || timedOut || record.status === 'failed' || hasGuardrail)
        ? {
            orchestratorHint: hasGuardrail
              ? `护栏提醒：${record.guardrailWarnings.join('；')}。请结合 cli_workspace_diff 核实工作区改动后再采纳结果。`
              : timedOut
                ? `本地引擎已达单次执行时长上限（并非报错崩溃，已完成 ${record.step || 0} 步）。请先用 cli_workspace_diff 核对进度：若仅剩少量收尾工作，由主模型直接顺手补完最快最省 Token；若剩余批量工程任务较多且已有 sessionId，可传回原 sessionId 复用缓存继续完成。`
                : '本地引擎遇到难点未能独立闭环，请由主模型结合 cli_workspace_diff 亲自接手修改，不要把同一难题原样重派。'
          }
        : {})
    };
  }

  function findActiveEntry(key) {
    if (!key) return null;
    const direct = activeProcesses.get(key);
    if (direct) return direct;
    // Search newest-first and prefer 'running' over dying/stopped entries sharing a resumed sessionId
    const candidates = [...activeProcesses.values()].reverse();
    const runningMatch = candidates.find(c => c.record.sessionId === key && c.record.status === 'running');
    if (runningMatch) return runningMatch;
    return candidates.find(c => c.record.sessionId === key) || null;
  }

  function persist(entry, immediate = false) {
    const flush = () => {
      if (entry.persistTimer) {
        clearTimeout(entry.persistTimer);
        entry.persistTimer = null;
      }
      if (entry.record.status === 'running') {
        const diskSnap = getTask(entry.record.id, dataDir);
        if (diskSnap?.status === 'stopped') {
          entry.stopRequested = true;
          entry.record.status = 'stopped';
          entry.record.phase = 'stopped';
          entry.record.finishedAt = diskSnap.finishedAt || Date.now();
          entry.record.error = diskSnap.error || 'Stopped by user.';
        }
      }
      entry.record.durationMs = entry.record.finishedAt
        ? Math.max(0, entry.record.finishedAt - entry.record.startedAt)
        : Math.max(0, Date.now() - entry.record.startedAt);
      upsertTask(entry.record, dataDir);
    };
    if (immediate) {
      flush();
      return;
    }
    if (!entry.persistTimer) {
      entry.persistTimer = setTimeout(flush, 400);
      entry.persistTimer.unref?.();
    }
  }

  function listStatus({ forceProbe = false } = {}) {
    const rawEngines = detectAllEngines({ force: forceProbe });
    const settings = readSettings(dataDir);
    const engines = {};
    for (const [id, e] of Object.entries(rawEngines)) {
      const configuredModel = String(settings.engineModels?.[id] || '').trim();
      const displayConfigured = id === 'dsh' && configuredModel
        ? (parseDshModelOverride(configuredModel, { defaultProvider: e.dshConfig?.activeProvider || '', catalog: e.availableModels || [] }).model || configuredModel)
        : configuredModel;
      engines[id] = {
        ...e,
        nativeModel: e.model,
        configuredModel,
        model: displayConfigured || e.model
      };
    }
    const state = reconcileStaleTasks(dataDir);
    const activeTasks = [];
    const recentTasks = [];
    for (const task of state.tasks) {
      const clean = sanitizeRecord(task);
      if (clean.status === 'running') activeTasks.push(clean);
      else recentTasks.push(clean);
    }
    return {
      ok: true,
      settings,
      routing: buildRoutingPolicy(settings),
      engines,
      stats: getUsageStats(dataDir),
      activeTasks,
      recentTasks,
      activeCount: activeTasks.length,
      totalCount: state.tasks.length,
      dataDir
    };
  }

  async function waitForTask(idOrSession, waitMs) {
    const key = String(idOrSession || '').trim();
    if (!key) {
      return { ok: false, code: 'missing-id', error: 'taskId or sessionId is required for waitOnly.' };
    }
    const entry = findActiveEntry(key);
    if (!entry) {
      reconcileStaleTasks(dataDir);
      const saved = getTask(key, dataDir);
      if (!saved) {
        return { ok: false, code: 'not-found', error: `No task found for "${key}".` };
      }
      const snap = sanitizeRecord(saved);
      return {
        ok: snap.status === 'completed',
        ...snap
      };
    }

    const fallbackWait = defaultWaitWindowMs();
    const clampedWait = waitMs === 0
      ? 0
      : Math.min(MAX_WAIT_MS, Math.max(50, Number(waitMs) || fallbackWait));

    if (clampedWait > 0 && entry.record.status === 'running') {
      let timer;
      try {
        await Promise.race([
          entry.donePromise,
          new Promise(res => {
            timer = setTimeout(res, clampedWait);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    const snap = sanitizeRecord(entry.record);
    if (snap.status === 'running') {
      return {
        ok: true,
        ...snap,
        message: `Task is still running in the background (${snap.engine}, step ${snap.step}). Call cli_worker_run({ taskId: "${snap.id}", waitOnly: true }) to continue waiting.`
      };
    }
    return {
      ok: snap.status === 'completed',
      ...snap
    };
  }

  function stopTask(idOrSession) {
    const key = String(idOrSession || '').trim();
    if (!key) return { ok: false, error: 'taskId or sessionId is required.' };

    const entry = findActiveEntry(key);
    if (entry) {
      entry.stopRequested = true;
      entry.acpHandle?.requestStop?.('Stopped by user.');
      const pid = entry.record.pid || entry.child?.pid;
      if (pid) killProcessTree(pid);
      try { entry.child?.kill('SIGTERM'); } catch {}
      entry.record.status = 'stopped';
      entry.record.phase = 'stopped';
      entry.record.finishedAt = entry.record.finishedAt || Date.now();
      entry.record.error = 'Stopped by user.';
      persist(entry, true);
      // Force pipe teardown & promise settlement if OS/grandchild holds stdio open
      setTimeout(() => {
        try { entry.child?.stdout?.destroy(); } catch {}
        try { entry.child?.stderr?.destroy(); } catch {}
        entry.forceFinalize?.(null, 'SIGTERM');
      }, 300).unref?.();
      return { ok: true, ...sanitizeRecord(entry.record) };
    }

    // Cross-process stop (e.g., Sidecar stopping MCP's worker)
    const saved = getTask(key, dataDir);
    if (!saved) {
      return { ok: false, code: 'not-found', error: `No task found for "${key}".` };
    }
    if (saved.status !== 'running') {
      return { ok: true, message: 'Task already finished.', ...sanitizeRecord(saved) };
    }
    if (saved.pid) killProcessTree(saved.pid);
    saved.status = 'stopped';
    saved.phase = 'stopped';
    saved.finishedAt = Date.now();
    saved.durationMs = Math.max(0, saved.finishedAt - (saved.startedAt || saved.finishedAt));
    saved.error = 'Stopped by user.';
    upsertTask(saved, dataDir);
    return { ok: true, ...sanitizeRecord(saved) };
  }

  async function runTask({
    engine,
    tier = '',
    preset = '',
    prompt,
    cwd,
    role = '',
    permission,
    sessionId = '',
    model = '',
    reasoningEffort = '',
    waitMs,
    async: asyncFlag = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    parentConversationId = ''
  } = {}) {
    if (process.env.AGY_CLI_BRIDGE_WORKER === '1') {
      return {
        ok: false,
        code: 'nested-dispatch-blocked',
        error: 'Nested CLI worker dispatch is blocked inside an active agy-cli-bridge worker session. Complete the task or emit [ESCALATE_TO_MAIN] instead of dispatching another worker.'
      };
    }

    const settings = readSettings(dataDir);
    const reqPreset = typeof preset === 'string' ? preset.trim() : '';
    if (reqPreset && !['default', 'review'].includes(reqPreset)) {
      return {
        ok: false,
        code: 'invalid-preset',
        error: `Unsupported preset "${reqPreset}". Expected "default" or "review".`
      };
    }
    const isReviewPreset = reqPreset === 'review';

    const reqEngine = typeof engine === 'string' ? engine.trim() : '';
    if (reqEngine && !SUPPORTED_ENGINES.includes(reqEngine)) {
      return {
        ok: false,
        code: 'unsupported-engine',
        error: `Unsupported CLI engine "${reqEngine}". Supported: ${SUPPORTED_ENGINES.join(', ')}.`
      };
    }
    const reqTier = typeof tier === 'string' ? tier.trim() : '';
    if (reqTier && !['fast', 'heavy'].includes(reqTier)) {
      return {
        ok: false,
        code: 'invalid-tier',
        error: `Unsupported tier "${reqTier}". Expected "fast" or "heavy".`
      };
    }
    let targetEngine = reqEngine
      || (reqTier === 'fast' ? (settings.fastEngine || settings.defaultEngine) : '')
      || (reqTier === 'heavy' ? (settings.heavyEngine || settings.defaultEngine) : '')
      || settings.defaultEngine;

    const reqPerm = typeof permission === 'string' ? permission.trim() : '';
    const VALID_PERMS = ['read-only', 'workspace-write', 'full-access'];
    if (reqPerm && !VALID_PERMS.includes(reqPerm)) {
      return {
        ok: false,
        code: 'invalid-permission',
        error: `Unsupported permission "${reqPerm}". Expected one of: ${VALID_PERMS.join(', ')}.`
      };
    }
    const targetPermission = isReviewPreset ? 'read-only' : (reqPerm || settings.defaultPermission);

    const rawPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const cleanPrompt = rawPrompt || (isReviewPreset
      ? '请按高、中、低三个级别审查当前工作区未提交改动，核对调用方和原有设计取舍后列出真实问题；如无问题请写“没有发现问题”。'
      : '');
    if (!cleanPrompt) {
      return { ok: false, code: 'invalid-prompt', error: 'prompt is required.' };
    }

    const rawCwdInput = cwd ? String(cwd).trim() : '';
    const webFallbackCwd = (!rawCwdInput && process.env.AGY_WEB_MCP_MODE === '1')
      ? (settings.lastWorkspaces?.[0] || '')
      : '';
    const resolvedCwd = (rawCwdInput || webFallbackCwd)
      ? resolve(rawCwdInput || webFallbackCwd)
      : process.cwd();
    try {
      if (!existsSync(resolvedCwd) || !statSync(resolvedCwd).isDirectory()) {
        const hint = settings.lastWorkspaces?.length ? ` Valid mounted workspaces: ${settings.lastWorkspaces.join(', ')}` : '';
        return { ok: false, code: 'invalid-cwd', error: `Workspace directory does not exist: ${resolvedCwd}.${hint}` };
      }
    } catch {
      return { ok: false, code: 'invalid-cwd', error: `Workspace directory is inaccessible: ${resolvedCwd}` };
    }

    let engines = detectAllEngines({ force: false });
    if (!reqEngine && reqTier && (!engines[targetEngine]?.installed) && engines[settings.defaultEngine]?.installed) {
      targetEngine = settings.defaultEngine;
    }
    let engInfo = engines[targetEngine];

    const explicitModel = typeof model === 'string' ? model.trim() : '';
    const slotModel = (!reqEngine && reqTier === 'fast')
      ? String(settings.fastModel || '').trim()
      : ((!reqEngine && reqTier === 'heavy') ? String(settings.heavyModel || '').trim() : '');
    const configuredModel = String(settings.engineModels?.[targetEngine] || '').trim();
    const autoNativeFallback = (targetEngine === 'pi' || targetEngine === 'claude')
      && engInfo?.model
      && !['pi-default', 'claude-code'].includes(engInfo.model)
      ? engInfo.model
      : '';
    const effectiveModel = explicitModel || slotModel || configuredModel || autoNativeFallback;
    const effectiveEffort = (targetEngine === 'dsh' || targetEngine === 'acp')
      ? String(reasoningEffort || settings.dshReasoningEffort || '').trim()
      : '';

    let acpLaunch = null;
    if (targetEngine === 'acp') {
      try {
        acpLaunch = resolveAcpLaunch(effectiveModel, engInfo?.availableModels || []);
      } catch (err) {
        const readyList = Object.values(engines).filter(e => e.installed).map(e => e.id).join(', ') || 'none';
        return {
          ok: false,
          code: 'engine-not-installed',
          error: `${err?.message || err} Installed engines: ${readyList}.`
        };
      }
    } else if (!engInfo || !engInfo.installed || !engInfo.path) {
      const readyList = Object.values(engines).filter(e => e.installed).map(e => e.id).join(', ') || 'none';
      return {
        ok: false,
        code: 'engine-not-installed',
        error: `CLI engine "${targetEngine}" is not installed or not found on PATH. Installed engines on this machine: ${readyList}. Retry immediately with one of the installed engines.`
      };
    }

    if (targetEngine === 'dsh' && settings.autoSyncDshHeadless && !engInfo.dshConfig?.headlessConfigured && engInfo.dshConfig?.syncSource) {
      syncDshHeadlessConfig();
      engines = detectAllEngines({ force: true });
      engInfo = engines[targetEngine] || engInfo;
    }

    const displayModel = acpLaunch
      ? (acpLaunch.subModel ? `${acpLaunch.agentId}::${acpLaunch.subModel}` : acpLaunch.agentId)
      : (targetEngine === 'dsh' && effectiveModel)
        ? (parseDshModelOverride(effectiveModel, { defaultProvider: engInfo.dshConfig?.activeProvider || '', catalog: engInfo.availableModels || [] }).model || effectiveModel)
        : (effectiveModel || engInfo.model || targetEngine);

    const cleanSessionId = String(sessionId || '').trim();
    const fallbackWait = defaultWaitWindowMs();
    const effectiveWaitMs = asyncFlag
      ? 0
      : (waitMs === 0 ? 0 : Math.min(MAX_WAIT_MS, Math.max(50, Number(waitMs) || fallbackWait)));

    // Idempotent in-flight deduplication: prevent MCP client timeout retries (e.g. MCP SuperAssistant -32001)
    // from spawning duplicate identical CLI workers while the original worker is still running!
    if (!cleanSessionId && !asyncFlag) {
      const normCwd = process.platform === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
      for (const existing of activeProcesses.values()) {
        if (existing.record.status !== 'running') continue;
        const exCwd = process.platform === 'win32' ? String(existing.record.cwd || '').toLowerCase() : existing.record.cwd;
        if (
          existing.record.engine === targetEngine &&
          existing.record.model === displayModel &&
          (existing.record.preset || '') === (isReviewPreset ? 'review' : '') &&
          existing.record.permission === targetPermission &&
          exCwd === normCwd &&
          existing.fullPrompt === cleanPrompt
        ) {
          return waitForTask(existing.record.id, effectiveWaitMs);
        }
      }
    }

    const taskId = `${targetEngine}_${randomBytes(6).toString('hex')}`;
    const startedAt = Date.now();
    const record = {
      id: taskId,
      sessionId: cleanSessionId,
      parentConversationId: String(parentConversationId || '').trim(),
      engine: targetEngine,
      engineName: engInfo.name,
      model: displayModel,
      ...(isReviewPreset ? { preset: 'review' } : {}),
      role: String(role || (isReviewPreset ? `${engInfo.shortName} 代码审查` : `${engInfo.shortName} 任务`)).trim().slice(0, 64),
      promptPreview: cleanPrompt.replace(/\s+/g, ' ').slice(0, 240),
      cwd: resolvedCwd,
      permission: targetPermission,
      pid: 0,
      status: 'running',
      phase: 'starting',
      step: 0,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      durationMs: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        contextTokens: 0,
        totalTokens: 0,
        cacheHitPercent: 0
      },
      touchedFiles: [],
      timeline: [
        { at: startedAt, kind: 'status', text: `启动 ${engInfo.name}${isReviewPreset ? ' [Review]' : ''} (${targetPermission})` }
      ],
      finalText: '',
      stderrTail: '',
      error: '',
      timedOut: false
    };

    let workerPrompt = cleanPrompt;
    if (isReviewPreset) {
      let diffAttach = '';
      if (!cleanSessionId && !/diff --git|^@@ /m.test(cleanPrompt)) {
        const diffInfo = inspectWorkspaceDiff({ cwd: resolvedCwd, maxChars: 24_000 });
        if (diffInfo.ok && diffInfo.isGitRepo && diffInfo.diff) {
          diffAttach = `\n\n[待审改动（${diffInfo.branch || 'HEAD'}）]\n\`\`\`diff\n${diffInfo.diff}\n\`\`\``;
        }
      }
      workerPrompt = `${cleanPrompt}${REVIEW_PROTOCOL_RUBRIC}${diffAttach}`;
    } else if (settings.autoEscalate !== false && targetPermission !== 'read-only') {
      workerPrompt = `${cleanPrompt}${ESCALATION_PROTOCOL_SUFFIX}`;
    }

    const beforeSnap = captureWorkspaceSnapshot(resolvedCwd);

    const entry = {
      child: null,
      acpHandle: null,
      record,
      fullPrompt: cleanPrompt,
      stopRequested: false,
      timedOut: false,
      persistTimer: null,
      donePromise: null,
      forceFinalize: null
    };

    const rawTimeout = Number(timeoutMs);
    const clampedTimeout = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS)
    );
    const timeoutSec = Math.max(1, Math.round(clampedTimeout / 1000));
    const timeoutMsg = `Timed out after ${timeoutSec}s.`;
    const MAX_AUTO_CONTINUES = 3;
    const RETRY_BACKOFFS_MS = [2500, 6000, 12000];
    let autoContinueCount = 0;
    let launchFirstErr = null;

    entry.donePromise = new Promise(resolveDone => {
      let overallSettled = false;
      let retryBackoffTimer = null;

      const finishTask = (status, phase, errText = '') => {
        if (overallSettled) return;
        overallSettled = true;
        clearTimeout(timeoutHandle);
        if (retryBackoffTimer) clearTimeout(retryBackoffTimer);
        record.finishedAt = record.finishedAt || Date.now();
        record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
        record.status = status;
        record.phase = phase;
        record.error = errText;

        try {
          const afterSnap = captureWorkspaceSnapshot(resolvedCwd);
          const snapDiff = diffWorkspaceSnapshots(beforeSnap, afterSnap);
          const warnings = [];
          if (snapDiff.headChanged) {
            warnings.push(`工作区 Git HEAD 发生变动 (${snapDiff.beforeHead.slice(0, 8)} → ${snapDiff.afterHead.slice(0, 8)})`);
          }
          if (targetPermission === 'read-only' && snapDiff.changedFiles.length > 0) {
            warnings.push(`只读模式下工作区文件发生变动: ${snapDiff.changedFiles.slice(0, 12).join(', ')}`);
          } else if (snapDiff.changedFiles.length > 0) {
            if (!Array.isArray(record.touchedFiles)) record.touchedFiles = [];
            for (const f of snapDiff.changedFiles) {
              if (!record.touchedFiles.includes(f)) record.touchedFiles.push(f);
            }
          }
          if (warnings.length > 0) {
            record.guardrailWarnings = warnings;
            record.timeline.push({ at: record.finishedAt, kind: 'status', text: `⚠️ 护栏提醒: ${warnings.join('；')}` });
          }
        } catch {}

        if (detectEscalationSignal(record.finalText)) {
          record.escalated = true;
          record.timeline.push({ at: record.finishedAt, kind: 'status', text: '🙋 遇到硬骨头，已按协议请求主脑亲自接管' });
        }
        if (record.timedOut) {
          record.timeline.push({
            at: record.finishedAt,
            kind: 'status',
            text: `⏱️ 已达单次执行时长上限 (${timeoutSec}s)，已完成 ${record.step || 0} 步`
          });
        } else if (record.status === 'failed' && record.error) {
          record.timeline.push({ at: record.finishedAt, kind: 'status', text: `异常结束: ${record.error.slice(0, 200)}` });
        }

        persist(entry, true);
        activeProcesses.delete(taskId);
        resolveDone(record);
      };

      const timeoutHandle = setTimeout(() => {
        if (overallSettled || entry.stopRequested) return;
        entry.timedOut = true;
        record.timedOut = true;
        if (retryBackoffTimer) {
          clearTimeout(retryBackoffTimer);
          retryBackoffTimer = null;
        }
        entry.acpHandle?.requestStop?.(timeoutMsg);
        const pid = record.pid || entry.child?.pid;
        if (pid) killProcessTree(pid);
        try { entry.child?.kill('SIGTERM'); } catch {}
        setTimeout(() => {
          try { entry.child?.stdout?.destroy(); } catch {}
          try { entry.child?.stderr?.destroy(); } catch {}
          finishTask('failed', 'timeout', timeoutMsg);
        }, 800).unref?.();
      }, clampedTimeout);
      timeoutHandle.unref?.();

      const startAttempt = (attemptPrompt, attemptSessionId, isInitial = false) => {
        if (targetEngine === 'acp' && acpLaunch) {
          try {
            const handle = startAcpSession({
              binPath: acpLaunch.binPath,
              binArgs: acpLaunch.args,
              cwd: resolvedCwd,
              env: normalizeWorkerEnv(process.env),
              prompt: attemptPrompt,
              permission: targetPermission,
              sessionId: attemptSessionId,
              subModel: acpLaunch.subModel,
              reasoningEffort: effectiveEffort,
              record,
              onPersist: immediate => persist(entry, immediate),
              onFinished: ({ status, error }) => {
                if (entry.stopRequested) {
                  finishTask('stopped', 'stopped', error || 'Stopped by user.');
                } else if (entry.timedOut) {
                  finishTask('failed', 'timeout', timeoutMsg);
                } else {
                  finishTask(status, status, error || '');
                }
              }
            });
            entry.acpHandle = handle;
            entry.child = handle.child;
            record.pid = handle.child.pid || 0;
            entry.forceFinalize = (code, sig) => {
              finishTask('stopped', 'stopped', record.error || `Stopped (${sig || code || 'SIGTERM'}).`);
            };
            if (isInitial) {
              activeProcesses.set(taskId, entry);
              persist(entry, true);
            }
          } catch (err) {
            if (isInitial) {
              launchFirstErr = err;
              overallSettled = true;
              clearTimeout(timeoutHandle);
              resolveDone(record);
              return;
            }
            finishTask('failed', 'failed', `Failed to launch ACP "${acpLaunch.agentId}": ${err?.message || err}`);
          }
          return;
        }
        let launch;
        let child;
        try {
          launch = buildEngineLaunch({
            engine: targetEngine,
            binPath: engInfo.path,
            runtimePath: engInfo.runtimePath || '',
            prompt: attemptPrompt,
            cwd: resolvedCwd,
            permission: targetPermission,
            sessionId: attemptSessionId,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            dshDefaultProvider: engInfo.dshConfig?.activeProvider || '',
            dshDefaultModel: engInfo.dshConfig?.activeModel || '',
            dshDefaultEffort: engInfo.dshConfig?.reasoningEffort || '',
            dshCatalog: engInfo.availableModels || [],
            tempDir: join(dataDir, 'tmp')
          });

          child = spawn(launch.command, launch.args, {
            cwd: resolvedCwd,
            shell: launch.useShell,
            detached: process.platform !== 'win32',
            windowsHide: true,
            windowsVerbatimArguments: Boolean(launch.verbatimArgs),
            stdio: ['pipe', 'pipe', 'pipe'],
            env: normalizeWorkerEnv(process.env, launch.extraEnv)
          });
        } catch (err) {
          if (launch?.cleanupFile) {
            try { unlinkSync(launch.cleanupFile); } catch {}
          }
          if (isInitial) {
            launchFirstErr = err;
            overallSettled = true;
            clearTimeout(timeoutHandle);
            resolveDone(record);
            return;
          }
          finishTask('failed', 'failed', `Failed to resume "${targetEngine}": ${err?.message || err}`);
          return;
        }

        entry.child = child;
        record.pid = child.pid || 0;
        if (isInitial) {
          activeProcesses.set(taskId, entry);
          persist(entry, true);
        } else {
          persist(entry, false);
        }

        let attemptSettled = false;
        let exitDrainTimer = null;
        let stdoutBuf = '';
        const rawTextLines = [];
        let stderrBuf = '';

        const handleStdoutLine = rawLine => {
          const line = rawLine.trim();
          if (!line) return;
          let parsed = null;
          if (line.startsWith('{') && line.endsWith('}')) {
            try { parsed = JSON.parse(line); } catch {}
          }
          if (parsed) {
            if (applyEngineJsonEvent(targetEngine, parsed, record)) {
              persist(entry, false);
            }
          } else {
            rawTextLines.push(line);
            if (rawTextLines.length > 80) rawTextLines.shift();
          }
        };

        child.stdout.setEncoding('utf8');
        child.stdout.on('error', () => {});
        child.stdout.on('data', chunk => {
          if (attemptSettled || overallSettled) return;
          stdoutBuf += chunk;
          if (!stdoutBuf.includes('\n')) {
            if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
              stdoutBuf = stdoutBuf.slice(-65536);
            }
            return;
          }
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
            stdoutBuf = stdoutBuf.slice(-65536);
          }
          for (const l of lines) {
            if (l.length <= MAX_STDOUT_LINE_CHARS) handleStdoutLine(l);
          }
        });

        child.stderr.setEncoding('utf8');
        child.stderr.on('error', () => {});
        child.stderr.on('data', chunk => {
          if (attemptSettled || overallSettled) return;
          stderrBuf += chunk;
          if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
          record.stderrTail = stderrBuf.trim().slice(-1200);
          persist(entry, false);
        });

        const settleAttempt = (code, signal, spawnErr = null) => {
          if (attemptSettled || overallSettled) return;
          attemptSettled = true;
          if (exitDrainTimer) clearTimeout(exitDrainTimer);
          if (launch.cleanupFile) {
            try { unlinkSync(launch.cleanupFile); } catch {}
          }
          if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);
          stdoutBuf = '';

          const latestOnDisk = getTask(taskId, dataDir);
          const externalStopped = latestOnDisk && latestOnDisk.status === 'stopped';

          if (entry.stopRequested || externalStopped) {
            finishTask('stopped', 'stopped', record.error || 'Stopped by user.');
            return;
          }
          if (entry.timedOut) {
            if (!record.finalText && rawTextLines.length) {
              record.finalText = rawTextLines.join('\n');
            }
            finishTask('failed', 'timeout', timeoutMsg);
            return;
          }
          if (spawnErr) {
            finishTask('failed', 'failed', spawnErr.message || String(spawnErr));
            return;
          }
          if (code === 0 && !record.error) {
            if (!record.finalText && rawTextLines.length) {
              record.finalText = rawTextLines.join('\n');
            }
            finishTask('completed', 'completed', '');
            return;
          }

          let failMsg = record.error;
          if (!failMsg) {
            const errLines = (record.stderrTail || '')
              .split(/\r?\n/)
              .map(s => s.trim())
              .filter(s => s && !s.startsWith('dsh: all_proxy') && !s.startsWith('dsh: warning:') && !s.startsWith('permission (@deepseek-ai/dsh-permission-presets)'));
            failMsg = errLines.slice(-3).join(' | ') || `Process exited with code ${code}${signal ? ` (${signal})` : ''}.`;
          }

          // Auto-continue seamlessly with saved sessionId when upstream gateway drops a long stream!
          if (record.sessionId && autoContinueCount < MAX_AUTO_CONTINUES && isRecoverableStreamDrop(failMsg)) {
            autoContinueCount += 1;
            record.error = '';
            record.status = 'running';
            record.phase = 'thinking';
            record.timeline.push({
              at: Date.now(),
              kind: 'status',
              text: `⚡ 检测到上游断流 (${failMsg.slice(0, 56)})，自动复用会话断点续跑 (${autoContinueCount}/${MAX_AUTO_CONTINUES})…`
            });
            persist(entry, false);
            const waitBackoff = RETRY_BACKOFFS_MS[Math.min(autoContinueCount - 1, RETRY_BACKOFFS_MS.length - 1)] || 5000;
            retryBackoffTimer = setTimeout(() => {
              if (overallSettled || entry.stopRequested) {
                finishTask('stopped', 'stopped', 'Stopped by user.');
                return;
              }
              startAttempt(AUTO_CONTINUE_PROMPT, record.sessionId, false);
            }, waitBackoff);
            retryBackoffTimer.unref?.();
            return;
          }

          finishTask('failed', 'failed', failMsg);
        };

        entry.forceFinalize = (code, sig) => {
          if (retryBackoffTimer) clearTimeout(retryBackoffTimer);
          finishTask('stopped', 'stopped', record.error || `Stopped (${sig || code || 'SIGTERM'}).`);
        };

        child.once('error', err => settleAttempt(-1, null, err));
        child.once('exit', (code, signal) => {
          exitDrainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            settleAttempt(code, signal, null);
          }, 1200);
          exitDrainTimer.unref?.();
        });
        child.once('close', (code, signal) => settleAttempt(code, signal, null));

        child.stdin.on('error', () => {});
        if (launch.stdinText) {
          try {
            child.stdin.write(launch.stdinText, 'utf8');
          } catch {}
        }
        try { child.stdin.end(); } catch {}
      };

      startAttempt(workerPrompt, record.sessionId, true);
    });

    if (launchFirstErr) {
      return {
        ok: false,
        code: 'spawn-error',
        error: `Failed to launch "${targetEngine}": ${launchFirstErr?.message || launchFirstErr}`
      };
    }

    return waitForTask(taskId, effectiveWaitMs);
  }

  function shutdown() {
    for (const entry of activeProcesses.values()) {
      try {
        entry.stopRequested = true;
        entry.record.error = entry.record.error || 'Server shutting down.';
        entry.acpHandle?.requestStop?.('Server shutting down.');
        if (entry.record.pid) killProcessTree(entry.record.pid);
        entry.forceFinalize?.(null, 'SIGTERM');
      } catch {}
    }
    activeProcesses.clear();
  }

  return {
    listStatus,
    runTask,
    waitForTask,
    stopTask,
    shutdown
  };
}
