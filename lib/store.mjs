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
import { fileURLToPath } from 'node:url';

export const MAX_RECENT_TASKS = 50;
export const MAX_TIMELINE_ITEMS = 60;
export const MAX_STORED_FINAL_TEXT = 64_000;
export const VALID_ENGINES = Object.freeze(['dsh', 'pi', 'codex', 'claude', 'opencode', 'gemini', 'acp']);
export const VALID_ROUTING_MODES = Object.freeze(['smart', 'delegate', 'manual']);
export const VALID_DSH_EFFORTS = Object.freeze(['', 'off', 'low', 'medium', 'high', 'xhigh']);

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RULES_PATH = join(PLUGIN_ROOT, 'rules', 'AGENTS.md');

// Conservative reference pricing (USD per 1M tokens) for rough cost visibility
const REF_PRICING_PER_M = Object.freeze({
  dsh: { input: 0.28, cacheRead: 0.028, output: 0.42 },
  pi: { input: 0.28, cacheRead: 0.028, output: 0.42 },
  codex: { input: 1.25, cacheRead: 0.125, output: 10.0 },
  claude: { input: 3.0, cacheRead: 0.3, output: 15.0 },
  opencode: { input: 0.5, cacheRead: 0.05, output: 1.5 },
  gemini: { input: 1.25, cacheRead: 0.125, output: 5.0 },
  acp: { input: 0.5, cacheRead: 0.05, output: 1.5 }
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

function sanitizeEngineModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const eng of VALID_ENGINES) {
    if (typeof raw[eng] === 'string') {
      const clean = raw[eng].replace(/[\r\n]+/g, '').trim().slice(0, 160);
      if (clean) out[eng] = clean;
    }
  }
  return out;
}

function sanitizeFavoriteModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const eng of VALID_ENGINES) {
    if (Array.isArray(raw[eng])) {
      const seen = new Set();
      const list = [];
      for (const item of raw[eng]) {
        const clean = String(item || '').replace(/[\r\n]+/g, '').trim().slice(0, 160);
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          list.push(clean);
          if (list.length >= 8) break;
        }
      }
      if (list.length) out[eng] = list;
    }
  }
  return out;
}

export function readSettings(dataDir = resolveDataDir()) {
  const { settingsFile } = getStatePaths(dataDir);
  const defaults = {
    defaultEngine: 'dsh',
    defaultPermission: 'workspace-write',
    autoSyncDshHeadless: true,
    routingMode: 'smart',
    autoEscalate: true,
    fastEngine: '',
    fastModel: '',
    heavyEngine: '',
    heavyModel: '',
    dshReasoningEffort: '',
    engineModels: {},
    favoriteModels: {},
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
    routingMode: VALID_ROUTING_MODES.includes(parsed.routingMode)
      ? parsed.routingMode
      : defaults.routingMode,
    autoEscalate: parsed.autoEscalate !== false,
    fastEngine: VALID_ENGINES.includes(parsed.fastEngine) ? parsed.fastEngine : '',
    fastModel: typeof parsed.fastModel === 'string' ? parsed.fastModel.replace(/[\r\n]+/g, '').trim().slice(0, 160) : '',
    heavyEngine: VALID_ENGINES.includes(parsed.heavyEngine) ? parsed.heavyEngine : '',
    heavyModel: typeof parsed.heavyModel === 'string' ? parsed.heavyModel.replace(/[\r\n]+/g, '').trim().slice(0, 160) : '',
    dshReasoningEffort: VALID_DSH_EFFORTS.includes(parsed.dshReasoningEffort)
      ? parsed.dshReasoningEffort
      : '',
    engineModels: sanitizeEngineModels(parsed.engineModels),
    favoriteModels: sanitizeFavoriteModels(parsed.favoriteModels),
    lastWorkspaces: Array.isArray(parsed.lastWorkspaces)
      ? parsed.lastWorkspaces.filter(w => typeof w === 'string' && w.trim()).slice(0, 8)
      : []
  };
}

