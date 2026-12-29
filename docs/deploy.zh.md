# 部署与服务端配置

[总控台](README.md) · [安装和测试命令](../tests/README.md) · [升级](upgrade.zh.md) · [恢复](backup-restore.zh.md)

本页维护应用运行参数与首次部署步骤。下列地址是程序默认值。本工作区旧库冻结，演练请用独立副本、空数据目录和空闲端口。不要直接启动本机旧实例。外部访问使用 HTTPS 反向代理。

## 首次部署

`deploy/pg17/` 下的示例和模板随当前发布版本更新。[版本一致性测试](../tests/unit/release-version.test.mts)校验模板标题和 [PG17 示例](../deploy/pg17/compose.pg17.example.yml)的应用镜像标签，标签版本与根 `package.json` 保持同步。部署前按[发布手册](release.md#版本与镜像)构建自建 SSH 镜像 `pinfolio:0.10.0-ssh` 或将其导入目标主机。

根目录 Compose 使用公开 GHCR 镜像，标签由 `PINBOARD_TAG` 指定，默认值为 `latest`。部署时记录镜像和提交，发布后核对系统运行状态。

- **Compose**。检查 [docker-compose.yml](../docker-compose.yml) 的镜像标签和卷后，在仓库根运行 `docker compose up -d`。容器监听 `0.0.0.0:7788`，宿主只映射 `127.0.0.1:7788`，命名卷挂到 `/data`。`TZ` 默认 Asia/Shanghai。启用 TLS 时配置域名解析和 `PINBOARD_DOMAIN`，检查 80、443 后用 `docker compose --profile tls up -d` 启动 [Caddy](../deploy/Caddyfile)。额外变量需显式传入服务 environment 或 env_file，Compose 的变量替换与容器环境是两回事。
- **裸机**。按 [环境与命令](../tests/README.md) 安装、构建，先选定数据目录再运行 `pnpm start:dist`。若从源码运行可用 `pnpm start`，静态前端仍需构建。这两条脚本会读仓库根可选的 `.env`，直接运行 `node dist/server.js` 不带同样的加载参数。Windows 自建实例可用 [启动](../start.cmd)、[停止](../stop.cmd) 或 [管理脚本](../tools/pinboard.ps1)，使用前核对脚本端口和实例。
- **验收**。访问目标实例的 `/api/health` 和 `/api/auth/state`，先在受控网络中完成初始设密，再登录检查数据目录、页面和备份状态。未配置指标源时主机接口可能返回 500，见 [FAQ](faq.zh.md)。镜像的启动与健康检查见 [Dockerfile](../Dockerfile)。

- **PG17 备份验收**。首次备份及升级后，取已完成归档的只读副本，在独立本机执行 [恢复演练](backup-restore.zh.md#pg17-恢复演练)。将退出码和报告随备份记录保管。

## 每日宿主巡检

在 os 的 Linux 宿主运行[只读脚本](../tools/os-healthcheck.sh)，需要 Bash、GNU coreutils 和 findutils、awk、Docker CLI，以及读取备份目录和访问本机 Docker 的权限。先核对 Docker 上下文、数据盘挂载、容器名和备份落点。脚本不重启服务、不清理文件、不重置 PG 统计，也不发送告警。

```bash
bash tools/os-healthcheck.sh
PG_CONTAINER=pinfolio-pg17 BACKUP_DIR=/mnt/data/pinfolio-pg/basebackups BACKUP_GLOB='pg-base-*.tar.gz' bash tools/os-healthcheck.sh --json
```

默认输出逐项标注 `OK` 或 `FAIL`，JSON 包含 `ok` 与 `checks` 数组。退出码 0 表示全部通过，1 表示超限、异常或无法采集，2 表示参数或阈值错误。上限取等时通过。默认值见[脚本](../tools/os-healthcheck.sh)。

| 检查 | 可覆盖的环境变量与判定 |
| --- | --- |
| 磁盘 | 根目录和 `DATA_PATH=/mnt/data` 所在文件系统已用比例，`MAX_DISK_PCT=85`。df 不验证挂载身份 |
| 容器 | `pinfolio`、`PG_CONTAINER=pinfolio-pg`、`pinfolio-demo` 均须 running 且 healthy，缺失健康检查也告警。各容器累计重启次数上限 `MAX_RESTARTS=3`。仓库 [PG17 模板](../deploy/pg17/compose.pg17.example.yml) 请改用 `PG_CONTAINER=pinfolio-pg17` |
| PG | 容器内用 `PG_USER=pinfolio`、`PG_DB=pinfolio` 执行 pg_isready 与只读查询，需支持本地非交互连接。`MAX_WAL_FAILURES=0` 比较 pg_stat_archiver.failed_count 自统计重置以来的累计值。历史失败会持续触发，先核对归档恢复情况，再按已确认基线调整 |
| 备份时效 | 默认检查应用逻辑备份，`BACKUP_DIR=/mnt/data/pinfolio/backups`、`BACKUP_GLOB='pinfolio-*.tar.gz'`。递归取最新匹配的非空文件修改时间，报告 UTC 与秒数。`MAX_BACKUP_HOURS=36`，未来时间也告警。缺失或不可读时报告当前匹配模式 |
| 镜像与缓存 | docker system df 报告 Images 和 Build Cache 大小，缺项告警。每次 Docker 调用最多等待 30 秒 |

若只检查 [PG17 模板](../deploy/pg17/basebackup.sh)生成的物理基备，按上例设置 `BACKUP_DIR=/mnt/data/pinfolio-pg/basebackups` 和 `BACKUP_GLOB='pg-base-*.tar.gz'`，按实际落点与容器名调整。入口目录可为符号链接，扫描时不跟随其内部链接。时效检查不能代替配套 WAL 核对和[恢复演练](backup-restore.zh.md#pg17-恢复演练)。

确认手动执行结果后，可将脚本部署到受控目录 `/opt/pinfolio/bin/`，在有相应权限的账号下用 `crontab -e` 设置每日 06:15（宿主时间，按备份完成时间调整）。在任务上方设置所需的环境变量，每行一项。示例只在失败时打印报告，并保留退出码。

```cron
PATH=/usr/local/bin:/usr/bin:/bin
BACKUP_DIR=/mnt/data/pinfolio/backups
15 6 * * * report=$(/bin/bash /opt/pinfolio/bin/os-healthcheck.sh 2>&1) || { rc=$?; echo "$report"; exit "$rc"; }
```

已配置本机邮件投递时，可在任务上方加 `MAILTO=ops@example.org` 并替换为实际值。也可由现有监控执行 `--json` 并对非零退出码告警。不要在 crontab 中放凭据。

## 运行参数

| 主题 | 变量与行为 | 代码 |
| --- | --- | --- |
| 监听与代理 | `HOST` 默认 127.0.0.1，`PORT` 默认 7788。只有可信反代能控制转发头时才启用 `TRUST_PROXY=1`。`PINBOARD_BASE` 是构建时的子路径，反代需对应处理前缀 | [监听](../server/app.ts)、[中间件](../server/auth/middleware.ts)、[Vite](../vite.config.ts) |
| 数据与凭据 | `PINBOARD_DATA` 默认仓库 data 目录，须在导入 db 前设置。`PINBOARD_PASSWORD` 仅在尚无密码时初始化。`PINBOARD_SECRET` 优先于数据目录的 secret.key，使用 32 字节密钥的 Base64 表示。均未提供则首次生成文件 | [db](../server/db.ts)、[初始化](../server/auth/bootstrap.ts)、[密钥](../server/secrets/key.ts) |
| 附件 | 单文件 1 GiB。`ATTACHMENTS_QUOTA_BYTES` 默认 15 GiB。`S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` 四项齐全才自动使用对象存储。`S3_REGION` 默认 auto，`S3_PREFIX` 默认 att/，`S3_DRIVER=local` 可强制本地 uploads | [上限](../server/attachments/core.ts)、[配置](../server/storage/config.ts) |
| 邮件 | 账号代理优先于 `PINBOARD_MAIL_PROXY`。`MAIL_SYNC=0` 停后台同步，`MAIL_SYNC_MINUTES` 默认 5，`MAIL_SYNC_START_DELAY_MS` 默认 8000。交互刷新预算 `MAIL_SYNC_REQUEST_MS` 默认 8000，首次等候 `MAIL_SYNC_FIRST_GRACE_MS` 默认 1500，每次新增上限参数 `MAIL_SYNC_INTERACTIVE_MAX_NEW` 默认 500 | [代理](../server/mail/errors.ts)、[定时](../server/mail/sync.ts)、[请求](../server/mail/routes.ts) |
| 主机 | 数据目录 metrics.json 的非空 base 优先于 `PINBOARD_METRICS_BASE`。安装器优先 `METRICS_INSTALL_URL`，其次按 `PUBLIC_URL` 或请求来源拼接 `/nm/node-metrics-install.sh`，需实际托管该文件。`HOST_SERVICES` 默认工作目录 host-services.json | [源配置](../server/metrics/config.ts)、[路由](../server/metrics/routes.ts)、[映射](../server/metrics/services.ts) |
| 服务 | `SERVICES_FILE` 默认数据目录 services.json，格式见 [示例](../services.example.json)。写入前的副本在同级 services-backups 目录，保留 10 份 | [台账存储](../server/services/store.ts) |
| 观测 | `MONITOR_LINKS`、`MONITOR_ACTIONS`、`MONITOR_QUICK` 分别覆盖工作目录的 monitor-links.json、monitor-actions.json、quick-links.json。`KUMA_DB_PATH` 仅供空观测表导入历史库，日常不设置 | [跳转](../server/monitor/links.ts)、[配方](../server/monitor/actions.ts)、[快捷入口](../server/monitor/quick.ts)、[迁移条件](../server/app.ts) |
| 只读快照 | `PINBOARD_SNAPSHOT` 显式设置时覆盖默认目标，否则仅默认数据目录写根 SNAPSHOT.md。`MONITOR_SNAPSHOT` 单独控制观测快照，部分观测操作触发刷新。不要手改、提交或在测试中指向真快照 | [目标](../server/snapshot/target.ts)、[观测快照](../server/monitor/backup.ts) |
| 演示 | `PINBOARD_DEMO` 默认关闭。开启后公开鉴权状态可能包含 `PINBOARD_DEMO_PASSWORD` 或初始化口令，仅可用于独立演示实例。`PINBOARD_DEMO_RESET` 和 `PINBOARD_DEMO_REPO` 是展示内容，重置任务需另行安排 | [演示逻辑](../server/demo.ts) |

备份专用变量归 [备份手册](backup-restore.zh.md#自动与手动)，桌面变量归 [桌面手册](desktop.zh.md)，测试变量归 [测试手册](../tests/README.md)。[环境示例](../.env.example) 仅供辨认变量名，其中旧 Kuma 连接项不适用于原生探针，S3 区域可省略。

## 探针目标白名单

SQLite 和 PG17 默认只探测公网单播地址。保存观测项只校验格式，试测、定时执行和立即重探都会重新检查目标及代理。未配置 `PINFOLIO_PROBE_ALLOWLIST` 或留空时拒绝回环、私网、链路本地、共享地址、保留段和本地名称（如 localhost、.local、.internal）。受限目标显示阻断，心跳出口结果为 `blocked`。Push 上报是入站请求，无需为上报端配置例外。

[通知渠道](api.zh.md#通知渠道)的 Webhook 直连且不跟随跳转，保存目标和实际投递时都检查地址。内网 Webhook 与探针共用 `PINFOLIO_PROBE_ALLOWLIST`。SMTP 只允许公网 IPv4，使用 465 端口和隐式 TLS，白名单不能放行内网 SMTP。

公网映射探活、观测配方中的 HTTP 步骤和[主机 HTTP 指标采集](../tools/node-metrics/README.md)始终直连，不读取观测台的全局代理或单项出口设置。这三条路径共用地址校验、DNS 结果固定与禁止跳转策略。内网指标源也需要显式授权，采集被拒时查看主机轮询的失败原因。系统 SSH 采集、运维命令、远端数据库连接和 S3 端点由运维独立管控，请按需限制网络出口。

升级前逐项核对内网服务、本机代理、指标源、映射和依赖跳转的 URL。HTTP 只检查第一跳，3xx 计失败，请直接填写最终地址。包括 socks5h 在内，域名均由应用所在环境解析，代理只收到核验后的数字目标地址。确保应用可以解析目标，HTTP(S) 代理允许 CONNECT 到目标端口。代理专用 DNS 或动态容器地址需要先调整部署。

确需访问内网时，在 Compose 的应用服务下显式注入下列变量并重建应用容器。裸机设置同名进程环境变量后重启。示例仅允许直接访问指定内网 IP、以及按指定名称访问匹配的内网 IP，请替换成实际所需的最小集合。

```yaml
environment:
  PINFOLIO_PROBE_ALLOWLIST: "10.20.0.5,worker.internal=10.20.0.6,relay=fd00::7"
```

- 逗号分隔，写标准 IP（IPv6 不带方括号）或小写主机名与 IP 的等式，等号两侧允许空格。裸 IP 只授权字面地址，域名必须单独绑定。绑定后该名称的所有解析结果（含公网地址）都要逐一列出，同名重复即可。任一解析结果不合规，整次探测阻断。通配符、CIDR 和仅写域名无效。
- 常用元数据端点及 IPv4 映射 IPv6 不能放行，详见[地址策略](../server/contexts/monitoring/infrastructure/probe-target.ts)。例外全局生效，覆盖目标与代理的所有端口。仅信任受控主机，并用出口防火墙限端口。重启后先试测，再核对下一次真实心跳。撤销时删除对应条目并重启。调整白名单本身无需数据库迁移。
