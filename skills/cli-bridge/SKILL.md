---
name: cli-bridge
description: Delegate local coding, debugging, refactoring, and test execution to full-power native coding-agent CLIs (DeepSeek Harness `dsh` by default, plus `pi`, `codex`, `claude`, `opencode`, and `gemini`) via the `agy-cli-bridge_bridge` MCP server, with live Token analytics & monitoring in `驭码` (CodePilot) and fast `cli_workspace_diff` review.
---

# 驭码 CodePilot（主脑规划验收 + 本地满血 CLI 执行）

Use this skill to delegate local-codebase execution tasks to the user's installed native coding-agent CLIs through `call_mcp_tool` on server **`agy-cli-bridge_bridge`**.

## 1. Division of Labor

- **Keep on the Main Model (Antigravity)**:
  - Requirement analysis, architecture design, task decomposition, and final diff/quality review.
  - Trivial 1–3 line edits, pure Q&A, web search (`search_web`), browser automation (`browser`), and image generation.
- **Delegate to `agy-cli-bridge_bridge` (Default: `dsh`)**:
  - Multi-file implementation, refactoring, deep debugging, test-fix loops, and long-horizon autonomous coding.
  - Because `dsh` runs in native `--profile headless --json` mode, it preserves full interleaved `reasoning_content`, ~95–99% prompt cache hit rate, native coding presets, and unlimited multi-step self-verification loops.
  - Switch `engine` to `"pi"`, `"codex"`, `"claude"`, `"opencode"`, or `"gemini"` whenever requested by the user or better suited for a specific task.

## 2. Available MCP Tools (`agy-cli-bridge_bridge`)

1. **`cli_list_engines`**
   - Probes installed CLIs (`dsh`, `pi`, `codex`, `claude`, `opencode`, `gemini`), checks `dsh` headless config readiness, reports persistent `stats` (`today` & `allTime` token/cache/cost analytics), and returns `activeTasks` & `recentTasks`.
2. **`cli_worker_run`**
   - Launch: `{ cwd, prompt, role, engine?, permission?, model?, waitMs?, async?, parentConversationId? }` (always pass absolute `cwd` and concise Chinese/English `role`).
   - Parallel tasks: launch independent slices with `async: true` (or `waitMs: 0`), then collect each with `{ taskId, waitOnly: true }`.
   - Long tasks (> `waitMs`): returns `{ ok: true, status: "running", stillRunning: true, id, sessionId, step, ... }` cleanly without aborting. Always continue waiting with `cli_worker_run({ taskId, waitOnly: true })` — never re-send the prompt!
   - Follow-up / review fixes: pass `{ sessionId, prompt, cwd, engine }` after a run finishes to resume inside the native CLI with full conversation history.
3. **`cli_workspace_diff`**
   - Fast read-only Git review tool (`{ cwd, file?, maxChars? }`) returning `branch`, `status`, `stat`, and unified `diff` in <100ms — ideal for reviewing CLI worker changes before acceptance.
4. **`cli_worker_stop`**
   - Terminates a running CLI task cleanly by `taskId` or `sessionId`.
5. **`cli_sync_dsh_config`**
   - One-click syncs `~/.dsh/profiles/desktop` (or `web`) model routes into `~/.dsh/profiles/headless/cordis.patch.yml` (never reads or exposes secret keys) and optionally sets `defaultEngine`.

## 3. Live Monitor Panel Pill

When dispatching a task via `cli_worker_run`, you may surface a one-click pill so the user can open the right-side live progress panel (steps, cache hit ring, thinking/tool timeline, stop button):

```markdown
[驭码](sidecar://agy-cli-bridge/monitor/)
```
