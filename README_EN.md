<div align="center">
  <img src="./assets/logo.svg" width="64" height="64" alt="CodePilot Logo" />
  <h1>CodePilot · 驭码 (<code>agy-cli-bridge</code>)</h1>
  <p><strong>Zero-Dependency "Brain Plans & Reviews · Local CLI Executes" Orchestrator Cockpit & Universal MCP Bridge</strong></p>
  <p>
    <a href="./README.md">简体中文</a> · <a href="./README_EN.md"><strong>English</strong></a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/version-v1.6.8-38e8ff?style=flat-square" alt="Version" />
    <img src="https://img.shields.io/badge/dependencies-0%20(pure%20Node.js)-34d399?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/node-%3E%3D20%20(Node10%20auto--switch)-60a5fa?style=flat-square" alt="Node >= 20" />
    <img src="https://img.shields.io/badge/self--test-37%2F37%20passing-22c55e?style=flat-square" alt="Self Test" />
    <img src="https://img.shields.io/badge/license-MIT-a78bfa?style=flat-square" alt="MIT License" />
    <a href="https://linux.do" target="_blank"><img src="https://img.shields.io/badge/Community-LINUX%20DO-f59e0b?style=flat-square" alt="LINUX DO" /></a>
  </p>
</div>

---

<p align="center">
  <img src="./assets/dashboard-preview.png" width="880" alt="CodePilot Live Dashboard Preview" />
</p>

**Core Philosophy:** Let your frontier "Brain" model (**Antigravity 2.0**, **Web Gemini / ChatGPT / Claude**, **Cursor**, **Windsurf**, **Muse Code**) focus strictly on **architecture planning, high-taste single-file UI design, hard debugging, and `git diff` code review**, while delegating multi-file coding, refactoring, linting, and test-fix loops to a **single local native coding CLI** (**DSH**, **Pi**, **Claude Code**, **OpenAI Codex**, **OpenCode**, or **Gemini CLI**).

You keep frontier architectural quality while **slashing frontier quota consumption by 80%–95%** and sustaining **93%–98% KV prompt cache hit rates** on the local executor.

```mermaid
flowchart LR
  Brain["🧠 Frontier Orchestrator (Brain)<br/>Antigravity · Web Gemini/ChatGPT/Claude · Cursor"]
  Bridge["🎛️ CodePilot (MCP Bridge)<br/>Session Continuity · Proxy Healing · Token Ledger"]
  Worker["⚡ Single Local CLI Executor (95%+ KV Cache)<br/>DSH · Pi · Claude Code · Codex · OpenCode · Gemini CLI"]
  Repo["📁 Local Workspace<br/>Multi-file Edits · Build & Test Loop"]

  Brain -->|"1. Blueprint & cli_worker_run(sessionId)"| Bridge
  Bridge -->|"2. Full-power headless execution"| Worker
  Worker <-->|"Multi-step tool loop"| Repo
  Worker -.->|"Hard blocker: [ESCALATE_TO_MAIN]"| Brain
  Repo -->|"3. cli_workspace_diff (0.1s read-only git diff)"| Brain
```

---

## 1. Supported "Brains" (Orchestrators) & "Muscles" (Local CLIs)

### Orchestrator Clients
| Client Category | Supported Platforms | Setup |
| :--- | :--- | :--- |
| **Antigravity 2.0** | Native left-sidebar full-page **MCP App** cockpit + right-hand live monitor sidecar | One-command `install.ps1` / `install.sh` |
| **Web AI Subscriptions (Zero API Cost)** | **ChatGPT** (`chatgpt.com`), **Google Gemini** (`gemini.google.com`), **Google AI Studio**, **Claude** (`claude.ai`), **Grok**, **Perplexity**, **DeepSeek Web**, **Kimi**, **Qwen Chat**, **GitHub Copilot Web**, etc. | Browser extension `MCP-SuperAssistant-G` / `MCP SuperAssistant` + one-click **Web Bridge (`localhost:3006/sse`)** |
| **Standard `stdio` MCP IDEs** | **Cursor**, **Windsurf**, **Claude Desktop**, **Muse Code**, **Cline**, **Roo Code** | Add 6 lines to `mcpServers` config (see Section 5) |

