# 升级、迁移与回滚

[总控台](README.md) · [部署](deploy.zh.md) · [恢复](backup-restore.zh.md)

## 升级到 0.16.4

**升级前先备份**。先按下文检查归档保留规则，再停写并按[恢复手册](backup-restore.zh.md)备份数据库、配置和附件，单独保管主密钥和旧镜像。在隔离环境阻断通知投递和 Agent 访问，用与备份迁移记录匹配的代码验证恢复，再在副本上演练升级。

**从 0.16.3 升级**到 `pinfolio:0.16.4-ssh` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），升级后核对 **64 张业务表、40 条 `IDENTITY` 序列及其中 28 张高水位表**（与 0.11.0–0.16.3 及 0.10.1–0.10.3 计数相同；历史 0.10.0 基线保持 63 / 39 / 27，0.9.0 保持 52 / 31 / 17）。项目工作台与协作面板统一 Agent 执行阶段（#58），全局搜索支持 ID 精确命中与类型区分（#57），事件中心将历史失败与当前恢复状态分开并提供后续尝试导航（#59），设置页数据导出按 SQLite/PG17 实际能力展示且不泄露连接信息（#60）。详见 [CHANGELOG](../CHANGELOG.md)。

**从 0.16.2、0.16.1、0.16.0、0.15.1、0.15.0、0.14.0、0.13.1、0.13.0 或 0.12.1 升级**到 0.16.4 同样**无新增迁移**（0.13.0 新增可选调度器插件，0.13.1 修复其慢代理请求超时，0.14.0 增加外部 Agent 执行追踪与标题/历史/脱敏增强，0.15.0 新增可选 Bot Channel 渠道插件 MVP，0.15.1 修复其 Kettu 0.2.1 清单字符上限，0.16.0 交付 Issue #50–#53，0.16.1 交付 Issue #54，0.16.2 修复 Issue #55 和 #56，0.16.3 交付 #635）。

**从 0.12.0 升级**至 0.16.4 需应用 PG17 `0018_db_perf_indexes`（0001–0018 共 18 项）或 SQLite `v28`（删除冗余索引 `idx_host_metrics_host_ts`、新增 5 个查询/部分索引，并设置 PG17 `host_metrics`/`background_jobs`/`incident_cursor` 表级 `autovacuum` 参数；同时包含 0.12.1 的热查询与队列热路径优化）。

**从 0.11.1 或 0.11.0 升级**至 0.16.4 会在 `0017_note_scope` / `v27` 之上应用 PG17 `0018_db_perf_indexes` 或 SQLite `v28`。

**从 0.10.3、0.10.2 或 0.10.1 升级**至 0.16.4 会从 `0016_inbox_upload_intents` / `v26` 应用 PG17 `0017–0018` 或 SQLite `v27–v28`（Issue #39：仅向 `notes` 追加 `scope` 列与索引 `idx_notes_scope_archived`）。0.11.0 安全默认保持严格：`notes.scope` 不授予或撤销 Agent 权限、Web 签发令牌须显式勾选资源且不因项目成员关系自动扩权、事件订阅 `reset` 须显式指定 `startMode`。

**从 0.10.0 升级**时，启动会自动应用 PG17 `0016–0018`（`0016_inbox_upload_intents`、`0017_note_scope` 与 `0018_db_perf_indexes`）或 SQLite `v26–v28`。

**从 0.9.0、0.8.0、0.7.1 或 0.7.0 升级**同样先核验既有基线，再应用 PG17 `0011–0018` 或 SQLite `v21–v28`。0.7.1 修复了 PG17 恢复演练中的 `event_publish_state` 种子行冲突。演练 `0018` 备份（0001–0018）使用 0.12.1、0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 或 0.16.4 代码；因 `restore-drill` 严格校验完整迁移清单与摘要，演练 0.11.0–0.12.0 的 `0017` 旧包须使用匹配的 0.12.0 源码（`0018` 代码演练会报 `migration-mismatch`），更早归档请使用对应版本代码。`restorePgBackup` 仍兼容将 `0017` 快照恢复到已迁移至 `0018` 的目标库。生产清库恢复行为不变。

