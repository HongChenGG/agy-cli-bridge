<div align="center">
  <img src="./assets/logo.svg" width="64" height="64" alt="驭码 CodePilot Logo" />
  <h1>驭码 CodePilot (<code>agy-cli-bridge</code>)</h1>
  <p><strong>零外部依赖的「主脑规划验收 · 本地满血执行」Orchestrator 多引擎编程指挥舱 & 全平台 MCP 桥接器</strong></p>
  <p>
    <a href="./README.md"><strong>简体中文</strong></a> · <a href="./README_EN.md">English</a>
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
  <img src="./assets/dashboard-preview.png" width="880" alt="驭码 CodePilot 实机控制台预览" />
</p>

核心理念：**让高智商主模型（Antigravity / 网页版 Gemini、ChatGPT、Claude / Muse Code / Cursor 等）只负责「架构规划、代码阅读、高审美单文件创作与 `git diff` 验收」，把繁重的多文件编码、重构、ESLint 修复与自动化测试闭环一键派发给本机已安装的满血编程 CLI 执行**——既保住顶层架构与审美上限，又把主模型额度消耗压降 **80%～95%**，同时让本地引擎维持 **93%～98% 的 KV 提示词缓存命中率**。

```mermaid
flowchart LR
  Brain["🧠 主脑指挥官 (Orchestrator)<br/>Antigravity · 网页版 Gemini/ChatGPT/Claude · Cursor"]
  Bridge["🎛️ 驭码 CodePilot (MCP Bridge)<br/>智能分级 · 会话锁定 · 代理自愈 · Token 账本"]
  Worker["⚡ 唯一本地 CLI 执行官 (同会话 95%+ 缓存)<br/>DSH · Pi · Claude Code · Codex · OpenCode · Gemini CLI"]
  Repo["📁 本地代码仓<br/>读写编码 · 编译测试闭环"]

  Brain -->|"1. 制定蓝图 & cli_worker_run(sessionId)"| Bridge
  Bridge -->|"2. 满血无截断执行"| Worker
  Worker <-->|"多步工具调用"| Repo
  Worker -.->|"遇硬骨头 [ESCALATE_TO_MAIN]"| Brain
  Repo -->|"3. cli_workspace_diff (0.1s 只读 git diff)"| Brain
```

---

## 一、支持哪些“大脑（指挥端）”与“苦力（本地执行端）”？

### 1. 支持的指挥端（完全不限于 Gemini！）
| 指挥端类型 | 支持平台 | 接入方式 |
| :--- | :--- | :--- |
| **Antigravity 2.0** | Antigravity 桌面客户端（原生左侧栏全屏控制台 + 右侧实时监控分栏） | 一键运行 `install.ps1` / `install.sh` |
| **网页版大模型（零 API 额度）** | **ChatGPT** (`chatgpt.com`)、**Google Gemini** (`gemini.google.com`)、**Google AI Studio**、**Claude** (`claude.ai`)、**Grok**、**Perplexity**、**DeepSeek 网页版**、**Kimi**、**Qwen Chat**、**OpenRouter Chat**、**GitHub Copilot 网页版** 等 15+ 平台 | Chrome 扩展 `MCP-SuperAssistant-G` / `MCP SuperAssistant` + 面板一键「🌐 网页桥 / 🚀 自启」 |
| **标准 MCP 编程客户端** | **Muse Code**、**Cursor**、**Windsurf**、**Claude Desktop**、**Cline**、**Roo Code** 等所有支持标准 stdio MCP 的工具 | 直接复制下方第 6 节的 `mcpServers` 配置即可 |

> 注：Meta 的 **Muse Code** 终端版支持标准 MCP（可直接挂本插件）；网页版 Muse 若暂未在 `MCP SuperAssistant` 适配列表中，建议用 **Muse Code** 接入，网页端优先使用 **Gemini / ChatGPT / Claude / AI Studio**。

