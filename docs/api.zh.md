# HTTP API 契约

[总控台](README.md) · [路由装配](../server/app.ts) · [鉴权判断](../server/auth/middleware.ts) · [客户端](../web/lib/api.ts)

路径相对 `/api`。普通接口使用 `pb_session` 会话 Cookie 或 `Authorization: Bearer <token>`。改密、管理令牌与会话还会调用 `currentSession` 校验 Cookie，仅 Bearer 不够。仅健康、鉴权状态、初始化和登录四个方法与路径组合公开。另有 Push 前缀豁免会话，由处理器定位上报目标。没有授权通常返回 401。写请求使用 JSON，带正文的会话请求类型不符可能先返回 415。附件上传、下载和 Push 见各行例外。

在已登录的同源浏览器中，根路径部署可以这样检查引导数据。

```js
const response = await fetch('/api/bootstrap')
if (!response.ok) throw new Error(String(response.status))
console.log(await response.json())
```

## [鉴权](../server/auth/routes.ts) 和 [公共数据](../server/routes/meta.ts)

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/health` | 公开，返回 `{ok,id,isolated,testMode}`，id 标识实例，后两项供测试 runner 校验隔离实例 |
| GET | `/ready` | 公开只读就绪探针（PG17 运行时），校验非停机中、PG `ping()` 与 schema 迁移状态；就绪返回 `200`，停机排空/数据库不可用/迁移未就绪返回 `503` |
| GET | `/auth/state` | 公开，返回 `{setupRequired,authed,demo}`，authed 检查会话 |
| POST | `/auth/setup` | 公开，首次设置 password，至少 8 位 |
| POST | `/auth/login` | 公开，密码登录，设置会话 |
| POST | `/auth/logout` | 退出，允许无正文 |
| POST | `/auth/password` | 传 current 和 next，验证当前口令后更新并撤销其他会话 |
| GET/POST | `/auth/tokens` | 列表或签发脚本令牌，签发时保存明文 |
| DELETE | `/auth/tokens/:id` | 撤销令牌 |
| GET | `/auth/sessions` | 会话列表 |
| DELETE | `/auth/sessions/:id` | 撤销指定会话 |
| POST | `/auth/sessions/revoke-others` | 撤销其他会话 |
| GET | `/bootstrap` | tags 和 fields |
| GET | `/search` | 兼容接口，按 q 返回 notes 和 assets，契约不变 |
| POST | `/search/query` | 所有者会话[跨模块分组搜索](#跨模块分组搜索)，只读 |
| GET | `/stats` | 便签、资产与到期统计 |
| GET | `/export` | 导出便签、资产、标签和字段 JSON，完整恢复用 [备份](backup-restore.zh.md) |
| POST | `/seed` | 空库写示例数据，仅用于独立演示或测试实例 |

## [便签](../server/routes/notes.ts)、[资产](../server/routes/assets.ts)、[附件](../server/routes/attachments.ts)、[标签](../server/routes/tags.ts) 和 [字段](../server/routes/fields.ts)

请求体、默认值和批量录入规则见 [录入手册](adding-assets.md)。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET/POST | `/notes` | 按 q、tag、pinned、archived、done、scope（`normal` / `project_only` / `all`）、assetId、projectId（正整数项目 ID，非法值返回空页）筛选；未归档默认 `scope=normal`，归档与 `archived=all` 默认 `scope=all`。支持 limit（1–500，默认 500）/ offset（默认 0）分页并稳定按 `id DESC` 兜底排序；响应保持数组结构并附带 `scope` 与只读 `projects` 列表，附带 `X-Total-Count` 与 `X-Has-More` 响应头。新建便签不能直接设为 `project_only`（需先关联活跃项目） |
| POST | `/notes/scope-batch` | 仅所有者可用。批量切换 `scope`（`normal` / `project_only`），请求体 `{scope, items: [{id, version?}]}`（1–100 项，禁止重复 ID）；逐项校验版本（409 含 `currentVersion`）、归档状态（已归档禁设为 `project_only`）与活跃项目关联（至少 1 个未归档项目才可隐藏），返回逐项 `{id, ok, ...}` 与汇总 |
| GET/PATCH/DELETE | `/notes/:id` | 详情、部分更新（含可选 `scope` 切换与 `version` 乐观锁保护）。把待验收任务的成果便签归档（`archived: true`）需同时传 `archiveConfirmed: true`，否则 409 `result_note_in_review` 且不改状态；归档保留原任务关联。携带 `version` 或 `confirm` 任一参数的删除会走严格校验（`version` 缺失/为空/非法 400 `invalid_version`、缺失确认 400 `confirm_required`、未归档 409 `note_not_archived`、版本不符 409 `conflict`）；完全不带 `version` 且不带 `confirm` 的既有所有者调用保持原删除语义 |
| GET/POST | `/assets` | 按 q、kind、status、tag 筛选，支持 limit（1–500，默认 500）/ offset（默认 0）分页并稳定按 `id DESC` 兜底排序；响应保持数组结构，附带 `X-Total-Count` 与 `X-Has-More` 响应头 |
| GET | `/renewals` | bucket 可为 all（默认，含待修）、next30（未来 0–30 天，不含逾期与待修）、overdue、week、month、invalid。limit 默认 50，offset 默认 0。返回 today、全局 counts 与 next30、当前筛选跨页 subtotals / missingPrice / pending / total、按到期日和 id 排序的 items（含 remind、shownAt、snoozeUntil）。读取不标记 |
| GET | `/assets/:id/renewals` | 流水数组，按 paidAt、id 降序 |
| PUT | `/assets/:id/reminder` | 可带 expectedDue 防止过期操作。shown=true 原子领取展示资格，返回 shown 布尔值。snoozeUntil 传未来日期延后，传 null 清除并重新允许提醒 |
| POST | `/assets/:id/renewals` | expectedDue、晚于原日期的 newDue、唯一 requestId。可带非负整数 amountMinor（需三位大写 currency）、paidAt（默认上海今天）、noteContent。日期 YYYY-MM-DD。成功 200 返回流水含 noteId，同键同参重试复用，异参或旧日期失配 409，校验错误 400，关联写入失败全部回滚 |
| GET/PATCH/DELETE | `/assets/:id` | 详情含 linkedNotes（按 `created_at DESC, id DESC` 排序，最多 100 条），部分更新或删除 |
| GET/POST | `/tags` | 列表或按 name 和可选 color 新建 |
| GET | `/tags/note-counts` | 仅所有者只读统计。`scope=normal\|project_only\|all`、可选 `archived=1`，返回 `{scope, archived, counts}`（key 为标签 ID 字符串，缺失视为 0）。用于便签页在当前范围显示「本范围 / 全局」匹配数，不修改标签 |
| PATCH/DELETE | `/tags/:id` | 更新名称或颜色、删除 |
| GET/POST | `/fields` | 列表或新建字段定义 |
| PATCH/DELETE | `/fields/:id` | 修改或删除定义 |
| POST | `/attachments` | 原始二进制，必须带 `x-pinfolio-upload: 1`。可传 name、noteId 查询参数。201 返回 id、url、kind、mime、bytes、name。超单文件限制 413，超总配额 507 |
| GET | `/attachments/:id` | 取文件，按类型内联或下载，支持 Range |

## [观测与推送](../server/monitor/routes.ts)、[出站](../server/routes/outbound.ts) 和 [映射](../server/routes/tunnel.ts)

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/monitors` | 列表。每项带只读 `pushWatch`，详情同样返回 |
| POST | `/monitors` | 登录后独立创建 HTTP、端口或 Push，201 返回 `{ok,monitor,pushToken?}` |
| POST | `/monitors/preview` | 登录后仅试测 HTTP 或端口，返回 `{ok,status,ping,msg,outbound}`，不写观测项或心跳 |
| PUT | `/monitors/:id/watch` | Push 专用。传 `{enabled,graceS?}`，开启或重新保存从当前时刻计时，关闭删除监视行。其他类型返回 400 |
| POST | `/monitors/:id/rotate-token` | 同 push-token，旧令牌立即失效，新明文仅本次在 `token` 返回 |
| GET | `/monitors/meta` | 兼容元数据，其中 url 为固定值，不用于发现实际监听地址 |
| GET/PATCH/DELETE | `/monitors/:id` | 详情、编辑（含 `retryInterval` 1–3600s 与 `showMsg` 持久化生效）、删除。删除传 confirm 查询参数，值为观测项名称 |
| POST | `/monitors/:id/pause` | 暂停 |
| POST | `/monitors/:id/resume` | 恢复 |
| POST | `/monitors/:id/check` | 执行立即检查配方 |
| POST | `/monitors/:id/beat` | 同 check 处理器 |
| POST | `/monitors/:id/push-token` | 为 Push 监控项轮换并仅在响应中返回一次新明文上报令牌，库内只存 `sha256:` 哈希 |
| GET/POST | `/push/:token` | 无需会话，按上报标识查找（拒绝 `sha256:` 前缀字符串，避免把哈希当令牌），接收 status、msg、ping，JSON 已给字段优先于查询参数 |
| GET/POST | `/outbound` | 读取脱敏设置或写入全局直连、代理配置 |
| POST | `/outbound/recheck` | 刷新调度，返回 queued，要求 JSON 类型 |
| GET/POST | `/tunnel` | 读取状态，或设置 publicUrl 并探活 |
| POST | `/tunnel/check` | 立即探活 |

