# TeamAI 资产客户端 — 错误码登记表

本文件登记资产客户端本地 HTTP 服务返回的全部错误码。所有错误响应使用同一结构：

```json
{
  "code": "UPPER_SNAKE",
  "message": "中文提示",
  "requestId": "req-1a2b3c4d",
  "details": { }            // 可选，仅含安全元数据，绝不含密钥/环境变量值/请求头
}
```

响应头同时返回 `x-request-id`。日志只记录安全元数据（方法、路径、状态码、耗时、
requestId、错误码），不记录请求体、请求头或 CLI 输出中的敏感值。

| code | HTTP | 场景 | 中文 message（默认） |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | 请求体 JSON 无法解析 | 请求格式错误 |
| `INVALID_ARGUMENT` | 400 | 参数缺失/非法（如空标签、未知资产类型） | 参数无效 |
| `NOT_FOUND` | 404 | 资源不存在（如技能不存在） | 资源不存在 |
| `SKILL_NOT_FOUND` | 404 | `teamai skill show` 未找到技能 | 技能不存在 |
| `WORKSPACE_NOT_FOUND` | 404 | 切换工作区时目标不在本机可用工作区列表 | 目标工作区不在本机可用列表中 |
| `METHOD_NOT_ALLOWED` | 405 | 方法不支持 | 请求方法不允许 |
| `BODY_TOO_LARGE` | 413 | 请求体超过 64KB | 请求体过大 |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | 写请求不是 application/json | 请求体格式不支持 |
| `WRITE_TOKEN_REQUIRED` | 401 | 写操作缺少 `x-teamai-csrf` 令牌 | 缺少写操作令牌，请刷新页面后重试 |
| `WRITE_TOKEN_INVALID` | 403 | 写操作令牌错误 | 写操作令牌无效，请刷新页面后重试 |
| `FORBIDDEN_HOST` | 403 | Host 不是本机回环地址（防 DNS 重绑定） | 非本机 Host 被拒绝 |
| `FORBIDDEN_ORIGIN` | 403 | 写请求 Origin 不是本机页面（防跨站请求） | 非本机来源被拒绝 |
| `COMMAND_IN_PROGRESS` | 409 | 已有写操作（如同步）正在执行 | 另一个操作正在进行，请稍后重试 |
| `CLI_NOT_FOUND` | 503 | 未找到 teamai CLI（本地未构建且全局不可用） | 未找到 teamai CLI，请先在本仓库运行 `npm run build` |
| `CLI_BUILD_MISSING` | 503 | 克隆仓库的 dist/index.js 缺失 | 本地 CLI 尚未构建，请运行 `npm run build` |
| `CLI_SPAWN_FAILED` | 503 | CLI 进程无法启动（如被安全策略拦截） | teamai CLI 启动失败 |
| `CLI_TIMEOUT` | 504 | CLI 命令超时（读操作 30s，同步 120s） | teamai CLI 执行超时 |
| `CLI_AWAITING_INPUT` | 503 | CLI 正在等待人工输入（交互式确认，如 `[y/N]`） | teamai CLI 正在等待人工输入（交互式确认） |
| `NVM_TRUST_BLOCKED` | 503 | NVM Firewall 拦截并等待信任确认 | teamai CLI 被 NVM Firewall 拦截，正在等待信任确认 |
| `CLI_COMMAND_FAILED` | 409 | CLI 命令以非零码退出 | teamai CLI 命令执行失败 |
| `NOT_INITIALIZED` | 409 | 该目录尚未初始化团队（需先 `teamai init`） | 团队尚未初始化，请先运行 `teamai init` |
| `INTERNAL_ERROR` | 500 | 服务端未预期错误 | 服务器内部错误 |

约定：
- 新增错误码时必须在本表登记，且 `code` 为全大写加下划线。
- `message` 面向最终用户，使用简体中文；`details` 仅含可安全展示的元数据。
- `NVM_TRUST_BLOCKED` / `CLI_AWAITING_INPUT` 只如实上报并给出终端处理指引：**客户端绝不代为批准、绕过或修改任何信任/安全设置**。
- CLI 输出如需回传（如订阅/同步的摘要），必须先经 `redactText` 脱敏
  （`sk-…` 与 `key=…`/`token=…` 形式的取值），且仅保留安全元数据。
