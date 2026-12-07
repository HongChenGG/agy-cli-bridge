# 驭码 CodePilot (`agy-cli-bridge`)

零外部依赖的 **「主脑规划验收 · 本地满血执行」Orchestrator 多引擎编程指挥舱 & 全平台 MCP 桥接器**（`v1.4.1`）。

核心理念：**让高智商主模型（Antigravity / 网页版 Gemini、ChatGPT、Claude / Muse Code / Cursor 等）只负责「架构规划、代码阅读与 `git diff` 验收」，把繁重的多文件编码、重构、ESLint 修复与自动化测试闭环一键派发给本机已安装的官方满血编程 CLI 执行**——既保住架构上限，又把主模型额度消耗压降 **80%～95%**。

---

## 一、支持哪些“大脑（指挥端）”与“苦力（本地执行端）”？

### 1. 支持的指挥端（完全不限于 Gemini！）
| 指挥端类型 | 支持平台 | 接入方式 |
| :--- | :--- | :--- |
| **Antigravity 2.0** | Antigravity 桌面客户端（原生左侧栏全屏控制台 + 右侧实时监控分栏） | 一键运行 `install.ps1` / `install.sh` |
| **网页版大模型（零 API 额度）** | **ChatGPT** (`chatgpt.com`)、**Google Gemini** (`gemini.google.com`)、**Google AI Studio**、**Claude** (`claude.ai`)、**Grok**、**Perplexity**、**DeepSeek 网页版**、**Kimi**、**Qwen Chat**、**OpenRouter Chat**、**GitHub Copilot 网页版** 等 15+ 平台 | Chrome 扩展 `MCP-SuperAssistant-G` / `MCP SuperAssistant` + 面板一键「🌐 网页桥 / 🚀 自启」 |
| **标准 MCP 编程客户端** | **Muse Code**、**Cursor**、**Windsurf**、**Claude Desktop**、**Cline**、**Roo Code** 等所有支持标准 stdio MCP 的工具 | 直接复制下方第 5 节的 `mcpServers` 配置即可 |

> 注：Meta 的 **Muse Code** 终端版支持标准 MCP（可直接挂本插件）；网页版 Muse 若暂未在 `MCP SuperAssistant` 适配列表中，建议用 **Muse Code** 接入，网页端优先使用 **Gemini / ChatGPT / Claude / AI Studio**。

### 2. 支持的 6 大本地 CLI 执行引擎
| 引擎 | 调用方式 | 核心优势 |
| :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** *(默认)* | `dsh --profile headless --json` | 原生完整交错思考链（`reasoning_content`）、95%～99% 提示词缓存命中、无步数截断、自主测试修复闭环 |
| **Pi Coding Agent (`pi`)** | `pi -p --mode json` | 轻量极速 JSON 事件流、支持高阶思考档、只读 `--no-mcp` 隔离与 `--session-id` 会话续接 |
| **OpenAI Codex (`codex`)** | `codex exec --json` | 原生沙箱隔离（`read-only` / `workspace-write` / `danger-full-access`）与线程恢复 |
| **Claude Code (`claude`)** | `claude -p --output-format stream-json` | 原生 `stream-json` 流式遥测与 `--resume` 上下文续接 |
| **OpenCode (`opencode`)** | `opencode run --format json` | 多模型开源编程 CLI（超长指令自动转 `--file` 防命令行截断） |
| **Gemini CLI (`gemini`)** | `gemini --output-format stream-json` | Google 官方命令行引擎（支持 `--approval-mode yolo` 与 `--resume` 会话续接） |

> 本机只需安装其中任意 **1 个或多个** CLI 即可使用；可视化面板会自动点亮本机已安装的引擎，点卡片即可一键切换默认执行器。

---

## 二、核心功能一览

