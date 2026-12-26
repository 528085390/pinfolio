# 部署与服务端配置

[总控台](README.md) · [安装和测试命令](../tests/README.md) · [升级](upgrade.zh.md) · [恢复](backup-restore.zh.md)

本页维护应用运行参数与首次部署步骤。下列地址是程序默认值。本工作区旧库冻结，演练请用独立副本、空数据目录和空闲端口。不要直接启动本机旧实例。外部访问使用 HTTPS 反向代理。

## 首次部署

自建 SSH 镜像按[发布手册](release.md#版本与镜像)从根包版本确定标签。部署时记录镜像和提交，发布后核对系统运行状态。

- **Compose**。检查 [docker-compose.yml](../docker-compose.yml) 的镜像标签和卷后，在仓库根运行 `docker compose up -d`。容器监听 `0.0.0.0:7788`，宿主只映射 `127.0.0.1:7788`，命名卷挂到 `/data`。`PINBOARD_TAG` 默认 latest，`TZ` 默认 Asia/Shanghai。启用 TLS 时配置域名解析和 `PINBOARD_DOMAIN`，检查 80、443 后用 `docker compose --profile tls up -d` 启动 [Caddy](../deploy/Caddyfile)。额外变量需显式传入服务 environment 或 env_file，Compose 的变量替换与容器环境是两回事。
- **裸机**。按 [环境与命令](../tests/README.md) 安装、构建，先选定数据目录再运行 `pnpm start:dist`。若从源码运行可用 `pnpm start`，静态前端仍需构建。这两条脚本会读仓库根可选的 `.env`，直接运行 `node dist/server.js` 不带同样的加载参数。Windows 自建实例可用 [启动](../start.cmd)、[停止](../stop.cmd) 或 [管理脚本](../tools/pinboard.ps1)，使用前核对脚本端口和实例。
- **验收**。访问目标实例的 `/api/health` 和 `/api/auth/state`，先在受控网络中完成初始设密，再登录检查数据目录、页面和备份状态。未配置指标源时主机接口可能返回 500，见 [FAQ](faq.zh.md)。镜像的启动与健康检查见 [Dockerfile](../Dockerfile)。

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
