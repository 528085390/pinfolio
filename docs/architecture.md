# 架构约束

[总控台](README.md) · [功能定位与调用链](code-map.md) · [旧版逐文件笔记](history/architecture-5062212.md) · [编号案例](pitfalls.md)

本页维护模块边界与不变量。目录、函数、调用顺序在代码导航维护，字段和请求协议在 [API 手册](api.zh.md) 与 [录入手册](adding-assets.md) 维护。

| 边界 | 修改时必须保持 | 对照实现 |
| --- | --- | --- |
| 进程与生命周期 | Web 与容器共用入口，CLI 只分派命令。统一组合根集中装配全部 8 个限界上下文，组装、监听和后台任务集中管理，新增任务须能停止。桌面客户端连接已有服务 | [index](../server/index.ts)、[app](../server/app.ts)、[container](../server/bootstrap/container.ts)、[desktop](../desktop/main.ts) |
| 数据与纯逻辑 | 现有 SQLite 入口导入会立即打开库并迁移；纯路径与时间工具已拆离至 `shared/infrastructure/`，PG17 底座（`server/db/pg/*`）与 `UnitOfWork` 抽象严禁模块导入副作用。迁移只追加，每步单独事务 | [数据库](../server/db.ts)、[路径](../server/shared/infrastructure/paths.ts)、[PG 底座](../server/db/pg/index.ts)、[UoW 契约](../server/shared/domain/unit-of-work.ts)、[迁移](../server/migrations.ts)、[升级](upgrade.zh.md) |
| 权限与凭据 | API 统一经过鉴权中间件。变更公开例外要同步接口表和权限测试。凭据处理集中在 secrets，日志与快照勿包含明文 | [鉴权](../server/contexts/identity/interfaces/http/auth-middleware.ts)、[密钥](../server/secrets/)、[报告渠道](../SECURITY.md) |
| 便签与资产 | 两个页面保持独立，保留既有可选引用，不扩展联动。共用标签定义，便签从正文提取，资产显式传入。附件字节与关系元数据分离 | [标签](../server/contexts/notes/domain/tags.ts)、[组装](../server/hydrate.ts)、[附件](../server/attachments/store.ts) |
| 观测、主机与服务 | 原生引擎负责探针与心跳（禁静默直连），指标轮询独立。部署关系登记不创建探测任务。旧 Kuma 导入仅供迁移兼容 | [引擎](../server/contexts/monitoring/application/monitor-engine.ts)、[指标](../server/contexts/hosts/infrastructure/host-metrics-collector.ts)、[台账](../server/contexts/services/infrastructure/json-services-repository.ts) |
| DDD 分层（阶段 11+12 收官 + R2-A/R2-B/R3-A 异步化） | 全部 8 大限界上下文（`identity` / `services` / `notes` / `assets` / `monitoring` / `mail` / `hosts` / `backup`）采用四层单向依赖：`interfaces/http → application → domain ← infrastructure`。`shared/domain` 与 `contexts/*/domain`、`application` 严禁依赖 `hono`、`node:sqlite`、`pg`、`pg/*`、`pg-pool`、`pg-pool/*`、`node:fs`、`db.ts`、`db/pg/*`、外层实现或其他上下文；全部 `interfaces/http/**` 严禁直接导入 `../infrastructure/`，统一由 `server/bootstrap/container.ts` 注入；原旧路径保留薄兼容门面。R2-A 已完成 `identity`、`assets`、`services`；R2-B 已完成 `notes` 与 `pg-attachments-store.ts`（含 M1 S3 半成品清理、M2 `deleting` 崩溃恢复与阶段 3 逐行隔离、M3 本地路径穿越校验）；R3-A 已完成 `monitoring`（异步化、`PgMonitorRepository` 单条 `DISTINCT ON` + `CROSS JOIN LATERAL` 命中复合索引、`PgOutboundRepository` 单事务与读取异常绝不静默降级 `direct`、`push-route` 请求体前令牌预检）与 `hosts`（异步化、`PgHostsRepository` 单条 `DISTINCT ON`、`PgHostsConfigRepository` 主机配置入库 + `saveHostWithMonitors` 同事务原子建监控 + `metrics.json` 导入/导出往返），过渡期默认组合根仍保持 SQLite 兼容 | [共享内核](../server/shared/domain/errors.ts)、[组合根](../server/bootstrap/container.ts)、[守卫单测](../tests/unit/ddd-architecture-guard.test.mts)、[R2-A 集成测试](../tests/unit/pg-r2a-contexts.test.mts)、[R2-B 集成测试](../tests/unit/pg-r2b-notes-attachments.test.mts)、[R3-A 集成测试](../tests/unit/pg-r3a-monitoring-hosts.test.mts) |
| 服务影响查询 | services 领域定义 ImpactReader。组合根通过 getConfig() 同步读取并缓存本地主机配置，无需轮询预热。其余只读数据包括 SQLite 最新指标与心跳、观测状态和资产关联投影。QueryImpact 使用只读 readLedger，原始 JSON 用于定位容错解析丢弃的行。禁止调用采集器或探针 | [领域端口](../server/contexts/services/domain/impact.ts)、[资产投影](../server/contexts/assets/infrastructure/asset-links.ts) |
| 邮件 | IMAP 只读，文件夹锁用 `readOnly: true`，严禁 `STORE` / `messageFlags*` / `messageDelete` / `append`。列表与正文走本地缓存，已读标记只写本机表，邮件内容按不可信 HTML 处理 | [连接池](../server/contexts/mail/infrastructure/imap-pool.ts)、[同步用例](../server/contexts/mail/application/mail-sync-service.ts)、[缓存仓库](../server/contexts/mail/infrastructure/sqlite-mail-repo.ts)、[阅读器](../web/components/MailReader.tsx) |
| 前端 | 页面 URL 集中定义。共享宽度与紧凑卡片尺寸不在各页重复维护。文案遵守 [翻译约定](i18n.md) | [路径](../web/lib/paths.ts)、[设计变量](../web/styles/tokens.css)、[卡片](../web/styles/assets.css) |
| 数据保护 | 快照只供阅读。流式打包与边车清单、安全 tar 成员路径校验（拒 `\0`/`.`/`..`/穿越）与恢复台账强校验集中于 backup 上下文；新增外部数据源要说明如何单独备份 | [收集器](../server/contexts/backup/infrastructure/collect.ts)、[恢复](../server/contexts/backup/infrastructure/restore.ts)、[备份手册](backup-restore.zh.md) |

历史文件中的「别改成 X」保留原始原因。遇到冲突，先核对本表对应实现与 [仓库红线](../AGENTS.md)，并在改动中补齐仍适用的约束。
