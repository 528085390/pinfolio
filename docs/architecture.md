# 架构约束

[总控台](README.md) · [功能定位与调用链](code-map.md) · [旧版逐文件笔记](history/architecture-5062212.md) · [编号案例](pitfalls.md)

本页维护模块边界与不变量。目录、函数、调用顺序在代码导航维护，字段和请求协议在 [API 手册](api.zh.md) 与 [录入手册](adding-assets.md) 维护。

| 边界 | 修改时必须保持 | 对照实现 |
| --- | --- | --- |
| 进程与生命周期 | Web 与容器共用入口，CLI 只分派命令。生产环境（`NODE_ENV=production`）缺 `DATABASE_URL` 且未设 `PINFOLIO_ALLOW_SQLITE_FALLBACK=1` 时拒绝启动，杜绝静默回落 SQLite。统一组合根集中装配全部限界上下文，组装、监听和后台任务集中管理，新增任务须能停止。PG17 运行时经 [pg-container](../server/bootstrap/pg-container.ts) 显式异步工厂（导入零副作用）装配，暴露只读 `GET /api/ready` 就绪探针（停机 draining 时返回 `503`）及受鉴权保护的只读 `GET /api/system/status`、`GET /api/system/jobs`。统一调度器 [Scheduler](../server/shared/infrastructure/scheduler.ts)（纯契约 [scheduler.ts](../server/shared/domain/scheduler.ts) + PG 持久化 [PgBackgroundJobsStore](../server/shared/infrastructure/pg-background-jobs-store.ts)）提供幂等启动、单飞防重入、异常隔离、连续失败 `>=3` 告警与带超时的 `AbortSignal` 优雅排空。结构化 JSON 日志见 [logger.ts](../server/shared/infrastructure/logger.ts)（默认 JSON，支持 `PINFOLIO_LOG_FORMAT=pretty`，自动脱敏且慢 SQL 不打参数值）。构建身份见 [build-info.ts](../server/shared/infrastructure/build-info.ts)，版本取自根 [package.json](../package.json)。桌面客户端连接已有服务 | [index](../server/index.ts)、[app](../server/app.ts)、[container](../server/bootstrap/container.ts)、[pg-container](../server/bootstrap/pg-container.ts)、[logger](../server/shared/infrastructure/logger.ts)、[build-info](../server/shared/infrastructure/build-info.ts)、[desktop](../desktop/main.ts) |
| 数据与纯逻辑 | 现有 SQLite 入口导入会立即打开库并迁移；纯路径与时间工具已拆离至 `shared/infrastructure/`，PG17 底座（`server/db/pg/*`）与 `UnitOfWork` 抽象严禁模块导入副作用。迁移只追加，每步单独事务 | [数据库](../server/db.ts)、[路径](../server/shared/infrastructure/paths.ts)、[PG 底座](../server/db/pg/index.ts)、[UoW 契约](../server/shared/domain/unit-of-work.ts)、[迁移](../server/migrations.ts)、[升级](upgrade.zh.md) |
| 权限与凭据 | API 统一经过鉴权中间件。变更公开例外要同步接口表和权限测试。凭据处理集中在 secrets，日志与快照勿包含明文 | [鉴权](../server/contexts/identity/interfaces/http/auth-middleware.ts)、[密钥](../server/secrets/)、[报告渠道](../SECURITY.md) |
| 便签与资产 | 两个页面保持独立，保留既有可选引用，仅通过显式引用提供跨页导航。关系不合并领域、不联动修改或授权。共用标签定义，便签从正文提取，资产显式传入。附件字节与关系元数据分离 | [标签](../server/contexts/notes/domain/tags.ts)、[组装](../server/hydrate.ts)、[附件](../server/attachments/store.ts) |
| 观测、主机与服务 | 原生引擎负责探针与心跳（禁静默直连），指标轮询独立。部署关系登记不创建探测任务。旧 Kuma 导入仅供迁移兼容 | [引擎](../server/contexts/monitoring/application/monitor-engine.ts)、[指标](../server/contexts/hosts/infrastructure/host-metrics-collector.ts)、[台账](../server/contexts/services/infrastructure/json-services-repository.ts) |
| DDD 分层（阶段 11+12 收官 + R2-A/R2-B/R3-A/R3-B 异步化） | 限界上下文（`identity` / `services` / `notes` / `assets` / `monitoring` / `mail` / `hosts` / `backup` / `search` / `inbox` / `tasks` / `queue` / `projects` / `collab` / `events` / `relations` / `saved-views`）采用四层单向依赖：`interfaces/http → application → domain ← infrastructure`。`shared/domain` 与 `contexts/*/domain`、`application` 严禁依赖 `hono`、`node:sqlite`、`pg`、`pg/*`、`pg-pool`、`pg-pool/*`、`node:fs`、`db.ts`、`db/pg/*`、外层实现或其他上下文；全部 `interfaces/http/**` 严禁直接导入 `../infrastructure/`，统一由 SQLite 和 PG 组合根注入；原旧路径保留薄兼容门面。R2-A 已完成 `identity`、`assets`、`services`；R2-B 已完成 `notes` 与 `pg-attachments-store.ts`（含 M1 S3 半成品清理、M2 `deleting` 崩溃恢复与阶段 3 逐行隔离、M3 本地路径穿越校验）；R3-A 已完成 `monitoring`（异步化、`PgMonitorRepository` 单条 `DISTINCT ON` + `CROSS JOIN LATERAL` 命中复合索引、`PgOutboundRepository` 单事务与读取异常绝不静默降级 `direct`、`push-route` 请求体前令牌预检）与 `hosts`（异步化、`PgHostsRepository` 单条 `DISTINCT ON`、`PgHostsConfigRepository` 主机配置入库 + `saveHostWithMonitors` 同事务原子建监控 + `metrics.json` 导入/导出往返）；R3-B 已完成 `mail` 异步化与 PG17 仓储（`PgMailAccountRepository` + `PgMailRepo`：`enc:v1:` 口令与代理加密、`ON DELETE CASCADE`、`BIGINT` 安全读写、短事务批次提交 `commitBatch`、`UIDVALIDITY` 原子重置 `resetFolder`）以及统一后台调度器 `Scheduler` + `PgBackgroundJobsStore`，过渡期默认组合根仍保持 SQLite 兼容 | [共享内核](../server/shared/domain/errors.ts)、[组合根](../server/bootstrap/container.ts)、[守卫单测](../tests/unit/ddd-architecture-guard.test.mts)、[R2-A 集成测试](../tests/unit/pg-r2a-contexts.test.mts)、[R2-B 集成测试](../tests/unit/pg-r2b-notes-attachments.test.mts)、[R3-A 集成测试](../tests/unit/pg-r3a-monitoring-hosts.test.mts)、[R3-B 集成测试](../tests/unit/pg-r3b-mail-scheduler.test.mts) |
| 服务影响查询 | services 领域定义 ImpactReader。组合根通过 getConfig() 同步读取并缓存本地主机配置，无需轮询预热。其余只读数据包括 SQLite 最新指标与心跳、观测状态和资产关联投影。QueryImpact 使用只读 readLedger，原始 JSON 用于定位容错解析丢弃的行。禁止调用采集器或探针 | [领域端口](../server/contexts/services/domain/impact.ts)、[资产投影](../server/contexts/assets/infrastructure/asset-links.ts) |
| 邮件 | IMAP 只读，文件夹锁用 `readOnly: true`，严禁 `STORE` / `messageFlags*` / `messageDelete` / `append` / `mailboxCreate`。列表与正文走本地缓存，已读标记只写本机表，邮件内容按不可信 HTML 处理 | [连接池](../server/contexts/mail/infrastructure/imap-pool.ts)、[同步用例](../server/contexts/mail/application/mail-sync-service.ts)、[SQLite 仓库](../server/contexts/mail/infrastructure/sqlite-mail-repo.ts)、[PG17 仓库](../server/contexts/mail/infrastructure/pg-mail-repo.ts)、[PG17 账号仓储](../server/contexts/mail/infrastructure/pg-mail-account-repository.ts)、[阅读器](../web/components/MailReader.tsx) |
| 前端 | 页面 URL 集中定义。根级与各业务页面均包裹 [ErrorBoundary](../web/components/ErrorBoundary.tsx)（检测旧 chunk 失效并提示安全刷新，页面级以 route 为 `resetKey` 自动复位）。共享宽度与紧凑卡片尺寸不在各页重复维护。文案遵守 [翻译约定](i18n.md) | [路径](../web/lib/paths.ts)、[设计变量](../web/styles/tokens.css)、[卡片](../web/styles/assets.css)、[错误边界](../web/components/ErrorBoundary.tsx) |
| 数据保护 | 快照只供阅读。流式打包与边车清单、安全 tar 成员路径校验（拒 `\0`/`.`/`..`/穿越）与恢复台账强校验集中于 backup 上下文；新增外部数据源要说明如何单独备份 | [收集器](../server/contexts/backup/infrastructure/collect.ts)、[恢复](../server/contexts/backup/infrastructure/restore.ts)、[备份手册](backup-restore.zh.md) |

