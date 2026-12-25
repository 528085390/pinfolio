> **历史归档（非现行规范）**。固定记录 e402596 的核验结果，后续变更不要回填到这份快照。 现行依据见 [主题真源](README.md) 和 [文档总控台](README.md)。

# pinfolio 现状基线 · 2026-12-25

[文档导航](README.md) · [代码导航](code-map.md) · [架构约束](architecture.md)

**主仓 0.5.2 可构建，CI 仍有两个阻塞点。** 已提交锁文件缺四项依赖，补齐依赖后全量类型检查还有 6 个错误。独立执行的单测、摘要测试和 CI 端到端分组通过。下文记录文档变更前的源码状态，日期按上海时间。

## 工作区和版本边界

`E:\bqj` 是工作区目录。通过查找 `.git`、在各目录运行 `git status -sb`、`git worktree list`、`git rev-parse --git-common-dir` 及检查各自的 `package.json`，识别到两个独立 Git 仓库和主仓的一个附加工作树。两仓均无受控子模块条目。

| 相对路径 | 分支与提交 | 盘点时状态 |
| --- | --- | --- |
| `pinboard/` | `feat/frontend-refactor` · `e402596` · 0.5.2 | 主应用。24 个已修改文件、12 个未跟踪文件。本文的运行结果取自同提交的隔离工作树，未混入本地源码修改 |
| `tmp/pinboard-dev-wt/` | `dev` · `0fa2122` · 0.5.2 | 共享主仓的 Git 目录，工作树干净，比本地记录的 `origin/dev` 多 2 个提交。与 `feat/frontend-refactor` 的共同祖先为 `b5ffce1`，此后 `feat/frontend-refactor` 独有 10 个提交，`dev` 独有 2 个 |
| `scratch/pinfolio-audit/` | `dev` · `77dc30d` · 0.2.0 | 独立历史审计仓，未跟踪 `AUDIT-REPORT.md` 和 `data2/`。七页、迁移到 v2，旧观测层在 `server/kuma/` |