export function buildRoutingPolicy(settings = {}) {
  const mode = VALID_ROUTING_MODES.includes(settings?.routingMode) ? settings.routingMode : 'smart';
  const defaultEngine = VALID_ENGINES.includes(settings?.defaultEngine) ? settings.defaultEngine : 'dsh';
  const fastEngine = VALID_ENGINES.includes(settings?.fastEngine) ? settings.fastEngine : defaultEngine;
  const heavyEngine = VALID_ENGINES.includes(settings?.heavyEngine) ? settings.heavyEngine : defaultEngine;
  const defaultModel = typeof settings?.engineModels?.[defaultEngine] === 'string' ? settings.engineModels[defaultEngine].trim() : '';
  const fastModel = typeof settings?.fastModel === 'string' ? settings.fastModel.trim() : '';
  const heavyModel = typeof settings?.heavyModel === 'string' ? settings.heavyModel.trim() : '';
  const autoEscalate = settings?.autoEscalate !== false;
  const unifiedExecutor = (fastEngine === heavyEngine) && (fastModel === heavyModel);
  const execEngine = heavyEngine || defaultEngine;
  const execModel = heavyModel || (typeof settings?.engineModels?.[execEngine] === 'string' ? settings.engineModels[execEngine].trim() : '') || defaultModel;
  const execDesc = `${execEngine.toUpperCase()}${execModel ? ` (${execModel})` : ''}`;
  const fastDesc = `${fastEngine.toUpperCase()}${fastModel ? ` (${fastModel})` : ''}`;
  const heavyDesc = `${heavyEngine.toUpperCase()}${heavyModel ? ` (${heavyModel})` : ''}`;

  if (mode === 'manual') {
    return {
      mode,
      autoEscalate,
      unifiedExecutor,
      defaultEngine,
      fastEngine,
      fastModel,
      heavyEngine,
      heavyModel,
      summary: '仅手动派发：平时由主模型亲自编码，仅在点名或手动派发时调用本地 CLI',
      webPrompt: [
        '你是全栈主程。默认直接阅读并分析问题；仅当我在对话中明确要求调用本地 CLI（如 dsh / codex / pi / claude）跑代码或测试时，才调用 cli-bridge 的 cli_worker_run（传入绝对路径 cwd），完成后用 cli_workspace_diff({ cwd }) 复核 git diff。'
      ].join('\n')
    };
  }

  if (mode === 'delegate') {
    return {
      mode,
      autoEscalate,
      unifiedExecutor: true,
      defaultEngine,
      fastEngine,
      fastModel,
      heavyEngine,
      heavyModel,
      summary: `省额全派：主脑负责蓝图规划与 diff 验收 · 编码与测试全程统一交 ${execDesc} 同会话执行${autoEscalate ? ' · 干不了自动退回主脑' : ''}`,
      webPrompt: [
        '你是总架构师与代码验收官（Orchestrator）。接到编码任务时请严格按「一主一从 · 单编译器同会话」协作：',
        '1. 先用 filesystem 只读查看关键目录和核心代码，制定精确到文件与函数的修改蓝图；',
        `2. 多文件编码、重构、Lint 检查、单测编写与排错闭环，全程统一调用 cli-bridge.cli_worker_run 派发给唯一本地执行官 ${defaultEngine}（传入绝对路径 cwd；严禁把同一任务拆给两个 CLI 导致缓存归零与冲突；若返回 stillRunning: true，用 { taskId, waitOnly: true } 继续等待），不要在网页端逐行输出长文件；`,
        '3. 本地引擎完成后，调用 cli_workspace_diff({ cwd }) 查看 git diff 严格验收；如需微调传回原 sessionId 复用缓存续改；若返回 timedOut: true（仅触及单次时长上限而非崩溃），仅剩少量收尾由你自己顺手补完，剩余大批量任务则传回原 sessionId 续跑；若返回 escalated: true（本地模型干不了举手退回）或核心难点报错未解决，立即由你自己用 filesystem.write_file / edit_file 亲自接管收尾！'
      ].join('\n')
    };
  }

  if (unifiedExecutor) {
    return {
      mode: 'smart',
      autoEscalate,
      unifiedExecutor: true,
      defaultEngine,
      fastEngine,
      fastModel,
      heavyEngine,
      heavyModel,
      summary: `Orchestrator 主从协同：高难/单文件归主脑亲写 · 工程编码统一交 ${execDesc} 全程同会话执行${autoEscalate ? ' · 干不了自动退回主脑' : ''}`,
      webPrompt: [
        '你是总指挥官与核心主程（Orchestrator）。请严格按「一主一从 · 单一执行官连续缓存 + 遇难兜底」协作：',
        '1. 【由你自己直接写（用 filesystem.write_file / edit_file，不调 cli_worker_run）】：',
        '   - 用户明确要求“你直接写 / 不要外派”的任务；',
        '   - 独立的单文件创作（如单页 HTML 动画/可视化页面、独立脚本）、高审美前端设计、复杂核心算法/并发/疑难 Bug，以及 ≤ 40 行的局部顺手修改；',
        `2. 【统一派给唯一本地执行官（${execDesc}，严禁同一任务混用两个编译器）】：`,
        `   - 需求与蓝图定好后，多文件开发、样板代码、重构、Lint 修错与单测闭环，统一调用 cli-bridge.cli_worker_run({ engine: "${execEngine}", cwd, role, prompt }) 一次性交代完整步骤，后续追改务必传回原 sessionId 复用上下文缓存；`,
        '3. 【等待与兜底铁律】：返回 stillRunning: true 时必须用 { taskId: id, waitOnly: true } 继续等待（严禁重发 prompt）；若返回 timedOut: true（仅触及单次时长上限），先看 cli_workspace_diff，仅剩少量收尾由你自己直接补完，剩余批量工程则传回 sessionId 续跑；若返回 escalated: true（本地模型干不了请求接管）或非超时报错/硬骨头没啃下，立即停止外派，由你自己亲自接手完成！'
      ].join('\n')
    };
  }

  return {
    mode: 'smart',
    autoEscalate,
    unifiedExecutor: false,
    defaultEngine,
    fastEngine,
    fastModel,
    heavyEngine,
    heavyModel,
    summary: `Orchestrator 智能分级：高难/单文件归主脑 · 独立轻活走 ${fastDesc} · 主力开发走 ${heavyDesc}（同一任务严禁跨编译器拆活）${autoEscalate ? ' · 干不了退回主脑' : ''}`,
    webPrompt: [
      '你是总指挥官与核心主程（Orchestrator）。请按「主脑攻关规划 + 本地执行 + 遇难接管兜底」协作：',
      '1. 【由你自己直接写（用 filesystem.write_file / edit_file，不调 cli_worker_run）】：',
      '   - 用户明确要求“你直接写 / 不要外派”的任务；',
      '   - 独立的单文件创作（如单页 HTML 动画/可视化页面、独立脚本）、高审美前端设计、复杂核心算法/并发/疑难 Bug，以及 ≤ 40 行的局部修改；',
      '2. 【蓝图式派发本地 CLI（重要铁律：同一个任务全程固定用一个会话 sessionId，严禁把同一个活拆给两个编译器混干！）】：',
      `   - 仅完全独立的轻量杂活（独立小脚本、文档注释、单次样板） → cli_worker_run({ tier: "fast", cwd, role, prompt })（当前：${fastDesc}）；`,
      `   - 常规多文件开发、重构与跑测试闭环 → 全程统一调 cli_worker_run({ tier: "heavy", cwd, role, prompt })（当前：${heavyDesc}）；`,
      '3. 【等待与兜底铁律】：返回 stillRunning: true 时必须用 { taskId: id, waitOnly: true } 继续等待；若返回 timedOut: true（仅触及单次时长上限），先看 cli_workspace_diff，仅剩少量收尾由你自己直接补完，剩余批量工程则传回 sessionId 续跑；若返回 escalated: true（本地模型干不了请求接管）或非超时报错/硬骨头没啃下，立即停止外派，由你自己亲自接手完成！'
    ].join('\n')
  };
}

