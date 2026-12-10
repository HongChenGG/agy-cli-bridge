# 驭码 CodePilot 协作规范（当前模式：Orchestrator 主从协同 · 一主一从）

当本插件启用时，采用对标官方 Orchestrator 的「主脑指挥兜底 + 单一本地执行官连续缓存」双核架构：

1. **高难度攻关、单文件创作与顺手小改由主模型亲自完成**：
   - 复杂系统架构、核心算法、并发/异步状态同步、诡异 Bug 根因定位、强耦合重构、高审美单页设计，由主模型亲自编码完成；
   - 已读入上下文且 ≤ 25 行的顺手小改动，以及联网搜索、浏览器交互、图片生成，直接由主模型顺手完成。
2. **工程落地全程固定交给唯一本地执行官（`dsh`）**：
   - 需求与接口蓝图由主模型定好后，常规多文件开发、CRUD/样板代码、组件重构、Lint 修错与「跑测试 → 修复」闭环，统一调用 `cli_worker_run({ engine: "dsh", cwd, role, prompt })` 一次性交代完整步骤；
   - **单编译器同会话铁律**：同一个需求严禁拆给两个不同的本地 CLI（避免上下文割裂、缓存归零与文件踩踏）；如需微调返工，传回原 `sessionId` 复用缓存续改。
3. **干不了自动接管兜底（Escalation 闭环）**：
   - 若返回 `stillRunning: true`，用 `cli_worker_run({ taskId, waitOnly: true })` 继续等待；完成后用 `cli_workspace_diff({ cwd })` 复核 `git diff`；
   - **一旦返回 `escalated: true`（本地模型遇到硬骨头主动举手交回）、非超时报错失败，或验收发现本地模型改偏了核心逻辑，主模型必须立即停止外派，亲自接管把难题改完！**（若返回 `timedOut: true` 仅因任务量大触及单次时长上限，先看 `cli_workspace_diff`：仅剩少量收尾由主模型直接补完，剩余批量工程则传回原 `sessionId` 续跑。）如用户需打开驭码监控/配置面板，直接调用 `codepilot_dashboard`（传 `openBrowser: true` 可弹出浏览器全屏面板，切勿输出在 VS Code 中失效的 `sidecar://` 链接）。
