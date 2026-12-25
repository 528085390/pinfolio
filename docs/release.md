# 发布手册

[总控台](README.md) · [贡献约定](../CONTRIBUTING.md) · [测试步骤](../tests/README.md)

## 发布前

1. 确认目标提交与版本，核对 [package.json](../package.json) 和 [CHANGELOG](../CHANGELOG.md)。按 `## [x.y.z] - YYYY-MM-DD` 写本次条目，用 `node tools/release-notes.mjs vX.Y.Z` 检查 [发布说明提取器](../tools/release-notes.mjs) 对应结果。
2. 从干净检出执行冻结安装、类型与单测、构建、隔离 CI 端到端和 [文档复检](doc-check.md)。检查 CI 镜像构建及涉及的桌面流程，不用生产账户或密码跑测试。
3. 核对标签与触发条件。只在明确授权发布后推送目标标签。检查产物、发布说明、安装与回滚，避免把测试标签当作无副作用操作。

## 工作流边界

| 触发 | 执行内容 |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | master、arch、dev 的 push，PR 和手动运行。仅 dev push 在 test、e2e、docker 成功后发布 linux/amd64 的 edge 和提交标签 |
| [服务发布](../.github/workflows/release.yml) | 推送 `v*.*.*` 构建 amd64、arm64 镜像，发布版本标签和 latest。标签含连字符时 GitHub Release 标为 prerelease，镜像配置仍包含 latest |
| [桌面发布](../.github/workflows/desktop-release.yml) | `v*` 标签或手动运行，在 Windows 检查、构建并用 electron-builder 发布 NSIS x64，另上传安装包、blockmap 和 latest.yml 工作流产物 |

版本标签可能同时触发两条发布工作流。发布前分别确认结果要求，发布后核对镜像与安装包是否对应同一提交。
