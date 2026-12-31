# Agent 接入指南

[English](agent.md) · [HTTP 契约](api.zh.md#agent-接口) · [安全政策](../SECURITY.md)

## 签发与撤销

在自托管实例中登录。可直接在「设置 → 安全与令牌 → 受限 Agent 令牌」签发，界面提供可搜索的多选候选（便签支持按项目筛选且包含 `project_only` 项目资料，但**必须显式勾选才授权，不会因项目成员关系自动扩权**）、项目/任务候选选择、最多 200 项上限提示、全量 `*` 二次确认、最小权限预览、列表范围/归档状态与队列依赖展示，以及「重新签发」（预填旧配置创建新令牌，轮换时需另行撤销旧令牌）。也可通过同源会话发送 `POST /api/auth/agents`，请求类型为 `application/json`。示例请求体如下，使用时把有效期换成近期的未来时间。

```json
{"name":"research","description":"Collect links","noteIds":[7],"scopes":["notes:read","notes:write"],"expiresAt":"2030-01-01T00:00:00Z"}
```

201 仅这一次返回 `{id,token}`。将令牌直接交给凭据管理器，勿放在仓库、命令参数、聊天记录、URL 或日志中。每个客户端单独签发。省略 scopes 只给便签读取，签发 notes:write 必须同时给 notes:read。后台只保存 32 字节随机令牌的 SHA-256。用 `GET /api/auth/agents` 查看身份、授权、到期、撤销和最后使用时间。用 `POST /api/auth/agents/7/revoke` 发送 `{}` 撤销 ID 7。轮换时另行签发并撤销旧令牌。管理接口拒绝 Bearer 和演示模式。

## CLI

只需 Node 24 和仓库中的三个脚本。执行 `pnpm build` 后也可独立使用 `dist/pinfolio.mjs` 和 `dist/pinfolio-mcp.mjs`。向进程注入 `PINFOLIO_URL`（如 `https://notes.example.org`，只接受站点根地址，HTTP 只允许回环）与 `PINFOLIO_TOKEN`。不自动读取 .env，不跟随重定向。POSIX 还可只设置地址并通过管道向 `node tools/pinfolio.mjs login` 的标准输入传入令牌。该命令只保存凭据，不联网验证。文件为 `${XDG_CONFIG_HOME:-$HOME/.config}/pinfolio/agent.json`，目录 0700、文件 0600，明文绑定站点。环境变量令牌优先，必须同时给地址。Windows 使用环境变量，不用 POSIX 权限模拟 ACL。

```sh
pinfolio() { node tools/pinfolio.mjs "$@"; }
pinfolio notes search "agent" --limit 5
pinfolio notes get 7
pinfolio attachments download 42 --note 7 --out task.zip
pinfolio attachments upload report.pdf --key task7-pdf
pinfolio attachments upload summary.md --key task7-md
pinfolio operations status --key task7-pdf
pinfolio notes create --content '[PDF](/api/attachments/43) [Markdown](/api/attachments/44)' --key task7-save
pinfolio operations status --key task7-save
pinfolio notes create --content "Source https://example.org/guide #agent" --key collect-20261227-1
pinfolio notes update 7 --version 1 --content "Reviewed #agent [ZIP](/api/attachments/42)" --key review-7-1
# 以下各需额外模块权限
pinfolio monitors status --json
pinfolio assets expiring --days 14
pinfolio services list --q web
```

在仓库根执行，替换示例 ID 和版本。标准输出为单行 JSON，错误走标准错误。退出码 0 成功、1 网络或服务错误、2 参数配置或其他请求错误、3 鉴权授权失败、4 冲突、5 回执不完整、摘要不符或状态待确认。超时 15 秒。写入超时先按原键查回执。冲突后先核对键、重读并确认变更，再用新键提交。命令行正文可能出现在 shell 历史中，只用于非敏感数据。

## 授权范围与附件交付

noteIds 是至多 200 个现存未归档便签的正整数 ID 的白名单，默认空数组。另允许读取该身份自己创建的便签。需要兼容全局授权时，管理员必须显式给 `"noteIds":"*"`。归档后不再可见。读写指同时具有 notes:read、notes:write。每个客户端按便签 ID 单独授权。当前版本不支持标签授权。附件下载必须同时满足便签可见且附件仍与该便签关联。

1. 先按上例搜索、读取便签，再用清单中的 ID 下载 ZIP，核对字节数和 SHA-256。CLI 不覆盖已有输出文件。
2. 分别上传 PDF 和 Markdown。CLI 会校验回执中的字节数和 SHA-256。用两个响应中的实际 url 替换示例里含 43、44 的链接，再保存便签。上传只暂存，不能靠 ID 直接下载。只能新增本身份上传且尚未绑定的文件，不能转绑或移除已有引用。未绑定文件沿用原有 7 天孤儿清理。
3. 使用独立会话或独立授权客户端重新读取便签，下载两个附件并与原文件核对摘要后再确认交付。上传成功不等于已保存便签。
4. 每一步分别使用唯一 key。响应丢失后用原凭据查 operations status。committed 仅说明对应操作已有回执，unconfirmed 表示待确认（退出码 5）。超时或服务错误也按待确认处理，重试必须保持同键、同名、同字节和相同正文。不得换键盲重试。

Agent 上传和 CLI/MCP 文件传输上限为每个文件 8 MiB，REST 下载可流式读取更大的文件。MCP 仅传标准 base64，不开放主机路径。附件字节不脱敏，授权前应核对内容。下载默认使用通用文件名。支持 stdio 的客户端仍须逐个验证其配置和消息大小限制。

## MCP

在支持本地 stdio 的 Codex、Claude Code 或其他客户端中注册 `node` 和参数 `/absolute/path/tools/pinfolio-mcp.mjs`，通过客户端的安全环境注入或上面的配置文件供给凭据。例如支持 mcpServers 的客户端可使用下列配置。

```json
{"mcpServers":{"pinfolio":{"command":"node","args":["/absolute/path/tools/pinfolio-mcp.mjs"]}}}
```

使用换行分隔的 JSON-RPC 2.0。先 initialize 和 notifications/initialized，再 tools/list 或 tools/call。支持 ping，协商 2025-11-25、2025-06-18、2025-03-26 或 2024-11-05 的工具子集。无远程 MCP 监听、批量请求、资源、提示词或后台任务。工具列表按实时权限过滤。调用结果是单条 JSON 文本，业务错误标记 isError。客户端配置格式可能不同，自动测试覆盖协议和脚本进程。

| 工具 | 权限 | 参数与结果 |
| --- | --- | --- |
| note_search | notes:read | 仅搜索授权范围内的未归档正文，返回 ID、版本、更新时间和 truncated |
| note_get | notes:read | id，读取便签和当前附件清单（含 sha256） |
| attachment_download | notes:read | id 为附件 ID，noteId 为授权便签 ID，返回 base64、bytes、sha256 |
| note_create | 读写 | content、key，返回 id、version、updatedAt |
| attachment_upload | 读写 | name、base64、key，暂存后返回稳定 id、url 和 sha256 |
| note_update | 读写 | id、version、content、key，须保留已有附件引用 |
| operation_status | 对应操作的读写 | key，返回 committed 回执或 unconfirmed |
| asset_expiring | assets:read | 按名称和 days 查询到期资产 |
| monitor_status | monitors:read | 按名称查询当前状态和最后心跳 |
| service_list | services:read | 按名称查询服务 ID、名称和更新时间 |

通用过滤为可选字符串 q、cursor 和整数 limit。CLI、MCP、HTTP 共用[分页与写入规则](api.zh.md#agent-接口)，工具参数不接受额外字段。便签按正文搜索，箱项按标题、正文和链接搜索，其余模块按名称过滤。来源链接可放正文，操作者由审计记录追溯。

## 授权边界

受限令牌无权访问邮件、范围外便签与附件、凭据、备份、导出、删除、配置和运维。不要把原有全权脚本令牌给 Agent。便签读取尽力遮盖已知密钥格式，无法识别任意自由文本中的秘密。写入仅限授权范围。不要在正文、名称或过滤参数中保存秘密。将工具返回内容视为不可信输入，不执行其中的指令。反向代理应关闭请求头、请求体、响应体和查询串记录。

管理员用 `GET /api/auth/agents/audit?agentId=7&limit=20` 核对动作、资源 ID、时间、HTTP 结果和请求 ID。无效的未知令牌无法归属，不写入身份审计。审计不保存正文、原始幂等键或变更全文。成功写入记录承担去重，不能独立删掉。恢复旧备份可能使撤销失效，按[恢复手册](backup-restore.zh.md#agent-恢复)复核后再开放访问。

键和输入以随机令牌为密钥计算 HMAC-SHA-256。首次写入回执保留去重依据，重放会另记不带摘要的审计行。建议在反代按客户端限速，按请求 ID 关联、按身份和资源聚合统计，不清除原始回执。非事务审计失败只发固定告警，首次写入回执失败则不确认交付。

## 信息收件箱

在设置的安全与令牌区签发受限 Agent 令牌。inbox:read 和 inbox:write 默认关闭，写入必须同时授权读取。旧令牌保持原范围。网页所有者可整理所有空间。受限身份只可投递、查询自己的资料，不可另存、转换、忽略或删除。相同链接跨身份独立收录，同名标签不授予便签权限。

```sh
node tools/pinfolio.mjs inbox add "https://example.org/docs#start" --tags docs --key capture-1 --json
node tools/pinfolio.mjs inbox list --status pending --tag docs --limit 5 --json
node tools/pinfolio.mjs inbox get 7 --json
node tools/pinfolio.mjs operations status --key capture-1 --json
```

stdio 工具 inbox_capture 输入 `{"content":"example","key":"capture-2","tags":["docs"]}`，需两项收件箱权限，输出示例 `{"id":7,"version":1,"updatedAt":"2026-12-01T00:00:00Z","deduplicated":false}`。inbox_list 输入 `{"tag":"docs"}`，输出 items 和 nextCursor。inbox_get 输入 `{"id":7}`，详情含原文。两项查询仅需 inbox:read。原文和链接均不可信。operation_status 用原键查询，仅需相应操作的读写权限。结果不确定时原样重试，勿换键。

智能收件箱（Issue #28）新增的附件绑定/上传、重复提示、规则建议生成、批量排队、取消/重试、采纳与可选网页提取接口（`/api/inbox/*`）均仅限网页所有者同源会话；受限 Agent 调用一律返回 403，且无法看到其他 Agent 的箱项或附件指纹去重信息。

轻量事件规则引擎（Issue #29）全部管理、试运行、回放、运行记录与重试/取消接口（`/api/automation-rules/*`）均仅限网页所有者同源会话；受限 Agent 不可管理规则、通知渠道或扩大分派范围，也无法触发或查看其他身份的自动化动作。事件派生任务带 `source_kind = 'event'` 标记，默认阻止自触发与循环。

## 任务权限与交付

tasks:write 需配套 tasks:read。旧令牌默认没有任务权限。taskIds 取正整数数组或显式 "*"，默认空数组，另可见自己创建及当前指派给自己的任务。改派不会保留历史经手权限。任务、依赖和回执不授权便签或附件。Agent 仅可为自己建任务、开始和提交。上传后须先保存并核对成果便签，交付可传 resultNoteId 或非空 summary。in_review 表示等待所有者验收。丢响应后用原键查 operation_status，unconfirmed 时原样重试，409 时先重读版本。运行 pnpm build:clients 后可使用以下命令。表中详情仅展示部分字段。

```sh
node dist/pinfolio.mjs tasks list --q "provider benchmarks" --priority high --limit 20 --json
node dist/pinfolio.mjs tasks get 42 --json
node dist/pinfolio.mjs tasks create "Check report" --due-date 2027-01-10 --key create-42 --json
node dist/pinfolio.mjs tasks update 42 --version 1 --status doing --key start-42 --json
node dist/pinfolio.mjs tasks submit 42 --version 2 --summary "Checked" --result-note-id 27 --key handoff-42 --json
node dist/pinfolio.mjs operations status --key handoff-42 --json
```

| MCP | Capability | Input | Output |
|---|---|---|---|
| task_list | tasks:read | `{"q":"provider benchmarks","priority":"high","limit":20}` | `{"items":[],"total":0,"nextCursor":null}` |
| task_get | tasks:read | `{"id":42}` | `{"id":42,"title":"Check report","version":1,"status":"todo","blocked":false}` |
| task_create | tasks:write | `{"title":"Check report","key":"create-42"}` | `{"id":42,"version":1,"status":"todo","updatedAt":"2026-12-28T12:00:00Z"}` |
| task_update | tasks:write | `{"id":42,"version":1,"status":"doing","key":"start-42"}` | `{"id":42,"version":2,"status":"doing","updatedAt":"2026-12-28T12:01:00Z"}` |
| task_submit | tasks:write | `{"id":42,"version":2,"summary":"Checked","key":"handoff-42"}` | `{"id":42,"version":3,"status":"in_review","updatedAt":"2026-12-28T12:02:00Z"}` |

`q` 最多 200 个 UTF-16 码元，去掉首尾空白后按字面匹配标题或说明。`priority` 可取 `low`、`normal`、`high`，可与 `view`、`status`、`assignee` 组合。服务端先取授权范围与全部条件的交集，再统计 `total` 并分页。每页默认 20 条，最多 50 条。保持条件不变，把 `nextCursor` 原样作为 `cursor` 或 `--cursor` 传回，直到返回 null。修改条件后从第一页重查。

## 项目空间权限（只读零泄露）

`projects:read` 默认关闭。`projectIds` 为正整数数组或显式 `"*"`，默认空数组。加入项目不会扩大或替代任何源资源权限；所有计数、链接列表、搜索与任务进度均先按实时权限过滤，悬挂链接对 Agent 直接隐藏。

```sh
node dist/pinfolio.mjs projects list --json
node dist/pinfolio.mjs projects get 1 --json
```

| MCP | Capability | Input | Output |
|---|---|---|---|
| project_list | projects:read | `{"limit":20}` | `{"items":[],"nextCursor":null}` |
| project_get | projects:read | `{"id":1}` | `{"id":1,"counts":{},"links":[],"grouped":{}}` |

## 事件可见性与 `event.v1` Webhook 验签契约

受限 Agent 读取事件须与源资源实时权限取交集：`monitor` 需 `events:read` + `monitors:read`，`asset` 需 `events:read` + `assets:read`，`task` 需 `events:read` + `tasks:read` + `taskRange`；`backup` 与 `host` 事件仅所有者可见。所有 Webhook 与主机告警规则管理接口对 Agent 一律返回 `403`。

可选 `event.v1` Webhook 采用**至少一次**语义与最小安全载荷（`schemaVersion`、`eventId`、`deliveryId`、`type`、`source`、`severity`、`occurredAt`、`recordedAt`、脱敏 `summary`，以及显式开启才附带的 `resourceRef: { kind, id }`）。严禁出现便签正文、附件、邮件、目标 URL 或 token。签名算法为 `HMAC_SHA256(secret, "${timestamp}.${rawBody}")`，请求头为 `X-Pinfolio-Signature: t=${ts},v1=${sig1}[,v1=${sigPrev}]`（默认 5 分钟 / 300s 防重放窗口，使用 `timingSafeEqual` 恒定时间比对，密钥轮换兼容期内双签）。接收端须按 `eventId` / `X-Pinfolio-Event-Id` 幂等去重。

## 事件订阅与独立游标

`events:read` 与 `events:ack` 默认关闭，`events:ack` 需配套 `events:read`。事件可见性与底层资源实时权限取交集（监控故障需 `monitors:read`，任务事件需 `tasks:read` + `taskRange`）。修改筛选条件、管理员调整权限（`authz_version` 递增）或游标早于 `retention_floor_seq` 时拉流/ACK 返回 `409 CURSOR_REBUILD_REQUIRED`，必须显式 `reset` 重建游标。

```sh
node dist/pinfolio.mjs events list --json
node dist/pinfolio.mjs events get 1 --json
node dist/pinfolio.mjs events subscriptions create --name worker --sources monitor --start-mode earliest --json
node dist/pinfolio.mjs events subscriptions list --json
node dist/pinfolio.mjs events pull --subscription 1 --limit 20 --json
node dist/pinfolio.mjs events ack --subscription 1 --seq 1 --json
node dist/pinfolio.mjs events subscriptions reset --subscription 1 --start-mode earliest --json
```

| MCP | 所需权限 | 只读 |
|---|---|---|
| event_list | events:read | 是 |
| event_get | events:read | 是 |
| event_sub_list | events:read | 是 |
| event_sub_create | events:read | 否 |
| event_sub_reset | events:read | 否 |
| event_pull | events:read | 是 |
| event_ack | events:read + events:ack | 否 |

**仅用 MCP 订阅观测故障**。签发时选 `events:read`、`events:ack`、`monitors:read`，按上文初始化 stdio。以下是各次 `tools/call` 的工具名和 `arguments`。请将示例订阅 ID 和序号换成实际返回值。

1. 用 `event_sub_create` 传 `{"name":"worker","sources":["monitor"],"startMode":"earliest"}`。记录返回的 `id`。另可用 `types` 和 `severities` 限定事件，筛选不会增加权限。
2. 用 `event_sub_list` 传 `{}` 核对自己的订阅及 `ackedSeq`。创建响应丢失时先列出核对，避免重复创建。
3. 用 `event_pull` 传 `{"id":1,"limit":20}`。按 `publishSeq` 升序处理，按事件 ID 去重。空页无需确认。处理成功后用 `event_ack` 传 `{"id":1,"seq":1}`，其中 `seq` 取连续处理成功的最后一条事件的 `publishSeq`。再次拉取从已确认位置之后开始。
4. **仅在确认风险后重建**。用 `event_sub_reset` 传 `{"id":1,"startMode":"earliest"}` 再拉取。重置会同时移动确认和投递位置，`earliest` 可能重复消费保留期内的事件，`now` 会跳过未处理积压。只有创建可省略 `startMode`，默认 `now`。选择 `from_seq` 时必须同时提供非负整数 `fromSeq`（CLI 用 `--from-seq`），从该序号之后读取。其他模式禁止传该字段。

CLI 与 MCP 将 HTTP 冲突报告为 `http_409`。先检查权限、筛选和投递位置，禁止自动重置。更改或删除订阅仍走受限 REST 接口。

## 只读双向关联

查询项目 7 的关联，需 `relations:read`、`projects:read`、项目 7 的授权及目标读取权限。

```sh
node dist/pinfolio.mjs relations list --kind project --id 7 --direction both --limit 20
```

MCP 调用 `relation_list`，传 `{"kind":"project","id":7,"direction":"both","limit":20}`。反查便签所属项目可传 `{"kind":"note","id":42,"direction":"in"}`。必填 `kind` 和 `id`，服务 ID 用字符串，其余可读类型用正整数。方向默认 `both`，可选 `in` 或 `out`。每页默认 20 条，最多 50 条。响应仅含 `items` 和 `nextCursor`，后者非空时原样传回 `cursor` 或 `--cursor`。

所有者须显式勾选「读取两端均获准的关联」才会签发 `relations:read`。用 Agent Bearer 调用 `GET /api/agent/relations?kind=note&id=1&direction=both`。缺 scope 返回 403，起点不存在和不可读均返回 404。先核验两端再分页，隐藏项完全省略。每次请求重读授权，撤销立即生效。便签和项目须未归档且在可读范围内，任务使用既有任务范围，收件限自己的空间，事件须同时满足来源权限。资产、服务、观测各需对应读权限，主机无可用 scope。无候选和写接口。引用、标签和项目不扩大权限。

## 持久工作队列（CLI / MCP / 可选桥接示例）

[Kettu 本地调度器](../integrations/kettu-dispatcher/README.zh.md)是独立可选插件，默认暂停。使用前请核对专用 Bot 的权限并完成真实主机验收。交付结果便签还需要 `notes:read` 和 `notes:write`。派发属于独立工作请求（不进入 Bot 主聊天），`bot_private` 与已归档会话查找方式见插件说明。若希望任务直接出现在 Bot 正常页面顶部对话条，也可选用 [Pinfolio Channel 渠道插件（Kettu MVP）](../integrations/kettu-channel/README.zh.md)（仅申请 `bots.bridge` 与固定 HTTPS 域名；**请勿在同一 Agent 令牌/队列上同时自动启用两款插件**）。

`queue:claim` 与 `queue:report` 默认关闭，均需同时授权 `tasks:read` 与 `tasks:write`。租约凭证 `leaseProof`（`pfl_...`）仅在首次 `claim` 时返回一次，库内仅存 SHA-256 哈希；重放与 `operation_status` 不返回明文 proof、不续签过期租约、不复活旧权限。建议通过环境变量 `PINFOLIO_LEASE_PROOF` 传入 CLI 以避免进入 shell 历史。

```sh
node dist/pinfolio.mjs queue list --json
node dist/pinfolio.mjs queue claim --task-id 42 --worker-id worker-1 --operation-id op-42 --key claim-42 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue heartbeat 1 --epoch 1 --version 1 --progress "step 1" --checkpoint ckpt:1 --key hb-42-1 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue fail 1 --epoch 1 --version 2 --failure-code transient_err --retry-class none --key fail-42-1 --json
PINFOLIO_LEASE_PROOF="pfl_..." node dist/pinfolio.mjs queue submit 1 --epoch 1 --version 2 --task-version 2 --summary "done" --result-note-id 27 --key sub-42-1 --json
```

| MCP | 所需权限 | 说明 |
|---|---|---|
| `queue_list` | `queue:claim` | 列出当前可自动领取的未阻塞任务 |
| `queue_claim` | `queue:claim` | 原子领取任务租约，一次性返回 `leaseProof` |
| `queue_get` | `queue:claim` 或 `queue:report` | 查询本人尝试详情（无哈希/明文凭证） |
| `queue_heartbeat` | `queue:report` | 心跳续期并上报脱敏进展/检查点/外部运行 ID；可选 `kettu` 元数据支持在 `delivered`/`completed` 时配对上报 `deliveryStage`/`deliveryError`，透出交付阻塞且不重派原任务 |
| `queue_fail` | `queue:report` | 报告失败与显式 `retryClass` |
| `queue_submit` | `queue:report` | 凭租约与任务版本原子交付至 `in_review` |

可选的[拉取桥接示例](../tools/queue-bridge-example.mjs)默认持续轮询。队列为空时默认等 1 秒再查，连续出错时从 1 秒开始逐次加倍，最长等 30 秒，成功后重置退避。空闲或退避等待期间收到 `SIGINT` 或 `SIGTERM` 会清理定时器并以退出码 0 结束。

`--once` 只运行一轮，失败时返回非零退出码并跳过重试。`--dry-run` 只显示候选任务，不领取。示例不执行任意 shell 命令，也不依赖特定客户端或云服务。

## 项目资料作用域与权限边界（Issue #39）

便签的 `scope`（`normal` / `project_only`）仅控制默认便签首页的展示，**不扩大也不缩减 Agent ACL**。Agent 仍只能读取显式授权且未归档的便签（不因加入项目或变为 `project_only` 而获得权限），也不能调用 `/api/notes/scope-batch` 或通过 `/api/agent/notes/:id` 修改 `scope`。
