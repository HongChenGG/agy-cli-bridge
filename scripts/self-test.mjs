#!/usr/bin/env node
/**
 * Zero-dependency self-test & regression suite for agy-cli-bridge.
 * Run: node scripts/self-test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyEngineJsonEvent,
  buildEngineLaunch,
  buildSpawnSpec,
  detectAllEngines,
  findBinaryOnPath,
  findDshDesktopInstallation,
  inspectDshConfig,
  inspectWorkspaceDiff,
  parseDshModelOverride,
  parseDshModelsCatalog,
  readClaudeSanitizedBaseUrlOverride,
  readVersionFromPackageJson,
  resolveWindowsCmdShim,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import {
  buildRoutingPolicy,
  buildRoutingRulesMarkdown,
  clearFinishedTasks,
  getStatePaths,
  getTask,
  getUsageStats,
  readSettings,
  resetUsageStats,
  syncRoutingRuleFile,
  upsertTask,
  writeSettings
} from '../lib/store.mjs';
import { createCliBridgeRunner, detectEscalationSignal, isRecoverableStreamDrop, normalizeWorkerEnv } from '../lib/runner.mjs';
import { createBridgeMcpServer, createStdioFrameParser } from './cli-bridge-mcp.mjs';
import { startMonitorServer } from '../sidecars/monitor/main.mjs';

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
  const diffRes = inspectWorkspaceDiff({ cwd: gitDir });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.clean, false);
  assert.ok(diffRes.stat.includes('staged.txt') && diffRes.stat.includes('demo.txt'), 'stat must include both staged and unstaged changes');
  assert.deepEqual(diffRes.untrackedFiles, ['brandnew.txt']);
  assert.ok(diffRes.diff.includes('+line2') && diffRes.diff.includes('+staged-val'));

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
  assert.ok(buildRoutingRulesMarkdown({ routingMode: 'smart', defaultEngine: 'dsh' }).includes('单编译器同会话铁律'));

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
    HTTPS_PROXY: 'http://127.0.0.1:7897'
  }, { DSH_PERMISSION_MODE: 'workspace-write' });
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

  // 23. DSH YAML inline comments + Electron ASAR desktop discovery & launch spec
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

  console.log(`[PASS] agy-cli-bridge self-test suite passed (23/23 suites green, detectAllEngines=${elapsed}ms)!`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
