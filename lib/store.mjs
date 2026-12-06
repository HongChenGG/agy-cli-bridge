import {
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
    settingsFile: join(dataDir, 'settings.json')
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

function atomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, text, 'utf8');
    try {
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, text, 'utf8');
      try { unlinkSync(tmpPath); } catch {}
    }
  } catch {
    try { unlinkSync(tmpPath); } catch {}
    writeFileSync(filePath, text, 'utf8');
  }
}

export function readSettings(dataDir = resolveDataDir()) {
  const { settingsFile } = getStatePaths(dataDir);
  const defaults = {
    defaultEngine: 'dsh',
    defaultPermission: 'workspace-write',
    autoSyncDshHeadless: true
  };
  if (!existsSync(settingsFile)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(settingsFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return {
      defaultEngine: ['dsh', 'pi', 'codex', 'claude', 'opencode'].includes(parsed.defaultEngine)
        ? parsed.defaultEngine
        : defaults.defaultEngine,
      defaultPermission: ['read-only', 'workspace-write', 'full-access'].includes(parsed.defaultPermission)
        ? parsed.defaultPermission
        : defaults.defaultPermission,
      autoSyncDshHeadless: parsed.autoSyncDshHeadless !== false
    };
  } catch {
    return defaults;
  }
}

export function writeSettings(patch, dataDir = resolveDataDir()) {
  const { settingsFile } = getStatePaths(dataDir);
  const next = { ...readSettings(dataDir) };
  if (patch && typeof patch === 'object') {
    if (['dsh', 'pi', 'codex', 'claude', 'opencode'].includes(patch.defaultEngine)) {
      next.defaultEngine = patch.defaultEngine;
    }
    if (['read-only', 'workspace-write', 'full-access'].includes(patch.defaultPermission)) {
      next.defaultPermission = patch.defaultPermission;
    }
    if (typeof patch.autoSyncDshHeadless === 'boolean') {
      next.autoSyncDshHeadless = patch.autoSyncDshHeadless;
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

export function readState(dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const empty = { version: 1, updatedAt: Date.now(), tasks: [] };
  if (!existsSync(stateFile)) return empty;
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!raw || !Array.isArray(raw.tasks)) return empty;
    return {
      version: 1,
      updatedAt: Number(raw.updatedAt) || Date.now(),
      tasks: raw.tasks
    };
  } catch {
    return empty;
  }
}

export function writeState(state, dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const tasks = Array.isArray(state.tasks) ? state.tasks.slice(0, MAX_RECENT_TASKS) : [];
  const next = {
    version: 1,
    updatedAt: Date.now(),
    tasks
  };
  atomicWriteJson(stateFile, next);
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

  // Never allow an in-flight worker snapshot to overwrite an external 'stopped' terminal state back to 'running'
  if (existing && existing.status === 'stopped' && copy.status === 'running') {
    copy.status = 'stopped';
    copy.phase = 'stopped';
    copy.finishedAt = existing.finishedAt || copy.updatedAt;
    copy.durationMs = Math.max(0, copy.finishedAt - (copy.startedAt || copy.finishedAt));
    copy.error = existing.error || 'Stopped by user.';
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
  return copy;
}

export function getTask(idOrSession, dataDir = resolveDataDir()) {
  const key = String(idOrSession || '').trim();
  if (!key) return null;
  const state = readState(dataDir);
  // 1. Exact taskId match first
  const byId = state.tasks.find(t => t.id === key);
  if (byId) return byId;
  // 2. SessionId match: prefer running task, then newest startedAt (state.tasks is already sorted running-first, newest-first)
  return state.tasks.find(t => t.sessionId === key) || null;
}

export function clearFinishedTasks(dataDir = resolveDataDir()) {
  const state = readState(dataDir);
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
      changed = true;
    }
  }
  if (changed) writeState(state, dataDir);
  return state;
}