### 6 Native Local CLI Execution Engines
| Engine | Headless Invocation | Key Strengths |
| :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** *(Default)* | `dsh --profile headless --json` | Native interleaved reasoning (`reasoning_content`), 95%–99% KV cache hit rate, dynamic `--patch` model/effort override |
| **Pi Coding Agent (`pi`)** | `pi -p --mode json` | Ultra-lightweight system prompt (~4.8k tokens), fast JSON event stream, `--no-mcp` read-only isolation & `--session-id` resume |
| **OpenAI Codex (`codex`)** | `codex exec --json` | Native OS sandbox isolation (`read-only` / `workspace-write` / `danger-full-access`) & thread resumption |
| **Claude Code (`claude`)** | `claude -p --output-format stream-json` | Rich `stream-json` telemetry, `--resume` continuity, and automatic third-party gateway (`CC Switch` / `NewAPI`) sanitization |
| **OpenCode (`opencode`)** | `opencode run --format json` | Multi-provider open-source coding CLI (auto-converts long/multiline prompts into `--file` attachments) |
| **Gemini CLI (`gemini`)** | `gemini --output-format stream-json` | Official Google CLI engine with `--approval-mode yolo` and session resumption |
| **Universal ACP (`acp`)** | `ACP JSON-RPC 2.0 (stdio)` | Zero-adapter support for ACP CLIs (`kimi`, `qwen`, `codebuddy`, `mcode`, `hermes`, `grok`, or `cmd::<cmd>`) with protocol-level read-only & workspace-boundary permission guards |

> Only **one** installed CLI is required to get started. CodePilot auto-detects installed binaries in `<15ms` (zero child-process polling) and lights them up in the dashboard.

---

## 2. Benchmark: Choosing the Best Local CLI for Cost-Effective Models (e.g. DeepSeek)

When routing a cost-effective coding model like `deepseek-v4.1-flash` across different CLI harnesses on the exact same file-creation & verification task, system-prompt overhead makes a dramatic difference:

| Local CLI | Single-Turn Prompt Overhead | Typical Wall Time | KV Cache Reuse | Recommendation |
| :--- | :---: | :---: | :---: | :--- |
| **DSH** | **~7.3k tokens** | **~9.5s** | **96%–98%** | **🌟 Best Overall Primary Executor**: Built for interleaved reasoning, dynamic `low`–`max` effort control, highest multi-step cache savings |
| **Pi** | **~4.8k tokens** | **~8.9s** | **65%–90%+** | **⚡ Fastest & Lightest**: Minimal system prompt overhead, ideal for snappy scripts and quick module edits |
| **Claude Code** | ~36.3k tokens | ~11.6s | Gateway-dependent | **🧩 Best for `.claude` Hooks/Plugins Users**: Moderate prompt overhead when custom hooks/skills are active |
| **Codex** | ~71.5k tokens | ~33.5s | ~75% | **🛡️ Best for Native OpenAI/Codex Models**: Heavy bundled plugin prompt (~71k tokens) and shell-spawned file writes |

> 💡 **Why CodePilot enforces Single-Compiler Session Continuity:**
> Switching compilers or models mid-task invalidates your 50k+ token KV prompt cache (jumping 10× from cached read pricing back to uncached input pricing) and risks conflicting edits. Locking one local executor per session (`sessionId`) while allowing instant `[ESCALATE_TO_MAIN]` hand-back when blocked gives you both maximum intelligence and minimum cost.

---

## 3. Key Features

