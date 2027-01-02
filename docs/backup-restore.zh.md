# 备份与恢复

[总控台](README.md) · [打包实现](../server/backup/collect.ts) · [计划任务](../server/backup/schedule.ts) · [远端驱动](../server/backup/remote.ts)

[桌面随手记](desktop.zh.md)未同步的本地草稿不在服务端备份中。

备份包可能同时包含凭据密文和密钥文件，也含邮件缓存与个人内容。按敏感数据保护整个包，不要提交或公开传输。

以包内清单核对具体文件。**标准包已包含有效的服务部署台账（`data/services.json`）**；缺失或损坏时会在清单 `ledger` 字段显式标记未入包，实际位置见 [服务台账配置](deploy.zh.md#运行参数)。使用 `PINBOARD_SECRET` 时仍须另存该密钥。

## 包里有什么

| 成员 | 内容 | 什么时候有 |
|---|---|---|
| `pinboard.db` | 库的一致性快照（`node:sqlite` 的 `backup()`，WAL 下不用停服；含便签、资产、观测项定义与心跳数据） | SQLite 包 |
| `pg-snapshot.json` | PostgreSQL 逻辑快照、迁移记录与序列 | PG17 包 |
| `heartbeats-YYYYMMDD.csv.gz` | 当天打包时已有的观测心跳 | 当天查到心跳时 |
| `monitors.json` | 观测项定义摘要，含 id、名字、类型、间隔与目标 | 查到观测项时 |
| `data/metrics.json`、`data/secret.key`（兼容旧文件 `data/kuma-pass.txt`） | 主机采集配置 / **主密钥** | 存在才打 |
| `data/services.json` | 有效服务部署台账（JSON 合法时入包） | 存在且有效时打 |
| `monitor-links.json`、`monitor-actions.json`、`host-services.json`、`quick-links.json` | 优先取数据目录，其次取进程工作目录 | 存在才打 |
| `data/uploads/<id>.<ext>` | **本地**附件原件（图片 / 视频 / 音频 / 其它文件） | 存在才打 |
| `manifest.json` | 每个成员的名字 / 大小 / sha256 + 生成时间 + 实例 id + `ledger` 状态 + `external` 外部对象清单 | 每次 |

> 对象存储只备份库中引用，需另行复制桶内对象，恢复时按 [存储配置](deploy.zh.md#运行参数) 核对桶与前缀。自定义配置路径需自行核对是否在清单中。

## 自动与手动

- 自动：SQLite 与 PG17 均按服务进程的本地时区计算下一次整点。修改环境变量后重启进程，核对页面显示的时区和小时。
- 手动：备份页「立即备份」；或命令行

运行前核对当前进程的数据目录、密钥与目标库配置，以下 node 命令不自动加载 .env。

```powershell
node dist/server.js --backup            # 两个目的地都跑（按已配置的）
node dist/server.js --backup --local    # 只打本机包
node dist/server.js --backup --remote   # 只传远端库，仅 SQLite 主库支持
```

裸机开发模式（没有 `dist/server.js`）用 `pnpm start -- --backup` 或 `node --import tsx server/index.ts --backup`。

环境变量：

| 变量 | 默认 | 作用 |
|---|---|---|
| `BACKUP` | `1` | `0` 关闭定时任务和本地写包（含 PG17 CLI），仍可查看、下载已有包。SQLite 手动远端另按配置执行。`off`、`false`、`no` 只停定时任务 |
| `BACKUP_HOUR` | `3` | 服务进程本地小时（0–23），非整数或越界回退到 3 |
| `BACKUP_KEEP` | `14` | 同一目录中两类默认归档合计保留的份数，建议设为正整数 |
| `BACKUP_DIR` | `<data>/backups` | 本机包目录，不改变迁移前快照路径 |
| `BACKUP_REMOTE_MAX_MB` | `512` | 远端数据库单行 BLOB 上限（MB），超限明确报错 |

### 核对备份页

「上次本机操作」显示最近一次有终态记录的本机运行开始时间，失败时保留错误摘要。「最近成功文件」是历史记录，删除归档不会改写历史。当前能下载哪些文件以目录列表为准。目录读取失败时文件数未知，仍可查运行结果。事件中心仅为失败生成 `backup.failed`，可用 [API](api.zh.md#备份) 的 `runKey` 核对。SQLite 单独上传远端不改本机结果。

打开清单后按成员判断包类型。只有 `pinboard.db` 时可复制 SQLite 独立目录恢复命令，只有 `pg-snapshot.json` 时可复制 [PG17 只读预检和隔离演练命令](#pg17-恢复演练)。两者均无、重复或并存时先核对原包。复制的路径以 `data/backups/` 为例，请改成可信副本的实际位置。清单只说明列出了哪些成员，不能证明恢复成功。请独立核对服务台账、外部对象和解密能力。

### 本机归档保留

SQLite 与 PG17 的页面、进程内定时器和 CLI 均在本机写包成功后按[保留规则](../server/contexts/backup/domain/core.ts)清理当前目录。PG17 等主包和边车清单都写入成功后才清理，失败不清理旧包。升级前将需要长期保留的归档和清单另存到其他目录。PG17 CLI 只写本机，单独指定 `--remote` 会失败。

- SQLite 的 `pinfolio-20261227-1030.tar.gz` 按进程本地时间解析，PG 的 `pinfolio-pg-2026-12-27T02-30-00-123Z.tar.gz` 按 UTC 解析。本次新包占一份，其余按文件名时间从旧到新删除超额部分。文件修改时间和保留天数不参与判断。需要独立保留的包请另存到其他目录。
- [目录清理](../server/contexts/backup/infrastructure/local-retention.ts)只处理符合上述格式且日期时间有效的普通文件。主包删除成功后才移除对应的 `.manifest.json` 普通文件。目录、符号链接、孤立清单、临时文件、迁移快照和其他名称都跳过。清理不解包校验内容，请为本应用使用独立目录。
- 保留份数向下取整，例如 `1.5` 保留 1 份。SQLite 本机取整后不足 1 或非数字时不清理。PG17 沿用 CLI 的规则，`0`、空值或非数字回退到 14，负数和小于 1 的正数按 1 处理。结果超出安全整数范围时不清理。
- 旧包删除失败时保留对应清单，记录告警并继续处理其他过期包。清理或统计失败不影响已发布备份的成功状态，目录可能暂时超出保留份数。
- 页面本机文件数（`local.count`）统计备份目录下名称不以点开头的所有 `.tar.gz` 普通文件，包括自定义名称，排除目录和符号链接。自动清理只计算符合默认命名和时间规则的归档，因此两项计数可能不同。

命令行 `--backup` 在任一目的地失败时会以退出码 `1` 结束。SQLite 同进程并发触发会被互斥拒绝，打包失败也会持久化到备份状态中供页面查看。

## 远端数据库

仅 SQLite 主库支持以下远端副本功能。PG17 主库不提供远端副本配置、上传、测试或取回，页面隐藏表单。请单独安排归档异地复制和验证。

在备份页右下角「连接远程数据库」里填：类型（MySQL / PostgreSQL）、地址、端口、库名、用户名、密码、表名
（默认 `pinfolio_backups`，只允许字母数字下划线）。点「测试连接」会返回服务端版本，保存后密码加密落盘。

[upload](../server/backup/remote.ts) 在写入前调用 ensureTable 建表，并校验包大小不超过 `BACKUP_REMOTE_MAX_MB`。上传后回读 `size`、`sha256` 与 `OCTET_LENGTH(payload)` 核对实际落盘字节数；多实例共用远端表时清理按 `instance_id` 隔离。[取回接口](../server/routes/backup.ts) 获取文件名和 payload 后直接写入本地备份目录。恢复前应独立核对文件摘要与包内清单。

若 MySQL 报包大小超限，查目标库 max_allowed_packet 和实际归档大小。

## 恢复

以下 A–C 适用于 SQLite 包。PG 包先做 [PG17 恢复演练](#pg17-恢复演练)。

### A. 整机换机（最常见）

1. 保留旧数据目录和密钥，独立核对可信副本的整包摘要。准备 Node 24 和支持 `--data-dir` 的[恢复工具](../tools/restore.ts)。在项目根执行推荐命令，按实际 `BACKUP_DIR` 换包路径。此时保留源实例的 `PINBOARD_DATA`，避免把目标标成当前数据目录。

   ```sh
   pnpm restore -- --backup data/backups/pinfolio-20261226-0300.tar.gz --target data-restored --data-dir
   ```

2. **已校验解包**表示包内清单与普通文件一一对应，大小和 SHA-256 通过。省略 `--data-dir` 只按原路径暂存，`pinboard.db` 与 `data/uploads/` 分居两层。不要用暂存目录启动。需要可运行目录时对原包重跑上面的命令，另选空目标。
3. **已还原可运行目录**表示工具已把 `pinboard.db` 与 `data/` 下的密钥、台账、主机配置和 `uploads/` 放在同一层，并只读检查 SQLite 快照、本地附件大小及已有摘要、已知凭据字段的密文。支持旧包根级同名成员。包根四类配置和审计文件保留在目标根，不写回原工作目录。启动前按实际读取位置核对 `MONITOR_LINKS`、`MONITOR_ACTIONS`、`HOST_SERVICES` 和快捷链接配置。另行恢复外部对象与 S3 配置。
4. **已验证运行时读回**需要实际登录验收。隔离网络和后台投递，取消 `DATABASE_URL`、旧台账路径及口令覆盖，按下文核对密钥。仅在启动新实例时设 `PINBOARD_DATA` 为目标绝对路径。以下为类 Unix 隔离示例，先确认端口空闲。用备份时的密码登录，核对便签数量、正文附件关联及下载字节或 SHA-256、服务和主机部署关系、加密设置与观测项，通过后再切换实例。CLI 不启动服务。

   ```sh
   PINBOARD_DATA="$PWD/data-restored" PINBOARD_TEST_MODE=1 HOST=127.0.0.1 PORT=17981 node --import tsx server/index.ts
   ```

**边界和失败处理**

- 两种模式均要求独立的新目录或空目录，拒绝当前数据根及其子目录、目标链接、已有文件（包括 WAL/SHM）、路径穿越、重复或缺失成员。先在同盘私有目录校验写入，再发布。可运行模式另拒绝未知布局和映射冲突，例如同时有 `services.json` 和 `data/services.json`。无清单的旧包不能自动恢复。退出码 0 表示所选操作成功，1 表示恢复检查或写入失败，2 表示参数、当前数据目录保护或其他异常。
- 台账默认恢复到目标根的 `services.json`（暂存保留原路径）。工具不向清单源地址或环境变量 `SERVICES_FILE` 自动写入。显式加 `--services-file /new/path/ledger.json` 可额外写一份到两个数据根之外的新文件，启动时再指定该路径。原包未采集台账会告警，须单独找回。清单声明存在却缺件、指定导出台账却无文件，或可运行模式遇到损坏台账，均失败。
- 原实例只用环境密钥时，恢复与启动均须提供原 `PINBOARD_SECRET`。可运行模式拒绝环境密钥和包内密钥冲突、缺密钥却有密文或解密失败。无可验证密文会告警。

### B. 只回滚数据库（程序没换）

先省略 `--data-dir` 校验解包到独立暂存目录。停服并保留完整旧目录，在新目录中将快照与匹配的密钥、附件和配置配套，避免混入旧 WAL/SHM。按 A 第 4 步验收。

### C. 从远端库取回

确认本地备份目录存在且可写，检查是否有同名文件。取回后在 `BACKUP_DIR` 对应目录核对文件，再按 A 的第 1–4 步操作。

## secret.key 丢了怎么办

先找与这份数据库匹配的密钥文件或部署密钥。缺少原始密钥时旧密文无法解密，先保留原数据和配置副本，再重新配置受影响的凭据。

## 观测历史（审计）

- CSV 只含打包时已记录的当日心跳。[归档逻辑](../server/backup/local.ts) 在有数据时写入 `data/audit/heartbeats-YYYYMMDD.csv.gz`，同日已有文件不会覆盖。归档独立于 14 份保留策略，不能据此认定全天数据完整。
- 用法：`zcat heartbeats-20261026.csv.gz | head`，或直接用 pandas / Excel 打开（UTF-8，字段里有逗号会加引号）。

## 验收一次备份

1. 备份页点「立即备份」，等状态变绿，记下文件名。
2. 点「清单」按实际配置核对成员和摘要（主包先原子 rename 落盘，边车 `.manifest.json` 随后最佳努力写入；缺失时自动流式回退只解第一个成员），文件数随附件及配置变化。
3. PG 包按下节执行完整演练。SQLite 包按[恢复](#恢复) A 执行可运行目录恢复和登录读回，便签总数含已归档便签。
4. 若有 CSV，用 CSV 解析器跳过表头，核对记录数与时间范围。

## PG17 恢复演练

在可信的本机用普通用户操作。准备与备份迁移版本匹配的源码、Node 24 和 `pnpm install --frozen-lockfile`。在仓库根开干净终端，使用私有临时目录，确保有空间容纳临时数据库和 WAL。PG 恢复器流式解压本项目生成的包，首成员必须为不超过 16 MiB 的 `manifest.json`。按清单声明的大小加 tar 头、填充与两个结束块计算解压上限，未压缩 tar 最大 1 GiB。拒绝链接、越界成员和多余尾块。已校验成员、解析后的快照和数据库回读数据仍占内存，需预留余量。

本机包直接指定路径。生产包仅使用已完成的只读副本，通过受控渠道带到本机或挂载只读目录，核对独立保存的归档 SHA-256 后再演练。内嵌清单只能校验成员与包内声明相符。勿将生产连接、密钥、数据卷或应用环境带入演练机，无需在生产执行命令。

```powershell
$archive = 'D:\readonly\pinfolio-pg-sample.tar.gz'
Get-FileHash -Algorithm SHA256 -LiteralPath $archive
node --import tsx tools/restore-drill.ts --backup "$archive" --dry-run
# 预检退出码为 0 后，在同一干净终端运行
$env:PG_BIN_DIR = 'C:\Program Files\PostgreSQL\17\bin'
node --import tsx tools/restore-drill.ts --backup "$archive"
$LASTEXITCODE
```

- [预检与演练入口](../tools/restore-drill.ts) 只读指定的逻辑包，检查内嵌清单、成员大小及 SHA-256、快照格式、实例与时间、业务表集合、迁移版本及 SQL 摘要。**0.11.0–0.12.0**（0.11.1 与 0.12.0 无新增迁移，含 `0011_relations` 至 `0017_note_scope`）要求 0001–0017 及对应摘要；**0.12.1–0.16.4**（0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 与 0.16.4 均无新增迁移）要求 0001–0018（含 `0018_db_perf_indexes`，仅涉及索引与表级 `autovacuum` 参数，计数保持 **64 / 40 / 28**）。因演练严格比对整份迁移清单与摘要，用 `0.12.1–0.16.4`（`0018`）代码演练 `0017` 旧包会在预检与完整演练中报 `migration-mismatch`，`0017` 旧包请用匹配的 `0.12.0` 源码演练；`restorePgBackup` 仍兼容将 `0017` 快照恢复到已迁移至 `0018` 的目标库。历史 **0.10.1–0.10.3**（0.10.2 / 0.10.3 无新增迁移，含 `0016_inbox_upload_intents`）要求 0001–0016。历史 0.10.0 基线要求 0001–0015（63 表 / 39 序列 / 27 高水位）；历史版本 0.9.0 可演练恢复 0.7.0–0.9.0 的逻辑备份，要求完整的 0001–0010 迁移及匹配的 SQL 摘要（52 表 / 31 序列 / 17 高水位）；中间基线 `0011` 为 54 / 32 / 20，`0012` 为 56 / 34 / 22，`0013–0014` 为 61 / 38 / 26。若此前因 `event_publish_state` 种子行冲突报 `restore-failed`，可用匹配的 0.7.1–0.9.0 对同一归档重新演练。旧包请按对应代码和恢复手册另行核验。`--dry-run` 不要求安装 PG，也不建库，报告中的行数来自快照。
- 完整演练要求 `PG_BIN_DIR` 指向含 `postgres`、`initdb`、`pg_ctl` 的 17.x 目录。Linux 可用 `export PG_BIN_DIR=/usr/lib/postgresql/17/bin`。不读取 `.env`，不接受 `--target` 或连接参数，拒绝继承 `DATABASE_URL`、`TEST_DATABASE_URL`、`PGDATA`、`PGHOST` 等目标设置。[临时集群](../tools/drill-cluster.ts) 使用随机回环端口、随机角色、SCRAM 口令和独立 schema，核对版本与目录后才写入。恢复后查实际表集合，**0.12.1–0.16.4**（含 `0018_db_perf_indexes`）、0.11.0–0.12.0 发布基线含 `0017_note_scope`（Issue #39，仅向 `notes` 追加 `scope` 列与索引）与 0.10.1–0.10.3 基线同样回读 **64 张业务表**（历史 0.10.0 基线为 63 张业务表 / 39 条序列 / 27 张高水位表），比对行数、逐表 SHA-256 和迁移记录，检查 **40 条序列**校准结果。其中 [`PG_HIGH_WATER_IDENTITY_TABLES`](../server/db/pg/verify-migration.ts) 列出的 **28 张表**取现存最大 ID 与源序列已用上界的较大值，删除尾行后仍保留高水位。正常退出或检查失败均停库并删临时目录。
- 成功时 stdout 输出单行 JSON，退出码 `0`。预检与完整演练都返回本次读取的整包摘要 `archiveSha256`，应与独立记录一致。自动验收还应要求 `restored: true`，并检查 `postgres`、`migrations`、`tables`、`counts`、`checksums`、`sequences` 和 `externalObjects`。失败看 stderr 的 `error`，`1` 表示校验、运行或清理失败，`2` 表示参数错误或拒绝外部目标。若遇 `cleanup` 或异常断电，按本次用户、时间及进程目录核对系统临时目录中的 `pinfolio-drill-*` 残留，确认对应临时实例已停止再处理，勿批量清理。报告按敏感数据保管。
- 本次仅恢复数据库，包内附件、密钥和配置只校验成员摘要。桶内字节、密钥解密、应用登录、物理基备和 WAL/PITR 要分别验证。演练无法发现打包前已经缺失的数据。

恢复 0.7.0、0.7.1、0.8.0、0.9.0、0.10.0、0.10.1、0.10.2、0.10.3、0.11.0、0.11.1、0.12.0、0.12.1、0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 或 0.16.4 实例后，先核对项目关联、人工关联、保存视图、自动化规则、队列尝试与回执、Agent 授权和建议，再核对事件发布进度、订阅游标、主机告警规则和 Webhook 队列。恢复出站前将待发和投递中的记录与接收端日志比对，避免重复投递，另行验证原主密钥可用。

## 常见问题

- **定时任务失败**。检查备份页状态与进程日志中的 `[backup]` 行。
- **远端连接超时**。从服务进程所在网络检查地址、监听端口与访问权限。
- **PostgreSQL 报 `relation "pinfolio_backups" does not exist`**：保存配置后先点一次「立即上传」，表是那时建的。

## PostgreSQL 17 逻辑快照与 WAL 归档（0.6.0 / R4-A）

- **断报状态**。导出和还原都在 `monitors` 后处理 `push_watch`。旧快照未包含监视行时保持关闭。声明已应用 0002 的快照若缺失该表，恢复会在清库前拒绝。
- **零外部二进制依赖的逻辑快照**：[pg-backup-collect.ts](../server/contexts/backup/infrastructure/pg-backup-collect.ts) 在单一 `REPEATABLE READ READ ONLY` 事务中导出全部 64 张 PG 业务表（0.9.0 基线 52 表 / 31 序列；0.10.0 历史基线 63 表 / 39 序列；含 `0011_relations` 两表、`0012_inbox_enrichment` 两表、`0013_automation_rules` 三表、`0014_saved_views` 两表、`0015_queue_attempts` 两表及 0.10.1–0.10.3 的 `0016_inbox_upload_intents` 一表；0.11.0–0.12.0 追加 `0017_note_scope` 仅给 `notes` 增列与索引，0.11.1 与 0.12.0 均无新增迁移；0.12.1–0.16.4 追加 `0018_db_perf_indexes` 仅调整索引与表级 `autovacuum` 参数，0.13.0、0.13.1、0.14.0、0.15.0、0.15.1、0.16.0、0.16.1、0.16.2、0.16.3 与 0.16.4 均无新增迁移，计数不变）及 40 条 `IDENTITY` 序列状态为 `pg-snapshot.json`，同时附带兼容 `data/services.json`、`data/metrics.json`、当日心跳 CSV、本地 `uploads/` 与 `manifest.json`（逐成员 SHA-256）。
- **故障与复盘**。先恢复 notes、monitors 和 push_watch，再恢复 incidents、incident_cursor，最后导入心跳并校准序列。声明 0003 的快照缺少任一新表时拒绝清库。旧快照从恢复的心跳最大编号初始化每项游标。核验故障行数、未结束单唯一性、便签回链和消费进度。SQLite 备份随库包含两表。设置页 JSON 导出不能恢复故障历史。
- **独立库恢复验证**：[pg-backup-restore.ts](../server/contexts/backup/infrastructure/pg-backup-restore.ts) 先严格校验 `manifest.json` 与全部成员路径/大小/SHA-256，再于单事务内按拓扑顺序恢复并执行 `setval` 序列校准。
- **生产 WAL 归档与 PITR 模板**（决策 B：RPO ≤ 15 分钟）：位于 `deploy/pg17/`，包含 `postgresql.conf`（`wal_level = replica`、`archive_mode = on`、`archive_timeout = 900`、原子 `archive_command`）、`compose.pg17.example.yml` 与 `pitr-restore.sh`（时间点恢复与过期 WAL 清理）。

## 通知渠道恢复

SQLite v14 整库备份含渠道和投递历史。PG 快照声明 0004 时，若 notification_channels 或 notification_deliveries 缺失，恢复在清空前终止。按故障、渠道、投递记录顺序恢复并校准序列。旧快照无渠道。另行保存同一主密钥。隔离演练时关闭调度或阻断出站，核对两表行数、启停状态、待发队列与历史，再决定何时恢复发送。恢复旧快照可能重发当时尚未确认的事件。

## Agent 恢复

SQLite v15 整库和 PG17 0005 逻辑包包含 agent_tokens、agent_audit 和 notes.version。声明 0005 却缺表、便签版本或便签与附件序列状态时，恢复在清空目标前拒绝。先恢复身份再恢复审计，校准两表自增序列，保留写入回执与版本。旧源没有身份时从空表开始，便签初始版本为 1。SQLite v16 整库与 PG17 0006 包另含收件箱与所有者回执。旧包升级后收件箱为空，不增加旧令牌权限。声明 0006 的包必须包含 inbox_items 与序列，恢复保留已用 ID 上界。客户端明文令牌不随服务端备份。备份本身仍属敏感数据。

仅在隔离环境回读。备份之后撤销的令牌可能重新生效，备份之后的写入和回执也可能丢失。重新开放前用管理会话核对身份、有效期、最后使用与审计，撤销不再可信的授权并重新签发。先核对落库结果再恢复自动重试。

便签和附件的 ID 不得重新分配给其他资源。恢复器按表内最大 ID 和源库已用序列值中的较大者校准这两条序列。核对授权范围、暂存和已绑定文件、note_attachments 关系及原文件摘要。对象存储另行恢复，回执无法证明文件字节可用。

## 事务中心升级与恢复

PG17 0007 和 SQLite v17 增加 tasks、task_dependencies、task_activities。先恢复任务，再恢复依赖和活动。保留任务和活动序列上界，核对任务回执、来源、成果引用及令牌范围。0006 或 v16 备份升级后任务为空，既有授权不扩大。PG 逻辑包必须含三表和两条新增序列，SQLite 整库副本启动时核验表和序列。回滚前停写并保存回执。
