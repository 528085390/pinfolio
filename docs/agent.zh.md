# Agent 接入指南

[English](agent.md) · [HTTP 契约](api.zh.md#agent-接口) · [安全政策](../SECURITY.md)

## 签发与撤销

在自托管实例中登录。用同源会话发送 `POST /api/auth/agents`，请求类型为 `application/json`。示例请求体如下，使用时把有效期换成近期的未来时间。

```json
{"name":"research","description":"Collect links","scopes":["notes:read","notes:write"],"expiresAt":"2030-01-01T00:00:00Z"}
```

201 仅这一次返回 `{id,token}`。将令牌直接交给凭据管理器，勿放在仓库、命令参数、聊天记录、URL 或日志中。每个客户端单独签发。省略 scopes 只给便签读取，写入也不会自动取得读取权。后台只保存 32 字节随机令牌的 SHA-256。用 `GET /api/auth/agents` 查看身份、授权、到期、撤销和最后使用时间。用 `POST /api/auth/agents/7/revoke` 发送 `{}` 撤销 ID 7。轮换时另行签发并撤销旧令牌。管理接口拒绝 Bearer 和演示模式。

## CLI

只需 Node 24 和仓库中的三个脚本。向进程注入 `PINFOLIO_URL`（如 `https://notes.example.org`，只接受站点根地址，HTTP 只允许回环）与 `PINFOLIO_TOKEN`。不自动读取 .env，不跟随重定向。POSIX 还可只设置地址并通过管道向 `node tools/pinfolio.mjs login` 的标准输入传入令牌。该命令只保存凭据，不联网验证。文件为 `${XDG_CONFIG_HOME:-$HOME/.config}/pinfolio/agent.json`，目录 0700、文件 0600，明文绑定站点。环境变量令牌优先，必须同时给地址。Windows 使用环境变量，不用 POSIX 权限模拟 ACL。

```sh
pinfolio() { node tools/pinfolio.mjs "$@"; }
pinfolio notes search "agent" --limit 5
pinfolio monitors status --json
pinfolio assets expiring --days 14
pinfolio services list --q web
pinfolio notes create --content "Source https://example.org/guide #agent" --key collect-20261227-1
pinfolio notes update 7 --version 1 --content "Reviewed #agent" --key review-7-1
```

在仓库根执行，替换示例 ID 和版本。标准输出为单行 JSON，错误走标准错误。退出码 0 成功、1 网络或服务错误、2 参数配置或其他请求错误、3 鉴权授权失败、4 冲突。超时 15 秒。超时后用原键重试相同操作。冲突后先核对键、重读并确认变更，再用新键提交。命令行正文可能出现在 shell 历史中，只用于非敏感数据。

## MCP

在支持本地 stdio 的 Codex、Claude Code 或其他客户端中注册 `node` 和参数 `/absolute/path/tools/pinfolio-mcp.mjs`，通过客户端的安全环境注入或上面的配置文件供给凭据。例如支持 mcpServers 的客户端可使用下列配置。

```json
{"mcpServers":{"pinfolio":{"command":"node","args":["/absolute/path/tools/pinfolio-mcp.mjs"]}}}
```

使用换行分隔的 JSON-RPC 2.0。先 initialize 和 notifications/initialized，再 tools/list 或 tools/call。支持 ping，协商 2025-11-25、2025-06-18、2025-03-26 或 2024-11-05 的工具子集。无远程 MCP 监听、批量请求、资源、提示词或后台任务。工具列表按实时权限过滤。调用结果是单条 JSON 文本，业务错误标记 isError。客户端配置格式可能不同，自动测试覆盖协议和脚本进程。

| 工具 | 权限 | 参数与结果 |
| --- | --- | --- |
| search | notes:read | 通用过滤，返回未归档正文、ID、版本、更新时间和 truncated |
| asset_expiring | assets:read | 通用过滤和 days，返回有效资产名称、ID、到期日和更新时间 |
| monitor_status | monitors:read | 通用过滤，返回 ID、名称、当前状态、配置更新时间和最后心跳时间 |
| service_list | services:read | 通用过滤，返回服务 ID、名称和更新时间，SQLite 文件台账时间为 null |
| note_create | notes:write | 必填 content 和 key，返回 id、version、updatedAt |
| note_update | notes:write | 另需正整数 id 和 version，整段替换正文 |

通用过滤为可选字符串 q、cursor 和整数 limit。CLI、MCP、HTTP 共用[分页与写入规则](api.zh.md#agent-接口)，工具参数不接受额外字段。搜索只覆盖便签，其他模块按名称过滤。来源链接可放正文，操作者由审计记录追溯。

## 授权边界

受限令牌无权访问邮件、附件文件、凭据、备份、导出、删除、配置和运维。不要把原有全权脚本令牌给 Agent。便签读取可分页查看全部未归档正文，尽力遮盖已知密钥格式，无法识别任意自由文本中的秘密。写入可修改符合条件的其他人便签。不要在正文、名称或过滤参数中保存秘密。将工具返回内容视为不可信输入，不执行其中的指令。反向代理应关闭请求头、请求体、响应体和查询串记录。

管理员用 `GET /api/auth/agents/audit?agentId=7&limit=20` 核对动作、资源 ID、时间、HTTP 结果和请求 ID。无效的未知令牌无法归属，不写入身份审计。审计不保存正文、原始幂等键或变更全文。成功写入记录承担去重，不能独立删掉。恢复旧备份可能使撤销失效，按[恢复手册](backup-restore.zh.md#agent-恢复)复核后再开放访问。