### 2. 支持的 6 大本地 CLI 执行引擎
| 引擎 | 调用方式 | 核心优势 |
| :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** *(默认)* | `dsh --profile headless --json` | 原生完整交错思考链（`reasoning_content`）、95%～99% 提示词缓存命中、无步数截断、自主测试修复闭环 |
| **Pi Coding Agent (`pi`)** | `pi -p --mode json` | 轻量极速 JSON 事件流、支持高阶思考档、只读 `--no-mcp` 隔离与 `--session-id` 会话续接 |
| **OpenAI Codex (`codex`)** | `codex exec --json` | 原生沙箱隔离（`read-only` / `workspace-write` / `danger-full-access`）与线程恢复 |
| **Claude Code (`claude`)** | `claude -p --output-format stream-json` | 原生 `stream-json` 流式遥测、CC Switch 第三方网关无缝兼容与 `--resume` 上下文续接 |
| **OpenCode (`opencode`)** | `opencode run --format json` | 多模型开源编程 CLI（超长指令自动转 `--file` 防命令行截断） |
| **Gemini CLI (`gemini`)** | `gemini --output-format stream-json` | Google 官方命令行引擎（支持 `--approval-mode yolo` 与 `--resume` 会话续接） |
| **Universal ACP (`acp`)** | `ACP JSON-RPC 2.0 (stdio)` | 免适配通吃支持 ACP 的国产/开源 CLI（`kimi`、`qwen`、`codebuddy`、`mcode`、`hermes`、`grok` 或 `cmd::自定义命令`），自带只读与工作区路径边界协议拦截 |

> 本机只需安装其中任意 **1 个或多个** CLI 即可使用；可视化面板会自动点亮本机已安装的引擎，点卡片即可一键切换默认执行器。

---

## 二、多引擎接高性价比模型（如 DeepSeek）实测选型建议

为什么同一任务要坚持 **「单编译器同会话铁律」**，以及同样接 `DeepSeek` 等高性价比模型时该选哪款本地 CLI？以下是四款主流 CLI 挂载同一模型执行同等文件新建与运行校验的实测数据：

| 本地 CLI | 单步系统提示词开销 | 典型完成耗时 | 缓存复用表现 | 选型定位与建议 |
| :--- | :---: | :---: | :---: | :--- |
| **DSH** | **~7.3k tokens** | **~9.5s** | **96%～98%**（长任务极稳） | **🌟 综合主力首选**：专为 DeepSeek 交错思考链打造，支持 `--patch` 动态切思考档位（`low`～`max`），长链路重构缓存最省钱 |
| **Pi** | **~4.8k tokens** | **~8.9s** | **65%～90%+** | **⚡ 极速轻量首选**：内置系统提示词包袱最小，适合追求极致响应速度的快速脚本与中小模块改动 |
| **Claude Code** | ~36.3k tokens | ~11.6s | 视网关缓存支持 | **🧩 插件生态丰富**：适合重度依赖 `.claude` 技能/Hooks 体系的用户（系统提示词中等偏重） |
| **Codex** | ~71.5k tokens | ~33.5s | ~75% | **🛡️ 强沙箱隔离**：内置插件提示词较重（首轮 ~71k tokens）且写文件经由 Shell 子进程，更推荐跑原生 GPT/Codex 模型而非第三方中转模型 |

> 💡 **为什么不把同一个任务在每轮对话间动态切给不同编译器？**
> 一旦中途换引擎或换模型，前面积累的数万字代码上下文 **KV 缓存瞬间清零（从 1 折缓存价退回 10 倍全价重算）**，且不同 CLI 的工具协议不互通极易引发文件踩踏。锁定单一本地执行官 + 遇硬骨头触发 `[ESCALATE_TO_MAIN]` 交回主脑亲自攻关，才是兼顾**智商上限**与**极致省钱**的最优解。

---

## 三、核心功能与国内网络 / CC Switch 免踩坑黑科技

