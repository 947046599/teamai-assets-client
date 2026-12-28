# TeamAI 资产客户端

本目录交付一个**零依赖**的 TeamAI 中文资产工作台客户端：团队成员可视化查看自己拥有的
技能 / Hooks / MCP，发现、搜索、筛选可订阅技能，并执行**真实的订阅 / 取消订阅 / 排除 /
同步**。所有数据都来自本克隆仓库构建的官方 teamai CLI（`dist/index.js`），不改写任何
上游代码，不新增 npm 依赖。

## 快速开始（Windows）

前置：Node.js ≥ 20、Git。

```bat
cd D:\WorkSpace\Teamaicli-work
npm ci            （首次；若公司网络受限可加 --ignore-scripts）
npm run build     （生成 dist/index.js，即本客户端的 CLI 后端）
assets-client\start.cmd
```

浏览器自动打开 `http://127.0.0.1:48270`。也可手动指定端口与目标工作区：

```bat
assets-client\start.cmd 48271 D:\my-project
```

或用 Node 直接启动：

```bat
node assets-client\server.mjs --workspace D:\my-project --port 48270
```

服务**只绑定 127.0.0.1**。目标工作区是 CLI 命令执行的真实目录：作用域（项目/用户）、
角色、项目、命名空间全部按该目录的实际安装解析，与在命令行运行 `teamai` 完全一致。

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

## 测试与隔离验证

```bat
npm run build
node --test assets-client/test/
```

测试（`assets-client/test/client.test.mjs`，node:test 零依赖）在**完全隔离的 fixture 世界**
（临时 HOME + seed 团队仓库 + bare remote + 工作区，绝不触碰真实 `~/.teamai` 或生产配置）里
跑**真实 CLI** 验证：

- 订阅 / 取消订阅写入隔离配置并反映到 `tags list`；
- 同步按订阅实际下发（角色命名空间生效、标签命中下发、未订阅过滤）与取消后移除；
- 单技能排除 / 恢复（`skill exclude add/remove`）与同步联动，且**不改变标签订阅**；
- 错误格式（`INVALID_ARGUMENT` / `WRITE_TOKEN_REQUIRED` / `FORBIDDEN_HOST` /
  `FORBIDDEN_ORIGIN` / `CLI_NOT_FOUND` / `CLI_COMMAND_FAILED` 等），均含大写 code、
  中文 message 与 requestId；
- 写响应与错误详情**不含**原始 CLI 输出或内部路径；MCP 响应不含 env/header 值；
- CLI 缺失 / 启动失败的可上报错误。
- 写状态可见性、并发写拒绝、超时与进程树清理、NVM 拦截、交互提示（含“提示后持续等待”
  的假 CLI：应尽快结束而非等满超时）、`.cmd` 垫片快速明确失败。

浏览器冒烟（可选，需要本机 Edge/Chrome）：

```bat
node assets-client/test/ui-smoke.mjs http://127.0.0.1:48270/#/overview
```

通过 CDP 断言：数据渲染完成、`#busy` 忙碌遮罩在加载后计算样式为 `display:none`
（不遮挡鼠标）、视口中心 hit-test 命中内容卡片而非遮罩。截图示例见
[`assets-client/screenshots/`](./screenshots/)（overview / discover / owned / tags，
由同一冒烟脚本生成）。

真实浏览器逐项验收（可选，需要本机 Edge/Chrome；`--only` 可只跑名称包含指定子串的用例，
逗号分隔多个）：

```bat
node assets-client/test/ui-e2e.mjs
node assets-client/test/ui-e2e.mjs --only 单技能排除,慢速同步,无团队
```

在隔离团队上用**真实鼠标**逐项操作并断言：总览/团队/作用域、发现搜索/筛选/详情、
标签订阅/取消、单技能排除/恢复（含同名 MCP 状态联动）、真实同步与状态变化、
我的资产（技能/Hooks/MCP）、顶部刷新、团队状态与诊断、其他资产与模型、无团队空态，
以及**慢速同步中真实鼠标切页**（页面不被遮罩锁死，结束后可继续操作）。

## 目录结构

```
assets-client/
├─ server.mjs       环回 HTTP 服务 + 路由（静态 UI + /api/*）
├─ api.mjs          API 处理器：调用真实 CLI、缓存、写锁、白名单摘要
├─ cli.mjs          CLI 定位（本克隆 dist → 全局兜底）与安全执行
├─ parsers.mjs      上游 CLI 文本输出解析（tags/status/hooks/mcp/members/…）
├─ workspaces.mjs   本机工作区发现（对齐官方 dashboard：分区 anchor + 会话事件 + git 主检出）
├─ scoring.mjs      评分器/评测读取（团队仓库 scorers、benchmarks + 本机 labels.jsonl、benchmark 运行记录）
├─ security.mjs     环回/Host/Origin/CSRF/请求体限制/脱敏/安全日志
├─ error-codes.md   错误码登记表
├─ start.cmd        Windows 启动入口
├─ ui/              深色资产工作台（index.html / styles.css / app.js，零框架）
├─ screenshots/     界面截图（冒烟脚本生成）
└─ test/            fixture 世界 + 失败测试（node --test）+ 浏览器冒烟/逐项验收（ui-smoke / ui-e2e / cdp）
```

## 限制

- 只读展示的能力（env、workflow 运行、dashboard 会话等）未图形化，请用官方 CLI。
- 文本解析依赖官方 CLI 输出格式；格式变化时对应解析器会返回空数据并在界面显示空态，
  不影响其他视图。
- 首次加载会串行运行多个只读 CLI 命令（status/roles/tags/doctor/members/projects），
  约 2–8 秒；此后 10 秒内复用缓存，点“刷新”立即重读。
- 不发布、不推送：所有改动只在本克隆仓库内，git 历史保持不变。
