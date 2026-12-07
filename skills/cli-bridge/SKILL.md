---
name: cli-bridge
description: Delegate local coding, debugging, refactoring, and test execution to full-power native coding-agent CLIs (DeepSeek Harness `dsh` by default, plus `pi`, `codex`, `claude`, `opencode`, and `gemini`) via the `agy-cli-bridge_bridge` MCP server, with smart difficulty routing, per-engine model selection, live Token analytics in `驭码` (CodePilot), and fast `cli_workspace_diff` review.
---

# 驭码 CodePilot（智能分级协作 + 多引擎选模型 + 本地满血 CLI 执行）

Use this skill to coordinate between the main model (Antigravity) and the user's installed native coding-agent CLIs (`dsh`, `pi`, `codex`, `claude`, `opencode`, `gemini`) through `call_mcp_tool` on server **`agy-cli-bridge_bridge`**.

## 1. Collaboration Modes (`settings.routingMode`)

Check active `rules/AGENTS.md` (or `cli_list_engines` -> `routing`):
- **`smart`（智能分级 · 默认推荐）**:
  - **Main Model (AGY) handles directly**: Architecture design, complex algorithms/concurrency, root-cause debugging of tricky bugs, tightly-coupled cross-module design, web search/browser/image tasks, and **in-context edits <= 20 lines**.
  - **`tier: "fast"`（快手槽）**: Routine CRUD, boilerplate UI/forms, unit test writing, batch rename/refactor, ESLint/TS compile fixes, utility scripts, and docs -> `cli_worker_run({ tier: "fast", cwd, role, prompt })`.
  - **`tier: "heavy"`（主力槽）**: Well-scoped multi-file feature implementation, module refactoring, and autonomous test-fix loops -> `cli_worker_run({ tier: "heavy", cwd, role, prompt })`.
- **`delegate`（省额全派）**: Main model plans and reviews `cli_workspace_diff`; delegates all coding & test-fix loops (> 3 lines) to `cli_worker_run`.
- **`manual`（仅手动派发）**: Main model codes everything directly unless the user explicitly asks to run a local CLI.

## 2. Available MCP Tools (`agy-cli-bridge_bridge`)

1. **`cli_list_engines`**
   - Probes installed CLIs, reports active `routing` policy, per-engine `configuredModel` & `availableModelsCount`, `dsh` headless readiness, persistent `stats` (`today` & `allTime`), and `activeTasks` / `recentTasks`.
2. **`cli_worker_run`**
   - Launch: `{ cwd, prompt, role, tier?, engine?, permission?, model?, reasoningEffort?, waitMs?, async?, parentConversationId? }`.
   - `model` works across **all 6 engines** (including `dsh` via automatic `--patch` overlay, e.g. `"wb::cn:glm-5.3"` or `"cn:glm-5.3"`); omit `model` to use the user's configured default model in the `驭码` panel.
   - Long tasks (`stillRunning: true`): continue waiting with `cli_worker_run({ taskId, waitOnly: true })` — never re-send the prompt!
   - Follow-up / review fixes: pass `{ sessionId, prompt, cwd, engine }` to resume with full history.
3. **`cli_workspace_diff`**
   - Fast read-only Git review tool (`{ cwd, file?, maxChars? }`) returning `branch`, `status`, `stat`, and unified `diff` in <100ms.
4. **`cli_worker_stop`**
   - Terminates a running CLI task cleanly by `taskId` or `sessionId`.
5. **`cli_sync_dsh_config`**
   - Syncs `~/.dsh/profiles/desktop` (or `web`) routes into `headless` (zero secret exposure), or updates `defaultEngine`, `routingMode`, `fastEngine`, `heavyEngine`, `engineModels`, and `dshReasoningEffort`.

## 3. Live Monitor Panel Pill

When dispatching a task via `cli_worker_run`, you may surface a one-click pill so the user can open the right-side live progress & configuration panel:

```markdown
[驭码](sidecar://agy-cli-bridge/monitor/)
```