export function buildRoutingRulesMarkdown(settings = {}) {
  const policy = buildRoutingPolicy(settings);
  const fastDesc = `${policy.fastEngine}${policy.fastModel ? `（模型: ${policy.fastModel}）` : ''}`;
  const heavyDesc = `${policy.heavyEngine}${policy.heavyModel ? `（模型: ${policy.heavyModel}）` : ''}`;
  const execEngine = policy.heavyEngine || policy.defaultEngine;
  const execModel = policy.heavyModel || (typeof settings?.engineModels?.[execEngine] === 'string' ? settings.engineModels[execEngine].trim() : '');
  const execDesc = `${execEngine}${execModel ? `（模型: ${execModel}）` : ''}`;

  if (policy.mode === 'manual') {
    return [
      '# 驭码 CodePilot 协作规范（当前模式：仅手动派发）',
      '',
      '当本插件启用时，遵循以下协作规则：',
      '',
      '1. **默认主模型亲自执行**：日常架构设计、代码编写、调试修复与测试均由主模型直接完成，无需自动外派。',
      `2. **点名时派发本地 CLI**：当用户明确要求交给本地 CLI（如点名 \`dsh\` / \`pi\` / \`codex\` / \`claude\` / \`opencode\` / \`gemini\` / \`acp\` 或要求用驭码执行）时，通过 \`agy-cli-bridge_bridge\` 的 \`cli_worker_run\` 执行（未指定引擎时默认 \`${policy.defaultEngine}\`；交叉审查改动可传 \`preset: "review"\`）。`,
      '3. **非阻塞等待与验收**：若返回 `stillRunning: true`，使用 `cli_worker_run({ taskId, waitOnly: true })` 继续等待；完成后可用 `cli_workspace_diff` 复核。如需打开可视化监控或切换模型面板，请直接调用 `codepilot_dashboard`（传 `openBrowser: true` 可直接在浏览器弹出全屏面板，切勿输出在 VS Code 中失效的 `sidecar://` 链接）。',
      ''
    ].join('\n');
  }

  if (policy.mode === 'delegate') {
    return [
      '# 驭码 CodePilot 协作规范（当前模式：省额优先 · 单一执行官全派）',
      '',
      '当本插件启用时，采用「一主一从 · 单编译器连续缓存」省额协作模式：',
      '',
      '1. **主模型负责蓝图规划与把关**：先只读调研代码、制定清晰的修改蓝图；联网搜索、浏览器交互、图片生成及 1~3 行极小改动由主模型直接处理。',
      `2. **全程固定单一执行官（严禁跨编译器拆活）**：多文件开发、重构与「运行测试 → 排错 → 修复」闭环，统一通过 \`agy-cli-bridge_bridge\` 的 \`cli_worker_run\` 派发给本地执行官 \`${execDesc}\`；后续追改传回原 \`sessionId\` 复用 Prompt 缓存，绝不混用两个 CLI 工具干同一件事。`,
      '3. **遇难自动接管兜底（Escalation）**：若 `cli_worker_run` 返回 `stillRunning: true`，用 `{ taskId, waitOnly: true }` 继续等待；完成后调用 `cli_workspace_diff` 验收。若返回 `timedOut: true`（仅因任务量大触及单次时长上限），仅剩少量收尾由主模型顺手补完，剩余批量工程传回原 `sessionId` 续跑；一旦返回 `escalated: true`（本地模型干不了举手退回）或非超时报错/核心难点未修好，**立即由主模型亲自编码兜底完成**。',
      '4. **可视化监控与配置面板**：当用户需要查看实时进度、切换引擎模型或查看 Token 看板时，调用 `codepilot_dashboard`（传 `openBrowser: true` 可直接在浏览器弹出全屏面板，切勿输出在 VS Code 中失效的 `sidecar://` 链接）。',
      ''
    ].join('\n');
  }

  if (policy.unifiedExecutor) {
    return [
      '# 驭码 CodePilot 协作规范（当前模式：Orchestrator 主从协同 · 一主一从）',
      '',
      '当本插件启用时，采用对标官方 Orchestrator 的「主脑指挥兜底 + 单一本地执行官连续缓存」双核架构：',
      '',
      '1. **高难度攻关、单文件创作与顺手小改由主模型亲自完成**：',
      '   - 复杂系统架构、核心算法、并发/异步状态同步、诡异 Bug 根因定位、强耦合重构、高审美单页设计，由主模型亲自编码完成；',
      '   - 已读入上下文且 ≤ 25 行的顺手小改动，以及联网搜索、浏览器交互、图片生成，直接由主模型顺手完成。',
      `2. **工程落地全程固定交给唯一本地执行官（\`${execDesc}\`）**：`,
      `   - 需求与接口蓝图由主模型定好后，常规多文件开发、CRUD/样板代码、组件重构、Lint 修错与「跑测试 → 修复」闭环，统一调用 \`cli_worker_run({ engine: "${execEngine}", cwd, role, prompt })\` 一次性交代完整步骤；`,
      '   - **单编译器同会话铁律**：同一个需求严禁拆给两个不同的本地 CLI（避免上下文割裂、缓存归零与文件踩踏）；如需微调返工，传回原 `sessionId` 复用缓存续改。',
      '3. **干不了自动接管兜底（Escalation 闭环）**：',
      '   - 若返回 `stillRunning: true`，用 `cli_worker_run({ taskId, waitOnly: true })` 继续等待；完成后用 `cli_workspace_diff({ cwd })` 复核 `git diff`；',
      '   - **一旦返回 `escalated: true`（本地模型遇到硬骨头主动举手交回）、非超时报错失败，或验收发现本地模型改偏了核心逻辑，主模型必须立即停止外派，亲自接管把难题改完！**（若返回 `timedOut: true` 仅因任务量大触及单次时长上限，先看 `cli_workspace_diff`：仅剩少量收尾由主模型直接补完，剩余批量工程则传回原 `sessionId` 续跑。）如用户需打开驭码监控/配置面板，直接调用 `codepilot_dashboard`（传 `openBrowser: true` 可弹出浏览器全屏面板，切勿输出在 VS Code 中失效的 `sidecar://` 链接）。',
      ''
    ].join('\n');
  }

  return [
    '# 驭码 CodePilot 协作规范（当前模式：Orchestrator 智能分级 · 主脑指挥兜底 + 本地执行）',
    '',
    '当本插件启用时，主模型作为总指挥官（Orchestrator）调度本地 CLI，并在本地模型搞不定时亲自兜底：',
    '',
    '1. **高难度攻关与顺手小改由主模型亲自完成**：',
    '   - 复杂系统架构、核心算法、并发/异步状态同步、诡异 Bug 根因定位、强耦合重构、高审美单页设计，由主模型亲自编码完成；',
    '   - 已读入上下文且 ≤ 25 行的顺手小改动，以及联网搜索、浏览器交互、图片生成，直接由主模型顺手完成。',
    '2. **蓝图式派发本地 CLI（铁律：同一个任务全程固定同一引擎与 `sessionId`，严禁同一任务混用两个编译器）**：',
    `   - **独立轻量杂活（\`tier: "fast"\` → \`${fastDesc}\`）**：仅限完全独立的单次小杂活（独立脚本、文档注释、简单样板），调用 \`cli_worker_run({ tier: "fast", cwd, role, prompt })\` 派发；`,
    `   - **常规开发主力（\`tier: "heavy"\` → \`${heavyDesc}\`）**：边界清晰的模块开发、重构与「跑测试 → 修错」闭环，全程统一调用 \`cli_worker_run({ tier: "heavy", cwd, role, prompt })\` 派发并复用 \`sessionId\`。`,
    '3. **干不了自动接管兜底（Escalation 闭环）**：',
    '   - 若返回 `stillRunning: true`，用 `cli_worker_run({ taskId, waitOnly: true })` 继续等待；完成后用 `cli_workspace_diff({ cwd })` 复核 `git diff`；',
    '   - **一旦返回 `escalated: true`（本地模型遇到硬骨头主动举手交回）、非超时报错失败，或验收发现本地模型改偏了核心逻辑，主模型必须立即停止外派，亲自接管把难题改完！**（若返回 `timedOut: true` 仅因任务量大触及单次时长上限，先看 `cli_workspace_diff`：仅剩少量收尾由主模型直接补完，剩余批量工程则传回原 `sessionId` 续跑。）如用户需打开驭码监控/配置面板，直接调用 `codepilot_dashboard`（传 `openBrowser: true` 可弹出浏览器全屏面板，切勿输出在 VS Code 中失效的 `sidecar://` 链接）。',
    ''
  ].join('\n');
}

