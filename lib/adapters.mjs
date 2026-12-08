import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';

export const ENGINE_META = Object.freeze({
  dsh: {
    id: 'dsh',
    name: 'DeepSeek Harness',
    shortName: 'DSH',
    color: '#38e8ff',
    description: 'DeepSeek 官方编程外骨骼（完整交错思考链 + 99% 缓存 + 无限步工具闭环）'
  },
  pi: {
    id: 'pi',
    name: 'Pi Coding Agent',
    shortName: 'Pi',
    color: '#f472b6',
    description: 'Pi Coding Agent 原生执行引擎（支持 JSON 事件流、Max 思考档与会话续接）'
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex',
    shortName: 'Codex',
    color: '#34d399',
    description: 'OpenAI Codex CLI 原生执行引擎（支持沙箱隔离与会话恢复）'
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    shortName: 'Claude',
    color: '#fb923c',
    description: 'Anthropic Claude Code CLI 原生执行引擎（stream-json 流式事件）'
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    shortName: 'OpenCode',
    color: '#a78bfa',
    description: 'OpenCode CLI 多模型开源编程引擎'
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    shortName: 'Gemini',
    color: '#60a5fa',
    description: 'Google 官方 Gemini CLI 原生执行引擎（stream-json 流式事件与会话续接）'
  }
});

export const SUPPORTED_ENGINES = Object.freeze(Object.keys(ENGINE_META));

/**
 * Discover installed Node >= 20 directories under NVM (`NVM_HOME` on Windows or `~/.nvm/versions/node` on POSIX),
 * sorted newest version first. Keeps modern AI CLIs (`pi`, `codex`, `claude`, `dsh`) working seamlessly even when
 * the user temporarily runs `nvm use 10` / `nvm use 14` in a terminal for legacy frontend projects.
 */
function getModernNvmDirs(env = process.env, home = homedir()) {
  const isWin = process.platform === 'win32';
  const roots = isWin
    ? [env.NVM_HOME, env.APPDATA && join(env.APPDATA, 'nvm')].filter(Boolean)
    : [env.NVM_DIR && join(env.NVM_DIR, 'versions', 'node'), join(home, '.nvm', 'versions', 'node')].filter(Boolean);

  const candidates = [];
  for (const root of [...new Set(roots)]) {
    try {
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) {
        const m = name.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
        if (!m) continue;
        const major = Number(m[1]);
        if (major < 20) continue;
        const dir = isWin ? join(root, name) : join(root, name, 'bin');
        if (existsSync(dir)) {
          candidates.push({ dir, ver: [major, Number(m[2]), Number(m[3])] });
        }
      }
    } catch {}
  }
  candidates.sort((a, b) => (b.ver[0] - a.ver[0]) || (b.ver[1] - a.ver[1]) || (b.ver[2] - a.ver[2]));
  return candidates.map(c => c.dir);
}

/**
 * Pure in-process PATH lookup (zero subprocesses: never spawns `where.exe` or `which`).
 * Avoids periodic console/process-creation overhead in GUI hosts like Antigravity.exe.
 */
export function findBinaryOnPath(cmdName, pathEnv) {
  if (!cmdName || typeof cmdName !== 'string') return '';
  const isWin = process.platform === 'win32';
  const useDefaultPath = pathEnv === undefined;
  const effectivePath = useDefaultPath ? (process.env.PATH || process.env.Path || '') : pathEnv;
  const dirs = String(effectivePath)
    .split(delimiter)
    .map(d => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  if (useDefaultPath) {
    for (const nvmDir of getModernNvmDirs()) {
      if (!dirs.includes(nvmDir)) dirs.push(nvmDir);
    }
  }

  const exts = isWin ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext ? `${cmdName}${ext}` : cmdName);
      try {
        if (!existsSync(candidate)) continue;
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          accessSync(candidate, fsConstants.X_OK);
        }
        return candidate;
      } catch {}
    }
  }
  return '';
}

