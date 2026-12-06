import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDshHeadlessConfig } from '../../lib/adapters.mjs';
import { createCliBridgeRunner } from '../../lib/runner.mjs';
import { clearFinishedTasks, readSettings, resetUsageStats, resolveDataDir, writeSettings } from '../../lib/store.mjs';

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', err => fail(err));
  });
}

function renderHtml() {
  return String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>驭码 CodePilot · 多引擎实时监控与 Token 看板</title>
<script src="/preload.js"></script>
<style>
  :root {
    --bg: #0b0d13;
    --bg-elev: #121622;
    --bg-card: rgba(20, 25, 37, 0.84);
    --bg-card-hover: rgba(28, 35, 52, 0.92);
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.16);
    --text: #eef2fb;
    --text-dim: #9aa6be;
    --text-muted: #657189;
    --dsh: #38e8ff;
    --pi: #f472b6;
    --codex: #34d399;
    --claude: #fb923c;
    --opencode: #a78bfa;
    --gemini: #60a5fa;
    --ok: #34d399;
    --err: #fb7185;
    --warn: #fbbf24;
    --radius: 12px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    background:
      radial-gradient(circle at 12% 0%, rgba(56, 232, 255, 0.08), transparent 42%),
      radial-gradient(circle at 88% 8%, rgba(108, 139, 255, 0.09), transparent 46%),
      var(--bg) !important;
    color: var(--text) !important;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif !important;
    font-size: 12.5px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    max-width: 720px;
    margin: 0 auto;
    padding: 12px 12px 24px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Header */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border-radius: var(--radius);
    background: linear-gradient(145deg, rgba(22, 28, 44, 0.92), rgba(14, 17, 27, 0.88));
    border: 1px solid var(--border);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .brand-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.18), rgba(108, 139, 255, 0.22));
    border: 1px solid rgba(56, 232, 255, 0.32);
    flex: 0 0 auto;
  }
  .brand-text h1 {
    font-size: 13.5px;
    font-weight: 650;
    letter-spacing: 0.3px;
    display: flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
  }
  .brand-sub {
    font-size: 11px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1.5px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    background: rgba(52, 211, 153, 0.12);
    color: var(--ok);
    border: 1px solid rgba(52, 211, 153, 0.28);
  }
  .live-pill.busy {
    background: rgba(56, 232, 255, 0.14);
    color: var(--dsh);
    border-color: rgba(56, 232, 255, 0.38);
  }
  .pulse-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .live-pill.busy .pulse-dot {
    animation: pulse 1.3s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.35; transform: scale(0.75); }
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
  }
  .icon-btn {
    height: 26px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text-dim);
    font-size: 11.5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    transition: all 0.16s ease;
    white-space: nowrap;
  }
  .icon-btn:hover {
    background: rgba(255, 255, 255, 0.09);
    color: var(--text);
    border-color: var(--border-strong);
  }
  .icon-btn.primary {
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.2), rgba(108, 139, 255, 0.22));
    border-color: rgba(56, 232, 255, 0.42);
    color: #dffaff;
  }
  .icon-btn.primary:hover {
    background: linear-gradient(135deg, rgba(56, 232, 255, 0.3), rgba(108, 139, 255, 0.32));
  }

  /* Token & Cost Analytics Panel */
  .stats-card {
    padding: 9px 11px;
    border-radius: var(--radius);
    background: linear-gradient(155deg, rgba(18, 24, 38, 0.9), rgba(12, 16, 26, 0.88));
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .stats-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .stats-title {
    font-size: 11px;
    font-weight: 650;
    color: var(--text-dim);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .stats-controls {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .mini-btn {
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text-muted);
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 5px;
    cursor: pointer;
  }
  .mini-btn:hover { color: var(--text); border-color: var(--border-strong); }
  .mini-btn.on { background: rgba(56, 232, 255, 0.14); color: #dffaff; border-color: rgba(56, 232, 255, 0.36); }
  .mini-btn.danger { background: rgba(251, 113, 133, 0.2); color: #fecdd3; border-color: rgba(251, 113, 133, 0.55); }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .stat-tile {
    padding: 7px 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
    min-width: 0;
  }
  .stat-k { font-size: 10px; color: var(--text-muted); white-space: nowrap; }
  .stat-v {
    font-size: 12.5px;
    font-weight: 700;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    margin-top: 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stat-s {
    font-size: 9.5px;
    color: var(--text-muted);
    margin-top: 1px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .eng-breakdown {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 6px;
    border-top: 1px solid var(--border);
  }
  .eng-breakdown[hidden] { display: none; }
  .eb-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .eb-left { display: flex; align-items: center; gap: 5px; min-width: 72px; font-weight: 600; }
  .eb-right { color: var(--text-muted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10px; }
  .resume-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 7px;
    background: rgba(56, 232, 255, 0.1);
    border: 1px solid rgba(56, 232, 255, 0.3);
    color: #ccf7ff;
    font-size: 11px;
  }
  .resume-pill[hidden] { display: none; }
  .resume-btn {
    padding: 3px 7px;
    border-radius: 6px;
    border: 1px solid rgba(56, 232, 255, 0.35);
    background: rgba(56, 232, 255, 0.1);
    color: #aef4ff;
    font-size: 10.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .resume-btn:hover { background: rgba(56, 232, 255, 0.22); }
  .final-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--text-muted);
    margin-bottom: -4px;
  }

  /* Engine Strip */
  .engine-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(98px, 1fr));
    gap: 6px;
  }
  .eng-card {
    position: relative;
    padding: 8px 9px;
    border-radius: 10px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    cursor: pointer;
    transition: all 0.16s ease;
    text-align: left;
    color: inherit;
    min-width: 0;
  }
  .eng-card:hover:not(.disabled) {
    background: var(--bg-card-hover);
    border-color: var(--border-strong);
    transform: translateY(-1px);
  }
  .eng-card.active {
    border-color: var(--eng-color, var(--dsh));
    box-shadow: 0 0 0 1px rgba(56, 232, 255, 0.16), 0 6px 18px rgba(0, 0, 0, 0.28);
    background: linear-gradient(160deg, rgba(28, 36, 54, 0.95), rgba(16, 20, 32, 0.9));
  }
  .eng-card.disabled {
    opacity: 0.42;
    cursor: not-allowed;
  }
  .eng-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    margin-bottom: 3px;
  }
  .eng-name {
    font-size: 12px;
    font-weight: 650;
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .eng-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-muted);
  }
  .eng-card.installed .eng-dot {
    background: var(--eng-color, var(--ok));
    box-shadow: 0 0 8px var(--eng-color, var(--ok));
  }
  .eng-default-tag {
    font-size: 9.5px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    color: var(--eng-color, var(--dsh));
    font-weight: 600;
  }
  .eng-meta {
    font-size: 10.5px;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }

  /* Banner */
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 11px;
    border-radius: 10px;
    background: rgba(251, 191, 36, 0.1);
    border: 1px solid rgba(251, 191, 36, 0.32);
    color: #fde68a;
    font-size: 11.5px;
  }
  .banner[hidden] { display: none; }

  /* Quick Launch Composer */
  .composer {
    padding: 11px;
    border-radius: var(--radius);
    background: var(--bg-card);
    border: 1px solid rgba(56, 232, 255, 0.28);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .composer[hidden] { display: none; }
  .composer-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .field label {
    display: block;
    font-size: 10.5px;
    color: var(--text-muted);
    margin-bottom: 3px;
  }
  .field input, .field select, .field textarea {
    width: 100%;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: rgba(8, 10, 16, 0.85);
    color: var(--text);
    padding: 6px 8px;
    font-size: 12px;
    font-family: inherit;
    outline: none;
  }
  .field input:focus, .field select:focus, .field textarea:focus {
    border-color: rgba(56, 232, 255, 0.55);
  }
  .field textarea {
    resize: vertical;
    min-height: 64px;
    line-height: 1.45;
  }
  .composer-foot {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }

  /* Section header */
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 2px 2px 0;
  }
  .sec-title {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text-dim);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .count-badge {
    padding: 0 6px;
    border-radius: 999px;
    font-size: 10.5px;
    background: rgba(255, 255, 255, 0.08);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .filter-tabs {
    display: flex;
    gap: 3px;
    background: rgba(255, 255, 255, 0.04);
    padding: 2px;
    border-radius: 7px;
    border: 1px solid var(--border);
  }
  .ftab {
    border: none;
    background: transparent;
    color: var(--text-muted);
    font-size: 10.5px;
    padding: 2px 7px;
    border-radius: 5px;
    cursor: pointer;
  }
  .ftab.on {
    background: rgba(255, 255, 255, 0.11);
    color: var(--text);
    font-weight: 600;
  }

  /* Task List */
  .task-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .empty-state {
    padding: 28px 16px;
    text-align: center;
    border-radius: var(--radius);
    border: 1px dashed var(--border);
    background: rgba(16, 20, 30, 0.45);
    color: var(--text-muted);
  }
  .empty-state strong {
    display: block;
    color: var(--text-dim);
    margin-bottom: 5px;
    font-size: 13px;
  }
  .task-card {
    border-radius: 11px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    overflow: hidden;
    transition: border-color 0.16s ease, background 0.16s ease;
  }
  .task-card:hover {
    border-color: var(--border-strong);
  }
  .task-card.running {
    border-color: rgba(56, 232, 255, 0.34);
    box-shadow: 0 0 22px rgba(56, 232, 255, 0.07);
  }
  .task-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 9px 10px;
    cursor: pointer;
  }
  .status-ic {
    width: 18px;
    height: 18px;
    flex: 0 0 auto;
    display: grid;
    place-items: center;
  }
  .spin { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  .task-main {
    flex: 1 1 auto;
    min-width: 0;
  }
  .task-title-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .task-role {
    font-weight: 600;
    font-size: 12.5px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .eng-pill {
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    letter-spacing: 0.4px;
    flex: 0 0 auto;
    border: 1px solid currentColor;
    background: rgba(255, 255, 255, 0.04);
  }
  .task-sub {
    margin-top: 2px;
    font-size: 11px;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-variant-numeric: tabular-nums;
  }
  .task-right {
    display: flex;
    align-items: center;
    gap: 7px;
    flex: 0 0 auto;
  }
  .ring-wrap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--dsh);
  }
  .model-tag {
    max-width: 116px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 2px 6px;
    border-radius: 6px;
    font-size: 10.5px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .stop-btn {
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid rgba(251, 113, 133, 0.45);
    background: rgba(251, 113, 133, 0.14);
    color: #fda4af;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .stop-btn:hover {
    background: rgba(251, 113, 133, 0.26);
  }

  /* Expanded Detail */
  .task-detail {
    border-top: 1px solid var(--border);
    background: rgba(9, 11, 17, 0.72);
    padding: 10px 11px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .metrics {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .metric-box {
    padding: 6px 8px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
  }
  .metric-k {
    font-size: 10px;
    color: var(--text-muted);
  }
  .metric-v {
    font-size: 12px;
    font-weight: 650;
    color: var(--text);
    font-variant-numeric: tabular-nums;
    margin-top: 1px;
  }
  .meta-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--text-muted);
  }
  .code-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 10.5px;
    cursor: pointer;
  }
  .code-chip:hover { border-color: var(--border-strong); color: var(--text); }
  .files-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .file-chip {
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(52, 211, 153, 0.1);
    border: 1px solid rgba(52, 211, 153, 0.26);
    color: #6ee7b7;
    font-size: 10.5px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  .timeline {
    max-height: 220px;
    overflow-y: auto;
    border-radius: 8px;
    background: rgba(5, 7, 12, 0.85);
    border: 1px solid var(--border);
    padding: 7px 8px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 11px;
  }
  .tl-item {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    line-height: 1.4;
    word-break: break-word;
  }
  .tl-tag {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 4px;
    font-size: 9.5px;
    font-weight: 600;
    margin-top: 1px;
  }
  .tl-tag.thinking { background: rgba(167, 139, 250, 0.16); color: #c4b5fd; }
  .tl-tag.tool_call { background: rgba(56, 232, 255, 0.14); color: #67e8f9; }
  .tl-tag.tool_result { background: rgba(52, 211, 153, 0.14); color: #6ee7b7; }
  .tl-tag.text { background: rgba(251, 191, 36, 0.14); color: #fde68a; }
  .tl-tag.status { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
  .tl-text { color: var(--text-dim); flex: 1; }
  .final-box {
    padding: 8px 9px;
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border);
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 11.5px;
    color: var(--text);
    max-height: 180px;
    overflow-y: auto;
  }
  .err-box {
    padding: 8px 9px;
    border-radius: 8px;
    background: rgba(251, 113, 133, 0.1);
    border: 1px solid rgba(251, 113, 133, 0.32);
    color: #fecdd3;
    font-size: 11.5px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .toast {
    position: fixed;
    bottom: 14px;
    left: 50%;
    transform: translateX(-50%);
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(18, 24, 38, 0.96);
    border: 1px solid rgba(56, 232, 255, 0.4);
    color: #e0f7ff;
    font-size: 11.5px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease;
    z-index: 50;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <div class="brand-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path d="M5 7L10 12L5 17" stroke="#38e8ff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M12 17H19" stroke="#fbbf24" stroke-width="2.3" stroke-linecap="round"/>
          <circle cx="17.5" cy="7.5" r="2.5" fill="#6c8bff"/>
        </svg>
      </div>
      <div class="brand-text">
        <h1>驭码 <span style="font-weight:500;font-size:11.5px;color:var(--text-dim);">CodePilot</span> <span id="live-pill" class="live-pill"><span class="pulse-dot"></span><span id="live-text">就绪</span></span></h1>
        <div class="brand-sub" id="brand-sub">主脑规划验收 · 本地满血执行</div>
      </div>
    </div>
    <div class="actions">
      <button class="icon-btn primary" id="toggle-compose-btn" title="快速发起任务">＋ 派发</button>
      <button class="icon-btn" id="copy-web-prompt-btn" title="复制给网页版 Gemini / ChatGPT 的最佳分工指令">📋 指令</button>
      <button class="icon-btn" id="sound-btn" title="后台任务完成时播放轻提示音">🔔</button>
      <button class="icon-btn" id="sync-dsh-btn" title="同步 DSH 桌面配置到 headless">↻ 同步</button>
      <button class="icon-btn" id="clear-btn" title="清空已完成的历史记录（不清除累计 Token 统计）">清空</button>
    </div>
  </header>

  <section class="stats-card" id="stats-card">
    <div class="stats-head">
      <div class="stats-title">📊 Token 与缓存统计 <span class="count-badge" id="stats-date-tag">今日</span></div>
      <div class="stats-controls">
        <button class="mini-btn on" data-scope="today">今日</button>
        <button class="mini-btn" data-scope="allTime">累计</button>
        <button class="mini-btn" id="toggle-eb-btn">分引擎</button>
        <button class="mini-btn" id="reset-stats-btn" title="重置累计统计账本">重置</button>
      </div>
    </div>
    <div class="stats-grid" id="stats-grid">
      <div class="stat-tile"><div class="stat-k">任务 / 步数</div><div class="stat-v">0 次 · 0 步</div><div class="stat-s">等待统计</div></div>
      <div class="stat-tile"><div class="stat-k">新增输入 / 输出</div><div class="stat-v">0 / 0</div><div class="stat-s">实际计费 Token</div></div>
      <div class="stat-tile"><div class="stat-k">缓存命中读取</div><div class="stat-v" style="color:var(--dsh)">0</div><div class="stat-s">命中率 0%</div></div>
      <div class="stat-tile"><div class="stat-k">估算费用 (参考)</div><div class="stat-v">$0.000</div><div class="stat-s">≈ ¥0.00</div></div>
    </div>
    <div class="eng-breakdown" id="eng-breakdown" hidden></div>
  </section>

  <section class="engine-grid" id="engine-grid"></section>

  <div class="banner" id="auth-banner" hidden style="background:rgba(251,113,133,0.12);border-color:rgba(251,113,133,0.38);color:#fecdd3;">
    <span>独立安全模式：请使用终端输出的完整 <code>?token=...</code> 链接打开，或粘贴访问令牌：</span>
    <div style="display:flex;gap:5px;align-items:center;">
      <input id="auth-token-input" placeholder="粘贴 token" style="width:130px;height:26px;padding:0 7px;border-radius:6px;border:1px solid var(--border-strong);background:rgba(8,10,16,0.9);color:var(--text);font-size:11px;" />
      <button class="icon-btn primary" id="auth-save-btn">解锁</button>
    </div>
  </div>

  <div class="banner" id="dsh-banner" hidden>
    <span id="dsh-banner-text">检测到 DSH 尚未配置 headless 模型路由</span>
    <button class="icon-btn primary" id="banner-sync-btn">一键同步配置</button>
  </div>

  <section class="composer" id="composer" hidden>
    <div class="resume-pill" id="c-resume-bar" hidden>
      <span id="c-resume-text">续接会话: -</span>
      <button class="mini-btn" id="c-resume-clear">取消续接</button>
    </div>
    <div class="composer-row">
      <div class="field">
        <label>执行引擎</label>
        <select id="c-engine"></select>
      </div>
      <div class="field">
        <label>权限级别</label>
        <select id="c-perm">
          <option value="workspace-write">workspace-write（读写+执行）</option>
          <option value="read-only">read-only（只读查验）</option>
          <option value="full-access">full-access（完全访问）</option>
        </select>
      </div>
    </div>
    <div class="composer-row">
      <div class="field">
        <label>任务标题</label>
        <input id="c-role" placeholder="例如：DSH 连通性测试" value="快速执行任务" />
      </div>
      <div class="field">
        <label>模型覆盖 (可选)</label>
        <input id="c-model" placeholder="留空使用默认，如 deepseek-v4.1-flash" />
      </div>
    </div>
    <div class="field">
      <label>工作目录 (cwd)</label>
      <input id="c-cwd" placeholder="项目绝对路径" />
    </div>
    <div class="field">
      <label>任务指令 (Prompt)</label>
      <textarea id="c-prompt" placeholder="输入交给本地 CLI 执行的具体任务..."></textarea>
    </div>
    <div class="composer-foot">
      <button class="icon-btn" id="c-cancel">取消</button>
      <button class="icon-btn primary" id="c-submit">立即派发</button>
    </div>
  </section>

  <div class="sec-head">
    <div class="sec-title">子智能体任务 <span class="count-badge" id="task-count">0</span></div>
    <div class="filter-tabs" id="filter-tabs">
      <button class="ftab on" data-f="all">全部</button>
      <button class="ftab" data-f="running">运行中</button>
      <button class="ftab" data-f="done">已结束</button>
    </div>
  </div>

  <section class="task-list" id="task-list"></section>
</div>
<div class="toast" id="toast"></div>

<script>
(() => {
  function resolveInitialToken() {
    const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
    if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) return cfg.token.trim();
    const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__)
      ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
      : (location.search || '');
    const q = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : ('?' + rawSearch));
    const fromUrl = (q.get('token') || '').trim();
    if (fromUrl) {
      try { sessionStorage.setItem('agy_cli_bridge_token', fromUrl); } catch {}
      return fromUrl;
    }
    try { return (sessionStorage.getItem('agy_cli_bridge_token') || '').trim(); } catch { return ''; }
  }

  let token = resolveInitialToken();
  const authUrl = p => p;
  const authHeaders = json => {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (token) h['x-sidecar-token'] = token;
    return h;
  };

  function fileUriToPath(uri) {
    if (!uri || typeof uri !== 'string') return '';
    if (!uri.startsWith('file://')) return uri;
    try {
      const u = new URL(uri);
      let p = decodeURIComponent(u.pathname || '');
      if (u.hostname) {
        return '\\\\' + u.hostname + p.replace(/\//g, '\\');
      }
      if (/^\/[a-zA-Z]:(\/|$)/.test(p)) p = p.slice(1).replace(/\//g, '\\');
      return p;
    } catch {
      return '';
    }
  }

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange(uris => {
      const cwdEl = document.getElementById('c-cwd');
      if (cwdEl && !cwdEl.value && Array.isArray(uris) && uris[0]) {
        const parsed = fileUriToPath(uris[0]);
        if (parsed) cwdEl.value = parsed;
      }
    });
  }

  let state = null;
  let filter = 'all';
  let statsScope = 'today';
  let showBreakdown = false;
  let resumeSessionId = '';
  let soundEnabled = (() => {
    try { return localStorage.getItem('agy_cli_bridge_sound') !== '0'; } catch { return true; }
  })();
  let prevRunningIds = new Set();
  let expandedId = '';
  let toastTimer = null;
  let lastEnginesSig = '';
  let lastStatsSig = '';
  let lastTasksSig = '';
  let lastActiveCount = -1;
  let pollInFlight = false;
  let submittingRun = false;
  let resetConfirmTimer = null;
  let resetConfirmArmed = false;

  const ENGINE_COLORS = { dsh: '#38e8ff', pi: '#f472b6', codex: '#34d399', claude: '#fb923c', opencode: '#a78bfa', gemini: '#60a5fa' };
  const WEB_AI_PROMPT = [
    '你是总架构师与代码验收官。接到编码任务时请严格按以下分工协作：',
    '1. 先用 filesystem 只读查看关键目录和核心代码，制定清晰的修改方案；',
    '2. 所有多文件编码、重构、ESLint 检查、单测编写与排错闭环，一律调用 cli-bridge 的 cli_worker_run 派发给本地 dsh 引擎执行（务必传入绝对路径 cwd；若返回 stillRunning: true，继续调 cli_worker_run({ taskId, waitOnly: true }) 等待收尾），不要在网页端逐行输出长文件；',
    '3. 本地引擎完成后，优先调用 cli_workspace_diff({ cwd }) 秒级查看完整 git diff 进行严格代码验收；如需返工，传回原 sessionId 让原引擎带上下文修复。'
  ].join('\n');

  function playChime(ok = true) {
    if (!soundEnabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ac = new AC();
      const notes = ok ? [587.33, 880] : [440, 311.13];
      notes.forEach((freq, idx) => {
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const t0 = ac.currentTime + idx * 0.11;
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(0.08, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.start(t0);
        osc.stop(t0 + 0.24);
      });
      setTimeout(() => ac.close().catch(() => {}), 600);
    } catch {}
  }

  function syncSoundBtn() {
    const b = document.getElementById('sound-btn');
    if (b) {
      b.textContent = soundEnabled ? '🔔' : '🔇';
      b.title = soundEnabled ? '后台任务完成提示音：已开启（点击静音）' : '后台任务完成提示音：已静音（点击开启）';
    }
  }
  syncSoundBtn();

  function setResumeSession(sid, label = '') {
    resumeSessionId = String(sid || '').trim();
    const bar = document.getElementById('c-resume-bar');
    const txt = document.getElementById('c-resume-text');
    if (bar && txt) {
      bar.hidden = !resumeSessionId;
      txt.textContent = resumeSessionId ? ('续接会话: ' + resumeSessionId.slice(0, 28) + (label ? (' · ' + label) : '')) : '';
    }
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  async function copyText(text, okMsg = '已复制') {
    const payload = String(text ?? '');
    if (!payload) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(payload);
        showToast(okMsg);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = payload;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) {
        showToast(okMsg);
        return true;
      }
    } catch {}
    showToast('复制失败，请手动选中复制');
    return false;
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    if (s < 60) return ((ms || 0) / 1000).toFixed(s < 10 ? 1 : 0) + 's';
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + 'm ' + rem + 's';
  }

  function fmtNum(n) {
    const v = Number(n) || 0;
    if (v >= 1000000) return (v / 1000000).toFixed(1) + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(v);
  }

  function statusIcon(status) {
    if (status === 'running') {
      return '<svg class="spin" width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="rgba(56,232,255,0.22)" stroke-width="2.6"/><path d="M21 12a9 9 0 0 0-9-9" stroke="#38e8ff" stroke-width="2.6" stroke-linecap="round"/></svg>';
    }
    if (status === 'completed') {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(52,211,153,0.16)" stroke="#34d399" stroke-width="1.8"/><path d="M8.5 12.2l2.3 2.4 4.8-5" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (status === 'stopped') {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(251,191,36,0.14)" stroke="#fbbf24" stroke-width="1.8"/><rect x="9" y="9" width="6" height="6" rx="1" fill="#fbbf24"/></svg>';
    }
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" fill="rgba(251,113,133,0.16)" stroke="#fb7185" stroke-width="1.8"/><path d="M9.5 9.5l5 5m0-5l-5 5" stroke="#fb7185" stroke-width="2" stroke-linecap="round"/></svg>';
  }

  function ringGauge(pct, color) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 6.5, c = 2 * Math.PI * r;
    const off = c * (1 - p / 100);
    return '<span class="ring-wrap" style="color:' + color + '" title="提示词缓存命中率">'
      + '<svg width="16" height="16" viewBox="0 0 18 18"><circle cx="9" cy="9" r="' + r + '" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="2.2"/>'
      + '<circle cx="9" cy="9" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="2.2" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 9 9)" stroke-linecap="round"/></svg>'
      + '<span>' + Math.round(p) + '%</span></span>';
  }

  function phaseLabel(task) {
    if (task.status === 'completed') return '已完成 · ' + (task.step || 1) + ' 步' + (task.touchedFiles?.length ? (' · ' + task.touchedFiles.length + ' 文件') : '');
    if (task.status === 'stopped') return '已手动停止 · 第 ' + (task.step || 0) + ' 步';
    if (task.status === 'failed') return '失败 · ' + (task.error || '执行异常').slice(0, 48);
    const map = { starting: '正在启动', thinking: '深度思考中', tool: '正在调用工具', responding: '正在汇总结果' };
    return 'Step ' + (task.step || 1) + ' · ' + (map[task.phase] || '执行中');
  }

  function hasSelectionIn(container) {
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString()) return false;
      return Boolean(sel.anchorNode && container.contains(sel.anchorNode));
    } catch {
      return false;
    }
  }

  function render(forceDom = false) {
    if (!state) return;
    const engines = state.engines || {};
    const settings = state.settings || {};
    const active = state.activeTasks || [];
    const recent = state.recentTasks || [];
    const all = [...active, ...recent];

    // Top live pill & auxiliary pane tab badge
    const pill = document.getElementById('live-pill');
    const liveText = document.getElementById('live-text');
    pill.classList.toggle('busy', active.length > 0);
    liveText.textContent = active.length > 0 ? (active.length + ' 运行中') : '就绪';
    if (active.length !== lastActiveCount) {
      lastActiveCount = active.length;
      try {
        window.sidecar?.ui?.setTabTitle?.(active.length > 0 ? ('驭码 (' + active.length + ')') : null);
      } catch {}
    }

    // Detect running -> terminal transition for gentle completion chime
    const curRunningIds = new Set(active.map(t => t.id));
    if (prevRunningIds.size > 0) {
      for (const oldId of prevRunningIds) {
        if (!curRunningIds.has(oldId)) {
          const finished = recent.find(t => t.id === oldId);
          if (finished) playChime(finished.status === 'completed');
          break;
        }
      }
    }
    prevRunningIds = curRunningIds;

    // Token & Cost Analytics Card
    const stats = state.stats || {};
    const bucket = (statsScope === 'allTime' ? stats.allTime : stats.today) || {};
    const statsSig = JSON.stringify({ scope: statsScope, eb: showBreakdown, bucket, byEngine: stats.byEngine || {} });
    if (forceDom || statsSig !== lastStatsSig) {
      const dateTag = document.getElementById('stats-date-tag');
      if (dateTag) dateTag.textContent = statsScope === 'allTime' ? '历史累计' : ('今日 ' + (stats.todayKey || ''));
      const usd = Number(bucket.estimatedCostUsd || 0);
      const cny = usd * 7.25;
      const savPct = Number(bucket.cacheSavingsPercent || 0);
      const statsGrid = document.getElementById('stats-grid');
      if (statsGrid) {
        statsGrid.innerHTML =
          '<div class="stat-tile" title="成功 ' + (bucket.completed || 0) + ' / 失败 ' + (bucket.failed || 0) + ' / 停止 ' + (bucket.stopped || 0) + '">'
          + '<div class="stat-k">任务 / 步数</div>'
          + '<div class="stat-v">' + (bucket.tasks || 0) + ' 次 · ' + (bucket.steps || 0) + ' 步</div>'
          + '<div class="stat-s">耗时 ' + fmtDuration(bucket.durationMs || 0) + '</div></div>'
          + '<div class="stat-tile" title="新增输入 ' + (bucket.inputTokens || 0) + ' · 累计输出 ' + (bucket.outputTokens || 0) + '">'
          + '<div class="stat-k">新增输入 / 输出</div>'
          + '<div class="stat-v">' + fmtNum(bucket.inputTokens || 0) + ' / ' + fmtNum(bucket.outputTokens || 0) + '</div>'
          + '<div class="stat-s">总消耗 ' + fmtNum((bucket.inputTokens || 0) + (bucket.outputTokens || 0)) + ' 净 Token</div></div>'
          + '<div class="stat-tile" title="累计缓存命中读取 ' + (bucket.cacheReadTokens || 0) + ' Token">'
          + '<div class="stat-k">缓存命中读取</div>'
          + '<div class="stat-v" style="color:var(--dsh)">' + fmtNum(bucket.cacheReadTokens || 0) + '</div>'
          + '<div class="stat-s">综合命中 ' + (bucket.cacheHitPercent || 0) + '%</div></div>'
          + '<div class="stat-tile" title="按官方 API 参考单价估算，未计入平台折扣">'
          + '<div class="stat-k">参考估算费用</div>'
          + '<div class="stat-v">$' + (usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)) + '</div>'
          + '<div class="stat-s">≈ ¥' + cny.toFixed(2) + (savPct > 1 ? (' · 缓存省 ' + savPct + '%') : '') + '</div></div>';
      }
      const ebEl = document.getElementById('eng-breakdown');
      if (ebEl) {
        ebEl.hidden = !showBreakdown;
        if (showBreakdown) {
          const rows = Object.entries(stats.byEngine || {})
            .filter(([, b]) => (b?.tasks || 0) > 0)
            .sort((a, b) => ((b[1].inputTokens + b[1].cacheReadTokens + b[1].outputTokens) - (a[1].inputTokens + a[1].cacheReadTokens + a[1].outputTokens)));
          ebEl.innerHTML = rows.length
            ? rows.map(([engId, b]) => {
              const col = ENGINE_COLORS[engId] || '#38e8ff';
              const eUsd = Number(b.estimatedCostUsd || 0);
              return '<div class="eb-row"><span class="eb-left"><span class="eng-dot" style="background:' + col + '"></span>' + esc(engId.toUpperCase()) + ' (' + b.tasks + '次)</span>'
                + '<span class="eb-right">入 ' + fmtNum(b.inputTokens) + ' · 缓存 ' + fmtNum(b.cacheReadTokens) + ' (' + (b.cacheHitPercent || 0) + '%) · 出 ' + fmtNum(b.outputTokens) + ' · ~$' + eUsd.toFixed(3) + '</span></div>';
            }).join('')
            : '<div class="eb-row"><span class="eb-right">暂无分引擎记录</span></div>';
        }
      }
      lastStatsSig = statsSig;
    }

    // Engines strip (only re-render when engine metadata or defaultEngine changes)
    const grid = document.getElementById('engine-grid');
    const cEngine = document.getElementById('c-engine');
    const enginesSig = JSON.stringify({
      def: settings.defaultEngine,
      list: Object.values(engines).map(e => [e.id, e.installed, e.model, e.version, e.path])
    });
    if (forceDom || enginesSig !== lastEnginesSig) {
      const prevSel = cEngine.value || settings.defaultEngine || 'dsh';
      grid.innerHTML = Object.values(engines).map(e => {
        const isActive = settings.defaultEngine === e.id;
        const cls = ['eng-card', e.installed ? 'installed' : 'disabled', isActive ? 'active' : ''].filter(Boolean).join(' ');
        const sub = e.installed ? (e.model || e.version || '已安装') : '未安装';
        return '<button class="' + cls + '" data-eng="' + esc(e.id) + '" style="--eng-color:' + esc(e.color) + '" title="' + esc(e.name + (e.path ? ('\n' + e.path) : '\n未在 PATH 中检测到')) + '">'
          + '<div class="eng-top"><span class="eng-name"><span class="eng-dot"></span>' + esc(e.shortName) + '</span>'
          + (isActive ? '<span class="eng-default-tag">默认</span>' : '')
          + '</div><div class="eng-meta">' + esc(sub) + '</div></button>';
      }).join('');

      if (document.activeElement !== cEngine) {
        const installedList = Object.values(engines).filter(e => e.installed);
        cEngine.innerHTML = installedList.length
          ? installedList
              .map(e => '<option value="' + esc(e.id) + '"' + (e.id === prevSel ? ' selected' : '') + '>' + esc(e.shortName + ' — ' + (e.model || e.name)) + '</option>')
              .join('')
          : '<option value="" disabled selected>未检测到已安装的本地编程 CLI</option>';
      }
      lastEnginesSig = enginesSig;
    }

    const cwdEl = document.getElementById('c-cwd');
    if (cwdEl && !cwdEl.value) {
      cwdEl.value = all[0]?.cwd || settings.lastWorkspaces?.[0] || '';
    }

    // DSH config banner
    const dsh = engines.dsh;
    const banner = document.getElementById('dsh-banner');
    if (dsh?.installed && dsh.dshConfig && !dsh.dshConfig.headlessConfigured) {
      banner.hidden = false;
      document.getElementById('dsh-banner-text').textContent = dsh.dshConfig.syncSource
        ? ('检测到 DSH ' + dsh.dshConfig.syncSource.profile + ' 已配 ' + dsh.dshConfig.syncSource.model + '，可一键同步给 headless')
        : 'DSH headless 尚未配置模型路由，请先在 dsh web 配置模型';
    } else {
      banner.hidden = true;
    }

    // Filtered tasks
    const list = all.filter(t => filter === 'all' ? true : (filter === 'running' ? t.status === 'running' : t.status !== 'running'));
    document.getElementById('task-count').textContent = String(list.length);

    const listEl = document.getElementById('task-list');
    if (!forceDom && hasSelectionIn(listEl)) {
      return;
    }

    const tasksSig = JSON.stringify({
      filter,
      expandedId,
      items: list.map(t => [
        t.id,
        t.status,
        t.phase,
        t.step,
        Math.floor((t.durationMs || 0) / 500),
        t.usage?.cacheHitPercent || 0,
        t.usage?.contextTokens || t.usage?.totalTokens || 0,
        t.usage?.outputTokens || 0,
        t.touchedFiles?.length || 0,
        expandedId === t.id ? (t.timeline?.length || 0) : 0,
        expandedId === t.id ? (t.timeline?.[t.timeline.length - 1]?.at || 0) : 0,
        expandedId === t.id ? (t.timeline?.[t.timeline.length - 1]?.text || '') : '',
        expandedId === t.id ? (t.finalText?.length || 0) : 0,
        t.error || ''
      ])
    });
    if (!forceDom && tasksSig === lastTasksSig) {
      return;
    }
    lastTasksSig = tasksSig;

    if (!list.length) {
      listEl.innerHTML = '<div class="empty-state"><strong>暂无执行任务</strong>在对话中下达编码任务，或点击右上角「＋ 派发」直接驱动本地满血 CLI（DSH / Pi / Codex / Claude / OpenCode / Gemini）。</div>';
      return;
    }

    // Capture scroll state of expanded card before replacing DOM
    let prevTlScrollTop = 0;
    let tlStickBottom = true;
    let prevFinalScrollTop = 0;
    if (expandedId) {
      const openCard = listEl.querySelector('.task-card[data-id="' + CSS.escape(expandedId) + '"]');
      if (openCard) {
        const tlEl = openCard.querySelector('.timeline');
        if (tlEl) {
          prevTlScrollTop = tlEl.scrollTop;
          tlStickBottom = (tlEl.scrollHeight - tlEl.scrollTop - tlEl.clientHeight) < 28;
        }
        const fbEl = openCard.querySelector('.final-box');
        if (fbEl) prevFinalScrollTop = fbEl.scrollTop;
      }
    }

    listEl.innerHTML = list.map(t => {
      const col = ENGINE_COLORS[t.engine] || '#38e8ff';
      const isOpen = expandedId === t.id;
      const cachePct = t.usage?.cacheHitPercent || 0;
      const ctxTok = t.usage?.contextTokens || t.usage?.totalTokens || 0;
      const outTok = t.usage?.outputTokens || 0;
      const tokTip = '上下文峰值: ' + fmtNum(ctxTok)
        + ' · 新增输入: ' + fmtNum(t.usage?.inputTokens || 0)
        + ' · 缓存命中读取: ' + fmtNum(t.usage?.cacheReadTokens || 0)
        + ' · 累计输出: ' + fmtNum(outTok);
      const tlMap = { thinking: '思考', tool_call: '工具', tool_result: '结果', text: '输出', status: '状态' };

      let detailHtml = '';
      if (isOpen) {
        const tlHtml = (t.timeline || []).map(item =>
          '<div class="tl-item"><span class="tl-tag ' + esc(item.kind || 'status') + '">' + esc(item.tool || tlMap[item.kind] || '日志') + '</span>'
          + '<span class="tl-text">' + esc(item.text || '') + '</span></div>'
        ).join('') || '<div class="tl-item"><span class="tl-text">暂无事件日志</span></div>';

        const filesHtml = (t.touchedFiles || []).length
          ? '<div class="files-row">' + t.touchedFiles.map(f => '<span class="file-chip">' + esc(f) + '</span>').join('') + '</div>'
          : '';

        detailHtml = '<div class="task-detail">'
          + '<div class="metrics">'
          + '<div class="metric-box"><div class="metric-k">步数</div><div class="metric-v">' + (t.step || 0) + ' 步</div></div>'
          + '<div class="metric-box"><div class="metric-k">缓存命中</div><div class="metric-v" style="color:' + col + '">' + cachePct + '%</div></div>'
          + '<div class="metric-box" title="' + esc(tokTip) + '"><div class="metric-k">上下文 / 输出</div><div class="metric-v">' + fmtNum(ctxTok) + ' / ' + fmtNum(outTok) + '</div></div>'
          + '<div class="metric-box"><div class="metric-k">耗时</div><div class="metric-v">' + fmtDuration(t.durationMs) + '</div></div>'
          + '</div>'
          + '<div class="meta-line">'
          + (t.sessionId ? '<span class="code-chip" data-copy="' + esc(t.sessionId) + '" title="点击复制 Session ID">ID: ' + esc(t.sessionId.slice(0, 26)) + '</span>' : '')
          + '<span class="code-chip" data-copy="' + esc(t.cwd) + '" title="点击复制工作目录">' + esc(t.cwd) + '</span>'
          + '</div>'
          + filesHtml
          + '<div class="timeline">' + tlHtml + '</div>'
          + (t.error ? '<div class="err-box">' + esc(t.error) + '</div>' : '')
          + (t.finalText ? '<div class="final-head"><span>最终输出</span><button class="mini-btn" data-copy-final="' + esc(t.id) + '">复制结果</button></div><div class="final-box">' + esc(t.finalText) + '</div>' : '')
          + '</div>';
      }

      return '<article class="task-card ' + esc(t.status) + '" data-id="' + esc(t.id) + '">'
        + '<div class="task-row" data-toggle="' + esc(t.id) + '">'
        + '<div class="status-ic">' + statusIcon(t.status) + '</div>'
        + '<div class="task-main">'
        + '<div class="task-title-line"><span class="task-role" title="' + esc(t.promptPreview || t.role) + '">' + esc(t.role) + '</span>'
        + '<span class="eng-pill" style="color:' + col + '">' + esc((t.engine || '').toUpperCase()) + '</span></div>'
        + '<div class="task-sub"><span>' + esc(phaseLabel(t)) + '</span><span>·</span><span>' + fmtDuration(t.durationMs) + '</span></div>'
        + '</div>'
        + '<div class="task-right">'
        + (cachePct > 0 ? ringGauge(cachePct, col) : '')
        + '<span class="model-tag" title="' + esc(t.model) + '">' + esc(t.model || t.engine) + '</span>'
        + (t.status !== 'running' && t.sessionId ? '<button class="resume-btn" data-resume="' + esc(t.id) + '" title="带原上下文续聊追问">↻ 续聊</button>' : '')
        + (t.status === 'running' ? '<button class="stop-btn" data-stop="' + esc(t.id) + '">停止</button>' : '')
        + '</div>'
        + '</div>'
        + detailHtml
        + '</article>';
    }).join('');

    // Restore scroll positions on expanded card
    if (expandedId) {
      const openCard = listEl.querySelector('.task-card[data-id="' + CSS.escape(expandedId) + '"]');
      if (openCard) {
        const tlEl = openCard.querySelector('.timeline');
        if (tlEl) {
          tlEl.scrollTop = tlStickBottom ? tlEl.scrollHeight : prevTlScrollTop;
        }
        const fbEl = openCard.querySelector('.final-box');
        if (fbEl) fbEl.scrollTop = prevFinalScrollTop;
      }
    }
  }

  async function poll(force = false) {
    if (pollInFlight) return;
    if (!force && document.hidden) return;
    pollInFlight = true;
    try {
      const res = await fetch(authUrl('/api/status'), { headers: authHeaders(false), cache: 'no-store' });
      const authBanner = document.getElementById('auth-banner');
      if (res.status === 401) {
        if (authBanner) authBanner.hidden = false;
        return;
      }
      if (authBanner) authBanner.hidden = true;
      if (!res.ok) return;
      state = await res.json();
      render(false);
    } catch {} finally {
      pollInFlight = false;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll(true);
  });

  document.getElementById('auth-save-btn')?.addEventListener('click', async () => {
    const val = (document.getElementById('auth-token-input')?.value || '').trim();
    if (!val) return;
    token = val;
    try { sessionStorage.setItem('agy_cli_bridge_token', val); } catch {}
    await poll(true);
  });

  document.getElementById('engine-grid').addEventListener('click', async e => {
    const card = e.target.closest('.eng-card');
    if (!card || card.classList.contains('disabled')) return;
    const eng = card.dataset.eng;
    try {
      const res = await fetch(authUrl('/api/settings'), {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({ defaultEngine: eng })
      });
      if (res.ok) {
        showToast('默认执行引擎已切换为 ' + eng.toUpperCase());
        await poll(true);
      } else {
        showToast('切换失败 (' + res.status + ')');
      }
    } catch {
      showToast('连接面板服务失败');
    }
  });

  async function doSyncDsh() {
    try {
      const res = await fetch(authUrl('/api/sync-dsh'), { method: 'POST', headers: authHeaders(true), body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (data.ok) showToast('已从 ' + data.sourceProfile + ' 同步 ' + data.model + ' 到 DSH headless');
      else showToast(data.error || '同步失败');
      await poll(true);
    } catch {
      showToast('同步请求失败，请检查面板服务');
    }
  }
  document.getElementById('sync-dsh-btn').addEventListener('click', doSyncDsh);
  document.getElementById('banner-sync-btn').addEventListener('click', doSyncDsh);

  document.getElementById('copy-web-prompt-btn')?.addEventListener('click', async () => {
    await copyText(WEB_AI_PROMPT, '已复制网页版 AI 分工指令，可直接粘贴进 Custom Instructions / Gem');
  });

  document.getElementById('sound-btn')?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    try { localStorage.setItem('agy_cli_bridge_sound', soundEnabled ? '1' : '0'); } catch {}
    syncSoundBtn();
    if (soundEnabled) playChime(true);
    showToast(soundEnabled ? '已开启任务完成提示音' : '已静音提示音');
  });

  function disarmResetBtn() {
    resetConfirmArmed = false;
    clearTimeout(resetConfirmTimer);
    resetConfirmTimer = null;
    const btn = document.getElementById('reset-stats-btn');
    if (btn) {
      btn.textContent = '重置';
      btn.classList.remove('danger');
    }
  }

  document.getElementById('stats-card')?.addEventListener('click', async e => {
    const scopeBtn = e.target.closest('[data-scope]');
    if (scopeBtn) {
      statsScope = scopeBtn.dataset.scope;
      document.querySelectorAll('#stats-card [data-scope]').forEach(x => x.classList.toggle('on', x === scopeBtn));
      render(true);
      return;
    }
    if (e.target.closest('#toggle-eb-btn')) {
      showBreakdown = !showBreakdown;
      document.getElementById('toggle-eb-btn')?.classList.toggle('on', showBreakdown);
      render(true);
      return;
    }
    const resetBtn = e.target.closest('#reset-stats-btn');
    if (resetBtn) {
      // Two-click inline confirmation (works reliably in sandboxed iframes where window.confirm is blocked)
      if (!resetConfirmArmed) {
        resetConfirmArmed = true;
        resetBtn.textContent = '再点清零';
        resetBtn.classList.add('danger');
        clearTimeout(resetConfirmTimer);
        resetConfirmTimer = setTimeout(disarmResetBtn, 4000);
        showToast('再次点击「再点清零」以重置 Token 累计账本');
        return;
      }
      disarmResetBtn();
      try {
        const res = await fetch(authUrl('/api/stats/reset'), { method: 'POST', headers: authHeaders(true), body: '{}' });
        if (res.ok) {
          showToast('已重置 Token 统计账本');
          await poll(true);
        } else {
          showToast('重置失败 (' + res.status + ')');
        }
      } catch {
        showToast('重置请求失败，请检查面板服务');
      }
    }
  });

  document.getElementById('clear-btn').addEventListener('click', async () => {
    try {
      const res = await fetch(authUrl('/api/clear'), { method: 'POST', headers: authHeaders(true), body: '{}' });
      if (res.ok) {
        expandedId = '';
        showToast('已清空已完成的历史记录');
        await poll(true);
      } else {
        showToast('清空失败 (' + res.status + ')');
      }
    } catch {
      showToast('连接面板服务失败');
    }
  });

  document.getElementById('filter-tabs').addEventListener('click', e => {
    const b = e.target.closest('.ftab');
    if (!b) return;
    filter = b.dataset.f;
    document.querySelectorAll('#filter-tabs .ftab').forEach(x => x.classList.toggle('on', x === b));
    render(true);
  });

  document.getElementById('task-list').addEventListener('click', async e => {
    const stopBtn = e.target.closest('[data-stop]');
    if (stopBtn) {
      e.stopPropagation();
      const id = stopBtn.dataset.stop;
      stopBtn.disabled = true;
      try {
        const res = await fetch(authUrl('/api/stop'), { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ taskId: id }) });
        showToast(res.ok ? '已发送中止指令' : '中止失败 (' + res.status + ')');
        await poll(true);
      } catch {
        showToast('中止请求失败');
        stopBtn.disabled = false;
      }
      return;
    }
    const resumeBtn = e.target.closest('[data-resume]');
    if (resumeBtn) {
      e.stopPropagation();
      const tid = resumeBtn.dataset.resume;
      const allTasks = [...(state?.activeTasks || []), ...(state?.recentTasks || [])];
      const target = allTasks.find(t => t.id === tid);
      if (target && target.sessionId) {
        composer.hidden = false;
        const cEng = document.getElementById('c-engine');
        if (cEng && target.engine) cEng.value = target.engine;
        const cPerm = document.getElementById('c-perm');
        if (cPerm && target.permission) cPerm.value = target.permission;
        const cModel = document.getElementById('c-model');
        if (cModel) cModel.value = '';
        const cCwd = document.getElementById('c-cwd');
        if (cCwd && target.cwd) cCwd.value = target.cwd;
        const cRole = document.getElementById('c-role');
        if (cRole) cRole.value = ('续接: ' + (target.role || '')).slice(0, 48);
        setResumeSession(target.sessionId, target.engine?.toUpperCase() || '');
        document.getElementById('c-prompt')?.focus();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        showToast('已载入会话上下文，输入追问即可续聊');
      }
      return;
    }
    const copyFinalBtn = e.target.closest('[data-copy-final]');
    if (copyFinalBtn) {
      e.stopPropagation();
      const tid = copyFinalBtn.dataset.copyFinal;
      const allTasks = [...(state?.activeTasks || []), ...(state?.recentTasks || [])];
      const target = allTasks.find(t => t.id === tid);
      if (target?.finalText) {
        await copyText(target.finalText, '已复制完整结果');
      }
      return;
    }
    const copyEl = e.target.closest('[data-copy]');
    if (copyEl) {
      e.stopPropagation();
      await copyText(copyEl.dataset.copy, '已复制');
      return;
    }
    const row = e.target.closest('[data-toggle]');
    if (row) {
      const id = row.dataset.toggle;
      expandedId = expandedId === id ? '' : id;
      render(true);
    }
  });

  const composer = document.getElementById('composer');
  document.getElementById('toggle-compose-btn').addEventListener('click', () => {
    composer.hidden = !composer.hidden;
    if (composer.hidden) setResumeSession('');
  });
  document.getElementById('c-resume-clear')?.addEventListener('click', () => setResumeSession(''));
  document.getElementById('c-cancel').addEventListener('click', () => {
    composer.hidden = true;
    setResumeSession('');
  });
  const submitBtn = document.getElementById('c-submit');
  submitBtn.addEventListener('click', async () => {
    if (submittingRun) return;
    const prompt = document.getElementById('c-prompt').value.trim();
    const cwd = document.getElementById('c-cwd').value.trim();
    const engine = document.getElementById('c-engine').value;
    const permission = document.getElementById('c-perm').value;
    const role = document.getElementById('c-role').value.trim() || '快速执行任务';
    const model = (document.getElementById('c-model')?.value || '').trim();
    if (!engine) { showToast('未检测到可用 CLI 引擎，请先安装 dsh / codex / claude 等'); return; }
    if (!prompt) { showToast('请先输入任务指令'); return; }
    if (!cwd) { showToast('请先填写有效的工作目录 (cwd)'); return; }
    submittingRun = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '派发中...';
    try {
      const res = await fetch(authUrl('/api/run'), {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({
          engine,
          permission,
          role,
          cwd,
          model: model || undefined,
          sessionId: resumeSessionId || undefined,
          prompt
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) {
        composer.hidden = true;
        document.getElementById('c-prompt').value = '';
        setResumeSession('');
        expandedId = data.id || '';
        showToast('已派发至 ' + (engine || 'CLI').toUpperCase());
        await poll(true);
      } else {
        showToast(data.error || '派发失败');
      }
    } catch {
      showToast('派发请求失败，请检查面板服务');
    } finally {
      submittingRun = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '立即派发';
    }
  });

  poll(true);
  setInterval(() => poll(false), 1200);
})();
</script>
</body>
</html>`;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isAllowedHost(req) {
  const rawHost = String(req.headers.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  try {
    const u = new URL(`http://${rawHost}`);
    return LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isAllowedOrigin(req) {
  const rawOrigin = String(req.headers.origin || '').trim();
  if (rawOrigin && rawOrigin !== 'null' && !rawOrigin.startsWith('vscode-webview://') && !rawOrigin.startsWith('file://')) {
    try {
      const u = new URL(rawOrigin);
      if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site' && !req.headers['x-sidecar-token']) {
    return false;
  }
  return true;
}

export function startMonitorServer({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_CLI_BRIDGE_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  dataDir = resolveDataDir()
} = {}) {
  const runner = createCliBridgeRunner({ dataDir });
  const preloadJs = findPreloadJs(process.env);
  const injectedToken = typeof token === 'string' ? token.trim() : '';
  const standaloneMode = !injectedToken;
  const effectiveToken = injectedToken || randomBytes(24).toString('hex');

  const verifyToken = candidate => {
    const a = Buffer.from(String(candidate || ''), 'utf8');
    const b = Buffer.from(effectiveToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const authorized = (req, url) => {
    if (req.method === 'GET' && (url.pathname === '/preload.js' || url.pathname === '/')) {
      return true;
    }
    const rawHeader = req.headers['x-sidecar-token'];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    // State-mutating POST routes strictly require X-Sidecar-Token header (never query param)
    if (req.method !== 'GET') {
      return verifyToken(headerToken);
    }
    return verifyToken(headerToken || url.searchParams.get('token'));
  };

  const server = createServer(async (req, res) => {
    if (!isAllowedHost(req) || !isAllowedOrigin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden origin or host' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/_sidecar/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ response: {} }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs || '// standalone mode');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(renderHtml());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const forceProbe = url.searchParams.get('force') === '1';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(runner.listStatus({ forceProbe })));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        const saved = writeSettings(body, dataDir);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, settings: saved }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/sync-dsh') {
      const result = syncDshHeadlessConfig();
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/stop') {
      try {
        const body = await readJsonBody(req);
        const result = runner.stopTask(body?.taskId);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/clear') {
      const remaining = clearFinishedTasks(dataDir);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, remaining }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/stats/reset') {
      const stats = resetUsageStats(dataDir);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, stats }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/run') {
      try {
        const body = await readJsonBody(req, 512 * 1024);
        const fallbackCwd = readSettings(dataDir).lastWorkspaces?.[0] || '';
        const targetCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : fallbackCwd;
        if (!targetCwd) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'invalid-cwd', error: '请先填写有效的工作目录 (cwd)' }));
          return;
        }
        const result = await runner.runTask({
          engine: body.engine,
          prompt: body.prompt,
          cwd: targetCwd,
          role: body.role || '面板快速任务',
          permission: body.permission || 'workspace-write',
          model: body.model || '',
          sessionId: body.sessionId || '',
          async: true
        });
        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    const listenPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({
        port: typeof addr === 'object' && addr ? addr.port : listenPort,
        token: effectiveToken,
        standaloneMode,
        close: () => new Promise(done => {
          runner.shutdown();
          server.close(() => done());
        })
      });
    });
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(fileURLToPath(import.meta.url));
    const b = realpathSync(process.argv[1]);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Parse optional CLI `--port <num>` for standalone testing
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 0;
  const targetPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || cliPort || process.env.AGY_CLI_BRIDGE_PORT || 0);

  if (targetPort > 0) {
    const started = await startMonitorServer({ port: targetPort });
    if (cliPort > 0 || started.standaloneMode) {
      process.stdout.write(`驭码 CodePilot 面板已启动: http://127.0.0.1:${started.port}/?token=${started.token}\n`);
    }
    const stop = async () => {
      await started.close();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else {
    // Keep alive quietly if launched without a web port
    const keep = setInterval(() => {}, 60_000);
    process.once('SIGINT', () => { clearInterval(keep); process.exit(0); });
    process.once('SIGTERM', () => { clearInterval(keep); process.exit(0); });
  }
}
