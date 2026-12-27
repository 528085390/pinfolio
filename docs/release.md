# 发布手册

[总控台](README.md) · [贡献约定](../CONTRIBUTING.md) · [测试步骤](../tests/README.md)

## 版本与镜像

根 [package.json](../package.json) 的 `version` 是应用版本，使用不带 `v` 的三段数字。服务端 [构建信息](../server/shared/infrastructure/build-info.ts) 和桌面打包共用该值。版本号表示源码的发布目标，实际部署还需核对提交。

当前目标镜像为 `pinfolio:0.6.4-ssh`。

`deploy/pg17/` 下的示例和模板随当前发布版本更新，与根 `package.json` 保持同步。模板标题统一省略应用版本号，Compose 示例的应用镜像标签使用根包版本。[版本一致性测试](../tests/unit/release-version.test.mts)校验模板标题和镜像标签。

- 自建 SSH 镜像使用 `pinfolio:X.Y.Z-ssh`。从同一提交构建 `pinfolio:X.Y.Z-base`，传入 `PINFOLIO_COMMIT` 和 `PINFOLIO_BUILD_TIME`。用部署侧的 `Dockerfile.ssh` 构建时显式指定 `--build-arg BASE_IMAGE=pinfolio:X.Y.Z-base`。[PG17 示例](../deploy/pg17/compose.pg17.example.yml) 使用本地 SSH 镜像，切换前确认目标主机已有对应架构的镜像。
- 公开发布使用 Git 标签 `vX.Y.Z` 和 GHCR 标签 `:vX.Y.Z`。[服务发布工作流](../.github/workflows/release.yml) 不构建 SSH 层。只部署自建镜像时无需推送 Git 标签。

## 发布前

1. 同步根包版本、本页目标镜像、PG17 示例、双语部署与升级说明、双语 README 和 [CHANGELOG](../CHANGELOG.md) 的首个版本条目。保留独立的「未发布」区。准备中标注待发布，发布后按 `## [x.y.z] - YYYY-MM-DD` 记录实际日期。历史日期无法确认时只记已知发布状态。运行 `node --test tests/unit/release-version.test.mts` 核对版本与镜像，再用 `node tools/release-notes.mjs vX.Y.Z` 预览[发布说明](../tools/release-notes.mjs)。
2. 从干净检出执行冻结安装、类型检查、单元测试、构建、隔离 CI 端到端测试和 [文档复检](doc-check.md)。检查 CI 镜像构建及涉及的桌面流程，不用生产账户或密码跑测试。
3. 按[升级清单](upgrade.zh.md)盘点内网目标和代理，备妥迁移前的数据、主密钥及旧镜像。确认镜像包含 [0004_notifications.sql](../server/db/pg/migrations/0004_notifications.sql)。
4. 核对标签与触发条件。只在明确授权发布后推送目标标签。检查产物、发布说明、安装与回滚，避免把测试标签当作无副作用操作。

## 部署验收

1. 确认 `GET /api/health` 返回 200，PG17 还需 `GET /api/ready` 返回 200。登录后查看「设置 → 系统运行状态」或 `GET /api/system/status`，比对 `version` 与根包版本。核对 `database` 和 `schemaVersion`，PG17 应为 `0004_notifications`，SQLite 应为数字 `14`。
2. 复查主动探针的真实心跳和 HTTP 指标采集。若启用[通知渠道](api.zh.md#通知渠道)，向受控接收端试发，核对投递记录为 `sent` 且对端收到。试发接口成功只表示已入队。
3. 检查升级后首份备份。PG17 用只读副本完成[恢复演练](backup-restore.zh.md#pg17-恢复演练)，核实退出码 0、`restored: true` 和归档摘要，确认通知两表回读通过。

按镜像来源核对 `commit`。

- 自建 SSH 镜像的 `commit` 应与构建提交一致，`dev` 无法证明提交一致。
- 公开 GHCR 镜像由 `release.yml` 构建，工作流未传入 `PINFOLIO_COMMIT`。运行时未覆盖该值时，`commit` 显示 `dev` 属于预期行为。要确认源码提交，请核对发布标签和对应的工作流记录。

## 工作流边界

| 触发 | 执行内容 |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | master、arch、dev 的 push，PR 和手动运行。仅 dev push 在 test、e2e、pg-integration、docker 成功后发布 linux/amd64 的 edge 和提交标签 |
| [服务发布](../.github/workflows/release.yml) | 推送 `v*.*.*` 构建 amd64、arm64 镜像，发布版本标签和 latest。标签含连字符时 GitHub Release 标为 prerelease，镜像配置仍包含 latest |
| [桌面发布](../.github/workflows/desktop-release.yml) | `v*` 标签或手动运行，在 Windows 检查、构建并用 electron-builder 发布 NSIS x64，另上传安装包、blockmap 和 latest.yml 工作流产物 |

版本标签可能同时触发两条发布工作流。发布前分别确认结果要求，发布后核对镜像与安装包是否对应同一提交。