* **🖥️ 左侧导航栏全屏 MCP App + 右侧分栏双端同步**：原生集成 Antigravity `MCP App` 全局入口（左侧栏点 **「驭码」** 打开全屏指挥舱）与右侧分栏实时监控面板，并支持固定 Token 书签独立网页访问（`127.0.0.1:3890`）。
* **🎛️ 全量模型零截断搜索 + 收藏置顶**：完整展开本机 `DSH`、`Pi`、`Codex`、`Claude`、`Gemini` 已配置的全部模型（不设 80 条截断），支持关键词秒筛、`★` 收藏置顶与自定义回车输入；`DSH` 原生支持 `--patch` 动态覆盖渠道、模型与思考档位（`off/low/medium/high/xhigh/max`）。
* **🧠 Orchestrator 一主一从协同 + `[ASK_MAIN]` 澄清反问 + `[ESCALATE_TO_MAIN]` 遇难退回**：默认锁定 **「单编译器同会话保缓存」**，支持同引擎内可选配置独立轻活子模型；遇到需求/方案歧义时本地模型可输出 `[ASK_MAIN]` 触发 `💬 待回复`（主脑可直接或转问用户后带原 `sessionId` 续跑保缓存），连续 2 次卡壳则输出 `[ESCALATE_TO_MAIN]`（`🙋 交回主脑`）保持代码干净并交由主脑亲自兜底。
* **🌐 国内代理 & Cloudflare 防断流自愈**：
  * 自动为 Node.js 22/24 子进程注入 `NODE_USE_ENV_PROXY=1`（解决新版 Node 内置 `fetch/undici` 默认无视 `HTTP_PROXY` 裸连 Cloudflare 导致频繁 `Connection error. / ECONNRESET` 的顽疾，同时自动保护 `localhost/127.0.0.1` 本地回环）；
  * 自动将 Windows `ALL_PROXY=socks5://` 归一为 HTTP 代理；
  * 内置 **>250 行大文件分步 `write` + `edit` 防超时规范**，偶发网关 `502/503/ECONNRESET` 时自动带原 `sessionId` 断点续跑（同时智能排除 `401/402/403/404` 致命错误，绝不空耗重试）。
* **🔧 CC Switch / NewAPI / OneAPI 零配置排雷**：
  * **Claude Code `/v1/v1/messages` 404 自动修剪**：当检测到 `~/.claude/settings.json` 中 `ANTHROPIC_BASE_URL` 误带 OpenAI 风格的 `/v1` 尾缀时，自动通过临时 `--settings` 无感去尾缀（全程不读取、不触碰任何 API Key / Auth Token），并自动剥离 `[1m]` 模型后缀；
  * **第三方模型防虚高计费**：自动屏蔽 Claude Code 对未知第三方模型按官方 Opus（$5/M）虚算 18 倍的假账单，改按真实模型费率精准记账。
* **📁 弹窗选工作区 + 🌐 零黑框网页桥 + 🚀 防拦截开机静默自启**：内置原生文件夹选择框、一键导出 `.md` 网页协作指令，以及基于 `HKCU\Run` + `conhost --headless` 的 Windows 无黑框开机自启（彻底规避火绒 / Windows Defender 对启动目录 `.vbs` 脚本的拦截报错）。
* **🛡️ 事前只读准入矩阵 + 事后篡改审计与越权告警 + 递归防套娃 + `review` 模式**：诚实区分事前隔离与事后审计——在 `read-only` / `preset: "review"` 模式下，`DSH / Pi / Codex(新建) / Claude / Gemini / ACP` 执行**事前只读限制或协议级权限拦截**（`ACP` 在 `workspace-write` 下亦强制校验工作区路径包含关系），而不支持原生强制只读的组合（`OpenCode` 以及 `Codex` 恢复会话 `codex exec resume`）**默认前置拒绝**，除非显式传入 `allowReadOnlyDowngrade: true`；执行前后采集的 Git HEAD 与文件物理快照定位为**事后篡改审计与越权告警（Post-run Snapshot Tamper Audit & Alerting）**而非事前沙箱，用于检测并告警意外文件修改与未授权 `git commit`；同时自动剥离宿主会话环境变量并注入防递归锁。
* **♻️ 全局 Node 10 老项目零冲突共存（`node-bootstrap.cjs`）**：即使日常终端用 `nvm use 10` 锁定老项目环境，插件入口与安装脚本也能在 Node 10 下无感定位并热切至本机 NVM / fnm / Volta / DSH 自带的 Node >= 20 运行时，无需来回 `nvm use`。
* **📊 永久 Token 与缓存省费统计看板 + ⚡ `cli_workspace_diff` 秒级只读验收**：按**今日 / 历史累计 / 分引擎明细**永久记账（清空任务列表不丢账本），0.1 秒直出工作区 `git status`、已修改与**新建未跟踪文件**统一 `git diff` 供主脑逐行审查。

---

## 四、新手上手指南 A：装进 Antigravity 2.0（1 分钟）

