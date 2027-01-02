> **历史归档（非现行规范）**。条目按版本记录，未发布区不代表线上状态。 现行依据见 [主题真源](docs/release.md) 和 [文档总控台](docs/README.md)。

# 更新日志

本项目的改动都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号在 0.x 阶段只表示「大改了一轮」，不承诺向后兼容——这是自用小工具，UI 和接口随时可能变。

## [未发布]

### Agent 持久工作队列（#31）

- 新增独立 `queue` 限界上下文（SQLite v25 / PG `0015_queue_attempts.sql`，接续 #29 `0013`/v23 与 #30 `0014`/v24）：`tasks` 追加默认关闭的队列配置列，新增只追加历史表 `queue_attempts`（单任务至多一个活跃租约）与脱敏幂等回执表 `queue_receipts`。
- 新增受限 scope `queue:claim` 与 `queue:report`（默认关，需配套 `tasks:read`+`tasks:write`），REST `/api/agent/queue/*` 与所有者接口 `/api/tasks/:id/attempts*`，CLI `pinfolio queue ...`、MCP `queue_*` 工具及可选拉取桥接示例 `tools/queue-bridge-example.mjs`。
- 活跃租约或 `unknown` 待恢复任务拒绝旧普通 `/api/agent/tasks/:id` 写入（`409 lease_required`）；`leaseProof` 仅首次返回一次、库内仅存 SHA-256、日志自动脱敏；调度器每 15 秒扫描到期租约并发布 `task.queue.*` 领域事件。
- 事务中心详情与列表新增队列状态、租约详情、只追加尝试历史与所有者收回/重试/取消入口，并显式提示无法保证停止已在外部开始的操作。

### 个人保存视图与自定义首页（#30）

- 新增 `saved-views` 限界上下文（SQLite `v24` / PG `0014_saved_views.sql`），支持任务、便签、收件箱、资产、监控 5 类模块的结构化筛选保存、实时预览、动态相对时间重算（实例时区 `Asia/Shanghai`）、固定日期互斥、失效引用检测、置顶/收藏/排序/复制/编辑/删除及 409 版本冲突保护。
- 仅限同源非演示所有者 Cookie 访问 `/api/views*` 与 `/api/dashboard/layout`（拒绝未登录 401 与 Bearer/Agent Token 403）。首页「今天」新增「我的视图」卡片区（桌面双列/窄屏单列，紧凑/列表样式，前 N 条与总数/还有更多提示，上限 12 张，页面不可见暂停刷新并取消旧异步请求），删除视图只解除组件引用不删源记录。

### 轻量事件规则引擎（#29）

- 新增仅限所有者同源会话的 `/api/automation-rules` 与「设置 → 自动化规则」面板：支持「当…发生／且…满足／就…」编辑、默认禁用草稿、只读试运行、启用后仅消费新事件、限量历史回放（最多 20 条）、运行明细与失败重试/取消未开始动作。
- 闭集条件按来源限制可选项；动作仅限创建/关联任务（复用人工转待办去重键）、记录事件标记建议（不替代所有者处置）、以及可选已启用通知渠道（仅监控故障触发，默认关闭，复用 `notification_deliveries` 去重且不输出目标或凭据）。支持 `AUTOMATION_WORKER=0` 关闭后台自动执行。
- PG17 追加 `0013_automation_rules.sql`、SQLite 追加 `v23`（`automation_rules`/`automation_runs`/`automation_actions`），同步纳入备份恢复与双序列高水位保护。

### 跨模块资源关联（#27）

- 详情按需查看双向引用。所有者可搜索并建立稳定 ID 关联，项目、部署、监控、任务和事件仍由原入口维护。Agent 的 `relations:read` 默认关闭，逐次检查两端。
- PG17 追加 0011、SQLite 追加 v21。升级前备份，恢复时保留关系、回执与历史 ID 上界。

### 便签附件上传队列 + 进度条（新）

- **上传中能看见进度**：`web/lib/api/attachments.ts` 的 `upload()` 从 `fetch` 换成 `XMLHttpRequest`，加 `onProgress(loaded, total)` 与 `AbortSignal` 取消（abort 后以 `name === 'AbortError'` 拒绝）；`web/pages/notes/useAttachmentUpload.ts` 把原来的 `pending` 计数换成 `items` 队列（queued / uploading / done / error，带 `loaded` / `size`），每条传完就立刻把它的 Markdown 插进正文，失败的那条标红、其余继续。
- **输入框下面有上传列表**：新增 `web/pages/notes/UploadTray.tsx`（composer 与行内编辑共用，样式在 `notes.css` 的 `.upload-tray`）—— 类型图标 + 文件名 + 体积 + 进度条 + 百分比 / 「✓ 已上传」/ 失败原因；✕ 在上传中是取消（abort，不插正文），已完成 / 失败是从列表移除（正文引用不动）；`useComposer.submit()` 现在返回 `boolean`，`Composer` 保存成功后清空列表。
- **测试**：`web/lib/images.ts` 新增 `uploadPercent` / `attachmentKindFromMime`（`tests/unit/images.test.mts` 补断言）；`tests/e2e-image.mjs` 加「上传完成后列表里有这条附件 / 条目显示文件名 / 显示已上传 / ✕ 只移除条目 / 上传中显示进度条和百分比（route 卡住 POST 断言中间态）/ 保存便签后列表清空」。

### 便签附件单文件上限 100 MB → 1 GB（新）

- **1 GB 以内直接传**：`MAX_UPLOAD_BYTES` 100 MB → 1024 MB（服务端 `server/attachments/core.ts` 与前端 `web/lib/images.ts` 同一份数字），超限照旧 413「文件太大，单个上限 1 GB」；单实例总量 15 GB 不变。
- **为了让 1 GB 真的传得动**：`server/app.ts` 把 Node `server.requestTimeout` 置 0（默认 300 s 会把慢上传掐成 408）；`server/storage/s3.ts` 的 PUT 超时给 30 分钟、GET 的超时只算「等响应头」（原来 120 s 总时长会把 1 GB 的下载流半路掐断）；nginx 该站 `client_max_body_size` 128m → 1100m，并关 `proxy_request_buffering` / `proxy_buffering`（否则 nginx 先把 1 GB 落根盘再转发）。
- **测试**：unit 断言改成 1 GB；`tests/e2e-image.mjs` 改成「101 MB 能传（201）+ 声明 Content-Length 超 1 GB 给 413」。

### 默认壁纸随仓库发布 + e2e 控制台断言分家（修）

- **公开构建不再 404**：`web/public/wallpapers/` 原本整个目录 ignore（个人图片不入公开仓库），但 `DEFAULT_WALLPAPER` 仍指向 `wallpapers/street.jpg`，于是没自备壁纸的实例（含 CI）首帧就 `404 GET /wallpapers/street.jpg`，每个页面刷一条 console 报错，`e2e-router` / `e2e-tagpop` / `e2e-tagpop-outside` / `e2e-services` / `e2e-monitor-empty` 的「无 console 错误」断言自 2026-11-09 玻璃改造起全红。现在 `.gitignore` 只 ignore 该目录下的其他文件，仓库自带一张无 EXIF/GPS 的 `street.jpg`（513 KB）。
- **e2e-services 暂从 core/ci 摘出**：该套件仍在等 `.svc-card`，而服务页已重做成 `HostsPage` + `HostCard`（`.svc-card` 只剩 CSS 里的死样式），CI 里每次都在这行超时。现在只在 `--only=services` 下跑，重写对准新页面后放回 `CORE`。
- **e2e 断言分家**（`tests/e2e-router.mjs`）：资源加载类 console 报错（`Failed to load resource`，不带 URL）不再判失败，与 `e2e-mail.mjs` 同口径；改由 `page.on('response')` 采集，`/api/` 的 5xx 仍然判失败，其余非 2xx/3xx 只打印记账——下次再出现这类噪声，日志里直接有 URL。


### 服务页整页重做：一服务一张大卡，整张卡就是这张服务的门面（新）

- **卡片重画**：服务页从「表格 + 小行」换成 4:3 的大卡网格，一张卡就是一项服务的代表图案——品牌字标 + 图形徽章 + 按种类（项目/服务/站点/脚本/任务）定的色相，深色底上铺一层水印字形；演示站那张用 NOCTURNE 宽图（模糊铺底 + 居中不裁切），其余按名字自动生成，风格统一。生成器在 `web/pages/services/cover.tsx`（`BRAND` 表 23 条 + 24 个线性图标），新增服务自动兜底。
- **点卡即进管理页**：整张卡是可点的链接，跳到该服务第一条带 `url` 的部署（新标签页）；没有登记 `url` 的卡片不跳转，只显示「还没登记管理页」。鼠标悬停右上角出现小按钮：`＋` 加部署、铅笔改、垃圾桶删，不悬停不占地方。
- **脚注信息压缩成胶囊**：种类 / 机器（最多 2 台 + N）/ 端口 / 观测，一行放不下自动换行；抽屉同时兼作编辑表单（名称、类型、说明、文档、按部署逐条增删）。
- **覆盖图换成 webp**：演示站封面 1.3 MB PNG → 26 KB webp，跟卡片一起首屏加载不肉。

### 邮件页：落库 + 增量同步 + 后台自动拉（新）

- **不再每次进页面都全量拉**：列表元数据落进新表 `mail_messages`，正文与附件清单落 `mail_bodies`（**不存附件字节**），每个「账号-文件夹」的增量游标落 `mail_sync_state`（迁移 **v6**）。进页面、翻页、切账号、切文件夹一律读库，零 IMAP 往返；旧实现是每次 search 全量 UID + fetch 前 50 封 envelope + 只有 60 秒内存缓存，QQ 那种 2600 封的账号点一次要等十几秒。
- **增量更新**：同步时只 `SEARCH` 一次 UID 全集与库里 diff，**只 FETCH 新增的 UID**（每批 100 条落库并上报进度），服务器上已消失的 UID 删行，只有 `uid_validity` 变了才整段重建。三路差异是纯函数（`server/mail/diff.ts`，有单测）。
- **后台自动拉**：`startMailSync()` 在服务起来几秒后先同步一轮，之后每 `MAIL_SYNC_MINUTES`（默认 5 分钟）把所有启用账号的收件箱增量同步一遍，页面不开也在跑；`MAIL_SYNC=0` 关，`MAIL_SYNC_START_DELAY_MS` 调首轮延迟。同一进程二次 `startServer()` 不会挂出第二份定时器。
- **`fresh=1` 才有交互式回源**：手动刷新 / 60 秒轮询 / 「这个文件夹从没同步过」时才当场同步一次，且带预算（`MAIL_SYNC_REQUEST_MS` 默认 8 秒、`MAIL_SYNC_INTERACTIVE_MAX_NEW` 默认 500 封），超时就把后台没拉完的留给下一轮、先返回库里已有的数据（响应带 `partial` / `syncing` / `progress`）。工具栏据此显示「同步中 {done}/{total}」「数据截至 {时间}」。
- **修「有个邮箱连不上」**：线上 Gmail 账号还挂着已经失效的账号级代理 `socks5://127.0.0.1:10808`（容器里没有这个端口 → `ProxyError | Failed to setup proxy connection`）。东京直连 `imap.gmail.com:993` 实测可用，已把该账号的 `proxy` 清空。**只读红线不变**：仍是 `getMailboxLock(readOnly:true)` + `BODY.PEEK`，**永不发 `STORE`**，本地已读只写 `mail_local_read`。

### 便签附件：任意文件 + 对象存储（新）

- **便签不再只能存图片**：输入框里粘贴 / 拖进来 / 点「附件」按钮选文件，图片、视频、音频、PDF、压缩包都能存。单文件上限 **100 MB**，单实例总量上限 **15 GB**（`ATTACHMENTS_QUOTA_BYTES`），两条都在服务端卡（413 / 507）。
- **类型按文件头判**：`sniffFile()` 认 PNG / JPEG / GIF / WebP、MP4 / MOV / M4A / AVIF / HEIC、WAV / AVI、WebM / MKV、OGG / OGV、FLAC、MP3、MPEG-TS、PDF、zip / 7z / gzip / rar，判不出的按 `application/octet-stream` 收；落盘后缀由判出来的类型定，不信浏览器报的 `Content-Type`，也不看后缀。
- **取回分 inline 与下载两条路**：白名单媒体类型（图片 / 视频 / 音频 / PDF）inline 返回，其余一律 `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`——**SVG / HTML 永远 inline 不了**，同源脚本没有执行机会。
- **`Range` 透传**：`GET /api/attachments/:id` 支持 206 / 416，长视频拖进度条不用整段重下；本地磁盘与对象存储走同一套头。
- **对象存储（S3 兼容）**：新增 `server/storage/`（`sigv4.ts` 手写 SigV4 + `s3.ts` 最小客户端 + `config.ts` 读 env），`S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` 五条齐了就走对象存储（Oracle OCI / Cloudflare R2 / MinIO 都行），缺一条回落 `data/uploads/`，换驱动不动一行便签。**没引 AWS SDK**（v3 默认塞 `x-amz-checksum-*`，OCI 会拒）。
- **上传改带自定义头**：`POST /api/attachments` 现在要求 `x-pinfolio-upload: 1`（CSRF 凭据从「`Content-Type: image/*`」换成了这个头），少了就 400；同时挡掉 `urlencoded` / `multipart` / `text/plain` 三类跨站表单能发的类型。
- **渲染**：正文仍是唯一真相，图片 `![](…)`、其它文件 `[文件名](…)`；视频 / 音频在便签里直接播（`<video controls>` / `<audio controls>`），其余渲染成带文件名与体积的下载卡片。`/api/notes` 现在附带 `attachments: [{id,kind,mime,name,bytes}]` 供前端选渲染方式。
- **迁移 v5**：`attachments` 表补 `kind` / `storage` / `object_key` / `sha256` 四列，老行默认 `image` / `local`，不动任何一条便签。
- **备份口径**：本机 `data/uploads/` 里的附件照旧随 tar 走；进对象存储的附件**不进 tar**，桶要单独搬（`docs/backup-restore.zh.md` 写了怎么做）。
- `SNAPSHOT.md` 里附件收成 `[图片]` / `[附件：名字]`，不再刷一屏 URL。

### 测试

- 新增 `tests/e2e-files.mjs`（MP4 / MP3 / ZIP 上传判 kind、Range 206 / 416、下载卡片与播放器渲染、删便签回收）；`tests/e2e-image.mjs` 改为验证「SVG / 纯文本按普通文件收下但永不 inline」、缺标记头 400、100 MB 413。
- 新增 `tests/unit/sigv4.test.mts`（8 例，含 AWS 官方示例逐字比对）；`attachments-core` / `attachments-store` 重写到 16 / 21 例（含 s3 分支与配额）。`tests/run.mjs` 支持 `E2E_ONLY=a,b` 只跑指定脚本。

- 在线演示站换到 `https://pinfolio.raylx.xyz`（原 `https://raylxpj.us.ci` 随 az 退役失效）：README 两版、`docs/release.md`、CI 的 `edge` job 注释同步。

## [0.16.4] - 待发布 / Pending（准备日期 / Prepared 2027-01-02）

