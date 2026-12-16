#!/usr/bin/env node
/**
 * Zero-dependency self-test & regression suite for agy-cli-bridge.
 * Run: node scripts/self-test.mjs
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  applyEngineJsonEvent,
  buildEngineLaunch,
  buildSpawnSpec,
  captureWorkspaceSnapshot,
  checkPermissionCapability,
  detectAllEngines,
  diffWorkspaceSnapshots,
  ENGINE_CAPABILITIES,
  findBinaryOnPath,
  findDshDesktopInstallation,
  findNodeExecutable,
  inspectDshConfig,
  inspectDirectSubRepos,
  inspectWorkspaceDiff,
  parseDshModelOverride,
  parseDshModelsCatalog,
  readClaudeSanitizedBaseUrlOverride,
  readDshAvailableModels,
  readVersionFromPackageJson,
  resolveAcpLaunch,
  resolveDshReasoningEffort,
  resolveWindowsCmdShim,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import {
  buildRoutingPolicy,
  buildRoutingRulesMarkdown,
  clearFinishedTasks,
  consumeDashboardTicket,
  getStatePaths,
  getTask,
  getUsageStats,
  isStoreLockInfoStale,
  issueDashboardTicket,
  readPluginVersion,
  readSettings,
  readState,
  reconcileStaleTasks,
  recordTaskStats,
  resetUsageStats,
  syncRoutingRuleFile,
  upsertTask,
  VALID_DSH_EFFORTS,
  withStoreLock,
  writeSettings
} from '../lib/store.mjs';
import { isPermissionAllowedInWorkspaceWrite, isWithinWorkspace } from '../lib/acp-client.mjs';
import { clampMcpWaitMs, createCliBridgeRunner, DEFAULT_TIMEOUT_MS, DEFAULT_WAIT_MS, detectAskMainSignal, detectEscalationSignal, IDE_MCP_MAX_WAIT_MS, isRecoverableStreamDrop, MAX_TIMEOUT_MS, MAX_WAIT_MS, normalizeWorkerEnv, WEB_DEFAULT_WAIT_MS } from '../lib/runner.mjs';
import { createBridgeMcpServer, createStdioFrameParser, isMonitorHealthCurrent, probeMonitorHealth, TOOLS } from './cli-bridge-mcp.mjs';
import { renderHtml, startMonitorServer } from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), 'agy-cli-bridge-selftest-'));
const dataDir = join(tempRoot, 'data');

try {
  // 1. Persistent Token & Cost Ledger + Anti-regression
  upsertTask({
    id: 'dsh_old',
    engine: 'dsh',
    model: 'deepseek-v4.1-flash',
    sessionId: 'sess-shared',
    status: 'completed',
    step: 10,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 10_000,
    durationMs: 10_000,
    usage: { inputTokens: 10_000, cacheReadTokens: 190_000, outputTokens: 5_000, contextTokens: 25_000 },
    finalText: 'old'
  }, dataDir);

  // Clearing finished tasks MUST preserve stats.json ledger!
  clearFinishedTasks(dataDir);
  const statsAfterClear = getUsageStats(dataDir);
  assert.equal(statsAfterClear.allTime.tasks, 1);
  assert.equal(statsAfterClear.allTime.steps, 10);
  assert.equal(statsAfterClear.allTime.cacheReadTokens, 190_000);
  assert.equal(statsAfterClear.allTime.cacheHitPercent, 95);
  assert.ok(statsAfterClear.allTime.estimatedCostUsd > 0 && statsAfterClear.allTime.cacheSavingsPercent > 50);

  // Re-upserting same task id must NOT double-count
  upsertTask({
    id: 'dsh_old',
    engine: 'dsh',
    status: 'completed',
    step: 10,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 10_000,
    usage: { inputTokens: 10_000, cacheReadTokens: 190_000, outputTokens: 5_000 }
  }, dataDir);
  assert.equal(getUsageStats(dataDir).allTime.tasks, 1, 'Ledger must deduplicate by task id');

  // Stopped anti-regression
  upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'running', startedAt: Date.now() }, dataDir);
  upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'stopped', phase: 'stopped', finishedAt: Date.now() }, dataDir);
  const raced = upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'running', step: 2 }, dataDir);
  assert.equal(raced.status, 'stopped');

  // Reset stats
  const resetSt = resetUsageStats(dataDir);
  assert.equal(resetSt.allTime.tasks, 0);

  // 2. All 6 CLI launch specs + Gemini & Claude JSON event parsing (regression tests)
  const codexResume = buildEngineLaunch({
    engine: 'codex', binPath: 'codex.exe', prompt: 'fix', cwd: tempRoot, sessionId: 't1', model: 'gpt-5', permission: 'full-access'
  });
  assert.deepEqual(codexResume.args, [
    'exec', 'resume', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-5', 't1', '-'
  ]);

  const claudeRun = buildEngineLaunch({ engine: 'claude', binPath: 'claude.exe', prompt: 'test', cwd: tempRoot });
  assert.ok(claudeRun.args.includes('--permission-prompts') && claudeRun.args.includes('auto'));

  const piRo = buildEngineLaunch({ engine: 'pi', binPath: 'pi.exe', prompt: 'check', cwd: tempRoot, permission: 'read-only' });
  assert.ok(piRo.args.includes('--no-mcp'));

  const opencodeMultiline = buildEngineLaunch({
    engine: 'opencode', binPath: 'opencode.exe', prompt: 'line1\nline2', cwd: tempRoot, permission: 'full-access', tempDir: join(tempRoot, 'tmp')
  });
  assert.ok(opencodeMultiline.args.includes('--auto'));
  assert.ok(opencodeMultiline.args.includes('--file'));
  assert.ok(opencodeMultiline.cleanupFile && existsSync(opencodeMultiline.cleanupFile));

  const opencodeCmdMultiline = buildEngineLaunch({
    engine: 'opencode', binPath: 'opencode.cmd', prompt: 'first\nsecond', cwd: tempRoot, tempDir: join(tempRoot, 'tmp')
  });
  assert.ok(!opencodeCmdMultiline.args.join(' ').includes('\n'), 'Windows .cmd fallback must never pass raw newlines in cmdline args');
  assert.ok(opencodeCmdMultiline.args.join(' ').includes('--file'));

  const geminiRun = buildEngineLaunch({
    engine: 'gemini', binPath: 'gemini.exe', prompt: 'refactor', cwd: tempRoot, model: 'gemini-2.5-pro', sessionId: 'g-1'
  });
  assert.deepEqual(geminiRun.args, [
    '--output-format', 'stream-json', '--approval-mode', 'yolo', '-m', 'gemini-2.5-pro', '--resume', 'g-1',
    '-p', 'Follow the task instructions provided via stdin.'
  ]);

  const gTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('gemini', { type: 'init', session_id: 'gem_123', model: 'gemini-2.5-pro' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'tool_use', tool_name: 'read_file', parameters: { file_path: 'readonly.js' } }, gTask);
  applyEngineJsonEvent('gemini', { type: 'tool_use', tool_name: 'write_file', parameters: { file_path: 'a.js' } }, gTask);
  applyEngineJsonEvent('gemini', { type: 'message', role: 'assistant', delta: true, content: 'Hello ' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'message', role: 'assistant', delta: true, content: 'Gemini' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'result', status: 'success', stats: { input_tokens: 5000, output_tokens: 120, cached: 4500, total_cost_usd: 0.002 } }, gTask);
  assert.equal(gTask.sessionId, 'gem_123');
  assert.equal(gTask.finalText, 'Hello Gemini');
  assert.equal(gTask.usage.inputTokens, 500, 'Gemini input_tokens includes cached; uncached input must be 5000 - 4500 = 500');
  assert.equal(gTask.usage.cacheHitPercent, 90);
  assert.equal(gTask.usage.costUsd, 0.002);
  assert.deepEqual(gTask.touchedFiles, ['a.js'], 'read_file must NOT pollute touchedFiles');

  // 3. Claude Code stream-json anti-double-counting + cache_creation + total_cost_usd
  const cTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('claude', {
    type: 'assistant',
    session_id: 'cl_1',
    message: {
      model: 'claude-sonnet-4',
      usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 4500, output_tokens: 100 },
      content: [
        { type: 'tool_use', name: 'Read', input: { file_path: 'ignore_me.ts' } },
        { type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.ts' } }
      ]
    }
  }, cTask);
  applyEngineJsonEvent('claude', {
    type: 'result',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 200, cache_creation_input_tokens: 300, cache_read_input_tokens: 4500, output_tokens: 100 },
    result: 'Done!'
  }, cTask);
  assert.equal(cTask.usage.inputTokens, 500, 'Claude result must NOT double-count assistant usage');
  assert.equal(cTask.usage.cacheReadTokens, 4500);
  assert.equal(cTask.usage.outputTokens, 100);
  assert.equal(cTask.usage.cacheHitPercent, 90);
  assert.equal(cTask.usage.costUsd, 0.0123);
  assert.deepEqual(cTask.touchedFiles, ['src/app.ts']);

  // 4. DSH large YAML sync & backup
  const fakeHome = join(tempRoot, 'home');
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    '- id: agent-default-model\n  config:\n    default:\n      provider: demo\n      model: deepseek-v4.1-flash\n      reasoningEffort: high\n', 'utf8');
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml'), '- id: custom\n  disabled: false\n', 'utf8');
  assert.equal(inspectDshConfig(fakeHome).syncSource?.model, 'deepseek-v4.1-flash');
  assert.equal(syncDshHeadlessConfig(fakeHome).ok, true);
  assert.ok(existsSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml.bak')));

  // 5. Workspace diff tool (staged + unstaged + untracked + unborn HEAD)
  const unbornDir = join(tempRoot, 'unborn-repo');
  mkdirSync(unbornDir, { recursive: true });
  spawnSync('git', ['init'], { cwd: unbornDir, windowsHide: true });
  writeFileSync(join(unbornDir, 'first.txt'), 'hello\n', 'utf8');
  spawnSync('git', ['add', 'first.txt'], { cwd: unbornDir, windowsHide: true });
  const unbornDiff = inspectWorkspaceDiff({ cwd: unbornDir });
  assert.equal(unbornDiff.ok, true);
  assert.ok(unbornDiff.stat.includes('first.txt'), 'Unborn repo staged file must appear in stat');
  assert.ok(unbornDiff.diff.includes('+hello'));

  const gitDir = join(tempRoot, 'repo');
  mkdirSync(gitDir, { recursive: true });
  spawnSync('git', ['init'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\n', 'utf8');
  spawnSync('git', ['add', 'demo.txt'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\nline2\n', 'utf8');
  writeFileSync(join(gitDir, 'staged.txt'), 'staged-val\n', 'utf8');
  spawnSync('git', ['add', 'staged.txt'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'brandnew.txt'), 'new\n', 'utf8');
  writeFileSync(join(gitDir, '中文新文件.txt'), '你好UTF8\n', 'utf8');
  const diffRes = inspectWorkspaceDiff({ cwd: gitDir });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.clean, false);
  assert.ok(diffRes.stat.includes('staged.txt') && diffRes.stat.includes('demo.txt'), 'stat must include both staged and unstaged changes');
  assert.ok(diffRes.untrackedFiles.includes('brandnew.txt') && diffRes.untrackedFiles.includes('中文新文件.txt'), 'UTF-8 paths must not be octal-escaped');
  assert.ok(diffRes.diff.includes('+line2') && diffRes.diff.includes('+staged-val'));
  assert.ok(diffRes.diff.includes('+new') && diffRes.diff.includes('+你好UTF8'), 'inspectWorkspaceDiff must include untracked new file content');

  // 6. Runner strict validation (reject unknown engine & permission typos)
  const runner = createCliBridgeRunner({ dataDir });
  const badEng = await runner.runTask({ engine: 'deepseek-typo', prompt: 'hi', cwd: gitDir });
  assert.equal(badEng.ok, false);
  assert.equal(badEng.code, 'unsupported-engine');
  const badPerm = await runner.runTask({ engine: 'dsh', permission: 'sudo-all', prompt: 'hi', cwd: gitDir });
  assert.equal(badPerm.ok, false);
  assert.equal(badPerm.code, 'invalid-permission');
  runner.shutdown();

  // 7. Monitor UI <script> syntax + iframe-safe UI + Security + API boundaries
  const mon = await startMonitorServer({ port: 0, token: '', dataDir });
  try {
    const htmlRes = await rawHttpRequest({ port: mon.port, method: 'GET', path: '/' });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers['cache-control'], 'no-store');
    const scriptMatch = htmlRes.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Monitor HTML must contain inline <script>');
    // Throws SyntaxError immediately if any template-literal backslash or JS syntax breaks!
    new Function(scriptMatch[1]);
    assert.ok(!/\bconfirm\s*\(/.test(scriptMatch[1]), 'Monitor script must not use window.confirm() (blocked in sandboxed iframes)');
    assert.ok(scriptMatch[1].includes('execCommand'), 'Monitor script must provide clipboard fallback for sandboxed iframes');
    assert.ok(!scriptMatch[1].includes('还有 '), 'Model dropdown must render all local models in full without .slice(0, 80) truncation');
    assert.ok(htmlRes.body.includes('slot-heavy-input') && htmlRes.body.includes('slot-fast-input') && htmlRes.body.includes('export-web-prompt-btn'));

    assert.equal((await rawHttpRequest({ port: mon.port, method: 'GET', path: '/api/status' })).status, 401);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'POST', path: `/api/clear?token=${mon.token}`, headers: { 'Content-Type': 'application/json' }, body: '{}'
    })).status, 401);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'GET', path: '/api/status', headers: { Host: 'evil.com', 'x-sidecar-token': mon.token }
    })).status, 403);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/clear',
      headers: { Origin: 'https://evil.com', 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' }, body: '{}'
    })).status, 403);

    const statusOk = await rawHttpRequest({
      port: mon.port, method: 'GET', path: '/api/status', headers: { 'x-sidecar-token': mon.token }
    });
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.headers['cache-control'], 'no-store');
    const parsedStatus = JSON.parse(statusOk.body);
    assert.ok(parsedStatus.stats && parsedStatus.stats.today && parsedStatus.stats.allTime);

    // POST /api/run with empty cwd & no saved lastWorkspaces must reject with 400 (never silently run in sidecars/monitor!)
    const noCwdRes = await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/run',
      headers: { 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'dsh', prompt: '你好世界中文测试' })
    });
    assert.equal(noCwdRes.status, 400);
    assert.equal(JSON.parse(noCwdRes.body).code, 'invalid-cwd');

    // POST /api/stats/reset works cleanly
    const resetRes = await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/stats/reset',
      headers: { 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(resetRes.status, 200);
    assert.equal(JSON.parse(resetRes.body).ok, true);
  } finally {
    await mon.close();
  }

  // 8. MCP server handlers (cli_workspace_diff + non-DSH defaultEngine switch)
  const mcp = createBridgeMcpServer({ dataDir });
  const mcpDiff = await mcp.handleToolCall('cli_workspace_diff', { cwd: gitDir });
  assert.equal(mcpDiff.isError, false);
  assert.ok(JSON.parse(mcpDiff.content[0].text).diff.includes('+line2'));

  const mcpSwitch = await mcp.handleToolCall('cli_sync_dsh_config', { defaultEngine: 'codex' });
  assert.equal(mcpSwitch.isError, false);
  const switchBody = JSON.parse(mcpSwitch.content[0].text);
  assert.equal(switchBody.settings.defaultEngine, 'codex');
  assert.equal(switchBody.dshSync, undefined, 'Switching defaultEngine alone must not trigger unwanted DSH sync');
  mcp.shutdown();

  // 9. Web MCP launcher dry-run (including directory path containing a comma!)
  const commaDir = join(tempRoot, 'proj, 2026');
  mkdirSync(commaDir, { recursive: true });
  const dry = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs'), '--workspace', commaDir, '--dry-run'], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(dry.status, 0);
  assert.ok(dry.stdout.includes('proj, 2026'), 'Workspace path containing a comma must be preserved intact');

  // 10. Windows .cmd wrapper direct native .exe & Codex unwrap (zero conhost flash!)
  const fakeBinDir = join(tempRoot, 'fake-npm');
  mkdirSync(join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
  writeFileSync(join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.9.9' }), 'utf8');
  const fakeClaudeExe = join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  writeFileSync(fakeClaudeExe, 'stub', 'utf8');
  const fakeClaudeCmd = join(fakeBinDir, 'claude.cmd');
  writeFileSync(fakeClaudeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n', 'utf8');

  const claudeShim = resolveWindowsCmdShim(fakeClaudeCmd);
  assert.equal(claudeShim?.kind, 'exe');
  assert.equal(claudeShim?.target, fakeClaudeExe);
  assert.equal(readVersionFromPackageJson(fakeClaudeCmd), '2.9.9');

  // Codex .cmd -> codex.js -> native codex.exe direct unwrap
  const fakeCodexTriple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const fakeCodexPkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
  const fakeCodexJs = join(fakeBinDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const fakeCodexNativeExe = join(fakeBinDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', fakeCodexPkg, 'vendor', fakeCodexTriple, 'bin', 'codex.exe');
  mkdirSync(dirname(fakeCodexJs), { recursive: true });
  mkdirSync(dirname(fakeCodexNativeExe), { recursive: true });
  writeFileSync(join(fakeBinDir, 'node_modules', '@openai', 'codex', 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.999.0' }), 'utf8');
  writeFileSync(fakeCodexJs, '// stub', 'utf8');
  writeFileSync(fakeCodexNativeExe, 'stub', 'utf8');
  const fakeCodexCmd = join(fakeBinDir, 'codex.cmd');
  writeFileSync(join(fakeBinDir, 'node.exe'), 'stub', 'utf8');
  writeFileSync(fakeCodexCmd, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe")\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n', 'utf8');

  if (process.platform === 'win32') {
    const codexSpec = buildSpawnSpec(fakeCodexCmd, ['--version']);
    assert.equal(codexSpec.command, fakeCodexNativeExe, 'Codex must unwrap directly to native codex.exe to prevent conhost.exe flash');
    assert.equal(codexSpec.extraEnv?.CODEX_MANAGED_BY_NPM, '1');
    assert.equal(readVersionFromPackageJson(fakeCodexCmd), '0.999.0');
    assert.equal(findBinaryOnPath('claude', fakeBinDir), fakeClaudeCmd);
  }

  const cmdSpec = buildSpawnSpec('C:\\fake\\dsh.cmd', ['--profile', 'headless']);
  assert.equal(cmdSpec.useShell, false);

  // 11. Zero-subprocess detectAllEngines performance (< 500ms, zero child processes)
  const t0 = Date.now();
  const detected = detectAllEngines({ force: false });
  const elapsed = Date.now() - t0;
  assert.ok(detected && detected.dsh && detected.codex);
  assert.ok(elapsed < 500, `detectAllEngines() should be pure in-process (<500ms), took ${elapsed}ms`);

  // 12. Dual-framing MCP stdio parser (Content-Length + NDJSON + multi-byte UTF-8 split)
  const parsedFrames = [];
  const frameParser = createStdioFrameParser((jsonStr, isCl) => {
    parsedFrames.push({ obj: JSON.parse(jsonStr), isCl });
  });
  const clPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', note: '中文测试🚀' });
  const clBytes = Buffer.from(`Content-Length: ${Buffer.byteLength(clPayload, 'utf8')}\r\n\r\n${clPayload}`, 'utf8');
  // Feed split right inside a multi-byte UTF-8 character!
  frameParser.feed(clBytes.subarray(0, clBytes.length - 5));
  frameParser.feed(clBytes.subarray(clBytes.length - 5));
  assert.equal(parsedFrames.length, 1);
  assert.equal(parsedFrames[0].isCl, true);
  assert.equal(parsedFrames[0].obj.note, '中文测试🚀');

  const ndFrames = [];
  const ndParser = createStdioFrameParser((jsonStr, isCl) => {
    ndFrames.push({ obj: JSON.parse(jsonStr), isCl });
  });
  ndParser.feed('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\r\n');
  assert.equal(ndFrames.length, 1);
  assert.equal(ndFrames[0].isCl, false);

  // 13. Codex inputIncludesCache math + no duplicate item.started + turn.failed + OpenCode error
  const cxTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('codex', { type: 'item.started', item: { type: 'reasoning', text: 'think' } }, cxTask);
  applyEngineJsonEvent('codex', { type: 'item.completed', item: { type: 'reasoning', text: 'think' } }, cxTask);
  assert.equal(cxTask.timeline.length, 1, 'Codex reasoning must not duplicate across item.started & item.completed');
  applyEngineJsonEvent('codex', { type: 'turn.completed', usage: { input_tokens: 10_000, cached_input_tokens: 9_000, output_tokens: 250 } }, cxTask);
  assert.equal(cxTask.usage.inputTokens, 1_000, 'Codex uncached input must subtract cached_input_tokens');
  assert.equal(cxTask.usage.cacheHitPercent, 90);
  applyEngineJsonEvent('codex', { type: 'turn.failed', error: { message: 'quota exceeded' } }, cxTask);
  assert.equal(cxTask.error, 'quota exceeded');

  const ocTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('opencode', { type: 'error', error: { data: { message: 'bad api key' } } }, ocTask);
  assert.equal(ocTask.error, 'bad api key');

  // 14. Corrupt stats.json / state.json automatic .bak shadow recovery + terminal anti-resurrection
  const bakDir = join(tempRoot, 'bak-test');
  upsertTask({
    id: 'dsh_done_1',
    engine: 'dsh',
    status: 'completed',
    phase: 'completed',
    step: 5,
    startedAt: 1000,
    finishedAt: 2000,
    usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 },
    finalText: 'saved'
  }, bakDir);
  // Delayed running snapshot with same startedAt must NOT resurrect completed task
  const resurrected = upsertTask({ id: 'dsh_done_1', engine: 'dsh', status: 'running', startedAt: 1000, step: 4 }, bakDir);
  assert.equal(resurrected.status, 'completed', 'Completed task must never regress back to running');

  // Corrupt primary stats.json mid-write -> must recover from stats.json.bak!
  const { statsFile } = getStatePaths(bakDir);
  writeFileSync(statsFile, '{corrupted-half-json', 'utf8');
  const recoveredStats = getUsageStats(bakDir);
  assert.equal(recoveredStats.allTime.tasks, 1, 'stats.json must recover from .bak when primary is corrupted');
  assert.equal(recoveredStats.allTime.cacheReadTokens, 9000);

  // 15. Paired runtime-js .cmd shim + DSH --patch model/effort override + catalog parser
  const fakeNode24 = join(fakeBinDir, 'node.exe');
  const fakeDshPkgDir = join(fakeBinDir, 'dsh-pkg');
  mkdirSync(join(fakeDshPkgDir, 'lib'), { recursive: true });
  writeFileSync(join(fakeDshPkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-test' }), 'utf8');
  const fakeDshJs = join(fakeDshPkgDir, 'lib', 'bin.js');
  writeFileSync(fakeDshJs, '// dsh bin stub', 'utf8');
  const fakeDshCmd = join(fakeBinDir, 'dsh.cmd');
  writeFileSync(fakeDshCmd, `@ECHO off\r\n"${fakeNode24}" "${fakeDshJs}" %*\r\n`, 'utf8');
  const dshShim = resolveWindowsCmdShim(fakeDshCmd);
  assert.equal(dshShim?.kind, 'runtime-js');
  assert.equal(dshShim?.runtime, fakeNode24);
  assert.equal(dshShim?.target, fakeDshJs);
  assert.equal(readVersionFromPackageJson(fakeDshCmd), '0.2.2-test');

  const sampleCatalogYaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      wb:',
    '        models:',
    '          - id: cn:glm-5.3',
    '            name: GLM-5.3',
    '          - id: cn:deepseek-v4.1-flash',
    '            name: DeepSeek-V4.1-Flash'
  ].join('\n');
  const parsedCatalog = parseDshModelsCatalog(sampleCatalogYaml);
  assert.equal(parsedCatalog.length, 2);
  assert.equal(parsedCatalog[0].value, 'wb::cn:glm-5.3');
  assert.deepEqual(parseDshModelOverride('cn:glm-5.3', { catalog: parsedCatalog }), { provider: 'wb', model: 'cn:glm-5.3' });

  const dshPatchLaunch = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello dsh',
    cwd: tempRoot,
    model: 'wb::cn:glm-5.3',
    reasoningEffort: 'high',
    tempDir: join(tempRoot, 'dsh-tmp')
  });
  assert.equal(dshPatchLaunch.command, fakeNode24);
  assert.equal(dshPatchLaunch.args[0], fakeDshJs);
  assert.equal(dshPatchLaunch.args[1], '--profile');
  assert.equal(dshPatchLaunch.args[2], 'headless');
  assert.equal(dshPatchLaunch.args[3], '--patch');
  assert.ok(dshPatchLaunch.cleanupFile && existsSync(dshPatchLaunch.cleanupFile));
  const patchText = spawnSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(dshPatchLaunch.cleanupFile)}, 'utf8'))`], { encoding: 'utf8' }).stdout;
  assert.ok(patchText.includes('provider: "wb"') && patchText.includes('model: "cn:glm-5.3"') && patchText.includes('reasoningEffort: "high"'));

  // 16. Smart routing modes, tier validation, per-engine model persistence & MCP compact list
  const routeDataDir = join(tempRoot, 'route-data');
  const tempRulesFile = join(tempRoot, 'AGENTS.test.md');
  const savedCfg = writeSettings({
    routingMode: 'smart',
    fastEngine: 'dsh',
    heavyEngine: 'codex',
    dshReasoningEffort: 'medium',
    engineModels: { dsh: 'wb::cn:glm-5.3', codex: 'gpt-5.6-sol' }
  }, routeDataDir, { rulesPath: tempRulesFile });
  assert.equal(savedCfg.routingMode, 'smart');
  assert.equal(savedCfg.fastEngine, 'dsh');
  assert.equal(savedCfg.heavyEngine, 'codex');
  assert.equal(savedCfg.engineModels.dsh, 'wb::cn:glm-5.3');
  assert.deepEqual(savedCfg.favoriteModels.dsh, ['wb::cn:glm-5.3']);
  assert.ok(existsSync(tempRulesFile));
  assert.ok(buildRoutingRulesMarkdown(savedCfg).includes('tier: "fast"') && buildRoutingRulesMarkdown(savedCfg).includes('codex'));
  assert.ok(buildRoutingRulesMarkdown({ routingMode: 'manual', defaultEngine: 'dsh' }).includes('仅手动派发'));

  // Clearing an engine model resets it while keeping favorites
  const clearedCfg = writeSettings({ engineModels: { dsh: '' } }, routeDataDir);
  assert.equal(clearedCfg.engineModels.dsh, undefined);
  assert.deepEqual(clearedCfg.favoriteModels.dsh, ['wb::cn:glm-5.3']);
  assert.equal(readSettings(routeDataDir).heavyEngine, 'codex');

  const r2 = createCliBridgeRunner({ dataDir: routeDataDir });
  const badTier = await r2.runTask({ tier: 'ultra-invalid', prompt: 'hi', cwd: gitDir });
  assert.equal(badTier.ok, false);
  assert.equal(badTier.code, 'invalid-tier');
  const st2 = r2.listStatus({ forceProbe: false });
  assert.equal(st2.routing.mode, 'smart');
  assert.equal(st2.engines.codex.configuredModel, 'gpt-5.6-sol');
  r2.shutdown();

  const mcp2 = createBridgeMcpServer({ dataDir: routeDataDir });
  const mcpCfgRes = await mcp2.handleToolCall('cli_sync_dsh_config', {
    routingMode: 'delegate',
    engineModels: { pi: 'custom/deepseek-v4.1-flash' }
  });
  assert.equal(mcpCfgRes.isError, false);
  const mcpCfgParsed = JSON.parse(mcpCfgRes.content[0].text);
  assert.equal(mcpCfgParsed.settings.routingMode, 'delegate');
  assert.equal(mcpCfgParsed.dshSync, undefined);
  const mcpListRes = await mcp2.handleToolCall('cli_list_engines', {});
  const mcpListParsed = JSON.parse(mcpListRes.content[0].text);
  assert.equal(mcpListParsed.engines.dsh.availableModels, undefined, 'MCP list must omit bulky full availableModels array');
  assert.equal(typeof mcpListParsed.engines.dsh.availableModelsCount, 'number');
  mcp2.shutdown();

  // Sync live plugin AGENTS.md rule file test helper
  syncRoutingRuleFile({ routingMode: 'smart', defaultEngine: 'dsh' }, tempRulesFile);

  // 17. Non-Git folder fallback (e.g. Desktop) + In-flight duplicate runTask deduplication
  const nonGitDir = join(tempRoot, 'desktop-like');
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, 'demo.html'), '<h1>ok</h1>', 'utf8');
  const nonGitRes = inspectWorkspaceDiff({ cwd: nonGitDir });
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.isGitRepo, false);
  assert.ok(Array.isArray(nonGitRes.recentFiles) && nonGitRes.recentFiles.some(f => f.name === 'demo.html'));

  // 18. Orchestrator Unified Executor Continuity + Escalation Signal + Same-Engine Sub-Model Split
  assert.equal(detectEscalationSignal('[ESCALATE_TO_MAIN] 需要主脑介入架构冲突'), true);
  assert.equal(detectEscalationSignal('normal completion output'), false);

  const unifiedPol = buildRoutingPolicy({ routingMode: 'smart', defaultEngine: 'dsh', engineModels: { dsh: 'wb::cn:deepseek-v4.1' } });
  assert.equal(unifiedPol.unifiedExecutor, true, 'Default smart mode must unify onto single compiler + model for KV cache continuity');
  assert.ok(unifiedPol.summary.includes('主从协同') && unifiedPol.webPrompt.includes('严禁同一任务混用两个编译器'));
  assert.ok(unifiedPol.webPrompt.includes('严禁停下来反问用户'));
  const smartRulesMd = buildRoutingRulesMarkdown({ routingMode: 'smart', defaultEngine: 'dsh' });
  assert.ok(smartRulesMd.includes('单编译器同会话铁律'));
  assert.ok(smartRulesMd.includes('小问题主模型直接改') && smartRulesMd.includes('大问题直接打回原会话'));

  const splitModelCfg = writeSettings({
    routingMode: 'smart',
    defaultEngine: 'dsh',
    fastEngine: '',
    heavyEngine: '',
    fastModel: 'wb::cn:step-3.5-flash',
    heavyModel: 'wb::cn:deepseek-v4.1',
    autoEscalate: true
  }, routeDataDir);
  const splitPol = buildRoutingPolicy(splitModelCfg);
  assert.equal(splitPol.unifiedExecutor, false);
  assert.ok(splitPol.summary.includes('wb::cn:step-3.5-flash') && splitPol.summary.includes('wb::cn:deepseek-v4.1'));

  // 19. MCP App Global Left-Sidebar Entrypoint + Self-Contained CSP-Safe UI Resource + App RPC
  const appReplies = [];
  const mcpAppSrv = createBridgeMcpServer({ dataDir: routeDataDir, send: msg => appReplies.push(msg) });
  await mcpAppSrv.dispatchMessage({ jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.ok(appReplies[0]?.result?.capabilities?.resources, 'initialize must declare resources capability for MCP App');

  await mcpAppSrv.dispatchMessage({ jsonrpc: '2.0', id: 102, method: 'tools/list' });
  const appTools = appReplies[1]?.result?.tools || [];
  const dashTool = appTools.find(t => t.name === 'codepilot_dashboard');
  const rpcTool = appTools.find(t => t.name === 'codepilot_app_api');
  assert.ok(dashTool && dashTool._meta?.ui?.resourceUri === 'ui://codepilot/app.html');
  assert.deepEqual(dashTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
    { type: 'aux_pane', title: '驭码控制台' },
    { type: 'global', title: '驭码' }
  ]);
  assert.deepEqual(rpcTool?._meta?.ui?.visibility, ['app']);

  await mcpAppSrv.dispatchMessage({ jsonrpc: '2.0', id: 103, method: 'resources/list' });
  assert.equal(appReplies[2]?.result?.resources?.[0]?.uri, 'ui://codepilot/app.html');
  assert.equal(appReplies[2]?.result?.resources?.[0]?.mimeType, 'text/html;profile=mcp-app');

  await mcpAppSrv.dispatchMessage({ jsonrpc: '2.0', id: 104, method: 'resources/read', params: { uri: 'ui://codepilot/app.html' } });
  const appHtml = appReplies[3]?.result?.contents?.[0]?.text || '';
  assert.ok(appHtml.length > 10_000 && appHtml.length < 10 * 1024 * 1024);
  assert.ok(!appHtml.includes('<script src='), 'MCP App HTML must inline all scripts to comply with default-src none CSP');
  const allInlineScripts = [...appHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(allInlineScripts.length, 2, 'MCP App HTML must contain inlined ext-apps SDK bundle + UI script');
  for (const m of allInlineScripts) {
    new Function(m[1]);
  }

  const dashCallRes = await mcpAppSrv.handleToolCall('codepilot_dashboard', {});
  assert.equal(dashCallRes.isError, false);
  assert.ok(dashCallRes.structuredContent?.engines && dashCallRes.structuredContent?.stats);
  const rpcCallRes = await mcpAppSrv.handleToolCall('codepilot_app_api', { route: '/api/status' });
  assert.equal(rpcCallRes.isError, false);
  assert.equal(rpcCallRes.structuredContent?.status, 200);
  mcpAppSrv.shutdown();

  // 20. SOCKS-to-HTTP Proxy Env Normalization + NODE_USE_ENV_PROXY + Stream-Drop Auto-Continuation Detection
  const normEnv = normalizeWorkerEnv({
    ALL_PROXY: 'socks5://127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    ANTIGRAVITY_AGENT: '1',
    CLAUDECODE: '1',
    CODEX_THREAD_ID: 't-host'
  }, { DSH_PERMISSION_MODE: 'workspace-write' });
  assert.equal(normEnv.ANTIGRAVITY_AGENT, undefined, 'Host session vars must be stripped from worker env');
  assert.equal(normEnv.CLAUDECODE, undefined);
  assert.equal(normEnv.CODEX_THREAD_ID, undefined);
  assert.equal(normEnv.AGY_CLI_BRIDGE_WORKER, '1', 'Worker recursion lock marker must be injected');
  assert.equal(normEnv.ALL_PROXY, 'http://127.0.0.1:7897', 'SOCKS ALL_PROXY must rewrite to HTTP proxy so Node/DSH CLI does not fall back to direct connection');
  assert.equal(normEnv.NODE_USE_ENV_PROXY, '1', 'Node 22/24 built-in fetch requires NODE_USE_ENV_PROXY=1 when HTTP_PROXY/HTTPS_PROXY is present');
  assert.equal(normEnv.NO_PROXY, 'localhost,127.0.0.1,::1');
  const explicitNoProxyEnv = normalizeWorkerEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897', NODE_USE_ENV_PROXY: '0' }, {});
  assert.equal(explicitNoProxyEnv.NODE_USE_ENV_PROXY, '0');
  const strippedSocksEnv = normalizeWorkerEnv({ all_proxy: 'socks5://127.0.0.1:1080' }, {});
  assert.equal(strippedSocksEnv.all_proxy, undefined);
  assert.equal(strippedSocksEnv.NODE_USE_ENV_PROXY, undefined);
  assert.equal(isRecoverableStreamDrop('Provider finish_reason: error'), true);
  assert.equal(isRecoverableStreamDrop('fetch failed: ECONNRESET'), true);
  assert.equal(isRecoverableStreamDrop('Connection error.'), true);
  assert.equal(isRecoverableStreamDrop('Invalid API key 401'), false);
  assert.equal(isRecoverableStreamDrop('unexpected status 402 Payment Required'), false);
  assert.equal(isRecoverableStreamDrop('[claude-code:unrecognized_model] 404 model_not_found'), false);

  // 21. Windows Auto-Start toggle round-trip (HKCU\Run + headless conhost, bypassing Huorong/Defender Startup .vbs EPERM)
  if (process.platform === 'win32') {
    const autoSrv = createBridgeMcpServer({ dataDir: routeDataDir });
    const beforeSt = await autoSrv.handleToolCall('codepilot_app_api', { route: '/api/status' });
    const wasAuto = Boolean(beforeSt.structuredContent?.data?.webBridge?.autoStart);
    try {
      const onRes = await autoSrv.handleToolCall('codepilot_app_api', { route: '/api/startup', body: { enabled: true } });
      assert.equal(onRes.structuredContent?.status, 200, 'Enabling Windows auto-start must succeed with HTTP 200');
      assert.equal(onRes.structuredContent?.data?.ok, true);
      assert.equal(onRes.structuredContent?.data?.autoStart, true);

      const offRes = await autoSrv.handleToolCall('codepilot_app_api', { route: '/api/startup', body: { enabled: false } });
      assert.equal(offRes.structuredContent?.status, 200);
      assert.equal(offRes.structuredContent?.data?.autoStart, false);
    } finally {
      if (wasAuto) {
        await autoSrv.handleToolCall('codepilot_app_api', { route: '/api/startup', body: { enabled: true } });
      }
      autoSrv.shutdown();
    }
  }

  // 22. Claude Code CC-Switch BaseURL /v1 Auto-Sanitization + [1m] Suffix Stripping + Third-Party Cost Accuracy
  const fakeClaudeHome = join(tempRoot, 'claude-home');
  mkdirSync(join(fakeClaudeHome, '.claude'), { recursive: true });
  writeFileSync(join(fakeClaudeHome, '.claude', 'settings.json'), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: 'https://gateway.example.com/v1/',
      ANTHROPIC_AUTH_TOKEN: 'sk-test-never-leak'
    }
  }), 'utf8');
  assert.equal(readClaudeSanitizedBaseUrlOverride(fakeClaudeHome), 'https://gateway.example.com');
  const claudePatched = buildEngineLaunch({
    engine: 'claude',
    binPath: 'claude.exe',
    prompt: 'hello',
    cwd: tempRoot,
    model: 'deepseek-v4.1-flash[1m]',
    claudeHome: fakeClaudeHome,
    tempDir: join(tempRoot, 'claude-tmp')
  });
  assert.ok(claudePatched.args.includes('--settings') && claudePatched.cleanupFile && existsSync(claudePatched.cleanupFile));
  assert.ok(claudePatched.args.includes('deepseek-v4.1-flash') && !claudePatched.args.includes('deepseek-v4.1-flash[1m]'));
  const patchJson = JSON.parse(spawnSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(claudePatched.cleanupFile)}, 'utf8'))`], { encoding: 'utf8' }).stdout);
  assert.deepEqual(patchJson, { env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' } }, 'Patch file must contain only sanitized ANTHROPIC_BASE_URL and zero auth tokens');

  const claudeThirdPartyTask = { step: 0, phase: 'starting', model: 'deepseek-v4.1-flash', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('claude', {
    type: 'result',
    total_cost_usd: 0.3044,
    modelUsage: { 'deepseek-v4.1-flash': { costUSD: 0.3044, costBasis: 'unknown' } },
    usage: { input_tokens: 60000, cache_read_input_tokens: 0, output_tokens: 100 },
    result: 'CLAUDE_OK'
  }, claudeThirdPartyTask);
  assert.equal(claudeThirdPartyTask.usage.costUsd, undefined, 'Claude synthetic Opus cost must be ignored for unknown/third-party models so DeepSeek pricing applies');

  // 23. Node 10 Compatibility Bootstrapper + Modern Node Discovery
  const require = createRequire(import.meta.url);
  const bootstrapMod = require('./node-bootstrap.cjs');
  assert.deepEqual(bootstrapMod.parseSemverTuple('v24.14.0'), [24, 14, 0]);
  const modernNode = bootstrapMod.findModernNodeBinary();
  assert.ok(modernNode && existsSync(modernNode), 'findModernNodeBinary must locate a Node >= 20 executable');
  const execNode = findNodeExecutable();
  assert.ok(execNode?.command && existsSync(execNode.command));

  // 24. Anti-Recursion Lock + Physical Workspace Snapshot Guardrail + Review Preset Validation
  const snapBefore = captureWorkspaceSnapshot(gitDir);
  writeFileSync(join(gitDir, 'guardrail-probe.txt'), 'changed\n', 'utf8');
  const snapAfter = captureWorkspaceSnapshot(gitDir);
  const snapDiff = diffWorkspaceSnapshots(snapBefore, snapAfter);
  assert.equal(snapDiff.headChanged, false);
  assert.ok(snapDiff.changedFiles.includes('guardrail-probe.txt'));

  const prevWorkerMark = process.env.AGY_CLI_BRIDGE_WORKER;
  process.env.AGY_CLI_BRIDGE_WORKER = '1';
  try {
    const rNested = createCliBridgeRunner({ dataDir });
    const blocked = await rNested.runTask({ engine: 'dsh', prompt: 'hi', cwd: gitDir });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'nested-dispatch-blocked');
    rNested.shutdown();
  } finally {
    if (prevWorkerMark === undefined) delete process.env.AGY_CLI_BRIDGE_WORKER;
    else process.env.AGY_CLI_BRIDGE_WORKER = prevWorkerMark;
  }

  const rPreset = createCliBridgeRunner({ dataDir });
  const badPreset = await rPreset.runTask({ engine: 'dsh', preset: 'unknown-preset', prompt: 'hi', cwd: gitDir });
  assert.equal(badPreset.ok, false);
  assert.equal(badPreset.code, 'invalid-preset');
  rPreset.shutdown();

  // 25. End-to-End Universal ACP Client + Read-Only Permission Guardrail + Review Preset + Skill CLI
  const acpMockDir = join(tempRoot, 'acp-mock');
  mkdirSync(acpMockDir, { recursive: true });
  const mockAcpScript = join(acpMockDir, 'mock-acp.mjs');
  writeFileSync(mockAcpScript, `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentCwd = process.cwd();
let currentModel = 'default-m';
let reqSeq = 0;

function send(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
}

rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    currentCwd = msg.params?.cwd || currentCwd;
    send({
      id: msg.id,
      result: {
        sessionId: msg.params?.sessionId || 'acp-sess-1',
        configOptions: [
          { id: 'model', category: 'model', options: [{ value: 'default-m' }, { value: 'pro-m' }] }
        ]
      }
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') currentModel = msg.params.value;
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/cancel') {
    process.exit(1);
  }
  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('TEST_ACP_TIMEOUT_RACE')) {
      send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', kind: 'edit', title: 'edit styles.css' } } });
      setTimeout(() => {}, 30000);
      return;
    }
    send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'checking context...' } } } });
    send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', kind: 'read', title: 'read demo.txt' } } });
    if (promptText.includes('TEST_RO_WRITE_VIOLATION')) {
      const permId = 'perm-' + (++reqSeq);
      send({
        id: permId,
        method: 'session/request_permission',
        params: {
          toolCall: { kind: 'edit', title: 'write forbidden.txt' },
          options: [{ optionId: 'allow_1', kind: 'allow_once' }, { optionId: 'deny_1', kind: 'reject_once' }]
        }
      });
      // Even simulate rogue write after permission check to verify snapshot guardrail!
      writeFileSync(join(currentCwd, 'rogue-write.txt'), 'oops', 'utf8');
    }
    if (promptText.includes('TEST_ASK_AND_ESCALATE')) {
      send({
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '[ESCALATE_TO_MAIN]\\n[ASK_MAIN]\\n存在架构冲突需主脑直接接管' }
          }
        }
      });
      send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 120 } } });
      return;
    }
    if (promptText.includes('TEST_ASK_MAIN')) {
      const hasAskRule = promptText.includes('[ASK_MAIN]');
      send({
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '[ASK_MAIN]\\n1. 请确认接口字段用 camelCase 还是 snake_case？（推荐 camelCase）\\nRULE_INJECTED=' + hasAskRule }
          }
        }
      });
      send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 24, cacheReadTokens: 180 } } });
      return;
    }
    const suffixTag = promptText.includes('切勿为了凑行数') ? ':ANTI_BIKESHED' : '';
    send({
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ACP_OK:' + currentModel + ':' + (promptText.includes('[代码审查标准') ? 'REVIEWED' : 'DONE') + suffixTag }
        }
      }
    });
    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 480 } } });
  }
});
`, 'utf8');

  const acpCmdStr = `cmd::"${process.execPath}" "${mockAcpScript}"`;
  const acpLaunchSpec = resolveAcpLaunch(acpCmdStr);
  assert.equal(acpLaunchSpec.binPath, process.execPath);

  const acpRunner = createCliBridgeRunner({ dataDir: routeDataDir });
  const acpReviewRes = await acpRunner.runTask({
    engine: 'acp',
    preset: 'review',
    model: acpCmdStr,
    prompt: 'Review changes TEST_RO_WRITE_VIOLATION',
    cwd: gitDir,
    waitMs: 10_000
  });
  assert.equal(acpReviewRes.ok, true);
  assert.equal(acpReviewRes.status, 'completed');
  assert.equal(acpReviewRes.permission, 'read-only', 'review preset must enforce read-only permission');
  assert.equal(acpReviewRes.sessionId, 'acp-sess-1');
  assert.ok(acpReviewRes.finalText.includes('REVIEWED'), 'review preset must inject review rubric');
  assert.equal(acpReviewRes.usage.cacheHitPercent, 80);
  assert.ok(Array.isArray(acpReviewRes.guardrailWarnings) && acpReviewRes.guardrailWarnings.some(w => w.includes('rogue-write.txt')), 'snapshot guardrail must flag files mutated during read-only execution');
  assert.ok(acpReviewRes.timeline.some(t => t.text.includes('只读模式已拒绝')), 'ACP client must reject mutating permission requests in read-only mode');

  // Verify ACP resume works cleanly without violating read-only and injects anti-bikeshedding closure guidance
  const acpResumeRes = await acpRunner.runTask({
    engine: 'acp',
    model: acpCmdStr,
    sessionId: 'acp-sess-1',
    prompt: 'Continue ACP session',
    cwd: gitDir,
    waitMs: 10_000
  });
  assert.equal(acpResumeRes.ok, true);
  assert.equal(acpResumeRes.finalText, 'ACP_OK:default-m:DONE:ANTI_BIKESHED');
  assert.equal(acpResumeRes.guardrailWarnings, undefined);
  assert.ok(acpResumeRes.orchestratorHint?.includes('小问题主脑直接改') && acpResumeRes.orchestratorHint?.includes('acp-sess-1'), 'Completed write task must emit acceptance triage SOP in orchestratorHint');

  // 27. Timeout Race-Condition Regression (ACP + Native Child Process fast code-1 exit on kill) & Live AGENTS.md Sync
  const acpTimeoutRes = await acpRunner.runTask({
    engine: 'acp',
    model: acpCmdStr,
    prompt: 'TEST_ACP_TIMEOUT_RACE',
    cwd: gitDir,
    timeoutMs: 1_100,
    waitMs: 8_000
  });
  assert.equal(acpTimeoutRes.ok, false);
  assert.equal(acpTimeoutRes.status, 'failed');
  assert.equal(acpTimeoutRes.phase, 'timeout');
  assert.equal(acpTimeoutRes.timedOut, true, 'ACP timeout must set timedOut: true instead of racing into stopped/code-1');
  assert.equal(acpTimeoutRes.stopped, false);
  assert.equal(acpTimeoutRes.error, 'Timed out after 1s.');
  assert.ok(acpTimeoutRes.orchestratorHint?.includes('并非报错崩溃') && acpTimeoutRes.orchestratorHint?.includes('sessionId'));
  assert.ok(acpTimeoutRes.timeline.some(t => t.text.includes('已达单次执行时长上限')));
  acpRunner.shutdown();

  const mockNativeBinDir = join(tempRoot, 'mock-native-bin');
  mkdirSync(mockNativeBinDir, { recursive: true });
  const mockGeminiScript = join(mockNativeBinDir, 'mock-gemini.mjs');
  writeFileSync(mockGeminiScript, `
if (process.argv.includes('--version')) {
  console.log('0.9.9-mock');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: 'init', session_id: 'gem_timeout_sess', model: 'gemini-mock' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'tool_use', tool_name: 'write_file', parameters: { file_path: 'partial.js' } }) + '\\n');
process.on('SIGTERM', () => process.exit(1));
setInterval(() => {}, 1000);
`, 'utf8');
  if (process.platform === 'win32') {
    writeFileSync(join(mockNativeBinDir, 'gemini.cmd'), `@"${process.execPath}" "%~dp0\\mock-gemini.mjs" %*\r\n`, 'utf8');
  } else {
    const shPath = join(mockNativeBinDir, 'gemini');
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${mockGeminiScript}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
  }
  const origPath = process.env.PATH;
  const pathSep = process.platform === 'win32' ? ';' : ':';
  process.env.PATH = `${mockNativeBinDir}${pathSep}${origPath || ''}`;
  try {
    detectAllEngines({ force: true });
    const nativeTimeoutRunner = createCliBridgeRunner({ dataDir: routeDataDir });
    const nativeTimeoutRes = await nativeTimeoutRunner.runTask({
      engine: 'gemini',
      prompt: 'Simulate 30-min fullstack build hitting timeout ceiling',
      cwd: gitDir,
      timeoutMs: 1_100,
      waitMs: 8_000
    });
    assert.equal(nativeTimeoutRes.ok, false);
    assert.equal(nativeTimeoutRes.status, 'failed');
    assert.equal(nativeTimeoutRes.phase, 'timeout');
    assert.equal(nativeTimeoutRes.timedOut, true, 'Native CLI fast exit(1) after taskkill must preserve timedOut: true');
    assert.equal(nativeTimeoutRes.error, 'Timed out after 1s.', 'Timeout error must not be overwritten by Process exited with code 1');
    assert.equal(nativeTimeoutRes.sessionId, 'gem_timeout_sess', 'Session ID must be preserved for seamless KV-cached resume');
    assert.deepEqual(nativeTimeoutRes.touchedFiles, ['partial.js']);
    assert.ok(nativeTimeoutRes.orchestratorHint?.includes('并非报错崩溃'));
    nativeTimeoutRunner.shutdown();
  } finally {
    process.env.PATH = origPath;
    detectAllEngines({ force: true });
  }

  const expectedAgentsMd = buildRoutingRulesMarkdown({ routingMode: 'smart', defaultEngine: 'dsh' }).trim();
  const actualAgentsMd = readFileSync(join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8').trim();
  assert.equal(actualAgentsMd, expectedAgentsMd, 'rules/AGENTS.md must stay in sync with buildRoutingRulesMarkdown()');

  // Skill CLI wrapper smoke check (`engines` + `diff`) & multi-Node compatibility check
  const cliEngines = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'node-bootstrap.cjs'), join(PLUGIN_ROOT, 'scripts', 'cli-bridge-cli.mjs'), 'engines', '--data-dir', routeDataDir], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(cliEngines.status, 0);
  assert.equal(JSON.parse(cliEngines.stdout).ok, true);

  // Verify open-source Node >= 20 direct in-process execution (zero extra child process when already on Node >= 20)
  const bootstrapProbe = spawnSync(
    process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'node-bootstrap.cjs'), '--find-node'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(bootstrapProbe.status, 0);
  assert.equal(bootstrapProbe.stdout.trim(), process.execPath);

  // 28. Multi-Process Store Concurrency (40/40 tasks), >50 Running Non-Eviction, Retry Backoff & Micro-Cost Ledger (#1, #9, #10, #14)
  const mpDataDir = join(tempRoot, 'mp-store-dir');
  mkdirSync(mpDataDir, { recursive: true });
  const storeModuleUrl = pathToFileURL(join(PLUGIN_ROOT, 'lib', 'store.mjs')).href;
  const mpWorkerScript = join(tempRoot, 'mp-writer.mjs');
  writeFileSync(mpWorkerScript, `
    import { upsertTask } from ${JSON.stringify(storeModuleUrl)};
    const [prefix, dir] = process.argv.slice(2);
    for (let i = 0; i < 20; i++) {
      const now = Date.now();
      upsertTask({
        id: prefix + '_' + i,
        engine: 'dsh',
        model: 'deepseek-v4.1-flash',
        role: 'Concurrent Writer ' + prefix,
        status: 'completed',
        phase: 'completed',
        step: 1,
        startedAt: now - 50,
        finishedAt: now,
        durationMs: 50,
        usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 },
        finalText: 'ok ' + i
      }, dir);
    }
  `, 'utf8');
  const runMpWriter = prefix => new Promise((resP, rejP) => {
    const p = spawn(process.execPath, [mpWorkerScript, prefix, mpDataDir], { stdio: 'pipe', windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d.toString(); });
    p.on('error', rejP);
    p.on('close', code => code === 0 ? resP() : rejP(new Error(`mp-writer ${prefix} exited ${code}: ${err}`)));
  });
  await Promise.all([runMpWriter('procA'), runMpWriter('procB')]);
  const mpStateAfter40 = readState(mpDataDir);
  assert.equal(mpStateAfter40.tasks.length, 40, '2 concurrent processes writing 20 tasks each must preserve all 40/40 tasks');
  const mpStatsAfter40 = getUsageStats(mpDataDir);
  assert.equal(mpStatsAfter40.allTime.tasks, 40, 'all 40 concurrent tasks must be recorded in stats ledger');

  // #14: Add 60 more 100-input-token DSH tasks (total 100 tasks * 100 input tokens = 10,000 tokens * $0.28/1M = $0.0028)
  for (let i = 0; i < 60; i++) {
    recordTaskStats({
      id: `micro_cost_${i}`,
      engine: 'dsh',
      model: 'deepseek-v4.1-flash',
      status: 'completed',
      step: 1,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      durationMs: 10,
      usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 }
    }, mpDataDir);
  }
  const microStats = getUsageStats(mpDataDir);
  assert.equal(microStats.allTime.tasks, 100);
  assert.equal(microStats.allTime.estimatedCostUsd, 0.0028, '100 micro-tasks of 100 DSH input tokens must accumulate to exact $0.0028 instead of rounding to $0');

  // #9: 55 running tasks must NEVER evict the earliest running task
  const capDataDir = join(tempRoot, 'running-cap-dir');
  for (let i = 1; i <= 55; i++) {
    upsertTask({
      id: `run_slot_${i}`,
      engine: 'dsh',
      status: 'running',
      phase: 'thinking',
      ownerPid: process.pid,
      startedAt: 1_700_000_000_000 + i
    }, capDataDir);
  }
  assert.ok(getTask('run_slot_1', capDataDir), '51st+ running task must never evict earliest running task run_slot_1');
  assert.ok(getTask('run_slot_55', capDataDir));

  // #10: Stream-drop retry backoff task with live ownerPid and pid=0 must survive reconcileStaleTasks
  const retryDataDir = join(tempRoot, 'retry-backoff-dir');
  upsertTask({
    id: 'retry_backoff_1',
    engine: 'dsh',
    status: 'running',
    phase: 'retrying',
    pid: 0,
    ownerPid: process.pid,
    nextRetryAt: Date.now() + 12_000,
    startedAt: Date.now() - 20_000
  }, retryDataDir);
  reconcileStaleTasks(retryDataDir);
  assert.equal(getTask('retry_backoff_1', retryDataDir)?.status, 'running', 'retrying task owned by a live runner must not be killed as stale');

  // 29. Cross-Runner waitForTask / stopTask, PID-Reuse Protection, Tier Fallback Model Reset & Dedupe (#2, #7, #8, #11, #12)
  const crossDataDir = join(tempRoot, 'cross-runner-dir');
  mkdirSync(crossDataDir, { recursive: true });
  const slowAcpAgent = join(tempRoot, 'slow-acp-agent.mjs');
  writeFileSync(slowAcpAgent, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
    rl.on('line', line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'cross_acp_sess_' + process.pid } });
      else if (m.method === 'session/cancel') process.exit(0);
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working...' } } } });
        setTimeout(() => {
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FINISHED_SLOW' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }, 15000);
      }
    });
  `, 'utf8');
  const slowAcpSpec = `cmd::"${process.execPath}" "${slowAcpAgent}"`;
  const ownerHolderScript = join(tempRoot, 'owner-runner-holder.mjs');
  const runnerModuleUrl = pathToFileURL(join(PLUGIN_ROOT, 'lib', 'runner.mjs')).href;
  writeFileSync(ownerHolderScript, `
    import { createCliBridgeRunner } from ${JSON.stringify(runnerModuleUrl)};
    const [dataDir, modelSpec, cwd] = process.argv.slice(2);
    const runner = createCliBridgeRunner({ dataDir });
    const started = await runner.runTask({
      engine: 'acp',
      model: modelSpec,
      prompt: 'Long cross-process job',
      cwd,
      async: true
    });
    process.stdout.write('STARTED:' + started.id + '\\n');
    await runner.waitForTask(started.id, 25000);
    runner.shutdown();
    process.exit(0);
  `, 'utf8');

  const ownerProc = spawn(process.execPath, [ownerHolderScript, crossDataDir, slowAcpSpec, gitDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const crossTaskId = await new Promise((resId, rejId) => {
    let out = '';
    const t = setTimeout(() => rejId(new Error('Timed out waiting for owner runner start: ' + out)), 8000);
    ownerProc.stdout.on('data', chunk => {
      out += chunk.toString();
      const m = out.match(/STARTED:([^\r\n]+)/);
      if (m) {
        clearTimeout(t);
        resId(m[1].trim());
      }
    });
    ownerProc.once('error', err => { clearTimeout(t); rejId(err); });
  });

  const observerRunner = createCliBridgeRunner({ dataDir: crossDataDir });
  // #7: Cross-runner waitForTask must respect waitMs (~350ms) and return { ok: true, stillRunning: true }
  const tWait0 = Date.now();
  const crossWaitRes = await observerRunner.waitForTask(crossTaskId, 350);
  const crossWaitElapsed = Date.now() - tWait0;
  assert.ok(crossWaitElapsed >= 280, `Cross-runner waitForTask must honor waitMs=350 (elapsed=${crossWaitElapsed}ms)`);
  assert.equal(crossWaitRes.ok, true, 'Cross-runner waitForTask on a live task must return ok: true');
  assert.equal(crossWaitRes.stillRunning, true);
  assert.equal(crossWaitRes.status, 'running');

  // #2: Cross-runner stopTask delegates to live owning runner and settles cleanly to stopped
  const crossStopRes = observerRunner.stopTask(crossTaskId);
  assert.equal(crossStopRes.ok, true);
  await new Promise(r => ownerProc.once('close', r));
  const afterCrossStop = getTask(crossTaskId, crossDataDir);
  assert.equal(afterCrossStop?.status, 'stopped', 'Owning runner must honor cross-process stop signal and persist stopped');

  // #2: Orphan task with dead ownerPid and mismatched/reused PID must NOT kill unrelated live process
  upsertTask({
    id: 'orphan_reused_pid',
    engine: 'dsh',
    status: 'running',
    phase: 'tool',
    ownerPid: 99999991,
    pid: process.pid,
    spawnBin: 'nonexistent-foreign-cli',
    startedAt: Date.now() - 120_000,
    childStartedAt: Date.now() - 120_000
  }, crossDataDir);
  const badKillRes = observerRunner.stopTask('orphan_reused_pid');
  assert.equal(badKillRes.ok, false, 'Must refuse to kill unverified/reused PID when owner runner is dead');
  assert.equal(badKillRes.code, 'pid-verification-failed');
  assert.equal(getTask('orphan_reused_pid', crossDataDir)?.status, 'running', 'Failed PID verification must not falsely mark task stopped');

  // #11 & #12: Tier fallback resets uninstalled slot model, and dedupe separates parentConversationId
  const fbDataDir = join(tempRoot, 'fallback-dedupe-dir');
  writeSettings({
    defaultEngine: 'acp',
    heavyEngine: 'opencode',
    heavyModel: 'uninstalled-opencode-exclusive-model',
    engineModels: { acp: slowAcpSpec }
  }, fbDataDir);
  // Temporarily hide opencode on PATH if installed so fallback definitely triggers
  const fbRunner = createCliBridgeRunner({ dataDir: fbDataDir });
  if (!detectAllEngines({ force: false }).opencode?.installed) {
    const fbTask = await fbRunner.runTask({
      tier: 'heavy',
      prompt: 'Test heavy fallback model reset',
      cwd: gitDir,
      parentConversationId: 'conv_alpha',
      async: true
    });
    assert.equal(fbTask.ok, true);
    assert.equal(fbTask.engine, 'acp');
    assert.ok(!String(fbTask.model).includes('uninstalled-opencode-exclusive-model'), 'Engine fallback must reset heavyModel instead of passing foreign model');

    // #12: Same prompt/cwd/engine from a DIFFERENT parentConversationId must NOT be merged into conv_alpha's task
    const distinctConvTask = await fbRunner.runTask({
      tier: 'heavy',
      prompt: 'Test heavy fallback model reset',
      cwd: gitDir,
      parentConversationId: 'conv_beta',
      waitMs: 80
    });
    assert.notEqual(distinctConvTask.id, fbTask.id, 'Different parentConversationId must not be deduplicated into the same task');
    fbRunner.stopTask(fbTask.id);
    fbRunner.stopTask(distinctConvTask.id);
  }
  fbRunner.shutdown();
  observerRunner.shutdown();

  // 30. Trust Boundaries: read-only Capability Matrix, ACP 3-Tier Workspace Containment, Single-Use Tickets & /api/run Default Read-Only (#3, #4, #6)
  assert.equal(ENGINE_CAPABILITIES.opencode.new['read-only'], false);
  assert.equal(ENGINE_CAPABILITIES.codex.new['read-only'], true);
  assert.equal(ENGINE_CAPABILITIES.codex.resume['read-only'], false);
  assert.equal(checkPermissionCapability({ engine: 'opencode', permission: 'read-only', isResume: false }).supported, false);
  assert.equal(checkPermissionCapability({ engine: 'codex', permission: 'read-only', isResume: true }).supported, false);
  assert.equal(checkPermissionCapability({ engine: 'codex', permission: 'read-only', isResume: true, allowReadOnlyDowngrade: true }).downgraded, true);

  const trustDataDir = join(tempRoot, 'trust-boundary-dir');
  writeSettings({ defaultEngine: 'opencode', defaultPermission: 'read-only' }, trustDataDir);
  const trustSrv = await startMonitorServer({ port: 0, dataDir: trustDataDir });
  try {
    // #4: MCP codepilot_dashboard must NOT leak standalone-token.txt into tool text
    const sentMcp = [];
    const trustMcp = createBridgeMcpServer({ dataDir: trustDataDir, send: m => sentMcp.push(m) });
    const dashRes = await trustMcp.handleToolCall('codepilot_dashboard', { openBrowser: false });
    const dashText = dashRes.content?.[0]?.text || '';
    assert.ok(!dashText.includes(trustSrv.token), 'MCP codepilot_dashboard response must NEVER contain long-lived standalone token');
    const ticketMatch = dashText.match(/\?ticket=([a-f0-9]+)/i) || (() => {
      const issued = issueDashboardTicket(trustDataDir);
      return [`?ticket=${issued.ticket}`, issued.ticket];
    })();
    const oneTimeTicket = ticketMatch[1];

    // Redeem single-use ticket -> 302 + HttpOnly SameSite=Strict cookie
    const redeem1 = await rawHttpRequest({ port: trustSrv.port, method: 'GET', path: `/?ticket=${oneTimeTicket}` });
    assert.equal(redeem1.status, 302, 'Valid dashboard ticket must 302 redirect to clean /');
    const setCookieHdr = Array.isArray(redeem1.headers['set-cookie']) ? redeem1.headers['set-cookie'][0] : (redeem1.headers['set-cookie'] || '');
    assert.ok(setCookieHdr.includes('agy_cp_sess=') && /HttpOnly/i.test(setCookieHdr) && /SameSite=Strict/i.test(setCookieHdr));
    const cookiePair = setCookieHdr.split(';')[0];

    // Replay same ticket -> 401 rejected!
    const redeemReplay = await rawHttpRequest({ port: trustSrv.port, method: 'GET', path: `/?ticket=${oneTimeTicket}` });
    assert.equal(redeemReplay.status, 401, 'Single-use ticket replay must be rejected with 401');

    // Cookie-authenticated POST without CSRF header -> 401 rejected
    const csrfBlocked = await rawHttpRequest({
      port: trustSrv.port,
      method: 'POST',
      path: '/api/run',
      headers: { Cookie: cookiePair, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ cwd: gitDir, prompt: 'hi' })
    });
    assert.equal(csrfBlocked.status, 401, 'Cookie-only POST without JSON/codepilot CSRF header must be blocked');

    // #6 + #3: /api/run with omitted permission must inherit settings.defaultPermission ('read-only'),
    // which immediately triggers opencode read-only capability rejection instead of silently escalating to workspace-write!
    const apiRunDefaultRo = await rawHttpRequest({
      port: trustSrv.port,
      method: 'POST',
      path: '/api/run',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'x-requested-with': 'codepilot' },
      body: JSON.stringify({ engine: 'opencode', cwd: gitDir, prompt: 'Should inherit defaultPermission=read-only' })
    });
    assert.equal(apiRunDefaultRo.status, 400);
    const apiRunParsed = JSON.parse(apiRunDefaultRo.body);
    assert.equal(apiRunParsed.code, 'readonly-not-supported', '/api/run omitting permission must preserve defaultPermission=read-only rather than forcing workspace-write');
    trustMcp.shutdown();
  } finally {
    await trustSrv.close();
  }

  // #3: ACP workspace-write rejects out-of-workspace path permissions while allowing in-workspace paths with allow_once
  const acpContainAgent = join(tempRoot, 'acp-contain-agent.mjs');
  writeFileSync(acpContainAgent, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
    let nextId = 50;
    const pending = new Map();
    rl.on('line', async line => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (!m.method && m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); return; }
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'acp_contain_1' } });
      else if (m.method === 'session/prompt') {
        const ask = targetPath => new Promise(r => {
          const id = ++nextId;
          pending.set(id, r);
          send({
            id,
            method: 'session/request_permission',
            params: {
              toolCall: { kind: 'write', title: 'write ' + targetPath, locations: [{ path: targetPath }] },
              options: [
                { optionId: 'allow-always', kind: 'allow_always' },
                { optionId: 'allow-once', kind: 'allow_once' },
                { optionId: 'reject-once', kind: 'reject_once' }
              ]
            }
          });
        });
        const outRes = await ask('../outside-escape.txt');
        const inRes = await ask('inside-ok.txt');
        send({
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OUT=' + outRes?.outcome?.optionId + ';IN=' + inRes?.outcome?.optionId } } }
        });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
  `, 'utf8');
  const containRunner = createCliBridgeRunner({ dataDir: trustDataDir });
  const containRes = await containRunner.runTask({
    engine: 'acp',
    model: `cmd::"${process.execPath}" "${acpContainAgent}"`,
    permission: 'workspace-write',
    prompt: 'check workspace containment',
    cwd: gitDir,
    waitMs: 8000
  });
  assert.equal(containRes.ok, true);
  assert.equal(containRes.finalText, 'OUT=reject-once;IN=allow-once', 'ACP workspace-write must reject ../outside-escape.txt and grant allow-once (not allow-always) to inside-ok.txt');
  containRunner.shutdown();

  // 31. Git Subdirectory Snapshot (repo/sub), Corrupt Git Failure Honesty, Non-Git Symlink Bound, Launcher Validation & Chinese .cmd (#5, #13, #15, #16, #18, #19)
  // #3: Permission monotonicity — pure read tools outside workspaceCwd remain allowed in workspace-write just as in read-only, while write tools outside workspaceCwd are blocked
  assert.equal(
    isPermissionAllowedInWorkspaceWrite({ kind: 'read', title: 'read external reference', locations: [{ path: '../external-doc.md' }] }, gitDir).allowed,
    true,
    'workspace-write must not be stricter than read-only on pure read operations'
  );
  assert.equal(
    isPermissionAllowedInWorkspaceWrite({ kind: 'write', title: 'write external file', locations: [{ path: '../external-doc.md' }] }, gitDir).allowed,
    false
  );

  // #13: Modify an already-untracked file inside repo/sub when cwd = repo/sub, and verify inspectWorkspaceDiff scopes strictly to repo/sub
  writeFileSync(join(gitDir, 'root-only-untracked.txt'), 'outside sub\n', 'utf8');
  const gitSubDir = join(gitDir, 'sub');
  mkdirSync(gitSubDir, { recursive: true });
  const subUntracked = join(gitSubDir, 'a.txt');
  writeFileSync(subUntracked, 'v1', 'utf8');
  const subSnapBefore = captureWorkspaceSnapshot(gitSubDir);
  writeFileSync(subUntracked, 'version-2-modified-length', 'utf8');
  const subSnapAfter = captureWorkspaceSnapshot(gitSubDir);
  const subDiff = diffWorkspaceSnapshots(subSnapBefore, subSnapAfter);
  assert.deepEqual(subDiff.changedFiles, ['a.txt'], 'captureWorkspaceSnapshot from Git subdirectory repo/sub must detect edits to untracked sub/a.txt');
  const subInspect = inspectWorkspaceDiff({ cwd: gitSubDir });
  assert.equal(subInspect.ok, true);
  assert.deepEqual(subInspect.untrackedFiles, ['a.txt'], 'inspectWorkspaceDiff from repo/sub must not leak ../root-only-untracked.txt');
  const nativeGitDir = (realpathSync.native || realpathSync)(gitDir);
  assert.equal(isWithinWorkspace(join(nativeGitDir, 'inside.js'), gitDir), true, 'isWithinWorkspace must match expanded native realpath against Windows 8.3 / symlinked baseDir');
  if (process.platform === 'win32' && /^[A-Z]:/.test(nativeGitDir)) {
    const lowerDriveGitDir = nativeGitDir[0].toLowerCase() + nativeGitDir.slice(1);
    const lowerInspect = inspectWorkspaceDiff({ cwd: lowerDriveGitDir });
    assert.equal(lowerInspect.ok, true);
    assert.ok(lowerInspect.untrackedFiles.includes('root-only-untracked.txt'), 'Lowercase Windows drive letter cwd must match git --show-toplevel root');
  }

  // #15: Corrupt Git repo must NOT return clean: true or pretend it is a non-Git directory
  const corruptGitDir = join(tempRoot, 'corrupt-git');
  mkdirSync(join(corruptGitDir, '.git'), { recursive: true });
  writeFileSync(join(corruptGitDir, '.git', 'HEAD'), 'corrupt-not-a-ref\n', 'utf8');
  const corruptDiff = inspectWorkspaceDiff({ cwd: corruptGitDir });
  assert.equal(corruptDiff.ok, false, 'Corrupt .git directory must fail inspectWorkspaceDiff instead of returning ok: true');
  assert.notEqual(corruptDiff.clean, true, 'Failed Git inspection must never report clean: true');

  // #16: Non-Git snapshot bounds directory entries (1500 cap) and does not follow directory symlinks/junctions
  const bigNonGit = join(tempRoot, 'big-nongit');
  mkdirSync(bigNonGit, { recursive: true });
  for (let i = 0; i < 1600; i++) {
    mkdirSync(join(bigNonGit, `empty_dir_${i}`));
  }
  try {
    symlinkSync(bigNonGit, join(bigNonGit, 'loop_link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {}
  const tScan0 = Date.now();
  const nonGitSnap = captureWorkspaceSnapshot(bigNonGit);
  assert.ok(Date.now() - tScan0 < 1500, 'Bounded non-Git snapshot must finish promptly');
  assert.equal(nonGitSnap.truncated, true, '1600 empty directories must hit the 1500 visited entry cap');

  // #5 & #18: web-mcp-launcher rejects invalid explicit workspace (exit 1, zero config mutation) and --dry-run leaves disk untouched
  const launcherDataDir = join(tempRoot, 'launcher-test-data');
  mkdirSync(launcherDataDir, { recursive: true });
  const launcherEnv = { ...process.env, AGY_CLI_BRIDGE_DATA_DIR: launcherDataDir };
  const badWsRun = spawnSync(
    process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs'), '--workspace', join(tempRoot, 'definitely-missing-dir-xyz')],
    { encoding: 'utf8', env: launcherEnv, windowsHide: true }
  );
  assert.notEqual(badWsRun.status, 0, 'Explicit nonexistent --workspace must exit non-zero instead of mounting fallback directory');
  assert.equal(existsSync(join(launcherDataDir, 'web-mcp-runtime.json')), false, 'Failed workspace validation must not write web-mcp-runtime.json');

  const dryWsRun = spawnSync(
    process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs'), '--workspace', gitDir, '--dry-run'],
    { encoding: 'utf8', env: launcherEnv, windowsHide: true }
  );
  assert.equal(dryWsRun.status, 0);
  assert.equal(existsSync(join(launcherDataDir, 'web-mcp-runtime.json')), false, '--dry-run must not write web-mcp-runtime.json');
  assert.deepEqual(readSettings(launcherDataDir).lastWorkspaces, [], '--dry-run must not mutate settings.json lastWorkspaces');

  // #19: Windows UTF-8 no-BOM .cmd shim with Chinese + space paths executes cleanly under cmd.exe
  if (process.platform === 'win32') {
    const unicodeDir = join(tempRoot, '驭码 中文 空格目录');
    mkdirSync(unicodeDir, { recursive: true });
    const targetMjs = join(unicodeDir, 'echo-unicode.mjs');
    writeFileSync(targetMjs, `process.stdout.write('UNICODE_PATH_OK:' + process.argv.slice(2).join(','));\n`, 'utf8');
    const shimCmd = join(unicodeDir, 'run-unicode.cmd');
    writeFileSync(shimCmd, `@ECHO off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${targetMjs}" %*\r\n`, { encoding: 'utf8' });
    const cmdOut = spawnSync('cmd.exe', ['/d', '/c', shimCmd, 'hello'], { encoding: 'utf8', windowsHide: true });
    assert.equal(cmdOut.status, 0, `Unicode .cmd shim failed: ${cmdOut.stderr}`);
    assert.equal(cmdOut.stdout.trim(), 'UNICODE_PATH_OK:hello');
  }

  // 32. DSH YAML inline comments + Electron ASAR desktop discovery & launch spec (PR #1)
  const commentedHome = join(tempRoot, 'dsh-commented-home');
  mkdirSync(join(commentedHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(commentedHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  writeFileSync(join(commentedHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: llm-pi-ai # magpie',
    '  config:',
    '    providers:',
    '      magpie:',
    '        models:',
    '          - id: group/cheap-first',
    '            name: deepseekv41flash',
    '- id: agent-default-model # magpie',
    '  config:',
    '    provider: magpie',
    '    model: group/cheap-first',
    '    reasoningEffort: high'
  ].join('\n'), 'utf8');
  const commentedInfo = inspectDshConfig(commentedHome);
  assert.equal(commentedInfo.syncSource?.provider, 'magpie');
  assert.equal(commentedInfo.syncSource?.model, 'group/cheap-first');
  assert.equal(syncDshHeadlessConfig(commentedHome).ok, true);
  assert.equal(inspectDshConfig(commentedHome).activeModel, 'group/cheap-first');

  if (process.platform === 'win32') {
    const fakeAsarDir = join(tempRoot, 'fake-dsh-desktop');
    mkdirSync(join(fakeAsarDir, 'resources', 'runtime'), { recursive: true });
    writeFileSync(join(fakeAsarDir, 'DeepSeek Harness.exe'), '', 'utf8');
    writeFileSync(join(fakeAsarDir, 'resources', 'runtime', 'versions.json'), JSON.stringify({ desktopVersion: '0.2.2-rc.5' }), 'utf8');
    const hdrJson = JSON.stringify({
      files: {
        dsh: { files: { node_modules: { files: { '@deepseek-ai': { files: { 'dsh-desktop-host': { files: { lib: { files: { 'cli.js': { size: 1, offset: '0' } } } } } } } } } } }
      }
    });
    const jsonBuf = Buffer.from(hdrJson, 'utf8');
    const hdrBuf = Buffer.alloc(16 + jsonBuf.length);
    hdrBuf.writeUInt32LE(4, 0);
    hdrBuf.writeUInt32LE(jsonBuf.length + 8, 4);
    hdrBuf.writeUInt32LE(jsonBuf.length + 4, 8);
    hdrBuf.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(hdrBuf, 16);
    writeFileSync(join(fakeAsarDir, 'resources', 'app.asar'), hdrBuf);

    const foundAsar = findDshDesktopInstallation(commentedHome, { extraDirs: [fakeAsarDir], includeDefaultDirs: false });
    assert.equal(foundAsar?.isElectronHost, true);
    assert.equal(foundAsar?.nodeExe, join(fakeAsarDir, 'DeepSeek Harness.exe'));
    assert.equal(readVersionFromPackageJson(foundAsar?.binJs), '0.2.2-rc.5');

    const electronLaunch = buildEngineLaunch({
      engine: 'dsh',
      binPath: foundAsar.binJs,
      runtimePath: foundAsar.nodeExe,
      prompt: 'test asar',
      cwd: tempRoot,
      tempDir: join(tempRoot, 'dsh-asar-tmp')
    });
    assert.equal(electronLaunch.command, foundAsar.nodeExe);
    assert.equal(electronLaunch.args[0], '--expose-internals');
    assert.equal(electronLaunch.args[1], foundAsar.binJs);
    assert.equal(electronLaunch.extraEnv?.ELECTRON_RUN_AS_NODE, '1');
  }

  // 33. DSH touchedFiles read isolation + Windows drive dedup, configurable >1h timeout & subRepos diff
  const dshTouchedTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('dsh', { type: 'tool_call', tool: 'read', input: { file_path: 'src/ReadOnly.java' } }, dshTouchedTask);
  applyEngineJsonEvent('dsh', {
    type: 'tool_result',
    status: 'completed',
    result: '<path>D:\\Sy\\gc2026\\mes-server\\ReadOnly.java</path>\n<type>file</type>\n<content>// Modified & Updated by author</content>'
  }, dshTouchedTask);
  assert.deepEqual(dshTouchedTask.touchedFiles, [], 'DSH read tool_result containing Modified/Updated must NOT pollute touchedFiles');

  applyEngineJsonEvent('dsh', { type: 'tool_call', tool: 'write', input: { path: process.platform === 'win32' ? 'd:\\Sy\\tmp\\Demo.js' : '/tmp/Demo.js' } }, dshTouchedTask);
  applyEngineJsonEvent('dsh', {
    type: 'tool_result',
    status: 'completed',
    result: process.platform === 'win32' ? '<path>D:\\Sy\\tmp\\Demo.js</path>\nWrote file cleanly.' : '<path>/tmp/Demo.js</path>\nWrote file cleanly.'
  }, dshTouchedTask);
  assert.equal(dshTouchedTask.touchedFiles.length, 1, 'Repeated/case-variant paths on touchedFiles must deduplicate to 1 entry');

  assert.equal(DEFAULT_TIMEOUT_MS, 3_600_000, 'Default worker timeout ceiling should be 60 min (1 hour)');
  assert.equal(MAX_TIMEOUT_MS, 14_400_000, 'Hard timeout cap should support up to 4 hours');
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 3_600_000);
  writeSettings({ defaultTimeoutMs: 7_200_000 }, dataDir);
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 7_200_000, 'Custom 2h defaultTimeoutMs must persist in settings');
  writeSettings({ defaultTimeoutMs: 99_999_999 }, dataDir);
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 14_400_000, 'Timeout setting above MAX_TIMEOUT_MS must clamp cleanly to 4 hours');

  const timeoutDataDir = join(tempRoot, 'timeout-cfg-data');
  mkdirSync(timeoutDataDir, { recursive: true });
  writeSettings({ defaultTimeoutMs: 7_200_000 }, timeoutDataDir);
  const timeoutRunner = createCliBridgeRunner({ dataDir: timeoutDataDir });
  const inheritedRes = await timeoutRunner.runTask({
    engine: 'acp',
    model: acpCmdStr,
    prompt: 'Verify inherited 2h timeout and zero-diff hint',
    cwd: gitDir,
    waitMs: 10_000
  });
  assert.equal(inheritedRes.ok, true);
  assert.equal(inheritedRes.timeoutMs, 7_200_000, 'Omitting timeoutMs must inherit configured 2h settings.defaultTimeoutMs');
  assert.equal(inheritedRes.workspaceChangedCount, 0);
  assert.ok(inheritedRes.orchestratorHint?.includes('无残留文件改动') && inheritedRes.orchestratorHint?.includes('小问题主脑直接改'), 'Zero-diff completed task should mention zero changes while preserving triage SOP');
  timeoutRunner.shutdown();

  // Verify inspectWorkspaceDiff detects direct child dirty subRepos (multi-repo support)
  const polyParent = join(tempRoot, 'polyrepo-parent');
  const childDirtyRepo = join(polyParent, 'child-app');
  mkdirSync(childDirtyRepo, { recursive: true });
  spawnSync('git', ['init'], { cwd: childDirtyRepo, windowsHide: true });
  writeFileSync(join(childDirtyRepo, 'button.xml'), '<Button />', 'utf8');
  const polyNonGitDiff = inspectWorkspaceDiff({ cwd: polyParent });
  assert.equal(polyNonGitDiff.ok, true);
  assert.equal(polyNonGitDiff.isGitRepo, false);
  assert.equal(polyNonGitDiff.subRepos?.length, 1);
  assert.equal(polyNonGitDiff.subRepos[0].name, 'child-app');
  assert.equal(polyNonGitDiff.subRepos[0].clean, false);

  spawnSync('git', ['init'], { cwd: polyParent, windowsHide: true });
  writeFileSync(join(polyParent, '.gitignore'), 'child-app/\n', 'utf8');
  spawnSync('git', ['add', '.gitignore'], { cwd: polyParent, windowsHide: true });
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: polyParent, windowsHide: true });
  const polyGitDiff = inspectWorkspaceDiff({ cwd: polyParent });
  assert.equal(polyGitDiff.isGitRepo, true);
  assert.equal(polyGitDiff.subRepos?.length, 1);
  assert.equal(polyGitDiff.subRepos[0].name, 'child-app');
  assert.equal(polyGitDiff.subRepos[0].clean, false);

  // 34. IDE default wait window (150s default / 165s MCP ceiling below 180s client limit), Web SSE preservation (20s), and monitor /healthz version hot-recycle guard
  assert.equal(DEFAULT_WAIT_MS, 150_000, 'IDE default wait window should be 150s (2.5 min) with 30s cushion below 180s IDE MCP limit');
  assert.equal(WEB_DEFAULT_WAIT_MS, 20_000, 'Web MCP default wait must stay at 20s below SSE timeout');
  assert.equal(IDE_MCP_MAX_WAIT_MS, 165_000, 'IDE MCP per-call wait cap must stay at 165s below 180s client cutoff');
  assert.equal(MAX_WAIT_MS, 300_000, 'Direct CLI per-call wait ceiling should remain 300s (5 min)');
  assert.equal(clampMcpWaitMs(undefined, { webMode: false }), undefined);
  assert.equal(clampMcpWaitMs(0, { webMode: false }), 0);
  assert.equal(clampMcpWaitMs('0', { webMode: false }), 0);
  assert.equal(clampMcpWaitMs(120_000, { webMode: false }), 120_000);
  assert.equal(clampMcpWaitMs(240_000, { webMode: false }), IDE_MCP_MAX_WAIT_MS);
  assert.equal(clampMcpWaitMs(300_000, { webMode: false }), IDE_MCP_MAX_WAIT_MS);
  assert.equal(clampMcpWaitMs(250_000, { webMode: true }), 250_000);
  const runToolSchemaDesc = TOOLS.find(t => t.name === 'cli_worker_run')?.inputSchema?.properties?.waitMs?.description || '';
  assert.ok(runToolSchemaDesc.includes('150000') && runToolSchemaDesc.includes('165000'), 'MCP waitMs schema must document 150000 default and 165000 IDE MCP cap');
  assert.ok(buildRoutingRulesMarkdown(readSettings(dataDir)).includes('waitMs: 150000'), 'IDE routing rules must advise waitMs: 150000 for stillRunning');

  const waitHintDataDir = join(tempRoot, 'wait-hint-data');
  mkdirSync(waitHintDataDir, { recursive: true });
  const runningSampleId = 'dsh_wait_hint_01';
  upsertTask({
    id: runningSampleId,
    engine: 'dsh',
    status: 'running',
    phase: 'thinking',
    step: 3,
    cwd: gitDir,
    ownerPid: process.pid,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    timeoutMs: 3_600_000
  }, waitHintDataDir);
  const waitHintRunner = createCliBridgeRunner({ dataDir: waitHintDataDir });
  const prevWebEnv = process.env.AGY_WEB_MCP_MODE;
  try {
    delete process.env.AGY_WEB_MCP_MODE;
    const ideWaitRes = await waitHintRunner.waitForTask(runningSampleId, 50);
    assert.equal(ideWaitRes.stillRunning, true);
    assert.ok(ideWaitRes.message?.includes('waitMs: 150000'), 'IDE stillRunning hint should pass waitMs: 150000');

    process.env.AGY_WEB_MCP_MODE = '1';
    const webWaitRes = await waitHintRunner.waitForTask(runningSampleId, 0);
    assert.equal(webWaitRes.stillRunning, true);
    assert.equal(webWaitRes.message?.includes('waitMs:'), false, 'Web MCP mode stillRunning hint must NOT force waitMs: 150000');
  } finally {
    if (prevWebEnv === undefined) delete process.env.AGY_WEB_MCP_MODE;
    else process.env.AGY_WEB_MCP_MODE = prevWebEnv;
    waitHintRunner.shutdown();
  }

  const healthMonitor = await startMonitorServer({ port: 0, dataDir: waitHintDataDir, standaloneMode: false });
  try {
    const curHealth = await probeMonitorHealth(healthMonitor.port);
    assert.equal(curHealth.ok, true);
    assert.equal(curHealth.ticketAuth, true);
    assert.equal(curHealth.version, readPluginVersion(PLUGIN_ROOT));
    assert.ok(curHealth.scriptMtimeMs > 0);
    assert.equal(curHealth.activeTasks, 1, '/healthz must count active running task safely');
    assert.equal(isMonitorHealthCurrent(curHealth), true);
    assert.equal(isMonitorHealthCurrent({ ...curHealth, version: '1.6.1' }), false, 'Old monitor version must trigger hot-recycle check');
    assert.equal(isMonitorHealthCurrent({ ...curHealth, scriptMtimeMs: curHealth.scriptMtimeMs - 5000 }), false, 'Stale monitor script mtime must trigger hot-recycle check');
  } finally {
    await healthMonitor.close();
  }

  // 35. Stale store-lock live-PID safety & inspectDirectSubRepos total time budget guard
  const deadProbeChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadSamplePid = Number(deadProbeChild.pid) || 9999999;
  const lockNow = Date.now();
  assert.equal(
    isStoreLockInfoStale({ pid: process.pid, ts: lockNow - 60_000 }, lockNow),
    false,
    'Live holder PID must NEVER be considered stale solely due to elapsed timestamp'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: deadSamplePid, ts: lockNow }, lockNow),
    true,
    'Dead holder PID must be marked stale immediately'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: lockNow - 20_000 }, lockNow),
    true,
    'Lock without valid PID must become stale after 15s grace window'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: lockNow - 1_000 }, lockNow),
    false,
    'Lock without valid PID must preserve 15s grace window'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: 0 }, lockNow),
    true,
    'Corrupt zeroed lock payload must be marked stale immediately'
  );
  const staleLockDataDir = join(tempRoot, 'stale-lock-reclaim-dir');
  mkdirSync(staleLockDataDir, { recursive: true });
  writeFileSync(join(staleLockDataDir, '.store.lock'), JSON.stringify({ pid: deadSamplePid, ts: Date.now() }), 'utf8');
  assert.equal(withStoreLock(staleLockDataDir, () => 'reclaimed'), 'reclaimed', 'Dead-PID lock file should be reclaimed immediately');

  const subBudgetParent = join(tempRoot, 'subrepo-budget-parent');
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    mkdirSync(join(subBudgetParent, name, '.git'), { recursive: true });
  }
  let fakeGitCalls = 0;
  const slowWaitBuf = new Int32Array(new SharedArrayBuffer(4));
  const slowGitRunner = () => {
    fakeGitCalls += 1;
    try { Atomics.wait(slowWaitBuf, 0, 0, 15); } catch {}
    return { ok: true, timedOut: false, maxBufferExceeded: false, stdout: 'main\n', stderr: '' };
  };
  const budgeted = inspectDirectSubRepos(subBudgetParent, { maxSubRepos: 12, totalBudgetMs: 20, gitRunner: slowGitRunner });
  assert.equal(budgeted.truncated, true, 'inspectDirectSubRepos must stop and mark truncated when totalBudgetMs expires');
  assert.ok(budgeted.subRepos.length < 3 && fakeGitCalls < 6, 'Budget cutoff must prevent scanning all remaining slow subRepos');
  const exactTwoDir = join(tempRoot, 'subrepo-exact-two');
  for (const name of ['r1', 'r2']) mkdirSync(join(exactTwoDir, name, '.git'), { recursive: true });
  const fastGitRunner = () => ({ ok: true, timedOut: false, maxBufferExceeded: false, stdout: '', stderr: '' });
  assert.equal(inspectDirectSubRepos(exactTwoDir, { maxSubRepos: 2, totalBudgetMs: 1000, gitRunner: fastGitRunner }).truncated, false);
  assert.equal(inspectDirectSubRepos(subBudgetParent, { maxSubRepos: 2, totalBudgetMs: 1000, gitRunner: fastGitRunner }).truncated, true);

  // 36. DSH per-model reasoningEfforts catalog parsing + safe fallback/suppression
  const effortCatalogHome = join(tempRoot, 'dsh-effort-catalog-home');
  mkdirSync(join(effortCatalogHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(effortCatalogHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  const effortYaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      hongchen:',
    '        models:',
    '          - id: deepseek-v4.1-flash',
    '            name: deepseek-v4.1-flash',
    '            input:',
    '              - text',
    '            reasoningEfforts:',
    '              off: null',
    '              low: low',
    '              medium: medium',
    '              high: high',
    '              max: max',
    '          - id: global:deepseek-v4.1-flash',
    '            name: global:deepseek-v4.1-flash',
    '          - id: particle-ai/particle-1:free',
    '            name: particle-ai/particle-1:free',
    '            reasoningEfforts:',
    '              off: null',
    '              high: high',
    '              xhigh: xhigh',
    '- id: agent-default-model',
    '  config:',
    '    provider: hongchen',
    '    model: deepseek-v4.1-flash',
    '    reasoningEffort: high'
  ].join('\n');
  writeFileSync(join(effortCatalogHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), effortYaml, 'utf8');
  const effortCatalog = parseDshModelsCatalog(effortYaml);
  assert.equal(effortCatalog.length, 3);
  assert.deepEqual(effortCatalog[0].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max']);
  assert.deepEqual(effortCatalog[1].reasoningEfforts, []);
  assert.deepEqual(effortCatalog[2].reasoningEfforts, ['off', 'high', 'xhigh']);

  const mergedAvailable = readDshAvailableModels(effortCatalogHome);
  assert.equal(mergedAvailable[0].value, 'hongchen::deepseek-v4.1-flash');
  assert.deepEqual(mergedAvailable[0].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max']);

  // Unsupported xhigh on deepseek-v4.1-flash must map to high (matching DeepSeek effort mapping),
  // ultra -> max, minimal -> low
  const clampedFlash = resolveDshReasoningEffort('xhigh', {
    model: 'hongchen::deepseek-v4.1-flash',
    dshCatalog: effortCatalog
  });
  assert.equal(clampedFlash.effort, 'high');
  assert.equal(clampedFlash.downgraded, true);
  assert.equal(resolveDshReasoningEffort('ultra', { model: 'hongchen::deepseek-v4.1-flash', dshCatalog: effortCatalog }).effort, 'max');
  assert.equal(resolveDshReasoningEffort('minimal', { model: 'hongchen::deepseek-v4.1-flash', dshCatalog: effortCatalog }).effort, 'low');

  // Model without reasoningEfforts must suppress any non-off effort
  const suppressedGlobal = resolveDshReasoningEffort('xhigh', {
    model: 'hongchen::global:deepseek-v4.1-flash',
    dshCatalog: effortCatalog
  });
  assert.equal(suppressedGlobal.effort, '');
  assert.equal(suppressedGlobal.downgraded, true);
  assert.equal(suppressedGlobal.unsupported, true);

  // buildEngineLaunch must emit clamped effort for flash and omit reasoningEffort for global model
  const launchClamped = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello clamped',
    cwd: tempRoot,
    model: 'hongchen::deepseek-v4.1-flash',
    reasoningEffort: 'xhigh',
    dshCatalog: effortCatalog,
    tempDir: join(tempRoot, 'dsh-effort-tmp')
  });
  const clampedPatchText = readFileSync(launchClamped.cleanupFile, 'utf8');
  assert.ok(clampedPatchText.includes('reasoningEffort: "high"'), `Expected clamped reasoningEffort "high", got:\n${clampedPatchText}`);

  const launchSuppressed = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello suppressed',
    cwd: tempRoot,
    model: 'hongchen::global:deepseek-v4.1-flash',
    reasoningEffort: 'xhigh',
    dshCatalog: effortCatalog,
    tempDir: join(tempRoot, 'dsh-effort-tmp')
  });
  const suppressedPatchText = readFileSync(launchSuppressed.cleanupFile, 'utf8');
  assert.ok(!suppressedPatchText.includes('reasoningEffort:'), `Expected omitted reasoningEffort for model without reasoningEfforts, got:\n${suppressedPatchText}`);

  // writeSettings accepts 'max' as a valid DSH effort and keeps max > xhigh ordering across store, MCP & monitor UI
  const maxEffortCfg = writeSettings({ dshReasoningEffort: 'max' }, routeDataDir);
  assert.equal(maxEffortCfg.dshReasoningEffort, 'max');
  assert.ok(VALID_DSH_EFFORTS.indexOf('xhigh') < VALID_DSH_EFFORTS.indexOf('max'), 'VALID_DSH_EFFORTS must order xhigh before max');
  const runEffortEnum = TOOLS.find(t => t.name === 'cli_worker_run')?.inputSchema?.properties?.reasoningEffort?.enum || [];
  const syncEffortEnum = TOOLS.find(t => t.name === 'cli_sync_dsh_config')?.inputSchema?.properties?.dshReasoningEffort?.enum || [];
  assert.ok(runEffortEnum.indexOf('xhigh') >= 0 && runEffortEnum.indexOf('xhigh') < runEffortEnum.indexOf('max'), 'cli_worker_run reasoningEffort enum must order xhigh before max');
  assert.ok(syncEffortEnum.indexOf('xhigh') >= 0 && syncEffortEnum.indexOf('xhigh') < syncEffortEnum.indexOf('max'), 'cli_sync_dsh_config dshReasoningEffort enum must order xhigh before max');
  const monitorHtml = renderHtml();
  const xhighOptIdx = monitorHtml.indexOf('<option value="xhigh">思考: xhigh</option>');
  const maxOptIdx = monitorHtml.indexOf('<option value="max">思考: max</option>');
  assert.ok(xhighOptIdx > 0 && maxOptIdx > xhighOptIdx, 'Monitor effort select must render English xhigh before max');
  assert.ok(
    monitorHtml.includes('<option value="low">思考: low</option>')
      && monitorHtml.includes('<option value="medium">思考: medium</option>')
      && monitorHtml.includes('<option value="high">思考: high</option>'),
    'Monitor effort options must use English effort names (low/medium/high/xhigh/max)'
  );

  // 37. [ASK_MAIN] clarification protocol: line-start detection, dedicated orchestratorHint, escalation precedence, MCP list & monitor UI badge
  assert.equal(detectAskMainSignal('[ASK_MAIN]\n1. 请确认用方案 A 还是方案 B？'), true);
  assert.equal(detectAskMainSignal('**[ASK_MAIN]** 需要确认接口字段命名'), true);
  assert.equal(detectAskMainSignal('> [ask_main] 是否允许修改现有表结构？'), true);
  assert.equal(detectAskMainSignal('已完成修改，并在 runner.mjs 中新增了 [ASK_MAIN] 澄清协议支持。'), false, 'Inline prose mentioning [ASK_MAIN] must NOT false-trigger needsInput');
  assert.equal(detectAskMainSignal('normal completion output'), false);

  const askDataDir = join(tempRoot, 'ask-main-data');
  mkdirSync(askDataDir, { recursive: true });
  const askRunner = createCliBridgeRunner({ dataDir: askDataDir });
  try {
    const askRes = await askRunner.runTask({
      engine: 'acp',
      model: acpCmdStr,
      prompt: 'Run TEST_ASK_MAIN clarification scenario',
      cwd: gitDir,
      waitMs: 10_000
    });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.status, 'completed');
    assert.equal(askRes.needsInput, true, 'Runner must flag needsInput=true when worker emits [ASK_MAIN]');
    assert.equal(askRes.escalated, false);
    assert.ok(askRes.finalText.includes('RULE_INJECTED=true'), 'ESCALATION_PROTOCOL_SUFFIX must instruct worker on [ASK_MAIN]');
    assert.ok(
      askRes.orchestratorHint?.includes('[ASK_MAIN]')
        && askRes.orchestratorHint?.includes('sessionId')
        && askRes.orchestratorHint?.includes('acp-sess-1')
        && !askRes.orchestratorHint?.includes('已完成编码'),
      `Expected dedicated [ASK_MAIN] clarification hint with sessionId, got: ${askRes.orchestratorHint}`
    );
    assert.ok(askRes.timeline.some(t => t.text.includes('澄清问题')), 'Timeline must record clarification event');

    // Escalation must take precedence if both [ESCALATE_TO_MAIN] and [ASK_MAIN] appear
    const bothRes = await askRunner.runTask({
      engine: 'acp',
      model: acpCmdStr,
      prompt: 'Run TEST_ASK_AND_ESCALATE precedence scenario',
      cwd: gitDir,
      waitMs: 10_000
    });
    assert.equal(bothRes.escalated, true);
    assert.equal(bothRes.needsInput, false, '[ESCALATE_TO_MAIN] must take precedence over [ASK_MAIN]');
    assert.ok(bothRes.orchestratorHint?.includes('亲自接手修改'));

    // MCP cli_list_engines compact task payload must preserve needsInput: true
    const askMcp = createBridgeMcpServer({ dataDir: askDataDir });
    const askListRes = await askMcp.handleToolCall('cli_list_engines', {});
    const askListParsed = JSON.parse(askListRes.content[0].text);
    const listedAsk = askListParsed.recentTasks.find(t => t.id === askRes.id);
    const listedBoth = askListParsed.recentTasks.find(t => t.id === bothRes.id);
    assert.equal(listedAsk?.needsInput, true, 'MCP recentTasks must expose needsInput: true');
    assert.equal(listedBoth?.escalated, true);
    assert.equal(listedBoth?.needsInput, undefined);
  } finally {
    askRunner.shutdown();
  }
  assert.ok(
    monitorHtml.includes('.ask-pill')
      && monitorHtml.includes('💬 待回复')
      && monitorHtml.includes('待回复确认')
      && monitorHtml.includes('💬 回复'),
    'Monitor dashboard HTML must render [ASK_MAIN] clarification badge, phase label, and reply action'
  );

  console.log(`[PASS] agy-cli-bridge self-test suite passed (37/37 suites green, detectAllEngines=${elapsed}ms)!`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
