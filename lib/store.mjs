import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const MAX_RECENT_TASKS = 50;
export const MAX_TIMELINE_ITEMS = 60;
export const MAX_STORED_FINAL_TEXT = 64_000;
export const VALID_ENGINES = Object.freeze(['dsh', 'pi', 'codex', 'claude', 'opencode', 'gemini']);

// Conservative reference pricing (USD per 1M tokens) for rough cost visibility
const REF_PRICING_PER_M = Object.freeze({
  dsh: { input: 0.28, cacheRead: 0.028, output: 0.42 },
  pi: { input: 0.28, cacheRead: 0.028, output: 0.42 },
  codex: { input: 1.25, cacheRead: 0.125, output: 10.0 },
  claude: { input: 3.0, cacheRead: 0.3, output: 15.0 },
  opencode: { input: 0.5, cacheRead: 0.05, output: 1.5 },
  gemini: { input: 1.25, cacheRead: 0.125, output: 5.0 }
});

export function resolveDataDir(override = '') {
  const fromArg = typeof override === 'string' ? override.trim() : '';
  const fromEnv = String(
    process.env.AGY_CLI_BRIDGE_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    ''
  ).trim();
  const dir = fromArg || fromEnv || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-cli-bridge');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

export function getStatePaths(dataDir = resolveDataDir()) {
  return {
    dataDir,
    stateFile: join(dataDir, 'state.json'),
    settingsFile: join(dataDir, 'settings.json'),
    statsFile: join(dataDir, 'stats.json')
  };
}

function cleanupStaleTmpFiles(dir) {
  try {
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.tmp')) continue;
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (now - st.mtimeMs > 30_000) unlinkSync(p);
      } catch {}
    }
  } catch {}
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try { Atomics.wait(SLEEP_ARRAY, 0, 0, ms); } catch {}
}

function readJsonSafe(filePath, { useBackup = false } = {}) {
  const delays = [0, 8, 18, 35];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) sleepSyncMs(delays[i]);
    if (!existsSync(filePath)) break;
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim()) return JSON.parse(raw);
    } catch {
      // Retry on transient Windows EBUSY/EPERM lock or mid-write partial read
    }
  }
  if (useBackup) {
    const bakPath = `${filePath}.bak`;
    if (existsSync(bakPath)) {
      try {
        const bakRaw = readFileSync(bakPath, 'utf8');
        if (bakRaw.trim()) return JSON.parse(bakRaw);
      } catch {}
    }
  }
  return null;
}

function atomicWriteJson(filePath, data, { keepBackup = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, text, 'utf8');
    let renamed = false;
    for (const waitMs of [0, 6, 15]) {
      if (waitMs > 0) sleepSyncMs(waitMs);
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch {}
    }
    if (!renamed) {
      writeFileSync(filePath, text, 'utf8');
      try { unlinkSync(tmpPath); } catch {}
    }
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    writeFileSync(filePath, text, 'utf8');
  }
  if (keepBackup) {
    try { copyFileSync(filePath, `${filePath}.bak`); } catch {}
  }
}

export function readSettings(dataDir = resolveDataDir()) {
  const { settingsFile } = getStatePaths(dataDir);
  const defaults = {
    defaultEngine: 'dsh',
    defaultPermission: 'workspace-write',
    autoSyncDshHeadless: true,
    lastWorkspaces: []
  };
  const parsed = readJsonSafe(settingsFile, { useBackup: false });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
  return {
    defaultEngine: VALID_ENGINES.includes(parsed.defaultEngine)
      ? parsed.defaultEngine
      : defaults.defaultEngine,
    defaultPermission: ['read-only', 'workspace-write', 'full-access'].includes(parsed.defaultPermission)
      ? parsed.defaultPermission
      : defaults.defaultPermission,
    autoSyncDshHeadless: parsed.autoSyncDshHeadless !== false,
    lastWorkspaces: Array.isArray(parsed.lastWorkspaces)
      ? parsed.lastWorkspaces.filter(w => typeof w === 'string' && w.trim()).slice(0, 8)
      : []
  };
}