独立创建和试测使用 JSON。传 `type`（`http`、`port`、`push`）、`name`（1–120 字，试测可省略）、可选 `group`（最长 120 字）和 `interval`（20–86400 秒，默认 60）。HTTP 传无登录凭据的 `url`，端口传 `hostname` 和 `port`（1–65535）。主动项支持 `retryInterval`（1–3600 秒，默认 5）、`outboundMode`（默认 follow，可选 direct、proxy）。代理来自设置。同名创建（含并发请求）返回 409。HTTP 试测和常规探测都只访问第一跳，3xx 按异常返回。目标或代理违反[地址策略](deploy.zh.md#探针目标白名单)时，试测返回 `outbound.result=blocked`，常规心跳记录对应出口结果。试测含排队最长 8 秒，每进程每滚动 60 秒最多 10 次，超额 429 并带 Retry-After。出站读取失败或协议不支持时阻断探测。

Push 默认 `watchEnabled: true`，`graceS` 为 0–86400 秒整数，默认 60。创建和轮换响应禁止缓存。列表与详情的 `pushWatch` 含 enabled、graceS、state、armedAt、lastReceivedAt、nextDeadlineAt、missingSince、notifiedAt。先判断 enabled，关闭时无截止时间。启用后 state 可为 waiting_first、ok、missing、paused。暂停清除本轮状态，恢复重新计时。UP 和 DOWN 都刷新截止时间并清除断报。断报在 summary.down 中只计一次，保留最后实报状态。notifiedAt 记录本轮首次标记断报的时间，与站外投递状态无关。请让反代对 Push 路径关闭访问日志或遮盖令牌。

## 故障记录与复盘

[路由](../server/contexts/monitoring/interfaces/http/incidents-route.ts) 只对当前单用户实例的已认证会话或 API 令牌开放。Push 令牌无权读取或写入故障记录。所有成功请求返回 200。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/incidents` | 返回 `{items,nextCursor}`。可传 state（默认 all，可选 open、closed）、monitorId、limit（默认 30，上限 100）、cursor。按 id 降序，下页只取严格小于 cursor 的记录，末页 nextCursor 为 null。切换筛选应移除游标 |
| GET | `/incidents/:id` | 返回列表字段、timeline（首次 opened、多次时的 last、结束原因及时间）和 note（null 或含 id、content 的当前便签） |
| POST | `/incidents/:id/note` | 仅收 JSON `{"content":"复盘摘要"}`，1–4000 字符。返回 `{noteId}`。故障编号即幂等键，已有回链时返回原编号，重复确认不会覆盖便签。删除便签解除关联后可重新创建 |

列表项含 id、monitorId、kind（down 或 missing）、state、openedAt、lastAt、occurrences、endedAt、endReason 和 noteId。结束原因见[事件语义](architecture.md#故障生命周期)。查询 `GET /api/incidents?state=open&limit=20` 后，下一次保留原筛选并附加上一页返回的 nextCursor 值。列表和时间线不提供探测消息、目标 URL 或令牌。

编号和游标必须是无前导零的十进制正安全整数。参数或 JSON 错误返回 400，未认证 401，记录不存在 404，非 JSON 写入 415。正文在校验和保存前做 NFKC 规范化、去不可见字符和首尾空白，保留换行。与本项留存的心跳消息比对时，双方再折叠空白并转为小写。额外字段、原始消息标记、网址（含裸域名及主机路径）、疑似标签、常见密钥和令牌模式，以及匹配整条消息或特征片段的草稿返回 400 和 `unsafe_draft`。错误不回显正文。便签写入或关联发生内部错误返回 500，事务回滚。

## [邮件](../server/mail/routes.ts)

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET/POST | `/mail/accounts` | 列表、新增 |
| PUT/DELETE | `/mail/accounts/:id` | 修改、删除 |
| POST | `/mail/accounts/test` | 测试连接 |
| GET | `/mail/folders` | 文件夹列表 |
| GET | `/mail/messages` | account、folder、limit、offset 分页。首次同步可先返回部分结果，fresh=1 主动同步。查看 syncing、progress、errors、partial 和 hasMore |
| GET | `/mail/message` | 读取正文 |
| GET | `/mail/attachment` | 按需下载邮件附件 |
| POST/DELETE | `/mail/local-read` | 写入或清除本地已读 |
| GET | `/mail/status` | marked、accounts、syncing、states |

## [主机](../server/metrics/routes.ts) 和 [服务](../server/services/routes.ts)

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET/POST | `/hosts` | 获取指标或登记主机。未配指标基址时 GET 返回 500 和空 hosts，POST 可同时申请观测模板 |
| POST | `/hosts/refresh` | 立即拉取，要求 JSON 类型 |
| GET | `/hosts/:id/onboard` | 生成接入指令，响应可能含采集凭据 |
| PATCH/DELETE | `/hosts/:id` | 更新、删除，删除时用 confirm 确认 id |
| GET | `/services` | 返回 servers、services、deploys、monitors 和 file |
| GET | `/services/export` | 导出 JSON 格式服务台账 |
| POST | `/services/import` | 导入 JSON 格式服务台账，返回 `{ payload, diagnostics }`（可选查询参数 `expectedVersion`） |
| GET | `/services/impact` | 登录后只读查询服务影响，参数和告警见下文 |
| POST | `/services/servers` | 登记服务器（写操作均支持可选 `expectedVersion` 乐观锁，冲突返回 409） |
| PATCH/DELETE | `/services/servers/:id` | 修改或删除服务器 |
| POST | `/services/catalog` | 新建服务 |
| PATCH/DELETE | `/services/catalog/:id` | 修改或删除服务 |
| POST | `/services/deploys` | 新建部署关系 |
| PATCH/DELETE | `/services/deploys/:key` | 关系键为 `server:service`。三类删除均用 confirm 确认对应 id 或 key |

### 服务影响查询

`GET /api/services/impact?kind=host&id=node-a`。kind 取 host、service、monitor、asset，id 为对应字符串标识（观测和资产仅接受无前导零的十进制正安全整数）。非法类型、空白 id 或不规范数字 ID 返回 400。正常查询返回 200，未命中时仍返回 200、`target: null` 和 `target_not_found`，保留诊断，deployments、alternatives 和 assets 均为空数组。

- `asOf` 是读取缓存的 ISO 时间，非采样时间。返回 query、target、summary、deployments、alternatives、assets、unresolved、warnings。主机按指标缓存或台账服务器 ID 查找。部署按 server:service 去重，保留第一项。观测查询匹配部署 monitor 数组、服务器或主机 monitors，以及台账行的 monitorId。资产匹配台账行的 assetId、资产 custom.hostId 或名称与服务器 ID（忽略大小写），也可按 `custom.monitorIds` 与关联观测有交集的资产反查。台账引用按解析器规则转换，空串、非正数及非安全整数均忽略，只有有效数字找不到对应实体才报 unknown_asset 或 unknown_monitor。
- `summary` 中 affectedServices、singleReplicaCount 按服务去重，affectedDeployments、unknownStatusCount 按部署计数，unresolvedCount 为全台账诊断数。部署仅凭自身绑定的观测判定。部署路径缺失、主机暂停、未缓存、样本超过 180 秒或来自未来，未绑定、任一观测暂停、缺心跳或状态不确定，均为 unknown。其余有失败为 down，全成功为 healthy。查询不会触发探测或刷新。
- singleReplica 表示只有一条部署。任一受影响部署缺少异机健康信号（noHealthyAlternative）即计入单副本风险。alternatives 仅列同服务其他主机的信号，`signalOnly: true`，不保证自动切换。服务查询在各部署间互查，其他查询排除同时受影响的部署。
- 台账缺失或空文件报 services_file_missing，不可读或 JSON 损坏报 services_file_invalid。缺段、超限、重复键、字段缺失、未知引用等报 ledger_incomplete，unresolved 提供 code、从零开始的 location 和可选 ref。带告警时不能据空结果断定无影响。

## 备份

[SQLite 路由](../server/contexts/backup/interfaces/http/backup-route.ts)与 [PG17 路由](../server/bootstrap/pg-container.ts)共用[状态字段](../shared/backup.ts)。以下路径相对 `/api`。

- `backend` 为 `sqlite` 或 `postgresql`。`capabilities.remote` 表示是否支持远程副本，`remote.enabled` 表示是否已配置。仅 SQLite 主库支持下表的 `/backup/remote` 系列。PG17 请求远端接口或传 `only: "remote"` 返回 501，不写本机包。
- `schedule.enabled/hour/timeZone` 是计划开关、服务进程本地小时和时区。`local.enabled` 是本机写包开关。`retention.keep` 是有效份数（无有效上限时为 `null`），`retention.onLocalSuccess` 表示是否在成功写包后尝试清理。计数范围见[保留规则](backup-restore.zh.md#本机归档保留)。
- `local.state` 是最新本机终态，`local.lastSuccess` 和 `local.lastFailure` 分别是最近成功和失败记录，没有记录时为 `null`。记录含 `ok`、开始时间 `at`、成功详情 `detail` 或失败摘要 `error`。新记录含 `runKey`，成功时另含 `archiveName`。PG17 从 `backup_runs` 按开始时间、ID 倒序读取。SQLite 仍按目的地保存状态，旧记录可能缺少文件名或运行标识。失败事件 `backup.failed` 的 `resourceId` 对应 `runKey`，同时运行两个目的地时任一失败即产生失败事件。
- `local.files` 和 `local.count` 来自当前目录。读取失败时 `local.listError=true`、`files=[]`、`count=null`，保留历史结果。历史成功不保证文件仍在或能恢复。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/backup` | 汇总状态 |
| GET | `/backup/local` | 本地清单 |
| GET | `/backup/local/:name/manifest` | 归档清单。PG17 读取边车，SQLite 可回退读取包内清单。清单不能替代恢复演练 |
| GET | `/backup/local/:name/download` | 下载文件 |
| DELETE | `/backup/local/:name` | 删除本地包 |
| POST | `/backup/run` | 可传 `only` 为 `local` 或 `remote`。指定禁用的本机目标或无可用目的地返回 409。检查 `ok`、`report`，SQLite 另有 `status`。PG17 写包失败返回 500 和 `error`，成功和失败后均可重新 GET 汇总 |
| GET | `/backup/remote` | 远端清单 |
| POST | `/backup/remote/test` | 测试数据库连接 |
| POST/DELETE | `/backup/remote/config` | 保存或解除远端配置 |
| DELETE | `/backup/remote/:id` | 删除远端记录 |
| POST | `/backup/remote/:id/download` | 将远端包取回本地 |

## [系统状态](../server/shared/interfaces/system-route.ts)

受鉴权保护的只读运维接口（未登录返回 401，绝不输出数据库密码、Token、SSH 私钥或邮件口令）。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/system/status` | 返回构建身份（`version`、`commit`、`schemaVersion`、`database`、`buildTime`、`nodeVersion`、`uptimeSec`）、非敏感 `storage` 能力（`engine`、仅 SQLite 为 `'data/pinboard.db'` 的 `localFile`、`jsonExportScope`、`backupMethods`）、`instanceId`、连接池统计（PG17 为 `{totalCount,idleCount,waitingCount}`，SQLite 为 `null`）、最近备份摘要、任务汇总与告警数组 |
| GET | `/system/jobs` | 返回 `Scheduler` 实时快照与 `background_jobs` 持久化记录的合并视图（状态、最近运行/成功时间、耗时、连续失败次数与脱敏错误） |

## 跨模块分组搜索

`POST /api/search/query` 只接受非演示环境的所有者 Cookie 会话，拒绝 Bearer 和 Agent 令牌。发送 `application/json`，请求体上限 32 KiB。首屏示例为 `{"q":"东京","limit":5}`。响应为 `{ groups: [{ scope, items, nextCursor }] }`，顺序同请求，禁止缓存。每项返回 `kind` 和经脱敏、合并空白、截取至 96 个字符的 `label`，定位键见下表。

| scope | 匹配字段 | kind 与定位键，组内降序 |
| --- | --- | --- |
| notes | 未归档便签的 content | note · id |
| assets | name、vendor、location、serial | asset · id |
| services | id、name、summary | service · 字符串 id |
| monitoring | 观测项名称、组名，故障按观测项名称、故障类型或故障编号匹配 | 先 monitor · id，再 incident · id，故障另带 monitorId |
| tasks | 任务标题、说明 | task · id，含 status，有项目时附 project（id、name） |
| inbox | 收件项标题、内容 | inbox · id，含 status |
| projects | 项目名称、描述，含归档 | project · id，含 archived |
| mail | 仅启用账号已同步的 subject、from_name、from_addr、snippet | mail · accountId、folder、uid 依次降序，仅以主题作标题 |

- 必填字符串 `q` 最多 200 个 UTF-16 代码单元，拒绝 NUL 和孤立代理项。去除首尾空白后为空时各组返回空列表，不查询数据。按字面量子串匹配，ASCII 字母忽略大小写，中文及 `%`、`_`、`!`、反斜杠按原字符匹配。
- `123` 或 `#123` 在所选组内优先返回同号资源（`exactId: true`），随后按原词匹配文字，已命中的对象不重复。编号为不带前导零的正安全整数。用 `note:123`、`task:123`、`project:123` 等表中非邮件 kind 限定类型时只查该编号。服务按字符串 ID 完整比对，邮件仅按原词检索。精确项计入每组上限，命令面板将它们合并展示在顶部。
- `scopes` 默认为表中前七组。指定时须为非空、不重复的合法组名数组。只有显式包含 `mail` 才查本地邮件。搜索不访问 IMAP、邮件正文、密码、自定义字段或原始日志，不改本地或远端已读状态。
- `limit` 为每组 1–50 的整数，默认 5。`nextCursor` 为 null 表示本组结束。续页时保持查询词不变，只传该组，例如 `{"q":"东京","scopes":["mail"],"cursor":"<该组上次返回的 nextCursor>"}`。游标不透明，排序键按字节比较文本，翻页不冻结数据快照。
- 非法 JSON、未知字段、类型或范围错误、游标与查询或组不匹配返回 400。未登录返回 401，超出体积限制返回 413，媒体类型不符返回 415。见[类型定义](../shared/search.ts)。

## 通知渠道

前缀 `/api`。单用户实例的登录会话或 API 令牌可管理本实例全部渠道，Push 令牌无此权限。写入用 application/json，最大 32 KiB。成功返回 200，未认证 401，参数或目标无效 400，渠道不存在、类型不符或停用时试发返回 404，超限 413。响应不包含目标和凭据。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/notifications` | 返回渠道数组，每项为 id 和下述配置字段，不含 target |
| POST | `/notifications` | 新建并返回渠道，必须提供 target |
| PUT | `/notifications/:id` | 全量更新并返回渠道。类型固定，省略 target 保留原目标 |
| PATCH | `/notifications/:id` | 仅接受布尔字段 enabled，返回渠道 |
| DELETE | `/notifications/:id` | 删除渠道及所属记录，返回 true |
| POST | `/notifications/:id/test` | 请求体为 `{}`，在已启用渠道排入一条 test，返回投递记录 |
| GET | `/notifications/deliveries` | 返回 `{items,nextCursor}`，按 id 倒序，limit 默认 20、上限 100。下一页传 cursor，仅取更小的 id，末页 nextCursor 为 null |

渠道字段包括 kind（webhook 或 email）、enabled（布尔）、events（down、recovered、missing、reported 的非空无重复数组）、gap（同渠道最短间隔 0–86400 秒）、timeout（每次 1–30 秒）、retries（首次失败后重试 0–5 次）。数字均为整数。Webhook 的 target 仅含 url（HTTP 或 HTTPS，最长 4096 字符，禁止用户信息与片段）。邮件 target 必须同时提供 host、user、password、from、to，每项 1–512 字符，收发各一个地址。Webhook 直连公网，内网仅允许实例环境变量 `PINFOLIO_PROBE_ALLOWLIST` 显式授权的目标，不能从 API 设置。邮件仅直连公网 IPv4，使用 TLS 465。

投递记录含 id、channelId、event、monitorId（测试为 null）、attempts、status（pending、sending、sent、failed）、started（最近开始时间或 null）、due（重试或租约截止时间，无则为 0）和 lastError（null、timeout 或 delivery_failed）。时间为 Unix 毫秒。Webhook POST JSON 与邮件正文只有 event、monitorId、key。Webhook 同时发送 `Idempotency-Key`，接收方应按来源实例和 key 去重。只认 2xx，拒绝跟随重定向。

## Agent 接口

[签发、CLI、MCP 与权限说明](agent.zh.md) · [服务端路由](../server/contexts/identity/interfaces/http/agent-route.ts)

| 方法 | 路径 | 所需权限与契约 |
| --- | --- | --- |
| GET/POST | `/auth/agents` | 管理会话。GET 分页（传 `includeMeta=1` 可附带脱敏的 `meta.{notes,projects,tasks}` 资源摘要，含便签 `scope`/归档状态/所属项目，省略时保持旧响应），POST 传 name（1–80 字符）、可选 description（≤500）、可选 scopes、可选 noteIds/projectIds/taskIds（默认空白名单，上限 200 或显式 `"*"`，详见接入指南）、未来的 expiresAt（带时区 ISO 时间），201 一次返回 id、token |
| PATCH | `/auth/agents/:id` | 管理会话。更新 `scopes`、`noteIds`、`taskIds`、`projectIds` 中至少一项 |
| POST | `/auth/agents/:id/revoke` | 管理会话。传 `{}`，重复撤销保留首次时间 |
| GET | `/auth/agents/audit` | 管理会话。分页，可按 agentId 过滤 |
| GET | `/agent/capabilities` | 有效 Agent Bearer 返回 scopes、noteIds |
| POST | `/agent/search` | notes:read，JSON 传 q、limit、cursor，搜索授权范围内未归档正文，省略 q 即列表 |
| GET | `/agent/notes` | notes:read，查询参数与 POST 搜索一致 |
| GET | `/agent/notes/:id` | notes:read，返回授权便签及当前附件清单，含 id、name、mime、kind、bytes、sha256 和正文引用 url |
| GET | `/agent/attachments/:id` | notes:read，必传查询参数 noteId，检查该便签授权和当前关联。支持 Range，返回 200 或 206 二进制 |
| POST | `/agent/notes` | 便签读写，传 content，201 新增 |
| POST | `/agent/attachments` | 便签读写，传查询参数 name、X-Pinfolio-Upload: 1、Idempotency-Key 和非空二进制正文，201 返回暂存文件元数据。单文件 ≤8 MiB，不接受 noteId |
| GET | `/agent/operation` | 按原操作要求便签或收件箱读写，传原始 Idempotency-Key 请求头。200 返回 state=committed、action 和回执字段，或 state=unconfirmed（待确认） |
| PATCH | `/agent/notes/:id` | 便签读写，传 content、version，200 替换 |
| GET | `/agent/assets/expiring` | assets:read，上海日期今天至 days 天后，含两端，默认 30，范围 1–3650 |
| GET | `/agent/monitors/status` | monitors:read，安全状态摘要，考虑暂停与 Push 断报 |
| GET | `/agent/services` | services:read，服务摘要，不返回部署信息 |

仅接受相应身份。机器调用传 `Authorization: Bearer pfa_…`。不接受 Cookie 或旧 pb_ 令牌代替。管理操作只接受会话。除二进制上传外，请求正文为 JSON 对象，上限 128 KiB。除收件箱外列表按稳定 ID 降序，limit 默认 20、范围 1–50，返回 `{items,nextCursor}`，下一页原样传回 cursor，null 表示结束。查询参数 q 最长 200 字符，为名称子串，便签按正文搜索。搜索参数放请求体，GET 过滤放查询串。ID 为正整数，服务使用字符串。资源 updatedAt 为 ISO 时间，SQLite 服务为 null。身份和审计时间为 Unix 毫秒。

便签读写须同时具备 notes:read 和 notes:write。签发时 noteIds 仅接受至多 200 个现存未归档便签 ID，或显式 `"*"`。还允许访问本身份创建且未归档的便签。资产、服务和观测名称均在脱敏截断后匹配。

上传和写便签要求 `Idempotency-Key`（1–128 个英数字、点、下划线、冒号或短横线）。content 去首尾空白后 1–16000 字符，可在正文引用本人暂存且未绑定的附件，每次最多新增 32 个。保留已有附件引用，不能修改归档、超长或脱敏的便签。附件 url 仅用于 Markdown，下载须走上表带 noteId 的接口。便签写入返回 `{id,version,updatedAt}`。同身份同键同操作及内容重放原回执，同键不同输入或旧版本返回 409。普通便签 API 也返回 version，PATCH 可选带 version，旧客户端省略时仍按原行为执行。

响应禁缓存，含 X-Request-Id。错误为 `{error,code,message,requestId}`，error 等于 message。400 参数、401 无效或失效、403 越权、404 目标不可用、409 冲突、413 超限、415 非 JSON、416 无效字节范围、429 上传繁忙、500 内部失败。审计只记录已识别身份，列表请求无单一资源 ID。

## 信息收件箱

以下路径相对 `/api`。网页端仅限所有者同源 Cookie 会话，拒绝 Bearer 和演示身份。机器端只接受受限令牌。未授权 401，缺权限 403，箱项不存在或不可见 404，输入无效 400，状态、版本或键冲突 409。错误沿用 `{error,code,message,requestId}`，error 等于 message。

| 方法 | 路径 | 参数与结果 |
|---|---|---|
| GET | `/inbox` | 所有空间。status 默认 pending，可选 converted、dismissed、all。可按 sourceType、tag、space（owner 或 agent:数字）、q、cursor、limit 筛选 |
| GET | `/inbox/:id` | 含完整 content、创建者快照、来源、状态时间、version、originItemId、targetKind 和 targetId；已转换项（仅限所有者）另含 `targetProjects`（`[{id,name,archived}]`），目标为便签时含 `targetScope`（`normal`/`project_only`），目标为任务时含 `targetTask`（`{id,status,assigneeKind,assigneeId,assigneeName,queueEnabled,queueState,dueDate,dueAt}`） |
| POST | `/inbox` | 录入。仅此入口接受 allowDuplicate=true 和可选 originItemId，原箱项必须是所有者空间的同指纹记录 |
| PATCH | `/inbox/:id` | 必传 version。可改 title、tags、priority，或将 status 从 pending 改为 dismissed，反向恢复用 pending。已转换项不可改 |
| POST | `/inbox/:id/convert` | 待整理项传 version，targetKind 默认 note，可选 task。可改 content；便签可带 tags、`projects`（`[{id,version}]`，可多选共享同一篇便签不复制）与可选 `scope`（默认 `normal`，`project_only` 要求至少一个活跃项目）；任务可改 title、priority 并最多归属一个活跃项目（`projects` 长度 ≤ 1）。任务转换另支持同事务初始派发与截止设置（Issue #53）：可选 `assigneeKind`（默认 `owner`，可选 `agent`）、`assigneeId`、互斥的 `dueDate`（`YYYY-MM-DD`）/ `dueAt`（ISO 时刻）、`queueEnabled`（默认 `false`，仅 `agent` 可开启）、`queuePolicy`（`manual_only`/`safe_readonly`/`idempotent`）、`queueMaxAttempts`（1–20）、`queueLeaseTtlS`（30–86400）及 `queueAutoRetry`（`manual_only` 禁止开启）；便签转换拒绝传入上述派发字段。事务内加锁校验 Agent 存在性、有效性与权限（不存在 404 `assignee_unavailable`、撤销或过期 409 `assignee_unavailable`、缺 `tasks:read` 403 `assignee_forbidden`、开启 `queueEnabled` 但缺 `tasks:write`/`queue:claim` 403 `assignee_queue_forbidden`），并按项目 ID 升序加锁核验存在性、活跃状态与版本（缺失 404 `project_unavailable`、已归档 409 `project_archived`、版本不匹配 409 `project_conflict`），绝不静默降级为无归属或未派发记录。200 返回 id、version、updatedAt、noteId 或 taskId；携带 projects/scope 时回显 `projectIds` 与 `scope`，任务携带派发/截止字段时回显 `assigneeKind`、`assigneeId`、`assigneeName`、`queueEnabled`、`queueState`；幂等重放时若原关联项目已被解除，返回 409 `target_unlinked` 并附带 `resourceId` |
| GET | `/agent/inbox` | inbox:read，仅本身份，参数同网页列表，禁止 space |
| GET | `/agent/inbox/:id` | inbox:read，本身份箱项，省略目标便签引用 |
| POST | `/agent/inbox` | inbox:read 和 inbox:write，必传 Idempotency-Key，禁止另存或指定身份 |

录入 JSON 例 `{"content":"摘录","sourceUrl":"https://example.org/a?b=1#part","priority":"high","tags":["docs"]}`。content 最多 16000 字符，sourceUrl 为 HTTP(S) 链接，最多 4096 字符，至少提供一项。单独粘贴链接会自动识别。title 最多 200 字符，省略时取主机名或首行。sourceType 可选 web、link、text、agent、api，priority 可选 low、normal（默认）、high。tags 最多 30 项，每项最多 64 字符，沿用便签标签字符规则。列表按 capturedAt、id 倒序，q 匹配标题、正文和链接，limit 默认 20、最大 50，返回 `{items,nextCursor}`。

录入 201 返回 `{id,version,updatedAt,deduplicated}`，按 id 回读当前详情。网页写可带 Idempotency-Key。相同身份和键重试同操作及输入，返回首次成功回执。异键同空间命中返回原 ID 和 deduplicated=true，保留分类与状态。转换后只回链，目标被删也不自动重建。

### 智能收件箱附件与整理建议（Issue #28，SQLite v22 / PG 0012）

以下扩展接口均仅限所有者同源 Cookie 会话（拒绝 Bearer 与演示身份），状态独立于 `inbox_items.status`（`pending`/`converted`/`dismissed`）。受限 Agent 仅保留原有投递与读取自己箱项的能力，访问下列路径返回 403。

| 方法 | 路径 | 参数与结果 |
|---|---|---|
| GET | `/inbox/:id/attachments` | 列出该箱项关联的附件（含 `state`: `staging`/`committed`、`extractStatus`、`extractedPreview`、`sha256`）及 `uploadIntents`（上传意图状态） |
| POST | `/inbox/:id/attachments` | 绑定已上传附件（`{attachmentId, role?}`），严格校验魔数白名单（PNG/JPEG/WebP、TXT/MD、PDF），单个上限 25 MiB；递增箱项 `version` 并将旧建议标 `stale` |
| POST | `/inbox/:id/attachments/upload` | 带 `x-pinfolio-upload: 1`、`?name=` 与可选 `?intentKey=`（或 `x-upload-intent-key`）的二进制上传，开始前登记 `pending` 上传意图，复用附件存储/配额/SHA-256 并以 `staging` 原子挂接到箱项；同 `intentKey` 重放返回既有附件且不重复挂接；若箱项已转换则返回 409（`code: "item_converted"`） |
| POST | `/inbox/:id/upload-intents` | 登记/重开 `pending` 上传意图（`{key, name, bytes, mime}` 或 `{intents: [...]}`，上限 20 项）；同键已完成返回既有记录，已取消返回 409 |
| POST | `/inbox/:id/upload-intents/:key/cancel` | 显式取消单条 `pending`/`failed` 上传意图（已完成的保持不变） |
| POST | `/inbox/:id/upload-intents/cancel-all` | 显式取消全部未完成上传意图（`{includeFailed?: boolean}`，默认 `true`），用于用户确认「仅保留文字，取消上传」 |
| POST | `/inbox/:id/attachments/recover-upload` | 误转换后显式恢复入口（`x-pinfolio-upload: 1`、`?name=&targetNoteId=&confirm=1&intentKey=`）：严格校验目标箱项已转为该 `targetNoteId` 便签（不匹配返回 409 `target_mismatch`）且显式确认，原子附加至目标便签并置 `committed`；同 `intentKey` 重放幂等 |
| GET | `/inbox/:id/linked-tasks` | 查询已转为便签的箱项实际关联的任务（基于 `tasks.source_kind='note'` 与 `source_id`，支持 `?cursor=&limit=` 键集分页，默认 10、上限 50），返回 `{items, total, nextCursor, defaultTaskId}`；`defaultTaskId` 由稳定业务键 `inbox-{itemId}-note-{noteId}-followup` 对应回执读出，旧数据多条任务如实返回不自动删除合并 |
| GET | `/inbox/:id/attachments/:attachmentId` | 所有者回读箱项附件（校验归属关系，沿用 `inline`/`attachment` 与 `nosniff` 响应头，支持 Range） |
| DELETE | `/inbox/:id/attachments/:attachmentId` | 移除 `staging` 附件（已归档 `committed` 返回 409），递增箱项 `version` 并将旧建议标 `stale` |
| GET | `/inbox/:id/duplicates` | 同空间候选重复提示（精确指纹、同附件 `sha256`、近似文本 Jaccard），不跨 Agent 空间泄露存在性 |
| POST | `/inbox/:id/enrichment` | 传 `{version?, mode?, key?, sync?}`（默认 `mode="rules"` 纯本地规则，默认不开启在线模型）。支持 `Idempotency-Key` 幂等重放，返回 `InboxEnrichment` |
| POST | `/inbox/enrichment/batch` | 批量提交 `{itemIds, mode?, key?}`，硬上限 24 条；有界队列并发执行，各任务状态独立，重放不重复执行已成功项 |
| GET | `/inbox/:id/enrichment` | 返回 `{latest, status, items}`（限量历史，无记录时 `status="not_requested"`） |
| GET | `/inbox/:id/enrichment/jobs/:jobId` | 查询单条整理任务状态与结构化结果（`queued`/`running`/`succeeded`/`failed`/`cancelled`/`stale`） |
| POST | `/inbox/:id/enrichment/:jobId/cancel` | 取消排队中或运行中的任务（终态冲突返回 409） |
| POST | `/inbox/:id/enrichment/:jobId/retry` | 重试 `failed`/`cancelled` 且输入版本未变的任务；拒绝重试 `succeeded`（409） |
| POST | `/inbox/:id/enrichment/:jobId/apply` | 传 `{version, jobVersion?, selectedFields, editedValues}`。校验当前版本与建议版本（旧建议或编辑冲突返回 409，绝不覆盖人工分类），仅写入确认字段并记录 `applied` 审计，之后再显式走 `POST /inbox/:id/convert` |
| POST | `/inbox/:id/extract-url` | 可选网页正文提取，默认关闭（返回 403）。仅在 `INBOX_URL_EXTRACT=1` 时启用，强制 HTTP(S)、无 Cookie、复用 `withProbeResponse` 逐跳防 SSRF/私网/云元数据 |

转换语义：当箱项存在 `pending` 上传意图（`inbox_upload_intents`，SQLite v26 / PG 0016）时，转换（`note`/`task`）与忽略（`dismissed`）事务均返回 409（`code: "uploads_pending"`），阻止跨客户端提前结束箱项；所有者可通过 `POST /inbox` 传入可选 `uploadIntents` 与箱项同事务落库。若进程崩溃或客户端断连遗留超过 30 分钟无更新且本进程无活跃上传流的 `pending` 意图，启动恢复（`recoverOnStart`）与读取 `GET /inbox/:id/attachments` 会安全将其标记为 `failed`（`error_code: "upload_intent_expired"`），避免永久阻塞。当箱项存在 `staging` 附件且 `POST /inbox/:id/convert` 转为 `note` 时，在同一事务内原子写入 `note_attachments`、清除 `orphaned_at`、追加附件 Markdown 引用并保留来源 URL，同时将 `inbox_attachments.state` 置为 `committed`；无 `inbox_attachments` 的旧箱项仍保持禁用自动正文附件绑定。转为 `task` 时不会把未归档暂存附件挂为任务成果。暂存附件在 7 天孤儿清扫中受保护，不会被误删。

## 事务中心

以下路径相对 `/api`。所有者需同源 Cookie，会话外访问返回 401。Agent 缺 scope 或调用所有者操作返回 403。目标不存在或不可见返回 404，参数错误 400，版本、键、状态、环路或阻塞冲突 409。错误为 `{error,code,message,requestId}`，error 等于 message。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET/POST | `/tasks` | 列表或创建。标题 title 必填，description 可选，priority 为 low、normal 或 high。assigneeKind 默认 owner，指派 agent 时传 assigneeId |
| GET | `/tasks/candidates` | 仅所有者。kind=task 搜标题，kind=note 搜未归档便签正文。可传 q、status、cursor，每页 20 条，返回 items（id、title、status）与 nextCursor。便签条目的 title 只给安全标题（Markdown 标题或「无标题」），不回传正文首行 |
| GET | `/tasks/workflow-complete` | 仅所有者只读判定是否存在由收件箱收录转入且已交付（`in_review`/`done`）的任务，返回 `{completed}`。供今日页在捕获→交付流程完成后自动收起教程，不返回任务内容 |
| GET/PATCH | `/tasks/:id` | 详情含 dependencies、dependents、activities 和成果状态。未提交时可带 version 修改要求、期限、负责人或开始 doing，所有者自办可直接 done |
| POST | `/tasks/:id/submit` | 从 todo 或 doing 提交，需 summary 或可读、已保存、未归档的 resultNoteId |
| POST | `/tasks/:id/approve` | 验收 in_review 或直接完成所有者自办任务 |
| POST | `/tasks/:id/reject` | 必传 reason，退回 doing |
| POST | `/tasks/:id/cancel` | 取消未完成任务 |
| POST | `/tasks/:id/reopen` | 完成或取消后必传 reason，回到 todo |
| POST | `/tasks/:id/dependencies` | 传 dependsOnTaskId，加前置，禁止自身、跨项目和环 |
| DELETE | `/tasks/:id/dependencies/:depId` | 移除前置 |
| GET/POST | `/agent/tasks` | tasks:read 列表，另有 tasks:write 可创建自办任务 |
| GET/PATCH | `/agent/tasks/:id` | 读取获准任务，写仅可带 version 开始 doing |
| POST | `/agent/tasks/:id/submit` | 按同一交付规则进入 in_review，不能验收 |

列表支持 view（all、today、overdue、in_review、done）、status、assignee（owner 或 Agent ID）、priority（high、normal、low）、q、cursor 和 limit，默认 20、最大 50。q 最多 200 个 UTF-16 代码单元，去首尾空白，在标题或说明中按字面子串匹配，ASCII 忽略大小写，% _ ! 不作通配符。所有条件取交集，先按授权与条件过滤，再计数、分页。返回 `{items,nextCursor,total}`，total 不随翻页递减。仅所有者列表附所属项目 projectId、projectName。今日和逾期视图以及 `view=all`（可省略）下的 `status=todo` 先按高、普通、低优先级，再按截止时间升序（仅日期按上海当天最后一毫秒，无截止在同级最后），最后按 ID 倒序。其他列表仍按 ID 倒序。翻页时保持筛选条件不变并原样传回 nextCursor，旧的纯 ID 队列游标需从首页重新获取。dueDate 是上海自然日，dueAt 须带 Z 或偏移，存 UTC，二者互斥。任一前置未完成都派生 blocked，包括已取消。sourceKind 可用 note 并传已授权 sourceId。成果便签对所有者区分：可用 `{status:"available",id}`、已归档 `{status:"archived",id,archived:true}`（保留 `resultNoteId` 原关联，可只读打开）、真的不存在/已删除 `{status:"unavailable"}`；受限 Agent 维持原边界，未授权或已归档都按 `unavailable` 且不返回 resultNoteId。

候选接口沿用 q 的字面匹配规则。前置候选可按任务状态筛选，传 taskId 时仅列同项目任务，排除自身与已有前置。省略时只列未分组任务。便签状态为 active 或 done，title 只展示安全标题（首个 Markdown 标题，未命名显示「无标题」）。所有者创建任务可传 dependsOnTaskId，依赖与任务在同一事务写入，失败一并回滚。提交时重新检查成果便签可见性。

变更传 version，依赖编辑可选版本。Agent 写必带 Idempotency-Key，所有者普通操作可选，项目内创建必填。返回 id、version、status、updatedAt，交付引用可用时另有 resultNoteId。重放使用相同身份、原键、原请求。详见[受限令牌](agent.zh.md#任务权限与交付)。

## 项目空间与协作面板

### 项目工作台（#40）

所有者请求 `GET /api/projects/:id?materials=1`。非任务关联按 ID 倒序，每页 20 项，`links` 和 `grouped` 仅含当前页。续页将 `nextCursor` 原样传给 `cursor`，末页为 null。`counts` 是全部六类关联计数，含失效关联。`taskProgress` 按 `tasks.project_id` 汇总全部任务，`blocked` 表示有未完成前置的任务，与五个状态重叠。独立的 `taskExecution` 汇总全项目的 `recovery`、`running`、`queued`、`manual` 和 `awaiting_review`，排除普通待办和已关闭任务。最近更新取项目与所属任务的最新更新时间。PATCH 带项目 `version` 可设置 `phase`（最多 80 字符，默认空串）。原详情及 Agent 授权投影不变。

项目内创建必传 `Idempotency-Key`。便签传 `{content,pinned?,version}`，沿用正文附件引用，默认 normal。任务走 `POST /api/tasks`，创建字段增加 `projectId`、`projectVersion`，返回原任务回执。项目不存在或已归档返回 404，版本不符或同键异参返回 409。资源、成员关系与回执同事务提交。响应丢失时用同一身份、原键和原请求重试。关联已解除时重放返回 409 和原 `resourceId`，不会自动重新关联。已有资源逐个调用 links，重复关联返回 `created:false`。

所有者 `GET /api/tasks` 新增正整数 `projectId` 和 `blocked=true`。与状态、执行阶段（`execution=running|recovery|queued|manual`）、优先级、负责人、关键词和截止队列取交集，同一集合计数和分页。指定项目还支持 `view=undated`（无截止）及 `view=next`（排除完成和取消，按既有优先级、截止、ID 排序）。受阻任务带首个未完成前置标题 `blocker`。任务保存视图复用版本 1 的 `projectId`，增加可选布尔值 `blocked`（true 时仅受阻）。旧筛选不补默认字段，`sv1` 仍绑定完整筛选、排序和命中集合。Agent 任务接口不接收新字段。

所有者 `GET /api/tasks` 新增只读参数 `execution`（`running` / `recovery` / `queued` / `manual`），用于在不改变业务状态机与租约的前提下将真实执行阶段与业务状态（`todo`/`doing`）分开呈现（#54）：
- `running`：开放任务且存在有效活跃租约（`queue_attempts.state IN ('leased','running')`、`lease_until > now`、派生阶段为 `claimed`/`running`/`waiting_user`/`delivering`）。
- `recovery`：开放任务且满足其一：`queue_state` 为 `unknown`/`failed`、无活跃租约却停留在 `leased`/`running`、活跃租约已过期（即使定时清理尚未运行）、或 `@kettu/1` 回执处于 `delivery_blocked`/`delivered_unconfirmed`/`unknown`/`failed`/`cancelled`。
- `queued`：开放任务且 `queue_state='queued'`、无活跃租约。
- `manual`：`status='doing'` 且 `queue_state IN ('idle','submitted')`、无活跃租约。
列表与详情返回只读派生字段 `executionState`（`running`/`recovery`/`queued`/`manual`/`awaiting_review`/`todo`/`closed`）和 `executionStage`；所有者视图仅在存在活跃租约或待恢复任务且具备 attempt/trace 元数据时附带脱敏 `executionHint`（无 attempt/trace 时省略该字段；含 `leaseUntil`/`attemptState`/`failureCode`/`deliveryStage`/`deliveryError`/`lastWorkStatus`，其中 `failureCode` 仅在通过 `workErrorCode` 校验时返回，否则为 `null`；绝不含 `leaseProof`、哈希或内部 worker ID）。Agent 任务接口传 `execution` 返回 400。

### 路由

以下路径相对 `/api`。所有者需同源 Cookie，Agent 仅限显式授权范围且默认零泄露。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET/POST | `/projects` | 列表（默认活跃，支持 `archived=true`）或新建项目 |
| GET/PATCH | `/projects/:id` | 详情（按 6 类分组，支持 `?q=`）或带 `version` 乐观锁编辑 |
| POST | `/projects/:id/archive` | 带 `version` 归档项目，旧任务与便签仍可独立访问 |
| POST | `/projects/:id/restore` | 带 `version` 恢复已归档项目 |
| POST | `/projects/:id/notes` | 所有者原子新建并关联便签，201 返回 `{id,projectId}` |
| POST | `/projects/:id/links` | 显式关联 `{kind,id}`（`note`/`task`/`asset`/`service`/`host`/`monitor`）；校验源存在及任务跨项目依赖冲突（409） |
| DELETE | `/projects/:id/links/:linkId` | 解除关联，绝不删除源记录；无跨项目依赖（或对端任务同为未归属）时可正常解绑，若解绑会产生跨项目依赖则返回 409 |
| DELETE | `/projects/:id/links` | 用查询参数 `kind` 和 `resourceId` 解除关联，同样检查跨项目依赖 |
| GET | `/projects/:id/candidates` | 仅同源所有者会话。必填 `kind`（同 links），可选 `q`（最多 200 字符，字面匹配名称、任务标题、便签正文或 ID）和 `cursor`（上一页返回的正整数偏移）。每页最多 20 条，返回 `{items:[{resourceId,title,status}],nextCursor}`，末页游标为 null。排除已关联资源、已归档便签和已归属任务。任务和资产沿用自身状态，便签 active/done，观测 enabled/disabled，服务与主机 available。参数非法返回 400，项目缺失或已归档返回 404。查询不写入、不授权，确认时仍经 links 校验 |
| GET | `/projects/:id/suggestions` | 只读标签推荐（`?tag=`），须显式确认才关联 |
| POST | `/tasks/:id/notes` | 追加纯文本普通进度备注（带 `version`，不带附件）；终态任务（`done`/`cancelled`）返回 409 |
| POST | `/tasks/:id/notes/:noteId/undo` | 补偿撤销最新未修改备注（带 `version`），保留原历史；终态任务、旧版本或有后续编辑返回 409 |
| GET | `/collab/overview` | 协作面板三问概览：`agents`、`reviewQueue`、`receipts` 与 `openProposalCount` |
| GET | `/collab/activities` | 业务进度流，可按 `agentId`、`taskId`、`status` 分页筛选 |
| GET | `/collab/audit` | 独立的脱敏安全审计流，可按 `agentId`、`taskId`、`status` 分页筛选 |
| GET | `/collab/proposals` | 结构化建议列表（仅建议不执行命令） |
| POST | `/collab/proposals/:id/acknowledge` | 带 `version` 标记已知悉 |
| POST | `/collab/proposals/:id/dismiss` | 带 `version` 忽略建议 |
| GET | `/agent/projects` | `projects:read` 只读列表，按实时权限过滤项目和统计 |
| GET | `/agent/projects/:id` | `projects:read` 只读详情，按实时权限过滤链接、搜索与任务统计 |
| POST | `/agent/tasks/:id/notes` | Agent 追加进度备注 |
| POST | `/agent/tasks/:id/notes/:noteId/undo` | Agent 补偿撤销本人最新备注 |
| POST | `/agent/proposals` | Agent 提交结构化建议（受控 `actionType`、`riskLevel`、`summary`、`evidenceRefs`） |

## 事件中心与独立消费游标（P2.1 / P2.2 / P2.3）

以下路径相对 `/api`。所有者需同源 Cookie。Agent 需 `events:read`（ACK 另需 `events:ack`）并与底层资源实时权限取交集（`monitor` 需 `monitors:read`，`asset` 需 `assets:read`，`task` 需 `tasks:read` 且满足 `taskRange`）。备份和主机事件仅所有者可见。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | `/events/sources` | 返回 5 类来源（`monitor`、`task`、`backup`、`asset`、`host` 全部支持；`host` 仅由显式启用规则触发） |
| GET | `/events` | 所有者按 `publish_seq DESC` 倒序分页（支持 `source`/`type`/`severity`/`handlingStatus`/`recovery`/`from`/`to`） |
| GET | `/events/:id` | 不可变事实、处置状态/版本/操作人/理由、原对象引用及 `linkedTasks` |
| POST | `/events/:id/handling` | 带 `version` 乐观锁更新 `new`/`acknowledged`/`resolved`（退回必填 `reason`，冲突 409，绝不改事实或回写监控故障） |
| POST | `/events/:id/convert-to-task` | 幂等转为待办（派生 `dedup_key`，原子建单 + 写 `event_task_links`） |
| GET | `/agent/events` | 按实时权限过滤事件列表 |
| GET | `/agent/events/:id` | 查看有权读取的事件 |
| POST | `/agent/events/:id/tasks` | 幂等转待办，需 `events:read` 和 `tasks:write` |
| GET/POST | `/agent/subscriptions` | 列出或创建当前 Agent 的独立订阅 |
| PATCH/DELETE | `/agent/subscriptions/:id` | 修改或删除订阅，跨身份返回 404。修改筛选递增 `filter_version` |
| POST | `/agent/subscriptions/:id/reset` | 必填 `startMode`（`now`、`earliest`、`from_seq`），仅 `from_seq` 需且允许传非负整数 `fromSeq`。缺模式返回 400。重建会跳过或重复投递事件，并同步 `filter_version` 与 `authz_version` |
| GET | `/agent/subscriptions/:id/events` | 严格按 `publish_seq ASC` 拉流；筛选变更、权限变更或过期返回 `409 CURSOR_REBUILD_REQUIRED`（含 `earliestSeq`/`latestSeq`/`reason`） |
| POST | `/agent/subscriptions/:id/ack` | 幂等推进 `acked_seq`（禁止超 `delivered_seq`，不影响其他订阅、所有者处置或原故障） |
| GET/POST | `/events/host-alert-rules` | 仅所有者可列出或创建主机告警规则（`cpu_pct`/`mem_pct`/`disk_pct`，`recoverThreshold <= threshold`）。无启用规则不告警 |
| PATCH/DELETE | `/events/host-alert-rules/:id` | 仅所有者可修改或删除规则，Agent 返回 403 |
| GET/POST | `/events/webhooks` | 仅所有者可列出或创建 `event.v1` Webhook。默认关闭，默认强制 HTTPS，仅发送最小载荷，`includeResourceRef` 需显式开启 |
| PATCH/DELETE | `/events/webhooks/:id` | 仅所有者可修改或删除订阅。禁用时同事务将 `pending` 置为 `cancelled`，`in_flight` 保留原状态可见 |
| POST | `/events/webhooks/:id/rotate-secret` | 轮换 HMAC-SHA256 密钥，默认双签 24 小时，明文仅返回一次 |
| POST | `/events/webhooks/:id/preview` | 预览载荷和签名头 |
| POST | `/events/webhooks/:id/test` | 发送合成测试，不写入 `domain_events` |
| GET | `/events/webhook-deliveries` | 分页查看投递日志（支持 `subscriptionId`/`eventId`/`status` 过滤） |
| POST | `/events/webhook-deliveries/:id/replay` | 仅所有者可手动重投（沿用原 `eventId` 不新建业务事件，订阅禁用返回 `409`） |

任务事件列表和详情的 `sourceTask` 是只读快照，包含 `available`、当前 `status`、`queueState`、`executionState` 和 `executionStage`。仅队列过期或失败事件区分 `recovery`。原任务已完成为 `recovered`，待办或进行中为 `pending`，待验收、已取消及其他事件为 `null`。筛选 `recovery=pending` 与人工处置独立，`recovery=recovered_unconfirmed` 只选已恢复且处置仍为 `new` 的记录。筛选在游标分页前生效。

详情的 `laterEvents` 按发布顺序列出同任务最近 20 条后续领取、过期、提交或失败事件，含事件 ID、类型、尝试 ID 和序号。来源已删除时所有者只看到 `available=false` 和脱敏事件，无后续链接。无权访问原任务的 Agent 仍不可见该事件。读取不会确认事件或更新任务。

## 轻量事件规则引擎（Issue #29，SQLite v23 / PG 0013）

以下路径全部相对 `/api`，仅限网页所有者同源非演示 Cookie 会话（拒绝 Bearer 与受限 Agent，返回 `403`/`401`）。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | `/automation-rules` | 列出规则（含启用状态、`version`、`lastRun`、`lastError`、近 3 次运行、`timeZone`、`workerEnabled`） |
| GET | `/automation-rules/options` | 只读返回安全下拉选项（监控/资产 ID 与名称分组、已配置通知渠道 `id/kind/enabled/events` 且不含目标地址或凭据、最近 30 条事件摘要、`timeZone`、`workerEnabled`） |
| POST | `/automation-rules` | 创建默认禁用草稿（`enabled: false`、`version: 1`），支持可选 `Idempotency-Key` |
| GET | `/automation-rules/:id` | 查看单条规则详情 |
| PATCH | `/automation-rules/:id` | 带 `version` 乐观锁更新规则（冲突 `409`），递增版本且不默认重放旧事件 |
| POST | `/automation-rules/:id/enable` | 带 `version` 启用规则，将 `start_seq` 与 `cursor_seq` 设为当前已提交 `last_seq`，仅消费之后的新事件 |
| POST | `/automation-rules/:id/disable` | 带 `version` 暂停规则，原子阻止新 run 计划与待执行动作领取；在途完成可见 |
| POST | `/automation-rules/:id/preview` | 只读试运行：`{eventId}` 或 `{fixture: true}`，返回匹配结果、原因、渲染动作与去重键，不写 task/event/receipt |
| POST | `/automation-rules/:id/replay` | 限量历史回放（最多 20 个 `eventIds`）：`confirm: false` 只读预览；`confirm: true` 校验 `version` 并写入 `replay: true` 的计划运行（按 `UNIQUE(rule_id, event_id)` 去重，不推进 `cursor_seq`） |
| GET | `/automation-rules/:id/runs` | 分页查看运行记录与动作明细（支持 `status`/`cursor`/`limit<=50`），含冻结快照版本、回执引用、尝试次数、下次重试与历史轨迹 |
| POST | `/automation-rules/:id/runs/:runId/retry` | 重试 `failed` 动作（规则须已启用，沿用原冻结快照与 `operationKey`，不套用新版模板） |
| POST | `/automation-rules/:id/runs/:runId/cancel` | 仅取消尚未开始的 `pending`/`retrying` 动作；已在途或已完成动作不可假装撤销（无可用动作返回 `409`） |

条件与动作闭集（v1）：8 类触发类型（`monitor.incident.opened/closed`、`task.overdue`、`backup.failed`、`asset.expiring/expired`、`host.metric.alert.opened/closed`）；字面 AND 条件按来源限制可选项（`tag` 仅 `monitor/asset`、`priority` 仅 `task`、`incident` 仅 `monitor`、`from/to` 为实例时区半开时间窗）。动作仅允许：`task`（白名单占位符 `{type}`/`{resourceId}`/`{summary}`/`{eventId}`，复用人工转待办 `dedup_key`）、`suggest`（仅记录建议回执，不替代所有者处置）、`notify`（仅 `monitor` 触发可选，默认关闭，复用 `notification_deliveries` 与 `UNIQUE(channel_id, dedup)`，不读取或输出目标地址/凭据）。设置 `AUTOMATION_WORKER=0` 时不注册后台调度任务 `automation_rules_worker`。

## 关联与被引用

路径相对 `/api`。所有者接口限同源非演示 Cookie，拒绝 Bearer。参数错误 400，资源缺失或不可读 404，冲突 409。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/relations` | 必填 kind、id，可选 direction（both 默认，或 in/out）、limit（默认 20，最大 50）、cursor。返回 {items,nextCursor} |
| GET | `/relations/candidates` | kind 必填，q 最多 200 字符，名称、ID 或文本片段字面搜索，可传 cursor，每页 20 条。含已归档和已加入项目的对象。服务候选可含 context（摘要与部署主机 ID） |
| POST | `/relations` | {fromRef,toRef,relationType}，201 返回人工边。同一边重复创建返回同一 ID，不允许自身引用 |
| DELETE | `/relations/:id` | 人工边 ID，version 放 JSON 或查询参数。旧版本 409，成功 {ok:true} |
| GET | `/agent/relations` | 同一查询参数，须 relations:read 及两端实时权限，无人工边元数据、总数或隐藏占位 |

ResourceRef 示例为 `{"kind":"service","id":"api-1"}`。service、host 用字符串，note、task、project、asset、monitor、event、inbox 用正整数。related 规范排序，双向均可见。documents 从文档指向被说明对象，references 从引用方指向目标。人工边含 id、fromRef、toRef、relationType、origin=manual、version、createdAt、createdBy=owner。两种写入可传 Idempotency-Key（1–128 位字母数字或 . _ : -），同一所有者同键同规范输入重放成功回执，异输入 409。

列表按 relationship、方向和稳定引用排序，按 relationship 分组显示。每项含 stableRef、title、status、direction、source（源端点）、可选 archived、ledgerOnly 和人工边 edge。源投影类型为 capture、membership、deployment、monitoring、inventory、dependency、source、result、eventTask、eventSource，只能通过原模块修改。失效目标 title 为 null 且 status 为 unavailable。原样传回下一页可见偏移 nextCursor，末页 null，筛选或数据变更后从首页重读。

## 个人保存视图与自定义首页（Issue #30，SQLite v24 / PG 0014）

所有接口仅限同源、非演示的所有者 `pb_session` Cookie 会话，拒绝 Bearer / Agent Token（返回 403）和未登录请求（返回 401）。写请求要求 `application/json` 且体积不超过 128 KiB。未知字段、SQL/原型污染键、无效日期、相对/绝对日期混用返回 400，乐观锁版本冲突返回 409。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/views` | 列出保存视图，可选 `?resourceKind=`（`task`/`note`/`inbox`/`asset`/`monitor`），附 `issues` 与 `stale` 状态 |
| POST | `/views` | 创建视图（`name`、`icon?`、`resourceKind`、`filterSchemaVersion?=1`、`filter`、`sort?`、`pinned?`、`favorite?`、`position?`），201 |
| POST | `/views/preview` | 实时预览（`resourceKind`、`filter`、`sort?`、`limit?` 1–20），返回匹配总数、前 N 条与动态时间窗口，不落库 |
| GET | `/views/:id` | 读取单个视图及当前引用校验结果 |
| PATCH | `/views/:id` | 乐观锁更新（必传 `version`，旧版本 409） |
| POST | `/views/:id/move` | 同资源、同置顶和收藏状态内原子移动。传 `{version,neighborId,neighborVersion,direction}`，`before` 前移、`after` 后移。成功返回 `{ok:true}`，重新读取组内位置与版本。任一版本、相邻关系或分组不符返回 409 |
| POST | `/views/:id/duplicate` | 复制视图（可选 `{name}`），201 |
| DELETE | `/views/:id` | 必传 `version`（查询或请求体），删除视图并解除对应首页组件引用，绝不删除源业务记录 |
| GET | `/views/:id/results` | 按实时时钟和实例时区（默认 `Asia/Shanghai`）在服务端全库执行查询，支持 `limit`（1–50，默认 20）与不透明 `cursor`，返回 `{view,items,total,totalExact,hasMore,nextCursor,asOf,timeZone,resolvedWindow,issues,stale}`。引用标签/项目已删时 `stale=true` 且返回空数组，不静默退化为全库。可传正整数 `checkId`，此时另返回布尔值 `matches`，表示该源记录是否匹配完整视图，与当前分页无关。引用失效时为 `false`。 |
| GET | `/dashboard/layout` | 返回 `{version,maxWidgets:12,widgets}`（未配置时为空列表且 `version=1`，兼容原「今天」工作台） |
| PUT | `/dashboard/layout` | 乐观锁整表替换首页组件（必传 `version`，上限 12 个，禁止重复 `viewId`，每卡 `presentation` 为 `list`/`compact`、`limit` 1–20），旧版本返回 409 |

**保存视图续页（#37）**。五类结果均读取实时数据。首屏按当前时钟确定 `asOf`、`timeZone` 和 `resolvedWindow`，本轮续页沿用这些值，包括按时刻判断的任务逾期。每页在同一条 SQL 内计算完整命中数、可选 `matches` 和当前页。仅当 `hasMore=true` 时原样回传 `nextCursor`，结束时为 `null`。预览仅返回前 N 项，不签发续页游标。

游标格式为 `sv1:<首屏毫秒时间>:<末行 ID>:<SHA-256 的 base64url 摘要>`。服务端用末行 ID 找回锚点，以原排序键和唯一 ID 严格续查。摘要绑定视图 ID、版本、资源、筛选、排序、时区、时间窗口、锚点与全部匹配记录的排序键和 ID。无需保持跨请求事务或保存业务副本。与成员资格、排序无关的字段按各页读取时为准。

匹配记录增删、进出筛选、排序键变化、视图版本或条件变化、引用失效、相对日期跨实例自然日、锚点或摘要不符以及旧 `o:<offset>` 游标均返回 **409**（`code=view_cursor_stale`）。客户端应丢弃累计结果和游标，明确提示刷新，重新请求首屏获取精确总数。格式错误返回 400，视图已删除返回 404。

相对日期与固定日期严格互斥：任务 `dueMode`（`relative` 含 `today`/`this_week`/`next7d`/`next30d`/`overdue`/`undated`，`fixed` 含 `dueFrom`/`dueTo`）；资产 `expiryMode`（`relative` 含 `overdue`/`today`/`this_week`/`next7d`/`next30d`/`undated`/`invalid`，`fixed` 含 `expiryFrom`/`expiryTo`）；收件箱 `dateMode`（`relative` 含 `today`/`this_week`/`last7d`/`last30d`，`fixed` 含 `dateFrom`/`dateTo`）。已完成/取消任务永不误列逾期，已退役资产不参与到期筛选。监控支持 `states`（含精确区分 `down` 与 `missing`）、`groups`、`type` 与 `q`。

## Agent 持久工作队列（Issue #31，SQLite v25 / PG 0015）

任务保持原有 `status`（`todo`/`doing`/`in_review`/`done`/`cancelled` + 派生 `blocked`）。新增 `queue_attempts` 租约尝试历史表（单任务至多一个活跃租约、历史只追加）与 `queue_receipts` 安全幂等回执表。所有者可按任务配置 `queueEnabled`（默认 `false`）、`queuePolicy`（`manual_only` 默认 / `safe_readonly` / `idempotent`）、`queueMaxAttempts`（1–20，默认 1）、`queueLeaseTtlS`（30–86400 秒，默认 300）、`queueAutoRetry`（默认 `false`，仅 `safe_readonly`/`idempotent` 生效）。

| 方法 | 路径 | 权限与契约 |
| --- | --- | --- |
| GET | `/agent/queue/available` | `queue:claim`（需配套 `tasks:read`+`tasks:write`）。分页列出指派给自己、启用自动领取、未阻塞且无活跃租约的任务 |
| POST | `/agent/queue/claim` | `queue:claim` + `Idempotency-Key`。传 `{workerId,taskId?,version?,operationId?}`，原子递增 `fencingEpoch`、写 attempt 与回执，一次性返回 `leaseProof`（库内仅存 SHA-256）。并发领取仅一方成功，其余返回 409 |
| GET | `/agent/queue/attempts/:id` | `queue:claim` 或 `queue:report`。仅限本人且仍可见的尝试，不返回 `lease_id_hash` 或明文 proof |
| POST | `/agent/queue/attempts/:id/heartbeat` | `queue:report` + `Idempotency-Key`。传 `{fencingEpoch,leaseProof,version,taskVersion?,progress?,checkpointRef?,externalRunId?,kettu?}`。校验活跃租约与纪元，续期而不递增 `tasks.version`；脱敏进展并拒绝含明文凭证的检查点/外部运行 ID。可选 `kettu` 结构化元数据复用 `queue_attempts.progress_summary`（服务端 `@kettu/1 ` 前缀，无新增迁移），拒绝伪造前缀、缺 `externalRunId`、敏感/路径字符及 `botId`/`project`/`sessionId` 篡改；当 `kettu.status` 为 `delivered`/`completed` 时可选配对上报 `deliveryStage`（`validating`/`note_create`/`submit`）与 `deliveryError`（固定脱敏错误码），服务端记录 `deliveryFailedAt`，并在任务详情与 `GET /collab/overview`（`deliveryIssues`）透出；响应保持 `progressSummary: "Kettu <status>"` 并附加 `kettu`（含各阶段 `firstSeen` UTC 时间） |
| POST | `/agent/queue/attempts/:id/fail` | `queue:report` + `Idempotency-Key`。传 `{fencingEpoch,leaseProof,version,failureCode?,reason?,retryClass?}`。仅安全策略匹配且未达上限时自动重入队，否则转 `failed` 待人工处理 |
| POST | `/agent/queue/attempts/:id/submit` | `queue:report` + `Idempotency-Key`。传 `{fencingEpoch,leaseProof,version,taskVersion,summary?,resultNoteId?}`。复用成果便签可见性与未归档校验，原子进入 `in_review` 并结束尝试 |
| GET | `/tasks/:id/attempts` | 仅所有者同源 Cookie。返回任务队列配置、活跃尝试、只追加尝试历史与 `externalExecutionStopGuaranteed: false` |
| POST | `/tasks/:id/attempts/release` | 仅所有者。传 `{version,reason?}`，收回活跃/未知租约并递增 `fencingEpoch` |
| POST | `/tasks/:id/attempts/retry` | 仅所有者。传 `{version,reason?,operationId?}`，撤销旧租约并重入队（保留业务操作 ID 与历史） |
| POST | `/tasks/:id/attempts/cancel` | 仅所有者。传 `{version,reason?,cancelTask?}`，取消队列尝试并递增 `fencingEpoch`（可选同步取消任务） |

有活跃租约或处于 `unknown` 待恢复状态的任务，旧普通 `/api/agent/tasks/:id` 修改/交付/备注接口返回 `409 lease_required`，普通手动任务不受影响。`claim` 幂等重放与 `GET /api/agent/operation` 返回脱敏回执（`state="committed"` 与 `attemptState`，无明文 `leaseProof`），不续签过期租约、不复活旧权限。调度器每 15 秒扫描到期租约，默认标为 `unknown` 等待人工恢复；事件中心同步发布 `task.queue.claimed`、`task.queue.expired`、`task.queue.submitted`、`task.queue.failed`。

> 迁移状态：`0.11.0–0.12.0` 发布基线（0.11.1 与 0.12.0 均无新增迁移）在 0.10.1–0.10.3 历史基线（PG `0016_inbox_upload_intents` / SQLite `v26`）上追加 PG `0017_note_scope`（0001–0017 共 17 项迁移、64 张业务表、40 条 `IDENTITY` 序列、28 张高水位表）与 SQLite `v27`（Issue #39，仅给 `notes` 追加 `scope` 列与索引）。`0.12.1–0.16.4` 发布基线（0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 与 0.16.4 均无新增迁移）追加 PG `0018_db_perf_indexes` / SQLite `v28`（仅调整索引与 PG17 表级 `autovacuum` 参数；0.14.0 扩展心跳接口支持可选 `kettu` 元数据复用 `progress_summary` `@kettu/1 `，0.15.0 与 0.15.1 无 HTTP 接口或表结构变更，0.16.0 扩展心跳 `kettu` `deliveryStage`/`deliveryError`、`/collab/overview` 的 `deliveryIssues`/`activeLeases` 与 `/inbox/:id/convert` 原子任务派发字段，0.16.1 新增所有者只读 `GET /api/tasks?execution=` 与 `executionState`/`executionStage`/脱敏 `executionHint` 字段，0.16.4 为 `GET /api/projects/:id?materials=1` 新增 `taskExecution`、为 `POST /api/search/query` 增加 ID 精确优先命中、为 `/api/events` 增加 `recovery` 筛选与 `sourceTask`/`laterEvents`、为 `GET /api/system/status` 新增非敏感 `storage` 能力字段，均无表结构变更；18 项迁移，仍为 64 / 40 / 28）。历史 0.10.0 基线保持 PG `0015_queue_attempts`（15 项 / 63 表 / 39 序列 / 27 高水位）与 SQLite `v25`。