历史文件中的「别改成 X」保留原始原因。遇到冲突，先核对本表对应实现与 [仓库红线](../AGENTS.md)，并在改动中补齐仍适用的约束。

## 项目工作台

项目工作台按 ID 从地址栏读取选择。所有者资料沿关联 ID 续页，任务由任务上下文按项目维度查询，项目摘要只聚合实际状态。阶段写入 `settings` 的 `projects.phase.<id>`，与项目版本更新共用事务。任务保存视图沿用 v1，缺省筛选不改变游标输入。#40 在 #39 的 PG17 0017 / SQLite v27 上无新增迁移。

两个组合根注入已有便签仓储。项目便签、标签、正文附件引用、成员关系和所有者回执同事务提交。任务创建复用依赖图锁与任务事务。两种创建都在写入前核验活跃项目版本，PG 对项目行加锁。重放先查所有者回执，再核对原关联。所有者新接口不改变 Agent 授权。

## 双向关系

两个组合根向 relations 注入只读源查询、服务台账和主机配置。一次查询只展示起点的一跳，按目标类型批量解析当前标题。项目链接与任务 project_id 同一成员只显示一次。部署、观测配置、任务依赖、来源与成果、事件来源和事件转任务都不复制。人工边与幂等回执同事务写入，PG 通过事务级咨询锁串行化关系变更，SQLite 用同步写事务。只为已保存对象显式创建结构化引用，Markdown 与预览无索引写入。