- **同版本号有不同实现**。主仓提交的 [单文件限制](../server/attachments/core.ts) 是 100 MiB。dev 的 `65909af` 提至 1 GiB，`0fa2122` 加入队列和单文件进度。主目录未提交改动也包含 1 GiB、上传进度、主机主题与地球组件、预览页和锁文件差异。主机主题从 `web/pages/hosts/HostsHero.tsx`、`HostsGlobe.tsx` 和 `web/styles/hosts-theme.css` 查起。这些本地文件不在本次构建中。
- **目录职责**。根 `docs/` 是工作区运维和出站设计，`.superpowers/` 存任务记录，`_archive/` 留存旧资料。`scratch/` 另有迁移、脚本、实验及测试残留，`tmp/` 同时有缓存、截图和上述 dev 工作树，清理前先核对 Git。`.worktrees/` 和字面目录 `%SystemDrive%/` 均可见，未发现其他 Git 入口。文档清单见 [本地工作区资料](README.md#本地工作区资料)。
- **数据边界**。工作区 `AGENTS.md` 记录真数据实例已迁至 os 容器，本机旧数据冻结，Kuma 退役。本次未读写真实库、未启用旧服务、未查询生产环境或远端 Git。线上镜像、健康状态、数据量与实际配置均未经本次验证。

## 已实现的功能与接口

下表依据 [页面路径](../web/lib/paths.ts)、[路由注册](../server/app.ts) 和 [代码导航](code-map.md) 所列实现。验证范围以文末结果为准。

| 功能 | 已有行为与关键接口 |
| --- | --- |
| 便签 | 标签抽取、置顶、归档、完成状态、文件附件。`POST /api/notes` 返回组装后的便签。先向 `POST /api/attachments` 发送二进制并带 `x-pinfolio-upload: 1`，再引用返回的 URL。超单文件限制返回 413，超总配额返回 507 |
| 资产 | 资产增删改查、标签、自定义字段、到期统计。`/api/assets`、`/api/tags`、`/api/fields`、`/api/stats` |
| 观测 | HTTP、TCP 端口、SSH 和 Push。观测项列表与编辑在 `/api/monitors`、`/api/monitors/:id`，支持暂停、恢复、检查和删除。全局直连或代理由 `GET/POST /api/outbound` 管理，`POST /api/outbound/recheck` 刷新排程 |
| 邮件 | 多账号、只读 IMAP、增量同步、正文缓存、本地已读。`GET /api/mail/messages` 查列表，`GET /api/mail/status` 查同步状态 |
| 主机 | 登记主机、接入指令、拉取指标和可选观测模板。`POST /api/hosts`、`POST /api/hosts/refresh`、`GET /api/hosts/:id/onboard` |
| 服务 | 服务器、服务目录、部署关系及关联观测 ID。`/api/services` 读整份台账，写操作返回更新后的整份数据 |
| 备份 | 本机归档、清单、下载及可选 MySQL / PostgreSQL 远端副本。`POST /api/backup/run` 和 CLI `--backup` 共用执行逻辑 |
| 设置与公共能力 | 主题、语言、令牌、会话、映射探活、搜索与导出。见 `/api/auth`、`/api/tunnel`、`/api/search`、`/api/export` |

[鉴权中间件](../server/auth/middleware.ts) 放行 `GET /api/health`、`GET /api/auth/state`、`POST /api/auth/setup`、`POST /api/auth/login` 及 `/api/push/` 前缀。Push 由其路由查找对应观测项。其余 API 使用 `pb_session` 或 Bearer 令牌。会话写入带请求体时通常要求 JSON，上传和登出有例外。完整示例见 [API 手册](api.zh.md)。

## 数据与配置

| 位置 | 当前实现和默认行为 |
| --- | --- |
| [监听](../server/app.ts) 与 [构建](../vite.config.ts) | `HOST=127.0.0.1`、`PORT=7788`。Vite 5273 的 `/api` 固定代理到本机 7788。子路径构建用 `PINBOARD_BASE`。只在可信反代后设置 `TRUST_PROXY=1` |
| [数据库](../server/db.ts) 与 [迁移](../server/migrations.ts) | `PINBOARD_DATA` 默认指向仓库的 `data/`。SQLite `pinboard.db` 开启 WAL、外键、5 秒 busy timeout。迁移版本由 `PRAGMA user_version` 记录，v6 添加邮件缓存和同步表。主密钥取自 `PINBOARD_SECRET` 或 `secret.key`，须另行妥善保管 |
| [附件驱动](../server/storage/config.ts) | 默认 `uploads/`。设置 `S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` 四项后可走 S3，`S3_REGION` 默认 `auto`，`S3_PREFIX` 默认 `att/`，`S3_DRIVER=local` 强制本地。`ATTACHMENTS_QUOTA_BYTES` 默认 15 GiB |
| [同步](../server/mail/sync.ts) 与 [指标](../server/metrics/poll.ts) | 邮件默认启动 8 秒后开始，之后每 5 分钟一轮，`MAIL_SYNC=0` 停用，`MAIL_SYNC_MINUTES` 调周期。主机每分钟轮询，清单见 `data/metrics.json`，文件中的非空 `base` 优先于 `PINBOARD_METRICS_BASE` |
| [台账](../server/services/store.ts) | `SERVICES_FILE` 默认 `data/services.json`，写前副本在同级 `services-backups/`，保留 10 份。读取失败也会返回空清单，遇到空页先检查文件和 JSON |
| [计划任务](../server/backup/schedule.ts) 与 [打包范围](../server/backup/collect.ts) | 默认本地时间 03:00，保留 14 份。可用 `BACKUP_HOUR`、`BACKUP_KEEP`、`BACKUP_DIR` 调整，`BACKUP=0` 关闭定时备份。包内有库快照、清单、存在的本地附件、密钥文件和指定配置。有记录才加入当天心跳 CSV 和观测项 JSON |

**恢复时另存服务台账、S3 桶中的文件及环境变量提供的密钥。** 常规备份包没有这些内容。两个 Markdown 快照只用于查阅，不能替代备份。详见 [恢复手册](backup-restore.zh.md)。

## 环境、依赖与复现

本机 Windows PowerShell 5.1、Git 2.49.0.windows.1、Node v24.16.0、pnpm 12.3.4。下列命令从各仓根目录执行。主仓要求 Node ≥24，依赖范围和脚本见 [package.json](../package.json)，精确解析见 [锁文件](../pnpm-lock.yaml)，安装脚本许可见 [pnpm-workspace.yaml](../pnpm-workspace.yaml)。

- 主仓本次解析到 Hono 4.13.13、@hono/node-server 2.1.5、React 19.3.1、Vite 8.3.5、TypeScript 5.9.3、tsx 4.23.15、esbuild 0.28.2、playwright-core 1.64.1。邮件用 imapflow 和 mailparser，网络依赖 ssh2、socks、undici，远端备份用 mysql2 和 pg。Electron 45、electron-builder、electron-updater 用于 Windows 客户端。
- 审计仓也要求 Node ≥24 和 pnpm 12.3.4。其 `package.json` 声明 Vite 7、React 19、Hono 4、@hono/node-server 1、socket.io-client 4.8 及邮件和远端备份依赖。无桌面脚本。

| 操作 | 主仓命令和注意事项 |
| --- | --- |
| 安装 | [CI](../.github/workflows/ci.yml) 用 `pnpm install --frozen-lockfile`。本提交有下述锁文件差异。仅在可丢弃的开发副本中可用 `pnpm install --no-frozen-lockfile` 重新解析并检查差异 |
| 本地开发 | 使用干净副本和空白数据目录，启动前设置 `PINBOARD_DATA`。`pnpm dev` 同时启动 API 和 Vite，或分开用 `pnpm dev:api`、`pnpm dev:web`。勿指向冻结库 |
| 构建与运行 | `pnpm build` 生成 `dist/web/` 与 `dist/server.js`，再用 `pnpm start:dist`。源码入口 `pnpm start` 走 tsx。两种 start 脚本均尝试加载 `.env`，dev 脚本未传同一加载参数 |
| 其他入口 | [Compose](../docker-compose.yml) 映射宿主机回环 7788、数据卷挂到 `/data`。桌面开发用 `pnpm dev:desktop`，Windows x64 NSIS 打包用 `pnpm build:desktop`，另有 `pnpm smoke:desktop` |
| 测试 | `pnpm test` 串行执行类型检查、单测和摘要断言。构建后用 `node tests/run.mjs --only=ci` 跑隔离分组，Chromium 路径见 [chrome-path](../tools/chrome-path.mjs)。`pnpm test:e2e` 默认选 core 和 monitor，邮件组另需 `MAIL_E2E_BASE`，见 [测试说明](../tests/README.md) |

[测试入口](../tests/run.mjs) 在没有 `E2E_BASE` 时起独立实例，但 `findLiveDir` 会向上查找带 `secret.key` 的数据目录并复制数据。复现空库结果请使用无真实数据的干净副本并检查父目录。本次没有设置外部实例地址。

## 检查结果与已知问题

| 检查 | 实测结果 |
| --- | --- |
| 主仓冻结安装 | `feat/frontend-refactor` 历史基线曾因缺少 `@gsap/react`、`gsap`、`motion`、`ogl` 锁文件条目而报 `ERR_PNPM_OUTDATED_LOCKFILE`；纯生产 `dev` 分支不含上述动效原型依赖，冻结安装与锁文件保持一致。核对 [CI](../.github/workflows/ci.yml) 与 [Dockerfile](../Dockerfile) 均使用冻结安装 |
| 主仓依赖准备 | 临时采用主目录已有的锁文件，离线冻结安装并跳过安装脚本。pnpm 执行脚本时补出的锁文件与该本地文件 Git 内容哈希一致。验证后还原工作树中的锁文件，未提交依赖变化 |
| `pnpm test` | `feat/frontend-refactor` 历史基线首步 `tsc --noEmit` 曾在独立原型 `web/rb-landing.tsx` 报 6 错（含查询串导入与属性类型）；纯生产 `dev` 分支不含 `rb-landing` 原型，该文件与对应 `tsconfig` 排除项均已剔除 |
| 单独执行后续两步 | `pnpm test:unit` 通过 844/844，85 个测试文件，约 48 秒。`node --import tsx tests/snippet-test.mts` 通过 7/7 |
| `pnpm build` | Web 与服务端均通过，约 3.4 秒。该命令不执行 tsc |
| `node tests/run.mjs --only=ci` | 15/15 通过，约 140 秒。日志出现 HTTP 500 和 404，部分脚本仅记录控制台错误。服务页专组未纳入 CI，见 runner 的 `SUITES` |
| 构建产物空库抽查 | 回环随机端口启动 `node dist/server.js`，确认 v6、WAL。首页、健康、鉴权状态返回 200，首次需设置密码，未登录访问便签返回 401。设置后 bootstrap、stats、notes、assets、monitors、邮件状态、backup、services、outbound、tunnel 均为 200。未配指标源时 [GET /api/hosts](../server/metrics/routes.ts) 返回 500 和空 hosts 数组 |
| 临时库本地备份 | `node dist/server.js --backup --local` 使用测试附件和空服务台账。包内有 `manifest.json`、根级 `pinboard.db`、`data/uploads/1.txt`，未包含台账。另解出库文件后读到 v6，`PRAGMA integrity_check` 返回 `ok` |
| 审计仓隔离副本 | `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm test`、`pnpm build` 通过，含类型检查、395/395 单测、7/7 摘要断言。未启动历史服务 |

建议先同步主仓锁文件，再修复独立展示页的类型错误，最后从干净检出重跑冻结安装、`pnpm test`、构建与 CI 分组。工作区旧文档和部分历史测试仍提到外部 Kuma，当前主仓采用原生探针。未验证 dev 构建、桌面安装包、容器镜像、真实 IMAP、远端备份恢复、对象存储及生产主机。