export function writeSettings(patch, dataDir = resolveDataDir()) {
  const { settingsFile } = getStatePaths(dataDir);
  const next = { ...readSettings(dataDir) };
  if (patch && typeof patch === 'object') {
    if (VALID_ENGINES.includes(patch.defaultEngine)) {
      next.defaultEngine = patch.defaultEngine;
    }
    if (['read-only', 'workspace-write', 'full-access'].includes(patch.defaultPermission)) {
      next.defaultPermission = patch.defaultPermission;
    }
    if (typeof patch.autoSyncDshHeadless === 'boolean') {
      next.autoSyncDshHeadless = patch.autoSyncDshHeadless;
    }
    if (Array.isArray(patch.lastWorkspaces)) {
      next.lastWorkspaces = patch.lastWorkspaces
        .map(w => String(w || '').trim())
        .filter(Boolean)
        .slice(0, 8);
    }
  }
  atomicWriteJson(settingsFile, next);
  return next;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/* ================= Persistent Token & Cost Ledger ================= */

function localDateKey(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyBucket() {
  return {
    tasks: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
    steps: 0,
    durationMs: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheHitPercent: 0,
    estimatedCostUsd: 0,
    withoutCacheCostUsd: 0
  };
}

export function estimateUsageCostUsd({ engine = 'dsh', model = '', usage = {} } = {}) {
  const explicitCost = Number(usage?.costUsd ?? usage?.totalCostUsd ?? 0);
  const input = Math.max(0, Number(usage?.inputTokens || 0));
  const cacheRead = Math.max(0, Number(usage?.cacheReadTokens || 0));
  const output = Math.max(0, Number(usage?.outputTokens || 0));

  const lowerModel = String(model || '').toLowerCase();
  let rates = REF_PRICING_PER_M[engine] || REF_PRICING_PER_M.dsh;
  if (lowerModel.includes('deepseek')) {
    rates = REF_PRICING_PER_M.dsh;
  } else if (lowerModel.includes('claude')) {
    rates = REF_PRICING_PER_M.claude;
  } else if (lowerModel.includes('gpt') || lowerModel.includes('o3') || lowerModel.includes('o4') || lowerModel.includes('codex')) {
    rates = REF_PRICING_PER_M.codex;
  } else if (lowerModel.includes('gemini')) {
    rates = REF_PRICING_PER_M.gemini;
  }

  const computed = (input * rates.input + cacheRead * rates.cacheRead + output * rates.output) / 1_000_000;
  const withoutCache = ((input + cacheRead) * rates.input + output * rates.output) / 1_000_000;
  return {
    estimatedCostUsd: explicitCost > 0 ? explicitCost : computed,
    withoutCacheCostUsd: Math.max(withoutCache, explicitCost > 0 ? explicitCost : computed)
  };
}

function finalizeBucket(bucket) {
  const b = { ...emptyBucket(), ...(bucket || {}) };
  const denom = (b.inputTokens || 0) + (b.cacheReadTokens || 0);
  b.cacheHitPercent = denom > 0 ? Number(((b.cacheReadTokens / denom) * 100).toFixed(1)) : 0;
  b.estimatedCostUsd = Number((b.estimatedCostUsd || 0).toFixed(4));
  b.withoutCacheCostUsd = Number((b.withoutCacheCostUsd || 0).toFixed(4));
  b.cacheSavingsPercent = b.withoutCacheCostUsd > 0
    ? Number((((b.withoutCacheCostUsd - b.estimatedCostUsd) / b.withoutCacheCostUsd) * 100).toFixed(1))
    : 0;
  return b;
}

function addTaskToBucket(bucket, task) {
  const u = task?.usage || {};
  const input = Math.max(0, Number(u.inputTokens || 0));
  const cacheRead = Math.max(0, Number(u.cacheReadTokens || 0));
  const output = Math.max(0, Number(u.outputTokens || 0));
  const { estimatedCostUsd, withoutCacheCostUsd } = estimateUsageCostUsd({
    engine: task?.engine,
    model: task?.model,
    usage: u
  });

  bucket.tasks = (bucket.tasks || 0) + 1;
  if (task?.status === 'completed') bucket.completed = (bucket.completed || 0) + 1;
  else if (task?.status === 'stopped') bucket.stopped = (bucket.stopped || 0) + 1;
  else if (task?.status === 'failed') bucket.failed = (bucket.failed || 0) + 1;
  bucket.steps = (bucket.steps || 0) + Math.max(0, Number(task?.step || 0));
  bucket.durationMs = (bucket.durationMs || 0) + Math.max(0, Number(task?.durationMs || 0));
  bucket.inputTokens = (bucket.inputTokens || 0) + input;
  bucket.cacheReadTokens = (bucket.cacheReadTokens || 0) + cacheRead;
  bucket.outputTokens = (bucket.outputTokens || 0) + output;
  bucket.estimatedCostUsd = (bucket.estimatedCostUsd || 0) + estimatedCostUsd;
  bucket.withoutCacheCostUsd = (bucket.withoutCacheCostUsd || 0) + withoutCacheCostUsd;
  return finalizeBucket(bucket);
}

function readRawStats(dataDir = resolveDataDir()) {
  const { statsFile } = getStatePaths(dataDir);
  const empty = {
    version: 1,
    updatedAt: Date.now(),
    recordedTaskIds: [],
    allTime: emptyBucket(),
    daily: {},
    byEngine: {}
  };
  const parsed = readJsonSafe(statsFile, { useBackup: true });
  if (!parsed || typeof parsed !== 'object') return empty;
  return {
    version: 1,
    updatedAt: Number(parsed.updatedAt) || Date.now(),
    recordedTaskIds: Array.isArray(parsed.recordedTaskIds) ? parsed.recordedTaskIds : [],
    allTime: finalizeBucket(parsed.allTime),
    daily: parsed.daily && typeof parsed.daily === 'object' ? parsed.daily : {},
    byEngine: parsed.byEngine && typeof parsed.byEngine === 'object' ? parsed.byEngine : {}
  };
}

function saveRawStats(stats, dataDir = resolveDataDir()) {
  const { statsFile } = getStatePaths(dataDir);
  // Keep at most 90 recent days and 500 recorded IDs for deduplication
  const dailyKeys = Object.keys(stats.daily || {}).sort().slice(-90);
  const prunedDaily = {};
  for (const k of dailyKeys) prunedDaily[k] = finalizeBucket(stats.daily[k]);
  const next = {
    version: 1,
    updatedAt: Date.now(),
    recordedTaskIds: (stats.recordedTaskIds || []).slice(-500),
    allTime: finalizeBucket(stats.allTime),
    daily: prunedDaily,
    byEngine: Object.fromEntries(
      Object.entries(stats.byEngine || {}).map(([k, v]) => [k, finalizeBucket(v)])
    )
  };
  atomicWriteJson(statsFile, next, { keepBackup: true });
  return next;
}

export function recordTaskStats(task, dataDir = resolveDataDir()) {
  if (!task || !task.id || task.status === 'running') return null;
  const stats = readRawStats(dataDir);
  if (stats.recordedTaskIds.includes(task.id)) return stats;

  const dayKey = localDateKey(task.startedAt || task.finishedAt || Date.now());
  const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';

  stats.recordedTaskIds.push(task.id);
  stats.allTime = addTaskToBucket(stats.allTime, task);
  stats.daily[dayKey] = addTaskToBucket(stats.daily[dayKey] || emptyBucket(), task);
  stats.byEngine[engKey] = addTaskToBucket(stats.byEngine[engKey] || emptyBucket(), task);
  return saveRawStats(stats, dataDir);
}

export function getUsageStats(dataDir = resolveDataDir()) {
  let stats = readRawStats(dataDir);
  const state = readState(dataDir);

  // Backfill any finished tasks in state.json that predate stats.json
  let backfilled = false;
  for (const task of state.tasks) {
    if (!task || !task.id || task.status === 'running') continue;
    if (stats.recordedTaskIds.includes(task.id)) continue;
    const dayKey = localDateKey(task.startedAt || task.finishedAt || Date.now());
    const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';
    stats.recordedTaskIds.push(task.id);
    stats.allTime = addTaskToBucket(stats.allTime, task);
    stats.daily[dayKey] = addTaskToBucket(stats.daily[dayKey] || emptyBucket(), task);
    stats.byEngine[engKey] = addTaskToBucket(stats.byEngine[engKey] || emptyBucket(), task);
    backfilled = true;
  }
  if (backfilled) {
    stats = saveRawStats(stats, dataDir);
  }

  // Merge in-flight running tasks into live view without mutating persisted ledger
  const todayKey = localDateKey();
  const liveAll = { ...stats.allTime };
  const liveToday = { ...(stats.daily[todayKey] || emptyBucket()) };
  const liveByEngine = {};
  for (const [k, v] of Object.entries(stats.byEngine || {})) {
    liveByEngine[k] = { ...v };
  }

  for (const task of state.tasks) {
    if (!task || task.status !== 'running') continue;
    const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';
    addTaskToBucket(liveAll, task);
    if (localDateKey(task.startedAt || Date.now()) === todayKey) {
      addTaskToBucket(liveToday, task);
    }
    liveByEngine[engKey] = addTaskToBucket(liveByEngine[engKey] || emptyBucket(), task);
  }

  return {
    todayKey,
    today: finalizeBucket(liveToday),
    allTime: finalizeBucket(liveAll),
    byEngine: Object.fromEntries(
      Object.entries(liveByEngine).map(([k, v]) => [k, finalizeBucket(v)])
    )
  };
}

export function resetUsageStats(dataDir = resolveDataDir()) {
  const state = readState(dataDir);
  const existingFinishedIds = state.tasks.filter(t => t && t.status !== 'running' && t.id).map(t => t.id);
  const fresh = {
    version: 1,
    updatedAt: Date.now(),
    recordedTaskIds: existingFinishedIds.slice(-500),
    allTime: emptyBucket(),
    daily: {},
    byEngine: {}
  };
  saveRawStats(fresh, dataDir);
  return getUsageStats(dataDir);
}

/* ================= Task State Persistence ================= */

export function readState(dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const empty = { version: 1, updatedAt: Date.now(), tasks: [] };
  const raw = readJsonSafe(stateFile, { useBackup: true });
  if (!raw || !Array.isArray(raw.tasks)) return empty;
  return {
    version: 1,
    updatedAt: Number(raw.updatedAt) || Date.now(),
    tasks: raw.tasks
  };
}

export function writeState(state, dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const tasks = Array.isArray(state.tasks) ? state.tasks.slice(0, MAX_RECENT_TASKS) : [];
  const next = {
    version: 1,
    updatedAt: Date.now(),
    tasks
  };
  atomicWriteJson(stateFile, next, { keepBackup: true });
  if (Math.random() < 0.05) cleanupStaleTmpFiles(dataDir);
  return next;
}

export function upsertTask(taskRecord, dataDir = resolveDataDir()) {
  const state = readState(dataDir);
  const idx = state.tasks.findIndex(t => t.id === taskRecord.id);
  const existing = idx >= 0 ? state.tasks[idx] : null;

  const rawFinal = typeof taskRecord.finalText === 'string' ? taskRecord.finalText : '';
  const cappedFinal = rawFinal.length > MAX_STORED_FINAL_TEXT
    ? `${rawFinal.slice(0, MAX_STORED_FINAL_TEXT)}\n\n...[输出过长，状态缓存已截断，共 ${rawFinal.length} 字符]`
    : rawFinal;

  const copy = {
    ...taskRecord,
    finalText: cappedFinal,
    timeline: Array.isArray(taskRecord.timeline)
      ? taskRecord.timeline.slice(-MAX_TIMELINE_ITEMS)
      : [],
    updatedAt: Date.now()
  };

  // Never allow a delayed in-flight snapshot to resurrect a task already in a terminal state ('stopped'/'completed'/'failed')
  if (
    existing &&
    existing.status !== 'running' &&
    copy.status === 'running' &&
    (copy.startedAt || 0) <= (existing.startedAt || 0)
  ) {
    copy.status = existing.status;
    copy.phase = existing.phase || existing.status;
    copy.finishedAt = existing.finishedAt || copy.updatedAt;
    copy.durationMs = Math.max(0, copy.finishedAt - (copy.startedAt || copy.finishedAt));
    if (existing.error) copy.error = existing.error;
    if (existing.finalText && !copy.finalText) copy.finalText = existing.finalText;
  }

  if (idx >= 0) {
    state.tasks[idx] = copy;
  } else {
    state.tasks.unshift(copy);
  }
  state.tasks.sort((a, b) => {
    const aRun = a.status === 'running' ? 1 : 0;
    const bRun = b.status === 'running' ? 1 : 0;
    if (aRun !== bRun) return bRun - aRun;
    return (b.startedAt || 0) - (a.startedAt || 0);
  });
  writeState(state, dataDir);

  if (copy.status !== 'running') {
    try { recordTaskStats(copy, dataDir); } catch {}
  }

  return copy;
}

export function getTask(idOrSession, dataDir = resolveDataDir()) {
  const key = String(idOrSession || '').trim();
  if (!key) return null;
  const state = readState(dataDir);
  const byId = state.tasks.find(t => t.id === key);
  if (byId) return byId;
  return state.tasks.find(t => t.sessionId === key) || null;
}

export function clearFinishedTasks(dataDir = resolveDataDir()) {
  const state = readState(dataDir);
  // Ensure finished tasks are flushed into stats.json before clearing from task list
  for (const task of state.tasks) {
    if (task && task.status !== 'running') {
      try { recordTaskStats(task, dataDir); } catch {}
    }
  }
  const running = state.tasks.filter(t => t.status === 'running');
  writeState({ ...state, tasks: running }, dataDir);
  return running.length;
}

export function reconcileStaleTasks(dataDir = resolveDataDir()) {
  const state = readState(dataDir);
  let changed = false;
  const now = Date.now();
  for (const task of state.tasks) {
    if (task.status !== 'running') continue;
    const ageMs = now - (task.updatedAt || task.startedAt || now);
    const totalRunMs = now - (task.startedAt || now);
    const alive = task.pid ? isProcessAlive(task.pid) : (ageMs < 15_000);
    if ((!alive && ageMs > 4_000) || totalRunMs > 3_900_000) {
      task.status = 'failed';
      task.phase = 'failed';
      task.finishedAt = task.finishedAt || now;
      task.durationMs = Math.max(0, task.finishedAt - (task.startedAt || task.finishedAt));
      task.error = task.error || (totalRunMs > 3_900_000 ? 'Worker exceeded maximum lifetime.' : 'Worker process exited unexpectedly.');
      try { recordTaskStats(task, dataDir); } catch {}
      changed = true;
    }
  }
  if (changed) writeState(state, dataDir);
  return state;
}
