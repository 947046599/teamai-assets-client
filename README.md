# TeamAI 资产客户端

本仓库交付一个基于 TeamAI CLI 的资产可视化 Windows 桌面客户端：团队成员可以在独立应用窗口中查看技能、Hooks、MCP、团队状态与评分评测，并执行真实的订阅、取消订阅、排除和同步。所有团队数据都通过官方 `teamai` 命令读取或写入，不修改 TeamAI CLI 源码。

桌面壳使用 Electron；现有环回 HTTP 服务与前端界面保持不变，作为桌面进程内部后端运行。开发与打包需要 Node.js ≥ 22.12；打包后的 `.exe` 不要求用户另装 Node.js 或手动打开浏览器。

## 快速开始（Windows 桌面客户端）

前置：Node.js ≥ 22.12、Git、本机已安装并在 PATH 中可用的 `teamai.exe`。

```powershell
npm ci
npm start
```

`npm start` 会启动独立桌面窗口和随机端口的本机回环服务。首次安装 Electron 运行时时需要下载对应平台的二进制；网络较慢时可设置：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_GET_NO_PROGRESS = "1"
node node_modules\electron\install.js
```

桌面端默认工作区为用户主目录，也支持覆盖：

```powershell
npm start -- --workspace D:\my-team-project --cli D:\tools\teamai.exe --port 48270
```

生成可独立运行的 Windows 应用：

```powershell
npm run package
```

产物位于 `dist\TeamAI-Assets-Client-win32-x64\TeamAI-Assets-Client.exe`。仓库根目录的 `start.cmd` 会优先启动已打包应用，未打包时回退到本地 Electron 开发运行时。

### 网页兼容模式

原环回 Web 模式继续保留，便于调试 HTTP API 或临时使用浏览器：

```bat
start-web.cmd D:\my-project 48270
```

服务仍**只绑定 127.0.0.1**。目标工作区是 CLI 命令执行的真实目录：作用域（项目/用户）、角色、项目、命名空间全部按该目录的实际安装解析，与在命令行运行 `teamai` 完全一致。

顶栏提供**工作区下拉框**：服务端按官方 dashboard 的规则发现本机工作区——扫描
`~/.teamai/projects/*/anchor` 分区，并结合会话事件里的项目锚点与 cwd（经 git 解析到仓库主检出），
目录已不存在的项目不列出；再加用户作用域，选中后即切换当前管理目标并清空旧缓存；
切换只影响本界面服务，不修改任何配置。可用 `GET /api/workspaces` 查看列表、
`POST /api/workspace/switch`（需 CSRF 令牌，`{ "workspace": "<路径或 id>" }`）切换，写操作进行中拒绝切换。

> 若本机全局 `teamai` 被安全策略（如 NVM 防火墙）拦截：客户端默认使用本克隆的
> `dist/index.js`（`npm run build` 产物），不受影响；若本地未构建，界面会明确报出
> `CLI_BUILD_MISSING / CLI_NOT_FOUND / CLI_SPAWN_FAILED` 及修复方法。

## 界面覆盖范围

| 能力 | 客户端界面 | 未图形化时走官方 CLI |
| --- | --- | --- |
| 查看已有技能 / Hooks / MCP | ✅ 我的资产（三态：团队分发 / 个人订阅 / 本地生效） | `teamai list`、`teamai hooks list`、`teamai mcp list` |
| 技能发现 / 搜索 / 筛选 | ✅ 技能发现（团队 + 内置目录 + 已安装） | `teamai skill list` |
| 订阅 / 取消订阅标签 | ✅ 标签订阅、技能详情 | `teamai tags subscribe / unsubscribe` |
| 单技能排除 / 恢复 | ✅ 技能详情（含官方语义提示） | `teamai skill exclude add / remove` |
| 同步（pull） | ✅ 同步按钮，输出白名单摘要 | `teamai pull` |
| 团队状态 / 诊断 | ✅ 团队状态、团队诊断 | `teamai status`、`teamai doctor` |
| 本机已有工作区切换 | ✅ 顶栏工作区下拉（用户作用域 + 各项目工作区） | `teamai-ui <目录>` 启动时指定 |
| 评分器 / 评测 | ✅ 评分器、评测（团队仓库标准与套件 + 本机评分标签与运行记录，只读展示） | `teamai score`、`teamai benchmark` |
| 角色 / 项目 / 成员 / 模型 / 其他资产 | ✅ 只读展示 | `teamai roles/projects/members/models/list` |
| 推送、团队管理、tags.yaml 编辑、env、workflow、dashboard 会话等 | ❌ 未图形化 | 官方 CLI 继续可用（`teamai push`、`teamai workflow`、`teamai dashboard` 等），本客户端不改动它们 |

复用机制：客户端不调用上游内部函数，只调用官方命令（`status` / `list --json` /
`skill list --json` / `skill show` / `tags list` / `tags subscribe` / `tags unsubscribe` /
`skill exclude add|remove` / `hooks list` / `mcp list` / `roles list --json` /
`members list` / `projects list` / `models list` / `doctor --json` / `pull`），解析输出后展示；
写操作一律由真实 CLI 执行并落到对应作用域配置。

### 同步与写操作体验

- **非阻塞状态条**：同步/订阅/取消/排除期间，页面顶部常驻状态条显示动作、已耗时、
  CLI 阶段（白名单摘要）与“后台运行中，可继续操作”；**不再用全屏遮罩锁死页面**，
  可随时切页，结束后按钮恢复。`GET /api/write-status` 提供运行中/动作/耗时/安全输出尾部。
- **增量刷新**：写操作只刷新受影响的关键切片（标签、技能发现、状态计数），不重拉
  doctor/hooks/mcp 等重接口；Hooks/MCP 等非当前视图数据失效，进入时按需加载
  （当前正显示则在后台更新），避免“排除同名技能后 MCP 仍显示已安装”的陈旧数据。
- **旧响应不覆盖新状态**：每片数据带请求序号，写完成后作废在途旧响应。
- **写入与刷新分开报告**：CLI 成功但刷新失败时单独提示（含错误码与 requestId），
  可“重试刷新”。
- **可诊断、可重试**：慢速（≥10s 提示可能在慢磁盘/远端）、超时（`CLI_TIMEOUT`）、
  失败（`CLI_COMMAND_FAILED`）、NVM Firewall 拦截（`NVM_TRUST_BLOCKED`）、
  需要人工输入（`CLI_AWAITING_INPUT`）都有明确中文反馈与重试入口；**客户端绝不代为
  批准或修改任何信任/安全设置**。

## 官方语义（客户端如实呈现）

- **团队分发 / 个人订阅 / 本地生效** 是三个正交维度：
  - 团队分发：资源在团队仓库（`skills/`、`hooks/hooks.yaml`、`mcp/mcp.yaml`…）；
  - 个人订阅：`subscribedTags` 或角色命名空间资格（`manifest/roles.yaml` + `manifest/members.yaml`）；
  - 本地生效：`pull` 后是否已下发到工具目录（如 `.claude/skills/<name>/SKILL.md`）。
- **角色模式下根技能只经标签订阅到达**：团队声明角色后，未订阅标签的根技能（含无标签的）
  不会被下发；命名空间技能经角色资格生效。界面在“技能发现”顶部给出 ROLE_MODE 提示。
- **个人排除按名称生效、不分类型**（上游成员指南原文语义）：`teamai skill exclude add <name>`
  会同时排掉团队里叫 `<name>` 的**技能和 MCP 服务器**。技能详情中的排除按钮在操作前会弹窗
  明确标注这条官方语义。排除只改个人 `excludedSkills`，不触碰 `subscribedTags`，也不改团队仓库。
- 订阅只改当前作用域的 `subscribedTags`，**不修改团队仓库**；取消订阅后再次同步会移除
  此前由标签过滤下发的副本。

## 安全设计

- 服务仅绑定 `127.0.0.1`；`Host` 头校验防 DNS 重绑定，写请求校验 `Origin` 与
  `x-teamai-csrf` 令牌，防跨站请求伪造。
- 写操作（订阅 / 取消 / 排除 / 同步）串行执行，并发时返回 `COMMAND_IN_PROGRESS`。
- 错误响应统一 `{ code, message, requestId }`：`code` 为全大写下划线，`message` 为中文，
  全部登记在 [error-codes.md](./error-codes.md)；响应头含 `x-request-id`。
- **不回传未经白名单筛选的 CLI 原始输出**：同步/订阅/排除结果只返回匹配白名单模式的摘要行
  （计数行、结果行），错误详情只含退出码；MCP 端点对 URL/命令做令牌脱敏，
  **从不读取或显示 MCP 环境变量值与请求头值**。
- 结构化日志只含 `requestId` 与错误码，不记录请求体、请求头、路径或 CLI 输出。
- 本客户端不修改 DSH 认证、NVM 信任配置或任何生产配置。

## 测试与桌面验证

```powershell
npm test
npm run package
```

`npm test` 使用 `node:test` 验证桌面参数解析、随机回环端口托管、窗口隔离配置、导航来源限制、Windows PATH 下优先解析 `teamai.exe`，以及 stdout/stderr 断管时的 EPIPE 防护。打包后启动 `dist\TeamAI-Assets-Client-win32-x64\TeamAI-Assets-Client.exe --port 51385`，确认桌面窗口出现，并访问 `http://127.0.0.1:51385/api/health` 检查工作区与 CLI 状态。

## 目录结构

```
teamai-assets-client/
├─ desktop/
│  ├─ main.mjs      Electron 主进程：单实例窗口、安全导航、生命周期
│  ├─ config.mjs    桌面参数与窗口配置
│  ├─ runtime.mjs   桌面后端托管与 URL 安全判断
│  ├─ package.mjs   Windows 打包脚本
│  ├─ assets/       应用 SVG / PNG / ICO 图标
│  └─ *.test.mjs    node:test 桌面回归测试
├─ ui/              深色资产工作台（index.html / styles.css / app.js）
├─ server.mjs       环回 HTTP 服务 + 路由（静态 UI + /api/*）
├─ api.mjs          API 处理器：调用真实 CLI、缓存、写锁、白名单摘要
├─ cli.mjs          CLI 定位（本地构建 → 全局 teamai.exe）与安全执行
├─ parsers.mjs      上游 CLI 文本输出解析
├─ workspaces.mjs   本机工作区发现
├─ scoring.mjs      评分器/评测读取
├─ security.mjs     环回/Host/Origin/CSRF/请求体限制/脱敏/安全日志
├─ stdio.mjs        桌面无控制台环境下的安全 stdout/stderr 写入
├─ start.cmd        桌面客户端启动入口
├─ start-web.cmd    网页兼容模式入口
├─ package.json     Electron 开发与打包脚本
└─ package-lock.json
```

## 限制

- 只读展示的能力（env、workflow 运行、dashboard 会话等）未图形化，请用官方 CLI。
- 文本解析依赖官方 CLI 输出格式；格式变化时对应解析器会返回空数据并在界面显示空态，
  不影响其他视图。
- 首次加载会并发运行多个只读 CLI 命令，速度受本机 CLI 与团队仓库状态影响；此后 10 秒内复用缓存，点“刷新”立即重读。
- 桌面客户端当前面向 Windows x64；其他平台的 Electron 打包尚未纳入脚本。
- `dist/` 是可重新生成的构建产物，不提交 Git。
