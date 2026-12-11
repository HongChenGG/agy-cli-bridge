#!/usr/bin/env node
/**
 * Zero-dependency CLI entry point for Skill-only hosts & installers.
 * Invoke via: node scripts/node-bootstrap.cjs scripts/cli-bridge-cli.mjs <command> [options]
 */

import {
  findDshDesktopInstallation,
  inspectDshConfig,
  inspectWorkspaceDiff,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import { createCliBridgeRunner, MAX_WAIT_MS } from '../lib/runner.mjs';
import { resolveDataDir } from '../lib/store.mjs';

function parseCliFlags(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
        opts[a.slice(2)] = argv[++i];
      } else {
        opts[a.slice(2)] = 'true';
      }
    } else {
      positionals.push(a);
    }
  }
  return { opts, positionals };
}

async function runUntilSettled(runner, params) {
  let res = await runner.runTask({ ...params, waitMs: MAX_WAIT_MS });
  while (res?.stillRunning && res.id) {
    res = await runner.waitForTask(res.id, MAX_WAIT_MS);
  }
  return res;
}

async function main() {
  const [cmd = '', ...rest] = process.argv.slice(2);
  const { opts, positionals } = parseCliFlags(rest);
  const dataDir = resolveDataDir(opts['data-dir'] || '');

  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write([
      'Usage: node scripts/node-bootstrap.cjs scripts/cli-bridge-cli.mjs <command> [options]',
      '',
      'Commands:',
      '  engines                     List detected CLI engines, active routing & today/allTime stats',
      '  run --cwd <dir> --prompt <text> [--engine <id>] [--preset <review>] [--model <m>] [--session <id>] [--permission <mode>] [--timeout <ms> | --timeout-min <min>]',
      '  review --cwd <dir> [--engine <id>] [--model <m>] [--prompt <focus>]',
      '  diff --cwd <dir> [--file <rel>] [--max-chars <n>]',
      '  stop --task <taskId>',
      '  install-sync                Sync DSH desktop/web model config into headless if missing',
      '  dsh-desktop                 Print DSH desktop installation info as JSON'
    ].join('\n') + '\n');
    return;
  }

  if (cmd === 'dsh-desktop') {
    process.stdout.write(JSON.stringify(findDshDesktopInstallation()) + '\n');
    return;
  }

  if (cmd === 'install-sync') {
    const info = inspectDshConfig();
    if (!info.headlessConfigured && info.syncSource) {
      process.stdout.write(JSON.stringify(syncDshHeadlessConfig()) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ skipped: true, configured: info.headlessConfigured, model: info.activeModel }) + '\n');
    }
    return;
  }

  if (cmd === 'diff') {
    const res = inspectWorkspaceDiff({
      cwd: opts.cwd || positionals[0] || process.cwd(),
      file: opts.file || '',
      maxChars: opts['max-chars'] ? Number(opts['max-chars']) : 24_000
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const runner = createCliBridgeRunner({ dataDir });
  try {
    if (cmd === 'engines') {
      const status = runner.listStatus({ forceProbe: opts.force === 'true' });
      const compactEngines = {};
      for (const [id, eng] of Object.entries(status.engines || {})) {
        const { availableModels, ...restEng } = eng;
        compactEngines[id] = {
          ...restEng,
          availableModelsCount: Array.isArray(availableModels) ? availableModels.length : 0
        };
      }
      process.stdout.write(JSON.stringify({ ...status, engines: compactEngines }, null, 2) + '\n');
      return;
    }

    if (cmd === 'stop') {
      const res = runner.stopTask(opts.task || opts.id || positionals[0] || '');
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'run' || cmd === 'review') {
      const prompt = opts.prompt || positionals.join(' ');
      const rawTimeoutMs = opts.timeout ? Number(opts.timeout) : (opts['timeout-min'] ? Number(opts['timeout-min']) * 60_000 : undefined);
      const res = await runUntilSettled(runner, {
        engine: opts.engine || '',
        tier: opts.tier || '',
        preset: cmd === 'review' ? 'review' : (opts.preset || ''),
        prompt,
        cwd: opts.cwd || process.cwd(),
        role: opts.role || '',
        permission: opts.permission || '',
        model: opts.model || '',
        reasoningEffort: opts.effort || '',
        sessionId: opts.session || opts['session-id'] || '',
        ...(Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? { timeoutMs: rawTimeoutMs } : {})
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }

    process.stderr.write(`Unknown command: ${cmd}\n`);
    process.exitCode = 1;
  } finally {
    runner.shutdown();
  }
}

main().catch(err => {
  process.stderr.write(`[cli-bridge-cli] ${err?.message || err}\n`);
  process.exit(1);
});