* **🖥️ Zero Runtime `node_modules`**: Built entirely on Node.js standard libraries (`>= 20`) plus an inlined, CSP-safe official `@modelcontextprotocol/ext-apps` bridge for Antigravity's left-sidebar full-page cockpit.
* **🧠 Single-Executor Cache Continuity + `[ASK_MAIN]` Clarification + `[ESCALATE_TO_MAIN]` Safety Net**: Prevents wasteful cross-CLI context fragmentation; when hitting an ambiguity or design choice, the local worker emits `[ASK_MAIN]` (`needsInput: true`, surfaced as `💬 待回复`) so the Orchestrator answers via the same `sessionId` with warm KV cache; on hard blockers or two consecutive build/test failures, it halts cleanly via `[ESCALATE_TO_MAIN]` (`escalated: true`) for main-model takeover.
* **🎛️ Full Un-Truncated Model Combobox**: Parses all local model catalogs (`DSH`, `Pi`, `Codex`, `Claude`, `Gemini`) without secret/API-key exposure—instant keyword filtering, `★` pinned favorites, and custom model ID entry.
* **🌐 Proxy & Stream-Drop Self-Healing**:
  * Automatically injects `NODE_USE_ENV_PROXY=1` (with `NO_PROXY=localhost,127.0.0.1,::1`) when an HTTP(S) proxy is detected, fixing Node.js 22/24 `undici` `fetch()` ignoring `HTTP_PROXY` and hitting Cloudflare TLS `ECONNRESET` drops;
  * Normalizes `ALL_PROXY=socks5://` to HTTP proxy fallback;
  * Enforces chunked `write` + `edit` for `>250`-line files to prevent upstream gateway stream timeouts, and auto-resumes interrupted streams with the saved `sessionId` (while skipping fatal `401/402/403/404` errors).
* **🔧 Third-Party Gateway (`CC Switch` / `NewAPI` / `LiteLLM`) Auto-Fixes**:
  * Transparently strips accidental trailing `/v1` from `~/.claude/settings.json`'s `ANTHROPIC_BASE_URL` via a temporary `--settings` patch (preventing `/v1/v1/messages` HTTP 404s without touching auth tokens);
  * Filters out Claude Code's synthetic $5/M fallback cost on `costBasis: "unknown"` third-party models so cost telemetry reflects true model pricing.
* **🛡️ Pre-Execution Read-Only Capability Matrix + Post-Run Snapshot Tamper Audit + Anti-Recursion**: Honestly separates pre-execution restrictions from post-run auditing—in `read-only` / `preset: "review"` mode, `DSH / Pi / Codex (new sessions) / Claude / Gemini / ACP` enforce **pre-execution read-only restrictions or protocol-level permission blocks** (`ACP` also enforces per-call workspace path containment in `workspace-write` mode), whereas unsupported combinations (`OpenCode` and `Codex` resumed sessions) are **rejected upfront by default** unless `allowReadOnlyDowngrade: true` is explicitly passed; Git HEAD & physical file snapshots act strictly as **Post-run Snapshot Tamper Audit & Alerting** (rather than pre-execution sandboxing) to flag unexpected mutations or unauthorized commits, alongside host session env stripping and anti-recursion locks.
* **♻️ Seamless Legacy Node 10 Coexistence (`node-bootstrap.cjs`)**: Even when your global `nvm` stays pinned on Node 10/14 for legacy projects, all MCP, Sidecar, Web Bridge, and installer scripts transparently discover and switch to your installed Node >= 20 runtime (NVM / fnm / Volta / DSH runtime).
* **📊 Persistent Token & Cache-Savings Ledger + ⚡ `0.1s` `cli_workspace_diff`**: Tracks daily, all-time, and per-engine tokens/cache savings across task history clears, and gives any IDE or Web AI instant read-only `git status` + unified `git diff` review (including **untracked new file contents** and UTF-8 paths).

---

## 4. Quick Start A: Antigravity 2.0 (1 Minute)

Prerequisite: **Node.js >= 20** installed on the machine (pure native ESM, **no `npm install` needed**; global `nvm use 10` for legacy projects works out of the box).