**SQLite 恢复**。按[恢复手册](backup-restore.zh.md#恢复)加 `--data-dir`，将数据库、本地附件、密钥和台账还原到同一独立空目录。默认仅校验解包，暂存目录不能用作 `PINBOARD_DATA`。仅在启动隔离实例时将 `PINBOARD_DATA` 指向还原目录，登录并核对便签、附件和台账后再切换。

**从 0.6.6 或更早版本直接升级**时，启动先补齐更早的未执行迁移，再执行 PG17 `0006–0018` 或 SQLite `v16–v28`。旧 Agent 令牌不会自动获得新增权限。授权前核对任务、项目、关联和队列范围。事件 Webhook 和自动化规则默认关闭，启用 Webhook 前核对接收端和签名密钥。主机告警只按已启用的规则触发。

启动后按[数据库演进](#数据库演进)核对 `/api/system/status` 的 `schemaVersion`。用首份新 PG17 逻辑备份[演练恢复](backup-restore.zh.md#pg17-恢复演练)，核对 64 张业务表、40 条序列及其中 28 张 `IDENTITY` 表的 ID 高水位。回滚前暂停写入和投递，保留队列、订阅游标和回执；从 0.16.4 回滚至 0.16.3 须将 0.16.3 SSH 镜像（pinfolio:0.16.3-ssh）与对应升级前备份一并恢复。从 0.16.3 回滚至 0.16.2 须将 0.16.2 SSH 镜像（pinfolio:0.16.2-ssh）与对应升级前备份一并恢复。从 0.16.2 回滚至 0.16.1 须将 0.16.1 SSH 镜像（pinfolio:0.16.1-ssh）与对应升级前备份一并恢复。从 0.16.1 回滚至 0.16.0 须将 0.16.0 SSH 镜像（pinfolio:0.16.0-ssh）与对应升级前备份一并恢复；从 0.16.0 回滚至 0.15.1 须将 0.15.1 SSH 镜像（pinfolio:0.15.1-ssh）与对应升级前备份一并恢复；从 0.15.1 回滚至 0.15.0 须将 0.15.0 SSH 镜像（pinfolio:0.15.0-ssh）与对应升级前备份一并恢复；从 0.15.0 回滚至 0.14.0 须将 0.14.0 SSH 镜像（pinfolio:0.14.0-ssh）与对应升级前备份一并恢复；从 0.14.0 回滚至 0.13.1 须将 0.13.1 SSH 镜像（pinfolio:0.13.1-ssh）与对应升级前备份一并恢复；从 0.13.1 回滚至 0.13.0 须将 0.13.0 SSH 镜像（pinfolio:0.13.0-ssh）与对应升级前备份一并恢复；从 0.13.0–0.16.4 回滚至 0.12.1 须将 0.12.1 SSH 镜像（pinfolio:0.12.1-ssh）与对应升级前备份一并恢复；从 0.12.1–0.16.4 回滚至 0.12.0 须将 0.12.0 SSH 镜像（pinfolio:0.12.0-ssh）与对应升级前备份一并恢复（数据库推进至 `0018`/`v28` 后不能仅切回镜像）。回滚至 0.11.1 或 0.11.0 须将对应 SSH 镜像与升级前备份一并恢复。数据库推进至 `0017`/`v27` 后回滚至 0.10.3 不能仅切回镜像，须将 0.10.3 SSH 镜像与对应升级前备份一并恢复。回滚至 0.10.0 同样须将 0.10.0 SSH 镜像与对应升级前数据一并恢复。

## 历史升级至 0.6.6

从 0.6.5 或 0.6.4 升级到 0.6.6 时，启动会执行 PG17 [`0005_agent_access`](../server/db/pg/migrations/0005_agent_access.sql) 或 [SQLite v15](../server/schema/agent-access.ts)，新增 `agent_tokens`、`agent_audit` 和 `notes.version`。已有便签从版本 1 开始，更新时自动递增。从 0.6.3 直接升级会先执行 [PG17 0004](../server/db/pg/migrations/0004_notifications.sql) 或 SQLite v14，新增通知渠道和投递队列，不补发历史事件。

## 授权、备份与部署检查

**Agent 授权**。按[接入指南](agent.zh.md)为每个客户端单独签发限时令牌。省略 `scopes` 只给 `notes:read`，省略 `noteIds` 不开放已有便签。写入必须同时授予读写权限。附件下载须核对便签权限和当前关联。受限令牌不能访问邮件、凭据、备份、删除或运维接口。不要向 Agent 提供全权脚本令牌。

**恢复核验**。按 [Agent 恢复说明](backup-restore.zh.md#agent-恢复)核对授权和回执，保留便签和附件历史已用 ID 上界。恢复旧备份可能使已撤销令牌重新生效，也可能丢失后续写入与回执。回滚前暂停机器写入并保存撤销清单与回执，复核授权和实际写入结果后再恢复访问与重试。

**首次备份前**核对[本机归档保留规则](backup-restore.zh.md#本机归档保留)，将需要长期保留的归档和清单另存到其他目录。SQLite 和 PG17 本机写包成功后，页面、进程内定时器和 CLI 都会合并计算同目录下两种默认命名的归档，清理超额旧包。建议将 `BACKUP_KEEP` 设为正整数，本次新包占一份。PG17 定时器使用进程本地时间的 `BACKUP_HOUR`，`BACKUP=0` 也会禁用 PG17 CLI 本机写包。

切换后按[每日宿主巡检](deploy.zh.md#每日宿主巡检)核对容器名与备份路径，在 Linux Docker 宿主运行 `bash tools/os-healthcheck.sh --json` 获取只读报告。备份时效检查不能代替恢复演练。

**Windows 桌面端**。正式发布和自动更新仍用 Electron。[Rust 预览版](desktop.zh.md#rust-桌面预览)可独立安装，两端会话和草稿各自保存。切换前处理待核对项、同步清空原队列并退出原客户端，避免争用快捷键。不要互拷队列或 Cookie。服务端备份不含[离线草稿](desktop.zh.md#断网随手记)。

按 [Windows 打包与升级验收](desktop.zh.md#windows-打包与升级验收)在独立测试账户中检查覆盖安装后草稿保留、重连同步与去重。

## 升级前核对出站目标

- [ ] 盘点主动观测项、代理服务器、HTTP 配方、公网映射、主机 HTTP 指标源和通知 Webhook。SSRF 防护默认拒绝内网及回环地址，主动探针会记录 `blocked`。按[部署说明](deploy.zh.md#探针目标白名单)在应用进程设置 `PINFOLIO_PROBE_ALLOWLIST`，只放行必需目标。
- [ ] 从应用所在网络核实 DNS。Docker 内网域名需绑定实际 IP，例如 `worker=10.20.0.6`。多个解析结果逐一绑定，容器换址后同步更新。SOCKS5h 也依赖应用侧解析。
- [ ] 将依赖跳转的地址改成最终 URL。HTTP 检查停在第一跳，3xx 计失败。确认 HTTP(S) 代理支持 CONNECT 到目标端口。
- [ ] 在隔离副本中验证试测、真实心跳和指标采集。切换后复查上述结果及 Push 上报。

## 升级与回滚步骤

1. 记录当前镜像或 Git 提交、数据目录和配置。按恢复手册核实可回滚的数据副本。停止旧写入端，保留旧版本和完整数据，先在隔离副本演练。
2. 自建 SSH 部署先确认本机镜像可用，修改应用服务的 `image`，仅重建应用容器。使用根目录 GHCR Compose 时，选择目标 `PINBOARD_TAG` 后运行 `docker compose pull pinfolio` 和 `docker compose up -d pinfolio`，保持卷映射。裸机按目标版本的 [构建步骤](../tests/README.md) 准备好新产物再切换，保持数据目录与主密钥一致。
3. 登录后核对数据条目和已配置的同步任务，按[发布验收](release.md#部署验收)核对版本、迁移、采集、通知与升级后的备份。旧 PG 包使用匹配旧迁移的代码验证。若意外进入首次 setup，先查挂载、环境和库路径，避免误初始化。
4. 回滚时停写并停止投递，保留失败现场和队列副本。按[恢复步骤](backup-restore.zh.md#恢复)在干净目录恢复同一时点的数据、凭据和文件，再用匹配的旧版本启动。迁移前单库快照不含外部文件。若恢复的库含通知队列，按[通知恢复说明](backup-restore.zh.md#通知渠道恢复)核对待发记录后再开放出站，避免重发。

## 数据库演进

0.6.2 和 0.6.3 的基线均为 PG17 `0003` 或 SQLite v13。0.6.4 和 0.6.5 均要求 PG17 `0004` 或 SQLite v14。0.6.6 要求 PG17 `0005_agent_access` 或 SQLite v15。0.7.0、0.7.1、0.8.0 和 0.9.0 均要求 PG17 `0010_event_webhooks_sources` 或 SQLite v20（52 表 / 31 序列 / 17 高水位）；历史基线 `0011_relations`（v21）为 54 / 32 / 20，`0012_inbox_enrichment`（v22）为 56 / 34 / 22，`0013_automation_rules` + `0014_saved_views`（v23–v24）为 61 / 38 / 26。**0.10.0** 历史基线要求 PG17 `0015_queue_attempts`（0001–0015 共 15 项迁移）或 SQLite `v25`，合计 63 张业务表（新增 `queue_attempts`、`queue_receipts`）、39 条序列及 27 张高水位 `IDENTITY` 表（新增 `queue_attempts`）。**0.10.1–0.10.3**（0.10.2 / 0.10.3 无新增迁移）基线要求 PG17 `0016_inbox_upload_intents`（0001–0016 共 16 项迁移）或 SQLite `v26`（Issue #32），合计 **64 张业务表、40 条序列及 28 张高水位表**（新增 `inbox_upload_intents`）。**0.11.0–0.12.0** 发布基线（0.11.1 与 0.12.0 均无新增迁移）要求 PG17 `0017_note_scope`（0001–0017 共 17 项迁移）或 SQLite `v27`（Issue #39：仅向 `notes` 追加 `scope` 列与索引，计数保持 **64 / 40 / 28**）。**0.12.1–0.16.4** 发布基线（0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 与 0.16.4 均无新增迁移）将迁移终点推进至 PG17 `0018_db_perf_indexes`（0001–0018 共 18 项迁移）或 SQLite `v28`（删除冗余 `idx_host_metrics_host_ts`、新增 5 个查询/部分索引，并设置 PG17 `host_metrics`/`background_jobs`/`incident_cursor` 表级 `autovacuum` 参数；计数保持 **64 / 40 / 28**）。`restore-drill` 严格要求迁移清单与摘要一致，故 `0017` 旧包需用匹配的 `0.12.0` 源码演练（`0.12.1–0.16.4` / `0018` 代码演练会报 `migration-mismatch`）；`restorePgBackup` 仍兼容将 `0017` 旧包恢复到已迁移至 `0018` 的目标库。

[db.ts](../server/db.ts) 打开 SQLite 后设置 WAL、外键、busy_timeout=5000，并调用 [migrate](../server/migrations.ts)。版本保存在 `PRAGMA user_version`。迁移按版本递增，单步失败回滚当前事务。只追加迁移，同时检查新库建表和旧库升级。

| 版本 | 引入的迁移步骤 |
| --- | --- |
| v1 | [核心表](../server/schema/core.ts)、旧列补齐和初始标签。新库还执行合并后的 schema |
| v2 | settings、sessions、api_tokens |
| v3 | [附件表](../server/schema/attachments.ts) |
| v4 | [原生观测及心跳](../server/schema/monitor.ts) |
| v5 | 附件类型与存储列补齐 |
| v6 | [邮件列表、正文及同步游标](../server/schema/mail.ts) |
| v7 | 多张便签共用附件（`note_attachments` 多对多表与 `attachments.orphaned_at`，按正文回填） |
| v8 | 心跳记录实际出口（`heartbeats.outbound_mode` / `outbound_result` / `outbound_version`，历史行留 NULL） |
| v9 | 资产到期与状态联合索引（`idx_assets_expires_status`） |
| v10 | 观测项补齐 `retry_interval`（默认 5 秒）与 `show_msg`（默认 0），老库幂等补列 |
| v11 | 新增续费流水 `asset_renewals`（含请求摘要、资产与付款日索引）及按资产和到期日去重的 `renewal_reminders`，随 SQLite 库备份。删除资产保留流水和名称、级联删除提醒，删除便签仅清空关联。回滚到迁移前备份会丢失之后的登记 |
| v12 | 追加 `push_watch` 和断报部分索引，保留旧 Push 的关闭状态。PG17 使用独立迁移 [0002](../server/db/pg/migrations/0002_push_watch.sql) |
| v13 | [故障记录与消费游标](../server/schema/incidents.ts)，PG17 追加 [0003](../server/db/pg/migrations/0003_incidents.sql)。从已有心跳最大编号继续，旧心跳不补单。下一次扫描会处理仍存在的断报。回滚到升级前副本会丢失之后的新记录与复盘 |
| v14 | [通知渠道与投递队列](../server/schema/notifications.ts)，PG17 追加 [0004](../server/db/pg/migrations/0004_notifications.sql)。不回填历史通知。回滚前停止投递，保留主密钥与新队列副本 |
| v15 | [Agent 授权、审计和便签版本](../server/schema/agent-access.ts)，PG17 追加 [0005](../server/db/pg/migrations/0005_agent_access.sql)。回滚前停止机器写入，保留撤销清单和回执，按[恢复说明](backup-restore.zh.md#agent-恢复)复核 |
| v16 | [信息收件箱、去重与转换回执](../server/schema/inbox.ts)，PG17 追加 [`0006_inbox`](../server/db/pg/migrations/0006_inbox.sql) |
| v17 | [任务、依赖与活动记录](../server/schema/tasks.ts)，PG17 追加 [`0007_tasks`](../server/db/pg/migrations/0007_tasks.sql) |
| v18 | [项目关联、进度备注与 Agent 建议](../server/schema/projects.ts)，PG17 追加 [`0008_projects_collab`](../server/db/pg/migrations/0008_projects_collab.sql) |
| v19 | [事件日志、处置状态、订阅与独立游标](../server/schema/events.ts)，PG17 追加 [`0009_events`](../server/db/pg/migrations/0009_events.sql) |
| v20 | [备份运行记录、资产到期版本、主机告警规则与 Webhook 投递](../server/schema/event-webhooks.ts)，PG17 追加 [`0010_event_webhooks_sources`](../server/db/pg/migrations/0010_event_webhooks_sources.sql) |
| v21 | [人工关联与回执](../server/schema/relations.ts)，PG17 追加 [`0011_relations`](../server/db/pg/migrations/0011_relations.sql) |
| v22 | [智能收件箱暂存/归档附件与整理建议](../server/schema/inbox-enrichment.ts)，PG17 追加 [`0012_inbox_enrichment`](../server/db/pg/migrations/0012_inbox_enrichment.sql) |
| v23 | [轻量事件规则引擎（规则、运行与动作）](../server/schema/automation-rules.ts)，PG17 追加 [`0013_automation_rules`](../server/db/pg/migrations/0013_automation_rules.sql) |
| v24 | [个人保存视图与首页自定义组件](../server/schema/saved-views.ts)，PG17 追加 [`0014_saved_views`](../server/db/pg/migrations/0014_saved_views.sql) |
| v25 | [Agent 持久工作队列与租约尝试](../server/schema/queue-attempts.ts)（新增 `queue_attempts`、`queue_receipts` 与 `tasks` 队列列），PG17 追加 [`0015_queue_attempts`](../server/db/pg/migrations/0015_queue_attempts.sql) |
| v26 | [收件箱附件上传意图](../server/schema/inbox-upload-intents.ts)（新增 `inbox_upload_intents`，Issue #32），PG17 追加 [`0016_inbox_upload_intents`](../server/db/pg/migrations/0016_inbox_upload_intents.sql) |
| v27 | [便签项目资料作用域](../server/schema/note-scope.ts)（`notes` 追加 `scope` 列与索引，Issue #39；业务表/序列/高水位数量不变），PG17 追加 [`0017_note_scope`](../server/db/pg/migrations/0017_note_scope.sql) |
| v28 | [数据库性能索引](../server/schema/db-perf-indexes.ts)（0.12.1：删除冗余 `idx_host_metrics_host_ts`、新增 5 个查询/部分索引；业务表/序列/高水位数量保持 **64 / 40 / 28**），PG17 追加 [`0018_db_perf_indexes`](../server/db/pg/migrations/0018_db_perf_indexes.sql) 并设置表级 `autovacuum` 参数 |

有待执行步骤且传入数据目录时，[迁移前快照](../server/backup/premigrate.ts) 对旧版本号大于零的库执行 VACUUM INTO。文件在数据目录 backups 下，匹配 `pre-migrate-v<版本>-<时间戳>.db`，默认留 5 份。版本号为零会跳过。快照抛错时中止升级。

## 事务中心升级与恢复

PG17 0007 和 SQLite v17 增加 tasks、task_dependencies、task_activities。先恢复任务，再恢复依赖和活动。保留任务和活动序列上界，核对任务回执、来源、成果引用及令牌范围。0006 或 v16 备份升级后任务为空，既有授权不扩大。PG 逻辑包必须含三表和两条新增序列，SQLite 整库副本启动时核验表和序列。回滚前停写并保存回执。
