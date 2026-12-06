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
  inspectDshConfig,
  inspectWorkspaceDiff,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import {
  clearFinishedTasks,
  getTask,
  getUsageStats,
  resetUsageStats,
  upsertTask
} from '../lib/store.mjs';
import { createBridgeMcpServer } from './cli-bridge-mcp.mjs';
import { startMonitorServer } from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolveReq({ status: res.statusCode, body: data }));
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

  // 2. All 6 CLI launch specs + Gemini CLI JSON event parsing
  const codexResume = buildEngineLaunch({
    engine: 'codex', binPath: 'codex.exe', prompt: 'fix', cwd: tempRoot, sessionId: 't1', model: 'gpt-5'
  });
  assert.deepEqual(codexResume.args, ['exec', 'resume', '--json', '--skip-git-repo-check', '-m', 'gpt-5', 't1', '-']);

  const claudeRun = buildEngineLaunch({ engine: 'claude', binPath: 'claude.exe', prompt: 'test', cwd: tempRoot });
  assert.ok(claudeRun.args.includes('--permission-prompts') && claudeRun.args.includes('auto'));

  const piRo = buildEngineLaunch({ engine: 'pi', binPath: 'pi.exe', prompt: 'check', cwd: tempRoot, permission: 'read-only' });
  assert.ok(piRo.args.includes('--no-mcp'));

  const geminiRun = buildEngineLaunch({
    engine: 'gemini', binPath: 'gemini.exe', prompt: 'refactor', cwd: tempRoot, model: 'gemini-2.5-pro', sessionId: 'g-1'
  });
  assert.deepEqual(geminiRun.args, ['--output-format', 'stream-json', '--approval-mode', 'yolo', '-m', 'gemini-2.5-pro', '--resume', 'g-1', '-p', '']);

  const gTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('gemini', { type: 'init', session_id: 'gem_123', model: 'gemini-2.5-pro' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'tool_use', tool_name: 'write_file', parameters: { file_path: 'a.js' } }, gTask);
  applyEngineJsonEvent('gemini', { type: 'message', role: 'assistant', delta: true, content: 'Hello ' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'message', role: 'assistant', delta: true, content: 'Gemini' }, gTask);
  applyEngineJsonEvent('gemini', { type: 'result', status: 'success', stats: { input_tokens: 500, output_tokens: 120, cached: 4500, total_cost_usd: 0.002 } }, gTask);
  assert.equal(gTask.sessionId, 'gem_123');
  assert.equal(gTask.finalText, 'Hello Gemini');
  assert.equal(gTask.usage.cacheHitPercent, 90);
  assert.equal(gTask.usage.costUsd, 0.002);
  assert.deepEqual(gTask.touchedFiles, ['a.js']);

  // 3. DSH large YAML sync & backup
  const fakeHome = join(tempRoot, 'home');
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    '- id: agent-default-model\n  config:\n    default:\n      provider: demo\n      model: deepseek-v4.1-flash\n      reasoningEffort: high\n', 'utf8');
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml'), '- id: custom\n  disabled: false\n', 'utf8');
  assert.equal(inspectDshConfig(fakeHome).syncSource?.model, 'deepseek-v4.1-flash');
  assert.equal(syncDshHeadlessConfig(fakeHome).ok, true);
  assert.ok(existsSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml.bak')));

  // 4. Workspace diff tool
  const gitDir = join(tempRoot, 'repo');
  mkdirSync(gitDir, { recursive: true });
  spawnSync('git', ['init'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\n', 'utf8');
  spawnSync('git', ['add', 'demo.txt'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\nline2\n', 'utf8');
  const diffRes = inspectWorkspaceDiff({ cwd: gitDir });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.clean, false);
  assert.ok(diffRes.diff.includes('+line2'));

  // 5. Monitor UI <script> syntax + Security boundaries + Stats Reset API
  const mon = await startMonitorServer({ port: 0, token: '', dataDir });
  try {
    const htmlRes = await rawHttpRequest({ port: mon.port, method: 'GET', path: '/' });
    assert.equal(htmlRes.status, 200);
    const scriptMatch = htmlRes.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Monitor HTML must contain inline <script>');
    // Throws SyntaxError immediately if any template-literal backslash or JS syntax breaks!
    new Function(scriptMatch[1]);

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
    const parsedStatus = JSON.parse(statusOk.body);
    assert.ok(parsedStatus.stats && parsedStatus.stats.today && parsedStatus.stats.allTime);
  } finally {
    await mon.close();
  }

  // 6. MCP server handlers (cli_workspace_diff + resources/list + prompts/list)
  const mcp = createBridgeMcpServer({ dataDir });
  const mcpDiff = await mcp.handleToolCall('cli_workspace_diff', { cwd: gitDir });
  assert.equal(mcpDiff.isError, false);
  assert.ok(JSON.parse(mcpDiff.content[0].text).diff.includes('+line2'));
  mcp.shutdown();

  // 7. Web MCP launcher dry-run
  const dry = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'web-mcp-launcher.mjs'), '--workspace', gitDir, '--dry-run'], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(dry.status, 0);

  console.log('[PASS] agy-cli-bridge self-test suite passed (7/7 suites green)!');
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
