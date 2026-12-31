# 发布手册

[总控台](README.md) · [贡献约定](../CONTRIBUTING.md) · [测试步骤](../tests/README.md)

0.15.1 为 0.15.0 之后的补丁版本（范围 `3b39087..d52ed65`：修复 `integrations/kettu-channel/plugin.json` 文案超出 Kettu 0.2.1 `PLUGIN_BOT_CHANNEL_LIMITS` 字符上限导致无法安装，`connection.help.en` 427→281、`extensions.description.en` 301→252，并在 `test/channel.test.mjs` 新增清单长度回归测试；权限、`capabilities`、`roles` 与连接字段语义不变，真机 Channel 派单验收待 0.15.1 部署后补测，0.15.0 引入的 MVP 及已知限制详见 [CHANGELOG](../CHANGELOG.md)），从 0.15.0（或 0.14.0 / 0.13.1 / 0.13.0 / 0.12.1）升级**无新增迁移**，迁移终点保持 PG17 `0018_db_perf_indexes`（0001–0018 共 18 项迁移）、SQLite `v28`，合计仍为 **64 张业务表、40 条 `IDENTITY` 序列、28 张高水位表**（历史 0.12.1–0.15.0 均为 `0018_db_perf_indexes` / `v28`；0.11.0–0.12.0 为 `0017_note_scope` / `v27`，17 项，64 / 40 / 28；0.10.0 基线保持 63 / 39 / 27；0.9.0 保持 52 / 31 / 17）；核对口径见[升级手册](upgrade.zh.md)。

## 版本与镜像

根 [package.json](../package.json) 的 `version` 是应用版本，使用不带 `v` 的三段数字。服务端 [构建信息](../server/shared/infrastructure/build-info.ts) 和桌面打包共用该值。版本号表示源码的发布目标，实际部署还需核对提交。

当前目标镜像为 `pinfolio:0.15.1-ssh`。