let cachedNodeExecutable = '';
function findNodeExecutable() {
  const isWin = process.platform === 'win32';
  const nodeBinName = isWin ? 'node.exe' : 'node';
  // Prefer modern Node >= 20 from NVM directly if available (immune to `nvm use 10` repointing NVM_SYMLINK mid-session)
  for (const nvmDir of getModernNvmDirs()) {
    const candidate = join(nvmDir, nodeBinName);
    if (existsSync(candidate)) {
      return { command: candidate, extraEnv: null };
    }
  }
  const curBase = basename(process.execPath || '').toLowerCase();
  if (curBase === 'node' || curBase === 'node.exe') {
    let resolvedExec = process.execPath;
    try { resolvedExec = realpathSync(process.execPath); } catch {}
    return { command: resolvedExec, extraEnv: null };
  }
  // When hosted inside an Electron GUI binary (e.g. Antigravity.exe), prefer real `node` on PATH
  // so child CLI scripts never respawn Electron GUI processes without a console.
  if (!cachedNodeExecutable || !existsSync(cachedNodeExecutable)) {
    cachedNodeExecutable = findBinaryOnPath('node');
  }
  if (cachedNodeExecutable) {
    return { command: cachedNodeExecutable, extraEnv: null };
  }
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

/**
 * Resolve `@openai/codex/bin/codex.js` directly to its native `codex.exe` / `codex` binary.
 * On Windows, official `codex.js` spawns `codex.exe` without `windowsHide: true`, which causes
 * a visible black `conhost.exe` window flash whenever launched from a console-less GUI host.
 * Invoking the native binary directly with `windowsHide: true` eliminates that flash completely.
 */
export function resolveCodexNativeBinary(jsPath) {
  if (!jsPath || !/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(jsPath)) return null;
  let pkgRoot;
  try {
    pkgRoot = realpathSync(resolve(dirname(jsPath), '..'));
  } catch {
    pkgRoot = resolve(dirname(jsPath), '..');
  }

  let targetTriple = '';
  let platformPkg = '';
  if (process.platform === 'win32') {
    if (process.arch === 'arm64') {
      targetTriple = 'aarch64-pc-windows-msvc';
      platformPkg = '@openai/codex-win32-arm64';
    } else {
      targetTriple = 'x86_64-pc-windows-msvc';
      platformPkg = '@openai/codex-win32-x64';
    }
  } else if (process.platform === 'darwin') {
    targetTriple = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
    platformPkg = process.arch === 'arm64' ? '@openai/codex-darwin-arm64' : '@openai/codex-darwin-x64';
  } else if (process.platform === 'linux') {
    targetTriple = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
    platformPkg = process.arch === 'arm64' ? '@openai/codex-linux-arm64' : '@openai/codex-linux-x64';
  }
  if (!targetTriple || !platformPkg) return null;

  const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const [scope, pkg] = platformPkg.split('/');
  const candidates = [
    join(pkgRoot, 'node_modules', scope, pkg, 'vendor', targetTriple, 'bin', binName),
    join(pkgRoot, '..', '..', scope, pkg, 'vendor', targetTriple, 'bin', binName),
    join(pkgRoot, 'vendor', targetTriple, 'bin', binName)
  ];
  for (const exe of candidates) {
    if (existsSync(exe)) {
      return {
        exe,
        extraEnv: {
          CODEX_MANAGED_PACKAGE_ROOT: pkgRoot,
          CODEX_MANAGED_BY_NPM: '1'
        }
      };
    }
  }
  return null;
}

/**
 * Resolve Windows npm/pnpm `.cmd` shim directly to its underlying `.exe` or `.js` entry
 * so Node spawns it with `shell: false` and `windowsHide: true` (zero quoting bugs, zero console flash).
 */
export function resolveWindowsCmdShim(cmdPath) {
  if (!cmdPath || !/\.(?:cmd|bat)$/i.test(cmdPath)) return null;
  try {
    const text = readFileSync(cmdPath, 'utf8');
    const dir = dirname(cmdPath);

    // 0. Paired absolute Node runtime + JS entry (e.g. bundled Node 24 + DeepSeek Harness bin.js)
    const pairedMatch = text.match(/"([^"]+node\.exe)"\s+"([^"]+\.(?:m?js|cjs))"/i);
    if (pairedMatch) {
      const runtimeExe = pairedMatch[1];
      const jsPath = pairedMatch[2];
      if (existsSync(runtimeExe) && existsSync(jsPath)) {
        return { kind: 'runtime-js', runtime: runtimeExe, target: jsPath, jsTarget: jsPath };
      }
    }

    // 1. Check Node `.js`/`.mjs`/`.cjs` shim FIRST (standard npm shims include `IF EXIST "%dp0%\node.exe"` before the JS target!)
    const jsPatterns = [
      /"%dp0%\\([^"]+\.(?:m?js|cjs))"/i,
      /"%~dp0\\([^"]+\.(?:m?js|cjs))"/i,
      /"%\$basedir%\/([^"]+\.(?:m?js|cjs))"/i
    ];
    for (const re of jsPatterns) {
      const m = text.match(re);
      if (m) {
        const jsPath = resolve(dir, m[1]);
        if (existsSync(jsPath)) {
          const codexNative = resolveCodexNativeBinary(jsPath);
          if (codexNative) {
            return { kind: 'exe', target: codexNative.exe, extraEnv: codexNative.extraEnv, jsTarget: jsPath };
          }
          return { kind: 'js', target: jsPath };
        }
      }
    }

    // 2. Direct native `.exe` shim (e.g. claude.cmd -> claude.exe, opencode.cmd -> opencode.exe; ignore node.exe)
    const exePatterns = [
      /"%dp0%\\([^"]+\.exe)"/gi,
      /"%~dp0\\([^"]+\.exe)"/gi,
      /"%\$basedir%\/([^"]+\.exe)"/gi
    ];
    for (const re of exePatterns) {
      for (const m of text.matchAll(re)) {
        const exePath = resolve(dir, m[1]);
        if (basename(exePath).toLowerCase() === 'node.exe') continue;
        if (existsSync(exePath)) return { kind: 'exe', target: exePath };
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Backward-compatible export alias
export function resolveNpmCmdToJs(cmdPath) {
  if (!cmdPath || process.platform !== 'win32') return '';
  const shim = resolveWindowsCmdShim(cmdPath);
  if (!shim) return '';
  return shim.kind === 'js' ? shim.target : (shim.jsTarget || '');
}

function quoteCmdArg(arg) {
  const s = String(arg ?? '');
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildSpawnSpec(binPath, args, { runtimePath = '' } = {}) {
  const isWin = process.platform === 'win32';
  const ext = extname(binPath || '').toLowerCase();
  if (runtimePath && /\.(?:m?js|cjs)$/i.test(binPath || '')) {
    const rtName = basename(runtimePath).toLowerCase();
    const isElectronHost = rtName !== 'node' && rtName !== 'node.exe';
    return {
      command: runtimePath,
      args: isElectronHost ? ['--expose-internals', binPath, ...args] : [binPath, ...args],
      useShell: false,
      verbatimArgs: false,
      ...(isElectronHost ? { extraEnv: { ELECTRON_RUN_AS_NODE: '1' } } : {})
    };
  }
  if (isWin && (ext === '.cmd' || ext === '.bat')) {
    const shim = resolveWindowsCmdShim(binPath);
    if (shim?.kind === 'runtime-js') {
      return {
        command: shim.runtime,
        args: [shim.target, ...args],
        useShell: false,
        verbatimArgs: false
      };
    }
    if (shim?.kind === 'exe') {
      return {
        command: shim.target,
        args,
        useShell: false,
        verbatimArgs: false,
        ...(shim.extraEnv ? { extraEnv: shim.extraEnv } : {})
      };
    }
    if (shim?.kind === 'js') {
      const nodeBin = findNodeExecutable();
      return {
        command: nodeBin.command,
        args: [shim.target, ...args],
        useShell: false,
        verbatimArgs: false,
        ...(nodeBin.extraEnv ? { extraEnv: nodeBin.extraEnv } : {})
      };
    }
    // Safe cmd.exe invocation supporting spaces in binPath and arguments
    const cmdLine = `"${quoteCmdArg(binPath)} ${args.map(quoteCmdArg).join(' ')}"`;
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      useShell: false,
      verbatimArgs: true
    };
  }
  return { command: binPath, args, useShell: false, verbatimArgs: false };
}

/**
 * Zero-subprocess version lookup by inspecting the CLI package's `package.json`.
 * Prevents spawning 6+ `--version` child processes (and any Windows conhost flash) during polling.
 */
export function readVersionFromPackageJson(binPath) {
  if (!binPath) return '';
  let target = binPath;
  if (/\.(?:cmd|bat)$/i.test(binPath)) {
    const shim = resolveWindowsCmdShim(binPath);
    if (shim?.jsTarget) target = shim.jsTarget;
    else if (shim?.target) target = shim.target;
  } else {
    try { target = realpathSync(binPath); } catch {}
  }

  const asarMatch = target.match(/^(.*?[\\/]resources)[\\/]app\.asar(?:[\\/]|$)/i);
  if (asarMatch) {
    const verFile = join(asarMatch[1], 'runtime', 'versions.json');
    if (existsSync(verFile)) {
      try {
        const verJson = JSON.parse(readFileSync(verFile, 'utf8'));
        const v = verJson?.desktopVersion || verJson?.version;
        if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 80);
      } catch {}
    }
  }

  let curDir = dirname(target);
  for (let depth = 0; depth < 5; depth++) {
    const pkgPath = join(curDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (typeof pkg?.version === 'string' && pkg.version.trim()) {
          return pkg.version.trim().slice(0, 80);
        }
      } catch {}
    }
    const parent = dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }
  return '';
}

function probeVersion(binPath, { allowSubprocess = false, runtimePath = '' } = {}) {
  if (!binPath) return '';
  const fromPkg = readVersionFromPackageJson(binPath);
  if (fromPkg) return fromPkg;
  if (!allowSubprocess) return '';
  try {
    const spec = buildSpawnSpec(binPath, ['--version'], { runtimePath });
    const res = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      timeout: 4500,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.verbatimArgs),
      env: spec.extraEnv ? { ...process.env, ...spec.extraEnv } : process.env
    });
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const first = raw.split(/\r?\n/).map(s => s.trim()).find(line =>
      line && !line.startsWith('dsh: all_proxy')
    );
    return first ? first.slice(0, 80) : '';
  } catch {
    return '';
  }
}

/* ================= DSH Profile Inspection & Auto-Sync ================= */

function getDshProfilesRoot(home = homedir()) {
  return join(home, '.dsh', 'profiles');
}

/**
 * Extract top-level YAML list items by `- id: <targetId>` from a cordis.patch.yml file.
 */