### Windows (PowerShell)
```powershell
git clone https://github.com/HongChenGG/agy-cli-bridge.git
cd agy-cli-bridge
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

### macOS / Linux
```bash
git clone https://github.com/HongChenGG/agy-cli-bridge.git
cd agy-cli-bridge
bash ./install.sh
```

Restart Antigravity after installation:
1. Click **驭码 (CodePilot)** directly in the **left primary navigation bar** (or `+` in the right side pane) to open the live dashboard, switch models, or check Token & cache hit analytics.
2. Prompt normally—Antigravity will plan the architecture, delegate implementation via `cli_worker_run`, review changes via `cli_workspace_diff`, and take over personally if `escalated: true` is returned.

---

## 5. Quick Start B: Web Gemini / ChatGPT / Claude (Zero API Quota)

Use your existing **ChatGPT Plus / Gemini Advanced / Claude Pro** web subscription to orchestrate local CLI coding directly inside your real browser (no cookie scraping, no reverse-engineered APIs):

1. **Install the Browser Extension**:
   * **Recommended**: [**MCP-SuperAssistant-G**](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases/latest) (fixes rich-text auto-submit on Gemini Web, supports `>60s` long-running local CLI tasks and `.md` instruction import), or the Chrome Web Store [`MCP SuperAssistant`](https://chromewebstore.google.com/detail/mcp-superassistant/kngiafgkdnlkgmefdafaibkibegkcaef).
2. **Start the Local Web Bridge**:
   * In the CodePilot panel, click **📂 Browse Folder** to mount your project workspace(s), then click **🌐 Web Bridge** (starts `http://localhost:3006/sse` headlessly) and optionally **🚀 Auto-Start** (registers silent `HKCU\Run` background startup on Windows with a persistent bookmarkable `http://127.0.0.1:3890/?token=...` dashboard URL);
   * Or launch from CLI:
     ```bash
     # Windows PowerShell
     powershell -ExecutionPolicy Bypass -File .\start-web-mcp.ps1 -Workspace "D:\MyProject" -Open

     # macOS / Linux
     bash ./start-web-mcp.sh --workspace /path/to/my-project --open
     ```
3. **Import Orchestrator Instructions**:
   * Click **⬇ Export .md** (or **📋 Copy Prompt**) in the CodePilot top bar, import/enable it under the extension's **Instructions** tab on `gemini.google.com` / `chatgpt.com` / `claude.ai`, and enable **Auto Insert / Auto Submit / Auto Execute**.
4. **Verify**:
   Start a new chat and ask:
   ```text
   Call cli_list_engines to check my installed local coding CLIs and today's token usage.
   ```

---

## 6. Quick Start C: Cursor / Windsurf / Claude Desktop / Cline (`stdio` MCP)

Add `cli-bridge` to any standard `stdio` MCP client configuration:

```json
{
  "mcpServers": {
    "cli-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/agy-cli-bridge/scripts/cli-bridge-mcp.mjs"]
    }
  }
}
```

*(You can also launch the standalone dashboard anytime with `node /absolute/path/to/agy-cli-bridge/sidecars/monitor/main.mjs --port 3890`.)*

---

## 7. Self-Test & Health Verification

Run the built-in zero-dependency regression suite anytime:

```bash
node scripts/node-bootstrap.cjs scripts/self-test.mjs
```

Seeing `[PASS] agy-cli-bridge self-test suite passed (25/25 suites green, ...)!` confirms stdio/Content-Length MCP framing, legacy Node 10 auto-bootstrapping, Universal ACP, workspace snapshot guardrails, Left-Sidebar MCP App CSP bundle, dashboard JS syntax, auth/Origin/Host security guards, atomic ledger backups, `NODE_USE_ENV_PROXY` proxy healing, Claude BaseURL sanitization, stream auto-continuation, Windows headless auto-start, `git diff` inspection (including untracked files), and Orchestrator routing are all healthy.

---

## 8. Community & Friendly Links

* **[LINUX DO Community (linux.do)](https://linux.do)** — Sincere, friendly, united, and professional developer & AI community (*Where Possible Begins*)
* **[GitHub Issues & PRs](https://github.com/HongChenGG/agy-cli-bridge/issues)** — Contributions and CLI adapter improvements welcome

---

## License

MIT
