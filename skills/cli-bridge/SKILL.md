---
name: cli-bridge
description: Delegate local coding, debugging, refactoring, cross-model code review, and test execution to full-power native coding-agent CLIs (`dsh` by default, plus `pi`, `codex`, `claude`, `opencode`, `gemini`, and Universal `acp` for Kimi/Qwen/CodeBuddy/MiniMax) via the `agy-cli-bridge_bridge` MCP server (or CLI fallback), with smart difficulty routing, physical workspace snapshot guardrails, live Token analytics in `驭码` (CodePilot), and fast `cli_workspace_diff` review.
---

# 驭码 CodePilot（智能分级协作 + 多引擎选模型 + 通用 ACP + 物理护栏）

Use this skill to coordinate between the main model (Antigravity) and the user's installed native coding-agent CLIs (`dsh`, `pi`, `codex`, `claude`, `opencode`, `gemini`, `acp`) through `call_mcp_tool` on server **`agy-cli-bridge_bridge`**.

## 1. Collaboration Modes (`settings.routingMode`)

Check active `rules/AGENTS.md` (or `cli_list_engines` -> `routing`):
- **`smart`（智能分级 · 默认推荐）**:
  - **Main Model (AGY) handles directly**: Architecture design, complex algorithms/concurrency, root-cause debugging of tricky bugs, tightly-coupled cross-module design, web search/browser/image tasks, and **in-context edits <= 25 lines**.
  - **`tier: "fast"`（快手槽）**: Routine CRUD, boilerplate UI/forms, unit test writing, batch rename/refactor, ESLint/TS compile fixes, utility scripts, and docs -> `cli_worker_run({ tier: "fast", cwd, role, prompt })`.
  - **`tier: "heavy"`（主力槽）**: Well-scoped multi-file feature implementation, module refactoring, and autonomous test-fix loops -> `cli_worker_run({ tier: "heavy", cwd, role, prompt })`.
- **`delegate`（省额全派）**: Main model plans and reviews `cli_workspace_diff`; delegates all coding & test-fix loops (> 3 lines) to `cli_worker_run`.
- **`manual`（仅手动派发）**: Main model codes everything directly unless the user explicitly asks to run a local CLI.

## 2. Available MCP Tools (`agy-cli-bridge_bridge`)

1. **`cli_list_engines`**
   - Probes installed CLIs (plus auto-detected ACP agents like `kimi`, `qwen`, `codebuddy`, `mcode`, `hermes`, `grok`), reports active `routing` policy, per-engine `configuredModel` & `availableModelsCount`, `dsh` headless readiness, persistent `stats` (`today` & `allTime`), and `activeTasks` / `recentTasks`.
2. **`cli_worker_run`**
   - Launch: `{ cwd, prompt, role, tier?, preset?, engine?, permission?, model?, reasoningEffort?, waitMs?, async?, parentConversationId? }`.
   - `preset: "review"`: Cross-model read-only review mode — automatically enforces `read-only`, attaches current staged/unstaged/untracked diff, and applies high/medium/low severity rubric.
   - `engine: "acp"`: Universal ACP protocol adapter (`model: "kimi"`, `"qwen"`, `"codebuddy"`, `"mcode"`, `"kimi::<subModel>"`, or `"cmd::<command>"`).
   - `model` works across all engines (including `dsh` via automatic `--patch` overlay, e.g. `"wb::cn:glm-5.3"` or `"cn:glm-5.3"`).
   - Long tasks (`stillRunning: true`): continue waiting with `cli_worker_run({ taskId, waitOnly: true, waitMs: 150000 })` (2.5-min per poll in IDE mode, safely below Antigravity's 180s MCP tool-call deadline; omit `waitMs` in Web mode) — never re-send the prompt!
   - **Post-Run Acceptance Triage SOP (Mandatory — never pause to ask the user "should I fix it or send it back?")**:
     1. Immediately inspect changes with `cli_workspace_diff({ cwd })`.
     2. **Small issues (≤ 25 lines, minor edge-case/condition/lint tweaks in context)** → Main model fixes directly via `edit_file` and runs verification.
     3. **Clarification requested (`needsInput: true` / `[ASK_MAIN]`)** → Not an error and not done: if answerable from existing requirements/codebase context, reply directly using the same `sessionId` so the local worker resumes with warm KV cache; if user preference or product trade-off is needed, ask the user first and then reply on the same `sessionId`.
     4. **Large rework (> 25 lines, multi-spot/multi-file omissions, or failing tests while overall direction is sound)** → Send back immediately to the **same `sessionId`** (`{ sessionId, prompt, cwd, engine }`) to leverage 95%+ KV cache, then re-verify with `cli_workspace_diff`.
     5. **Core logic derailed / `escalated: true` / still broken after 1 bounce** → Stop delegating and take over directly in the main model.
   - Physical guardrails: runner captures Git HEAD + workspace snapshots before/after execution and reports `guardrailWarnings` if a read-only run mutates files or unexpected `git commit` changes HEAD.
3. **`cli_workspace_diff`**
   - Fast read-only Git review tool (`{ cwd, file?, maxChars? }`) returning `branch`, `status` (with `-uall`), `stat`, and unified `diff` including **untracked new file contents** in <100ms.
4. **`cli_worker_stop`**
   - Terminates a running CLI task cleanly by `taskId` or `sessionId`.
5. **`cli_sync_dsh_config`**
   - Syncs `~/.dsh/profiles/desktop` (or `web`) routes into `headless` (zero secret exposure), or updates `defaultEngine`, `routingMode`, `fastEngine`, `heavyEngine`, `engineModels`, and `dshReasoningEffort`.
6. **`codepilot_dashboard`**
   - Opens the interactive `驭码` (CodePilot) visual dashboard directly inside the IDE / VS Code Antigravity Extension (`MCP App` inline / `aux_pane` / `global` view) and returns a clickable `http://127.0.0.1:3890/?token=...` standalone web link. Pass `{ openBrowser: true }` to pop it open directly in the system default browser.

## 3. CLI Fallback (When MCP Is Not Mounted)

If running in a terminal-only environment without MCP tools attached, run the zero-dependency CLI wrapper via the Node 10-safe bootstrapper (shares the exact same `state.json` & `stats.json` dashboard ledger):

```bash
node <plugin-root>/scripts/node-bootstrap.cjs <plugin-root>/scripts/cli-bridge-cli.mjs engines
node <plugin-root>/scripts/node-bootstrap.cjs <plugin-root>/scripts/cli-bridge-cli.mjs review --cwd <dir>
node <plugin-root>/scripts/node-bootstrap.cjs <plugin-root>/scripts/cli-bridge-cli.mjs run --cwd <dir> --engine dsh --prompt "<task>"
node <plugin-root>/scripts/node-bootstrap.cjs <plugin-root>/scripts/cli-bridge-cli.mjs diff --cwd <dir>
```

## 4. Opening the Visual Dashboard (VS Code & Desktop Compatible)

When the user asks to open the `驭码` settings/monitor panel (or wants to switch models / inspect live tasks visually), call **`codepilot_dashboard`** (pass `openBrowser: true` if they want a full-screen browser window) and include the returned `http://127.0.0.1:3890/?token=...` link. Do **NOT** emit `sidecar://` links in VS Code Extension environments where plugin sidecars are inactive.
