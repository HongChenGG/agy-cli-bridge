# CLI 引擎桥 (`agy-cli-bridge`)

零外部依赖的 **主从双引擎编程协作插件 & 网页版大模型 MCP 桥接器**（`v1.1.0`）。

核心思路：**让高智商主模型（Antigravity 主模型 / Gemini 网页版 / ChatGPT 网页版）只负责「需求拆解、架构规划与 `git diff` 验收」，把繁重的多文件编码、长链路排错与自动化测试一键派发给本机已安装的官方满血编程 CLI 执行**——既保住架构上限，又把主模型 Token 消耗压降 80%~95%。

---

## 一、支持 6 大本地 CLI 执行引擎

| 引擎 | 调用方式 | 核心优势 |
| :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** *(默认)* | `dsh --profile headless --json` | 原生完整交错思考链（`reasoning_content`）、95%~99% 提示词缓存命中、无步数截断、自主测试修复闭环 |
| **Pi Coding Agent (`pi`)** | `pi -p --mode json` | 轻量极速 JSON 事件流、支持高阶思考档、只读 `--no-mcp` 隔离与 `--session-id` 会话续接 |
| **OpenAI Codex (`codex`)** | `codex exec --json` | 原生沙箱隔离（`read-only` / `workspace-write` / `danger-full-access`）与线程恢复 |
| **Claude Code (`claude`)** | `claude -p --output-format stream-json` | 原生 `stream-json` 流式遥测与 `--resume` 上下文续接 |
| **OpenCode (`opencode`)** | `opencode run --format json` | 多模型开源编程 CLI（超长指令自动转 `--file` 防命令行截断） |
| **Gemini CLI (`gemini`)** | `gemini --output-format stream-json` | Google 官方命令行引擎（支持 `--approval-mode yolo` 与 `--resume` 会话续接） |

> 本机只需安装以上任意 1 个或多个 CLI 即可使用；可视化面板会自动探测并点亮已安装引擎，点卡片即可切换默认执行器。

---

## 二、核心亮点功能

* **📊 永久 Token 与缓存省费统计看板**：
  * 自动按**今日 / 历史累计 / 分引擎明细**统计任务数、执行步数、新增输入 Token、缓存命中读取 Token、累计输出 Token 与参考估算费用（含缓存省费比例），即使清空历史任务列表也不会丢失累计账本。
  * 支持直接在对话里向 AI 提问“今天引擎桥用了多少 Token”。
* **⚡ `cli_workspace_diff` 秒级只读验收工具**：
  * 0.1 秒直接输出工作区 `git status` + `diff --stat` + 统一 `git diff`，让网页版 Gemini / 主模型无需读遍整文件即可精准审查本地 CLI 的改动。
* **↻ 一键原上下文续聊 & 完整结果复制**：
  * 监控面板每条历史任务均支持点击 **「↻ 续聊」** 自动带入原 `sessionId`、引擎与目录继续追问修复，并支持一键复制完整输出与任务完成轻提示音（可静音）。
* **📋 一键复制网页版分工指令**：
  * 面板顶栏点击 **「📋 指令」** 直接复制最佳架构师分工 Prompt，粘贴进 `MCP SuperAssistant` 的 `Custom Instructions` 或 Gemini Gem 即可开跑。

---

## 三、用法 A：作为 Antigravity 2.0 一体化插件安装

全仓库纯 Node.js 原生 ESM 实现（**零 `npm install`、零打包编译，支持 Node.js >= 20**）：

### Windows（PowerShell）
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

安装完成后重启 Antigravity（或在「插件」页确认 **CLI 引擎桥** 已开启），自动生效：
1. **5 个 MCP 工具 (`agy-cli-bridge_bridge`)**：`cli_list_engines`、`cli_worker_run`、`cli_workspace_diff`、`cli_worker_stop`、`cli_sync_dsh_config`。
2. **右侧实时监控面板 (`CLI 引擎桥`)**：点击右侧辅助栏 `+` 打开，实时监控所有引擎状态、Token 统计看板与任务进度。
3. **自动分工 Rule & Skill**：日常直接提需求即可自动按「主模型规划验收 + 本地 CLI 执行」闭环协作。

---

## 四、用法 B：接入 Gemini / AI Studio / ChatGPT 网页版（零 API 额度方案）

配合 Chrome / Edge 扩展 **`MCP SuperAssistant`**，在真实浏览器会话里直接把网页版顶配大模型连上本机文件与 CLI 引擎桥：

1. **安装扩展**：在 Chrome 应用商店安装 **`MCP SuperAssistant`**（`srbhptl39/MCP-SuperAssistant`）。
2. **一键启动本机桥接器 + 监控面板**（支持单/多目录，自动记忆上次目录，不在仓库落任何个人路径）：
   * **Windows 极简用法**：直接把你的**项目文件夹拖拽到 `start-web-mcp.cmd` 图标上**（或双击运行自动沿用上次目录），会自动拉起 `http://localhost:3006/sse` 并在浏览器弹出 `3890` 监控面板。
   * **Windows 命令行**：
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\start-web-mcp.ps1 -Workspace "D:\ProjectA","D:\ProjectB" -Open
     ```
   * **macOS / Linux**：
     ```bash
     bash ./start-web-mcp.sh --workspace /path/to/project --open
     ```
3. **在 `gemini.google.com` 连接开跑**：
   * 确认插件绿灯连上 `http://localhost:3006/sse`；
   * 在监控面板点右上角 **「📋 指令」** 复制分工提示词，粘入插件 `Instructions -> Custom Instructions` 并勾选 `Enable`；
   * 点底部输入框里的 **`MCP`** 按钮打开 `Auto Execute / Auto Insert / Auto Submit`，直接下达编码需求即可！

---

## 五、自检测试与安全设计

* **一键零依赖回归测试**（含前端 `<script>` 语法校验、6 大引擎参数、Token 统计账本、Git Diff 工具与跨站安全拦截）：
  ```bash
  node scripts/self-test.mjs
  ```
* **DSH 配置安全同步**：点击监控面板右上角 **「↻ 同步」** 即可复用桌面端模型路由与凭证库，全程不读取、不导出任何明文 API Key，覆写自定义配置前自动保留 `.bak` 备份。
* **本地面板安全边界**：严格绑定 `127.0.0.1`，内置 `Host`（防 DNS 重绑定）、跨站 `Origin` 拦截以及常量时间 `X-Sidecar-Token` 写接口鉴权。

---

## License

MIT
