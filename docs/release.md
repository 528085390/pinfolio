# 发布手册

[总控台](README.md) · [贡献约定](../CONTRIBUTING.md) · [测试步骤](../tests/README.md)

## 版本与镜像

根 [package.json](../package.json) 的 `version` 是应用版本，使用不带 `v` 的三段数字。服务端 [构建信息](../server/shared/infrastructure/build-info.ts) 和桌面打包共用该值。版本号表示源码的发布目标，实际部署还需核对提交。

当前目标镜像为 `pinfolio:0.6.3-ssh`。

- 自建 SSH 镜像使用 `pinfolio:X.Y.Z-ssh`。从同一提交构建 `pinfolio:X.Y.Z-base`，传入 `PINFOLIO_COMMIT` 和 `PINFOLIO_BUILD_TIME`。用部署侧的 `Dockerfile.ssh` 构建时显式指定 `--build-arg BASE_IMAGE=pinfolio:X.Y.Z-base`。核对 Compose 的应用镜像，尤其要替换 [PG17 示例](../deploy/pg17/compose.pg17.example.yml) 固定的旧标签。
- 公开发布使用 Git 标签 `vX.Y.Z` 和 GHCR 标签 `:vX.Y.Z`。[服务发布工作流](../.github/workflows/release.yml) 不构建 SSH 层。只部署自建镜像时无需推送 Git 标签。

## 发布前

1. 同步根包版本、本页目标镜像和 [CHANGELOG](../CHANGELOG.md) 的首个版本条目。保留独立的「未发布」区。准备中标注待发布，发布后按 `## [x.y.z] - YYYY-MM-DD` 记录实际日期。历史日期无法确认时只记已知发布状态。运行 `node --test tests/unit/release-version.test.mts` 核对三者，再用 `node tools/release-notes.mjs vX.Y.Z` 预览[发布说明](../tools/release-notes.mjs)。
2. 从干净检出执行冻结安装、类型与单测、构建、隔离 CI 端到端和 [文档复检](doc-check.md)。检查 CI 镜像构建及涉及的桌面流程，不用生产账户或密码跑测试。
3. 核对标签与触发条件。只在明确授权发布后推送目标标签。检查产物、发布说明、安装与回滚，避免把测试标签当作无副作用操作。

部署后在「设置 → 系统运行状态」或登录后访问 `GET /api/system/status`，比对 `version` 与包版本。按镜像来源核对 `commit`。

- 自建 SSH 镜像的 `commit` 应与构建提交一致，`dev` 无法证明提交一致。
- 公开 GHCR 镜像由 `release.yml` 构建，工作流未传入 `PINFOLIO_COMMIT`。运行时未覆盖该值时，`commit` 显示 `dev` 属于预期行为。要确认源码提交，请核对发布标签和对应的工作流记录。

## 工作流边界

| 触发 | 执行内容 |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | master、arch、dev 的 push，PR 和手动运行。仅 dev push 在 test、e2e、docker 成功后发布 linux/amd64 的 edge 和提交标签 |
| [服务发布](../.github/workflows/release.yml) | 推送 `v*.*.*` 构建 amd64、arm64 镜像，发布版本标签和 latest。标签含连字符时 GitHub Release 标为 prerelease，镜像配置仍包含 latest |
| [桌面发布](../.github/workflows/desktop-release.yml) | `v*` 标签或手动运行，在 Windows 检查、构建并用 electron-builder 发布 NSIS x64，另上传安装包、blockmap 和 latest.yml 工作流产物 |

版本标签可能同时触发两条发布工作流。发布前分别确认结果要求，发布后核对镜像与安装包是否对应同一提交。
