# CLI 引擎桥 (`agy-cli-bridge`)

零外部依赖的 **主从双引擎编程协作插件 & 网页版大模型 MCP 桥接器**。

核心思路：**让高智商主模型（Antigravity 主模型 / Gemini 网页版 / ChatGPT 网页版）只做「需求拆解、架构规划与 Diff 验收」，把繁重的多文件编码、长链路排错与测试闭环一键派发给本机已安装的官方满血编程 CLI 执行**——既保住架构上限，又把主模型 Token 消耗压降 80%~95%。

---

## 一、支持的本地 CLI 执行引擎

| 引擎 | 调用方式 | 核心优势 |
| :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** *(默认)* | `dsh --profile headless --json` | 原生完整交错思考链（`reasoning_content`）、95%~99% 提示词缓存命中、无步数截断、自主测试修复闭环 |
| **Pi Coding Agent (`pi`)** | `pi -p --mode json` | 轻量极速 JSON 事件流、支持高阶思考档与 `--session-id` 原生会话续接 |
| **OpenAI Codex (`codex`)** | `codex exec --json` | 原生沙箱隔离（`read-only` / `workspace-write` / `danger-full-access`）与线程恢复 |
| **Claude Code (`claude`)** | `claude -p --output-format stream-json` | 原生 `stream-json` 流式遥测与 `--resume` 上下文续接 |
| **OpenCode (`opencode`)** | `opencode run --format json` | 多模型开源编程 CLI |

> 本机只需安装以上任意 1 个或多个 CLI 即可使用；可视化面板会自动探测并点亮已安装引擎，点击卡片即可一键切换默认执行器。

---

## 二、用法 A：作为 Antigravity 2.0 一体化插件安装（推荐）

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

安装完成后重启 Antigravity（或在「插件」页确认 **CLI 引擎桥** 已开启），自动生效三件套：
1. **MCP 服务 (`agy-cli-bridge_bridge`)**：提供 `cli_list_engines`、`cli_worker_run`（支持后台非阻塞 `waitOnly` 与多任务并发 `async`）、`cli_worker_stop`、`cli_sync_dsh_config`。
2. **右侧实时监控面板 (`CLI 引擎桥`)**：点击右侧辅助栏 `+` 打开，实时展示每个子任务的**步数、缓存命中率圆环、上下文/输出消耗、思考链与工具调用时间轴、触达文件列表**，支持一键停止、一键同步 DSH 配置与快速派发任务。
3. **自动分工 Rule & Skill**：日常直接向主模型提需求即可自动按「主模型规划验收 + 本地 CLI 执行」闭环协作。

---

## 三、用法 B：接入 Gemini / AI Studio / ChatGPT 网页版（零 API 额度备用方案）

当客户端额度用尽时，可通过浏览器插件 **`MCP SuperAssistant`** 将网页版大模型（如 `gemini.google.com`、Google AI Studio、ChatGPT、Grok）直连本机文件与 CLI 引擎桥：

### 1. 安装浏览器扩展
在 Chrome / Edge 扩展商店安装 **`MCP SuperAssistant`**（或前往 `srbhptl39/MCP-SuperAssistant` 下载加载）。

### 2. 一键启动本机「网页 MCP 桥 + 监控面板」
传入你的项目目录即可同时拉起 **`3006` 网页 SSE 桥** 与 **`3890` 实时监控面板**（路径动态解析，不在仓库存储任何个人配置）：

**Windows：**
```powershell
powershell -ExecutionPolicy Bypass -File .\start-web-mcp.ps1 -Workspace "D:\YourProject"
```

**macOS / Linux：**
```bash
bash ./start-web-mcp.sh /path/to/your-project
```

### 3. 在网页端连接并使用
1. 打开 `gemini.google.com`，点击输入框旁的 MCP 图标确认已连接 `http://localhost:3006/sse`，勾选 **`Auto-execute`** 与 **`Auto-submit`**。
2. 建议在 Gemini 网页版的 **Gem / Saved Info** 中填入以下分工指令（全程仅需 2~3 轮网页对话即可完成复杂开发）：
   > 你负责使用 `filesystem` 阅读关键架构文件、制定修改方案并在最后复核代码变更；所有具体多文件编码、重构、运行测试与排错修复，请一律调用 `cli-bridge` 的 `cli_worker_run` 派发给本地 `dsh` 引擎执行（若返回 `stillRunning: true` 则继续调用 `cli_worker_run({ taskId, waitOnly: true })` 等待收尾），避免在网页端逐行输出长文件。

---

## 四、常见问题与安全设计

* **DSH 提示 headless 未配置模型？**
  如果你此前已在 `dsh web` 或桌面端配过模型，点击监控面板右上角的 **「↻ 同步」**（或执行安装脚本自动同步），即可安全复用本机已有路由与系统凭证库，**全程不读取、不导出任何明文 API Key**（若原 `headless/cordis.patch.yml` 含自定义内容会自动生成 `.bak` 备份）。
* **本地面板安全防护**：
  监控面板严格绑定 `127.0.0.1` 回环地址，内置 `Host`（防 DNS 重绑定）、`Origin` / `Sec-Fetch-Site` 跨域校验以及常量时间 `X-Sidecar-Token` 写接口鉴权；独立浏览器预览时请直接使用终端打印的完整带 `?token=...` 链接打开。

---

## License

MIT