export function syncRoutingRuleFile(settings, rulesPath = DEFAULT_RULES_PATH) {
  const target = String(rulesPath || DEFAULT_RULES_PATH).trim();
  mkdirSync(dirname(target), { recursive: true });
  const md = buildRoutingRulesMarkdown(settings);
  writeFileSync(target, md, 'utf8');
  return target;
}

export function writeSettings(patch, dataDir = resolveDataDir(), { rulesPath = '' } = {}) {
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
    if (VALID_ROUTING_MODES.includes(patch.routingMode)) {
      next.routingMode = patch.routingMode;
    }
    if (typeof patch.autoEscalate === 'boolean') {
      next.autoEscalate = patch.autoEscalate;
    }
    if (patch.fastEngine === '' || VALID_ENGINES.includes(patch.fastEngine)) {
      next.fastEngine = patch.fastEngine;
    }
    if (typeof patch.fastModel === 'string') {
      next.fastModel = patch.fastModel.replace(/[\r\n]+/g, '').trim().slice(0, 160);
    }
    if (patch.heavyEngine === '' || VALID_ENGINES.includes(patch.heavyEngine)) {
      next.heavyEngine = patch.heavyEngine;
    }
    if (typeof patch.heavyModel === 'string') {
      next.heavyModel = patch.heavyModel.replace(/[\r\n]+/g, '').trim().slice(0, 160);
    }
    if (VALID_DSH_EFFORTS.includes(patch.dshReasoningEffort)) {
      next.dshReasoningEffort = patch.dshReasoningEffort;
    }
    if (patch.favoriteModels && typeof patch.favoriteModels === 'object' && !Array.isArray(patch.favoriteModels)) {
      const mergedFavs = { ...(next.favoriteModels || {}) };
      for (const eng of VALID_ENGINES) {
        if (Object.hasOwn(patch.favoriteModels, eng)) {
          if (Array.isArray(patch.favoriteModels[eng])) {
            mergedFavs[eng] = patch.favoriteModels[eng];
          } else {
            delete mergedFavs[eng];
          }
        }
      }
      next.favoriteModels = sanitizeFavoriteModels(mergedFavs);
    }
    if (patch.engineModels && typeof patch.engineModels === 'object' && !Array.isArray(patch.engineModels)) {
      const mergedModels = { ...(next.engineModels || {}) };
      const mergedFavs = { ...(next.favoriteModels || {}) };
      for (const eng of VALID_ENGINES) {
        if (!Object.hasOwn(patch.engineModels, eng)) continue;
        const val = typeof patch.engineModels[eng] === 'string'
          ? patch.engineModels[eng].replace(/[\r\n]+/g, '').trim().slice(0, 160)
          : '';
        if (val) {
          mergedModels[eng] = val;
          if (!patch.favoriteModels) {
            const prev = Array.isArray(mergedFavs[eng]) ? mergedFavs[eng] : [];
            mergedFavs[eng] = [val, ...prev.filter(x => x !== val)].slice(0, 8);
          }
        } else {
          delete mergedModels[eng];
        }
      }
      next.engineModels = sanitizeEngineModels(mergedModels);
      next.favoriteModels = sanitizeFavoriteModels(mergedFavs);
    }
    if (Array.isArray(patch.lastWorkspaces)) {
      next.lastWorkspaces = patch.lastWorkspaces
        .map(w => String(w || '').trim())
        .filter(Boolean)
        .slice(0, 8);
    }
  }
  atomicWriteJson(settingsFile, next);
  if (rulesPath || resolveDataDir('') === dataDir) {
    try { syncRoutingRuleFile(next, rulesPath || DEFAULT_RULES_PATH); } catch {}
  }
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