数字 ID 依赖序列高水位。字符串键按原值匹配，沿用影响查询的同 ID 主机优先、服务台账服务器兜底。通过应用保存台账或主机配置后校验字符串端点，缺失时递增版本并永久标失效。PG 在源保存事务内执行，SQLite 的 JSON 文件替换和数据库标记不能跨存储原子提交。绕过应用直接编辑 JSON 或数据库、替换后立即断电，可能错过删除再复用同一字符串 ID 的过程。恢复时应保持库和配置文件来自同一快照。

## 观测项与断报边界

[创建校验](../server/contexts/monitoring/domain/standalone.ts) 仅接受独立 HTTP、端口、Push。试测共用 MonitorEngine 的出口解析、协议白名单、并发控制与探针，不经过写心跳路径。读取出站配置失败时阻断。试测从排队起共用 8 秒预算，超时移出队列并取消在途探针。试测和常规探测共用[目标策略](../server/contexts/monitoring/infrastructure/probe-target.ts)。每次检查全部 DNS 结果，选择首个已验证 IP 直连或交由代理拨号。代理自身也固定 IP。HTTP 保留原始 Host 与 TLS 域名，不跟随重定向。HTTP 指标采集、配方 HTTP 步骤与公网映射探活共用[直连检查](../server/contexts/monitoring/infrastructure/outbound-dispatcher.ts)，出口范围见[部署说明](deploy.zh.md#探针目标白名单)。PG 创建时按修剪后的名称获取事务级咨询锁，下一条语句在 READ COMMITTED 下查重。SQLite 顶层用 BEGIN IMMEDIATE 在查重前取得写锁。请求日志以路由模板替换 Push 路径，明文仅用于签发与令牌校验。

[断报任务](../server/contexts/monitoring/application/push-watch-job.ts) 在两个组合根注册到 Scheduler，随应用停止。仓储在事务内创建监视行、同步暂停或恢复状态，接收 Push 时再次验证当前令牌和启用状态，并在同一事务写心跳与更新实报时间。扫描仅条件更新未标记的超期行，持久化首次断报时间。列表和详情通过左连接读取[断报摘要](../server/contexts/monitoring/domain/push-watch.ts)，不改写历史执行结果。服务端汇总与页面筛选共用[当前状态分类](../shared/monitor-status.ts)。站内提示条独立于可选通知渠道。

## 故障生命周期

两个组合根都把 MonitorEngine.onBeat 和已有 push-watch-scan 接到 monitoring 上下文。心跳提交后等待回调。每项按心跳 ID 顺序消费，PG 在写心跳前锁定观测行，消费时按观测行、监视行顺序加锁。SQLite 用同步写事务。每次消费在同一事务中执行[状态变更](../server/contexts/monitoring/infrastructure/incident-statements.ts)和推进游标。回调失败时，下一次实报或扫描会补处理仍在保留期内的心跳。暂停、删除和重设规则先在事务内处理剩余事件。

- 2 只推进游标。0 首次打开 down，此后更新次数和最近时间。1 以 recovered 关闭 down。3、暂停、删除分别以 maintenance、paused、deleted 结束未关闭记录。恢复观测本身不会生成恢复事件。
- PG 断报扫描与心跳投影都先锁 monitors 再更新 push_watch。扫描按 ID 升序跳过已锁行，拿锁后复核超期条件，被跳过的观测项留待下一轮。
- 首次扫描超期以 missing_since 打开 missing。重复扫描不累计次数。下次合法实报以 reported 结束断报，即使收到 DOWN。关闭或重新配置提醒以 reconfigured 结束断报。断报不写假心跳。两类故障可并存，不改变卡片汇总口径。
- [复盘用例](../server/contexts/monitoring/application/incidents.ts)通过组合根注入便签写入操作。PG 锁住故障行，便签仓储通过同一 UnitOfWork 使用保存点。SQLite 在 BEGIN IMMEDIATE 内同步写入。写便签和设置 note_id 一起提交或回滚。正文使用普通便签权限，敏感信息检测仅作为提交保护，无法识别所有任意文本中的秘密。

Both runtimes consume committed beats in ID order and reconcile gaps through the existing scheduler. Execution failures and missing reports use separate open records. The cursor advances with incident changes. Review creation and linking share one transaction.

## 跨模块搜索

[搜索上下文](../server/contexts/search/) 只读。两个组合根分别注入执行器，[领域层](../server/contexts/search/domain/query.ts) 校验输入及游标，[应用层](../server/contexts/search/application/search.ts) 按组多取一项判断续页。[适配器](../server/contexts/search/infrastructure/sql-index.ts) 绑定参数并按键集分页，PG 查服务关系表，SQLite 复用 JSON 台账。无新表或迁移。子串匹配在稀疏命中时仍可能扫描整表。邮件只联查本地消息和启用账号，不依赖同步器或阅读器。

[命令面板](../web/components/CommandPalette.tsx) 使用 [useSearch](../web/components/command-palette/useSearch.ts) 防抖 170 ms。切词、切范围、关闭都会使旧请求失效。续页合并须匹配当前组及游标。App 负责页面跳转，邮件定位只初始化选择，不调用写本地已读的列表点击处理器。样式复用主题变量，文案走共享词典。

The [search adapter](../server/contexts/search/infrastructure/sql-index.ts) uses bounded keyset pages on both engines. PostgreSQL reads the services table and SQLite uses the existing JSON ledger. No schema change is required. The palette debounces input, discards stale responses and keeps each cursor independent. Mail selection initializes the reader directly, bypassing the list action that writes local read state.

## 通知投递

monitoring 内部通过两库的故障表触发器，在开单和以 recovered、reported 结束时按订阅写入同一事务。按渠道与事件键唯一，重复更新次数不入队。测试记录单独生成 UUID。两套组合根注册 [notification-delivery](../server/contexts/monitoring/application/notifications.ts)，每 5 秒运行，每轮最多串行处理 20 条。测试模式不启动调度。按渠道先进先出，前一条退避时同渠道后续消息等待。首次重试至少等 30 秒，以后逐次翻倍，同时遵守渠道间隔。

[仓储](../server/contexts/monitoring/infrastructure/notification-store.ts) 条件更新领取，租约 60 秒，按尝试序号和开始时间确认，网络请求不占用数据库事务。优雅停机中断尚未超时的投递时归还租约，撤销本次尝试并清空错误和等待时间。真实超时或传输失败才消耗重试次数。调度器仅保留脱敏后的队列异常摘要。外部已收、进程未确认时可能重投。保存与每次投递重新执行 `resolveProbeHost`，校验所有 DNS 结果。Webhook 使用 `withProbeResponse` 固定连接地址并禁止跟随跳转。内网只允许显式白名单，云平台元数据地址禁止放行。SMTP 仅直连公网 IPv4，用现有 mailparser 锁定的 nodemailer 独立建立 TLS 连接。两者不走探针代理，均不接触 IMAP。

Both runtimes enqueue incident transitions transactionally. A leased scheduler job retries with exponential backoff. Shutdown releases interrupted deliveries without charging a retry unless the deadline has expired. Receivers should deduplicate by source and event key after interrupted delivery. The SMTP adapter is isolated from read-only mail.

## Agent 接入与事务

[身份上下文](../server/contexts/identity/application/agent-access.ts) 执行权限和写入约束。两个组合根都在普通鉴权前挂载独立机器接口与管理会话校验，拦截访问旧路由的 Agent Bearer。CLI 和 stdio 进程只调用 HTTP。查询仅读取获准列，SQLite 服务复用文件台账。便签复用仓储、标签同步与版本触发器。PG 工作单元锁定身份行、检查去重、锁定便签并在同一事务保存回执，SQLite 用同步 BEGIN IMMEDIATE。只读、拒绝、失败及重放另记审计。成功写入的审计行兼作去重凭据，需与便签共同恢复。

Both clients share the [HTTP boundary](agent.md). The identity context enforces scopes and uses narrow projections. PostgreSQL serializes writes per identity with row locks. SQLite uses its synchronous transaction. The note, tags and first successful audit receipt commit together. A version trigger covers legacy writes too.

两个组合根以相同身份规则限制未归档便签和关联文件。允许的 ID 来自显式授权或本身份成功的新建回执。下载先检查当前授权和多对多关系，再调用现有附件路由。上传仅暂存，写便签时复核上传回执和未绑定状态，便签、关联、版本和回执同事务提交。上传存储与回执分两步，进程中断可能留下无回执的孤立文件，需按原键查状态和重试，孤立字节沿用清理策略。

Both runtimes check the note grant and current file link before delegating to the attachment handler. Staging and receipt publication are separate. An interrupted upload can leave an orphan for cleanup. Saving a note commits its links and receipt atomically.

## 收件箱与便签事务

[收件箱](../server/contexts/inbox/) 由两个组合根注入同一用例。身份上下文校验权限，写入时再次检查令牌并读取身份名称。所有者按会话鉴权，使用实例密钥生成回执摘要。机器写沿用 P0 身份密钥和审计唯一键。查询回执依据实际操作校验范围。收件箱标签不参与授权，机器投影省略目标引用。

[领域规则](../server/contexts/inbox/domain/inbox.ts) 对 URL 仅小写协议和主机、去默认端口，保留原路径、查询和片段。URL 指纹为 SHA-256(url:加规范化链接)，文本指纹为 SHA-256(text:加换行归一、去首尾空白后的 SHA-256 十六进制摘要)。[事务适配器](../server/contexts/inbox/infrastructure/inbox-store.ts) 在 PG17 用身份行锁或所有者事务级咨询锁保护首次查重，再锁定箱项。SQLite 同步执行相同步骤。版本检查、普通便签与标签写入、目标回链、成功回执一起提交。转换禁用自动附件绑定，原始正文中的附件路径不关联文件。SQLite 按既有规则调度便签快照。

## 事务中心

任务状态与依赖校验在 tasks 上下文。网页和受限身份共用用例。PG17 写事务先取得依赖图咨询锁再读取前置状态，SQLite 使用 BEGIN IMMEDIATE。递归可达性检查和插边共用同一事务。转换箱项时直接复用现有事务插入任务和活动。任务活动与安全审计分开，回执查询重新检查当前授权。来源和成果为软引用。没有新增后台作业。

## Agent 持久工作队列

[queue 上下文](../server/contexts/queue/) 在两个组合根共用参数化语句序列与任务依赖咨询锁。租约凭证 `leaseProof`（`pfl_`）仅在首次领取响应返回一次，库内与回执仅存 SHA-256 哈希并在日志中脱敏；幂等重放与 `operation_status` 绝不续签过期租约或复活旧权限。单任务通过部分唯一索引强制至多一个活跃租约，所有队列写入在事务内重校验 DB 时钟、`fencing_epoch`、授权、任务状态与前置依赖。到期扫描（`queue_lease_expiry_scan`，15s）只命中部分索引，默认将超时尝试标为 `unknown` 等待人工恢复，仅在显式 `safe_readonly`/`idempotent` 策略、开启 `queueAutoRetry` 且未超上限时有限自动重入队。