function extractTopLevelYamlBlock(yamlText, targetId) {
  if (!yamlText) return '';
  const lines = yamlText.split(/\r?\n/);
  let capturing = false;
  const out = [];
  for (const line of lines) {
    if (/^- /.test(line)) {
      if (capturing) break;
      const trimmed = line.trim().replace(/\s+#.*$/, '').trim();
      if (
        trimmed === `- id: ${targetId}` ||
        trimmed === `- id: "${targetId}"` ||
        trimmed === `- id: '${targetId}'`
      ) {
        capturing = true;
        out.push(line);
      }
      continue;
    }
    if (capturing) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

function parseDshModelFromPatch(yamlText) {
  const block = extractTopLevelYamlBlock(yamlText, 'agent-default-model');
  if (!block) return { provider: '', model: '', reasoningEffort: '' };
  const provider = (block.match(/^\s*provider:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  const model = (block.match(/^\s*model:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  const reasoningEffort = (block.match(/^\s*reasoningEffort:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  return { provider, model, reasoningEffort };
}

export function inspectDshConfig(home = homedir()) {
  const profilesRoot = getDshProfilesRoot(home);
  const headlessPatchPath = join(profilesRoot, 'headless', 'cordis.patch.yml');
  const desktopPatchPath = join(profilesRoot, 'desktop', 'cordis.patch.yml');
  const webPatchPath = join(profilesRoot, 'web', 'cordis.patch.yml');

  const headlessText = existsSync(headlessPatchPath) ? readFileSync(headlessPatchPath, 'utf8') : '';
  const desktopText = existsSync(desktopPatchPath) ? readFileSync(desktopPatchPath, 'utf8') : '';
  const webText = existsSync(webPatchPath) ? readFileSync(webPatchPath, 'utf8') : '';

  const headlessModel = parseDshModelFromPatch(headlessText);
  const desktopModel = parseDshModelFromPatch(desktopText);
  const webModel = parseDshModelFromPatch(webText);

  const hasEnvKey = Boolean(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
  const headlessConfigured = Boolean(headlessModel.model || hasEnvKey);
  const syncSource = desktopModel.model
    ? { profile: 'desktop', path: desktopPatchPath, ...desktopModel }
    : (webModel.model ? { profile: 'web', path: webPatchPath, ...webModel } : null);

  return {
    profilesRoot,
    headlessPatchPath,
    headlessConfigured,
    activeModel: headlessModel.model || (hasEnvKey ? 'deepseek-official' : ''),
    activeProvider: headlessModel.provider || '',
    reasoningEffort: headlessModel.reasoningEffort || '',
    syncSource
  };
}

export function syncDshHeadlessConfig(home = homedir()) {
  const info = inspectDshConfig(home);
  if (!info.syncSource) {
    return {
      ok: false,
      error: '未在 ~/.dsh/profiles/desktop 或 web 中找到已配置的模型路由。请先运行一次 dsh web 配置模型，或设置 DEEPSEEK_API_KEY 环境变量。'
    };
  }
  const sourceText = readFileSync(info.syncSource.path, 'utf8');
  const piAiBlock = extractTopLevelYamlBlock(sourceText, 'llm-pi-ai');
  const deepseekBlock = extractTopLevelYamlBlock(sourceText, 'llm-deepseek');
  const defaultModelBlock = extractTopLevelYamlBlock(sourceText, 'agent-default-model');

  const blocks = [
    `# Auto-synced by agy-cli-bridge from ~/.dsh/profiles/${info.syncSource.profile}/cordis.patch.yml`,
    '- id: credentials\n  disabled: false'
  ];
  if (piAiBlock) blocks.push(piAiBlock);
  if (deepseekBlock) blocks.push(deepseekBlock);
  if (defaultModelBlock) blocks.push(defaultModelBlock);

  mkdirSync(dirname(info.headlessPatchPath), { recursive: true });
  // Back up any non-trivial pre-existing headless patch file before overwriting
  if (existsSync(info.headlessPatchPath)) {
    try {
      const cur = readFileSync(info.headlessPatchPath, 'utf8').trim();
      if (cur && cur !== '[]' && !cur.startsWith('# Auto-synced by agy-cli-bridge')) {
        const cleanLines = cur.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
        if (!(cleanLines.length === 1 && cleanLines[0] === '[]')) {
          copyFileSync(info.headlessPatchPath, `${info.headlessPatchPath}.bak`);
        }
      }
    } catch {}
  }
  writeFileSync(info.headlessPatchPath, blocks.join('\n\n') + '\n', 'utf8');

  return {
    ok: true,
    sourceProfile: info.syncSource.profile,
    provider: info.syncSource.provider,
    model: info.syncSource.model,
    reasoningEffort: info.syncSource.reasoningEffort,
    targetPath: info.headlessPatchPath
  };
}

function hasAsarEntry(asarPath, relPath) {
  let fd;
  try {
    fd = openSync(asarPath, 'r');
    const pre = Buffer.allocUnsafe(16);
    if (readSync(fd, pre, 0, 16, 0) < 16) return false;
    const jsonSize = pre.readUInt32LE(12);
    if (!jsonSize || jsonSize > 16 * 1024 * 1024) return false;
    const hdr = Buffer.allocUnsafe(jsonSize);
    if (readSync(fd, hdr, 0, jsonSize, 16) < jsonSize) return false;
    let cur = JSON.parse(hdr.toString('utf8'));
    for (const seg of relPath.split('/')) {
      cur = cur?.files?.[seg];
      if (!cur) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function findDshShortcutDirs() {
  const dirs = [];
  const bases = [process.env.APPDATA, process.env.ProgramData].filter(Boolean);
  for (const base of bases) {
    const progDir = join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    for (const lnk of [
      join(progDir, 'DeepSeek Harness.lnk'),
      join(progDir, 'DeepSeek.lnk'),
      join(progDir, 'DeepSeek Harness', 'DeepSeek Harness.lnk')
    ]) {
      if (!existsSync(lnk)) continue;
      try {
        const buf = readFileSync(lnk);
        for (const enc of ['utf16le', 'latin1']) {
          const matches = buf.toString(enc).match(/[A-Za-z]:\\[^:\r\n\x00]+?DeepSeek(?: Harness)?\.exe/gi) || [];
          for (const m of matches) {
            if (existsSync(m)) dirs.push(dirname(m));
          }
        }
      } catch {}
    }
  }
  return dirs;
}

export function findDshDesktopInstallation(home = homedir(), { extraDirs = [], includeDefaultDirs = true } = {}) {
  if (process.platform !== 'win32') return null;
  const nodeCandidates = [
    join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'node.exe')
  ];
  const nodeExe = nodeCandidates.find(p => existsSync(p)) || '';

  const installDirs = [...extraDirs];
  try {
    const restartCmd = join(home, '.dsh', 'tools', 'dsh-restart-host.cmd');
    if (existsSync(restartCmd)) {
      const txt = readFileSync(restartCmd, 'utf8');
      const m = txt.match(/set\s+(?:ASAR|EXE)=(.+?)(?:\\resources\\|\\DeepSeekRuntime\.exe|\\DeepSeek Harness\.exe)/i);
      if (m?.[1]) installDirs.push(m[1].trim().replace(/^"|"$/g, ''));
    }
  } catch {}
  if (includeDefaultDirs) {
    installDirs.push(...findDshShortcutDirs());
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (localAppData) {
      installDirs.push(join(localAppData, 'Programs', 'DeepSeek Harness'));
      installDirs.push(join(localAppData, 'Programs', 'DeepSeek'));
      installDirs.push(join(localAppData, 'DeepSeekHarness'));
    }
    installDirs.push(join(programFiles, 'DeepSeek Harness'), join(programFiles, 'DeepSeek'));
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      installDirs.push(`${drive}\\dshDesktop`, `${drive}\\DeepSeek Harness`, `${drive}\\DeepSeek`);
    }
  }

  for (const dir of [...new Set(installDirs)]) {
    if (nodeExe) {
      const binJs = join(dir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(binJs)) {
        return { nodeExe, binJs };
      }
    }
    const hostExe = ['DeepSeek Harness.exe', 'DeepSeekRuntime.exe']
      .map(name => join(dir, name))
      .find(p => existsSync(p));
    if (!hostExe) continue;
    const relCli = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
    const relParts = relCli.split('/');
    for (const rootName of ['app.asar.unpacked', 'app']) {
      const unpackedCli = join(dir, 'resources', rootName, ...relParts);
      if (existsSync(unpackedCli)) {
        return { nodeExe: hostExe, binJs: unpackedCli, isElectronHost: true };
      }
    }
    const asarFile = join(dir, 'resources', 'app.asar');
    if (existsSync(asarFile) && hasAsarEntry(asarFile, relCli)) {
      return { nodeExe: hostExe, binJs: join(asarFile, ...relParts), isElectronHost: true };
    }
  }
  return null;
}

/**
 * Parse available `{ provider, model, name }` entries from a DSH cordis.patch.yml `llm-pi-ai` block.
 * Never reads or returns API keys, tokens, or base URLs.
 */
export function parseDshModelsCatalog(yamlText) {
  const block = extractTopLevelYamlBlock(yamlText, 'llm-pi-ai');
  if (!block) return [];
  const lines = block.split(/\r?\n/);
  const items = [];
  const seen = new Set();
  let inProviders = false;
  let provIndent = -1;
  let currentProvider = '';
  let inModels = false;
  let modelsIndent = -1;
  let pendingId = '';

  const flushPending = (labelName = '') => {
    if (!pendingId || !currentProvider) {
      pendingId = '';
      return;
    }
    const value = `${currentProvider}::${pendingId}`;
    if (!seen.has(value)) {
      seen.add(value);
      const cleanName = labelName && labelName !== pendingId ? `${labelName} (${pendingId})` : pendingId;
      items.push({
        value,
        label: `${cleanName} · ${currentProvider}`,
        provider: currentProvider,
        model: pendingId
      });
    }
    pendingId = '';
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const ind = rawLine.search(/\S/);
    const trimmed = rawLine.trim();

    if (/^providers:\s*$/.test(trimmed)) {
      flushPending();
      inProviders = true;
      provIndent = ind + 2;
      currentProvider = '';
      inModels = false;
      continue;
    }
    if (!inProviders) continue;
    if (ind < provIndent) {
      flushPending();
      inProviders = false;
      inModels = false;
      continue;
    }
    if (ind === provIndent && /^['"]?[a-zA-Z0-9_.-]+['"]?:\s*$/.test(trimmed)) {
      flushPending();
      currentProvider = trimmed.replace(/:$/, '').replace(/^['"]|['"]$/g, '');
      inModels = false;
      continue;
    }
    if (!currentProvider) continue;
    if (/^models:\s*$/.test(trimmed)) {
      flushPending();
      inModels = true;
      modelsIndent = ind;
      continue;
    }
    if (inModels) {
      if (ind <= modelsIndent && !trimmed.startsWith('-')) {
        flushPending();
        inModels = false;
        continue;
      }
      const idMatch = trimmed.match(/^-\s+id:\s*([^\r\n#]+)/);
      if (idMatch) {
        flushPending();
        pendingId = idMatch[1].trim().replace(/^['"]|['"]$/g, '');
        continue;
      }
      const nameMatch = trimmed.match(/^name:\s*([^\r\n#]+)/);
      if (nameMatch && pendingId) {
        const nm = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
        flushPending(nm);
        continue;
      }
    }
  }
  flushPending();
  return items;
}

export function readDshAvailableModels(home = homedir()) {
  const profilesRoot = getDshProfilesRoot(home);
  const paths = [
    join(profilesRoot, 'desktop', 'cordis.patch.yml'),
    join(profilesRoot, 'headless', 'cordis.patch.yml'),
    join(profilesRoot, 'web', 'cordis.patch.yml')
  ];
  const merged = [];
  const seen = new Set();
  const addItem = item => {
    if (!item?.value || seen.has(item.value)) return;
    seen.add(item.value);
    merged.push(item);
  };

  const info = inspectDshConfig(home);
  if (info.activeProvider && info.activeModel && info.activeModel !== 'deepseek-official') {
    addItem({
      value: `${info.activeProvider}::${info.activeModel}`,
      label: `${info.activeModel} · ${info.activeProvider}`,
      provider: info.activeProvider,
      model: info.activeModel
    });
  }
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const txt = readFileSync(p, 'utf8');
      for (const item of parseDshModelsCatalog(txt)) addItem(item);
    } catch {}
  }
  return merged;
}

export function readPiAvailableModels(home = homedir()) {
  const merged = [];
  const seen = new Set();
  const add = (value, label, provider = '', model = '') => {
    const clean = String(value || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    merged.push({ value: clean, label: label || clean, ...(provider ? { provider } : {}), ...(model ? { model } : {}) });
  };
  try {
    const settingsPath = join(home, '.pi', 'agent', 'settings.json');
    if (existsSync(settingsPath)) {
      const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const defModel = typeof s?.defaultModel === 'string' ? s.defaultModel.trim() : '';
      const defProv = typeof s?.defaultProvider === 'string' ? s.defaultProvider.trim() : '';
      if (defModel) {
        const val = defProv && !defModel.includes('/') ? `${defProv}/${defModel}` : defModel;
        add(val, defProv ? `${defModel} · ${defProv}` : defModel, defProv, defModel);
      }
    }
  } catch {}
  try {
    const modelsPath = join(home, '.pi', 'agent', 'models.json');
    if (existsSync(modelsPath)) {
      const parsed = JSON.parse(readFileSync(modelsPath, 'utf8'));
      for (const [prov, cfg] of Object.entries(parsed?.providers || {})) {
        for (const m of (Array.isArray(cfg?.models) ? cfg.models : [])) {
          const id = typeof m === 'string' ? m.trim() : String(m?.id || m?.name || '').trim();
          if (!id) continue;
          const val = `${prov}/${id}`;
          add(val, `${id} · ${prov}`, prov, id);
        }
      }
    }
  } catch {}
  return merged;
}

export function readCodexAvailableModels(home = homedir()) {
  const merged = [];
  const seen = new Set();
  const add = val => {
    const clean = String(val || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    merged.push({ value: clean, label: clean });
  };
  try {
    const cfgPath = join(home, '.codex', 'config.toml');
    if (!existsSync(cfgPath)) return merged;
    const text = readFileSync(cfgPath, 'utf8');
    const defMatch = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (defMatch?.[1]) add(defMatch[1]);
    const catMatch = text.match(/^\s*model_catalog_json\s*=\s*"([^"]+)"/m);
    if (catMatch?.[1]) {
      const catRel = catMatch[1].trim();
      const catPath = existsSync(catRel) ? catRel : join(home, '.codex', catRel);
      if (existsSync(catPath)) {
        const raw = JSON.parse(readFileSync(catPath, 'utf8'));
        const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.models) ? raw.models : []);
        for (const m of list) {
          add(typeof m === 'string' ? m : (m?.slug || m?.id || m?.name || ''));
        }
      }
    }
  } catch {}
  return merged;
}

function cleanClaudeModelId(raw) {
  return String(raw || '').trim().replace(/\[\d+[mk]\]$/i, '').trim();
}

/**
 * Inspect `~/.claude/settings.json`'s `env.ANTHROPIC_BASE_URL` (never reading tokens/keys).
 * Many CC-Switch / NewAPI / OneAPI users paste an OpenAI-style `https://host/v1` URL into
 * `ANTHROPIC_BASE_URL`, causing Anthropic SDK to request `/v1/v1/messages` (HTTP 404).
 * When detected, returns the sanitized URL without the trailing `/v1` so `--settings` can fix it transparently.
 */
export function readClaudeSanitizedBaseUrlOverride(home = homedir()) {
  try {
    if (!home) return '';
    const cfgPath = join(home, '.claude', 'settings.json');
    if (!existsSync(cfgPath)) return '';
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const rawUrl = parsed?.env?.ANTHROPIC_BASE_URL;
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (/^https?:\/\/.+\/v1\/?$/i.test(trimmed)) {
      return trimmed.replace(/\/v1\/?$/i, '');
    }
    return '';
  } catch {
    return '';
  }
}

function readClaudeDefaultModel(home = homedir()) {
  try {
    const cfgPath = join(home, '.claude', 'settings.json');
    if (!existsSync(cfgPath)) return '';
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    if (typeof parsed?.model === 'string' && parsed.model.trim()) return cleanClaudeModelId(parsed.model);
    const env = parsed?.env || {};
    const fromEnv = env.ANTHROPIC_MODEL
      || env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
      || env.ANTHROPIC_DEFAULT_SONNET_MODEL
      || env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
      || env.ANTHROPIC_DEFAULT_OPUS_MODEL;
    return typeof fromEnv === 'string' && fromEnv.trim() ? cleanClaudeModelId(fromEnv) : '';
  } catch {
    return '';
  }
}

export function readClaudeAvailableModels(home = homedir()) {
  const merged = [];
  const seen = new Set();
  const add = (val, label = '') => {
    const clean = cleanClaudeModelId(val);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    merged.push({ value: clean, label: label || clean });
  };
  try {
    const cfgPath = join(home, '.claude', 'settings.json');
    if (existsSync(cfgPath)) {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (typeof parsed?.model === 'string') add(parsed.model);
      if (Array.isArray(parsed?.availableModels)) {
        for (const m of parsed.availableModels) add(m);
      }
      const env = parsed?.env || {};
      const safeModelKeys = [
        ['ANTHROPIC_MODEL', 'default'],
        ['ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', 'sonnet'],
        ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'sonnet'],
        ['ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', 'opus'],
        ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'opus'],
        ['ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME', 'haiku'],
        ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'haiku'],
        ['ANTHROPIC_DEFAULT_FABLE_MODEL_NAME', 'fable'],
        ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'fable']
      ];
      for (const [k, alias] of safeModelKeys) {
        if (typeof env[k] === 'string' && env[k].trim()) {
          const clean = cleanClaudeModelId(env[k]);
          add(clean, `${clean} (${alias})`);
        }
      }
    }
  } catch {}
  add('sonnet', 'sonnet (别名)');
  add('opus', 'opus (别名)');
  add('haiku', 'haiku (别名)');
  return merged;
}

export function parseDshModelOverride(rawModel, { defaultProvider = '', catalog = [] } = {}) {
  const clean = String(rawModel || '').replace(/[\r\n]+/g, '').trim();
  if (!clean) return { provider: '', model: '' };
  const sepIdx = clean.indexOf('::');
  if (sepIdx > 0) {
    return {
      provider: clean.slice(0, sepIdx).trim(),
      model: clean.slice(sepIdx + 2).trim()
    };
  }
  const hit = (Array.isArray(catalog) ? catalog : []).find(
    item => item && (item.model === clean || item.value === clean)
  );
  if (hit) {
    return { provider: hit.provider || defaultProvider, model: hit.model || clean };
  }
  return { provider: String(defaultProvider || '').trim(), model: clean };
}

/* ================= Engine Discovery Cache ================= */

const ENGINE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min (pure in-process scan, zero subprocesses)
let cachedEngines = null;
let cachedEnginesAt = 0;
let cachedEnginesHome = '';

function refreshEngineModels(engines, home = homedir()) {
  if (!engines) return engines;
  if (engines.dsh) {
    engines.dsh.dshConfig = inspectDshConfig(home);
    engines.dsh.model = engines.dsh.dshConfig.activeModel || 'deepseek';
    engines.dsh.availableModels = readDshAvailableModels(home);
  }
  if (engines.pi) {
    engines.pi.model = readPiDefaultModel(home) || 'pi-default';
    engines.pi.availableModels = readPiAvailableModels(home);
  }
  if (engines.codex) {
    engines.codex.model = readCodexDefaultModel(home) || 'codex-default';
    engines.codex.availableModels = readCodexAvailableModels(home);
  }
  if (engines.claude) {
    engines.claude.model = readClaudeDefaultModel(home) || 'claude-code';
    engines.claude.availableModels = readClaudeAvailableModels(home);
  }
  if (engines.opencode) {
    engines.opencode.model = 'opencode';
    engines.opencode.availableModels = [];
  }
  if (engines.gemini) {
    const gm = readGeminiDefaultModel(home);
    engines.gemini.model = gm || 'gemini-cli';
    engines.gemini.availableModels = gm ? [{ value: gm, label: gm }] : [];
  }
  return engines;
}

export function detectAllEngines({ force = false, home = homedir() } = {}) {
  const now = Date.now();
  if (!force && cachedEngines && cachedEnginesHome === home && now - cachedEnginesAt < ENGINE_CACHE_TTL_MS) {
    return refreshEngineModels(cachedEngines, home);
  }

  const out = {};
  for (const id of SUPPORTED_ENGINES) {
    let binPath = findBinaryOnPath(id);
    let runtimePath = '';
    if (!binPath && id === 'dsh') {
      const desktop = findDshDesktopInstallation(home);
      if (desktop) {
        binPath = desktop.binJs;
        runtimePath = desktop.nodeExe;
      }
    }
    const installed = Boolean(binPath);
    // Read version straight from package.json (0 subprocesses); only fall back to `--version` when `force: true`
    const version = installed ? probeVersion(binPath, { allowSubprocess: force, runtimePath }) : '';
    const entry = {
      ...ENGINE_META[id],
      installed,
      path: binPath,
      ...(runtimePath ? { runtimePath } : {}),
      version,
      model: '',
      availableModels: []
    };
    out[id] = entry;
  }
  refreshEngineModels(out, home);
  cachedEngines = out;
  cachedEnginesAt = now;
  cachedEnginesHome = home;
  return out;
}

function readPiDefaultModel(home = homedir()) {
  try {
    const cfgPath = join(home, '.pi', 'agent', 'settings.json');
    if (!existsSync(cfgPath)) return '';
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const prov = typeof parsed?.defaultProvider === 'string' ? parsed.defaultProvider.trim() : '';
    const mod = typeof parsed?.defaultModel === 'string' ? parsed.defaultModel.trim() : '';
    if (!mod) return '';
    return (prov && !mod.includes('/')) ? `${prov}/${mod}` : mod;
  } catch {
    return '';
  }
}

function readCodexDefaultModel(home = homedir()) {
  try {
    const cfgPath = join(home, '.codex', 'config.toml');
    if (!existsSync(cfgPath)) return '';
    const text = readFileSync(cfgPath, 'utf8');
    const m = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function readGeminiDefaultModel(home = homedir()) {
  try {
    const cfgPath = join(home, '.gemini', 'settings.json');
    if (!existsSync(cfgPath)) return '';
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const model = parsed?.model?.name || parsed?.model;
    return typeof model === 'string' && model.trim() ? model.trim() : '';
  } catch {
    return '';
  }
}

/* ================= Engine Command & Event Adapters ================= */

export function buildEngineLaunch({
  engine,
  binPath,
  runtimePath = '',
  prompt,
  cwd,
  permission = 'workspace-write',
  sessionId = '',
  model = '',
  reasoningEffort = '',
  dshDefaultProvider = '',
  dshDefaultModel = '',
  dshDefaultEffort = '',
  dshCatalog = [],
  claudeHome = homedir(),
  tempDir = tmpdir()
}) {
  if (engine === 'dsh') {
    const args = ['--profile', 'headless'];
    let patchFile = '';
    const cleanModel = String(model || '').replace(/[\r\n]+/g, '').trim();
    const cleanEffort = String(reasoningEffort || '').replace(/[\r\n]+/g, '').trim();
    if (cleanModel || cleanEffort) {
      const parsed = cleanModel
        ? parseDshModelOverride(cleanModel, { defaultProvider: dshDefaultProvider, catalog: dshCatalog })
        : { provider: String(dshDefaultProvider || '').trim(), model: String(dshDefaultModel || '').trim() };
      const sameAsProfileDefault = !cleanModel || (
        parsed.model === String(dshDefaultModel || '').trim() &&
        (!parsed.provider || parsed.provider === String(dshDefaultProvider || '').trim())
      );
      const finalEffort = cleanEffort === 'off'
        ? ''
        : (cleanEffort || (sameAsProfileDefault ? String(dshDefaultEffort || '').trim() : ''));
      if (parsed.model) {
        const cfgLines = [
          '- id: agent-default-model',
          '  name: "@deepseek-ai/dsh-agent-default-model"',
          '  config:'
        ];
        if (parsed.provider) cfgLines.push(`    provider: ${JSON.stringify(parsed.provider)}`);
        cfgLines.push(`    model: ${JSON.stringify(parsed.model)}`);
        if (finalEffort) cfgLines.push(`    reasoningEffort: ${JSON.stringify(finalEffort)}`);
        mkdirSync(tempDir, { recursive: true });
        patchFile = join(tempDir, `dsh_model_patch_${process.pid}_${Date.now()}_${randomBytes(3).toString('hex')}.yml`);
        writeFileSync(patchFile, cfgLines.join('\n') + '\n', 'utf8');
        args.push('--patch', patchFile);
      }
    }
    args.push('--json', '--approval-policy', 'never');
    const dshMode = permission === 'read-only'
      ? 'read-only'
      : (permission === 'full-access' ? 'danger-full-access' : 'workspace-write');
    if (sessionId) args.push('--session-id', sessionId);
    args.push('-');
    const spec = buildSpawnSpec(binPath, args, { runtimePath });
    return {
      ...spec,
      stdinText: prompt,
      ...(patchFile ? { cleanupFile: patchFile } : {}),
      extraEnv: { ...(spec.extraEnv || {}), DSH_PERMISSION_MODE: dshMode }
    };
  }

  if (engine === 'pi') {
    const args = ['-p', '--mode', 'json'];
    if (permission === 'read-only') {
      args.push('--tools', 'read,grep,find,ls', '--no-mcp');
    }
    if (model) args.push('--model', model);
    if (sessionId) args.push('--session-id', sessionId);
    return { ...buildSpawnSpec(binPath, args), stdinText: prompt };
  }

  if (engine === 'codex') {
    const sandbox = permission === 'read-only'
      ? 'read-only'
      : (permission === 'full-access' ? 'danger-full-access' : 'workspace-write');
    let args;
    if (sessionId) {
      // Options MUST come before positional [SESSION_ID] [PROMPT]
      args = ['exec', 'resume', '--json', '--skip-git-repo-check'];
      if (permission === 'full-access') {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      }
      if (model) args.push('-m', model);
      args.push(sessionId, '-');
    } else {
      args = ['exec', '--json', '--skip-git-repo-check', '-C', cwd, '--sandbox', sandbox];
      if (model) args.push('-m', model);
      args.push('-');
    }
    return { ...buildSpawnSpec(binPath, args), stdinText: prompt };
  }

  if (engine === 'claude') {
    const permMode = permission === 'read-only'
      ? 'plan'
      : (permission === 'full-access' ? 'bypassPermissions' : 'auto');
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-prompts', 'none',
      '--permission-mode', permMode
    ];
    let settingsFile = '';
    const fixedBaseUrl = readClaudeSanitizedBaseUrlOverride(claudeHome);
    if (fixedBaseUrl) {
      mkdirSync(tempDir, { recursive: true });
      settingsFile = join(tempDir, `claude_settings_patch_${process.pid}_${Date.now()}_${randomBytes(3).toString('hex')}.json`);
      writeFileSync(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: fixedBaseUrl } }), 'utf8');
      args.push('--settings', settingsFile);
    }
    const cleanModel = cleanClaudeModelId(model);
    if (cleanModel) args.push('--model', cleanModel);
    if (sessionId) args.push('--resume', sessionId);
    return {
      ...buildSpawnSpec(binPath, args),
      stdinText: prompt,
      ...(settingsFile ? { cleanupFile: settingsFile } : {})
    };
  }

  if (engine === 'opencode') {
    const args = ['run', '--format', 'json', '--dir', cwd];
    if (permission === 'full-access') args.push('--auto');
    if (model) args.push('--model', model);
    if (sessionId) args.push('--session', sessionId);
    let tempFile = '';
    if (prompt.length > 4000 || /[\r\n]/.test(prompt)) {
      mkdirSync(tempDir, { recursive: true });
      tempFile = join(tempDir, `opencode_prompt_${process.pid}_${Date.now()}_${randomBytes(3).toString('hex')}.md`);
      writeFileSync(tempFile, prompt, 'utf8');
      args.push('--file', tempFile, '请阅读并严格按附件文档中的任务指令执行。');
    } else {
      args.push(prompt);
    }
    return { ...buildSpawnSpec(binPath, args), stdinText: '', cleanupFile: tempFile };
  }

  if (engine === 'gemini') {
    const args = ['--output-format', 'stream-json'];
    if (permission !== 'read-only') {
      args.push('--approval-mode', 'yolo');
    }
    if (model) args.push('-m', model);
    if (sessionId) args.push('--resume', sessionId);
    args.push('-p', 'Follow the task instructions provided via stdin.');
    return { ...buildSpawnSpec(binPath, args), stdinText: prompt };
  }

  throw new Error(`Unsupported engine: ${engine}`);
}

function shortPreview(value, maxLen = 220) {
  const s = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
}

function collectTouchedFile(task, maybePath) {
  if (!maybePath || typeof maybePath !== 'string') return;
  const clean = maybePath.trim().replace(/^["']|["']$/g, '');
  if (!clean || clean.length > 260) return;
  if (!Array.isArray(task.touchedFiles)) task.touchedFiles = [];
  if (!task.touchedFiles.includes(clean)) {
    task.touchedFiles.push(clean);
  }
}

function extractFilesFromTool(toolName, input, resultText, task) {
  const lower = String(toolName || '').toLowerCase();
  const isReadOnlyTool = /^(read|view|get|list|find|search|glob|grep|stat|cat|open|inspect|head|tail)([_-]|$)/.test(lower);
  const isMutatingTool = /(write|edit|patch|create|str_replace|apply|save|replace|delete|remove|rename|move|append|touch|modify)/.test(lower);
  if (input && typeof input === 'object' && !isReadOnlyTool && isMutatingTool) {
    const candidate = input.path || input.file_path || input.filePath || input.target_file;
    if (candidate) {
      collectTouchedFile(task, candidate);
    }
  }
  if (typeof resultText === 'string') {
    const pathTag = resultText.match(/<path>([^<]+)<\/path>/i);
    if (pathTag && /(Created|Updated|Wrote|Edited|Modified)/i.test(resultText)) {
      collectTouchedFile(task, pathTag[1]);
    }
  }
}

/**
 * Update token telemetry without inflating context window size across multi-step cache reads.
 * - `inputTokens`: cumulative uncached new input tokens (including Anthropic cache-write tokens)
 * - `outputTokens`: cumulative generated output tokens
 * - `cacheReadTokens`: cumulative cache read tokens (for true overall cacheHitPercent)
 * - `contextTokens`: peak single-step context window size (`input + cacheRead + output`)
 * - `cumulative: true`: used for terminal summary events (e.g., Claude `result`) to avoid double-counting per-turn totals
 * - `inputIncludesCache: true`: used when `input_tokens` is total prompt tokens including cached tokens (OpenAI Codex & Gemini CLI)
 */
function updateUsage(task, usage, { cumulative = false, inputIncludesCache = false } = {}) {
  if (!usage || typeof usage !== 'object') return;
  const rawInput = Number(usage.inputTokens ?? usage.input_tokens ?? usage.input ?? 0) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0) || 0;
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.output ?? 0) || 0;
  const cacheRead = Number(
    usage.cacheReadTokens ??
    usage.cached_input_tokens ??
    usage.cache_read_input_tokens ??
    usage.cacheRead ??
    0
  ) || 0;
  const uncachedBase = (inputIncludesCache && rawInput >= cacheRead) ? (rawInput - cacheRead) : rawInput;
  const input = uncachedBase + cacheWrite;
  const stepContext = Number(usage.totalTokens ?? usage.total_tokens ?? (input + output + cacheRead)) || 0;
  const costUsd = Number(usage.costUsd ?? usage.total_cost_usd ?? usage.cost?.total ?? 0) || 0;

  if (cumulative) {
    const hadPerTurn = (task.usage.inputTokens || 0) > 0
      || (task.usage.outputTokens || 0) > 0
      || (task.usage.cacheReadTokens || 0) > 0;
    if (hadPerTurn) {
      // Avoid double-counting when per-turn assistant usage was already accumulated
      task.usage.inputTokens = Math.max(task.usage.inputTokens || 0, input);
      task.usage.outputTokens = Math.max(task.usage.outputTokens || 0, output);
      task.usage.cacheReadTokens = Math.max(task.usage.cacheReadTokens || 0, cacheRead);
    } else {
      task.usage.inputTokens = input;
      task.usage.outputTokens = output;
      task.usage.cacheReadTokens = cacheRead;
      task.usage.contextTokens = Math.max(task.usage.contextTokens || 0, stepContext, input + cacheRead + output);
    }
    task.usage.totalTokens = task.usage.contextTokens;
    if (costUsd > 0) {
      task.usage.costUsd = Number(costUsd.toFixed(6));
    }
  } else {
    task.usage.inputTokens = (task.usage.inputTokens || 0) + input;
    task.usage.outputTokens = (task.usage.outputTokens || 0) + output;
    task.usage.cacheReadTokens = (task.usage.cacheReadTokens || 0) + cacheRead;
    task.usage.contextTokens = Math.max(task.usage.contextTokens || 0, stepContext, input + cacheRead + output);
    task.usage.totalTokens = task.usage.contextTokens;
    if (costUsd > 0) {
      task.usage.costUsd = Number(((task.usage.costUsd || 0) + costUsd).toFixed(6));
    }
  }

  const denom = task.usage.inputTokens + task.usage.cacheReadTokens;
  if (denom > 0) {
    task.usage.cacheHitPercent = Number(((task.usage.cacheReadTokens / denom) * 100).toFixed(1));
  }
}

function pushTimeline(task, item) {
  if (!Array.isArray(task.timeline)) task.timeline = [];
  task.timeline.push({ at: Date.now(), ...item });
  if (task.timeline.length > 60) {
    task.timeline.splice(0, task.timeline.length - 60);
  }
}

export function applyEngineJsonEvent(engine, obj, task) {
  if (!obj || typeof obj !== 'object') return false;

  if (engine === 'dsh') {
    if (obj.type === 'session' && obj.sessionId) {
      task.sessionId = String(obj.sessionId);
      return true;
    }
    if (obj.type === 'status') {
      if (obj.phase === 'step_start') {
        task.step = Math.max(task.step || 0, Number(obj.step) || (task.step + 1));
        task.phase = 'thinking';
      } else if (obj.phase === 'step_end') {
        if (obj.usage) updateUsage(task, obj.usage);
      } else if (obj.phase === 'turn_end' && obj.reason?.kind === 'error') {
        task.error = obj.reason?.error?.message || 'DSH turn error';
      }
      return true;
    }
    if (obj.type === 'thinking' && obj.text) {
      task.phase = 'thinking';
      pushTimeline(task, { kind: 'thinking', text: shortPreview(obj.text, 260) });
      return true;
    }
    if (obj.type === 'tool_call') {
      task.phase = 'tool';
      const toolName = String(obj.tool || 'tool');
      const desc = obj.input?.description || obj.input?.command || obj.input?.path || shortPreview(obj.input, 160);
      extractFilesFromTool(toolName, obj.input, '', task);
      pushTimeline(task, { kind: 'tool_call', tool: toolName, text: shortPreview(desc, 180) });
      return true;
    }
    if (obj.type === 'tool_result') {
      const resultStr = typeof obj.result === 'string' ? obj.result : JSON.stringify(obj.result ?? '');
      extractFilesFromTool('file', null, resultStr, task);
      pushTimeline(task, {
        kind: 'tool_result',
        status: obj.status || 'completed',
        text: shortPreview(resultStr, 180)
      });
      return true;
    }
    if (obj.type === 'text' && obj.text) {
      task.phase = 'responding';
      task.finalText = String(obj.text);
      pushTimeline(task, { kind: 'text', text: shortPreview(obj.text, 220) });
      return true;
    }
    if (obj.type === 'final') {
      if (obj.sessionId) task.sessionId = String(obj.sessionId);
      if (typeof obj.text === 'string' && obj.text.trim()) {
        task.finalText = obj.text;
      }
      if (obj.reason?.kind === 'error') {
        task.error = obj.reason?.error?.message || 'DSH execution failed';
      }
      return true;
    }
    return false;
  }

  if (engine === 'pi') {
    if (obj.type === 'session' && obj.id) {
      task.sessionId = String(obj.id);
      return true;
    }
    if (obj.type === 'turn_start') {
      task.step = (task.step || 0) + 1;
      task.phase = 'thinking';
      return true;
    }
    if (obj.type === 'message_update') {
      const ev = obj.assistantMessageEvent || {};
      if (ev.type === 'thinking_end' && ev.content) {
        task.phase = 'thinking';
        pushTimeline(task, { kind: 'thinking', text: shortPreview(ev.content, 240) });
        return true;
      }
      if (ev.type === 'text_end' && ev.content) {
        task.phase = 'responding';
        task.finalText = String(ev.content);
        pushTimeline(task, { kind: 'text', text: shortPreview(ev.content, 220) });
        return true;
      }
      if (ev.type === 'error') {
        task.error = ev.error?.message || String(ev.error || 'Pi stream error');
        return true;
      }
      return false;
    }
    if (obj.type === 'message_end' && obj.message?.role === 'assistant') {
      const m = obj.message;
      if (m.model) task.model = String(m.model);
      if (m.usage) updateUsage(task, m.usage);
      if (Array.isArray(m.content)) {
        const texts = m.content.filter(c => c?.type === 'text' && c.text).map(c => c.text);
        if (texts.length) task.finalText = texts.join('\n');
      }
      if (m.errorMessage) {
        task.error = String(m.errorMessage);
      } else if (m.stopReason === 'error' || m.stopReason === 'aborted' || m.stopReason === 'length') {
        task.error = `finish_reason: ${m.stopReason}`;
      }
      return true;
    }
    if (obj.type === 'tool_execution_start') {
      task.phase = 'tool';
      const toolName = String(obj.toolName || 'tool');
      extractFilesFromTool(toolName, obj.args, '', task);
      const desc = obj.args?.command || obj.args?.path || shortPreview(obj.args, 160);
      pushTimeline(task, { kind: 'tool_call', tool: toolName, text: shortPreview(desc, 180) });
      return true;
    }
    if (obj.type === 'tool_execution_end') {
      const contentArr = Array.isArray(obj.result?.content) ? obj.result.content : [];
      const resText = contentArr.map(c => c?.text || '').filter(Boolean).join(' ') || shortPreview(obj.result, 160);
      pushTimeline(task, {
        kind: 'tool_result',
        tool: obj.toolName || 'tool',
        status: obj.isError ? 'error' : 'completed',
        text: shortPreview(resText, 180)
      });
      return true;
    }
    return false;
  }

  if (engine === 'codex') {
    if (obj.type === 'thread.started' && obj.thread_id) {
      task.sessionId = String(obj.thread_id);
      return true;
    }
    if (obj.type === 'turn.started') {
      task.step = (task.step || 0) + 1;
      task.phase = 'thinking';
      return true;
    }
    if (obj.type === 'item.started' || obj.type === 'item.completed') {
      const item = obj.item || {};
      const isCompleted = obj.type === 'item.completed';
      if (item.type === 'command_execution') {
        task.phase = 'tool';
        pushTimeline(task, {
          kind: isCompleted ? 'tool_result' : 'tool_call',
          tool: 'shell',
          status: item.exit_code === 0 ? 'completed' : (item.status || (isCompleted ? 'error' : 'running')),
          text: shortPreview(isCompleted ? (item.aggregated_output || item.command || '') : (item.command || ''), 180)
        });
      } else if (isCompleted && item.type === 'reasoning' && item.text) {
        task.phase = 'thinking';
        pushTimeline(task, { kind: 'thinking', text: shortPreview(item.text, 240) });
      } else if (isCompleted && item.type === 'file_change') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        for (const ch of changes) collectTouchedFile(task, ch.path);
        pushTimeline(task, {
          kind: 'tool_result',
          tool: 'file_change',
          status: 'completed',
          text: changes.map(c => `${c.kind || 'edit'} ${c.path}`).join(', ')
        });
      } else if (isCompleted && item.type === 'agent_message' && item.text) {
        task.phase = 'responding';
        task.finalText = String(item.text);
        pushTimeline(task, { kind: 'text', text: shortPreview(item.text, 220) });
      }
      return true;
    }
    if (obj.type === 'turn.completed' && obj.usage) {
      updateUsage(task, obj.usage, { inputIncludesCache: true });
      return true;
    }
    if (obj.type === 'turn.failed') {
      task.error = obj.error?.message || obj.message || 'Codex turn failed';
      return true;
    }
    if (obj.type === 'error') {
      task.error = obj.message || obj.error?.message || 'Codex error';
      return true;
    }
    return false;
  }

  if (engine === 'claude') {
    if (obj.session_id && !task.sessionId) {
      task.sessionId = String(obj.session_id);
    }
    if (obj.type === 'system' && obj.model) {
      task.model = String(obj.model);
      return true;
    }
    if (obj.type === 'assistant' && obj.message) {
      task.step = (task.step || 0) + 1;
      if (obj.message.model) task.model = String(obj.message.model);
      if (obj.message.usage) updateUsage(task, obj.message.usage);
      const blocks = Array.isArray(obj.message.content) ? obj.message.content : [];
      for (const blk of blocks) {
        if (blk.type === 'thinking' && blk.thinking) {
          task.phase = 'thinking';
          pushTimeline(task, { kind: 'thinking', text: shortPreview(blk.thinking, 240) });
        } else if (blk.type === 'tool_use') {
          task.phase = 'tool';
          extractFilesFromTool(blk.name, blk.input, '', task);
          pushTimeline(task, { kind: 'tool_call', tool: blk.name || 'tool', text: shortPreview(blk.input, 180) });
        } else if (blk.type === 'text' && blk.text) {
          task.phase = 'responding';
          task.finalText = String(blk.text);
          pushTimeline(task, { kind: 'text', text: shortPreview(blk.text, 220) });
        }
      }
      return true;
    }
    if (obj.type === 'result') {
      if (obj.usage || typeof obj.total_cost_usd === 'number') {
        const hasUnknownCostBasis = Boolean(
          obj.modelUsage &&
          typeof obj.modelUsage === 'object' &&
          Object.values(obj.modelUsage).some(v => v?.costBasis === 'unknown')
        );
        const isNonClaudeModel = Boolean(task.model && !/^(claude|sonnet|opus|haiku|fable)/i.test(task.model));
        const trustedCost = (!hasUnknownCostBasis && !isNonClaudeModel)
          ? (obj.total_cost_usd ?? obj.usage?.total_cost_usd)
          : undefined;
        updateUsage(task, {
          ...(obj.usage || {}),
          ...(trustedCost !== undefined ? { total_cost_usd: trustedCost } : {})
        }, { cumulative: true });
      }
      if (typeof obj.result === 'string' && obj.result.trim()) {
        task.finalText = obj.result;
      }
      if (obj.is_error) {
        task.error = obj.result || 'Claude Code error';
      }
      return true;
    }
    return false;
  }

  if (engine === 'opencode') {
    if (obj.sessionID && !task.sessionId) task.sessionId = String(obj.sessionID);
    if (obj.type === 'step_start') {
      task.step = (task.step || 0) + 1;
      task.phase = 'thinking';
      return true;
    }
    if (obj.type === 'tool_use' && obj.part) {
      task.phase = 'tool';
      extractFilesFromTool(obj.part.tool, obj.part.state?.input, obj.part.state?.output, task);
      pushTimeline(task, {
        kind: 'tool_call',
        tool: obj.part.tool || 'tool',
        text: shortPreview(obj.part.state?.title || obj.part.state?.input, 180)
      });
      return true;
    }
    if (obj.type === 'text' && obj.part?.text) {
      task.phase = 'responding';
      task.finalText = String(obj.part.text);
      pushTimeline(task, { kind: 'text', text: shortPreview(obj.part.text, 220) });
      return true;
    }
    if (obj.type === 'step_finish' && obj.part?.tokens) {
      updateUsage(task, {
        inputTokens: obj.part.tokens.input,
        outputTokens: obj.part.tokens.output,
        cacheReadTokens: obj.part.tokens.cache?.read
      });
      return true;
    }
    if (obj.type === 'error') {
      task.error = obj.error?.data?.message || obj.error?.message || obj.message || 'OpenCode execution error';
      return true;
    }
    return false;
  }

  if (engine === 'gemini') {
    if (obj.type === 'init') {
      if (obj.session_id) task.sessionId = String(obj.session_id);
      if (obj.model) task.model = String(obj.model);
      return true;
    }
    if (obj.type === 'message' && obj.role === 'assistant' && typeof obj.content === 'string') {
      task.phase = 'responding';
      task.finalText = obj.delta ? `${task.finalText || ''}${obj.content}` : obj.content;
      if (!obj.delta && obj.content.trim()) {
        pushTimeline(task, { kind: 'text', text: shortPreview(obj.content, 220) });
      }
      return true;
    }
    if (obj.type === 'tool_use') {
      task.step = (task.step || 0) + 1;
      task.phase = 'tool';
      const toolName = String(obj.tool_name || obj.name || 'tool');
      extractFilesFromTool(toolName, obj.parameters || obj.input, '', task);
      pushTimeline(task, { kind: 'tool_call', tool: toolName, text: shortPreview(obj.parameters || obj.input, 180) });
      return true;
    }
    if (obj.type === 'tool_result') {
      const outText = typeof obj.output === 'string' ? obj.output : JSON.stringify(obj.output ?? '');
      pushTimeline(task, {
        kind: 'tool_result',
        tool: obj.tool_name || 'tool',
        status: obj.status === 'error' ? 'error' : 'completed',
        text: shortPreview(outText, 180)
      });
      return true;
    }
    if (obj.type === 'error') {
      task.error = obj.message || obj.error?.message || 'Gemini CLI error';
      return true;
    }
    if (obj.type === 'result') {
      if (obj.stats) {
        updateUsage(task, {
          inputTokens: obj.stats.input ?? obj.stats.input_tokens ?? obj.stats.inputTokens,
          outputTokens: obj.stats.output_tokens ?? obj.stats.outputTokens,
          cacheReadTokens: obj.stats.cached ?? obj.stats.cache_read_input_tokens ?? obj.stats.cached_tokens,
          totalTokens: obj.stats.total_tokens ?? obj.stats.totalTokens,
          total_cost_usd: obj.stats.total_cost_usd
        }, { inputIncludesCache: obj.stats.input === undefined });
      }
      if (obj.status === 'error' && !task.error) {
        task.error = obj.error?.message || 'Gemini CLI execution failed';
      }
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Fast, read-only workspace git status + diff inspector so main models (including Gemini Web)
 * can review CLI worker changes in ~50ms without reading whole files or spawning another LLM turn.
 */
export function inspectWorkspaceDiff({ cwd = process.cwd(), file = '', maxChars = 24_000 } = {}) {
  const targetDir = resolve(String(cwd || process.cwd()).trim());
  if (!existsSync(targetDir)) {
    return { ok: false, error: `Workspace directory does not exist: ${targetDir}` };
  }
  const cap = Math.min(48_000, Math.max(2000, Number(maxChars) || 24_000));
  const runGit = gitArgs => {
    const res = spawnSync('git', gitArgs, {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    return {
      ok: res.status === 0,
      errorCode: res.error?.code || '',
      stdout: String(res.stdout || ''),
      stderr: String(res.stderr || '').trim()
    };
  };

  const probe = runGit(['rev-parse', '--is-inside-work-tree']);
  if (probe.errorCode === 'ENOENT' || !probe.ok || probe.stdout.trim() !== 'true') {
    // Graceful fallback for non-Git folders (e.g. Desktop quick tests or fresh scratch folders)
    const recentFiles = [];
    try {
      for (const name of readdirSync(targetDir)) {
        if (name.startsWith('.')) continue;
        const full = join(targetDir, name);
        try {
          const st = statSync(full);
          if (st.isFile()) {
            recentFiles.push({ name, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch {}
      }
      recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {}
    return {
      ok: true,
      cwd: targetDir,
      isGitRepo: false,
      note: '当前目录不是 Git 仓库，已返回目录内最近修改的文件列表供核对。',
      recentFiles: recentFiles.slice(0, 15)
    };
  }

  const branch = runGit(['branch', '--show-current']).stdout.trim();
  const hasHead = runGit(['rev-parse', '--verify', 'HEAD']).ok;
  const statusArgs = ['status', '--short'];
  const statUnstagedArgs = ['diff', '--stat'];
  const statStagedArgs = ['diff', '--cached', '--stat'];
  const statHeadArgs = ['diff', 'HEAD', '--stat'];
  const diffArgs = ['diff', '--no-color'];
  const stagedArgs = ['diff', '--cached', '--no-color'];
  const cleanFile = typeof file === 'string' ? file.trim() : '';
  if (cleanFile) {
    statusArgs.push('--', cleanFile);
    statUnstagedArgs.push('--', cleanFile);
    statStagedArgs.push('--', cleanFile);
    statHeadArgs.push('--', cleanFile);
    diffArgs.push('--', cleanFile);
    stagedArgs.push('--', cleanFile);
  }

  const statusText = runGit(statusArgs).stdout.trim();
  const untrackedFiles = statusText
    ? statusText.split(/\r?\n/).filter(l => l.startsWith('?? ')).map(l => l.slice(3).trim())
    : [];
  const statText = hasHead
    ? runGit(statHeadArgs).stdout.trim()
    : [runGit(statStagedArgs).stdout.trim(), runGit(statUnstagedArgs).stdout.trim()].filter(Boolean).join('\n');
  const unstaged = runGit(diffArgs).stdout;
  const staged = runGit(stagedArgs).stdout;
  const combined = [
    staged ? `# Staged Changes\n${staged}` : '',
    unstaged ? `# Unstaged Changes\n${unstaged}` : ''
  ].filter(Boolean).join('\n\n');

  const truncated = combined.length > cap;
  const diff = truncated
    ? `${combined.slice(0, cap)}\n\n...[diff 已截断，共 ${combined.length} 字符；可传 file 参数单独查看某文件]`
    : combined;

  return {
    ok: true,
    cwd: targetDir,
    isGitRepo: true,
    branch,
    clean: !statusText,
    status: statusText || '(working tree clean)',
    stat: statText,
    untrackedFiles,
    diff,
    truncated,
    totalDiffChars: combined.length
  };
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 4000,
        windowsHide: true
      });
      return true;
    }
    // Try process-group kill first (matches `detached: true` in runner.mjs), fall back to single pid
    try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); }
    setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }, 1500).unref?.();
    return true;
  } catch {
    return false;
  }
}