前置要求：本机安装有 **Node.js >= 20**（纯原生 ESM，**零 `node_modules`，无需 `npm install`**；若日常全局 `nvm` 切在 Node 10/14 跑老项目，安装与运行会自动无感切换到高版本 Node）。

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

安装完成后重启 Antigravity（或在「插件」页确认 **驭码 CodePilot** 已开启）：
1. 在**左侧主导航栏**直接点击 **「驭码」**（打开宽屏全页指挥舱），或点击右侧辅助栏 **`+`** 打开 **`驭码`** 分栏，即可查看 Token 统计看板、6 大引擎状态与全量模型列表；
2. 以后直接正常提需求，主模型会自动按「Orchestrator 主从协同」分析拆解 → 调用 `cli_worker_run` 派给唯一本地执行官（如 `dsh`）全程同会话执行 → 调用 `cli_workspace_diff` 复核验收（遇难自动由主脑接管兜底）。

---

## 五、新手上手指南 B：接网页版 Gemini / ChatGPT / Claude（保姆级 4 步）

> 适用场景：客户端 API 额度用完，或者想直接复用 **ChatGPT Plus / Gemini Advanced / Claude Pro 网页版会员额度**指挥本机写代码，**不扒 Cookie、不碰逆向，全程在你真实浏览器里运行，安全稳定**。

### 第 1 步：安装配套浏览器扩展（强烈推荐 `MCP-SuperAssistant-G`）

* **🌟 首选推荐：`MCP-SuperAssistant-G`（专为中文网页端深度优化版）**
  相比商店原版，专门修复了**中文版 Gemini 富文本编辑器自动回车提交失效**的问题，新增 **>60s 长耗时本地 CLI 防断连、全中文界面、以及 `.md` 自定义指令文件一键导入**：
  * 项目仓库：https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G
  * 最新版本页：https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases/latest
  * **Chrome / Edge 扩展包直链下载（`v0.2.7`）**：
    👉 https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases/download/v0.2.7/mcp-superassistant-g-v0.2.7-chrome.zip
  * **30 秒安装步骤**：
    1. 下载上方 `.zip` 压缩包并解压到一个固定文件夹；
    2. 电脑 Chrome / Edge 地址栏输入 `chrome://extensions`（或 `edge://extensions`），打开右上角 **「开发者模式」**；
    3. *(若此前装过商店旧版 `MCP SuperAssistant`，请先将旧版开关关掉)* 点击左上角 **「加载已解压的扩展程序」**，选中刚才解压出来的文件夹即可。

* **备选方案：Chrome 商店原版 `MCP SuperAssistant`**
  * 商店直达：https://chromewebstore.google.com/detail/mcp-superassistant/kngiafgkdnlkgmefdafaibkibegkcaef *(注：原版在中文界面 Gemini 网页上可能需手按一次回车发送工具结果，建议优先用上面的 `MCP-SuperAssistant-G`)*。

### 第 2 步：启动本机桥接器 + 监控面板（支持免开 IDE 开机静默自启）
* **最省心方式（零黑框可视化启停 & 开机自启）**：
  1. 在驭码面板点 **「📂 浏览选目录」**（或 **「＋ 桌面」**）添加要授权读写的文件夹；
  2. 点击面板顶栏 **「🌐 网页桥」** 即可后台无黑框拉起 `http://localhost:3006/sse`；
  3. 点击顶栏 **「🚀 自启」**（变为绿色 `🚀 已自启`），以后电脑开机自动在后台静默启动 `3006` 网页桥与 `3890` 控制面板（**完全不需要打开 Antigravity**，`http://127.0.0.1:3890/?token=...` 令牌本机永久固定，可直接收藏到浏览器书签）。
* **脚本 / 命令行启动方式**：
  * Windows：把项目文件夹拖到 `start-web-mcp.cmd` 图标上松手，或在任意终端运行 `agy-web-mcp`：
    ```powershell
    powershell -ExecutionPolicy Bypass -File .\start-web-mcp.ps1 -Workspace "D:\ProjectA","D:\ProjectB" -Open
    ```
  * macOS / Linux：
    ```bash
    bash ./start-web-mcp.sh --workspace /path/to/your-project --open
    ```

