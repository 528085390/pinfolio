# pinfolio 文档总控台

[中文入口](../README.zh.md) · [English](../README.md) · [代码导航](code-map.md) · [基线快照](baseline.md) · [复检](doc-check.md)

**阅读顺序**。开发先看 [仓库红线](../AGENTS.md)，按代码导航定位模块，在下表选一个主题真源，再核对右栏实际实现。运维先辨认目标环境，按部署、备份、升级顺序阅读。文档与实现冲突时，以目标提交的代码和配置描述实际行为，保留安全约束，记录差异并修正对应真源。

## 现行真源

一项事实只在归属页维护。代码列给出核对位置。项目协作政策以政策文件为准，代码只表示执行位置。跨主题改动分别同步对应行，其他页面保留导览和链接。

| 主题 | 唯一真源文档 | 代码或执行入口 |
| --- | --- | --- |
| 工作区操作红线 | [AGENTS](../AGENTS.md) | [隔离入口](../tests/run.mjs)、[Windows 管理脚本](../tools/pinboard.ps1) |
| 模块边界与设计约束 | [架构](architecture.md) | [createApp、startServer](../server/app.ts)、[App](../web/App.tsx) |
| 用户功能与行为 | [功能](features.zh.md) | [PATHS](../web/lib/paths.ts)、[页面](../web/pages/) |
| API、权限与响应 | [HTTP 契约](api.zh.md) | [挂载表](../server/app.ts)、[authMiddleware](../server/auth/middleware.ts)、[鉴权路由](../server/auth/routes.ts) |
| Agent 权限、CLI 与 MCP | [接入指南](agent.zh.md) · [English](agent.md) | [Agent 路由](../server/contexts/identity/interfaces/http/agent-route.ts)、[CLI](../tools/pinfolio.mjs)、[MCP](../tools/pinfolio-mcp.mjs) |
| 可选 Kettu 本地调度器 | [安装与恢复](../integrations/kettu-dispatcher/README.zh.md) · [English](../integrations/kettu-dispatcher/README.md) | [插件入口](../integrations/kettu-dispatcher/sh.kettu/main.js)、[隔离双库验收](../integrations/kettu-dispatcher/checks/dual.mjs) |
| 可选 Kettu Bot Channel（MVP） | [安装与说明](../integrations/kettu-channel/README.zh.md) · [English](../integrations/kettu-channel/README.md) | [插件入口](../integrations/kettu-channel/sh.kettu/main.js)、[单元测试](../integrations/kettu-channel/test/channel.test.mjs) |
| 录入字段与标签 | [录入](adding-assets.md) | [资产](../server/routes/assets.ts)、[便签](../server/routes/notes.ts)、[extractTags](../server/contexts/notes/domain/tags.ts)、[便签标签栏](../web/pages/notes/FilterBar.tsx)、[成果标签回归](../tests/e2e-agent-result-tags.mjs) |
| 首次部署、服务端变量、存储与巡检 | [部署](deploy.zh.md) | [Compose](../docker-compose.yml)、[监听](../server/app.ts)、[驱动](../server/storage/config.ts)、[宿主巡检](../tools/os-healthcheck.sh) |
| 备份变量、打包与恢复 | [备份恢复](backup-restore.zh.md) | [collectEntries](../server/backup/collect.ts)、[runBackup](../server/backup/run.ts)、[调度](../server/backup/schedule.ts)、[PG17 演练](../tools/restore-drill.ts) |
| Schema 版本、升级回滚 | [升级](upgrade.zh.md) | [MIGRATIONS](../server/migrations.ts)、[表定义](../server/schema/)、[迁移快照](../server/backup/premigrate.ts) |
| PG17 迁移规格与数据字典 | [PG17 迁移规格](pg-migration-spec.md) | [初始 DDL](../server/db/pg/migrations/0001_initial.sql) |
| 桌面选址与使用 | [桌面端](desktop.zh.md) · [English](desktop.md) | [Electron](../desktop/main.ts)、[Rust 预览](../desktop-rs/src/shell.rs)、[Windows 验证](../.github/workflows/desktop-rs.yml) |
| 主机采集与安装 | [采集端](../tools/node-metrics/README.md) | [采集](../tools/node-metrics/node-metrics.sh)、[接入](../server/metrics/onboard.ts)、[轮询](../server/metrics/poll.ts) |
| 本地化 | [翻译](i18n.md) | [共享核心](../shared/i18n/core.ts)、[服务端](../server/i18n.ts)、[扫描](../tools/i18n-scan.mjs) |
| 开发环境、构建与测试 | [测试手册](../tests/README.md) | [脚本](../package.json)、[分组](../tests/run.mjs)、[CI](../.github/workflows/ci.yml) |
| 截图与样例 | [截图](../tools/screenshots/README.md) | [demo-shots](../tools/screenshots/demo-shots.mjs) |
| 版本发布 | [发布手册](release.md) | [版本同步](../tools/bump-version.mjs)、[镜像](../.github/workflows/release.yml)、[桌面](../.github/workflows/desktop-release.yml)、[说明提取](../tools/release-notes.mjs) |
| 贡献与提交 | [贡献指南](../CONTRIBUTING.md) | [PR 模板](../.github/pull_request_template.md)、[CI](../.github/workflows/ci.yml) |
| 文档归属与同步 | [本页清单](#代码变更同步文档检查清单) | [复检方法](doc-check.md)、[PR 模板](../.github/pull_request_template.md) |
| 安全报告 | [安全政策](../SECURITY.md) | [权限实现](../server/auth/)、[密钥实现](../server/secrets/) |
| 社区行为 | [行为准则](../CODE_OF_CONDUCT.md) | [贡献入口](../CONTRIBUTING.md) |
| 许可 | [LICENSE](../LICENSE) | [包元数据](../package.json) |

## 代码变更同步文档检查清单

- [ ] 对 `git diff --name-only` 和暂存区逐项匹配上表。先核对目标分支和提交，不从工作区截图、历史文档或未合并分支推断默认值。
- [ ] 路由改动对照挂载前缀、处理器、鉴权例外、客户端、请求和错误响应。配置改动核对读取位置、优先级、示例和部署注入。新增持久化数据时同时核对升级、备份和恢复。
- [ ] 只改事实归属页。改名或移动时更新本页、代码导航和所有入链。中英文导览同步摘要与链接，不另抄参数表。历史记录不回填新事实，新增历史页须带归档提示和现行相对链接。
- [ ] 对照 [测试手册](../tests/README.md) 和 CI 验证受影响行为。新增文件加入 Git 索引后执行 [文档复检](doc-check.md)，核对归属、相对链接、标题锚点、路由差集和 `git diff --cached`。检查不替代语义审阅。
- [ ] 按 [PR 模板](../.github/pull_request_template.md) 记录代码入口、真源路径和验证结果。无文档影响时写明原因。不得把未运行、失败或仅在另一工作树通过的检查记作通过。

## 索引导览

- [代码导航](code-map.md) 负责从页面追到实现和测试。[疑难定位](faq.zh.md) 与 [选型](alternatives.zh.md) 只提供阅读路径。
- 英文摘要分别指回中文真源。[功能](features.md) · [API](api.md) · [部署](deploy.md) · [备份](backup-restore.md) · [升级](upgrade.md) · [FAQ](faq.md) · [选型](alternatives.md)。归并时以 `5062212` 为原始版本。精简前的双语长文、旧操作示例、测试矩阵和 README 说明可用 `git show 5062212:<原相对路径>` 追溯，例如 `git show 5062212:docs/deploy.md`。
- [截图目录](screenshots/) · [缺陷模板](../.github/ISSUE_TEMPLATE/bug_report.yml) · [建议模板](../.github/ISSUE_TEMPLATE/feature_request.yml)。

## 历史归档

[基线快照](baseline.md) 固定记录当时验收结果。[变更日志](../CHANGELOG.md) 按版本记录，[进展](status-history.md) 按时间追溯，[编号案例](pitfalls.md) 保留代码引用编号。[邮件需求](mail-page-requirements.md) 保留 FR 和决策编号。旧 [架构笔记](history/architecture-5062212.md) 和 [录入模板](history/adding-assets-5062212.md) 从 `5062212` 留存。上述记录和下表属于**历史归档（非现行规范）**。

## 设计与实施记录

先看规格中的决策，再用计划追溯实现。历史方案可能已被替换，例如桌面启动方式与 Kuma 集成。当前入口以 [代码导航](code-map.md) 和相应源码为准。

| 主题 | 规格 | 计划 |
| --- | --- | --- |
| 观测详情抽屉 | [交互设计](superpowers/specs/2026-10-21-monitor-drawer-design.md) | — |
| 开源化 | [总览](superpowers/specs/2026-10-23-pinfolio-oss/00-index.md) · [迁移](superpowers/specs/2026-10-23-pinfolio-oss/01-migrations.md) · [鉴权](superpowers/specs/2026-10-23-pinfolio-oss/02-auth.md) · [密钥](superpowers/specs/2026-10-23-pinfolio-oss/03-secrets.md) · [部署](superpowers/specs/2026-10-23-pinfolio-oss/04-deploy.md) · [备份](superpowers/specs/2026-10-23-pinfolio-oss/05-backup.md) · [旧 Kuma 集成](superpowers/specs/2026-10-23-pinfolio-oss/06-kuma-integration.md) · [工程化](superpowers/specs/2026-10-23-pinfolio-oss/07-oss-engineering.md) · [移动端](superpowers/specs/2026-10-23-pinfolio-oss/08-mobile.md) | — |
| 桌面端 | [Electron](superpowers/specs/2026-10-27-pinfolio-desktop/spec.md) | [实施](superpowers/plans/2026-10-27-pinfolio-desktop.md) |
| 原生观测 | [替换 Kuma](superpowers/specs/2026-11-06-internalize-kuma-native-probe-engine.md) | [实施](superpowers/plans/2026-11-06-internalize-kuma-native-probe-engine.md) |
| 资产与观测、主机关联及快速便签 | [设计](superpowers/specs/2026-11-06-phase1-linkage-and-quicknote.md) | [实施](superpowers/plans/2026-11-06-phase1-linkage-and-quicknote.md) |
| 样式与动效 | [玻璃主题](superpowers/specs/2026-11-09-glass-style-and-motion.md) | — |
| 工程优化 | — | [存储与传输](superpowers/plans/2026-11-09-performance-storage-and-security-hardening.md) · [结构调整](superpowers/plans/2026-11-09-structural-optimization-and-upgrade.md) |
| 便签附件 | [存储设计](superpowers/specs/2026-11-10-note-file-attachments.md) | [实施](superpowers/plans/2026-11-10-note-file-attachments.md) |

## 本地工作区资料

以下路径相对 `E:\bqj`，仅在对应工作区查阅。单独克隆主仓时可跳过。盘点范围为项目文档、模板、历史规格及本地记录，排除第三方依赖、工具发行包、浏览器缓存和运行日志。

- 运维先读根 `AGENTS.md` 的迁移与数据保护说明，`docs/runbook.md` 的本地启停和恢复命令仅作历史记录，现行部署与恢复看上表。根 `README.md` 中的旧自启、转发链路已过时。归档目录 `_archive/20261110-doc-audit/README.md` 登记了旧文档和退役资料。
- 全局出站沿革（历史归档，现行行为见 [API](api.zh.md) 和 [原生策略](../server/monitor/outbound.ts)）按 `REQUIREMENTS-global-outbound-mode.md` → `docs/superpowers/specs/2026-10-27-global-outbound-mode-design.md` → `docs/superpowers/plans/2026-10-27-global-outbound-mode-plan.md` 阅读。`.superpowers/sdd/2026-10-27-global-outbound-mode-plan/` 的 `global-constraints.md`、`progress.md` 和 `task-*.md` 分别记录约束、进度和逐项任务、修复与评审，`task-*.txt` 为评审材料。
- `tmp/pinboard-dev-wt/` 的同名文档对应 dev。独立的 `scratch/pinfolio-audit/` 先读本地 `AUDIT-REPORT.md`，再查该副本的 `AGENTS.md`、`docs/architecture.md` 和测试说明。其余受控 Markdown 均可按上表同名路径查找，内容以各自提交为准。
- `pinboard/SNAPSHOT.md`、`pinboard/SNAPSHOT-MONITORS.md` 为本地生成物，分别记录便签与资产、观测项。审计仓、`pinboard/.worktrees/kuma/` 和 `scratch/task9-polish/` 下的旧快照仅留档。勿手改、提交或据此判断线上状态。
- `pinboard/docs/` 下被忽略的个人资料不随仓库分发。`pinboard/tmp/` 的 `*contrib.md`、`awesome.md`、`promotion-drafts.md` 是投稿资料，`pit-*.md`、`status-entry-*.md`、`summary-*.md` 是整理草稿，`sdd/glass-style-and-motion/` 存动效进度、任务与报告。`scratch/tmp/` 的 `*summary.md` 和 `sum[A-E].md` 是临时摘要。


### 跨仓核验边界

- 工作区根不是 Git 仓库，工作树顶层 docs 指回共享目录。根 README 的本机常驻、自启与旧转发说明不能用于当前生产。根 AGENTS 的保护规则继续适用，部署时间、观测数量和镜像名只是当时记录。生产信息需在目标实例核实。
- `scratch/pinfolio-audit` 的 35 份受控 Markdown 按 `77dc30d` 归档。该仓 `server/index.ts` 直接挂载 `server/kuma/routes.ts`，`web/App.tsx` 为七页，`server/migrations.ts` 到 v2。该仓 README、API、运维和测试说明只能解释旧实现。两份 README 引用本地生成的 SNAPSHOT，干净检出不会自带。独立仓库不接受主仓文档作为其运行指令。
- `tmp/pinboard-dev-wt` 的 54 份受控 Markdown 属于另一分支。`0fa2122` 的附件限制与上传队列只适用于对应代码。在该工作树发现 5 处缺失引用，分别为 AGENTS 的上级路径、两份 README 的本地 SNAPSHOT、architecture 和 status-history 中多写一层 docs 的路径。这些引用归该工作树维护，不能用当前分支的复检结果代替。
