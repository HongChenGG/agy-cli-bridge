#!/usr/bin/env node
'use strict';

/**
 * Node.js >= 20 Runtime Bootstrapper (Zero-Dependency CommonJS, Node 8/10+ Safe)
 *
 * Allows `agy-cli-bridge` to run seamlessly even when the user's global `node`
 * on PATH is pinned to a legacy version (e.g. `nvm use 10` for legacy Vue2 apps).
 *
 * - On Node >= 20: adjusts `process.argv` and loads the target ESM script in-process.
 * - On Node < 20: auto-discovers Node >= 20 across NVM, fnm, Volta, Scoop,
 *   standard install directories, and DeepSeek Harness's bundled runtime, then
 *   transparently re-execs the target script with stdio inherited.
 */

var fs = require('fs');
var path = require('path');
var os = require('os');
var cp = require('child_process');
var url = require('url');

var MIN_NODE_MAJOR = 20;

function parseSemverTuple(name) {
  var m = String(name || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function getCurrentNodeMajor() {
  var ver = (process.versions && process.versions.node) ? process.versions.node : '0.0.0';
  return parseInt(String(ver).split('.')[0], 10) || 0;
}

function probeNodeVersion(binPath) {
  if (!binPath || !fs.existsSync(binPath)) return null;
  try {
    var st = fs.statSync(binPath);
    if (!st.isFile()) return null;
    var res = cp.execFileSync(binPath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return parseSemverTuple(String(res || '').trim());
  } catch (_err) {
    return null;
  }
}

function collectVersionedBinariesFromRoots(roots, subSegments, isWin) {
  var nodeBinName = isWin ? 'node.exe' : 'node';
  var found = [];
  var seenRoots = {};
  for (var i = 0; i < roots.length; i++) {
    var root = roots[i];
    if (!root || seenRoots[root]) continue;
    seenRoots[root] = true;
    try {
      if (!fs.existsSync(root)) continue;
      var entries = fs.readdirSync(root);
      for (var j = 0; j < entries.length; j++) {
        var ver = parseSemverTuple(entries[j]);
        if (!ver || ver[0] < MIN_NODE_MAJOR) continue;
        var candidate = path.join.apply(path, [root, entries[j]].concat(subSegments, [nodeBinName]));
        if (fs.existsSync(candidate)) {
          found.push({ bin: candidate, ver: ver });
        }
      }
    } catch (_err) {}
  }
  found.sort(function (a, b) {
    return (b.ver[0] - a.ver[0]) || (b.ver[1] - a.ver[1]) || (b.ver[2] - a.ver[2]);
  });
  return found;
}

function findDshBundledNode(home) {
  if (process.platform !== 'win32') return '';
  var candidates = [
    path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'node.exe')
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return '';
}

function findModernNodeBinary(env, home) {
  env = env || process.env;
  home = home || os.homedir();
  var isWin = process.platform === 'win32';
  var nodeBinName = isWin ? 'node.exe' : 'node';

  // 1. Explicit override
  var explicit = String(env.AGY_NODE_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    var explicitVer = probeNodeVersion(explicit);
    if (explicitVer && explicitVer[0] >= MIN_NODE_MAJOR) return explicit;
  }

  // 2. NVM (Windows NVM_HOME / common D:\nvm, C:\nvm / POSIX ~/.nvm)
  var nvmRoots = isWin
    ? [env.NVM_HOME, env.APPDATA && path.join(env.APPDATA, 'nvm'), 'D:\\nvm', 'C:\\nvm', path.join(home, 'nvm')]
    : [env.NVM_DIR && path.join(env.NVM_DIR, 'versions', 'node'), path.join(home, '.nvm', 'versions', 'node')];
  var nvmSub = isWin ? [] : ['bin'];
  var nvmMatches = collectVersionedBinariesFromRoots(nvmRoots.filter(Boolean), nvmSub, isWin);
  if (nvmMatches.length > 0) return nvmMatches[0].bin;

  // 3. fnm
  var fnmRoots = isWin
    ? [
        env.FNM_DIR && path.join(env.FNM_DIR, 'node-versions'),
        env.APPDATA && path.join(env.APPDATA, 'fnm', 'node-versions'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'fnm', 'node-versions'),
        path.join(home, '.fnm', 'node-versions')
      ]
    : [
        env.FNM_DIR && path.join(env.FNM_DIR, 'node-versions'),
        path.join(home, '.local', 'share', 'fnm', 'node-versions'),
        path.join(home, '.fnm', 'node-versions')
      ];
  var fnmMatches = collectVersionedBinariesFromRoots(fnmRoots.filter(Boolean), isWin ? ['installation'] : ['installation', 'bin'], isWin);
  if (fnmMatches.length > 0) return fnmMatches[0].bin;

  // 4. Volta
  var voltaRoots = [
    env.VOLTA_HOME && path.join(env.VOLTA_HOME, 'tools', 'image', 'node'),
    path.join(home, '.volta', 'tools', 'image', 'node')
  ].filter(Boolean);
  var voltaMatches = collectVersionedBinariesFromRoots(voltaRoots, isWin ? [] : ['bin'], isWin);
  if (voltaMatches.length > 0) return voltaMatches[0].bin;

  // 5. Standard system / Homebrew / Scoop / PATH installs (excluding current legacy executable)
  var staticCandidates = isWin
    ? [
        path.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
        env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe'),
        path.join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'),
        path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'node.exe')
      ]
    : [
        '/opt/homebrew/bin/node',
        '/usr/local/bin/node',
        '/usr/bin/node',
        path.join(home, '.local', 'share', 'mise', 'installs', 'node', 'latest', 'bin', 'node')
      ];

  var pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (var p = 0; p < pathDirs.length; p++) {
    staticCandidates.push(path.join(pathDirs[p].replace(/^"|"$/g, ''), nodeBinName));
  }

  var curExec = '';
  try { curExec = fs.realpathSync(process.execPath); } catch (_e) { curExec = process.execPath; }
  var checked = {};
  for (var k = 0; k < staticCandidates.length; k++) {
    var cand = staticCandidates[k];
    if (!cand || checked[cand] || !fs.existsSync(cand)) continue;
    checked[cand] = true;
    try {
      var realCand = fs.realpathSync(cand);
      if (realCand === curExec || checked[realCand]) continue;
      checked[realCand] = true;
    } catch (_e2) {}
    var ver = probeNodeVersion(cand);
    if (ver && ver[0] >= MIN_NODE_MAJOR) return cand;
  }

  // 6. Last-resort zero-install fallback: DeepSeek Harness bundled Node 24 runtime
  var dshNode = findDshBundledNode(home);
  if (dshNode) {
    var dshVer = probeNodeVersion(dshNode);
    if (dshVer && dshVer[0] >= MIN_NODE_MAJOR) return dshNode;
  }

  return '';
}

function resolveTargetScript(targetArg) {
  if (!targetArg) return '';
  var fromCwd = path.resolve(process.cwd(), targetArg);
  if (fs.existsSync(fromCwd)) return fromCwd;
  var fromScripts = path.resolve(__dirname, targetArg);
  if (fs.existsSync(fromScripts)) return fromScripts;
  var fromRoot = path.resolve(__dirname, '..', targetArg);
  if (fs.existsSync(fromRoot)) return fromRoot;
  return fromCwd;
}

function runTarget(argv) {
  var args = Array.isArray(argv) ? argv : process.argv.slice(2);
  if (args[0] === '--find-node') {
    var bin = getCurrentNodeMajor() >= MIN_NODE_MAJOR ? process.execPath : findModernNodeBinary();
    if (!bin) {
      process.stderr.write('[agy-cli-bridge] Error: Node.js >= 20 not found.\n');
      process.exit(1);
    }
    process.stdout.write(bin + '\n');
    return;
  }

  var targetArg = args[0];
  if (!targetArg) {
    process.stderr.write('Usage: node node-bootstrap.cjs <target-script.mjs> [args...]\n');
    process.exit(1);
  }
  var targetPath = resolveTargetScript(targetArg);
  if (!fs.existsSync(targetPath)) {
    process.stderr.write('[agy-cli-bridge] Target script not found: ' + targetPath + '\n');
    process.exit(1);
  }

  if (getCurrentNodeMajor() >= MIN_NODE_MAJOR) {
    process.argv = [process.argv[0], targetPath].concat(args.slice(1));
    var fileUrl = url.pathToFileURL(targetPath).href;
    var dynamicImport = new Function('u', 'return import(u)');
    dynamicImport(fileUrl).catch(function (err) {
      process.stderr.write('[agy-cli-bridge] Failed to start ' + targetPath + ': ' + (err && err.stack ? err.stack : String(err)) + '\n');
      process.exit(1);
    });
    return;
  }

  var modernNode = findModernNodeBinary();
  if (!modernNode) {
    process.stderr.write(
      '[agy-cli-bridge] Current Node.js is ' + process.version + ', and no Node.js >= ' + MIN_NODE_MAJOR +
      ' runtime was found (checked NVM, fnm, Volta, PATH, and DSH runtime). Install Node >= 20 or set AGY_NODE_BIN.\n'
    );
    process.exit(1);
  }

  var childEnv = Object.assign({}, process.env, {
    AGY_BOOTSTRAP_PARENT_PID: String(process.pid)
  });
  var child = cp.spawn(modernNode, [targetPath].concat(args.slice(1)), {
    cwd: process.cwd(),
    stdio: 'inherit',
    windowsHide: true,
    env: childEnv
  });

  var forwardSignal = function (sig) {
    try { child.kill(sig); } catch (_e) {}
  };
  process.on('SIGINT', function () { forwardSignal('SIGINT'); });
  process.on('SIGTERM', function () { forwardSignal('SIGTERM'); });

  child.once('error', function (err) {
    process.stderr.write('[agy-cli-bridge] Failed to launch ' + modernNode + ': ' + (err && err.message ? err.message : String(err)) + '\n');
    process.exit(1);
  });
  child.once('exit', function (code, sig) {
    if (typeof code === 'number') {
      process.exit(code);
    }
    process.exit(sig ? 1 : 0);
  });
}

if (require.main === module) {
  runTarget(process.argv.slice(2));
}

module.exports = {
  MIN_NODE_MAJOR: MIN_NODE_MAJOR,
  parseSemverTuple: parseSemverTuple,
  findModernNodeBinary: findModernNodeBinary,
  resolveTargetScript: resolveTargetScript
};