### 第 3 步：导入协作指令并开启自动执行（首次配 10 秒永久生效）
打开 **`https://gemini.google.com`** 或 **`https://chatgpt.com`** 或 **`https://claude.ai`**：
1. **确认绿灯连接**：页面右侧 `MCP SuperAssistant G` 顶部显示绿色 **`● 已连接`**，能看到 `cli-bridge` 和 `filesystem` 工具列表。
2. **一键导入“主从协同”指令**：
   * 在驭码面板顶栏点击 **「⬇ 导出.md」** 下载 `agy-codepilot-instructions.md`（原版插件可点 **「📋 指令」** 复制）；
   * 在网页右侧扩展栏切到 **「指令 (Instructions)」** 标签页 → 点 **「导入」** 选中刚下载的 `.md` 文件 → **勾选开启「自定义指令 · ☑ 启用」**。
3. **确认自动接力已开启**：在右侧 **「设置 (Settings)」**（或底部 `[ MCP ]` 菜单）中确认 **自动插入 / 自动提交 / 自动执行** 处于开启状态。

### 第 4 步：发一句话验货开干！
点击「发起新对话」，看到输入框上方自动挂出 **`☰ MCP指令`** 附件小卡片（约 0.5 秒）后，直接下发需求或测试：
```text
调用 cli_list_engines 看看我本机有哪些编程引擎，以及今天用了多少 Token
```
看到它弹出工具卡片并返回你本机引擎清单与统计数字，就彻底通了！以后直接提开发需求，它就会自己读代码 → 调本机 `dsh` 写代码跑测试 → 调 `cli_workspace_diff` 检查改完的 diff → 向你汇报。

---

## 六、新手上手指南 C：接入 Muse Code / Cursor / Windsurf / Claude Desktop

只要目标客户端支持标准 **MCP (`stdio`)**，在它的 MCP 配置文件里加上这一段即可复用全部工具（把路径换成你本机 `agy-cli-bridge` 的实际路径）：

```json
{
  "mcpServers": {
    "cli-bridge": {
      "command": "node",
      "args": ["/path/to/agy-cli-bridge/scripts/cli-bridge-mcp.mjs"]
    }
  }
}
```
*(独立监控面板同样可用 `node /path/to/agy-cli-bridge/sidecars/monitor/main.mjs --port 3890` 随时打开查看。)*

---

## 七、常见排查与自检

* **网页版回复“我看不到你电脑文件 / 未挂载工具”？**
  检查两点：① 本机 `start-web-mcp` 或面板 `🌐 网页桥` 是否已开启且浏览器扩展显示绿色已连接；② **新对话第一句是否挂载了 `[ MCP ]` / 自定义指令**。
* **网页版执行完工具后停在 `➔ Insert` 按钮不动？**
  在扩展设置中把 **`Auto Insert`（自动插入）** 和 **`Auto Submit`（自动提交）** 开关打开即可全自动接力。
* **DSH 提示 headless 未配置模型？**
  如果你已在 `dsh web` 或桌面端配过模型，点击监控面板右上角 **「↻ 同步」**（或跑安装脚本自动同步），即可安全复用路由与凭证库，**全程不读取/不导出任何明文 API Key**，覆写自定义配置前自动保留 `.bak` 备份。
* **如何自检本机插件是否完整健康？**
  ```bash
  node scripts/node-bootstrap.cjs scripts/self-test.mjs
  ```
  看到 `[PASS] agy-cli-bridge self-test suite passed (25/25 suites green, ...)!` 即表示双协议 MCP 解析、Node 10 运行时自动切换、Universal ACP、物理快照护栏、左侧栏 MCP App、前后端语法、安全鉴权、`.bak` 防丢账本、`NODE_USE_ENV_PROXY` 代理自愈、Claude BaseURL 自动修剪、断流自动续跑、开机自启防拦截、Git 验收（含新建未跟踪文件）与智能协同路由全部正常。

---

## 八、社区与友链认可

* **[LINUX DO 社区 (linux.do)](https://linux.do)** —— 真诚、友善、团结、专业的技术与 AI 开发者社区（*Where Possible Begins*）
* **[GitHub Issues & PR](https://github.com/HongChenGG/agy-cli-bridge/issues)** —— 欢迎反馈多引擎适配需求与提交改进

---

## License

MIT