[Rust 预览版配置](../desktop-rs/tauri.conf.json)引用根包，[构建脚本](../desktop-rs/run.mjs)将同一版本传给 `TAURI_CONFIG` 和 NSIS 打包命令。[Cargo.toml](../desktop-rs/Cargo.toml) 中的 crate 不发布，保留 Cargo 默认版本。升版只更新版本来源，Windows 实测按下文[单独复核](#rust-预览版复核)。

`deploy/pg17/` 下的示例和模板随当前发布版本更新，与根 `package.json` 保持同步。模板标题统一省略应用版本号，Compose 示例的应用镜像标签使用根包版本。[版本一致性测试](../tests/unit/release-version.test.mts)校验模板标题和镜像标签。

- 自建 SSH 镜像使用 `pinfolio:X.Y.Z-ssh`。从同一提交构建 `pinfolio:X.Y.Z-base`，传入 `PINFOLIO_COMMIT` 和 `PINFOLIO_BUILD_TIME`。用部署侧的 `Dockerfile.ssh` 构建时显式指定 `--build-arg BASE_IMAGE=pinfolio:X.Y.Z-base`。[PG17 示例](../deploy/pg17/compose.pg17.example.yml) 使用本地 SSH 镜像，切换前确认目标主机已有对应架构的镜像。
- 公开发布使用 Git 标签 `vX.Y.Z` 和 GHCR 标签 `:vX.Y.Z`。[服务发布工作流](../.github/workflows/release.yml) 不构建 SSH 层。只部署自建镜像时无需推送 Git 标签。

## 发版步骤

1. 从最新 dev 切出发布分支，在仓库根用 Node 24 执行 `node tools/bump-version.mjs X.Y.Z --dry-run`，确认文件清单后去掉 `--dry-run`。[脚本](../tools/bump-version.mjs)同步根包、本页目标镜像、PG17 示例、双语部署和升级指南、双语 README，并在[日志](../CHANGELOG.md)的「未发布」区之后插入待发布条目。同版本重跑不覆盖正文，降级、前导零和定位失败会报错。
2. 替换整条 `TODO(pinfolio-release)`，人工选取本次变更，核实迁移和回滚说明。运行 `node --test tests/unit/release-version.test.mts tests/unit/bump-version.test.mts` 和 `node tools/release-notes.mjs vX.Y.Z --for-release` 检查版本与[发布正文](../tools/release-notes.mjs)。发布后按 `## [x.y.z] - YYYY-MM-DD` 记录实际日期，历史日期无法确认时只记已知发布状态。
3. 按[测试步骤](../tests/README.md)从干净检出执行冻结安装、类型检查、单测、构建、隔离 CI 端到端测试和[文档复检](doc-check.md)。提交 PR，检查 CI 后合入 dev，记录合入提交，等待该提交的分支 CI 通过。标签推送不会重跑分支 CI。
4. 仅在获准公开发布后，对核准的合入提交执行 `git tag vX.Y.Z <SHA>` 和 `git push origin refs/tags/vX.Y.Z`。服务工作流在推镜像前校验版本、标签和说明，拒绝空正文或遗留占位符。镜像成功后由[发布脚本](../tools/github-release.mts)创建或更新同标签的 GitHub Release，重跑会覆盖正文。核对双架构镜像、Release 正文与桌面安装包。预发布标签须另有同名日志段落，且仍会更新 latest。
5. os 单独部署。按[升级清单](upgrade.zh.md)核对内网目标与代理，备妥数据、主密钥及旧镜像。按上文从同一 SHA 构建 SSH 镜像。从 0.15.0、0.14.0、0.13.1、0.13.0 或 0.12.1 升级到 0.15.1 **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`、SQLite `v28`；0.15.1 仅修复独立可选 Kettu Bot Channel 插件的 manifest 文案长度并新增回归测试，不改服务端/前端/数据库且不随镜像启用）；从 0.12.0、0.11.1 或 0.11.0 升级到 0.15.1 需应用 PG17 [0018_db_perf_indexes](../server/db/pg/migrations/0018_db_perf_indexes.sql)（SQLite `v28`，仅增删索引与设置 PG 表级 `autovacuum` 参数）；从 0.10.3 / 0.10.2 / 0.10.1 升级需应用 PG17 [0017_note_scope](../server/db/pg/migrations/0017_note_scope.sql) 至 [0018_db_perf_indexes](../server/db/pg/migrations/0018_db_perf_indexes.sql)（SQLite v27–v28）；从 0.10.0 升级需应用 PG17 [0016_inbox_upload_intents](../server/db/pg/migrations/0016_inbox_upload_intents.sql) 至 [0018_db_perf_indexes](../server/db/pg/migrations/0018_db_perf_indexes.sql)（SQLite v26–v28）；从 0.9.0 升级需应用 PG17 [0011_relations](../server/db/pg/migrations/0011_relations.sql) 至 [0018_db_perf_indexes](../server/db/pg/migrations/0018_db_perf_indexes.sql)（或 SQLite v21–v28）。从 0.6.6 或更早版本直接升级时，确认所需的 PG17 迁移 [0006](../server/db/pg/migrations/0006_inbox.sql) 至目标终点齐备。在部署目录更新应用镜像后执行 `docker compose up -d --no-deps --no-build --pull never pinfolio`，保留 PG 容器并按下节验收。标签工作流不会登录 os。

## Release steps

1. Branch from current dev. With Node 24, run `node tools/bump-version.mjs X.Y.Z --dry-run`, review the targets and rerun without `--dry-run`. Replace the entire `TODO(pinfolio-release)` bullet in [CHANGELOG](../CHANGELOG.md) with the changes and upgrade instructions. Leave unrelated entries under 未发布.
2. Run `node --test tests/unit/release-version.test.mts tests/unit/bump-version.test.mts` and preview the body with `node tools/release-notes.mjs vX.Y.Z --for-release`. Follow the [test guide](../tests/README.md) and [documentation checks](doc-check.md), open a PR and merge into dev after CI passes. Wait for CI on the merged SHA.
3. With approval for a public release, run `git tag vX.Y.Z <SHA>` and `git push origin refs/tags/vX.Y.Z`. Tag pushes trigger separate service and Electron workflows. The service validates the tag and notes, publishes amd64 and arm64 images to GHCR under the tag and `latest`, then creates or updates the GitHub Release from that section. Reruns replace the body. Prereleases need a matching section and also update `latest`. Verify both architectures, notes and desktop assets.
4. Deploy to os separately. Follow the [upgrade guide](upgrade.md), keep backups and the previous image, build the SSH image from the same SHA and recreate only the application container. Verify `/api/health`, PG17 `/api/ready` and authenticated `/api/system/status` (version, commit, UTC build time, database and schema). Upgrading from 0.15.0, 0.14.0, 0.13.1, 0.13.0 or 0.12.1 to 0.15.1 requires no new migrations (0.15.1 only shortens `pinfolio-channel` manifest text to fit Kettu 0.2.1 limits and adds a regression test with no server, UI or database changes). Upgrading from 0.12.0, 0.11.1 or 0.11.0 to 0.15.1 applies PG17 `0018_db_perf_indexes` or SQLite `v28` (index changes and PG17 table-level `autovacuum` settings only); upgrading from 0.10.3, 0.10.2 or 0.10.1 applies PG17 `0017–0018` or SQLite `v27–v28`; from 0.10.0 applies PG17 `0016–0018` or SQLite `v26–v28`; from 0.9.0 applies PG17 `0011–0018` or SQLite `v21–v28`; direct upgrades from 0.6.6 or earlier apply PG17 `0006–0018` or SQLite `v16–v28`. Expect `0018_db_perf_indexes` for PG17 or `28` for SQLite on 0.15.1 (same as 0.12.1–0.15.0; historical 0.11.0–0.12.0: `0017_note_scope` / `27`; 0.10.1–0.10.3: `0016_inbox_upload_intents` / `26`; 0.10.0: `0015_queue_attempts` / `25`). Keep new Agent scopes (`relations:read`, `queue:claim`, `queue:report`), automation rules, URL extraction, task auto-claim/retry, notification channels and `event.v1` webhooks disabled unless explicitly opted in; `notes.scope` grants no Agent access, token issuance requires explicit selection, and subscription `reset` requires an explicit `startMode`. Check probes, notifications and any enabled `event.v1` webhooks against a controlled receiver. Run the [PG17 restore drill](backup-restore.md#pg17-restore-drill) with 0.15.1 on the first new logical backup (`0017` archives from 0.12.0 must be drilled with matching 0.12.0 source). Verify all 64 application tables, 40 sequences and the ID high-water marks for 28 identity tables (historical 0.10.0 archives remain 63/39/27; 0.9.0 archives remain 52/31/17). Review Agent grants, automation runs, queue attempts/receipts, subscription cursors and delivery queues. For [SQLite recovery](backup-restore.md#sqlite-recovery), use `--data-dir` and verify notes, attachments and the service ledger after signing in to an isolated instance. Default extraction only stages files. Record the release date in the changelog.

## 部署验收

1. 确认 `GET /api/health` 返回 200，PG17 还需 `GET /api/ready` 返回 200。登录后查看「设置 → 系统运行状态」或 `GET /api/system/status`，确认 `version` 与根包版本 `0.15.1` 一致。核对 `database` 和 `schemaVersion`，0.15.1 发布基线为 PG17 `0018_db_perf_indexes` / SQLite 数字 `28`（与 0.12.1–0.15.0 相同；历史 0.11.0–0.12.0 为 `0017_note_scope` / `27`，0.10.1–0.10.3 为 `0016_inbox_upload_intents` / `26`，0.10.0 为 `0015_queue_attempts` / `25`）。
2. 复查主动探针的真实心跳和 HTTP 指标采集。若启用[通知渠道](api.zh.md#通知渠道)，向受控接收端试发，核对投递记录为 `sent` 且对端收到。试发接口成功只表示已入队。若已启用 `event.v1` Webhook，另向受控接收端发送测试，核对签名和投递记录。
3. 检查升级后首份备份。PG17 用 0.15.1 对归档的只读副本完成[恢复演练](backup-restore.zh.md#pg17-恢复演练)（`0017` 旧包须用匹配 `0.12.0` 源码演练），核实退出码 0、`restored: true` 和归档摘要，核对 64 张业务表、40 条序列及其中 28 张 `IDENTITY` 表的 ID 高水位（历史 0.10.0 基线为 63 / 39 / 27；0.9.0 为 52 / 31 / 17）。检查自动化规则、队列尝试与脱敏回执、事件订阅游标、Webhook 投递队列、通知队列和 [Agent 授权、审计回执及便签版本](backup-restore.zh.md#agent-恢复)。
4. 使用 SQLite 时按[恢复手册](backup-restore.zh.md#恢复)加 `--data-dir` 还原到独立空目录，隔离启动并登录，核对便签、附件和服务台账。默认解包仅供暂存。

自建 SSH 镜像和新版 GHCR 发布镜像均需核对 `commit` 与构建提交一致、`buildTime` 为对应的 UTC 构建时间。公开工作流在检出后执行 `git rev-parse HEAD`，将提交 SHA 和 UTC 时间分别传给 `PINFOLIO_COMMIT` 和 `PINFOLIO_BUILD_TIME`。轻量标签和附注标签均用 `git rev-parse 'vX.Y.Z^{commit}'` 核对提交。若显示 `dev` 或空时间，检查旧镜像、工作流记录及运行时环境覆盖，不能据此确认提交。

## 工作流边界

| 触发 | 执行内容 |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | master、arch、dev 的 push，PR 和手动运行。仅 dev push 在 test、e2e、pg-integration、docker 成功后发布 linux/amd64 的 edge 和提交标签 |
| [服务发布](../.github/workflows/release.yml) | 推送 `v*.*.*` 构建 amd64、arm64 镜像，发布版本标签和 latest。标签含连字符时 GitHub Release 标为 prerelease，镜像配置仍包含 latest |
| [桌面发布](../.github/workflows/desktop-release.yml) | 推送 `v*` 标签时发布 Electron Windows x64 NSIS 安装包。手动运行仅打包并上传 Actions 产物 |
| [Rust 桌面预览](../.github/workflows/desktop-rs.yml) | 推送 `kettu/33-rust`、相关 PR 或手动运行，验证 Windows 并上传 Actions 产物。无标签触发和发布权限，切换条件见[桌面手册](desktop.zh.md#rust-桌面预览) |

### Rust 预览版复核

1. [Windows 原生工作流](../.github/workflows/desktop-rs.yml)只在推送 `kettu/33-rust`、PR 命中路径过滤器或手动运行时执行。修改根 `package.json` 的升版 PR 符合条件。推送 `dev` 或标签不会自动运行。PR 通常构建临时合并提交，结果仅适用于实际构建的 SHA。
2. 如需复核确切版本，先确认默认分支和目标引用均包含支持 `workflow_dispatch` 的工作流，再针对已有标签执行 `gh workflow run desktop-rs.yml --ref vX.Y.Z`，或将标签换成目标分支名。默认分支尚无该工作流时，先用符合条件的 PR 验证，目标提交的实测保留待验。
3. 下载该次运行的 `pinfolio-rust-windows-x64-<SHA>`。比对 `sizes.txt` 首行的提交与目标 SHA（标签用 `git rev-parse 'vX.Y.Z^{commit}'`）、版本与该提交的根包版本。两项都匹配后，再核对主程序和 NSIS 安装包的字节数和 SHA-256。工作流只上传 Actions 产物。

### Rust preview verification

1. The [native Windows workflow](../.github/workflows/desktop-rs.yml) runs on pushes to `kettu/33-rust`, PRs matching its path filters (including changes to the root `package.json`), or manual dispatch. Pushing `dev` or a tag does not trigger it. A PR usually builds a temporary merge commit. Its measurements apply only to the SHA built.
2. For an exact target, confirm that both the default branch and the target ref contain the workflow with `workflow_dispatch`. Run `gh workflow run desktop-rs.yml --ref vX.Y.Z` for an existing tag or substitute a branch name. If the default branch lacks the workflow, use a matching PR for preliminary checks and leave the target SHA pending verification.
3. Download `pinfolio-rust-windows-x64-<SHA>` from that run. Match the first line of `sizes.txt` against the target SHA (use `git rev-parse 'vX.Y.Z^{commit}'` for a tag) and the root package version at that commit. Then verify the byte sizes and SHA-256 hashes of the executable and NSIS installer. This workflow only uploads Actions artifacts.

### 桌面发布验收

**发布前检查**。推送新标签或重跑前，用[分页命令](#同标签重复记录--duplicate-releases)核对目标标签，含草稿。首次发布可以为零条。已有 Release 时必须只有一条，核对其 ID 后再继续。多条时停止发布，脚本也会列出冲突 ID 并退出。发布后再查一次，确认恰好一条。发布脚本仅支持 github.com，固定使用 `api.github.com` 和 `uploads.github.com`，忽略 `GITHUB_API_URL`。

**手动验收**。在 Actions → Desktop Release → Run workflow 选择含当前工作流的分支（通常为 `dev`）。本版 `workflow_dispatch` 即使指定标签也使用 `--publish never`，不会补发旧版资产。旧标签可能仍使用旧工作流。打包成功即上传 Actions 产物。下载 `pinfolio-desktop-windows`，核对 `pinfolio-Setup-<版本>.exe`、同名 `.exe.blockmap` 和 `latest.yml`，将清单中的版本、路径、大小和 SHA-512 与安装包比对。

**标签发布**。Windows 构建作业只有 `contents: read`。标签推送时先校验版本与发布说明，通过 `--config.extraMetadata.version` 保留预发布后缀。手动与标签构建都用 `pnpm exec electron-builder --win nsis --x64 --publish never`，保留[单一 GitHub 更新源](../electron-builder.yml)。仅标签推送会进入 `publish` 作业，下载本次运行的产物。仅该作业申请 `contents: write`，仅发布步骤接收 `GH_TOKEN`。

**并发与重跑**。镜像和 Windows 构建可并行。`github-release` 与 `publish` 共用仓库内的[并发组](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) `release-${{ github.ref_name }}`，`cancel-in-progress: false`。等两条工作流结束后再重跑，避免新的等待作业挤掉原有等待作业。两边调用[同一脚本](../tools/github-release.mts)，分页查找标签。首个写入者确认 Git 标签存在后创建带 CHANGELOG 正文的 Release，后一个按 ID 更新标题、正文和发布状态，保留附件。创建遇到 422 仅复查一次，只有唯一匹配才更新。

桌面作业按同一 ID 依次上传 exe、blockmap、`latest.yml`。重跑会跳过状态、大小和 SHA-256 全部匹配的文件，替换有差异的同名文件。上传后复查唯一 ID、正文、发布状态及三份资产的 `uploaded` 状态、大小和 SHA-256。先核对构建提交，优先重跑失败的发布作业以复用原产物。两边结束后对照日志中的 Release ID 和镜像提交。本地运行 `node --import tsx --test tests/unit/desktop-release.test.mts tests/unit/github-release.test.mts`，检查打包配置、两种先后顺序与冲突处理。

**原生依赖**。手动、标签和本地打包共用 [`npmRebuild: false`](../electron-builder.yml)。保留 `pnpm install --frozen-lockfile` 和 Electron 安装脚本。桌面客户端连接已有 Web 服务，主进程和更新器都不使用服务端 `ssh2` 的可选扩展 `cpu-features`。若日志出现 `buildcheck.gypi not found`，见[坑 92](pitfalls.md#坑清单)。确认 builder 日志含 `skipped dependencies rebuild`，按[本地验收步骤](desktop.zh.md#windows-打包与升级验收)核对更新源和启动行为。此配置跳过所有依赖的原生重建，桌面新增原生模块前须重新评估 Electron ABI 兼容性。

### Desktop release checks

**Preflight.** Before pushing a new tag or rerunning a release, [list all matching releases](#同标签重复记录--duplicate-releases), including drafts. Zero matches are expected for a new release. If a release already exists, verify its ID and proceed only if it is the sole match. Stop on multiple matches. The script also reports conflicting IDs and exits. Repeat the check after publication and confirm exactly one match. The script supports github.com only. It uses `api.github.com` and `uploads.github.com` regardless of `GITHUB_API_URL`.

**Manual check.** In Actions → Desktop Release → Run workflow, select a branch with the current workflow (usually `dev`). This version of `workflow_dispatch` uses `--publish never` even for a tag and cannot backfill old releases. Old tags may still use an earlier workflow. Artifacts upload as soon as packaging succeeds. Download `pinfolio-desktop-windows` and check `pinfolio-Setup-<version>.exe`, its `.exe.blockmap` and `latest.yml`. Compare the manifest version, path, size and SHA-512 with the installer.

**Tag push.** The read-only Windows job checks the version and notes on tag pushes and preserves prerelease suffixes via `--config.extraMetadata.version`. All builds run `pnpm exec electron-builder --win nsis --x64 --publish never` with the [GitHub update source](../electron-builder.yml). The `publish` job runs only on tag pushes. It downloads this run's artifacts and is the only desktop job with `contents: write`. Only its publishing step receives `GH_TOKEN`.

**Concurrency and reruns.** Builds can overlap. Both publishing jobs share the repository concurrency group `release-${{ github.ref_name }}` with `cancel-in-progress: false`. Wait for both runs to finish before retrying to avoid replacing a pending job. The [shared script](../tools/github-release.mts) checks every page of releases. Either job can create the release with CHANGELOG notes after verifying the tag. The other updates metadata by ID without modifying assets. A 422 on creation triggers one lookup and requires a unique match.

The desktop job uploads the installer, blockmap and finally `latest.yml` to that ID. Reruns skip identical files and replace mismatched namesakes. The final check requires the same unique ID, notes, publication status and three uploaded assets with matching sizes and SHA-256 digests. Verify the commit and rerun the failed publishing job to reuse the original build. Compare both logged IDs and the image commit. Test locally with `node --import tsx --test tests/unit/desktop-release.test.mts tests/unit/github-release.test.mts`.

**Native dependencies.** Manual, tag and local builds share [`npmRebuild: false`](../electron-builder.yml). Keep `pnpm install --frozen-lockfile` and the Electron install script enabled. The desktop client connects to an existing web service. Neither its main process nor its updater uses the server's optional `ssh2` extension `cpu-features`. For `buildcheck.gypi not found`, see [pitfall 92](pitfalls.md#坑清单). Confirm `skipped dependencies rebuild` in the builder log, then check the update source and startup using the [local verification steps](desktop.zh.md#windows-打包与升级验收). This setting skips native rebuilds for all dependencies. Reassess Electron ABI compatibility before adding a native desktop module.

## 发布排障

升版工具先检查写权限并在各文件旁暂存新旧副本，再逐个替换。遇到写入错误时，核对终端列出的已替换文件与回滚结果。若回滚失败，按报出的 `original` 路径恢复对应原件。异常断电或强制终止可能跳过回滚，重试前检查 `git diff` 和残留的 `.bump-*` 目录，保留手工编辑。

If a version bump fails, review the list of replaced and restored files. Recover any failed rollback from the reported `original` copy. After an interruption, inspect `git diff` and remaining `.bump-*` directories before retrying.

### 同标签重复记录 / Duplicate releases

出现 `Release.tag_name already exists`、`Duplicate releases` 或已上传的 blockmap 缺失时，先等写入结束。在仓库根替换下方标签，列出全部同名 ID（含草稿）。`gh release view` 和按标签查询都可能只显示一条。见[坑 93](pitfalls.md#坑清单)。

```sh
gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' --jq '.[] | select(.tag_name == "vX.Y.Z") | {id,draft,prerelease,body,assets:[.assets[] | {id,name,state,size,digest}]}'
```

多条时脚本列出 ID 并停止。先按 ID 备份正文与全部资产，对照核准提交、原 Actions 产物及清单 SHA-512，选定保留 ID。经授权，将同一次构建的完整三件套补到保留记录，核对大小和 SHA-256 后才按 ID 删除多余 Release，保留 Git 标签。确认只剩一条后再补正文、复核发布状态与下载。旧标签重跑仍使用旧工作流，不能靠重跑应用本修复。

For a 422, duplicate IDs or missing assets, wait for writes to finish and list all matches with the command above. A tag lookup can hide duplicates. The script stops on multiple IDs. Back up notes and assets by ID, verify the approved commit, original artifacts and manifest SHA-512, then choose the record to retain. With approval, restore all three files from one build to that ID. Verify sizes and SHA-256 before deleting only the redundant releases by ID. Keep the Git tag. Confirm a single match, restore notes and check publication and downloads. Rerunning an old tag still uses its original workflow.