- **项目工作台统一 Agent 执行阶段（#58，`6da4e5a`）**。项目详情（`GET /api/projects/:id?materials=1`）新增独立只读计数 `taskExecution`（`recovery`、`running`、`queued`、`manual`、`awaiting_review`，排除空闲待办与已关闭任务）；项目任务区与协作面板（`CollabPage`）复用共享的 `task-execution.ts` 投影与 `TaskExecutionBadges` 组件，展示与事务中心一致的执行阶段徽章、提示与筛选，不改写工作流状态机、历史记录或完成率。覆盖双库契约 `tests/unit/tasks-execution-contract.mts` 与双语/双端浏览器用例 `tests/e2e-project-execution.mjs`，同步更新 `docs/api*.md` 与 `docs/features*.md`。
- **Unified Agent execution stages in Projects (#58, `6da4e5a`)**. Project detail (`GET /api/projects/:id?materials=1`) adds read-only `taskExecution` counts (`recovery`, `running`, `queued`, `manual`, `awaiting_review`, excluding idle to-dos and closed tasks). Project tasks and the Collaboration panel (`CollabPage`) reuse the shared `task-execution.ts` projection and `TaskExecutionBadges` component so badges, hints and filters match Tasks without altering workflow history or completion rates. Covered by the dual-store contract `tests/unit/tasks-execution-contract.mts` and bilingual desktop/mobile browser test `tests/e2e-project-execution.mjs`, with `docs/api*.md` and `docs/features*.md` updated.

- **全局搜索 ID 精确命中与类型区分（#57，`1f5bdf8`）**。`POST /api/search/query` 与命令面板将纯数字、`#123` 及非邮件前缀（如 `note:123`、`task:123`、`project:123`）作为精确 ID 优先返回（`exactId: true`），展示对应资源类型，沿用既有可见性与脱敏预览规则，并在后续文本分页中排除已命中的精确 ID 以避免重复。覆盖 `tests/unit/f5-search.test.mts` 与 `tests/e2e-search-id.mjs`，同步更新 `docs/api*.md` 与 `tests/README.md`。
- **Exact resource ID matching and kind labels in global search (#57, `1f5bdf8`)**. `POST /api/search/query` and the command palette rank plain numbers, `#123` and non-mail prefixes (such as `note:123`, `task:123`, `project:123`) as exact ID hits first (`exactId: true`), display each matching resource kind, preserve visibility and preview redaction rules, and exclude matched IDs from subsequent text pages to prevent duplicates. Covered by `tests/unit/f5-search.test.mts` and `tests/e2e-search-id.mjs`, with `docs/api*.md` and `tests/README.md` updated.

- **事件历史失败与当前恢复状态分开（#59，`7c29238`）**。任务队列过期或失败事件的列表与详情新增只读快照 `sourceTask`（含 `available`、当前 `status`、`queueState`、`executionState`、`executionStage` 与 `recovery`）；详情新增 `laterEvents` 列出同任务后续最多 20 条领取、过期、提交或失败事件供导航；`GET /api/events` 支持在游标分页前按 `recovery=pending|recovered_unconfirmed` 筛选（与人工处置状态独立），不修改历史事件或自动确认，从原任务返回时保留所选事件并在转待办前提示。覆盖 `tests/unit/events-slice-d-contract.mts`、`tests/unit/events-ui-labels.test.mts`、`tests/unit/queue-contract.mts` 与 `tests/e2e-events.mjs`，同步更新 `docs/api*.md` 与 `tests/README.md`。
- **Separate historical queue failures from current recovery in Events (#59, `7c29238`)**. Task queue expiration and failure events expose a read-only `sourceTask` snapshot (`available`, current `status`, `queueState`, `executionState`, `executionStage` and `recovery`). Event details add `laterEvents` with up to 20 subsequent claim, expiration, submission or failure events for navigation. `GET /api/events` filters by `recovery=pending|recovered_unconfirmed` before cursor pagination independently of manual handling status, without mutating event history or auto-acknowledging. Returning from the source task preserves the selected event, and conversion warns first. Covered by `tests/unit/events-slice-d-contract.mts`, `tests/unit/events-ui-labels.test.mts`, `tests/unit/queue-contract.mts` and `tests/e2e-events.mjs`, with `docs/api*.md` and `tests/README.md` updated.

- **设置页数据导出文案按实际引擎展示且不泄露连接信息（#60，`4c7dba3`、`dc3a394`、`a0f9f8a`）**。新增前后端共享模块 `shared/system.ts`；`/api/system/status` 新增最小非敏感 `storage` 能力字段（引擎白名单归一化为 `sqlite`/`postgresql`/`unknown`，仅 SQLite 返回固定相对路径 `data/pinboard.db`，其余为 `null`，不返回 DSN、主机、端口、凭据或绝对路径）。`SettingsPage` 统一拉取一次系统状态并传入 `DataCard` 与 `SystemStatusCard`，当 `database` 与 `storage.engine` 不一致时降级为 `unknown` 以保持双卡中英文一致，不改变 JSON 导出格式。覆盖 `tests/unit/system-storage.test.mts`、`tests/unit/issue60-pg.test.mts` 与 `tests/e2e-issue60.mjs`（含双端与防泄露断言）。
- **Align Settings data export copy with actual database engine without leaking connection details (#60, `4c7dba3`, `dc3a394`, `a0f9f8a`)**. Added shared `shared/system.ts`. `/api/system/status` now returns a minimal non-sensitive `storage` capability object (engine whitelisted to `sqlite`/`postgresql`/`unknown`; fixed relative `data/pinboard.db` for SQLite only and `null` otherwise; never exposes DSNs, hosts, ports, credentials or absolute paths). `SettingsPage` shares one system status fetch between `DataCard` and `SystemStatusCard`, degrading to `unknown` whenever `database` and `storage.engine` disagree so both cards match in English and Chinese while keeping JSON export unchanged. Covered by `tests/unit/system-storage.test.mts`, `tests/unit/issue60-pg.test.mts` and `tests/e2e-issue60.mjs` (including desktop/mobile and leak checks).

- **升级与回滚**。从 `0.16.3`（或 `0.12.1–0.16.2`）升级到 `0.16.4` **无新增迁移**。PG17 仍为 `0018_db_perf_indexes`（0001–0018 共 18 项），SQLite 仍为 `v28`。恢复时核对 **64 张业务表、40 条 `IDENTITY` 序列、28 张高水位表**。升级前先备份并验证恢复。回滚时暂停写入和投递，将 `pinfolio:0.16.3-ssh` 与对应的升级前备份一并恢复。更早版本见 `docs/upgrade.zh.md`。
- **Upgrade and rollback**. Upgrading from `0.16.3` (or `0.12.1–0.16.2`) to `0.16.4` requires **no new migrations**. PG17 remains at `0018_db_perf_indexes` (0001–0018, 18 migrations) and SQLite at `v28`. Verify **64 application tables, 40 `IDENTITY` sequences and 28 high-water tables** on restore. Back up and verify recovery before upgrading. To roll back, pause writes and deliveries and restore `pinfolio:0.16.3-ssh` with its matching pre-upgrade backup. For earlier versions, see `docs/upgrade.md`.

## [0.16.3] - 待发布 / Pending（准备日期 / Prepared 2027-01-02）

- **归档后仍可查阅任务成果（#635，`6d25daa`）**。所有者可从任务历史和协作面板只读打开已归档的成果便签。归档待验收成果前需确认影响，归档保留任务关联。受限 Agent 仍无法读取已归档成果。
- **Archived results stay in task history (#635, `6d25daa`)**. Owners can open archived result notes read-only from task history and the collaboration panel. Archiving a result under review requires explicit confirmation and keeps the task link. Restricted agents still cannot read archived results.

- **防止切换列表时误操作（#635，`6d25daa`、`897f9ae`、`9380ede`）**。普通与归档列表切换时先显示加载骨架，操作随便签实际状态变化。详情弹窗在请求完成前阻止重复提交。永久删除时，`DELETE /notes/:id` 只要带有 `version` 或 `confirm`，服务端就要求有效且匹配的版本、`confirm=permanent` 和已归档状态。只传确认或传空版本都会被拒绝。两项都省略的既有所有者调用保持原行为。
- **Prevent accidental actions when switching lists (#635, `6d25daa`, `897f9ae`, `9380ede`)**. A loading skeleton replaces stale cards while switching between active and archived notes. Actions reflect each note’s actual state, and the detail dialog blocks repeat submissions while a request is pending. If either `version` or `confirm` is present, `DELETE /notes/:id` requires a valid matching version, `confirm=permanent` and an archived note. Confirmation alone or an empty version fails. Existing owner calls that omit both parameters keep their previous behavior.

- **同步便签统计（#635，`e226e63`、`9380ede`）**。单条或批量调整范围时只计入成功项。项目归档、解除关联或接受关联推荐后，`refreshMeta` 重新获取统计，丢弃过期响应，保持项目、便签和今天页的计数一致。
- **Keep note counts in sync (#635, `e226e63`, `9380ede`)**. Counts reflect only successful scope changes, including partial batches. After project archival, unlinking or accepting a suggested link, `refreshMeta` refreshes counts across Projects, Notes and Today. Late responses cannot overwrite newer totals.

- **按范围查看标签计数（#635，`e226e63`、`9380ede`）**。标签栏通过只读接口 `GET /tags/note-counts` 显示当前范围和全局数量。当前范围没有匹配时可切到「全部范围」。若匹配便签均已归档，可直接选择「查看已归档」。
- **Show tag counts by scope (#635, `e226e63`, `9380ede`)**. The tag bar uses the read-only `GET /tags/note-counts` endpoint to show scoped and global totals. If the current scope has no matches, switch to all scopes. If every match is archived, open the archive directly.

- **减少预览中的敏感信息（#635，`e226e63`、`10a8604`、`d8f5e6f`、`9380ede`）**。未命名或检测到敏感内容的便签在列表、详情和资产抽屉中默认折叠，点「查看原文」才展开。选择器、搜索、保存视图和孤立项目资料恢复弹窗使用安全标题或脱敏摘要，不再把正文首行当标题。脱敏覆盖更多协议链接、鉴权头和中文密码、令牌等键值，提示随界面语言切换。
- **Limit sensitive content in previews (#635, `e226e63`, `10a8604`, `d8f5e6f`, `9380ede`)**. Untitled notes and notes flagged as sensitive stay collapsed in lists, details and the asset drawer until you choose “View original”. Pickers, search, saved views and the orphaned project notes recovery dialog use safe titles or redacted summaries and no longer use the first body line as a title. Redaction now covers more URL schemes, authorization headers and Chinese key-value pairs for passwords and tokens. Mask labels follow the interface language.

- **今天页的空队列与教程（#635，`a05e791`、`1fb59d4`）**。「暂无事项」入口改用高对比度实底。收件箱转入的任务进入待验收或已完成状态后，教程默认收起，可点「查看示例」重开。只读接口 `GET /tasks/workflow-complete` 仅返回完成标记。检测到完成或用户手动切换教程后，页面停止轮询该接口。
- **Today’s empty queues and guide (#635, `a05e791`, `1fb59d4`)**. Empty queue links now have a solid, high-contrast background. The guide collapses by default once a task created from the inbox reaches review or completion. You can reopen the examples at any time. The read-only `GET /tasks/workflow-complete` endpoint returns only a completion flag. Today stops polling it once it detects completion or you toggle the guide.

- **升级与回滚**。从 `0.16.2` 升级到 `0.16.3` **无新增迁移**。PG17 仍为 `0018_db_perf_indexes`（0001–0018 共 18 项），SQLite 仍为 `v28`。恢复时核对 **64 张业务表、40 条 `IDENTITY` 序列、28 张高水位表**。升级前先备份并验证恢复。回滚时暂停写入和投递，将 `pinfolio:0.16.2-ssh` 与对应的升级前备份一并恢复。更早版本见 `docs/upgrade.zh.md`。
- **Upgrade and rollback**. Upgrading from `0.16.2` to `0.16.3` requires **no new migrations**. PG17 remains at `0018_db_perf_indexes` (0001–0018, 18 migrations) and SQLite at `v28`. Verify **64 application tables, 40 `IDENTITY` sequences and 28 high-water tables** on restore. Back up and verify recovery before upgrading. To roll back, pause writes and deliveries and restore `pinfolio:0.16.2-ssh` with its matching pre-upgrade backup. For earlier versions, see `docs/upgrade.md`.

## [0.16.2] - 待发布 / Pending

- **Today 优先展示有内容的队列（#55，`a09fca4`）**。有待恢复任务时，首屏的 `RecoveryAlert` 警示卡位于队列之前，点击即可查看待恢复任务。队列为空或没有近期续费时，Today 隐藏对应卡片。逾期、未处理的严重事件、今日截止和近期续费仍可从下方的紧凑入口打开。
- **Today prioritizes non-empty queues (#55, `a09fca4`)**. When tasks need recovery, the `RecoveryAlert` card appears above the queues and links directly to those tasks. Today hides cards for empty queues and for renewals when none are due soon. Compact links below the queues still open the empty lists for overdue tasks, unhandled critical incidents, tasks due today and upcoming renewals.

- **修正 Agent 成果便签的数字标签（#56，`ab672d8`）**。服务端和桌面随手记都将 `Task #19` 或 `Attempt #11` 识别为编号引用，单独的 `#11` 仍可用作数字标签。Kettu Dispatcher 和 Channel 生成的成果便签改用 `Task: 19 · Attempt: 11` 格式。新建便签或编辑正文时同步标签，升级不回写旧便签或批量清理既有标签。
- **Fixed numeric tags in Agent result notes (#56, `ab672d8`)**. The server and desktop Quick Note recognize `Task #19` and `Attempt #11` as references. A standalone `#11` still works as a numeric tag. Kettu Dispatcher and Channel now write `Task: 19 · Attempt: 11` in result notes. Tags sync when you create a note or edit its body. The upgrade leaves existing notes and tags untouched.

- **便签标签栏支持搜索、键盘和移动端操作（#56）**。标签按关联便签数从多到少排列，同频时按当前界面语言的名称顺序排列。输入标签名或 `#标签名` 即可筛选，按 Esc 清空搜索。
- **Search and navigate the note tag bar with a keyboard or on mobile (#56)**. Tags appear in descending order of note count, with ties sorted by name in the interface language. Search by name with or without a leading `#` and press Esc to clear the search.

- **升级与回滚**。从 `0.16.1` 升级到 `0.16.2` **无新增迁移**。PG17 仍为 `0018_db_perf_indexes`（0001–0018 共 18 项），SQLite 仍为 `v28`。恢复时核对 **64 张业务表、40 条 `IDENTITY` 序列、28 张高水位表**。升级前先备份并验证恢复。回滚时暂停写入和投递，将 `pinfolio:0.16.1-ssh` 与对应的升级前备份一并恢复。更早版本见 `docs/upgrade.zh.md`。
- **Upgrade and rollback**. Upgrading from `0.16.1` to `0.16.2` requires **no new migrations**. PG17 remains at `0018_db_perf_indexes` (0001–0018, 18 migrations) and SQLite at `v28`. Verify **64 application tables, 40 `IDENTITY` sequences and 28 high-water tables** on restore. Back up and verify recovery before upgrading. To roll back, pause writes and deliveries and restore `pinfolio:0.16.1-ssh` with its matching pre-upgrade backup. For earlier versions, see `docs/upgrade.md`.

## [0.16.1] - 待发布 / Pending

- **Today「执行中」口径修正与执行阶段拆分（#54；`079d22c`、`87af94e`；范围 `735fa20..87af94e`，21 文件 `+1227/-89`）**。`shared/kettu.ts` 新增纯只读分类函数 `classifyTaskExecution` 与 `taskExecutionStates` / `TaskExecutionState` / `TaskExecutionStage` / `TaskExecutionHint` / `TaskExecutionInfo`：仅开放任务且存在有效活跃租约（`queue_attempts.state IN ('leased','running')`、`lease_until > now`、派生阶段为 `claimed` / `running` / `waiting_user` / `delivering`）归为 `running`；租约已过期（即使定时清理尚未运行）、无活跃租约却停留在 `leased`/`running`、`queue_state` 为 `unknown`/`failed`、或 `@kettu/1` 回执处于 `delivery_blocked`/`delivered_unconfirmed`/`unknown`/`failed`/`cancelled` 均归为 `recovery`；其余 `queued`、`manual`、`awaiting_review`、`todo`、`closed` 互斥。不新增数据库迁移，不修改任务状态机、租约或自动重派策略。
- **Fixed Today "Running" count and separated execution stages (#54; `079d22c`, `87af94e`; range `735fa20..87af94e`, 21 files `+1227/-89`)**. Added the read-only classifier `classifyTaskExecution` and `taskExecutionStates` / `TaskExecutionState` / `TaskExecutionStage` / `TaskExecutionHint` / `TaskExecutionInfo` in `shared/kettu.ts`: only open tasks with a valid active lease (`queue_attempts.state IN ('leased','running')`, `lease_until > now`, derived stage in `claimed`/`running`/`waiting_user`/`delivering`) count as `running`; expired leases (even before the expiry sweeper runs), orphan `leased`/`running` states without an active attempt, `queue_state` in `unknown`/`failed`, and `@kettu/1` traces in `delivery_blocked`/`delivered_unconfirmed`/`unknown`/`failed`/`cancelled` are grouped under `recovery`; `queued`, `manual`, `awaiting_review`, `todo`, and `closed` are mutually exclusive. No schema migrations and no changes to task state transitions, leases, or auto-redispatch policies.

- **只读筛选接口与脱敏 `executionHint`（#54）**。`server/contexts/tasks/domain/task.ts` 与 `server/contexts/tasks/infrastructure/task-store.ts` 为所有者 `GET /api/tasks` 新增只读查询参数 `execution=running|recovery|queued|manual`（Agent 任务请求传参返回 `400`），列表与详情返回派生字段 `executionState` 与 `executionStage`。所有者响应仅在存在活跃租约或待恢复任务且具备 attempt/trace 元数据时附带脱敏 `executionHint`（含 `leaseUntil`、`attemptState`、`failureCode`、`deliveryStage`、`deliveryError`、`lastWorkStatus`；无 attempt/trace 时省略该字段）；`failureCode` 经 `workErrorCode` 白名单校验（非法值置 `null`），绝不返回 `leaseProof`、哈希或内部 worker ID。同步更新 `docs/api.md` 与 `docs/api.zh.md`。
- **Read-only execution filter and redacted `executionHint` (#54)**. Extended owner `GET /api/tasks` in `server/contexts/tasks/domain/task.ts` and `server/contexts/tasks/infrastructure/task-store.ts` with read-only `execution=running|recovery|queued|manual` (rejected with `400` for Agent requests). List/detail responses add derived `executionState` and `executionStage`. Owner responses include redacted `executionHint` (`leaseUntil`, `attemptState`, `failureCode`, `deliveryStage`, `deliveryError`, `lastWorkStatus`) only when an active attempt or recovery task has attempt/trace metadata (omitted otherwise). `failureCode` is filtered through `workErrorCode` (falling back to `null` if invalid); `leaseProof`, hashes, and opaque worker IDs are never exposed. Synced `docs/api.md` and `docs/api.zh.md`.

- **Today 概览、首屏待恢复警示与 URL 双向同步（#54）**。更新 `web/pages/TodayPage.tsx`、`web/pages/TasksPage.tsx`、`web/App.tsx`、`web/lib/workflow.ts`、`web/styles/today.css`、`web/styles/tasks.css` 与 `shared/i18n/en/tasks.ts`：Today 顶部概览拆分展示「待执行 / 待领取 / 执行中 / 待恢复 / 人工处理中 / 待我验收」并直达一致筛选视图；存在待恢复项时在首屏渲染「待恢复 / 需确认」警示卡直达待恢复任务（提示人工核对，勿盲目重派）；事务中心新增执行阶段筛选与提示横幅，并通过 `window.history.replaceState` 双向同步 `?execution=` / `?view=` 查询参数以在刷新后保持视图；`in_review` 且 `queueState='unknown'` 的徽章改为「队列状态未知（待验收）」（不误标为待恢复）；保留 #50 长标题截断与响应式密度，双语文案同步。
- **Today overview, recovery alert card, and bidirectional URL sync (#54)**. Updated `web/pages/TodayPage.tsx`, `web/pages/TasksPage.tsx`, `web/App.tsx`, `web/lib/workflow.ts`, `web/styles/today.css`, `web/styles/tasks.css`, and `shared/i18n/en/tasks.ts`: expanded the Today overview strip to **To do / Queued / Running / Recovery required / Manual in progress / Pending review** linking to consistent filtered views; added a first-screen **Recovery required** alert card (shown when recovery tasks exist) linking directly to recovery tasks without encouraging blind re-dispatch; added execution-stage filters and banners in Tasks with bidirectional `?execution=` / `?view=` URL query sync via `window.history.replaceState` preserved across refreshes; refined `in_review` + `queueState='unknown'` badges to **Queue outcome unknown (in review)** (no longer claiming awaiting recovery); preserved #50 title clamping and responsive density with bilingual copy.

- **测试覆盖与验证状态（#54）**。`tests/unit/work-trace.test.mts` 新增 `classifyTaskExecution` 单测，`tests/unit/events-ui-labels.test.mts` 新增 `taskExecutionBadge` 双语单测；新增双库契约 `tests/unit/tasks-execution-contract.mts`（含非法 `failure_code` 脱敏与无敏感字段泄露断言）及 SQLite/PG17 入口 `tests/unit/tasks-execution.test.mts`、`tests/unit/pg-tasks-execution.test.mts`（PG17 用例在无本地 PG17 时跳过，需 CI 执行）；新增隔离浏览器端到端测试 `tests/e2e-today-recovery.mjs`（已纳入 `tests/run.mjs` 的 `ci` 分组并支持 `--only=recovery`，同步更新 `tests/README.md`），并更新 `tests/e2e-today-dispatch.mjs`。审查-阶段147 已通过；补丁复审（审查-阶段148）与**真实生产环境 / 真机线上复测待 `0.16.1` 部署后执行**，本发布说明不夸大为已完成真机验收。
- **Tests and verification status (#54)**. Added `classifyTaskExecution` coverage in `tests/unit/work-trace.test.mts`, bilingual `taskExecutionBadge` coverage in `tests/unit/events-ui-labels.test.mts`, the dual-engine contract `tests/unit/tasks-execution-contract.mts` (including invalid `failure_code` sanitization and sensitive-field redaction assertions) with `tests/unit/tasks-execution.test.mts` (SQLite) and `tests/unit/pg-tasks-execution.test.mts` (PG17; skipped locally when PG17 is unavailable, requiring CI), and isolated browser test `tests/e2e-today-recovery.mjs` (registered in the `ci` group of `tests/run.mjs` and runnable via `--only=recovery`; documented in `tests/README.md`), plus updates to `tests/e2e-today-dispatch.mjs`. Review stage 147 passed; patch review (stage 148) and **live production re-testing are pending after deploying `0.16.1`**; these notes do not claim live acceptance.

- **升级与回滚注意**。从 `0.16.0`（或 `0.15.1` / `0.15.0` / `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`）升级至 `0.16.1` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.16.0-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.16.0` (or `0.15.1` / `0.15.0` / `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`) to `0.16.1` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.16.0-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.16.0] - 待发布 / Pending

- **交付阻塞 / 待对账状态透出与安全重试交付（#52，P1；`ac3a520`、`2a9a85f`；范围 `f65bac2..b183fbe`）**。`shared/kettu.ts` 与 `server/contexts/queue/domain/work-trace.ts` 扩展心跳可选 `kettu` 元数据（继续复用 `queue_attempts.progress_summary` 的服务端 `@kettu/1 ` 前缀，**无新增迁移**），支持在 `status` 为 `delivered` / `completed` 时配对上报脱敏 `deliveryStage`（`validating` / `note_create` / `submit`）与固定错误码 `deliveryError`（仅允许 `[a-z][a-z0-9_]{1,47}`），服务端记录 `deliveryFailedAt`；`GET /api/collab/overview`（`collab-store.ts`）新增 `deliveryIssues` 透出。`integrations/kettu-dispatcher/` 覆盖坏 JSON 与单层外侧 Markdown 代码围栏剥离（剥离后仍非 JSON 报 `reply_fence_invalid_json`）、缺失 `report`/`evidence`（`missing_evidence`）、截断（`incomplete_reply`）、超 16 KB（`reply_too_long`）、含凭据/本机绝对路径/双向控制字符（`unsafe_content`）以及写便签与提交失败（`http_403`、`http_409`、5xx、超时、`unconfirmed`、`offline`），均停止自动提交、不持久化原始回复、保留外部 Request/Session/Operation ID 并进入 `unknown` / `delivery_blocked`（暂停，绝不重派原任务）。当租约与内存 proof 仍有效时，owner 核对原回复后可手动触发「基于原回复重试交付」（`deliver_retry`）执行一次幂等安全的 note+submit（仅对明确非提交态拒绝在核查原回执未提交后轮换 `note-rN`/`submit-rN`；`http_401` 立即清空 proof 并禁用 `deliver_retry`；`delivery_blocked` 下只读对账 `check` 仅在终态或 `http_401` 等不可恢复错误时清空 proof）。若网络不可达未能回传阻塞，`delivered`/`completed` 超过 `DELIVERED_GRACE_MS`（30 秒）仍无提交即显示「暂未确认 / 等待恢复」（`delivered_unconfirmed`），不伪造成功或失败。任务详情「外部 Agent 执行 · UTC」/ 队列租约区与协作页展示阻塞阶段、代码、时间、租约到期与建议下一步且不泄露敏感信息；双语文档（`docs/agent*.md`、`docs/api*.md`、`integrations/kettu-dispatcher/README*.md`）及单测/双库/e2e 同步更新。
- **Delivery-blocked / reconciliation surfacing and safe retry delivery (#52, P1; `ac3a520`, `2a9a85f`; range `f65bac2..b183fbe`)**. Extended optional heartbeat `kettu` metadata in `shared/kettu.ts` and `server/contexts/queue/domain/work-trace.ts` (reusing the server-only `@kettu/1 ` prefix in `queue_attempts.progress_summary`, **no new migrations**) to accept paired sanitized `deliveryStage` (`validating` / `note_create` / `submit`) and fixed `deliveryError` codes (`[a-z][a-z0-9_]{1,47}`) when `status` is `delivered`/`completed`, recording `deliveryFailedAt` and exposing `deliveryIssues` in `GET /api/collab/overview`. Updated `integrations/kettu-dispatcher/` to handle invalid JSON and single outer markdown code-fence stripping (reporting `reply_fence_invalid_json` if still invalid), missing `report`/`evidence` (`missing_evidence`), truncation (`incomplete_reply`), replies over 16 KB (`reply_too_long`), credentials/local absolute paths/bidi-control chars (`unsafe_content`), and note/submit failures (`http_403`, `http_409`, 5xx, timeout, `unconfirmed`, `offline`): stops auto-submission without storing raw replies, preserves external Request/Session/Operation IDs, and enters `unknown`/`delivery_blocked` (paused, never re-dispatching the original task). While the lease and in-memory proof remain valid, the owner can manually trigger **Retry delivery from reply** (`deliver_retry`) to run one idempotency-safe note+submit without re-dispatching (rotating retry keys `note-rN`/`submit-rN` only after checking prior receipts on definite non-committed rejections; `http_401` clears the in-memory proof and disables `deliver_retry`; read-only `check` while `delivery_blocked` retains proof while the lease is active and non-terminal). When network errors prevent reporting the block, `delivered`/`completed` attempts without submission past `DELIVERED_GRACE_MS` (30 s) show **Unconfirmed / awaiting recovery** (`delivered_unconfirmed`) instead of fabricating success or failure. Task details (**External Agent execution · UTC** / Queue & Lease) and the Collaboration page display redacted block details and suggested next steps; synced `docs/agent*.md`, `docs/api*.md`, `integrations/kettu-dispatcher/README*.md`, and unit/dual-engine/e2e tests.

- **协作面板筛选作用域下沉与令牌/租约状态分离（#51，P1；`daae10c`、`08d7879`）**。`web/pages/CollabPage.tsx` 将筛选栏下沉至实际作用范围（仅作用于 Progress history / Security audit / Agent proposals），顶部全局汇总显式标明「全部待验收」「全部 Agent」「全部写入回执」「全部未关闭任务」（不受下方记录筛选影响）。筛选输入须点击「筛选」后生效，仅在 2xx 成功后写入 `appliedFilter`，非正整数 ID 本地提示并拒绝，非 400 或加载失败显式显示错误提示（`记录加载失败，请稍后重试。`）。令牌状态文案由 Active/Revoked 改为「令牌有效 / 令牌已撤销 / 令牌已过期」，并与实际工作状态分离——由 `collab-store.ts` 汇总真实 `activeLeases`（上限 100，与活跃任务容量口径一致）及 `lastActivityAt` / `lastUsedAt` 展示。同步更新 `shared/i18n/en/projects.ts`、`web/styles/projects.css`、`tests/unit/projects-collab-contract.mts` 与 `tests/e2e-task-queues.mjs`。
- **Collaboration filter scoping and separation of token validity from live leases (#51, P1; `daae10c`, `08d7879`)**. Moved the filter bar in `web/pages/CollabPage.tsx` down to the sections it actually filters (Progress history, Security audit, Agent proposals), and labeled top global overview cards explicitly (**All pending review**, **All Agents**, **All write receipts**, **All open tasks**). Filter edits take effect only on clicking **Filter**, commit `appliedFilter` only after 2xx responses, reject non-positive integer IDs, and display explicit feed errors (`Failed to load logs. Please try again.`) on failures. Replaced ambiguous Active/Revoked token labels with **Token valid / Token revoked / Token expired**, decoupled from real working state via live `activeLeases` (capped at 100 matching active tasks) and `lastActivityAt` / `lastUsedAt` from `collab-store.ts`. Synced `shared/i18n/en/projects.ts`, `web/styles/projects.css`, `tests/unit/projects-collab-contract.mts`, and `tests/e2e-task-queues.mjs`.

- **Today 首页运行中状态概览与长标题预览（#50，P1；`5b4d6f7`、`a424d59`、`b183fbe`）**。`web/pages/TodayPage.tsx` 与 `web/styles/today.css` 新增紧凑状态区「待执行 N / 执行中 N / 待我验收 N」，直达一致过滤口径（含无截止日期的运行中任务，不含已取消任务）；任务卡片标题限制 1–2 行预览并在详情与可访问名称中保留完整标题；优先展示需行动事项、默认收起示例引导、加载/失败重试提示明确（`部分状态加载失败，重试`），并优化响应式密度。新增 `tests/e2e-today-dispatch.mjs`（已接入 `tests/run.mjs`），`b183fbe` 调整共享 CI 预览夹具以优先展示 queued todo 任务。
- **Today home running-task status strip and title clamping (#50, P1; `5b4d6f7`, `a424d59`, `b183fbe`)**. Added a compact status strip (**To do N / Running N / Pending review N**) in `web/pages/TodayPage.tsx` and `web/styles/today.css` linking directly to consistent filtered task views (including running tasks without due dates, excluding cancelled tasks). Clamped card titles to 1–2 lines for preview while preserving full titles in details and accessible names; prioritized actionable items, collapsed sample guidance, made loading/error retry states explicit, and refined responsive density. Added `tests/e2e-today-dispatch.mjs` (registered in `tests/run.mjs`); `b183fbe` prioritizes a queued todo fixture for shared CI previews.

- **收件箱转待办原子 Agent 指派与队列配置（#53，P2；`772ae06`、`a424d59`）**。`POST /api/inbox/:id/convert` 在 `targetKind: "task"` 同一事务内支持可选 `assigneeKind`（默认 `owner` 或 `agent`）、`assigneeId`、互斥截止 `dueDate`（`YYYY-MM-DD`）或 `dueAt`（ISO 时间点）、`queueEnabled`（默认 `false`，需 `assigneeKind: "agent"`）、`queuePolicy`（`manual_only` / `safe_readonly` / `idempotent`）、`queueMaxAttempts`（1–20）、`queueLeaseTtlS`（30–86400）及 `queueAutoRetry`（禁止与 `manual_only` 同用）；转为便签时拒绝上述字段。事务内对目标 Agent 加锁校验存在性、状态与权限（缺失 `404 assignee_unavailable`、撤销或过期 `409 assignee_unavailable`、缺 `tasks:read` `403 assignee_forbidden`、启用自动领取但缺 `tasks:write` / `queue:claim` `403 assignee_queue_forbidden`），失败无半创建或重复派单。所有者 `GET /api/inbox/:id` 返回实时 `targetTask`，转换 200 回显派发/队列字段。新增共享组件 `web/components/TaskDispatchFields.tsx` 并更新 `web/pages/InboxPage.tsx`（含确认前指派/权限/队列摘要、按钮文案与决策一致「创建待办 / 创建并启用自动领取」、表单复位）；同步 `docs/api.md`、`docs/api.zh.md`、`shared/i18n/en/inbox.ts` 与双库契约测试（`tests/unit/inbox-task-dispatch-contract.mts`、`tests/unit/inbox-task-dispatch.test.mts`、`tests/unit/pg-inbox-task-dispatch.test.mts`）及 e2e。
- **Atomic Agent dispatch during Inbox-to-Task conversion (#53, P2; `772ae06`, `a424d59`)**. Extended `POST /api/inbox/:id/convert` (`targetKind: "task"`) to atomically accept optional `assigneeKind` (`owner` default or `agent`), `assigneeId`, mutually exclusive `dueDate` (`YYYY-MM-DD`) or `dueAt` (ISO instant), `queueEnabled` (default `false`; requires `assigneeKind: "agent"`), `queuePolicy` (`manual_only` / `safe_readonly` / `idempotent`), `queueMaxAttempts` (1–20), `queueLeaseTtlS` (30–86400), and `queueAutoRetry` (forbidden with `manual_only`) in the same transaction; disallowed on note conversion. Locks and validates the target Agent inside the transaction (`404 assignee_unavailable` missing, `409 assignee_unavailable` revoked/expired, `403 assignee_forbidden` lacking `tasks:read`, `403 assignee_queue_forbidden` when `queueEnabled: true` lacks `tasks:write`/`queue:claim`), preventing partial creation or duplicate dispatch on failure. Owner `GET /api/inbox/:id` adds live `targetTask`, and convert 200 responses echo dispatch/queue fields. Added `web/components/TaskDispatchFields.tsx` and updated `web/pages/InboxPage.tsx` (pre-confirmation assignee/permission/queue summary, matching **Create task / Create and enable auto-claim** button copy, and form reset); synced `docs/api.md`, `docs/api.zh.md`, `shared/i18n/en/inbox.ts`, dual-engine contract tests (`tests/unit/inbox-task-dispatch-contract.mts`, `tests/unit/inbox-task-dispatch.test.mts`, `tests/unit/pg-inbox-task-dispatch.test.mts`), and e2e tests.

- **验证进度与真机复测状态（Task #18 / #16）**。本次变更（#50 / #51 / #52 / #53，共 8 个提交、40 文件 `+3098/-342`）在合入前已通过对应单测、SQLite/PG17 双库契约、e2e 与分支 CI 覆盖；**真实生产环境与真机复测（含生产任务 #16 / #18 现场验证、真实 Kettu `delivery_blocked` / `deliver_retry` 验收）待 `0.16.0` 部署后执行**。生产任务 #16 / #18 现场保留且未伪造任何回执，本发布说明不夸大为已完成真机验收。
- **Verification and live re-test status (Task #18 / #16)**. All four issues (#50 / #51 / #52 / #53, 8 commits, 40 files `+3098/-342`) passed their unit, SQLite/PG17 dual-engine contract, e2e, and CI checks prior to merging; **live production re-testing (including production Tasks #16 / #18 and real Kettu `delivery_blocked` / `deliver_retry` acceptance) is pending after deploying `0.16.0`**. Production Tasks #16 and #18 remain untouched with no fabricated receipts; these notes do not claim live acceptance.

- **升级与回滚注意**。从 `0.15.1`（或 `0.15.0` / `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`）升级至 `0.16.0` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。本次包含服务端/前端更新与可选 `pinfolio-dispatcher` 插件更新（`pinfolio-channel` 无变更；两款可选 Kettu 插件均独立打包安装，不随服务端镜像自动启用，更新调度器插件前须确认无活跃租约）。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.15.1-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.15.1` (or `0.15.0` / `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`) to `0.16.0` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). This release updates the Pinfolio server/UI and the optional `pinfolio-dispatcher` plugin (`pinfolio-channel` is unchanged; both optional Kettu plugins are packaged and installed separately and never enabled by the server image; reload the dispatcher only with no active lease). Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.15.1-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.15.1] - 待发布 / Pending

- **修复 `pinfolio-channel` 清单文案超出 Kettu 0.2.1 字符上限导致无法安装（`d52ed65`；范围 `3b39087..d52ed65`，2 文件 `+54/-3`）**。真实安装 `integrations/kettu-channel/plugin.json` 生成的安装包被 Kettu 0.2.1 清单校验拒绝（`PLUGIN_BOT_CHANNEL_LIMITS` 中 `description` 与 `help` 上限均为 `300`）。本次精简 `extensions["sh.kettu"].botChannels[0].connection.help.en`（`427` → `281` 字符）与 `extensions["sh.kettu"].description.en`（`301` → `252` 字符），同步微调 `connection.help.zh-CN`（`234` → `239` 字符），`extensions["sh.kettu"].description.zh-CN` 保持 `173` 字符。插件版本仍为 `0.1.0`，权限（`bots.bridge`、`network:<固定域名>`）、`capabilities`、`roles` 与连接 `fields` 语义均不变。
- **Fixed `pinfolio-channel` manifest text exceeding Kettu 0.2.1 character limits (`d52ed65`; range `3b39087..d52ed65`, 2 files `+54/-3`)**. Installing the package built from `integrations/kettu-channel/plugin.json` was rejected by Kettu 0.2.1 manifest validation (`PLUGIN_BOT_CHANNEL_LIMITS` caps both `description` and `help` at `300`). Shortened `extensions["sh.kettu"].botChannels[0].connection.help.en` (`427` → `281` chars) and `extensions["sh.kettu"].description.en` (`301` → `252` chars), and adjusted `connection.help.zh-CN` (`234` → `239` chars); `extensions["sh.kettu"].description.zh-CN` remains `173` chars. Plugin version stays `0.1.0`, and permissions (`bots.bridge`, `network:<pinned domain>`), `capabilities`, `roles`, and connection `fields` semantics are unchanged.

- **新增长度回归测试与真机验收状态**。在 `integrations/kettu-channel/test/channel.test.mjs` 新增回归测试 `manifest botChannels texts and counts stay within Kettu 0.2.1 limits`，对照 Kettu 0.2.1 `PLUGIN_BOT_CHANNEL_LIMITS` 校验渠道数、字段数及各中英文文案的 JS 长度与码点长度上限，并断言最小权限、`capabilities`、`roles` 语义未放宽；无依赖 mock 测试现为 `15/15` 通过（`node --check integrations/kettu-channel/sh.kettu/main.js` 与 `node --test integrations/kettu-channel/test/channel.test.mjs`）。**真机 Channel 派单验收待 `0.15.1` 部署后补测**，本发布说明不声称已完成真机验收；`pinfolio-channel` MVP 已知限制（无 `sessionId`/`requestId`、长回复约 3800 字截断、取消无回调等）及与 `pinfolio-dispatcher` 同令牌/队列互斥说明维持不变。
- **Added manifest limit regression test and live acceptance status**. Added `manifest botChannels texts and counts stay within Kettu 0.2.1 limits` in `integrations/kettu-channel/test/channel.test.mjs`, mirroring Kettu 0.2.1 `PLUGIN_BOT_CHANNEL_LIMITS` to enforce channel/field counts and JS/code-point lengths for every localized text while asserting minimal permissions, `capabilities`, and `roles` semantics remain intact. Dependency-free mock tests now pass `15/15` (`node --check integrations/kettu-channel/sh.kettu/main.js` and `node --test integrations/kettu-channel/test/channel.test.mjs`). **Live Channel dispatch acceptance is pending after deploying `0.15.1`**; these notes do not claim live acceptance. Existing `pinfolio-channel` MVP limitations (missing `sessionId`/`requestId`, ~3800-char reply truncation, no cancel callback) and mutual exclusion with `pinfolio-dispatcher` on the same token/queue remain unchanged.

- **升级与回滚注意**。从 `0.15.0`（或 `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`）升级至 `0.15.1` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。服务端、前端、依赖与数据库均无变更；可选 Kettu 插件（`pinfolio-channel` 与 `pinfolio-dispatcher`）均独立打包安装，不随服务端镜像自动启用。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.15.0-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.15.0` (or `0.14.0` / `0.13.1` / `0.13.0` / `0.12.1`) to `0.15.1` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). There are no server, UI, dependency, or database changes; optional Kettu plugins (`pinfolio-channel` and `pinfolio-dispatcher`) are packaged and installed separately and never enabled by the server image. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.15.0-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.15.0] - 待发布 / Pending

- **新增可选 Pinfolio × Kettu Bot Channel 原生交互插件 MVP（`8f8a73a`、`0cdcbf7`、`6d89700`、`6d07ef9`；范围 `18972ae..6d07ef9`，10 文件 `+2503/-2`）**。新增独立可选集成 `integrations/kettu-channel/`（插件 `pinfolio-channel` `0.1.0`，含 `plugin.json`、`sh.kettu/main.js`、`prepare.mjs`、双语 README 与 mock 测试 `test/channel.test.mjs`、`test/fake.mjs`），通过 Kettu 官方 **Bot Channel API** 将一个固定 HTTPS Pinfolio Agent 队列接入指定 Bot 的正常页面顶部对话条（`chatId: "pinfolio-queue"`、`isDirect: false`、每任务唯一 `key`/`keyTitle`），让 owner 可在原生可见的 `BotChat` 中直接查看、发消息、审批或停止回合。仅申请最小权限 `bots.bridge` 与构建时固定的 `network:<域名>`（`prepare.mjs` 将占位域名 `pinfolio.invalid` 替换为小写公共 DNS HTTPS 根源，拒绝重定向，单次请求超时 20 秒），不申请 `bots.manage`、`background`、`workspace.read`、`sessions.content`、`requests.answer`、终端或文件权限；per-Bot connection 的令牌存 Kettu 钥匙串（`secret`）且不设默认值/不回显，自定义角色 `pinfolio-queue` 默认与可选权限保持 `ask`/`ignore`，`replyReview: false`，`capabilities.replyModes` 仅声明 `["full"]`。后台每 60 秒轮询 Pinfolio Agent API（并发 1），保留与 Dispatcher 一致的 claim 幂等键、租约/围栏、仅内存保存 `leaseProof`、约 1/3 剩余租期心跳（1–30 秒）、`unknown` 锁与人工对账/解除锁定语义，以及最近 8 条脱敏历史；收到 `botChannel.reply` 后按匹配 `connection` 与 `deliveryId === operationId` 处理，`done` 经校验后以独立幂等键写入结果便签并调用 `queue_submit` 推进至 `in_review`，`failed` 调用 `queue_fail`（`retryClass: "none"`）。`6d89700` 与 `6d07ef9` 收紧 `privateText` 本机路径与双向/控制字符检测、严格校验 `inbound` 的 `routed` 结果并脱敏 `ignored` 原因。
- **New optional Pinfolio × Kettu Bot Channel native-interaction plugin MVP (`8f8a73a`, `0cdcbf7`, `6d89700`, `6d07ef9`; range `18972ae..6d07ef9`, 10 files `+2503/-2`)**. Added the standalone optional integration `integrations/kettu-channel/` (plugin `pinfolio-channel` `0.1.0`, containing `plugin.json`, `sh.kettu/main.js`, `prepare.mjs`, bilingual READMEs, and mock tests `test/channel.test.mjs` and `test/fake.mjs`), bridging one fixed HTTPS Pinfolio Agent queue into a Bot's normal top chat bar (`chatId: "pinfolio-queue"`, `isDirect: false`, unique per-task `key`/`keyTitle`) through Kettu's official **Bot Channel API** so the owner can view, message, approve, or stop turns in native `BotChat`. Requests only minimal permissions `bots.bridge` and pinned `network:<domain>` (`prepare.mjs` replaces `pinfolio.invalid` with a lowercase public DNS HTTPS root origin, refuses redirects, 20 s per-request timeout), without requesting `bots.manage`, `background`, `workspace.read`, `sessions.content`, `requests.answer`, shell, or filesystem access; per-Bot connection tokens are stored as Kettu secrets with no default/echo, custom role `pinfolio-queue` uses `ask` (`ignore`/`ask`), `replyReview: false`, and `capabilities.replyModes` declares `["full"]` only. Polls Pinfolio Agent API every 60 s (concurrency 1) with the same claim idempotency, lease/fencing, in-memory-only `leaseProof`, ~1/3 remaining-lease heartbeats (1–30 s), `unknown` holds, manual reconcile/unlock, and last-8 redacted history semantics as the dispatcher. Processes only matching `connection` and `deliveryId === operationId` `botChannel.reply` events: validated `done` replies create a result note and call `queue_submit` to `in_review` under separate idempotency keys, and `failed` calls `queue_fail` (`retryClass: "none"`). Commits `6d89700` and `6d07ef9` tightened `privateText` path and bidi/control-character checks, enforced strict `routed` inbound verification, and sanitized `ignored` reasons.

- **与 `pinfolio-dispatcher` 互斥、索引与已知限制**。保留 `integrations/kettu-dispatcher/` 作为独立 `bot_private` 隔离工作请求模式，并在 `docs/README.md` 新增 `pinfolio-channel` 入口、在双语 `integrations/kettu-dispatcher/README*.md` 注明**请勿在同一 Pinfolio Agent 令牌/队列上同时自动启用 `pinfolio-dispatcher` 与 `pinfolio-channel`**。已如实记录 MVP 已知限制：Bot Channel API **不返回 `sessionId` / `requestId`**（不伪造 `kettu://` 链接）；宿主回复格式器可能截断 `payload.body`（`full` 约 3800 / `summary` 约 1200 字，检测到疑似截断即 fail-closed 停止自动提交）；**用户在 Kettu 取消回合不触发回调**（需租约到期或在 Pinfolio 收回后解除锁定）；**用户在 Kettu 会话内的直接追问留在 Kettu**；首次须在 Bot 设置中允许 `chatId: "pinfolio-queue"` 入群并同意 `pinfolio-queue`（`ask`）角色一次，之后每任务自动创建独立对话。
- **Mutual exclusion with `pinfolio-dispatcher`, docs indexing, and known limitations**. Keeps `integrations/kettu-dispatcher/` as the isolated `bot_private` work-request mode, indexes `pinfolio-channel` in `docs/README.md`, and notes in both `integrations/kettu-dispatcher/README*.md` guides **not to auto-enable `pinfolio-dispatcher` and `pinfolio-channel` simultaneously on the same Pinfolio Agent token/queue**. Known MVP limitations are documented accurately: the Bot Channel API **does not return `sessionId` or `requestId`** (no fabricated `kettu://` links); host reply formatting may truncate `payload.body` (~3800 chars `full` / ~1200 `summary`, failing closed when truncation is detected); **cancelling a turn in Kettu emits no callback** (let the lease expire or reclaim it in Pinfolio, then unlock); **direct follow-up messages stay in Kettu**; and the owner approves `chatId: "pinfolio-queue"` group access and the `pinfolio-queue` (`ask`) role once, after which each queued task opens its own visible chat automatically.

- **验证与真机验收状态**。官方 Bot Channel 机制此前已在 PoC 中于本机 Kettu 0.2.1 验证原生可见、回调与 dedup；**`pinfolio-channel` MVP 本身当前仅通过无依赖 mock 测试（`node --check integrations/kettu-channel/sh.kettu/main.js` 与 `node --test integrations/kettu-channel/test/*.test.mjs`，14/14 通过）与代码审查，真机 Channel 派单验收待 `0.15.0` 部署后执行**。本发布说明不声称 MVP 已完成真机验收或无限制。
- **Verification and live acceptance status**. The underlying official Bot Channel mechanism was previously verified via PoC on local Kettu 0.2.1 for native visibility, callbacks, and dedup; **the `pinfolio-channel` MVP itself has passed only dependency-free mock tests (`node --check integrations/kettu-channel/sh.kettu/main.js` and `node --test integrations/kettu-channel/test/*.test.mjs`, 14/14 passing) and code review — live Channel dispatch acceptance is pending after deploying `0.15.0`**. These notes do not claim live MVP acceptance or absence of limitations.

- **升级与回滚注意**。从 `0.14.0`（或 `0.13.1` / `0.13.0` / `0.12.1`）升级至 `0.15.0` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。服务端、前端、依赖与数据库均无变更；可选 Kettu 插件（`pinfolio-channel` 与 `pinfolio-dispatcher`）均独立打包安装，不随服务端镜像自动启用。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.14.0-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.14.0` (or `0.13.1` / `0.13.0` / `0.12.1`) to `0.15.0` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). There are no server, UI, dependency, or database changes; optional Kettu plugins (`pinfolio-channel` and `pinfolio-dispatcher`) are packaged and installed separately and never enabled by the server image. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.14.0-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.14.0] - 待发布 / Pending

- **Kettu 调度器可读唯一派发标题、最近历史与隐私脱敏（#49，`f4f6866`、`0ba7dd9`；范围 `c539093..0ba7dd9`，21 文件 `+980/-83`）**。升级 `integrations/kettu-dispatcher/`（插件版本仍为 `0.1.0`）：派发标题改为可读且唯一的 `Pinfolio #<taskId> · <截断标题> · <operationId>`（受工具 `maxLength` 约束且上限 96 字符），在调用 `handoff_to_bot` 前先持久化实际发送的标题与关联信息；若 `maxLength` 不足以容纳完整关联编号则在领取前拒绝（`title_too_short`），只读对账继续兼容旧版 `Pinfolio <operationId>` 标题而不盲目重派。标题或正文含凭据时在派发前拒绝（`unsafe_content`），标题含本机路径则脱敏；结果证据接受相对文件名或可复核的 `https://` 链接并拒绝本机绝对路径与带凭据 URL。绑定 Bot 保存最近 8 条脱敏历史（支持重启恢复与按 `taskId` 筛选，拒绝非法筛选，切换 Bot 时清空；不影响 `unknown` 与人工解除锁定语义）。上报真实 `botId`/`botName`/`handle`、`host: local`（及可选 `hostLabel`）与 `project` 元数据；`0ba7dd9` 加固存储脱敏，将含路径的 `projectKey` 与不安全的 `projectName` 转为哈希标识 `ref-...`（或置空），避免本机路径/秘密写入存储、心跳或便签。结果便签与提交摘要保留原任务标题、`taskId`、`attemptId`、`operationId`、`kettu://request/<requestId>`，仅在 Kettu 返回可验证的有效 `sessionId` 时生成 `kettu://session/<sessionId>`，否则明确标注会话未建立或未返回。
- **Kettu dispatcher discoverable titles, recent history, and privacy hardening (#49, `f4f6866`, `0ba7dd9`; range `c539093..0ba7dd9`, 21 files `+980/-83`)**. Updated `integrations/kettu-dispatcher/` (plugin remains `0.1.0`): dispatch titles now use the readable, unique format `Pinfolio #<taskId> · <clipped title> · <operationId>` (bounded by tool `maxLength`, capped at 96 chars) and are persisted with correlation data before `handoff_to_bot`. If `maxLength` cannot hold the full correlation ID, the job refuses before claim (`title_too_short`); read-only reconciliation keeps accepting legacy `Pinfolio <operationId>` titles without blind replay. Task titles or text containing credentials fail closed before handoff (`unsafe_content`), and local paths in titles are redacted; evidence accepts relative paths or reviewable `https://` URLs while rejecting local absolute paths and credential-bearing URLs. Stores the last 8 redacted runs for the bound Bot (persisted across restarts, filterable by `taskId`, rejecting invalid filters, cleared when switching Bots; never weakens `unknown` or manual unlock locks). Reports real `botId`/`botName`/`handle`, `host: local` (with optional `hostLabel`), and `project` metadata; `0ba7dd9` hardens storage redaction by hashing path-like `projectKey` and unsafe `projectName` values to `ref-...` (or empty) so local paths and secrets never enter storage, heartbeats, or notes. Result notes and submit summaries preserve the original task title, `taskId`, `attemptId`, `operationId`, and `kettu://request/<requestId>`, emitting `kettu://session/<sessionId>` only for verified valid IDs and otherwise marking the session unavailable.

- **Pinfolio 外部 Agent 执行追踪与任务详情展示（#49，无新增迁移）**。新增 `shared/kettu.ts` 与 `server/contexts/queue/domain/work-trace.ts`，扩展 `POST /api/agent/queue/attempts/:id/heartbeat` 接受可选结构化 `kettu` 元数据，复用 `queue_attempts.progress_summary` 的服务端 `@kettu/1 ` 前缀存储（无新增数据库迁移），拒绝伪造前缀、缺 `externalRunId`、`progress` 与 `status` 不一致、敏感/路径字符及 `botId`/`project`/`sessionId` 篡改；各阶段记录不可变的 `firstSeen` UTC 时间，响应保留 `progressSummary: "Kettu <status>"` 并附加 `kettu`。事务中心详情（`web/pages/TasksPage.tsx`、`web/styles/tasks.css`、`shared/i18n/en/tasks.ts`）新增「外部 Agent 执行 · UTC」区块，展示阶段时间线（按 `firstSeen` 排序、区分创建/领取/心跳/交付）、Bot/主机（去重 `local`）/项目信息、`kettu://request/<id>` 与已验证 `kettu://session/<id>` 链接及复制按钮、等待授权/失败/租约异常/未知状态提示。同步更新 `docs/api*.md`、`docs/agent*.md` 与 `integrations/kettu-dispatcher/README*.md`，补充首次配置与会话可见性说明（派发为独立工作请求不进入 Bot 主聊天、私有 `bot_private` 与归档会话查找方式、不申请 `sessions.content`、不自动修改 Bot 隐私或自动归档设置、后台插件 API 不提供执行主机在线状态）。
- **Pinfolio external Agent execution trace and task detail UI (#49, no new migrations)**. Added `shared/kettu.ts` and `server/contexts/queue/domain/work-trace.ts`, extending `POST /api/agent/queue/attempts/:id/heartbeat` to accept optional validated `kettu` metadata stored in `queue_attempts.progress_summary` under the server-only `@kettu/1 ` prefix (no schema migration). Rejects forged prefixes, missing `externalRunId`, `progress`/`status` mismatches, credentials or path characters, and `botId`/`project`/`sessionId` tampering; records per-stage `firstSeen` UTC timestamps and returns `progressSummary: "Kettu <status>"` with structured `kettu`. Task details (`web/pages/TasksPage.tsx`, `web/styles/tasks.css`, `shared/i18n/en/tasks.ts`) add an **External Agent execution · UTC** section with stage timeline (created, claimed, `firstSeen` stages, renewed heartbeat, finished), Bot/host (deduplicating `local`)/project info, `kettu://request/<id>` and verified `kettu://session/<id>` links with copy buttons, and alerts for waiting approval, failure, stale leases, or unknown status. Updated `docs/api*.md`, `docs/agent*.md`, and `integrations/kettu-dispatcher/README*.md` with setup and visibility notes (dispatches are separate work requests outside main chat, checking `bot_private` and archived sessions, never requesting `sessions.content`, never altering Bot privacy/auto-archive settings, and no host online/offline presence API).

- **测试覆盖与真实验收状态（#49）**。新增 `tests/unit/work-trace.test.mts` 与 `tests/e2e-external-work.mjs`（已接入 `tests/run.mjs` 的 `ci` 套件），扩展 `integrations/kettu-dispatcher/test/dispatcher.test.mjs`（本版复跑 27/27 通过）与 `integrations/kettu-dispatcher/checks/dual.mjs`（配合 `checks/fake.mjs` 校验双库 SQLite/PG17 对伪造前缀、缺 `externalRunId`、状态不一致与 `botId`/`project`/`sessionId` 篡改的拒绝）。**真实 Kettu UI 可见性验收尚未完成**，待 `0.14.0` 部署后由下一阶段复测，Issue #49 暂不关闭；本发布说明仅陈述已通过的插件 mock、隔离 SQLite/PG17 与前端 e2e/单测覆盖。
- **Test coverage and live acceptance status (#49)**. Added `tests/unit/work-trace.test.mts` and `tests/e2e-external-work.mjs` (registered in the `ci` suite of `tests/run.mjs`), expanded `integrations/kettu-dispatcher/test/dispatcher.test.mjs` (27/27 passing on this release check), and expanded `integrations/kettu-dispatcher/checks/dual.mjs` (with `checks/fake.mjs`) to verify dual-engine SQLite/PG17 rejection of forged prefixes, missing `externalRunId`, status mismatches, and `botId`/`project`/`sessionId` tampering. **Live Kettu UI visibility acceptance is pending re-test after deploying 0.14.0**, and Issue #49 remains open; these notes claim only verified plugin mock, isolated SQLite/PG17, unit, and frontend e2e coverage.

- **升级与回滚注意**。从 `0.13.1`（或 `0.13.0` / `0.12.1`）升级至 `0.14.0` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。本次包含 Pinfolio 服务端/前端改动（任务详情外部执行追踪与心跳元数据校验）及可选 Kettu 调度器插件更新（插件独立打包安装，更新前须确认无活跃租约并在完成后重新核对连接）。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.13.1-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.13.1` (or `0.13.0` / `0.12.1`) to `0.14.0` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). This release updates both the Pinfolio server/UI (heartbeat metadata validation and external work trace section) and the optional Kettu dispatcher plugin (packaged and installed separately; reload only with no active lease, then re-verify the connection). Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.13.1-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.13.1] - 待发布 / Pending

- **Kettu Dispatcher 慢代理请求超时修复（#48，`fd9353e`）**。在真实 Kettu 验收排查中发现 `integrations/kettu-dispatcher/sh.kettu/main.js` 的 `client()` 对 `network.fetch` 使用的 `timeoutMs: 5000` 在较慢代理 TLS 握手（实测约 5.2–5.4 秒）下不足，导致「检测连接」报 `offline`。本次仅将单次请求超时调整为 `20000` ms（范围 `55503cc..fd9353e`，4 文件 `+17/-3`），未放宽来源固定、`redirect: 'manual'`、权限边界、租约续租/围栏、幂等键或状态机校验；空闲轮询仍保持每分钟一次。同步在 `integrations/kettu-dispatcher/test/dispatcher.test.mjs` 新增回归测试（断言所有 GET/POST 请求均为 `init.timeoutMs === 20000`），并在双语插件 README 补充 20 秒请求超时说明。
- **Kettu Dispatcher slow proxy handshake timeout fix (#48, `fd9353e`)**. Live Kettu acceptance found that `timeoutMs: 5000` on `network.fetch` inside `client()` in `integrations/kettu-dispatcher/sh.kettu/main.js` was too short for slower proxy TLS handshakes (observed at ~5.2–5.4 s), causing **Check connection** to report `offline`. Increased only the per-request timeout to `20000` ms (range `55503cc..fd9353e`, 4 files `+17/-3`) without relaxing origin pinning, `redirect: 'manual'`, permission boundaries, lease renewal/fencing, idempotency keys, or state machine checks; idle polling remains at one minute. Added a regression test in `integrations/kettu-dispatcher/test/dispatcher.test.mjs` asserting `init.timeoutMs === 20000` on all GET/POST requests, and documented the 20-second request timeout in both plugin READMEs.

- **真实 Kettu 验收进展与待补测分支（#48）**。本补丁修复来自真实 Kettu 验收；核心拉取交付链路已验证通过：`read_ok` → 候选 1 → 领取任务 #9 → `handoff_to_bot` 到杂活 Bot（request `req-f7b9a4dffac0`，session `48d64bc4-69d7-452f-aa4c-dd400f8956ce`）→ `delivered` → 结果便签 #623 → `queue_submit` → `in_review`（`queueState=submitted`，单次 Attempt #1 / Epoch 2，未重复派发）。「等待审批 / 暂停」真实验收分支仍待补测，Issue #48 仍开放；插件 README 保留既有的待验收口径，不代表全部分支均已完成。
- **Live Kettu acceptance status and pending branches (#48)**. This patch originated from live Kettu acceptance. The core pull-to-review chain passed live verification: `read_ok` → candidate 1 → claim task #9 → `handoff_to_bot` to the 杂活 Bot (request `req-f7b9a4dffac0`, session `48d64bc4-69d7-452f-aa4c-dd400f8956ce`) → `delivered` → result note #623 → `queue_submit` → `in_review` (`queueState=submitted`, single Attempt #1 / Epoch 2, no duplicate dispatch). Live acceptance for the **waiting for approval / pause** branches remains pending, and Issue #48 remains open. Plugin READMEs retain their conservative pending-acceptance wording to avoid implying full branch completion.

- **升级与回滚注意**。从 `0.13.0` 升级至 `0.13.1` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。服务端、依赖与数据库均无变更；可选 Kettu 调度器独立打包安装，更新插件前须确认无活跃租约并在完成后按说明重新核对连接。升级前仍应备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.13.0-ssh` 与对应升级前备份一并恢复。更早版本升级路径见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.13.0` to `0.13.1` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). There are no server, dependency, or database changes; the optional Kettu dispatcher is packaged and installed separately (reload only with no active lease, then re-verify the connection). Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.13.0-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths, see `docs/upgrade.md`.

## [0.13.0] - 待发布 / Pending

- **可选 Pinfolio × Kettu 本地 Dispatcher 插件（#48，P1 Feature；`3a8afff`、`afafeaa`、`efc443a`、`ee4761d`）**。新增独立可选集成 `integrations/kettu-dispatcher/`（插件 `0.1.0`，含 `plugin.json`、`sh.kettu/main.js`、`prepare.mjs` 与双语 README），面向单执行机、单 Pinfolio Agent、单本机 Bot 与单项目场景，并发固定为 1、默认暂停（`paused`），不修改 Pinfolio 服务端、依赖、数据库或迁移，也无需开放入站端口或启用 Webhook。`prepare.mjs` 将占位域名 `pinfolio.invalid` 替换为小写公共 DNS 主机名并同时固定于清单与脚本（拒绝路径、查询串、嵌入认证、通配、私网、IP 与重定向）。声明 Kettu API 1 最小权限集：`background`、`network:<固定域名>`、`workspace.read` 与高权限 `bots.manage`（仅调用 `list_bots`、`read_bot_work`、`handoff_to_bot`，不授予文件、终端、SSH 或代批权限）；请求固定 HTTPS origin 且 `redirect: 'manual'`、超时 5 秒。
- **Optional Pinfolio × Kettu local Dispatcher plugin (#48, P1 Feature; `3a8afff`, `afafeaa`, `efc443a`, `ee4761d`)**. Added the standalone optional integration `integrations/kettu-dispatcher/` (plugin `0.1.0`, containing `plugin.json`, `sh.kettu/main.js`, `prepare.mjs`, and bilingual READMEs) for one execution computer, one Pinfolio Agent, one local Bot, and one project, with concurrency fixed at 1 and paused by default. It makes no changes to the Pinfolio server, dependencies, database, or migrations, and requires no inbound port or Webhook. `prepare.mjs` replaces the placeholder `pinfolio.invalid` with a lowercase public DNS hostname pinned in both the manifest and script (rejecting paths, queries, embedded credentials, wildcards, private networks, IPs, and redirects). Declares Kettu API 1 minimal permissions: `background`, `network:<approved domain>`, `workspace.read`, and privileged `bots.manage` (calling only `list_bots`, `read_bot_work`, and `handoff_to_bot`, with no filesystem, shell, SSH, or approval powers), enforcing pinned HTTPS origin with `redirect: 'manual'` and a 5 s timeout.

- **主动拉取队列闭环、围栏与人工恢复（#48）**。支持无凭据检查后台工具（`schema_ok` / `unsupported`）与「仅试运行」（查询候选、权限与工具而不领取派发）；开启自动领取后轮询 `queue/available?limit=1` 并以 `taskId`、`version`、`workerId`、`operationId` 和幂等键领取（409 刷新跳过，超时按原键查回执）。`leaseProof` 仅保留在当前脚本内存，普通存储仅保存绑定、尝试元数据、纪元、版本、时间戳与固定状态码；派发前先心跳确认授权并持久化 dispatch intent，收到 `requestId` 后上报 `externalRunId` 并按剩余租期约三分之一（最长 30 秒）续租。`accepted`、`running`、`waiting_user` 继续心跳（审批由用户在 Kettu 完成）；完成时仅接受非空字符串 `report` 与 `evidence` 的完整 JSON 回复（建议少于 8 KB、避免代码围栏，截断/缺失/疑似含凭据停止自动提交），分别以独立幂等键创建结果便签并提交 `queue_submit` 至 `in_review`。`unknown`、歧义领取或重启丢证明时保持锁定并暂停（`ee4761d`），支持只读对账、复查已恢复尝试与所有者核实副作用后「解除锁定并保持暂停」。外部副作用不保证 exactly-once。
- **Pull-based queue loop, fencing, and manual recovery (#48)**. Supports credential-free tool probing (`schema_ok` / `unsupported`) and dry-run mode (checks candidates, scopes, and tools without claiming or dispatching). When enabled, polls `queue/available?limit=1` and claims with `taskId`, `version`, `workerId`, `operationId`, and an idempotency key (409 ends the cycle; timeouts check receipts using the original key). Keeps `leaseProof` solely in script memory while persisting only bindings, attempt metadata, epochs, versions, timestamps, and fixed status codes. Before handoff, renews the lease and persists dispatch intent; after receiving `requestId`, reports `externalRunId` and renews at roughly one third of remaining TTL (capped at 30 s). Keeps renewing during `accepted`, `running`, and `waiting_user` (native approvals stay in Kettu). Completed runs require a complete JSON reply with nonempty string `report` and `evidence` fields (recommended under 8 KB, no code fences; truncated, missing, or suspicious replies halt automatic delivery), creating the result note and calling `queue_submit` to `in_review` under separate idempotency keys. Ambiguous claims, `unknown` outcomes, and lost proofs remain locked and paused (`ee4761d`), supporting read-only reconciliation, inspection of recovered attempts, and **Unlock and stay paused** only after owner review. External side effects have no exactly-once guarantee.

- **隔离测试、文档入口与待验收边界（#48）**。新增无依赖单测 `integrations/kettu-dispatcher/test/dispatcher.test.mjs` 与隔离双库检查 `integrations/kettu-dispatcher/checks/dual.mjs`（配合 `checks/fake.mjs`，通过模拟 Kettu 与真实隔离 SQLite/临时 PG17 应用路由验证并发竞争 200/409、崩溃恢复、丢响应对账与本机 Bot 检查），并同步 `docs/README.md`、`docs/agent.zh.md`、`docs/agent.md` 的集成入口说明。**真实 Kettu 测试 Bot 验收尚未执行**（待用户按 `integrations/kettu-dispatcher/README.zh.md` 完成一次性配置后在独立 HTTPS 测试实例与无副作用只读 Bot 上验收）；本版本发布说明仅记录已核实的 mock Kettu + 隔离 SQLite/PG17 测试能力，不代表真实验收已完成。
- **Isolated tests, docs entry points, and pending live acceptance (#48)**. Added dependency-free unit tests `integrations/kettu-dispatcher/test/dispatcher.test.mjs` and dual-engine checks `integrations/kettu-dispatcher/checks/dual.mjs` (with `checks/fake.mjs`, verifying 200/409 claim races, crash recovery, dropped-response reconciliation, and local Bot checks against mock Kettu and real isolated SQLite / temporary PG17 app routes), and linked the integration from `docs/README.md`, `docs/agent.zh.md`, and `docs/agent.md`. **Live acceptance with a real Kettu test Bot is pending** (follow `integrations/kettu-dispatcher/README.md` for one-time setup on an isolated HTTPS test instance and a read-only Bot with no side effects); these notes cover verified mock Kettu and isolated SQLite/PG17 tests only.

- **升级与回滚注意**。从 `0.12.1` 升级至 `0.13.0` **无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。Kettu 本地调度器为独立可选插件，不随服务端镜像自动安装或启用；从 `0.12.1` 升级前仍应先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.12.1-ssh` 与对应升级前备份一并恢复。更早版本升级路径（`0.12.0` → `0.13.0` 需应用 `0018`/`v28` 等）见 `docs/upgrade.zh.md`。
- **Upgrade and rollback notes**. Upgrading from `0.12.1` to `0.13.0` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). The Kettu local dispatcher is an optional standalone plugin and is neither bundled into nor enabled by the server image. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.12.1-ssh` together with the matching pre-upgrade backup. For earlier upgrade paths (e.g., `0.12.0` → `0.13.0` applies `0018`/`v28`), see `docs/upgrade.md`.

## [0.12.1] - 待发布 / Pending

- **数据库性能索引与表级 autovacuum 调优（`0018_db_perf_indexes` / SQLite `v28`，`bba7d76`）**。双库删除冗余索引 `idx_host_metrics_host_ts`（主键 `(host, ts)` 已支持按主机时间序列双向扫描），新增 5 个查询/部分索引：`idx_tasks_project_id_desc`（`tasks(project_id, id DESC)`）、`idx_project_links_materials`（`project_links(project_id, id DESC) WHERE kind <> 'task'`）、`idx_agent_audit_grant`（`agent_audit(agent_id, action, resource_id) WHERE key_hash IS NOT NULL`）、`idx_automation_runs_rate`（`automation_runs(rule_id, started_at) WHERE matched = 1`）与 `idx_inbox_target`（`inbox_items(target_kind, target_id) WHERE target_id IS NOT NULL`）。PG17 另设表级 `autovacuum` `reloptions`：`host_metrics` 为 `autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02`，`background_jobs` 与 `incident_cursor` 为 `autovacuum_vacuum_threshold = 500, autovacuum_analyze_threshold = 1000`。仅增删索引与 PG 表级参数，不增删表或序列；业务表/序列/高水位数量保持 **64 / 40 / 28**。
- **Database performance indexes and table-level autovacuum tuning (`0018_db_perf_indexes` / SQLite `v28`, `bba7d76`)**. Dropped the redundant `idx_host_metrics_host_ts` index on both engines (primary key `(host, ts)` already supports bidirectional per-host scans) and added 5 query/partial indexes: `idx_tasks_project_id_desc` (`tasks(project_id, id DESC)`), `idx_project_links_materials` (`project_links(project_id, id DESC) WHERE kind <> 'task'`), `idx_agent_audit_grant` (`agent_audit(agent_id, action, resource_id) WHERE key_hash IS NOT NULL`), `idx_automation_runs_rate` (`automation_runs(rule_id, started_at) WHERE matched = 1`), and `idx_inbox_target` (`inbox_items(target_kind, target_id) WHERE target_id IS NOT NULL`). PG17 also sets table-level `autovacuum` `reloptions`: `host_metrics` (`autovacuum_vacuum_scale_factor = 0.05, autovacuum_analyze_scale_factor = 0.02`), `background_jobs` and `incident_cursor` (`autovacuum_vacuum_threshold = 500, autovacuum_analyze_threshold = 1000`). Table, sequence, and high-water counts stay **64 / 40 / 28**.

- **热查询优化：LATERAL 探查、松散索引扫描与子查询合并（`9da24ab`、`8ab8dc9`、`8cb621f`）**。PG17 观测仓储 `getLatestHeartbeats` 由 `DISTINCT ON (monitor_id)` 改为 `CROSS JOIN LATERAL ... ORDER BY time DESC, id DESC LIMIT 1`（按传入 `unnest($1::bigint[])` 或 `monitors`），命中 `idx_heartbeats_monitor_time_id` 索引早停避免全表扫描（`9da24ab`）。PG17 与 SQLite 的 `latestSamples` 改为递归 CTE 松散索引扫描枚举主机并逐主机按 `(host, ts DESC) LIMIT 1` 取最新样本（PG 使用 `CROSS JOIN LATERAL`），消除全表/全索引扫描排序与临时文件（`8ab8dc9`）。保存视图监控查询 `view-query-port.ts` 将每行重复展开的 6 处最新心跳相关子查询（`status` × 4、`ping`、`time`）合并为单次 `LEFT JOIN LATERAL`（PG）/ `LEFT JOIN heartbeats`（SQLite）并配合 `WITH evaluated AS MATERIALIZED`（`8cb621f`）。
- **Hot-query optimizations: LATERAL lookups, loose index scan, and merged heartbeat join (`9da24ab`, `8ab8dc9`, `8cb621f`)**. Replaced `DISTINCT ON (monitor_id)` in PG17 `getLatestHeartbeats` with `CROSS JOIN LATERAL ... ORDER BY time DESC, id DESC LIMIT 1` (driven by `unnest($1::bigint[])` or `monitors`) so lookups stop early on `idx_heartbeats_monitor_time_id` instead of scanning the full table (`9da24ab`). Rewrote `latestSamples` on both PG17 and SQLite as a recursive CTE loose index scan with per-host `LIMIT 1` lookup (via `CROSS JOIN LATERAL` on PG), eliminating full scan sorting and temp files (`8ab8dc9`). Collapsed repeated per-row latest-heartbeat subqueries in saved-view monitor queries (`view-query-port.ts`) into a single `LEFT JOIN LATERAL` (PG) / `LEFT JOIN heartbeats` (SQLite) with `WITH evaluated AS MATERIALIZED` (`8cb621f`).

- **队列热路径精简与 PG 自动领取截止时间修复（`7023616`）**。提取 `deadlineMsExpr(pg)` 统一 `available` 与 `claim` 的截止时间排序表达式，修复 PG 自动领取原使用 `COALESCE(due_at, due_date || 'T15:59:59.999Z', '9999-12-31T23:59:59.999Z')` 导致的排序偏差，改为与 `available` 一致的毫秒纪元数值比较；将 `claim` 中获取 `MAX(attempt_no)` 与最近 `operation_id` 的两条 `queue_attempts` 查询合并为单条 `ORDER BY attempt_no DESC LIMIT 1`；心跳续租在 `task.queue_state` 已为 `'running'` 时跳过无变化的 `UPDATE tasks`（SQL 另加 `AND queue_state<>'running'` 防护，不递增 `tasks.version`）。
- **Queue hot-path streamlining and PG auto-claim deadline fix (`7023616`)**. Extracted `deadlineMsExpr(pg)` so PG `claim` orders by numeric epoch milliseconds matching `available`, fixing the deadline ordering expression mismatch in PG auto-claim; merged the two `queue_attempts` queries in `claim` (`MAX(attempt_no)` and latest `operation_id`) into a single `ORDER BY attempt_no DESC LIMIT 1` lookup; and skipped the no-op `UPDATE tasks SET queue_state='running'` during heartbeat when `task.queue_state` is already `'running'` (with an `AND queue_state<>'running'` SQL guard, never bumping `tasks.version`).

- **测试与文档同步（`ab5d678`、`22beaba`）**。新增 `tests/unit/db-perf-indexes.test.mts` 覆盖 SQLite `v27 → v28`、PG17 `0017 → 0018`（索引增删、表级 `autovacuum` `reloptions`、幂等重跑）及 `0017` 旧包预检拒绝与恢复兼容性；更新 `pg-restore-drill`、`monitor-perf`、`metrics-hosts`、`pg-r3a-monitoring-hosts`、`pg-saved-views`、`saved-views-contract`、`saved-views`、`pg-queue`、`queue-contract`、`queue-sqlite` 等测试，并同步 `docs/api*.md`、`docs/backup-restore*.md`、`docs/pg-migration-spec.md`、`docs/upgrade*.md` 与 `tests/README.md`。
- **Tests and docs (`ab5d678`, `22beaba`)**. Added `tests/unit/db-perf-indexes.test.mts` covering SQLite `v27 → v28`, PG17 `0017 → 0018` (index changes, table-level `autovacuum` `reloptions`, idempotency), and `0017` archive preflight rejection / restore compatibility; updated `pg-restore-drill`, `monitor-perf`, `metrics-hosts`, `pg-r3a-monitoring-hosts`, `pg-saved-views`, `saved-views-contract`, `saved-views`, `pg-queue`, `queue-contract`, and `queue-sqlite` tests; and synced `docs/api*.md`, `docs/backup-restore*.md`, `docs/pg-migration-spec.md`, `docs/upgrade*.md`, and `tests/README.md`.

- **升级与回滚注意**。从 `0.12.0` 升级至 `0.12.1` 需应用 PG17 `0018_db_perf_indexes`（0001–0018 共 18 项）或 SQLite `v28`（仅索引增删与 PG17 表级 `autovacuum` 参数；业务表/序列/高水位仍为 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**；历史 `0.10.0` 为 63/39/27，`0.9.0` 为 52/31/17）。因 `tools/restore-drill.ts` 严格校验完整迁移清单与摘要，用 `0.12.1`（`0018`）演练 `0.12.0`（`0017`）旧包会在预检与完整演练报 `migration-mismatch`（`0017` 旧包须用匹配 `0.12.0` 源码演练）；`restorePgBackup` 仍兼容将 `0017` 快照恢复到已迁移至 `0018` 的目标库。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.12.0-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Upgrading from `0.12.0` to `0.12.1` applies PG17 `0018_db_perf_indexes` (0001–0018, 18 migrations total) or SQLite `v28` (index changes and PG17 table-level `autovacuum` settings only; counts remain **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables**; historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). Because `tools/restore-drill.ts` strictly checks the full migration list and checksums, drilling a `0.12.0` (`0017`) archive with `0.12.1` (`0018`) code fails with `migration-mismatch` (use matching `0.12.0` source for `0017` archives); `restorePgBackup` still accepts `0017` snapshots into a `0018`-migrated target. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.12.0-ssh` together with the matching pre-upgrade backup.

## [0.12.0] - 待发布 / Pending

- **收件箱直接归入项目（#47，P1 Feature）**。转换前新增可搜索的「归入项目（可选）」控件（`web/pages/inbox/ProjectTargetPicker.tsx`），仅活跃可用项目可选（同名项目按编号与状态辨别，归档或已删除项目不可选并说明）；规则建议识别的候选项目仅置于推荐位供点击确认，不会自动选中。转便签支持显式关联多个活跃项目（共享同一份便签不复制）并可选 `normal`（默认）或 `project_only` 作用域（`project_only` 须至少一个活跃项目）；转待办新增轻量确认区，支持确认或调整标题、描述、优先级及最多一个活跃项目（`single_project_only`）。后端在同事务内按项目 ID 升序加锁核验存在性、活跃状态与版本，原子提交新记录、项目成员关系、`scope`、附件与回执；缺失/归档/版本冲突分别返回 `404 project_unavailable`、`409 project_archived`、`409 project_conflict` 且保留原箱项与草稿，绝不静默降级为无归属记录。幂等重放时若原关联项目已被解除，返回 `409 target_unlinked` 并附带 `resourceId`。所有者 `GET /api/inbox/:id` 为已转换项返回 `targetProjects` 与便签 `targetScope`（不向 Agent 端点暴露），回执及详情直达项目/便签/待办并提供「补关联项目」；Agent 端不扩权且仅保留原有建议能力。
- **Direct project assignment on inbox conversion (#47, P1 Feature)**. Added a searchable **Assign to project (optional)** picker (`web/pages/inbox/ProjectTargetPicker.tsx`) allowing only active projects (disambiguating duplicates by ID and status, disabling archived/deleted projects with explanations); suggested candidates appear as recommendations only and are never auto-selected. Converting to a note supports multiple active projects (sharing one note without duplicating content) and optional `normal` (default) or `project_only` scope (requiring at least one active project); converting to a task adds a lightweight confirmation step for title, description, priority, and at most one active project (`single_project_only`). Within a single transaction, the backend locks projects in ascending ID order, validates existence, active status, and version, and atomically commits the new record, memberships, `scope`, attachments, and receipt; failures return `404 project_unavailable`, `409 project_archived`, or `409 project_conflict` while keeping the original item and draft (never silently falling back to an unlinked record). Idempotent replay after project unlinking returns `409 target_unlinked` with `resourceId`. Owner `GET /api/inbox/:id` includes live `targetProjects` and note `targetScope` (never exposed on Agent endpoints), receipts and details link directly to the project/note/task with **Add project link**, and Agent permissions remain unchanged.

- **PostgreSQL 备份页修复与保留策略统一（#46，P1 Bug）**。新增 `shared/backup.ts` 状态契约与 `server/contexts/backup/infrastructure/pg-backup-history.ts`，从 `backup_runs` 按启动时间与序号持久投影 `local.state`、`local.lastSuccess`、`local.lastFailure` 及与事件中心 `backup.failed`（`resourceId`）对应的 `runKey`；目录读取失败时置 `local.listError=true`、`files=[]`、`count=null` 并保留历史终态。按归档成员精确识别包类型：仅 `pinboard.db` 时生成 SQLite 独立目录恢复命令，仅 `pg-snapshot.json` 时生成 PG17 只读预检与隔离恢复演练命令（成员缺失、重复或并存时不误生成快捷命令）。响应新增 `backend` 与 `capabilities.remote`，PG17 隐藏远程副本表单，请求远端接口或传 `only: "remote"` 返回 501（禁用本机目标或无可用目的地返回 409）。统一 `schedule`（`BACKUP_HOUR` 进程本地小时与时区）与 `retention`（有效 `BACKUP_KEEP` 与 `onLocalSuccess`），`BACKUP=0` 同时禁用定时任务与 PG17 CLI 本机写包；PG17 页面、进程内定时器与 CLI 在主包和边车 `.manifest.json` 均成功发布后执行旧归档清理（任一写入失败不清理旧包）。
- **PostgreSQL backup page fixes and unified retention (#46, P1 Bug)**. Added `shared/backup.ts` and `server/contexts/backup/infrastructure/pg-backup-history.ts` to project `local.state`, `local.lastSuccess`, `local.lastFailure`, and `runKey` (correlated with `backup.failed` event `resourceId`) from `backup_runs` by start time and ID; directory read failures set `local.listError=true`, `files=[]`, and `count=null` while preserving recorded outcomes. Archive manifests strictly classify snapshot types—`pinboard.db` alone yields SQLite directory recovery commands and `pg-snapshot.json` alone yields PG17 dry-run preflight and isolated restore-drill commands (missing, duplicate, or mixed markers omit shortcuts). Status now reports `backend` and `capabilities.remote`; PostgreSQL hides remote database forms and returns 501 on remote endpoints or `only: "remote"` (409 when local backups are disabled or no destination is available). Unified `schedule` (server local `BACKUP_HOUR` and time zone) and `retention` (effective `BACKUP_KEEP` and `onLocalSuccess`), disabled PostgreSQL CLI local writes under `BACKUP=0`, and enabled post-publish local archive retention across PG17 UI, scheduler, and CLI only after both archive and sidecar `.manifest.json` succeed.

- **测试与文档同步（含 `ca5e88a`）**。`tests/e2e-tasks.mjs` 适配 #47 转待办轻量确认区流程（断言预览、标题/描述/优先级与回执，`ca5e88a`）；新增 `tests/unit/inbox-project-assign-contract.mts`、`tests/unit/inbox-project-assign.test.mts`、`tests/unit/pg-inbox-project-assign.test.mts`、`tests/e2e-inbox-projects.mjs`、`tests/unit/backup-policy.test.mts`、`tests/e2e-backup.mjs`，扩展 `tests/unit/backup-restore-cmd.test.mts`、`tests/unit/backup-scope.test.mts`、`tests/unit/backup-stream.test.mts`、`tests/e2e-router.mjs` 与 `tests/run.mjs`，并同步双语 `docs/api*.md`、`docs/features*.md`、`docs/backup-restore*.md`、`docs/upgrade*.md` 及 `tests/README.md`。
- **Tests and docs (`ca5e88a`)**. Updated `tests/e2e-tasks.mjs` to follow the #47 task conversion confirmation step (`ca5e88a`); added `inbox-project-assign` contracts/unit tests, `e2e-inbox-projects.mjs`, `backup-policy.test.mts`, and `e2e-backup.mjs`; expanded backup unit/router tests and `tests/run.mjs`; and synced bilingual API, features, backup-restore, upgrade, and test guides.

- **升级与回滚注意**。从 `0.11.1` 升级**无新增迁移**（PG17 仍为 `0017_note_scope`，0001–0017 共 17 项；SQLite 仍为 `v27`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线为 63/39/27，`0.9.0` 为 52/31/17）。行为变化提醒：升级后 PG17 页面与进程内定时器在写包与边车清单均成功后也会按 `BACKUP_KEEP` 清理同目录默认命名旧归档，定时器使用进程本地时间的 `BACKUP_HOUR`，`BACKUP=0` 禁用 PG17 CLI 本机写包，PG17 隐藏远程副本表单并返回 501；收件箱「转待办」增加轻量确认区。升级前先另存需长期保留的归档并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.11.1-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Upgrading from `0.11.1` requires **no new migrations** (PG17 stays at `0017_note_scope`, 0001–0017, 17 migrations total; SQLite stays at `v27`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). Behavior changes: PostgreSQL UI and in-process scheduler backups now prune excess older default-named archives after both archive and sidecar manifest succeed, scheduling uses server local `BACKUP_HOUR`, `BACKUP=0` disables PG17 CLI local writes, PostgreSQL hides remote copy controls and returns 501, and Inbox **Convert to task** opens a confirmation step. Copy long-term archives elsewhere and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.11.1-ssh` together with the matching pre-upgrade backup.

## [0.11.1] - 待发布 / Pending

- **批量收纳选中状态跨筛选同步与结果弹窗标题截断（#45，P1 UX）**。规范化筛选键 `notesFilterKey` 并在 `useNotes` 中记录 `loadedKey`，仅在列表非加载、无待生效搜索且 `loadedKey` 与当前筛选一致时执行选择调和，防止旧列表误判已选 ID；切换筛选条件（scope/标签/搜索/完成/置顶/归档）清空原选择并显示原因提示，进出保存视图清空批量状态，刷新/并发删除或归档/切换完成或置顶导致已选便签离场时移除失效项并独立提示。批量操作仅作用于当前筛选与已加载列表（同筛选翻页保留选择），工具栏、确认弹窗、请求与回执数量严格一致，更新中或 0 选时禁用按钮并给出提示。新增 `web/lib/note-summary.ts` 的 `extractNoteTitle`（跳过代码块，优先首个 Markdown ATX 标题，否则首个非空行，按 Unicode 字符截断至约 72 字），统一确认与回执弹窗标题（不再将 8KB 长文直接当标题渲染）；超过 3 项时采用紧凑行布局，混合结果置顶失败项，HTTP 409 重试仅刷新未成功项。
- **Batch scope selection sync across filters and truncated modal titles (#45, P1 UX)**. Added normalized `notesFilterKey` and `loadedKey` tracking in `useNotes` so reconciliation runs only when not loading, no search is pending, and `loadedKey` matches the active filter (preventing stale lists from misjudging selections). Changing any filter (scope, tag, search, done, pinned, archived) clears previous selections with an explicit notice, entering/leaving a saved view clears batch state, and items removed by reloads, concurrent archiving/deletion, or done/pinned toggles are dropped and reported separately. Batch actions apply strictly to the active filter and loaded pages (keeping selections across pagination within the same filter) with matching counts across toolbar, confirmation, request, and receipt; buttons stay disabled with hints while updating or when 0 notes are selected. Added `extractNoteTitle` in `web/lib/note-summary.ts` (skipping fenced code blocks, preferring the first Markdown ATX heading, otherwise the first non-empty line, collapsed and truncated to ~72 Unicode characters) for both confirmation and receipt modals instead of rendering full 8KB note bodies, with compact rows for >3 items, failures sorted first on mixed results, and HTTP 409 retries refreshing only unsuccessful items.

- **测试与文档同步**。新增 `tests/unit/note-summary.test.mts`，扩展 `tests/e2e-note-scope.mjs`（覆盖筛选切换清空与提示、失效项调和、0 选禁用说明、同筛选 505 条跨分页多选、1280px/390px 下 8KB 长文标题截断与紧凑行高、混合结果失败置顶与 409 局部重试），补充 `shared/i18n/en/notes.ts` 词条并同步 `docs/features*.md` 与 `tests/README.md`。
- **Tests and docs**. Added `tests/unit/note-summary.test.mts`, expanded `tests/e2e-note-scope.mjs` (covering filter-change clearing and notices, stale-selection reconciliation, 0-selection disabled hints, cross-page selection over 505 notes within the same filter, ~72-char truncation and compact rows for 8KB notes at 1280px and 390px, failures sorted first on mixed results, and targeted 409 retries), added English i18n keys in `shared/i18n/en/notes.ts`, and updated `docs/features*.md` and `tests/README.md`.

- **升级与回滚注意**。从 `0.11.0` 升级**无新增迁移**（PG17 仍为 `0017_note_scope`，0001–0017 共 17 项；SQLite 仍为 `v27`），恢复基线保持 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线为 63/39/27，`0.9.0` 为 52/31/17）。升级前先备份并验证可恢复，回滚须停写并暂停投递，将 `pinfolio:0.11.0-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Upgrading from `0.11.0` requires **no new migrations** (PG17 stays at `0017_note_scope`, 0001–0017, 17 migrations total; SQLite stays at `v27`). The restore baseline remains **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0`: 63/39/27; `0.9.0`: 52/31/17). Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.11.0-ssh` together with the matching pre-upgrade backup.

## [0.11.0] - 待发布 / Pending

- **项目资料作用域与收纳（#39，P0）**。新增独立可逆的展示维度 `notes.scope`（`'normal' | 'project_only'`，PG17 `0017_note_scope` / SQLite `v27`，仅向 `notes` 追加 `scope` 列与索引 `idx_notes_scope_archived`；表/序列/高水位数量仍为 64/40/28），与 `archived` 生命周期及 Agent ACL 彻底分离（`scope` 不授予或撤销任何 Agent 权限）。默认便签首页支持「普通 / 项目资料 / 全部」筛选与批量收纳/恢复确认弹窗（拒绝非对象批量 JSON），项目内读写、附件与关系保持可用，搜索与保存视图兼容 `scope`；补充缺失的 `Done` i18n 键并对齐 `All` 筛选胶囊与 `scope`。
- **Project-doc note scope (#39, P0)**. Added an independent, reversible display dimension `notes.scope` (`'normal' | 'project_only'`, PG17 `0017_note_scope` / SQLite `v27`, adding only the `scope` column and `idx_notes_scope_archived` index to `notes`; table/sequence/high-water counts stay 64/40/28), strictly separate from `archived` lifecycle and Agent ACL (`scope` never grants or revokes Agent access). Notes defaults to normal/project-doc/all filtering with confirmed batch stow/restore modals (rejecting non-object batch JSON), keeping project reads/writes, attachments, and relations working while aligning search and saved views. Added the missing `Done` i18n key and aligned the `All` filter pill with `scope`.

- **项目工作台（#40，P1）**。支持稳定深链 `/projects?project=ID` 打开项目工作台（刷新与返回保留，仍需登录与授权），编辑项目目标描述与可选阶段，提供原子新建关联 Markdown 便签（支持附件）与待办及回执跳转（新便签默认仍在普通便签显示，如需隐藏需另行收纳）。支持进度（已完成/非取消任务数，不含资料与声明）、优先任务卡及首个阻塞前置展示、项目内组合筛选与分页，以及跨页多选关联已有资料（取消可恢复、核对清单后提交、409/失败重试跳过已确认项、响应不确定时原键重试且并发解绑后不重复建任务或重新关联）。事务中心支持按项目筛选并兼容保存视图。
- **Project workspace (#40, P1)**. Added stable deep links (`/projects?project=ID`, preserving refresh/back navigation under normal auth checks), editable goals and optional phases, atomic creation of linked Markdown notes (with attachments) and tasks with receipt links (new notes remain visible in normal Notes unless explicitly stowed), progress summaries (completed / non-cancelled tasks only), priority task cards with first blocker, combined project task filters and pagination, and cross-page batch linking with selection recovery, confirmation list, and partial-failure retries (skipping confirmed items, replaying uncertain creates by key without duplicating or re-linking after concurrent unlink). Tasks supports project filtering and compatible saved views.

- **Web Agent 令牌授权范围 UI（#41，P1）**。在「设置 → 安全与令牌 → 受限 Agent 令牌」新增可搜索多选候选选择器：便签（`notes:read`）支持按所属项目筛选（包含 `project_only` 项目资料，须显式勾选才授权，不会因项目成员关系自动扩权），任务与项目同样支持候选选择；显式提示最多 200 项上限与全量 `*` 二次确认。提供签发前最小权限预览、列表实际范围/归档状态与队列依赖展示，以及「重新签发」（预填旧配置创建新令牌，轮换时需另行撤销旧令牌）。后端新增 `GET /api/notes?projectId=` 所有者过滤与令牌元数据摘要。
- **Web Agent token scope UI (#41, P1)**. Added searchable multi-select candidate pickers in **Settings → Security & tokens → Restricted Agent tokens**: notes (`notes:read`) can be filtered by project (including `project_only` docs, requiring explicit selection with no implicit project-membership grant), alongside project and task pickers, 200-item limit guidance, and secondary confirmation for `*`. Includes least-privilege preview before issuing, actual scope/archive-status and queue-dependency summaries on token cards, and **Reissue** (prefills a new token; revoke the old one separately). Backend adds owner `GET /api/notes?projectId=` filtering and token metadata summaries.

- **CLI / MCP 与 HTTP 契约对齐（#42，P1）**。CLI 与 MCP 暴露受授权约束的关系导航（`relation_list`），`task_list` 与 `tasks list` 支持 `q`（最多 200 个 UTF-16 码元字面匹配标题/说明）和 `priority` 跨页筛选（先取授权与筛选交集再统计 `total` 与游标），MCP 暴露事件订阅 `list`/`create`/`reset`。`reset` 现要求显式传入 `startMode`（`now`、`earliest` 或 `from_seq` 配套非负整数 `fromSeq`），省略时返回校验错误，防止误跳过或重复消费事件。
- **CLI / MCP and HTTP contract alignment (#42, P1)**. Exposed authorized relation navigation (`relation_list`) in CLI and MCP, added `q` (up to 200 UTF-16 units literal match on title/description) and `priority` cross-page filtering to `task_list` / `tasks list` (intersecting authorization and filters before computing `total` and cursors), and exposed MCP event subscription `list`/`create`/`reset`. `reset` now requires an explicit `startMode` (`now`, `earliest`, or `from_seq` with non-negative integer `fromSeq`) and rejects omitted values to avoid accidental skips or duplicates.

- **任务详情常驻刷新与草稿保护（#43，P1）**。新增纯辅助模块 `web/lib/task-sync.ts` 与任务详情顶部常驻「刷新」按钮及最后成功同步时间；每次同步回读任务快照与队列租约进展（含不递增 `task.version` 的纯心跳）。详情可见且任务未关闭、指派给 Agent 或启用了队列时每 5 秒轻量自动同步，切回页签/窗口或恢复网络时去重补刷，关闭弹窗/切换任务/隐藏页签立即停止。离线或失败时保留原快照并标明过期/离线状态与上次同步时间；服务端版本变更或 409 冲突且存在本地草稿时保留纯文本草稿并锁定旧版本写入，提供「检查更新」对比与「应用更新」确认。
- **Task detail persistent refresh and draft protection (#43, P1)**. Added `web/lib/task-sync.ts`, a persistent **Refresh** button, and last-synced timestamp in task details, fetching both the task snapshot and queue attempt progress (including heartbeats that do not bump `task.version`). Auto-syncs every 5 s while visible for open Agent-assigned or queued tasks and dedupes refresh on tab/window focus or reconnect, stopping immediately when closed, switched, or hidden. Offline/failed refreshes keep the last snapshot with stale/offline indicators; version changes or HTTP 409 conflicts preserve local plain-text drafts, lock stale-version writes, and offer **Check updates** comparison and confirmed **Apply update**.

- **事件中心来源与队列事件本地化（#44，P2）**。将任务事件来源标签由「任务逾期 / Task overdue」改为「任务事件 / Task events」，补齐队列生命周期事件（`task.queue.claimed`、`task.queue.submitted`、`task.queue.expired`、`task.queue.failed`）的中英文类型标签与固定模板摘要解析，列表卡片补充事件类型徽章，类型筛选下拉框按事件来源 `<optgroup>` 分组。
- **Events source label and queue event localization (#44, P2)**. Renamed the task source label from **Task overdue** to **Task events** (`任务事件`), localized queue lifecycle event types and fixed summary templates (`task.queue.claimed`, `task.queue.submitted`, `task.queue.expired`, `task.queue.failed`) in Chinese and English, added event-type badges on stream rows, and grouped the type filter dropdown by source using `<optgroup>`.

- **视图结果面板滚动偏移修复（`12acec0`）**。为 `ViewResultsPanel` 不同状态节点添加稳定 `key`，避免 React 复用 `.empty` 节点导致 `reduced-motion` 下瞬态布局过渡与滚动偏移。
- **ViewResultsPanel scroll-shift fix (`12acec0`)**. Keyed `ViewResultsPanel` state nodes to prevent React from reusing `.empty` nodes and triggering transient layout transitions and scroll shifts under `reduced-motion`.

- **测试与文档同步**。新增 `tests/unit/note-scope.test.mts`、`tests/unit/pg-note-scope.test.mts`、`tests/e2e-note-scope.mjs`、`tests/e2e-project-board.mjs`、`tests/unit/agent-grant-meta.test.mts`、`tests/unit/pg-agent-grant-meta.test.mts`、`tests/e2e-agent-grants.mjs`、`tests/unit/task-sync.test.mts`、`tests/e2e-task-refresh.mjs`、`tests/unit/events-ui-labels.test.mts`、`tests/e2e-events.mjs` 等契约与浏览器回归，并同步双语 `docs/api*.md`、`docs/agent*.md`、`docs/features*.md`、`docs/architecture.md`、`docs/code-map.md`、`docs/pg-migration-spec.md`、`docs/upgrade*.md` 及 `tests/README.md`。
- **Tests and docs**. Added contract, unit, and browser E2E suites covering note scope, project workspaces, Agent grant pickers, task refresh/draft protection, and event localization (`note-scope`, `e2e-project-board`, `agent-grant-meta`, `e2e-agent-grants`, `task-sync`, `e2e-task-refresh`, `events-ui-labels`, `e2e-events`), updating bilingual API, Agent, feature, architecture, code-map, migration, upgrade, and test guides.

- **升级与回滚注意**。从 `0.10.3` 升级前先停写并备份、验证可恢复，启动后应用 PG17 `0017_note_scope`（0001–0017 共 17 项）或 SQLite `v27`（仅向 `notes` 追加 `scope` 列与索引，无其他新迁移）；恢复基线仍为 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线仍为 63/39/27，`0.9.0` 仍为 52/31/17）。默认安全语义：`notes.scope` 不授予或撤销 Agent 权限、Web 签发令牌须显式勾选资源且不因项目成员关系自动扩权、事件订阅 `reset` 须显式指定 `startMode`。回滚须停写并暂停投递，将 `pinfolio:0.10.3-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Before upgrading from `0.10.3`, pause writes, back up and verify recovery. Startup applies PG17 `0017_note_scope` (0001–0017, 17 migrations total) or SQLite `v27` (adds only the `scope` column and index on `notes`; no other new migrations); the restore baseline stays **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0` stays 63/39/27 and `0.9.0` stays 52/31/17). Security defaults: `notes.scope` does not grant or revoke Agent access, Web token issuance requires explicit resource selection with no implicit project-membership grant, and subscription `reset` requires an explicit `startMode`. To roll back, pause writes and deliveries and restore `pinfolio:0.10.3-ssh` together with the matching pre-upgrade backup.

## [0.10.3] - 待发布 / Pending

- **今日工作台近期续费修复与移动端紧急概览（#38，P2）**。新增纯函数模块 `shared/renewals.ts` 作为服务端 `/api/renewals`、资产页续费工作台与今日工作台的单一真源，`GET /api/renewals` 支持 `bucket=next30`（未来 0–30 天，不含逾期与待修日期）。首页近期续费卡显示精确 `week + month` 总数、最多 5 条预览与「还有 N 条」余数、`0–7 天` / `8–30 天` 分段入口，以及独立的「已逾期资产」提醒入口（不混入未来 30 天总数）；标题与查看更多均直达已展开且选中对应筛选的续费工作台（`/assets?renewals=next30|overdue|week|month|all|invalid`）。窄屏（≤700px）在示例与收录表单前新增紧凑紧急概览条（今日截止、逾期任务、严重事件、已逾期资产）。
- **Today upcoming renewals and mobile urgent strip (#38, P2)**. Added pure shared module `shared/renewals.ts` as the single source of truth across `/api/renewals`, the Renewal desk, and Today, with `GET /api/renewals` accepting `bucket=next30` (days 0–30, excluding overdue and invalid dates). The Today renewals card now shows the exact `week + month` total, up to 5 previews plus remaining count, `0–7` / `8–30` day scope links, and a separate clickable overdue-asset entry (excluded from `next30`); titles and View more links open `/assets?renewals=next30|overdue|week|month|all|invalid` with the desk already expanded on the matching tab. Narrow screens (≤700px) display a compact urgent strip (due today, overdue tasks, critical events, overdue assets) above the example and capture form.

- **保存视图 `sv1` 稳定键集游标与实时分页修复（#37，P1）**。五类保存视图资源（任务、便签、收件箱、资产、监控）改用 `sv1:<首屏毫秒时间>:<末行 ID>:<SHA-256 的 base64url 摘要>` 稳定键集游标（原排序键 + 唯一 ID tie-breaker），在同一条 SQL 内读取完整总数、可选 `matches` 与当前页；首屏固定 `asOf`、`timeZone`、`resolvedWindow` 供续页沿用，摘要绑定视图 ID/版本、资源、筛选、排序、时区、窗口、锚点及全部匹配记录的排序键与 ID，不持久化跨请求快照。匹配集合/排序键/视图版本/条件变化、引用失效、相对日期跨自然日、锚点或摘要不符及旧 `o:<offset>` 游标返回 `409 view_cursor_stale`（格式错误 400、视图已删 404）；前端丢弃累计行与游标并提示「刷新列表」，取消或丢弃旧异步响应防止覆盖新条件，外部编辑后刷新当前视图，并补充实时视图语义文档。
- **Saved view `sv1` keyset cursors and live pagination fix (#37, P1)**. Switched all five saved-view resources (tasks, notes, inbox, assets, monitors) to `sv1:<first-page epoch ms>:<last ID>:<base64url SHA-256 digest>` keyset cursors (sort keys + unique ID tie-breaker), reading full count, optional `matches`, and page rows in one statement. Continuation pages share the first page's `asOf`, `timeZone`, and `resolvedWindow`; the digest binds view ID/version, resource, filters, sort, time zone, window, anchor, and every matching ID and sort key without persisting cross-request snapshots. Changed match sets, sort keys, view version or filters, invalid references, local day rollovers on relative ranges, anchor/digest mismatches, and legacy `o:<offset>` cursors return `409 view_cursor_stale` (malformed `400`, deleted view `404`). The UI discards accumulated rows and stale cursors with a refresh prompt, discards late async responses so they never overwrite new conditions, refreshes the selected view after external edits, and documents live-view semantics.

- **全局搜索与跨入口打开便签直接编辑与定位（#36，P1）**。从 Ctrl+K 全局搜索、保存视图、项目关系、收件箱转换、任务与协作跳转打开的便签统一复用 `NoteDetailModal`、`NoteCard` 与 `useNoteEdit` 会话编辑器，支持同 ID 直接编辑、复制正文、置顶、完成/恢复、归档与一键「定位原卡片」（切换定位前以未保存草稿确认保护，返回保留列表滚动位置；复用既有上传保护与 409 冲突规则）。归档便签保持只读并提供恢复入口；保存视图内编辑保存后自动刷新并在弹窗与结果区给出是否仍匹配当前筛选的提示横幅。后续修复补齐 `scrollContainer` 类型、定位草稿确认与不匹配横幅样式。
- **Direct note editing and locating from search and cross-module entries (#36, P1)**. Notes opened from Ctrl+K search, saved views, project/resource relations, inbox conversion, tasks, and collaboration now share `NoteDetailModal`, `NoteCard`, and `useNoteEdit` for direct editing of the same ID, copy, pin, complete/restore, archive, and one-click **Locate in list** (guarded by unsaved-draft confirmation and preserving list scroll position on return, while keeping existing upload guards and 409 conflict handling). Archived notes stay read-only with a restore action. Saving inside a saved view refreshes results and reports whether the note still matches the view filters via a mismatch banner. Follow-up polish typed `scrollContainer`, added draft confirmation on locate, and styled the mismatch banner.

- **测试与文档同步**。新增 `tests/unit/renewals.test.mts`、`tests/e2e-today-renewals.mjs`、`tests/e2e-view-paging.mjs`、`tests/e2e-note-open.mjs` 与 `tests/unit/saved-views-contract.mts`（扩展 SQLite/PG 保存视图单测），均已纳入 `tests/run.mjs`（并调整 `tests/pg-tasks-browser.mjs`）；同步双语 `docs/api.md`、`docs/api.zh.md`、`docs/features.md`、`docs/features.zh.md` 及 `tests/README.md`。
- **Tests and docs**. Added `tests/unit/renewals.test.mts`, `tests/e2e-today-renewals.mjs`, `tests/e2e-view-paging.mjs`, `tests/e2e-note-open.mjs`, and `tests/unit/saved-views-contract.mts` (extended SQLite/PG saved-view unit tests), wired them into `tests/run.mjs` (and updated `tests/pg-tasks-browser.mjs`), and synced `docs/api.md`, `docs/api.zh.md`, `docs/features.md`, `docs/features.zh.md`, and `tests/README.md`.

- **升级与回滚注意**。从 `0.10.2` 升级**无新增数据库迁移**，PG17 仍为 `0016_inbox_upload_intents`（0001–0016 共 16 项），SQLite 仍为 `v26`；恢复基线不变，核对 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线仍为 63/39/27，`0.9.0` 仍为 52/31/17）。安全默认配置不变；从 `0.10.0` 或更早版本升级时按对应路径应用待执行迁移。升级前先备份并验证可恢复；回滚须停写并暂停投递，将 `pinfolio:0.10.2-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Upgrading from `0.10.2` adds **no database migrations**. PG17 remains `0016_inbox_upload_intents` (0001–0016, 16 migrations total) and SQLite remains `v26`; the restore baseline is unchanged at **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0` stays 63/39/27 and `0.9.0` stays 52/31/17). Default security settings are unchanged; upgrades from `0.10.0` or earlier apply pending migrations along those paths. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.10.2-ssh` together with the matching pre-upgrade backup.

## [0.10.2] - 待发布 / Pending

- **可选 Agent 队列桥接示例守护保活修复（#35，P1）**。修复 `tools/queue-bridge-example.mjs` 在守护模式下遇到空队列或临时失败等待期间因定时器被 `unref` 而提前退出（exit 13）的问题：`sleep()` 在 `stopping` 已置位时立即返回，等待期间保留 `setTimeout` 与 `setInterval` 引用并经统一 `finish()` 成对清理；保留指数退避（默认 1 秒起连续失败加倍、上限 30 秒、成功后重置）、`--once`（单轮执行、失败非零退出且不重试）、`--dry-run`（仅展示候选任务不领取）及 `SIGINT`/`SIGTERM` 等待期退出码 0 语义。
- **Optional Agent queue bridge daemon keep-alive fix (#35, P1)**. Fixed `tools/queue-bridge-example.mjs` exiting prematurely (exit 13) during idle or retry waits in daemon mode after calling `unref()` on wait timers: `sleep()` returns immediately when already stopping, keeps both `setTimeout` and `setInterval` referenced while waiting, and clears both together via `finish()`. Preserves bounded exponential backoff (1s initial, doubling up to 30s, reset on success), `--once` (single cycle, nonzero exit without retrying), `--dry-run` (prints candidates without claiming), and exit code 0 on `SIGINT`/`SIGTERM` during waits.

- **测试与文档同步**。新增进程级回环测试 `tests/queue-bridge.test.mjs`（含 Windows IPC 辅助 `tests/helpers/queue-bridge-preload.mjs`），覆盖短/长连接空队列轮询、503 退避与恢复、`SIGINT`/`SIGTERM` 中断、`--once` 与 `--dry-run`；纳入 `tests/run.mjs`（`ci` 分组）与 `tests/README.md`，并同步双语 `docs/agent.md` / `docs/agent.zh.md`。
- **Tests and docs**. Added loopback process-level test `tests/queue-bridge.test.mjs` (with Windows IPC helper `tests/helpers/queue-bridge-preload.mjs`) covering idle polling over `close`/`keep-alive`, 503 backoff and recovery, `SIGINT`/`SIGTERM` interruption, `--once` and `--dry-run`; wired it into `tests/run.mjs` (`ci` suite) and `tests/README.md`, and synced `docs/agent.md` and `docs/agent.zh.md`.

- **升级与回滚注意**。从 `0.10.1` 升级**无新增数据库迁移**，PG17 仍为 `0016_inbox_upload_intents`（0001–0016 共 16 项），SQLite 仍为 `v26`；核对 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线仍为 63/39/27，`0.9.0` 仍为 52/31/17）。安全默认配置不变；从 `0.10.0` 或更早版本升级时按对应路径应用待执行迁移。升级前先备份并验证可恢复；回滚须停写并暂停投递，将 `pinfolio:0.10.1-ssh` 与对应升级前备份一并恢复。
- **Upgrade and rollback notes**. Upgrading from `0.10.1` adds **no database migrations**. PG17 remains `0016_inbox_upload_intents` (0001–0016, 16 migrations total) and SQLite remains `v26`; verify **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (historical `0.10.0` stays 63/39/27 and `0.9.0` stays 52/31/17). Default security settings are unchanged; upgrades from `0.10.0` or earlier apply the pending migrations along those paths. Back up and verify recovery before upgrading; to roll back, pause writes and deliveries and restore `pinfolio:0.10.1-ssh` together with the matching pre-upgrade backup.

## [0.10.1] - 待发布 / Pending

- **智能收件箱上传意图与转换保护（#32）**。新增 `inbox_upload_intents` 表（SQLite `v26` / PG17 `0016_inbox_upload_intents`），支持所有者在 `POST /api/inbox` 同事务传入可选 `uploadIntents`，并通过 `GET /api/inbox/:id/attachments` 返回 `uploadIntents`、`POST /api/inbox/:id/upload-intents`、`/:key/cancel`、`/cancel-all` 与跨视图共享上传队列管理状态（前端错误对象补齐 `includeCode`）。任一 `pending` 上传意图会跨客户端阻塞转换（`note`/`task`）与忽略，返回 `409 uploads_pending`；超过 30 分钟无活跃更新且本进程无活动上传流的遗留 `pending` 意图在启动恢复（`recoverOnStart`）与读取附件列表时安全标为 `failed`（`upload_intent_expired`）。对已转换箱项的迟到上传返回 `409 item_converted`，并提供需显式确认与目标便签核验的恢复接口 `POST /api/inbox/:id/attachments/recover-upload`（`confirm=1`、`targetNoteId`，支持 `intentKey` 幂等重放）。
- **Smart Inbox upload intents and conversion guard (#32)**. Adds `inbox_upload_intents` (SQLite `v26` / PG17 `0016_inbox_upload_intents`), optional atomic `uploadIntents` on owner `POST /api/inbox`, `uploadIntents` in `GET /api/inbox/:id/attachments`, intent registration and cancellation endpoints (`POST /api/inbox/:id/upload-intents`, `/:key/cancel`, `/cancel-all`), and a shared upload queue with `includeCode` error-code propagation. Any `pending` intent blocks conversion (`note`/`task`) and dismissal across clients with `409 uploads_pending`. Stale `pending` intents untouched for over 30 minutes without an active in-process upload stream expire safely to `failed` (`upload_intent_expired`) on startup recovery (`recoverOnStart`) or `GET /api/inbox/:id/attachments`. Late uploads to converted items return `409 item_converted`, with explicit owner recovery via `POST /api/inbox/:id/attachments/recover-upload` (`confirm=1`, `targetNoteId`, idempotent `intentKey` replay and target-note existence check).

- **保存视图组内原子排序、筛选继承与创建反馈（#33）**。新增 `POST /api/views/:id/move` 在同资源、同置顶和收藏组内原子交换相邻视图（首尾按钮禁用，版本/分组/相邻关系不符返回 `409`）。选中已保存视图点击「保存当前视图」时保留当前视图的筛选与排序（含相对日期、项目和标签引用），默认列表使用临时筛选。五类模块（任务、便签、收件箱、资产、监控）在选中视图后仍保留主创建操作；`GET /api/views/:id/results` 支持可选正整数 `checkId` 在完整筛选结果内返回布尔 `matches`（与分页无关，引用失效返回 `false`），新记录不在当前视图时给出可跳转提示。
- **Saved view atomic reordering, filter inheritance and create feedback (#33)**. Adds `POST /api/views/:id/move` to atomically swap adjacent views within the same resource, pin and favorite group (boundary buttons disabled; stale version, group or adjacency mismatch returns `409`). **Save Current View** starts from the selected view's filters and sort (preserving relative dates, project and tag references), while the default list uses temporary filters. Creation stays available across tasks, notes, inbox, assets and monitors while a view is selected; optional positive integer `checkId` on `GET /api/views/:id/results` returns boolean `matches` over the full filtered result (independent of pagination; `false` when stale), showing a link notice when a new record falls outside the view.

- **收件箱已转换便签关联任务持久回显与幂等创建（#34）**。新增仅限所有者的 `GET /api/inbox/:id/linked-tasks?cursor=&limit=`（默认 10、上限 50），按 `source_kind='note'` 与 `source_id=targetId` 回读实际关联任务，返回 `{items, total, nextCursor, defaultTaskId}`。默认跟进任务使用与界面语言无关的稳定业务键 `Idempotency-Key: inbox-{itemId}-note-{noteId}-followup`，刷新、连点或响应丢失重试不会重复建任务；保留「新建其他关联任务」显式入口，如实展示多条既有任务且不自动合并或删除。
- **Persistent linked follow-up tasks for converted inbox notes (#34)**. Adds owner-only `GET /api/inbox/:id/linked-tasks?cursor=&limit=` (default 10, max 50) reading actual tasks where `source_kind='note'` and `source_id=targetId`, returning `{items, total, nextCursor, defaultTaskId}`. The default follow-up task uses the deterministic, locale-independent `Idempotency-Key` `inbox-{itemId}-note-{noteId}-followup` so reloads, double-clicks and lost-response retries never duplicate it, while keeping an explicit **New separate linked task** form and displaying existing multiple linked tasks faithfully without merging or deleting.

- **测试与文档修复**。修复 #33 rebase 后的 `Capture` 回调签名与重复 i18n 键（`c29c091`），补齐 `inbox-enrichment`、`saved-views`、PG 集成与恢复演练测试及 API/功能/升级文档，并在 `tests/README.md` 记录 #32/#34 隔离抽样结果。
- **Tests and docs fixes**. Fixed post-rebase `Capture` callback alignment and duplicate i18n key (`c29c091`), updated `inbox-enrichment`, `saved-views`, PG integration and restore-drill tests plus API/feature/upgrade docs, and recorded the #32/#34 isolated sampling note in `tests/README.md`.

- **升级与回滚注意**。从 `0.10.0` 升级前先停写并备份、验证可恢复，再应用 PG17 `0016_inbox_upload_intents`（0001–0016 共 16 项）或 SQLite `v26`（仅新增 1 张表 `inbox_upload_intents`，无其他迁移）。升级后核对 **64 张业务表 / 40 条 `IDENTITY` 序列 / 28 张高水位表**（历史 `0.10.0` 基线仍为 63/39/27，`0.9.0` 仍为 52/31/17）。安全默认开关不变，受限 Agent 访问上传意图、补传恢复与关联任务接口返回 `403`。回滚须停写并暂停投递，将 `pinfolio:0.10.0-ssh` 与对应升级前备份一并恢复（数据库迁移至 `0016`/`v26` 后不能仅切回旧镜像）。
- **Upgrade and rollback notes**. Before upgrading from `0.10.0`, pause writes, back up and verify recovery, then apply PG17 `0016_inbox_upload_intents` (0001–0016, 16 migrations total) or SQLite `v26` (adds 1 table `inbox_upload_intents`; no other migrations). Verify **64 application tables / 40 `IDENTITY` sequences / 28 high-water tables** (the historical `0.10.0` baseline stays 63/39/27 and `0.9.0` stays 52/31/17). Default security switches are unchanged; restricted Agents receive `403` on upload-intent, recovery and linked-task endpoints. To roll back, pause writes and deliveries and restore `pinfolio:0.10.0-ssh` together with the matching pre-upgrade backup (switching only the image is unsupported once migrated to `0016`/`v26`).

## [0.10.0] - 待发布 / Pending

- **跨模块资源关联与双向引用（#27）**。便签、任务、项目、资产、主机、服务、观测、事件和收件箱详情支持按需查看双向引用；所有者可按类型与关键词搜索并建立/解除稳定 ID 人工关联（`related` / `references` / `documents`），带版本冲突保护与幂等回执。项目归属、部署、观测配置、任务依赖/成果和事件来源仍由原入口维护。Agent 的 `relations:read` 默认关闭，分页前逐次校验两端权限且不泄漏隐藏元数据。
- **Cross-module resource relations and backlinks (#27)**. View backlinks on demand from notes, tasks, projects, assets, hosts, services, monitors, events and inbox details. Owners can search and manage manual stable-ID links (`related`, `references`, `documents`) with optimistic locking and idempotent receipts. Membership, deployments, monitors, dependencies, results and event sources stay in their original modules. Agent `relations:read` is off by default, checks both endpoints before pagination and omits hidden metadata.

- **智能收件箱捕获与整理建议（#28）**。快速捕获支持图片与小文件附件（PNG、JPEG、WebP、TXT、MD、PDF，单文件上限 25 MiB），暂存附件免受 7 天孤儿清理；转为便签时原子归档并保留来源链接，转为任务时不将暂存文件绑为交付物。新增同空间重复提示（指纹、附件 SHA-256 与文本相似度）及默认本地规则整理建议（无网络/无 LLM，支持单条与最多 24 条批量、可取消/重试、输入或附件变动后自动过期、应用时校验版本）。可选网页正文提取默认关闭（需 `INBOX_URL_EXTRACT=1` 并严格阻断内网/元数据 SSRF）。上述扩展均为所有者专属，受限 Agent 返回 403。
- **Smart Inbox capture and enrichment suggestions (#28)**. Quick capture supports image and small-file attachments (PNG, JPEG, WebP, TXT, MD, PDF, up to 25 MiB each). Staging files are exempt from the 7-day orphan sweeper; converting to a note binds them atomically while preserving source links, and converting to a task never binds staging files as deliverables. Adds same-space duplicate hints (fingerprint, attachment SHA-256 and text similarity) and local rule-based suggestions by default (no network or LLM required, single or batched up to 24, cancellable/retryable, marked stale on edits, version-checked on apply). Optional URL extraction is disabled by default (`INBOX_URL_EXTRACT=1`, strict per-hop SSRF blocking). All extensions are owner-only; restricted Agents receive 403.

- **轻量事件规则引擎（#29）**。新增仅限所有者同源非演示会话的 `/api/automation-rules` 与「设置 → 自动化规则」面板，支持「当…发生／且…满足／就…」编辑、默认禁用草稿、只读试运行、启用后仅消费新事件、限量历史回放（最多 20 条，预览确认并自动去重）、冻结规则快照运行记录以及失败重试/取消未开始动作。动作仅限安全白名单：创建/关联任务（复用人工转待办去重键）、记录事件标记建议（不替代所有者处置）以及可选已启用通知渠道（仅监控故障触发，默认关闭，复用 `notification_deliveries` 去重且不暴露目标或凭据）。支持 `AUTOMATION_WORKER=0` 关闭后台自动执行。
- **Lightweight event automation rules (#29)**. Adds owner-only, same-origin, non-demo `/api/automation-rules` and **Settings → Automation rules** with **When… / And… / Then…** editing, disabled-by-default drafts, read-only dry runs, forward-only consumption after enable, bounded historical replay (up to 20 events, preview/confirm and deduplicated), frozen-snapshot run logs, retrying failed actions and cancelling unstarted ones. Allowlisted actions are creating/linking tasks (reusing the manual dedup key), recording advisory handling suggestions (without replacing owner ACK), and optionally enqueueing enabled notification channels (monitor triggers only, off by default, reusing `notification_deliveries` without exposing targets or credentials). Set `AUTOMATION_WORKER=0` to disable background execution.

- **保存筛选与自定义工作台（#30）**。新增仅限同源非演示所有者会话的 `/api/views*` 与 `/api/dashboard/layout`（拒绝未登录 401 与 Bearer/Agent Token 403），支持任务、便签、收件箱、资产、监控 5 类模块的结构化筛选保存、实时预览、动态相对时间重算（实例时区默认 `Asia/Shanghai`，与固定日期互斥）、引用删除后的失效显式提示（绝不静默退化为全量）、置顶/收藏/排序/复制/编辑/删除及 409 版本冲突保护。首页「今天」新增「我的视图」卡片区（最多 12 张，桌面双列/窄屏单列，列表/紧凑样式，页签不可见暂停刷新，删除视图只解绑组件不删源记录）。
- **Saved views and custom Home widgets (#30)**. Adds owner-only, same-origin, non-demo `/api/views*` and `/api/dashboard/layout` (401 unauthenticated, 403 Bearer/Agent tokens) across tasks, notes, inbox, assets and monitors with structured filters, live preview, dynamic relative date evaluation (instance time zone `Asia/Shanghai` by default, mutually exclusive with fixed dates), explicit stale-reference warnings (never degrading to all records), pin/favorite/sort/duplicate/edit/delete and HTTP 409 conflict guards. **Today** gains **My Views** widgets (up to 12, two columns on desktop and one on narrow screens, list or compact style, paused when hidden; deleting a view unlinks its widget without deleting source records).

- **Agent 持久工作队列（#31）**。新增独立 `queue` 限界上下文，任务默认关闭自动领取（`queueEnabled: false`、`queuePolicy: manual_only`、`queueAutoRetry: false`）。新增受限 scope `queue:claim` 与 `queue:report`（默认关闭，需配套 `tasks:read`+`tasks:write`），REST `/api/agent/queue/*` 与所有者接口 `/api/tasks/:id/attempts*`，CLI `pinfolio queue ...`、MCP `queue_*` 工具及拉取桥接示例 `tools/queue-bridge-example.mjs`。单任务至多一个活跃租约、隔离纪元（fencing epoch）、`leaseProof` 仅首次返回一次且库内仅存 SHA-256、日志与回执自动脱敏；活跃租约或 `unknown` 待恢复任务拒绝旧普通 `/api/agent/tasks/:id` 写入（`409 lease_required`）；调度器每 15 秒扫描到期租约（默认标为 `unknown` 待人工恢复）并发布 `task.queue.*` 领域事件；界面显式提示取消、重派或撤销令牌无法保证停止已在外部开始的操作。
- **Durable Agent work queue (#31)**. Adds a standalone `queue` bounded context with opt-in task auto-claim disabled by default (`queueEnabled: false`, `queuePolicy: manual_only`, `queueAutoRetry: false`). Adds restricted scopes `queue:claim` and `queue:report` (off by default, requiring `tasks:read` + `tasks:write`), REST `/api/agent/queue/*`, owner `/api/tasks/:id/attempts*`, CLI `pinfolio queue ...`, MCP `queue_*` tools and pull-bridge example `tools/queue-bridge-example.mjs`. Enforces at most one active lease per task, fencing epochs, one-time `leaseProof` (stored as SHA-256 only), and redacted logs/receipts. Active or `unknown` leased tasks reject legacy `/api/agent/tasks/:id` writes (`409 lease_required`). The scheduler sweeps expired leases every 15 seconds (defaulting to `unknown` awaiting owner recovery) and publishes `task.queue.*` domain events. The UI explicitly states that cancelling, reassigning or revoking cannot guarantee stopping work already running externally.

- **测试与文档修复**。同步自动化规则迁移与定时器断言、收件箱冲突标记与 413 守卫、保存视图浏览器 E2E `zh-CN` 语言固定与 PG 夹具外键级联、队列游标与提交摘要脱敏，并更新 `docs/doc-check.md` 路由映射及双语契约文档（`4927797`、`a0c3d63` 等）。
- **Tests and docs fixes**. Synced automation migration/timer assertions, inbox conflict-marker cleanup and 413 guard, saved-views E2E `zh-CN` locale pinning and PG fixture FK cascades, queue keyset cursor and submit-summary redaction, plus `docs/doc-check.md` route mappings and bilingual contract docs (`4927797`, `a0c3d63`, etc.).

- **升级与回滚注意**。从 0.9.0 升级前先停写并备份，验证可恢复后再应用 PG17 `0011–0015`（`0011_relations`、`0012_inbox_enrichment`、`0013_automation_rules`、`0014_saved_views`、`0015_queue_attempts`，0001–0015 共 15 项）或 SQLite `v21–v25`（终点 `v25`）。升级后核对 **63 张业务表 / 39 条 `IDENTITY` 序列 / 27 张高水位表**（0.9.0 历史基线仍为 52/31/17）。安全默认：新增 Agent scope `relations:read`、`queue:claim`、`queue:report` 默认关闭；自动化规则、通知渠道、可选网页正文提取（`INBOX_URL_EXTRACT=1`）、任务自动领取/重试及 `event.v1` Webhook 均默认关闭/禁用；受限 Agent 无法访问收件箱扩展、自动化规则、保存视图与所有者工作台。回滚时需停写并暂停投递，保留队列/游标/回执副本，将 `pinfolio:0.9.0-ssh` 与对应升级前数据一并恢复（数据库已迁移至 0015/v25 后不能仅切回旧镜像）。
- **Upgrade and rollback notes**. Before upgrading from 0.9.0, pause writes, back up and verify recovery, then apply PG17 `0011–0015` (`0011_relations`, `0012_inbox_enrichment`, `0013_automation_rules`, `0014_saved_views`, `0015_queue_attempts`; 15 migrations total) or SQLite `v21–v25` (endpoint `v25`). Verify **63 application tables / 39 `IDENTITY` sequences / 27 high-water tables** (the 0.9.0 historical baseline stays 52/31/17). Security defaults: new Agent scopes `relations:read`, `queue:claim` and `queue:report` are off; automation rules, notification channels, optional URL extraction (`INBOX_URL_EXTRACT=1`), task auto-claim/auto-retry and `event.v1` webhooks remain off/disabled; restricted Agents cannot access inbox extensions, automation rules, saved views or owner widgets. To roll back, pause writes and deliveries, retain queue/cursor/receipt copies and restore `pinfolio:0.9.0-ssh` together with the matching pre-upgrade data (switching only the image is unsupported once migrated to 0015/v25).

## [0.9.0] - 待发布 / Pending

- **协作验收确认与队列排序（#22 / #23）**。协作面板验收任务时，若成果便签状态为 `unavailable`，改为先警示并经二次确认再提交验收。任务列表和「今天」工作台在双引擎下先按授权与筛选条件过滤，再计数与分页，返回匹配总数 `total` 和复合游标 `nextCursor`；今日、逾期及默认 `all` 视图下的 `status=todo` 按高/普通/低优先级、截止时间升序（纯日期取上海当天最后一毫秒，无截止同级最后）和 ID 倒序排列。协作面板「清空」刷新全部活动、审计与建议列表，丢弃过期响应，失败时显示重试按钮。
- **Collaboration review guard and queue ordering (#22 / #23)**. In Collaboration, approving a task whose result note is `unavailable` now warns and requires confirmation first. On both engines, task lists and Today apply authorization and filters before counting and paging, returning `total` and a composite `nextCursor`. Today, overdue and `status=todo` under the default `all` view sort by priority (high first), earliest deadline (dates at the end of the Shanghai day, undated last within priority), then descending ID. Clearing Collaboration filters reloads activities, audit and proposals, discards stale responses and offers retry on failure.

- **便签草稿保留、上传与冲突保护（#24）**。网页便签新建与编辑草稿及附件上传队列在已登录会话内跨页面切换保留（刷新或关闭前仍须保存）。上传进行中禁止保存；存在失败项时保存前须确认放弃。遇到 409 版本冲突时可保留草稿并刷新，对照服务端新版手动合并后确认保存，或确认采用服务端新版。
- **Note draft persistence, upload and conflict guards (#24)**. Web note composers, inline drafts and upload queues persist across page switches within the signed-in session (save before reloading or closing). Saving is blocked while uploads are in flight and requires confirmation when dropping failed items. On HTTP 409 conflicts, keep the draft and refresh to compare against the server copy before confirming your save, or adopt the server version.

- **事务筛选、全局搜索与选择器（#25）**。事务中心支持关键词 `q`（字面子串，ASCII 忽略大小写，最多 200 个 UTF-16 代码单元）、负责人、状态、优先级组合筛选全部历史任务，展示总数与所属项目。`POST /api/search/query` 改为仅限非演示所有者会话（拒绝 Bearer 凭据），默认范围扩展至前七组（新增 `tasks`、`inbox`、`projects`），命令面板（Ctrl+K / ⌘K）空查提供快捷命令。新增所有者接口 `GET /api/tasks/candidates` 供搜索选择前置任务和未归档成果便签；创建任务支持同事务传入 `dependsOnTaskId`。
- **Task filters, owner search and selectors (#25)**. The task workspace filters all history by literal substring `q` (ASCII case-insensitive, up to 200 UTF-16 code units), assignee, status and priority, showing the matching total and linked project. `POST /api/search/query` now requires a non-demo owner session (rejecting Bearer tokens) and defaults to seven groups (adding `tasks`, `inbox` and `projects`); an empty palette (Ctrl+K / ⌘K) offers quick commands. The new owner-only `GET /api/tasks/candidates` powers prerequisite task and active result-note pickers; creating a task accepts `dependsOnTaskId` in the same transaction.

- **测试稳定性修复（#26）**。邮件 API smoke 改为控制第二批假 IMAP 响应以验证部分进度，有界轮询同步完成状态并核验远端未读标志。观测抽屉 E2E 按夹具身份定位 HTTP 与 Push 观测项并验证双抽屉契约。
- **Test stability (#26)**. The mail API smoke test holds the second fake IMAP batch to verify partial progress, polls with a bounded timeout until sync completes and checks remote unread flags. The monitor drawer E2E locates HTTP and Push fixtures by identity and verifies both drawer contracts.

- **升级注意**。从 0.8.0 升级无新增数据库迁移，PG17 仍为 `0001–0010`（终点 `0010_event_webhooks_sources`），SQLite 仍为 `v20`；核对 52 张业务表、31 条序列和 17 张 `IDENTITY` 表的 ID 高水位。`POST /api/search/query` 改为拒绝 Bearer 凭据且默认范围增至前七组；旧的纯 ID 任务队列游标需从首页重新获取。回滚时切回 `pinfolio:0.8.0-ssh` 镜像即可，无需回滚数据库结构。
- **Upgrade notes**. Upgrading from 0.8.0 adds no database migrations. PG17 stays at `0001–0010` (`0010_event_webhooks_sources`) and SQLite stays at `v20`; verify 52 application tables, 31 sequences and the ID high-water marks for 17 identity tables. `POST /api/search/query` now rejects Bearer tokens and defaults to seven groups; restart from page one for old numeric task queue cursors. Rolling back requires only switching back to `pinfolio:0.8.0-ssh`.

## [0.8.0] - 待发布 / Pending

- **SQLite 恢复（#20）**。使用 `--data-dir` 将 `pinboard.db` 和归档 `data/` 下的本地附件、密钥与服务台账还原到同一个空目录。工具校验清单和路径，拒绝写入当前数据目录或有冲突的目标，并核对本地附件大小、已有摘要与密钥匹配情况。带清单的旧包仍可从包根恢复文件。使用自定义 `SERVICES_FILE` 时，可用 `--services-file` 将台账另存到新路径。
- **SQLite recovery (#20)**. Use `--data-dir` to restore `pinboard.db` and the contents of the archive’s `data/` folder (local attachments, keys and the service ledger) into one empty directory. The tool checks the manifest and paths, protects the active data directory, rejects conflicts and verifies local file sizes, available digests and key compatibility. It accepts root-level files in older archives with a manifest. For a custom `SERVICES_FILE`, export the ledger to a new path with `--services-file`.

- **「今天」工作台与导航（#21）**。默认首页「今天」汇总待办、今日截止、逾期、待验收、新的严重事件和未来 30 天的续费。可跟随示例从收录走到验收，也可跳过示例或改用便签首页。390 px 手机屏幕底部保留常用入口，其余模块从「更多」进入。未保存外观偏好时默认使用暖纸，仍可选择玻璃，已有偏好不变。
- **Today and navigation (#21)**. The new default home page shows to-dos, tasks due today, overdue tasks, pending reviews, new critical events and renewals in the next 30 days. Follow the example from capture to review, skip it or make Notes your home page. At 390 px, common destinations stay in the bottom bar and More opens the remaining modules. Paper is the default when no preference is saved. Glass remains available and saved preferences still apply.

- **项目与协作（#21）**。项目空间新增仅供所有者使用的候选搜索（`GET /api/projects/:id/candidates`）。搜索便签、任务、资产、服务、主机或观测项后，确认即可关联，无需手填 ID，Agent 权限不变。协作面板三列顶部对齐，验收操作置顶。追加备注时自动读取任务版本，遇到 HTTP 409 保留草稿，刷新核对后再提交。六类项目分组、事件摘要和协作动作支持中英文，原始机器字段仍可查阅。
- **Projects and collaboration (#21)**. The owner-only project search (`GET /api/projects/:id/candidates`) finds notes, tasks, assets, services, hosts and monitors. Confirm links without typing IDs or expanding Agent access. The three collaboration columns align at the top, with review actions first. Progress notes use the current task version automatically. HTTP 409 keeps the draft so you can refresh and review it before resubmitting. All six project groups, event summaries and collaboration actions have Chinese and English labels. Raw fields remain available.

- **升级注意**。从 0.7.1 升级无新增迁移。PG17 仍为 0001–0010，核对 52 张业务表、31 条序列和 17 张 `IDENTITY` 表的 ID 高水位。SQLite 仍为 v20。更早版本按顺序补齐未执行的迁移。恢复命令、备份页和手册现已区分两种模式。默认仅校验解包，暂存目录不能用作 `PINBOARD_DATA`。加 `--data-dir` 生成可运行目录后，仍须隔离启动并登录，读回便签、附件和台账。
- **Upgrade notes**. Upgrading from 0.7.1 adds no migrations. PG17 stays at 0001–0010. Verify 52 application tables, 31 sequences and the ID high-water marks for 17 identity tables. SQLite stays at v20. Earlier versions apply any pending migrations in order. The CLI, backup page and guide distinguish the two restore modes. Default extraction only verifies and stages files. Never use staging as `PINBOARD_DATA`. After restoring with `--data-dir`, start the instance in isolation, sign in and check notes, attachments and the service ledger.

## [0.7.1] - 待发布 / Pending

- **PG17 恢复演练**。修复了演练 0.7.0 逻辑备份时报 `restore-failed` 的问题。此前，`event_publish_state` 快照行与迁移预置的种子行发生主键冲突。不清库的演练仅在快照含该行时替换未推进的种子行 `(1, 0, 0)`。已有发布进度不会被覆盖，冲突仍会中止并回滚事务。生产清库恢复行为不变。
- **PG17 restore drills**. Fixed a primary key conflict between the `event_publish_state` migration seed and the snapshot row that caused `restore-failed` during drills with 0.7.0 logical backups. A non-truncating drill replaces only the untouched seed `(1, 0, 0)` and only when the snapshot contains that row. It preserves existing publication progress. Conflicts still abort and roll back the transaction. Production restores that truncate the target are unchanged.

- **单元测试**。将 `startServer` 的预期定时器数量从 6 调整为 10。重建 0006 和 0005 历史归档演练夹具时，移除 0007–0010 新增的表、序列和列。
- **Unit tests**. Updated the expected timer count for `startServer` from 6 to 10. The 0006 and 0005 restore drill fixtures now exclude tables, sequences and columns added by migrations 0007–0010.

- **升级注意**。从 0.7.0 升级无新增迁移，PG17 仍为 0001–0010，SQLite 仍为 v20。从 0.6.6 或更早版本直接升级仍须执行 PG17 0006–0010 或 SQLite v16–v20。只要迁移版本及 SQL 摘要一致，就可用 0.7.1 演练恢复 0.7.0 及后续版本的 PG17 逻辑备份。
- **Upgrade notes**. Upgrading from 0.7.0 adds no migrations. PG17 still uses migrations 0001–0010 and SQLite remains at v20. Direct upgrades from 0.6.6 or earlier still apply PG17 0006–0010 or SQLite v16–v20. Use 0.7.1 to rehearse restores of PG17 logical backups from 0.7.0 or later with matching migration versions and checksums.

## [0.7.0] - 待发布 / Pending

- **信息收件箱（#18 P1）**。粘贴文字和链接，或让 Agent 通过 `POST /api/agent/inbox` 投递。同一空间重复收录时可回看原项。整理好正文和标签后，用「保留为便签」或 `POST /api/inbox/:id/convert` 转为便签，箱项保留来源和目标链接。
- **Inbox (#18 P1)**. Paste text and links or let an Agent submit them through `POST /api/agent/inbox`. Review duplicates within each space. Edit the text and tags, then save as a note in the Inbox or call `POST /api/inbox/:id/convert`. The item keeps its source and a link to the note.

- **事务中心**。从收件箱转待办，或在事务中心新建、指派任务，按今天、逾期和待验收筛选。通过 `POST /api/tasks/:id/dependencies` 添加前置时会拒绝自引用、跨项目依赖和依赖环。Agent 提交摘要或成果便签后，由所有者验收或退回。
- **Task center**. Turn an inbox item into a task or create and assign tasks directly. Filter by today, overdue or awaiting review. `POST /api/tasks/:id/dependencies` rejects self-dependencies, cross-project links and cycles. Agents submit a summary or result note for the owner to approve or return.

- **项目空间与 Agent 协作面板**。在 `/api/projects` 下关联便签、任务、资产、服务、主机和观测项，解除关联保留原记录。通过 `/api/collab/overview` 查看 Agent、待验收任务和回执，分别查阅进度与审计记录。Agent 提交的结构化建议由所有者审阅，不会自动执行。
- **Projects and Agent collaboration**. Link notes, tasks, assets, services, hosts and monitors through `/api/projects`. Unlinking keeps the originals. Check Agents, pending reviews and receipts at `/api/collab/overview`, with separate progress and audit views. Agent proposals await owner review and never run automatically.

- **事件日志与事件中心（#18 P2）**。在事件中心或 `/api/events` 查看故障发生与恢复记录、任务逾期提醒（`task.overdue`）。确认、解决或转待办时保留原始事件。Agent 通过 `/api/agent/subscriptions/:id/events` 按发布顺序拉取事件。每个订阅有独立消费游标，`ACK` 只推进本订阅的进度。
- **Event log and event center (#18 P2)**. Review incident openings, closures and overdue tasks (`task.overdue`) at `/api/events`. Acknowledge, resolve or turn an event into a task while preserving the original record. Agents pull events in publication order from `/api/agent/subscriptions/:id/events`. Each subscription has its own cursor and an `ACK` advances only that cursor.

- **新事件源与可选 Webhook**。事件中心记录备份失败（`backup.failed`）、资产临期和过期（`asset.expiring`、`asset.expired`）。所有者启用 CPU、内存或磁盘告警规则后，可跟踪告警触发（`host.metric.alert.opened`）与恢复（`host.metric.alert.closed`）。`/api/events/webhooks` 的 `event.v1` 订阅默认关闭，启用后用 HMAC-SHA256 签名，支持测试、密钥轮换、失败重试和手动重投。
- **New event sources and optional webhooks**. Track backup failures (`backup.failed`) and expiring and expired assets (`asset.expiring`, `asset.expired`). Owners can enable CPU, memory or disk rules to track alerts (`host.metric.alert.opened`) and recoveries (`host.metric.alert.closed`). The `event.v1` webhooks at `/api/events/webhooks` are off by default and support HMAC-SHA256 signatures, test deliveries, key rotation, retries and manual replay.

- **升级注意**。从 0.6.6 升级前停写，备份数据库、配置和附件，另存密钥和旧镜像。隔离出站和 Agent 访问，先用旧版验证恢复。启动时按引擎追加 PG17 `0006_inbox`、`0007_tasks`、`0008_projects_collab`、`0009_events`、`0010_event_webhooks_sources` 或 SQLite v16–v20。用升级后首份 PG17 逻辑备份演练恢复，核对 52 张业务表、31 条序列，确保 17 张带 `IDENTITY` 列的表保留历史已用 ID 高水位。恢复投递前核对订阅游标与队列，避免重发。
- **Before upgrading**. Pause writes on 0.6.6. Back up the database, configuration and attachments, and retain the keys and old image. Block outbound traffic and Agent access while verifying recovery with the old version. Startup applies PG17 `0006_inbox`, `0007_tasks`, `0008_projects_collab`, `0009_events` and `0010_event_webhooks_sources`, or SQLite v16–v20. Rehearse recovery with the first new PG17 logical backup. Verify 52 application tables and 31 sequences, including the ID high-water marks for 17 identity tables. Reconcile subscription cursors and queues before resuming delivery to avoid duplicates.

## [0.6.6] - 待发布 / Pending

- **Rust 轻量桌面预览**。Tauri 2 复用系统 WebView2，支持托盘、快捷键随手记、离线加密草稿和重连自动同步。Windows 使用当前用户的 DPAPI，Linux 验证环境使用 XChaCha20-Poly1305。独立工作流只上传测试产物，切换前须通过 Windows 原生验收。正式发布和自动更新仍用 Electron。
- **Lightweight Rust desktop preview**. Tauri 2 uses the system WebView2 runtime. Open Quick Note from the tray or a hotkey, save encrypted drafts offline and sync automatically on reconnect. Windows uses per-user DPAPI and Linux tests use XChaCha20-Poly1305. A dedicated workflow uploads test artifacts only. Electron still handles releases and updates pending native Windows acceptance checks.

- **Windows x64 实测**。下表取自原生工作流 [`desktop-rs.yml` 运行 52103107654](https://github.com/528085390/pinfolio/actions/runs/52103107654) 的 `sizes.txt`，对应 **0.6.5** 提交 `06d841446efd3d0fd4e5cd5a89ee881a4b471143`。Electron 安装包约 125 MB，Rust 安装包不含 WebView2 运行时。本次升版至 0.6.6 未重新打包 Rust 预览版。后续以匹配路径的 PR 或针对目标分支、标签手动运行生成的 `sizes.txt` 为准，须核对提交和版本。
- **Windows x64 measurements**. The table comes from `sizes.txt` in native [`desktop-rs.yml` run 52103107654](https://github.com/528085390/pinfolio/actions/runs/52103107654) for **0.6.5** at `06d841446efd3d0fd4e5cd5a89ee881a4b471143`. The Electron installer is about 125 MB. The Rust installer excludes WebView2. The 0.6.6 version bump did not repackage this preview. For new measurements, verify the commit and version in `sizes.txt` from a matching PR or a manual run on the target branch or tag.

| Windows x64 · 0.6.5 | 字节 / Bytes | MiB | SHA-256 |
| --- | ---: | ---: | --- |
| NSIS 安装包 / Installer | 1,765,718 | 1.68 | `DFC90D67895F5C4E495D0781268876C44F1D395B2181FB0CFDEC1E80E86867F1` |
| 主程序 / Executable | 5,731,840 | 5.47 | `819D224458A8D79BB21B20701E881CFFA459F98C235742CEB41C736E4C9CD621` |

- **Agent 接入基础（#18 P0）**。按客户端签发受限令牌，分别设置 `scopes`、便签 ID 范围和有效期，支持撤销、查看 `last_used_at` 和按身份查审计。默认只给 `notes:read`，已有便签白名单默认为空。`pinfolio` CLI 和 stdio MCP 服务支持搜索、读写便签及按权限查询到期资产、观测状态和服务列表。上传的附件先暂存，在便签正文引用后绑定。下载须有权读取仍关联该附件的便签。
- **Agent access (#18 P0)**. Issue a token per client with scopes, note IDs and an expiry. Revoke tokens, check `last_used_at` and review each identity’s audit history. The default grants only `notes:read` with an empty allowlist for existing notes. The `pinfolio` CLI and stdio MCP server can search, read and write notes and query expiring assets, monitor status and services as permitted. Uploads are staged until referenced in a saved note. Downloads require access to a note that still links to the file.

- **机器接口与写入回执**。`/api/agent` 统一 JSON 错误和游标分页。更新便签须带 `version`，版本过期返回 409。写便签和上传均要求 `Idempotency-Key`。同身份以原键重放相同请求可取回回执，换输入会返回 409。响应丢失时用原键查询 `GET /api/agent/operation`，`unconfirmed` 表示待核对，勿换键重试。
- **Machine API and write receipts**. `/api/agent` provides consistent JSON errors and cursor pagination. Note edits require `version` and stale edits return 409. Note writes and uploads require `Idempotency-Key`. Replaying the same request under the same identity and key returns its receipt. Changed input returns 409. If a response is lost, query `GET /api/agent/operation` with the original key. Reconcile `unconfirmed` results before retrying and keep the same key.

- **并发与隐私修正**。Web 切换完成、置顶、归档状态和解除资产关联时携带便签版本。快捷切换遇到冲突只重试所选状态。Agent 名称过滤先脱敏再匹配，审计回执用各自令牌作为密钥，对幂等键和输入计算 HMAC-SHA-256。
- **Concurrency and privacy fixes**. Web toggles for completion, pinning and archiving now send the note version, as does unlinking a note from an asset. On conflict, a toggle retries only the selected flag. Agent name filters match redacted text. Audit receipts use the individual token to compute HMAC-SHA-256 digests of the idempotency key and input.

- **升级注意**。先备份并验证恢复，再从 0.6.5 升级。PG17 `0005_agent_access` 和 SQLite v15 新增 `agent_tokens`、`agent_audit` 和 `notes.version`，已有便签从版本 1 开始。PG17 逻辑恢复需核对 33 张业务表、16 条序列，并保留便签和附件历史已用 ID 上界，避免旧授权或回执指向新资源。
- **Before upgrading**. Verify a restorable backup before upgrading from 0.6.5. PostgreSQL 17 migration `0005_agent_access` and SQLite v15 add `agent_tokens`, `agent_audit` and `notes.version`. Existing notes start at version 1. Check all 33 application tables and 16 sequences after a logical PG17 restore. Preserve the high-water marks for note and attachment IDs so old grants or receipts cannot refer to new resources.

## [0.6.5] - 待发布 / Pending

- **本机备份保留**。SQLite 本机备份和 PG17 命令行备份成功后，`BACKUP_KEEP` 合计保留同目录下两种默认命名的归档。保留份数向下取整，新包占一份。旧包按文件名中的时间排序，同一时刻按文件名排序。删除旧包失败会告警、保留对应清单并继续清理，已完成的备份仍算成功。
- **Local backup retention**. After a local SQLite backup or a PostgreSQL 17 CLI backup succeeds, `BACKUP_KEEP` covers both default archive formats in the same directory. The limit rounds down and includes the new archive. Cleanup orders older archives by timestamp, breaking ties by filename. If deletion fails, cleanup logs a warning, keeps the manifest and continues. The backup still counts as successful.

- **备份目录计数**。页面的 `local.count` 统计所有名称不以点开头的 `.tar.gz` 普通文件，包含不参与自动清理的自定义文件名。补充了混合归档、排序、删除失败和目录计数的回归测试。
- **Backup directory count**. The page’s `local.count` includes all regular `.tar.gz` files except dot-prefixed names, including custom names excluded from cleanup. Regression tests cover mixed archives, ordering, deletion failures and file counts.

- **发布自动化**。`tools/bump-version.mjs` 支持预演、批量同步版本和写入失败回滚。`release.yml` 校验标签与日志，将提交和 UTC 构建时间通过 `PINFOLIO_COMMIT` 和 `PINFOLIO_BUILD_TIME` 写入 GHCR 镜像。镜像与 GitHub Release 作业分别申请所需权限。镜像发布后自动创建或更新同标签 Release，重跑或桌面工作流抢先创建时保留已有安装包。
- **Release automation**. `tools/bump-version.mjs` previews version changes, applies them together and attempts rollback on write errors. `release.yml` validates the tag and notes, then passes the commit and UTC build time to GHCR builds via `PINFOLIO_COMMIT` and `PINFOLIO_BUILD_TIME`. Each job requests only the permissions it needs. After publishing the images, the workflow creates or updates the GitHub Release and preserves existing assets on reruns or concurrent desktop releases.

- **只读巡检**。`tools/os-healthcheck.sh` 检查磁盘、容器健康与重启次数、PG17 就绪状态、WAL 归档失败次数和最近备份时间，报告 Docker 镜像与构建缓存用量，支持文本和 JSON 输出。
- **Read-only host checks**. `tools/os-healthcheck.sh` checks disk space, container health and restarts, PG17 readiness, WAL archive failures and backup age. Text and JSON reports include Docker image and build cache sizes.

- **F6 桌面验收文档**。新增 Windows 打包版随手记验收步骤和 NSIS 人工清单，覆盖全新安装、覆盖升级、快捷方式、跨进程读取离线草稿及重连后仅同步一次。
- **F6 desktop test guide**. The Windows Quick Note guide adds a manual NSIS checklist for fresh installs, in-place upgrades, shortcuts, reopening offline drafts across processes and syncing each draft once on reconnection.

- **升级注意**。从 0.6.4 升级无新增迁移，PG17 仍为 `0001`–`0004`，SQLite 仍为 v14。首次备份前核对 `BACKUP_KEEP`，将需要长期保留的旧归档和清单另存到其他目录。
- **Before upgrading**. There are no new migrations since 0.6.4. PostgreSQL 17 stays at `0001`–`0004` and SQLite at v14. Check `BACKUP_KEEP` and copy any archives and manifests you need to keep to a separate directory before the first backup.

## [0.6.4] - 待发布 / Pending

- **主动通知**。通过 Webhook 或 SMTP 订阅故障、恢复、Push 断报与恢复上报。可试发、查看投递记录和设置重试。PG17 迁移 `0004_notifications.sql` 和 SQLite v14 新增 `notification_channels`、`notification_deliveries`，两表随库备份和恢复，不补发历史事件。
- **Notifications**. Subscribe to failures, recoveries, missing Push reports and resumed reporting via Webhook or SMTP. Test channels, inspect deliveries and configure retries. PostgreSQL 17 migration `0004_notifications.sql` and SQLite v14 add channel and delivery tables to backups and restores. Existing incidents are not replayed.

- **出站防护与脱敏**。探针、代理、HTTP 配方、映射探活、HTTP 指标源与 Webhook 默认拒绝内网目标。升级前用 `PINFOLIO_PROBE_ALLOWLIST` 逐项放行必要地址。加强日志和心跳导出的凭据脱敏。
- **SSRF protection and redaction**. Probes, proxies, HTTP recipe steps, tunnel checks, HTTP metrics and Webhooks block private destinations by default. Set `PINFOLIO_PROBE_ALLOWLIST` for required exceptions before upgrading. Logs and heartbeat exports mask additional credentials.

- **F6 桌面断网草稿**。Windows 随手记可在本地加密保存便签和故障复盘，重连后同步待发项。结果不明的草稿留待核对。
- **F6 offline drafts**. Windows Quick Note encrypts notes and incident reviews locally and syncs pending drafts after reconnection. Unconfirmed submissions stay available for review.

- **PG17 恢复演练**。`tools/restore-drill.ts` 可预检逻辑归档，再在临时集群恢复，回读核对业务表、迁移与序列，覆盖通知渠道和待发记录。
- **PG17 restore drills**. Preflight a logical archive with `tools/restore-drill.ts` and restore it in a disposable cluster. The drill verifies tables, migrations and sequences, including channels and queued deliveries.

- **翻译、CI 与版本**。补齐界面、服务端诊断和备份工具的中英文提示。CI 在各测试任务中统一使用本地 PG17 工具链。服务端和桌面端共用根包版本，发布检查核对 SSH 镜像标签与更新日志。
- **Localization, CI and versioning**. Expanded Chinese and English coverage across the UI, server diagnostics and backup tools. Each database test job uses one local PG17 toolchain. Server and desktop builds share the root package version, checked against the SSH image tag and changelog.

## [0.6.3] - 待发布 / Pending

- **F5 跨模块全局搜索**。按 Ctrl+K 或 ⌘K 分组搜索便签、资产、服务和观测记录，按组加载更多。每次打开可选择包含本地邮件，搜索不访问 IMAP。
- **Cross-module search**. Press Ctrl+K or ⌘K to search notes, assets, services and monitoring records. Each group loads more results independently. Local mail is opt-in each time and searches stay offline.

## [0.6.2] - SSH 镜像已发布 / SSH image released

- **F4 故障记录与复盘便签**。观测台分别记录执行失败和 Push 断报。可按状态筛选、查看时间线，编辑复盘草稿并保存为关联便签。
- **Incident history and review notes**. Monitoring tracks failed executions and missing Push reports separately. Filter incidents by state, inspect the timeline and save an edited review as a linked note.

## [0.6.1] - SSH 镜像已发布 / SSH image released

- **F3 独立观测项与断报提醒**。无需登记主机即可新建 HTTP、TCP 端口和 Push 观测项。可在保存前试测主动目标，Push 断报时在观测台显示站内提醒。
- **Standalone monitors and missing reports**. Create HTTP, TCP port and Push monitors without registering a host. Test active targets before saving and see overdue Push reports in Monitoring.

## [0.5.0] - 2026-10-27

### 架构升级：Web / Windows 桌面端双形态（新）

- **一份代码，双形态分发**：支持传统 Web 部署（Docker / Node.js），同时新增 Windows Electron 桌面端（NSIS 安装包，`pinfolio-Setup-0.5.0.exe`），开箱即用。
- **网页端核心套壳与数据 100% 同步**：桌面端作为原生客户端直连核心网页端（默认直连本机 `http://127.0.0.1:7788/`，支持通过环境变量 `PINBOARD_WEB_URL` 覆盖），便签、资产、监控与邮件数据实时与网页端完全统一，绝无割裂。
- **离线等待与自动重连提示**：新增 `desktop/offline-page.ts`，网页端未启动时优雅呈现深色等待页面与启动指引，支持一键重试与 3 秒自动轮询，网页端就绪后瞬间自动进入主界面。
- **单实例与托盘常驻**：基于 `requestSingleInstanceLock` 实现单实例防多开，重复启动自动唤醒并置顶已有窗口；关闭窗口默认最小化到系统托盘，托盘支持显示/隐藏、刷新、在浏览器中打开网页端、开机自启切换、检查更新与完全退出。
- **外链安全拦截**：桌面端所有外部链接（Markdown 便签链接、快速入口等）均被主进程拦截并交由操作系统默认浏览器打开，子窗口自动继承拦截，杜绝主进程或页面容器加载不受信任外部网页。
- **自动更新**：集成 `electron-updater` 与 GitHub Releases，后台启动 30 秒静默检查，托盘支持一键手动检查，新版本下载完成后弹窗提示安装并重启；内置 `decideInstall` fail-open 保护机制与 3 秒看门狗重拉兜底，杜绝更新变砖。
- **自动化冒烟验证**：新增 `tools/desktop/smoke.mjs`，通过 CDP（Chrome DevTools Protocol）驱动真实打包的桌面端 exe，在隔离沙箱中端到端验证 7788 在线直连、离线等待重连提示、外链安全拦截、环境自动清理，数据零污染。
- **极简架构与轻量体积**：主进程不捆绑后端服务，打包产物从 400KB 骤降至 33KB；`electron-updater` 保持为开发依赖（devDependencies），通过 esbuild 单独打包为 `dist-desktop/updater-vendor.cjs`，Web 与 Docker 镜像生产依赖图丝毫不膨胀。

### 分享预览（新）

- 把地址分享到 Discord / Telegram / Slack / Reddit / X 时会出一张预览卡：标题、一句描述、一张 1200×630 的图（`web/public/og.png`），不再是光秃秃一个 "pinfolio"。
- 卡片里的绝对地址按访客实际访问的域名生成（`index.html` 里留 `__PINBOARD_ORIGIN__` 占位符，`server/static.ts` 渲染时替换），所以别人自建时用自己的域名也能正常出图；反代后面读 `X-Forwarded-Proto` / `X-Forwarded-Host`，且只在 `TRUST_PROXY=1` 时信任。

### 文档

- 新增 Windows 桌面端完整使用手册（`docs/desktop.zh.md`），覆盖安装、免密、数据目录、与 Web 版双向数据迁移、常见排障。
- `docs/pitfalls.md` 新增桌面端架构、ESM/CJS 打包互操作、杀软网络抖动、安全拦截等 13 条踩坑经验（坑 66–78）。
- `docs/architecture.md` 新增桌面端完整模块职责与工程约束。
- 部署文档补一句：`:edge` 只构建 `linux/amd64`，ARM 机器请用发版 tag。

## [0.4.0] - 2026-10-26

### 便签列表排成多列瀑布流（改）

- **宽屏上便签不再一列到底**：列表改成多列瀑布流，卡片按「左→右、上→下」铺开，每张只占自己的高度——一条长便签只在自己那一列往下长，不会把同一行的邻居整行挤下去（用户原话：「刚刚添加了个长文本，其他便签又被挤下去了」）。
- 便签页单独放宽到 **1440px**（其余页面仍是 980 / 1220），实测 1440 视口 3 列、1920 视口 4 列，窗口窄了自动退回单列。
- 顺序仍是**行优先**，与按时间排列的语义一致；没用纯 CSS 的 `columns`（那是列优先，会把时间顺序打乱）。
- 实现：`.note-grid` 是 Grid + `align-items: start`，每张卡片由 `useMasonry` 按实测高度写 `grid-row-end: span N`（公式 `rowSpan()` 在 `web/lib/masonry.ts`，有单测），图片加载完 / 展开编辑框由 `ResizeObserver` 重量。
- 实测（6 条便签、其中 3 条带图）：列表总高 1440×900 下 **1303 → 588px**、1920×1080 下 **1303 → 488px**。

### 便签图片（新）

- **便签能存图片了**：输入框里 **Ctrl+V 粘贴**、把图片**拖进输入框**、或点「图片」按钮选文件，行内编辑（双击卡片）同样支持这三条。三条路共用一个上传函数，插进正文的是一行标准 Markdown `![](/api/attachments/12)`——与部署位置无关（公网挂在 `/pinfolio/` 下时前缀在渲染时替换），库换机器不用改数据。
- **上传前先在浏览器里压一遍**：超过 300 KB 的按长边 2000px 缩放、转 WebP（质量 0.85）；GIF 跳过（压了丢动画），压完反而更大就用原图。5 MB 手机原图一般落到 200–400 KB；单张上限 10 MB。
- **只收 PNG / JPEG / WebP / GIF**：按文件魔数判，不看后缀也不信请求头；**SVG 一律拒**（同源 SVG 里的 `<script>` 能执行）。`POST /api/attachments` 是唯一不走 JSON 的写接口（请求体就是图片字节），CSRF 检查按 `Content-Type: image/*` 单独放行这一条。
- **点图开灯箱**（点空白 / 点 ✕ / 按 Esc 关闭），列表里的图 `loading="lazy"`。
- **正文是图片归属的唯一真相**：从正文删掉引用 → 图变孤儿（文件留 7 天、每天清一次，误删能救回来）；删便签 → 图立刻一起删；整段正文复制到别条便签 → 只解绑、不删文件。孤儿清扫顺手清掉 `data/uploads/` 里没登记的野文件。
- 迁移 **v3** 建 `attachments` 表（`note_id` 外键 `ON DELETE SET NULL`）；图片真身放 `data/uploads/<id>.<ext>`，**随备份包一起打进去**；`SNAPSHOT.md` 里图片收成 `[图片]`（有 alt 是 `[图片：alt]`）。

### 便签卡片更紧凑（改）

- **列表里的图片限高 180px**：等比缩小、整张可见不裁切（横图竖图都收得住），要看细节点开灯箱（那里仍是原尺寸，编辑框也不受影响）。之前没有高度上限，一张竖屏截图就把一屏占满，下面的便签得翻页才看得到。
- **纯图片段落并排**：一条便签里的多张图横向排一行、放不下自动换行，不再上下叠。用 `.note-body .prose p:has(> img:only-child) { display: inline-block }` 实现，`:has()` 不支持时退回竖排（不影响功能）。
- **卡片密度收紧**：内边距 15/17 → 12/14px、正文 14.5 → 14px（行高 1.78 → 1.7）、头尾间距各减 2px。实测同一屏（1440×900，6 条便签其中 3 条带图）：列表总高 3447px → 1379px，双图便签 1245px → 288px，竖屏图便签 963px → 288px。
- 只改展示样式，数据与接口没动。

### 页面留白（修）

- **设置页与备份页的卡片不再贴边**：`.card` 本身只是块背景、不带内边距，六张设置卡里有四张从没加过，小节标题离边框只剩 3px、字段表的 1px 边框和卡片边框叠成一条；两张备份卡是 14px，比页面自己的 24px 还紧，「立即备份」那行按钮直接贴着下面的文件表。
- 改成**由容器统一给**：`.page > .card` 带 18/20/20 的内边距、`.page > .card + .card` 带 18px 间距，以后新加卡片自动继承，不用每处记得写。
- 顺带修三处：卡片内的 `.section-title` 去掉 2px 侧边距（与下方内容左对齐）；`.sec-hint` 以前**没有规则**，段落吃浏览器默认的 16px 字号和边距、比卡里其他文字大一圈，现在固定 13px / 1.65；「立即备份」行与文件表之间补 14px。
- 手机（≤560px）内边距收到 16/14，390px 宽度不掉内容。

### 界面中英双语（新）

- **整个界面支持中文 / 英文**，默认跟随浏览器语言（`Accept-Language` 里 `zh*` 就是中文，其余英文），在「设置 → 外观 → 语言」里手动选过之后记在 `localStorage` 的 `pinboard-locale`，刷新不丢。
- **中文原文就是字典 key**（`t('保存')` → `Save`）：缺条目自动回落中文原文，不会显示 key、也不会报错，所以以后新加文案不翻译也不会坏页面。字典在 `shared/i18n/en/`，按区域拆文件（`common` / `format` / `shell` / 各页 / `server-*`），`index.ts` 统一合并。
- **服务端也跟着变**：`server/i18n.ts` 用 `AsyncLocalStorage` 按请求的 `Accept-Language` 取语言，接口错误、校验提示、快照句子都返回对应语言；前端每个请求（含登录页的裸 `fetch`）都带这个头，`curl` 不带就是中文。
- **数字与日期跟着语言走**：`toLocaleString` / `toLocaleTimeString` / `localeCompare` 里写死的 `'zh-CN'` 全换成 `localeTag()`（`zh-CN` / `en`）。
- **英文复数用函数条目**：`'{n} 条便签': (v) => `${v.n} ${Number(v.n) === 1 ? 'note' : 'notes'}``，占位符缺变量不抛错。
- **巡检脚本 `tools/i18n-scan.mjs`**：列出没包 `t()` 的中文、字典里缺的条目、按文件汇总；`--check` 可以进 CI。**数据不翻**（便签正文、标签名、资产名、服务名、Kuma 里的观测项名字与描述），日志也不翻（`console.*` 的参数扫描器直接忽略）。
- 没带 `Accept-Language`、或者只写了 `*`（Node 的 `fetch` 默认就发这个）都按中文处理——否则用脚本调接口会莫名其妙收到英文。
- 已知边界：IMAP 信箱名（`草稿` / `已发送` …）是服务器给的，原样显示；`SNAPSHOT.md` 是仓库文档，不随界面语言变。

### 文档

- `docs/features.zh.md` / `features.md` 新增「便签」章节：粘贴 / 拖拽 / 选文件、压缩、类型限制、灯箱、孤儿回收、备份。
- `docs/api.zh.md` / `api.md` 加 `POST /attachments` 与 `GET /attachments/:id`，并把过期的「无鉴权（只监听本机）」改成「除 `/health` 与 `/auth/*` 外都要登录；写接口只认 JSON，图片上传是唯一例外」。
- `docs/architecture.md` 补 `server/attachments/*`、`server/schema/attachments.ts`、迁移 v3、`data/uploads/`，前端补 `useImageUpload.ts`、`Lightbox.tsx`、`web/lib/images.ts`、`web/lib/api/attachments.ts`。
- `docs/pitfalls.md` 补坑 57（SVG 与 `image/*` 豁免）、58（图片归属只从正文推）、59（单测 import 服务端模块会打开真实库），并修掉 `server/backup/*` 里指向坑 52 的错误引用。
- README 两版的便签小节各加一条图片。
- **README 首屏重写**（中英两版）：删掉「自用小工具，公开出来给需要的人参考」这类自我贬低的开场，第一句直接说清「便签 + 资产台账 + 观测台 + 只读收件箱，一个进程、一个 SQLite 文件、一个密码」，并加一段「为什么还要再做一个」。
- **新增 `docs/alternatives.md` / `alternatives.zh.md`**：与 Memos、HomeBox、Uptime Kuma、linkding 逐项对照（便签 / 资产 / 到期 / 探测 / 主机指标 / 邮件 / 书签 / 多用户 / 许可），并写明「pinfolio 不做的事」与「什么时候该用别的」。
- README 两版加了**在线演示**链接（`https://raylxpj.us.ci`，口令 `pinfolio-demo`，每天 04:00 UTC+8 重置）。
- `docs/deploy.zh.md` / `deploy.md` 加一条告示：**宿主机已有 nginx 时，新增 vhost 会静默改掉 443 的默认 server**，务必给兜底那个块写 `default_server` 并在改完后回归按 IP 访问的入口。

### 工程化

- **修掉 CI 从 `00a44db` 起一直红的问题**（两个 job：`typecheck + unit tests + build` 与 `docker build`）：
  ① `web/lib/i18n/index.ts` 的 `detectLocale()` 在模块加载时读 `navigator.languages`，而 Node 24 也提供 `navigator.language` 且跟随 `LANG`——本机 zh-CN、CI en-US，同一份单测得出 `'便签'` 与 `'Notes'` 两种结果；现在没有 `window` 时固定回落源码语言 `zh`。
  ② `Dockerfile` 的 build 阶段只 `COPY server` / `COPY web`，漏了 `shared/`，镜像里 `pnpm build` 报 `Module not found`；补 `COPY shared ./shared`。
- `tools/i18n-scan.mjs` 支持 `--check` 进 CI，并加了已知例外清单（`d93f7bf`）。

## [0.3.0] - 2026-10-26

### 服务（新页面 · 第 8 页）

- **新增「服务」页**（`/services`，侧栏在「主机」与「备份」之间）：**只登记「谁部署在谁上面」，不做任何探测**——没有状态、心跳与统计，也不会去建 Kuma 观测项。
  两种视角：服务器视角一台机一张卡（卡里是这台机的每条部署：种类、服务名、路径、启动方式与端口、观测项），
  服务视角一行一个服务、右边排出它部署在哪些机上（点机名跳回服务器视角并闪那张卡）。
  默认「紧凑」一屏能看完全部部署（路径与启动方式走悬停提示），可切「详细」表格视图（表头 + 列宽写死，列不会错位）。
- **点名字三种行为**：挂了观测 → 跳到观测台并高亮那张卡；没观测但填了 `url` → 新标签页打开管理页；两样都没有 → 灰字、点了不动。
- **数据在 `data/services.json`**（`SERVICES_FILE` 可换路径，每次请求热读、改完刷新即生效）：`{ servers, services, deploys, monitors }` 四段，
  坏条目跳过、指向没登记的服务器或服务的部署丢掉；仓库里只带示例 `services.example.json`。只读接口 `GET /api/services`。
- **主机页去掉卡底的服务 chip**：主机页只展示主机指标，部署关系归服务页（`host-services.json` 与 `/api/hosts` 的 `unitMonitors` 保留，前端不再画）。
- 观测页「快捷入口」那条 Immich 图库挪进了服务页（登记为 os 上的一条部署，`http://168.110.34.103:2283`）；快捷入口卡机制保留，只是本机这份 `quick-links.json` 现在是空数组。

### 服务（页面里增删改）

- **服务页现在能直接改**，不用再手编 `data/services.json`：服务器卡右上角与详细视图每行的 `+` / 铅笔 / 垃圾桶、
  服务视角每行右侧的三颗按钮，点开是表单抽屉（id 手填、观测项从现有 24 个里勾、管理页只收 `http(s)://`）。
  三个抽屉复用 `FormDrawer`，服务端的中文报错直接显示在抽屉里，保存成功即拿整份 payload 刷新页面状态。
- **九个写接口**：`POST /api/services/servers` + `PATCH|DELETE /servers/:id`、`/catalog` 与 `/catalog/:id`（服务清单，
  路径叫 `catalog` 避开 `/services/services`）、`/deploys` 与 `/deploys/:key`（`:key` = `server:service`）。
  删除要 `?confirm=` 手输确认，写接口都要 `application/json`；状态码按错误文案分（没有…404 / 已经有…409 / 其余 400）。
- **改 id 会连带改部署引用**；**还挂着部署的服务器 / 服务删不掉**，确认框会列出挡着的部署并禁用删除按钮。
- **每次写盘前先备份**到 `data/services-backups/services-YYYYMMDD-HHMMSS.json`（只留最近 10 份，同一秒连写加序号），
  写入走 tmp + rename，写完读回一遍再返回。
- **服务视角也列出「登记了但还没部署」的服务**（显示「还没部署」，右边 `+` 直接挑机器部署）：
  按「有部署才显示」过滤的话，新建完的服务看不见、把最后一条部署删掉后那服务就再也删不掉了。
- 校验逻辑在 `server/services/edit.ts`（纯函数，`tests/unit/services-edit.test.mts` 10 例）。

### 文档

- **README 有截图了**：便签（明 / 暗）、资产台账、服务页、命令面板、手机屏共 7 张，全部来自**内置示例数据**
  （设置页「写入示例数据」，空库时 `POST /api/seed`），没有作者真实的便签、邮箱和机器名。
  `tools/screenshots/demo-shots.mjs` 在灌了示例数据的临时实例上一条命令重新生成（产物直接进 `docs/screenshots/`）；
  原来那份连真实数据、只写 `tmp/` 的 `shots.mjs` 保留。
- `services.example.json` 去掉个人痕迹（用户名、本机文档路径、作者自有服务名），示例统一成 `you` / `srv1` / `203.0.113.x`。
- README 与架构文档里的前端版本改成 Vite 8，单测数量更新为 422。
- **四篇自部署文档有了英文版**：`docs/deploy.md`、`docs/upgrade.md`、`docs/faq.md`、`docs/backup-restore.md`
  （中文原版改名为 `*.zh.md`；两份对不上时以中文为准）。README 的中英文版各指向自己那份。
- **`docs/deploy.md` / `docs/deploy.zh.md` 的环境变量表补齐**：`KUMA_SLUG`、`KUMA_DIR`、`KUMA_FLAVOR`、
  `PINBOARD_METRICS_BASE`、`PINBOARD_MAIL_PROXY` 之前只出现在代码里，现在表里都有。
- 顺手改掉两处说错的：`deploy/Caddyfile` 不是「三行」而是四行配置 + 两行注释；
  README 里「47 条 / 51 条坑」统一成 `docs/pitfalls.md` 实际的 56 条。

### 依赖

- 前端构建升到 **Vite 8**（Rolldown 内核）+ `@vitejs/plugin-react` 6：构建从约 1.4 秒降到 0.4 秒，
  产物 `index.js` 475 kB / `index.css` 58 kB，体积与之前基本一致。
  `@vitejs/plugin-react` 的大版本必须跟 vite 配对，所以这两个要一起升。
- `@types/node` 继续留在 24.x，跟 `engines.node >= 24` 对齐；Node 26 已实测兼容
  （`node:sqlite` 的 `backup` 仍是模块级函数），等它进 LTS 再一起切。

## [0.2.0] - 2026-10-26

### 备份（新页面 · 第 7 页）

- **每天 03:00 自动打一个包**，落在 `data/backups/pinfolio-YYYYMMDD-HHMM.tar.gz`，保留最近 14 份；
  `BACKUP=0` 关掉，`BACKUP_KEEP` / `BACKUP_DIR` / `BACKUP_HOUR` 可改保留份数、目录与时刻。
  包里是：库快照（`node:sqlite` 的 `backup()`，WAL 下不用停服）+ **当天每个时间点的观测心跳 CSV**
  + 观测项定义 + `data/*.json|txt`（含 `secret.key`）+ 根目录四个配置 + `manifest.json`（逐成员 sha256）。
- **观测历史单独留档**：每天的 `heartbeats-YYYYMMDD.csv.gz` 同时进 `data/audit/`，**不受 14 份限制**——
  Kuma 自己只留 365 天，要更久的审计只能靠这份（约 270 KB/天，一年 98 MB）。
- **远程数据库备份**（MySQL / PostgreSQL 二选一）：同一份 tar.gz 写进远端库的一行，密码跟其它凭据一样加密落盘，
  上传后回读 sha256 校验；页面里能测试连接、上传、把某一份取回本机、删除。
- **备份页**（侧栏第 7 项，手机底部栏第 7 个图标）：本机与远端两栏，各自显示份数、上次时间、上次结果，
  「立即备份」「删除单份」「内容清单」「下载」；远端栏可改配置或断开。
- 迁移前自动存一份 `pre-migrate-<版本>-<时间戳>.db`（保留 5 份），迁移失败不回滚但备份在。
- 命令行也能跑：`node dist/server.js --backup`（或 `pnpm start -- --backup`），`--local` / `--remote` 只跑一边。

### 部署

- **三种跑法**：Windows 双击 `start.cmd`（本机，不变）／裸机 `pnpm install && pnpm build && pnpm start`／**`docker compose up -d`**（开源用户主路径）。
  容器镜像 `ghcr.io/528085390/pinfolio`，多阶段构建、以非 root 的 `node` 跑、只把 `/data` 当卷、端口默认只绑 `127.0.0.1:7788`。
- **可选自动 TLS**：`docker compose --profile tls up -d` 再起一个 Caddy，设 `PINBOARD_DOMAIN` 就自动签证书，只暴露 80/443（`deploy/Caddyfile`）。
- **服务端也打包了**：`pnpm build` 现在出 `dist/web/`（前端）+ `dist/server.js`（esbuild 单文件，197 KB），生产启动用 `node dist/server.js`（`pnpm start:dist`）；`tsx server/index.ts` 留作开发。
  顺带把前端包（react / marked / dompurify / lucide-react）挪进 `devDependencies`——运行时依赖只剩 7 个包，镜像里的 `node_modules` 从 300 MB 级降到 23 MB。
- **新增 `HOST` 环境变量**（默认仍是 `127.0.0.1`，容器里设 `0.0.0.0`）；`engines: node >= 24`、`packageManager: pnpm@12.3.4` 写进 `package.json`。
- **迁移前自动快照**：有 pending 迁移时先 `VACUUM INTO data/backups/pre-migrate-v<版本>-<时间戳>.db`（保留 5 份），快照失败就中止升级——宁可停在旧版本，也不留一个没有退路的半迁移库。
- 部署手册 `docs/deploy.md`（Docker / 裸机 / Windows / 环境变量全表 / 接不接 Kuma / 验收清单）。

### 配置

- **支持项目根的 `.env`**：`pnpm start` / `pnpm start:dist` 用 `node --env-file-if-exists=.env` 自动读；
  仓库带 `.env.example`（全量环境变量带注释），`.env` / `.env.local` 已进 `.gitignore`。
- **`TRUST_PROXY=1` 后设备 IP 会自己纠正**：`touchSession()` 发现 IP 变了立刻写库（不受 60 秒续期节流限制），
  之前经反代 / 隧道来的会话永远停在 `127.0.0.1`，现在下一次访问就更新成真实地址。

### 安全

- **凭据不再明文落盘**：邮箱密码、Kuma 口令、指标采集 token 改成 AES-256-GCM 密文（`enc:v1:<iv>:<tag>:<ct>`），
  密钥来自 `PINBOARD_SECRET`（32 字节 base64）或首次启动自动生成的 `data/secret.key`（0600）。
  升级后第一次启动会就地加密已有明文，日志打一行「凭据已就地加密」，之后幂等不再动。
  **`secret.key` 要跟数据库一起备份**：丢了这些凭据就解不开，只能在页面里重填；它绝不进版本库。
- 密码解不开时（换了主密钥 / 数据被改）账号列表直接提示「请点编辑重填一次」，不再假装成「没设密码」。
- **安全审查修了四处**（隔离环境里实测的，见 `docs/pitfalls.md` 48–51）：
  登录限流的客户端 IP 改成取 `X-Forwarded-For` 的**最后一段**（原来取第一段，配 nginx 的
  `$proxy_add_x_forwarded_for` 时每次换个头就是一条新 IP，限流形同虚设）；
  systemd 单元名加字符集白名单（它会被拼进 Kuma 的 `ssh_command` 在目标机上按 shell 跑）；
  「读私钥」只收真私钥（匹配 `-----BEGIN … PRIVATE KEY-----`）且限 64 KB；
  畸形 URL 编码回 400 而不是 500。
- **新增安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、
  `Permissions-Policy`、CSP 的 `frame-ancestors 'none'; base-uri 'self'`，HTTPS 下再发 HSTS。
  完整 CSP 暂时不加：会挡住子路径部署注入的 `window.__PB_BASE__` 与邮件里用户主动加载的远程图片。

### 主机

- **服务 chip 能跳观测台了**：`host-services.json` 里配到观测项的服务（nginx、MyApp 网关 / 管理端、xray、sing-box、caddy）
  右边多一个 ↗ 小箭头，点一下切到观测页、滚到那张卡并高亮 1.6 秒（不开详情抽屉）；没配到的仍是纯文字 chip，
  观测项被删或改名后自动退回纯文字。
- **主机页能加 / 暂停 / 删**：工具条「+ 添加主机」写 `data/metrics.json`（原子写回，保留 token 与未知键，**不用重启**）；
  卡片右上角 hover 出「暂停 / 恢复」与「删除」，删除要手输 id、默认连 30 天历史样本一起删。
  暂停的机卡片变虚线灰底、副标题算「N 台暂停」，既不算离线也不算陈旧，历史曲线保留。
- 刚加、还没装采集端的主机不再刷红条（卡片自己写「还没收到这台机的上报」）。
- **加主机能一条命令装好采集端**：「+ 添加主机」抽屉分三段（基本信息 / 采集端 / 观测项），保存后弹出「接入这台机器」——
  一条 `curl … && sudo bash …` 命令（复制即用）+「立即检查」+ 首帧状态。命令由 `GET /api/hosts/:id/onboard` 生成，
  **上报 token 只在这一个接口出现**，`/hosts` 列表与 `SNAPSHOT.md` 里都没有。
- **加主机时能顺手建观测项**：可勾端口探测 / HTTP 站点 / systemd 服务（走 SSH，默认不勾），保存时在观测台建同名分组与观测项
  （命名 `<组短名> / <服务名>`，id 记进 `data/metrics.json` 的 `monitors`）；**建失败不影响主机**，错误显示在页面上。
  彻底删主机时连观测项、空出来的分组与 `host-services.json` 里的映射一起回收（组里还有别的项时保留分组）。
- **采集端改成单文件安装器**：`tools/node-metrics/build-install.mjs` 把四件套内联成 `node-metrics-install.sh`，
  托管在 my-server 的 `/nm/`（不带 token）；新增 kuma CLI 的 `group-add` / `group-del` 子命令用于建/删分组。

### 观测台

- 心跳色条可以逐拍悬停：鼠标移到任意一段，弹出这一拍的时间（精确到秒）、状态、相对时间、响应毫秒、
  「第 i/N 拍」与心跳消息；卡片和详情抽屉都能用。提示框走 `createPortal` + `position: fixed`，
  不会被 `.content` 滚动容器裁掉（见坑 31）。
- 悬停的那一段会稍微变大（宽 + 高）、把左右邻居挤开，鼠标移开自动回位（120ms 过渡；靠 `flex-grow` 参与布局才挤得动，见坑 32）。
- **快捷入口卡**：筛选条下面多一排「快捷入口」，只跳转、**不参与观测**（没有状态、心跳与统计，点一下在新标签页打开那个服务）。
  配置在根目录 `quick-links.json`（每次请求热读，改完刷新页面即生效，不用重启），仓库里只带 `quick-links.example.json`；
  `url` 只认 http(s)，`name` 留空退回 host，同一 URL 只留第一条，`icon` 认 `image` / `globe`。当前是空数组（2026-10-26 起 Immich 图库挪进了服务页）。
- **没接 Kuma 也有引导**：观测页不再空白或报错，而是给一张三步引导卡（起 Kuma → 建 slug=obs 的状态页 → 填 `KUMA_URL` / `KUMA_SLUG` / `KUMA_PASS`），
  并写明「其余六页照常可用」。判定在 `GET /api/monitors/meta`：显式配了 `KUMA_URL`/`KUMA_PASS`，或者默认地址上读得到公开状态页，都算接上了。
- **兼容上游原版 Kuma**：按观测项 bean 里有没有 `policyJson` 认自家 fork（`KUMA_FLAVOR=auto|fork|upstream` 可强制，缓存 5 分钟，探测失败按上游算）；
  上游版下详情抽屉不渲染「立即观测」，其余照常。仓库自带的 fork 专属能力只在自家 fork 上出现。

### 工程化（开源）

- **许可证从 MIT 换成 GNU AGPL-3.0-or-later**：`LICENSE` 是全文，`package.json` 与 README 两版同步改；
  自用、修改、商用都可以，把改过的版本当网络服务对外提供要公开改动。版本号 `0.1.0` → `0.2.0`。
- **CI**（`.github/workflows/ci.yml`，push 到 master/arch/dev 与所有 PR）：三个 job —— `test` 跑 `pnpm test` + `pnpm build`；
  `e2e` 装 Playwright 的 chromium 后跑 `node tests/run.mjs --only=ci`；`docker` 用 buildx 真构建一次镜像（不推），
  镜像构建挂了在 PR 上就能看见。concurrency 会取消同分支的旧 run。
- **发版自动化**（`.github/workflows/release.yml`）：推 `v*.*.*` tag → buildx + QEMU 构建 `linux/amd64` + `linux/arm64`
  推到 `ghcr.io/528085390/pinfolio`（版本 tag + latest），再用 `tools/release-notes.mjs` 从 CHANGELOG 抽本版本段落建 GitHub Release，
  带 `-` 的 tag（如 `v0.3.0-rc.1`）自动标成 prerelease。人工清单在 `docs/release.md`。
- **测试加了 `ci` 分组**：`node tests/run.mjs --only=ci` = core 全套 + 新的 `tests/e2e-monitor-empty.mjs`（自起一个没接 Kuma 的实例，
  验证观测页出引导卡、`/api/monitors/meta` 判 `configured: false`），**不需要 Kuma / 邮箱 / 采集端**，CI 与贡献者都能跑。
  `tests/e2e-router.mjs` 里「观测页加载出来了」的判定从「有观测项」改成「有 `.page-monitors`」，没数据时也能过。
- **社区文件**：`CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`（Contributor Covenant 2.1）、`SECURITY.md`（走私密渠道、给支持版本）、
  issue 表单（bug / 功能）与 PR 模板、`.github/dependabot.yml`（npm 每周分组、actions 与 docker 每月；typescript / vite / react 大版本忽略）。
- **文档补齐三篇**：`docs/upgrade.md`（Docker / 裸机 / Windows 升级与回滚、迁移前快照怎么用）、`docs/faq.md`（部署形态、ARM、
  多用户、手机、忘记密码、为什么 AGPL 等 20 问）、`docs/release.md`（维护者发版手册）。README 两版更新 badge（CI / 许可 / 镜像 / 单测数）、
  单测数 376 → 390、坑数 → 47，并删掉「no accounts, no cloud, no Docker」那句过时描述。

## [0.1.0] - 2026-10-21

第一次公开。此前一直是本地自用，2026-10-21 集中做了一轮工程整理（行为未变）之后开放。

### 便签

- 时间线便签：随手写、置顶、双击进编辑、Ctrl/⌘+Enter 保存、Esc 取消。
- `#标签` 自动识别（中文标点、括号边界都认，URL 里的 `#anchor` 不算），标签颜色由名字哈希决定。
- 标签弹层：按剩余空间自动选向上/向下展开；点外部、Esc、滚动都自动收起。
- 搜索、按标签筛、只看置顶、只看待办/已完成。
- 删除改为归档，归档视图里才能永久删除。
- 便签可以钉在某条资产上，资产抽屉里能就地记一条。

### 资产台账

- 设备 / 服务器 / 账号 / 域名 / 其他五类资产，状态、位置、厂商、序列号、价格、购买日、到期日、URL、标签、备注。
- 自定义字段（文本 / 数字 / 日期 / 网址 / 下拉 / 布尔），字段可在设置页增删。
- 到期提醒：到期前 N 天进入「即将到期」，过期标红。
- 卡片 / 表格两种视图，标签条常显并带关联数，按数量降序。
- 关联便签列表、创建与更新时间、参考价统计。

### 观测台

- 接本机 Kuma 的 JSON API，把 19 个观测项按分组并排摆出来：状态、ping、24h 可用率、40 格心跳条、最近消息。
- 列表 5 秒缓存 + 30 秒轮询；Kuma 状态页有 5 分钟缓存，写操作后 15 秒内才带 `x-apicache-bypass`。
- 观测项详情抽屉：改名 / 介绍 / 频率 / 超时 / 重试，暂停与恢复，删除（要求手输名字，删前自动备份 Kuma 库，只留 5 份），立即观测（按 `monitor-actions.json` 的配方跑 kuma-check / http / command 三步）。
- 异常通知：新故障右上角弹出，恢复自动关，点通知跳到对应卡片并高亮。

### 邮件

- 多账号 IMAP 合并收件箱，**只读**：一律 `getMailboxLock(readOnly: true)` + `BODY.PEEK`，一行 `STORE` 都没有。
- 账号级 SOCKS5 / HTTP 代理（Gmail 直连被墙时用）。
- 自动收信：60 秒轮询，页面不可见时不跑，工具栏显示「数据截至」。
- HTML 正文用 Shadow DOM 隔离渲染并缩放适配，保留邮件自带样式；远程图片默认显示；附件可下载。
- 「本页已读」只写本地 `mail_local_read`，不改服务器 `\Seen`。
- 文件夹切换、关键词搜索、只看未读、J/K 键盘选信、分页。

### 其他

- 设置页：三档主题（跟随系统 / 亮 / 暗）、自定义字段管理、标签管理、导出 JSON、空库时写入示例数据。
- 命令面板 Ctrl/⌘+K：搜便签与资产，也能跳页面。
- `SNAPSHOT.md`：数据快照自动生成（写操作后 1.5 秒重写，也可 `pnpm snapshot`），方便新会话一眼看全数据。
- 单进程、单端口、单个 SQLite 文件；只监听 `127.0.0.1`、无鉴权，不做公网映射。

### 工程整理（2026-10-21，行为未变）

- 测试从 `tmp/` 归位到 `tests/`，加 `tests/run.mjs` 统一跑：`pnpm test`（typecheck + 单测 + 摘要断言）、`pnpm test:e2e`（core / monitor / mail 三组）、`pnpm test:mail`。
- 单测从 0 到 **259 条**（Node 自带 `node:test`，零新依赖）：把纯函数从「一 import 就有副作用」的模块里拆出来才测得动——标签解析、代理地址归一、Kuma 脱敏、心跳映射、PATCH 校验、配方挑选、快照渲染、邮件摘要解析、行排序、命令面板拼装、各页表单逻辑。
- 页面与组件拆分（都只搬代码，不改行为）：便签页、邮件页、观测页、资产页、设置页、App 外壳、两个编辑抽屉、邮件阅读区与账号抽屉、命令面板；编辑类抽屉共用 `FormDrawer` 外壳。
- 服务端按职责拆分：`kuma/{client,source,payload,feed,recipe,runner,actions,links,backup,patch,http,routes}`、`mail/{types,parse,params,rows,cache,errors,pool,client,store,routes}`、`snapshot/{rows,markdown,write}`、`schema/{core,mail}`。
- 前端 `lib/api.ts` 拆成六域 + 门面（调用点零改动），样式拆成 12 片按层叠顺序 `@import`。
- 文档：`AGENTS.md` 只留速查表与红线，坑清单 / 架构 / 进展历史分别搬进 `docs/pitfalls.md`、`docs/architecture.md`、`docs/status-history.md`。

### 修复

- 观测备份剪枝正则被转义吃掉，实际上从没删过旧备份。
- 邮件列表摘要残留 HTML 注释、`[image: …]` / `[cid: …]` 占位符与零宽字符。
- 标签弹层被 `.content` 裁掉一半（改成按剩余空间选展开方向）。
- 隔离实例（`PINBOARD_DATA`）会把项目根下的 `SNAPSHOT.md` 写坏，现在隔离实例不写快照。
- 邮件截图脚本的假 IMAP 路径失效，而且默认会删掉目标实例的邮箱账号（改成必须显式指定 `SHOT_BASE`）。

### 公开前处理

- 改名 **pinfolio**（此前内部叫「便签夹 / pinboard」）。
- Kuma 口令不再写死在代码里：读环境变量 `KUMA_PASS`，或本机 `data/kuma-pass.txt`。
- 文档里的真实服务器 IP 换成文档保留段（`203.0.113.x`），本机绝对路径改成通用写法，截图不进仓库。
- 重写 git 历史，去掉早期提交里的口令与 IP。
