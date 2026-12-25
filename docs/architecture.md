# 架构约束

[总控台](README.md) · [功能定位与调用链](code-map.md) · [旧版逐文件笔记](history/architecture-5062212.md) · [编号案例](pitfalls.md)

本页维护模块边界与不变量。目录、函数、调用顺序在代码导航维护，字段和请求协议在 [API 手册](api.zh.md) 与 [录入手册](adding-assets.md) 维护。

| 边界 | 修改时必须保持 | 对照实现 |
| --- | --- | --- |
| 进程与生命周期 | Web 与容器共用入口，CLI 只分派命令。组装、监听和后台任务集中管理，新增任务须能停止。桌面客户端连接已有服务 | [index](../server/index.ts)、[app](../server/app.ts)、[desktop](../desktop/main.ts) |
| 数据与纯逻辑 | 导入数据库模块会立即打开库并迁移。先选数据目录，纯解析、校验、展示逻辑避免导入 db。迁移只追加，每步单独事务 | [数据库](../server/db.ts)、[迁移](../server/migrations.ts)、[升级](upgrade.zh.md) |
| 权限与凭据 | API 统一经过鉴权中间件。变更公开例外要同步接口表和权限测试。凭据处理集中在 secrets，日志与快照勿包含明文 | [鉴权](../server/contexts/identity/interfaces/http/auth-middleware.ts)、[密钥](../server/secrets/)、[报告渠道](../SECURITY.md) |
| 便签与资产 | 两个页面保持独立，保留既有可选引用，不扩展联动。共用标签定义，便签从正文提取，资产显式传入。附件字节与关系元数据分离 | [标签](../server/contexts/notes/domain/tags.ts)、[组装](../server/hydrate.ts)、[附件](../server/attachments/store.ts) |
| 观测、主机与服务 | 原生引擎负责探针与心跳，指标轮询独立。部署关系登记不创建探测任务。旧 Kuma 导入仅供迁移兼容 | [引擎](../server/monitor/engine.ts)、[指标](../server/metrics/poll.ts)、[台账](../server/contexts/services/infrastructure/json-services-repository.ts) |
| DDD 分层（阶段 11） | 核心业务采用务实四层单向依赖：`interfaces/http → application → domain ← infrastructure`。`shared/domain` 与 `contexts/*/domain`、`application` 严禁依赖 `hono`、`node:sqlite`、`node:fs`、`db.ts`、外层实现或其他上下文；旧路径保留薄兼容门面 | [共享内核](../server/shared/domain/errors.ts)、[守卫单测](../tests/unit/ddd-architecture-guard.test.mts) |
| 邮件 | IMAP 只读，文件夹锁用 readOnly，禁止 STORE。列表与正文走本地缓存，已读标记只写本机表，邮件内容按不可信 HTML 处理 | [连接池](../server/mail/pool.ts)、[缓存仓库](../server/mail/repo.ts)、[阅读器](../web/components/MailReader.tsx) |
| 前端 | 页面 URL 集中定义。共享宽度与紧凑卡片尺寸不在各页重复维护。文案遵守 [翻译约定](i18n.md) | [路径](../web/lib/paths.ts)、[设计变量](../web/styles/tokens.css)、[卡片](../web/styles/assets.css) |
| 数据保护 | 快照只供阅读。变更存储位置时核对打包和恢复清单，新增外部数据源要说明如何单独备份 | [收集器](../server/backup/collect.ts)、[备份手册](backup-restore.zh.md) |

历史文件中的「别改成 X」保留原始原因。遇到冲突，先核对本表对应实现与 [仓库红线](../AGENTS.md)，并在改动中补齐仍适用的约束。