* **🖥️ 左侧导航栏全屏 MCP App + 右侧分栏双端同步**：原生集成 Antigravity `MCP App` 全局入口（左侧栏点 **「驭码」** 打开全屏指挥舱）与右侧分栏实时监控面板，并支持固定 Token 书签独立网页访问（`127.0.0.1:3890`）。
* **🎛️ 全量模型零截断搜索 + 收藏置顶**：完整展开本机 `DSH`、`Pi`、`Codex`、`Claude`、`Gemini` 已配置的全部模型（不设 80 条截断），支持关键词秒筛、`★` 收藏置顶与自定义回车输入；`DSH` 原生支持 `--patch` 动态覆盖渠道、模型与思考档位（`off/low/medium/high/xhigh`）。
* **🧠 Orchestrator 一主一从协同 + 遇难自动退回主脑**：默认锁定 **「单编译器同会话保缓存」**（杜绝多编译器拆活导致缓存清零与文件冲突），支持同引擎内可选配置独立轻活子模型；内置 `[ESCALATE_TO_MAIN]` 遇难退回协议（`🙋 遇难退回`），本地模型啃不下的硬骨头自动交回主脑亲自兜底。
* **🔄 断流自动带 `sessionId` 分段续跑 + SOCKS 代理自愈**：自动识别 Windows `ALL_PROXY=socks5://` 并转换为 HTTP 代理防止 Node CLI 裸连掉线；遇到上游网关单次长流截断（`finish_reason: error` / `ECONNRESET`）时，自动携带已保存的 `sessionId` 断点续跑并引导分段写入。
* **📁 弹窗选工作区 + 🌐 零黑框网页桥 + 🚀 开机静默自启**：内置原生系统文件夹选择框（支持多目录挂载与一键加桌面）、一键导出 `.md` 网页协作指令（完美适配 `MCP-SuperAssistant-G` 导入），以及 Windows 开机无黑框后台静默自启。
* **📊 永久 Token 与缓存省费统计看板**：按**今日 / 历史累计 / 分引擎明细**实时统计任务数、执行步数、新增输入、缓存命中读取、累计输出与参考估算费用（含缓存省费比例），清空历史任务也不会丢失统计账本；也可直接在对话里问 AI“今天用了多少 Token”。
* **⚡ `cli_workspace_diff` 秒级只读验收工具**：0.1 秒直出工作区 `git status` + `diff --stat` + 统一 `git diff`（非 Git 目录自动优雅回退展示最近修改文件），让网页版或主模型精准审查每一行修改。
* **↻ 监控面板一键续聊 & 复制结果**：已完成任务卡片支持点击 **「↻ 续聊」** 自动带入原 `sessionId`、引擎与目录原地追问；支持一键复制完整输出与任务完成轻提示音（顶栏 `🔔/🔇` 可静音）。

---

## 三、新手上手指南 A：装进 Antigravity 2.0（1 分钟）

前置要求：**Node.js >= 20**（纯原生 ESM，**无需 `npm install`**）。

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

## 四、新手上手指南 B：接网页版 Gemini / ChatGPT / Claude（保姆级 4 步）

> 适用场景：客户端 API 额度用完，或者想直接白嫖 **ChatGPT Plus / Gemini Pro / Claude Pro 网页版会员额度**指挥本机写代码，**不扒 Cookie、不碰逆向，全程在你真实 Chrome 浏览器里运行，安全稳定**。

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

## 五、新手上手指南 C：接入 Muse Code / Cursor / Windsurf / Claude Desktop

只要目标客户端支持标准 **MCP (`stdio`)**，在它的 MCP 配置文件里加上这一段即可复用全部 5 个工具（把路径换成你本机 `agy-cli-bridge` 的实际路径）：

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

## 六、常见排查与自检

* **网页版回复“我看不到你电脑文件 / 未挂载工具”？**
  检查两点：① 本机 `start-web-mcp` 终端窗口是否开着且插件右上角是绿色 `Connected`；② **新对话第一句是否点亮了输入框旁边的 `[ MCP ]` 按钮**（只有点亮挂载后，插件才会把工具说明发给网页模型）。
* **网页版执行完工具后停在 `➔ Insert` 按钮不动？**
  点击输入框里的 `[ MCP ]` 按钮，把 **`Auto Insert`** 和 **`Auto Submit`** 开关打开即可全自动接力。
* **DSH 提示 headless 未配置模型？**
  如果你已在 `dsh web` 或桌面端配过模型，点击监控面板右上角 **「↻ 同步」**（或跑安装脚本自动同步），即可安全复用路由与凭证库，**全程不读取/不导出任何明文 API Key**，覆写自定义配置前自动保留 `.bak` 备份。
* **如何自检本机插件是否完整健康？**
  ```bash
  node scripts/self-test.mjs
  ```
  看到 `[PASS] agy-cli-bridge self-test suite passed (21/21 suites green, ...)!` 即表示双协议 MCP 解析、左侧栏 MCP App、前后端语法、安全鉴权、`.bak` 防丢账本、代理自愈、断流自动续跑、开机自启防拦截、Git 验收与智能协同路由全部正常。

---

## License

MIT
