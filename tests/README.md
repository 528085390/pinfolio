# 开发环境与测试

[总控台](../docs/README.md) · [脚本定义](../package.json) · [CI](../.github/workflows/ci.yml) · [既有失败记录](../docs/baseline.md#检查结果与已知问题)

## 环境与命令

从主仓根执行，Node ≥24，pnpm 12.3.4。安装许可见 [pnpm-workspace.yaml](../pnpm-workspace.yaml)。首次校验使用干净副本和 `pnpm install --frozen-lockfile`。若提示锁文件不一致，单列为依赖问题，不把本地已装依赖的结果当成干净安装通过。

| 命令 | 实际执行 |
| --- | --- |
| `pnpm dev` | concurrently 启动 tsx watch 和 Vite。可单独运行 `pnpm dev:api`、`pnpm dev:web`。[Vite](../vite.config.ts) 监听开发端口 5273，/api 固定代理到 127.0.0.1:7788，改后端端口要同步核对代理 |
| `pnpm typecheck` | tsc --noEmit，范围见 [tsconfig](../tsconfig.json)，包括 desktop、shared 和 tests/unit |
| `pnpm test` | 依次执行类型检查、`pnpm test:unit`、`tsx tests/snippet-test.mts`。前一步失败即停止。可用 `node --import tsx tests/snippet-test.mts` 单独复核最后一步 |
| `pnpm build` | build:web 用 Vite 输出 dist/web，build:server 用 esbuild 生成 dist/server.js，运行时依赖外置。构建不含类型检查 |
| `node tests/run.mjs --only=ci` | 构建后执行，需 Chromium。playwright-core 不附带浏览器，设置 `CHROME_PATH` 或核对 [候选路径](../tools/chrome-path.mjs) |
| `pnpm dev:desktop` | 构建网页、主进程和更新依赖后运行 Electron，目标服务需另备 |
| `pnpm build:desktop`、`pnpm smoke:desktop` | Windows x64 NSIS 打包和独立的 [桌面冒烟脚本](../tools/desktop/smoke.mjs) |
| 在 `desktop-rs/` 执行 `node run.mjs test --locked` | Rust 草稿与同步测试，另见 [Linux 隔离冒烟与 Windows 验收](../docs/desktop.zh.md#rust-桌面预览) |

## 隔离要求

1. 任何测试不得写入真实库或冻结库。确认在干净副本中运行，移除继承的生产连接、代理、对象存储、快照和台账路径。开发启动前先设独立的 `PINBOARD_DATA`，见 [部署手册](../docs/deploy.zh.md)。
2. 端到端统一走 [run.mjs](run.mjs)。不设 `E2E_BASE` 时由 runner 在系统临时目录创建全新空库，`PINBOARD_DATA` 指向该目录并设 `PINBOARD_TEST_MODE=1`；显式关闭后台任务、历史导入、外部对象存储与个人快照写入，指标源指向回环地址，使用固定测试口令并现签 `e2e` API token，跑完销毁进程并删除目录。个人 `data/` 一个字节都不碰。
3. 显式传入 `E2E_BASE` 时仅允许回环地址，且目标实例必须在 `/api/health` 声明 `isolated:true` 或 `testMode:true`，同时必须自带 `PINBOARD_TOKEN`；runner 绝不回退到本地库发令牌。避免遗留 `ALERT_E2E_BASE`、`E2E_ONLY` 等覆盖。
4. 检查最终通过数和失败项，另看浏览器日志。结束后确认只清理了本次临时数据。

## Agent 成果与便签标签

构建后运行 `node tests/run.mjs --only=agent-tags`。[成果用例](e2e-agent-result-tags.mjs) 也随 `ci` 运行。它通过[模拟 Kettu](../integrations/kettu-dispatcher/checks/fake.mjs) 驱动仓库内的 Dispatcher，仅访问隔离实例，核对 20 个任务的尝试、成果引用、领取与建签及提交回执、历史关联和数字标签增量。在 1280×800 和 390×800 下验证标签排序、搜索、键盘或点击筛选与横向溢出。

运行 `node --test integrations/kettu-dispatcher/test/dispatcher.test.mjs integrations/kettu-channel/test/channel.test.mjs` 核对两个插件的引用格式。设置 `PG_BIN_DIR` 后执行 `node --import tsx --test integrations/kettu-dispatcher/checks/dual.mjs` 核对 SQLite / PG17 成果落库与回执。

## Agent 队列桥接示例

`node --test tests/queue-bridge.test.mjs` 可单独运行[进程测试](queue-bridge.test.mjs)。它只用 Node 内置模块、回环 HTTP 替身和合成令牌，验证短连接与长连接上的空队列轮询、503 退避与恢复、等待时停止、`--once` 和 `--dry-run`。POSIX 发送 SIGINT 和 SIGTERM，Windows 通过不保持子进程存活的 IPC 触发同一组信号处理器。

该脚本也随 `ci` 分组运行。构建后设置 `E2E_ONLY=e2e-queue,queue-bridge`，再执行 `node tests/run.mjs --only=ci`，可同时验证[队列页面与租约](e2e-queue.mjs)。设置 `E2E_ONLY=e2e-task-refresh` 可运行[任务详情刷新与草稿保护回归](e2e-task-refresh.mjs)（1280×844 与 390×844、中英文、手动/自动同步、离线过期提示与恢复、竞态丢弃、草稿保护与版本对比、关闭/切页/结项停轮询）；纯逻辑单测见 [task-sync.test.mts](unit/task-sync.test.mts)。

## 保存视图

构建后设置 `E2E_ONLY=e2e-saved-views,e2e-view-paging` 并运行 `node tests/run.mjs --only=ci`。[浏览器用例](e2e-saved-views.mjs) 创建 505 条便签和 65 条任务，在 1280px 与 390px 下回读五类视图的筛选和排序，检查新增记录提示、组内移动、并发冲突、重新登录、首页布局和源记录保留。设置 `PG_BIN_DIR` 后运行 `node --import tsx --test tests/unit/saved-views.test.mts tests/unit/pg-saved-views.test.mts`，双库共用[契约](unit/saved-views-contract.mts)，另测并发移动和跨页命中。

[并发分页用例](e2e-view-paging.mjs) 在 1280px、390px 用独立 HTTP 请求改动前 20 / 共 25 条的列表，检查新增、删除、优先级、移出筛选、远端编辑、双击与暂扣响应后的刷新和切换。设置 PG_BIN_DIR 后执行 `node --import tsx tests/pg-tasks-browser.mjs`，同一组保存视图脚本也在临时 PG17 集群运行。

## 便签草稿与上传

先执行 `pnpm build`，设置 `E2E_ONLY=e2e-note-drafts,e2e-files,e2e-image` 后运行 `node tests/run.mjs --only=ci`。[草稿用例](e2e-note-drafts.mjs) 在 1280px 和 390px 下拦截上传，核验两种编辑器、切页和刷新保护、文件字节、失败处理与连续版本冲突。保存、下载和冲突均使用隔离实例的真实接口。

设置 `E2E_ONLY=e2e-note-open` 并运行 `node tests/run.mjs --only=ci`。[打开与定位用例](e2e-note-open.mjs) 在 1280px 和 390px 下写入 512 条合成便签（超出默认 500 页大小），核验 Ctrl+K、保存视图、项目关系与收件箱转换跳转打开同一 `NoteCard` 弹窗直接编辑、保存回读、保存后视图刷新与匹配/不匹配提示、返回保持 `.content` 滚动位置、一键定位原卡片（不改变筛选）、归档只读与恢复、慢上传拦截、409 冲突恢复、已有草稿保护、404 重试及英文文案。

## PostgreSQL 17

全量单测和 PG 专项以普通用户运行。将 `PG_BIN_DIR` 指向包含 `initdb`、`pg_ctl` 和 `postgres` 的 PG17 目录。[测试助手](helpers/pg-test-harness.mts)在随机回环端口启动临时集群，测试结束后停库并清理目录。

| 实库测试 | 设置 `TEST_DATABASE_URL` | 未设置时 |
| --- | --- | --- |
| [基础设施](unit/pg-infrastructure.test.mts) | 使用指定测试库 | 跳过该实库用例，不探测本机默认库 |
| R2-A、R2-B、R3-A、R3-B、R4-A、R5 | 优先使用指定测试库 | 设置 `PG_BIN_DIR` 时各自启动临时集群，否则跳过实库用例 |
| [F3](unit/pg-f3-monitors-pushwatch.test.mts)、[F4](unit/pg-f4-incidents.test.mts)、[F5](unit/f5-search.test.mts)、[通知投递](unit/pg-notifications.test.mts) | 仅在设置 `PG_BIN_DIR` 时启动独立临时集群 | 同左 |

只允许将 `TEST_DATABASE_URL` 指向专用测试库。使用该连接的套件会创建并删除随机 schema，显式配置后连接失败会报错。

CI 的两个作业分别用[启动脚本](with-pg17.mjs)创建临时集群并为子进程设置 `TEST_DATABASE_URL`。同一作业内所有集群共用 `PG_BIN_DIR` 下的服务端，启动日志显示实际的 17.x 版本。需要安装时，CI 随 PGDG 的 17 系列候选版本更新，按包版本区分缓存。无需同步维护容器标签。

## 备份页双库验收（#46）

先运行 `pnpm build`，设置 `CHROME_PATH` 和 `PG_BIN_DIR`（17.x），清除外部连接、路径和 `E2E_BASE`。运行 `node tests/run.mjs --only=backup`，此组独立于 `--only=ci`。它在两个独立进程中分别启动临时 SQLite 和 PG17 回环服务，只在各自临时目录注入路径故障，不接受外部实例。

[浏览器用例](e2e-backup.mjs)覆盖 1280×860 和 390×844、中英文、`BACKUP_HOUR=22`、`BACKUP_KEEP=2`、`BACKUP=0`、远程能力、成功与失败刷新、事件标识、未知清单警示、复制命令和下载字节。使用下载副本做 SQLite 目录恢复和 PG17 只读预检、临时集群演练，复核源实例便签、附件、待办与项目未变。[调度和状态契约](unit/backup-policy.test.mts)及[保留测试](unit/backup-retention.test.mts)另测整点、定时写包、失败保留和目录排除规则。

## SQLite 恢复读回

运行 `node --import tsx --test tests/unit/backup-sqlite-restore.test.mts`。用例在临时目录启动两个隔离进程，通过本机备份 API 生成含本地附件、自定义台账和密文的归档，检查暂存与 `--data-dir` 的区别，并登录恢复实例读回。另测路径、覆盖、清单和密钥冲突。操作步骤见[恢复手册](../docs/backup-restore.zh.md#恢复)。

## PG17 恢复演练测试

在干净终端将 `PG_BIN_DIR` 指向本地 17.x 二进制目录，再运行 `node --import tsx --test tests/unit/pg-restore-drill.test.mts`。[用例](unit/pg-restore-drill.test.mts) 用临时集群的随机 schema 生成归档，另起 CLI 子进程演练。检查通知渠道和待投递记录的回读摘要、临时 SQLite 哨兵库及归档保持不变、拒绝外部目标、识别损坏归档和缺表、迁移漂移、回读摘要差异，以及成功和失败时的清理。未设 `PG_BIN_DIR` 时仅跳过演练实库用例，仍检查 CLI 拒绝路径、恶意 tar、端口重试和停库失败清理。使用真实备份见 [操作手册](../docs/backup-restore.zh.md#pg17-恢复演练)。

For the [restore drill tests](unit/pg-restore-drill.test.mts), set `PG_BIN_DIR` to the local PostgreSQL 17 binary directory and run the command above. The suite creates its own archive and disposable clusters. Without `PG_BIN_DIR`, the database round trip is skipped. Archive, refusal and cleanup tests still run. See the [English operator guide](../docs/backup-restore.md#pg17-restore-drill).

## 分组

- `pnpm test:e2e` 默认 core + monitor，`--only=ci` 是 core 加主机影响抽屉、空观测场景和[首次工作流](e2e-workflow.mjs)。设置 `E2E_ONLY=e2e-workflow` 可单跑工作流，覆盖 390px 导航、显式关联、并发备注、真实 Push 故障和中英文展示。`--only=services` 已按当前服务台账 UI 重写，在 CI 中作为独立步骤运行。具体名单只维护在 [CORE 与 SUITES](run.mjs)。
- `node tests/run.mjs --only=monitor` 使用 runner 自建的临时实例，不设置 E2E_BASE。预置回环 HTTP、Push、策略引用和心跳样例，配方、快照和删除前备份都在临时目录。抽屉写操作拒绝使用外部实例。禁止重启退役 Kuma 或对真实配置运行旧出站用例。
- 通知渠道的 [浏览器测试](e2e-notifications.mjs) 随 core 和 ci 运行。只在无渠道的测试模式实例执行，关闭投递任务。单独验证可设 `E2E_ONLY=e2e-notifications` 后运行 `node tests/run.mjs --only=ci`。[传输测试](unit/notifications.test.mts) 用回环替身检查 HTTP 和 SMTP，[PG17 测试](unit/pg-f4-incidents.test.mts) 核对故障事件、投递、迁库与独立恢复。[回环集成测试](unit/pg-notifications.test.mts) 从 Push 入口触发调度，验证白名单、停机归还和重启重投。
- 自动化规则的 [浏览器测试](e2e-automation.mjs) 随 `ci` 末尾与 `--only=automation` 运行，验证规则草稿编辑、只读试运行、回放预览原因/动作、启停、390px 窄屏无溢出与英文界面。双库契约、PG17 并发禁用与恢复演练见 [automation.test.mts](unit/automation.test.mts) 和 [pg-automation.test.mts](unit/pg-automation.test.mts)。
- 首页[队列布局回归](e2e-today-layout.mjs)（#55）随默认 `core` 和 `ci` 运行。构建后可设置 `E2E_ONLY=e2e-today-layout` 再执行 `node tests/run.mjs --only=ci`。与 #54 共用[独立空库夹具](today-fixture.mjs)，分别在 1280×800 和 390×844 检查八条待办的首屏可见条数、空状态跳转、刷新后各队列优先级和横向溢出，并验证示例收起与收录回执。
- 首页执行状态与待恢复警示的 [浏览器测试](e2e-today-recovery.mjs)（Issue #54）已纳入 `ci` 分组，也可用 `--only=recovery` 或 `E2E_ONLY=e2e-today-recovery node tests/run.mjs --only=ci` 单独执行；脚本自带独立空库与回环端口，不依赖共享 CI 库夹具。
- F5 用 [双库契约测试](unit/f5-search.test.mts) 验证 SQLite 和 PG17，显式用 `PG_BIN_DIR` 指向 17.x 二进制目录。CI 组覆盖面板、便签、资产、观测、故障、邮件定位和语言切换，服务跳转用 `--only=services`。
- 构建后设置 `E2E_ONLY=e2e-search-id` 并运行 `node tests/run.mjs --only=ci`。[编号搜索](e2e-search-id.mjs)使用独立空库，验证同号项目资料、任务和项目的选择、文字引用续页和键盘返回。可将 `E2E_SEARCH_SCREENSHOTS` 指向截图目录，保存中英文桌面与窄屏结果。
- `pnpm test:mail` 选择 mail 组，先在 [fakeimap](fakeimap/package.json) 目录运行 `npm ci`。默认由 runner 自建隔离实例。若自备已设测试密码的隔离实例，须将 `MAIL_E2E_BASE` 和 `E2E_BASE` 设为该实例同一地址，`PINBOARD_TOKEN` 设为该隔离实例签发的令牌，`PINBOARD_PASSWORD` 仅用测试值。两个地址不一致时 runner 拒绝运行。IMAP 替身只监听回环地址。

## 探针安全专项

在已安装依赖的隔离副本中，从仓库根运行。先按上文清除外部配置，设置 `PINBOARD_DATA` 为临时空目录、`PG_BIN_DIR` 为 PostgreSQL 17 的二进制目录。使用上述启动脚本创建临时集群，F3 另建独立集群。回环服务、代理和 DNS 替身在测试进程中配置，无需放行真实内网地址。

```sh
node --import tsx tests/with-pg17.mjs node --import tsx --test --test-concurrency=2 tests/unit/probe-target.test.mts tests/unit/monitor-preview.test.mts tests/unit/outbound-guard.test.mts tests/unit/outbound-log-guard.test.mts tests/unit/tunnel.test.mts tests/unit/secrets-hardening.test.mts tests/unit/pg-f3-monitors-pushwatch.test.mts tests/unit/pg-r3a-monitoring-hosts.test.mts tests/unit/ddd-architecture-guard.test.mts tests/unit/i18n-core.test.mts
```

## Agent 接入

在隔离环境设置 PG_BIN_DIR 后执行 `node --import tsx --test tests/unit/agent-access.test.mts tests/unit/agent-clients.test.mts tests/unit/pg-restore-drill.test.mts tests/unit/pg-f4-incidents.test.mts`。覆盖双库 HTTP、事务、权限、CLI/MCP 子进程、跨库迁移和恢复。未设置 PG_BIN_DIR 时独立集群用例跳过。

`E2E_ONLY=e2e-files node tests/run.mjs --only=ci` 在隔离页面上传 ZIP，受限令牌按便签 ID 查找并逐字节回读。双库 HTTP 契约另验 PDF、Markdown 暂存、独立认证回读、摘要、归档与越权拒绝。CLI 模拟提交后响应截断和回执字段缺失，再查回执并重试。MCP 验证真实 stdio 子进程，具体客户端适配须另验。

构建后设置 `TEST_BUNDLED_CLIENTS=1` 和 `PG_BIN_DIR`，运行下列双库契约。未设置打包开关时使用源码。复用隔离回环服务和[同一 stdio 会话](unit/agent-session.mts)，检查关系两端授权与续页、100 条匹配任务的两种游标、订阅创建与真实发布、确认与显式重建、跨身份隔离及实时撤权。

```sh
node --import tsx --test --test-concurrency=2 tests/unit/projects-collab-slice-c.test.mts tests/unit/pg-projects-collab-slice-c.test.mts tests/unit/tasks-slice-b.test.mts tests/unit/pg-tasks-slice-b.test.mts tests/unit/events-slice-d.test.mts tests/unit/pg-events-slice-d.test.mts
```

## 事务中心验收

构建后设置 `E2E_ONLY=e2e-events` 并执行 `node tests/run.mjs --only=ci`。[事件中心](e2e-events.mjs) 使用独立空库验证中英文桌面与窄屏下的队列恢复筛选、事件与原任务往返、转换确认和审计保留。双库复用[队列契约](unit/queue-contract.mts)与[事件契约](unit/events-slice-d-contract.mts)，PG17 测试需设置 `PG_BIN_DIR`。

先执行 `pnpm build`。SQLite 在 `node tests/run.mjs --only=ci` 中运行 [e2e-tasks](e2e-tasks.mjs) 和 [e2e-task-queues](e2e-task-queues.mjs)，覆盖验收确认、队列顺序、计数、筛选跳转、协作面板清空筛选与迟到响应及手机布局。设置 PG_BIN_DIR 指向 PG17 后执行 `node --import tsx tests/pg-tasks-browser.mjs`，会新建临时集群和随机 schema，由同一 runner 检查隔离标记和测试身份后复用浏览器脚本。

[任务搜索](e2e-task-search.mjs) 排在队列测试之后，避免 65 条历史任务影响首页夹具。SQLite 单跑可设置 `E2E_ONLY=e2e-task-search` 再执行 `node tests/run.mjs --only=ci`，PG17 使用上面的浏览器入口。覆盖组合筛选、暂扣真实响应、Ctrl+K 多组续页与定位、快捷命令、显式选择、依赖环 409、成果验收与 390px 布局。双库 [搜索契约](unit/f5-search.test.mts) 同时验证所有者鉴权、字面匹配与游标隔离。

打包后将 TEST_BUNDLED_CLIENTS 设为 1，运行 `node --import tsx --test tests/unit/tasks-slice-b.test.mts tests/unit/pg-tasks-slice-b.test.mts`。这两个套件共用 [任务契约](unit/tasks-contract.mts)，子进程使用 dist 内 CLI 与 stdio MCP。未设置该变量时使用源码入口。

## 双向关联验收

先按隔离要求运行 `pnpm build`。SQLite 设 `E2E_ONLY=e2e-relations` 后执行 `node tests/run.mjs --only=ci`。PG17 设 PG_BIN_DIR 后执行 `node --import tsx tests/pg-tasks-browser.mjs`。两者共用[浏览器用例](e2e-relations.mjs)，在事务队列测试之后注入数据。另用 [项目契约](unit/projects-collab-contract.mts)、[任务契约](unit/tasks-contract.mts)、[事件契约](unit/events-slice-d-contract.mts) 核验权限、去重与非破坏性移除。

2026-12-29 隔离抽样，Windows、Node 24.16、Chromium，桌面 1280×860 与窄屏 390×844。每次新增 501 条历史便签、1 条说明便签和 60 条任务，按唯一前缀分页，第 26 页命中最旧便签。通过页面新建项目、服务器、两个同名服务和 Push 观测项，隔离 API 登记部署和项目成员。桌面选择正确服务，改名后反查便签并打开项目。窄屏续页选对象，确认反向引用并解除另一条人工边，原项目、部署和观测关系均保留。

| 引擎 | 收起 / 展开 / 完成创建的累计关系请求 | 首次查询耗时 | 解码字节 | 展开前 / 创建刷新后 JS 堆 |
| --- | --- | --- | --- | --- |
| SQLite | 0 / 1 / 4 | 5 ms | 215 | 30.3 / 59.3 MiB |
| PostgreSQL 17.11 | 0 / 1 / 4 | 11 ms | 215 | 29.1 / 60.8 MiB |

请求数只统计浏览器对 `/api/relations` 及其子路径的调用。首次查询返回一个项目成员关系，耗时和大小取 Resource Timing。内存用 CDP Runtime.getHeapUsage 的 usedSize，包含整个页面，无强制 GC。两次运行的夹具基线不同，以上为单次观察，不作引擎比较或性能保证。

## 收件箱上传意图与关联任务（Issue #32 / #34）

2026-12-29 隔离抽样（分支 `kettu/65issue32-34`，SQLite `v26` / PG `0016_inbox_upload_intents`），Windows、Node 24.16，临时空库写入 500 条历史便签、1 条已转换收件箱记录与 60 条关联任务，经隔离 Hono 应用请求：

| 接口 | 状态与结果 | 耗时 | 进程 `heapUsed` |
| --- | --- | --- | --- |
| `GET /api/inbox/:id/linked-tasks?limit=10` | `200`，`total=60`，`pageSize=10`，`hasNext=true` | 3.03 ms | 62.1 MiB |
| `GET /api/inbox/:id/attachments` | `200`，`uploadIntents=[]` | 0.88 ms | 62.1 MiB |

单次隔离抽样，仅作当前分支回归参考，不作引擎比较或性能保证。

## 项目工作台（#40）

构建后设置 `E2E_ONLY=e2e-project-board`，运行 `node tests/run.mjs --only=ci`。设置 `PG_BIN_DIR` 指向 PG17 后执行 `node --import tsx tests/pg-tasks-browser.mjs`。两个引擎共用[浏览器脚本](e2e-project-board.mjs)和[HTTP 契约](unit/projects-collab-contract.mts)。基线为 #39 的 SQLite v27 / PG 0017，仍为 64 表、40 序列、28 高水位。

2026-12-30，Windows、Node 24.16、Chromium。隔离库各建 7 个项目，每个从详情创建一个待办和一篇带 ZIP 的普通便签，逐字节下载回读。验证重复提交、响应丢失后原键重试、版本冲突保留草稿、退回与验收。另建 505 篇候选便签，单项目扩充至 66 个任务。桌面和手机都从任务首屏 20 条续到 40 条，再按待办、高优先级、过期和所有者筛出最早一批的唯一匹配。跨页选两篇资料，取消恢复后模拟单项 409，重试时断言仅发送失败项的 ID。模拟提交后响应丢失并由另一端解除关联，验证重放返回原 ID、无重复任务且未重新关联。另一个项目加载 20 / 24 篇资料，续页后已选仍为 20 篇。

| 数据库 | 1280×844 | 390×844 |
|---|---:|---:|
| SQLite | 112 ms | 127 ms |
| PostgreSQL 17.11 | 128 ms | 109 ms |

时间取自单次浏览器脚本输出，起点为项目标题可见，终点为续页与组合筛选后唯一任务可见。包含浏览器操作与请求，仅作复测参考。

## 便签批量收纳筛选同步与摘要回执（#45）

构建后设置 `E2E_ONLY=e2e-note-scope` 并运行 `node tests/run.mjs --only=ci`（[e2e-note-scope.mjs](e2e-note-scope.mjs)）。在保留 #39 全量验收基础上，新增验证：标签/搜索/完成/置顶筛选切换清空原选择并提示原因、失效项（完成/置顶切换移出与并发归档）调和提示、0 选按钮禁用解释、同筛选跨分页多选（505 条）、以及两份/十份 8KB 长文在 1280px 与 390px 下的短标题截断、紧凑行高、混合结果失败置顶与 409 刷新仅重试未成功项。标题提取纯逻辑单测见 [note-summary.test.mts](unit/note-summary.test.mts)。

## 收件箱直接归入项目（#47）

双库契约测试见 [inbox-project-assign.test.mts](unit/inbox-project-assign.test.mts)（SQLite）与 [pg-inbox-project-assign.test.mts](unit/pg-inbox-project-assign.test.mts)（PG17，`localPgOnly`），共用 [inbox-project-assign-contract.mts](unit/inbox-project-assign-contract.mts)。覆盖候选项目不自动分配、多项目共享 `project_only` 便签与附件字节完整性、单项目任务转换与进度回读、校验/归档/版本冲突与审计失败原子回滚、幂等重放与 `target_unlinked` 409、以及受限 Agent 零越权。浏览器回归脚本 [e2e-inbox-projects.mjs](e2e-inbox-projects.mjs) 已纳入 `ci` 分组，可构建后执行 `E2E_ONLY=e2e-inbox-projects node tests/run.mjs --only=ci`。

## 数据库性能索引与迁移（0018 / v28）

[db-perf-indexes.test.mts](unit/db-perf-indexes.test.mts) 覆盖 SQLite `v27 → v28`（迁移前快照保留旧索引、新索引定义、幂等重跑、`host_metrics` 倒序查询走主键覆盖索引）、PG17 `0017 → 0018`（索引增删、表级 `autovacuum` `reloptions` 生效、幂等重跑）、真实 `0017` 逻辑包经 `tools/restore-drill.ts --dry-run` 返回 `migration-mismatch` 拒绝以及经 `restorePgBackup` 恢复至 `0018` 目标库成功。[pg-restore-drill.test.mts](unit/pg-restore-drill.test.mts) 校验 `0018` 新包完整恢复演练（64 表 / 40 序列 / 28 高水位）以及缺失 `0018_db_perf_indexes` 时预检与完整演练均拒绝。
