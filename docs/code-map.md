# pinfolio 代码导航

[文档导航](README.md) · [版本和验证结果](baseline.md) · [逐文件约束](architecture.md) · [历史问题编号](pitfalls.md)

本文路径从 `pinboard/` 起算。先用 URL 定位页面，再从 `web/lib/api/` 的请求追到 [createApp](../server/app.ts) 注册的路由。下表中的 API 路径均省略 `/api`。

## 从功能找代码

| 页面和操作 | 前端入口与关键组件 | HTTP 与后端入口 | 数据位置和相关测试 |
| --- | --- | --- | --- |
| `/notes` 便签、完成、置顶、归档 | [NotesPage](../web/pages/NotesPage.tsx) → [useNotes](../web/pages/notes/useNotes.ts)、[useComposer](../web/pages/notes/useComposer.ts) | `/notes`、`/notes/:id` → [notesRoute](../server/contexts/notes/interfaces/http/notes-route.ts) → [NotesUseCases](../server/contexts/notes/application/notes-use-cases.ts) | `notes`、`note_tags`，见 [标签测试](../tests/unit/tags.test.mts)、[归档测试](../tests/e2e-archive.mjs) |
| 上传、预览、下载 | [useAttachmentUpload](../web/pages/notes/useAttachmentUpload.ts) → [attachments API](../web/lib/api/attachments.ts) | `POST /attachments`、`GET /attachments/:id` → [路由](../server/routes/attachments.ts) → [saveAttachment](../server/attachments/store.ts) | `attachments` + 本地或 S3，见 [文件测试](../tests/e2e-files.mjs) |
| `/assets` 台账、筛选、字段、标签 | [AssetsPage](../web/pages/AssetsPage.tsx) → [useAssets](../web/pages/assets/useAssets.ts)、[AssetDrawer](../web/components/AssetDrawer.tsx) | [/assets](../server/contexts/assets/interfaces/http/assets-route.ts)、[/tags](../server/contexts/assets/interfaces/http/tags-route.ts)、[/fields](../server/contexts/assets/interfaces/http/fields-route.ts) → [用例](../server/contexts/assets/application/assets-use-cases.ts) | `assets`、`asset_tags`、`tags`、`field_defs`，见 [表单](../tests/unit/asset-drawer-form.test.mts) |
| `/monitors` 观测、详情、暂停、立即检查 | [MonitorsPage](../web/pages/MonitorsPage.tsx) → [useMonitors](../web/pages/monitors/useMonitors.ts)、[MonitorDrawer](../web/components/MonitorDrawer.tsx) | `/monitors`、`/monitors/:id/check`、`/push/:token` → [createMonitorsRoute、createPushRoute](../server/monitor/routes.ts) | `monitors`、`heartbeats`，见 [探针调度](../tests/unit/probe-engine.test.mts)、[路由](../tests/unit/monitor-routes.test.mts) |
| `/mail` 账号、收件箱、正文、本地已读 | [MailPage](../web/pages/MailPage.tsx) → [useInbox](../web/pages/mail/useInbox.ts)、[MailReader](../web/components/MailReader.tsx) | `/mail/accounts`、`messages`、`message`、`attachment`、`local-read`、`status` 见 [mailRoute](../server/mail/routes.ts) | [邮箱表](../server/schema/mail.ts)，见 [UID 差集](../tests/unit/mail-diff.test.mts)、[模拟 IMAP](../tests/fakeimap/) |
| `/hosts` 主机清单、采集、接入 | [HostsPage](../web/pages/HostsPage.tsx) → [useHosts](../web/pages/hosts/useHosts.ts)、[HostCard](../web/pages/hosts/HostCard.tsx) | `/hosts`、`/hosts/refresh`、`/hosts/:id/onboard` → [hostsRoute](../server/metrics/routes.ts) | `metrics.json` + `host_metrics`，见 [接入用例](../tests/unit/metrics-onboard.test.mts) |
| `/services` 服务目录与部署关系 | [ServicesPage](../web/pages/ServicesPage.tsx) → [模型](../web/pages/services/model.ts)、[抽屉](../web/pages/services/drawers.tsx)、[封面](../web/pages/services/cover.tsx) | `/services` 下的 `servers`、`catalog`、`deploys` → [路由](../server/contexts/services/interfaces/http/services-route.ts) → [ServicesUseCases](../server/contexts/services/application/services-use-cases.ts) | [JsonServicesRepository](../server/contexts/services/infrastructure/json-services-repository.ts) 读写 JSON，见 [编辑用例](../tests/unit/services-edit.test.mts) |
| `/backup` 备份、清单、下载、远端配置 | [BackupPage](../web/pages/BackupPage.tsx) → [backup API](../web/lib/api/backup.ts) | `/backup/local`、`/backup/remote`、`POST /backup/run` → [路由](../server/routes/backup.ts) → [runBackup](../server/backup/run.ts) | [打包清单](../server/backup/collect.ts)、[本机](../server/backup/local.ts)、[远端](../server/backup/remote.ts)，见 [备份测试](../tests/unit/backup-core.test.mts) |
| `/settings` 偏好、安全、数据、代理与映射 | [SettingsPage](../web/pages/SettingsPage.tsx) → [各设置卡](../web/pages/settings/) | [/auth](../server/contexts/identity/interfaces/http/auth-route.ts)、[/outbound](../server/routes/outbound.ts)、[/tunnel](../server/routes/tunnel.ts)、[/export、/seed](../server/routes/meta.ts) | 服务设置在 `settings`，外观见 [theme-prefs](../web/lib/theme-prefs.ts)，见 [出站测试](../tests/unit/settings-outbound.test.mts) |

## 启动与公共链路

1. **服务启动**。[server/index.ts](../server/index.ts) 处理 `--reset-password`、`--new-token`、`--backup` 及退出信号。导入 [db.ts](../server/db.ts) 就会创建目录、开库并执行 [migrate](../server/migrations.ts)，先设置数据目录再导入。表定义在 [schema](../server/schema/)，鉴权表还要看迁移 v2。
2. **请求分派**。[startServer](../server/app.ts) 调用 `createApp()`，初始化密码、[密钥及迁移](../server/secrets/)，启动监听与后台任务。Hono 处理压缩、响应头和语言，再经 [authMiddleware](../server/auth/middleware.ts) 进入业务路由。静态文件与前端深链回退由 [mountStatic](../server/static.ts) 处理。
3. **浏览器启动**。[index.html](../web/index.html) → [main.tsx](../web/main.tsx) 应用语言与主题 → [AuthGate](../web/app/AuthGate.tsx) → [App](../web/App.tsx)。[useShell](../web/app/useShell.ts) 拉取 `bootstrap` 与 `stats`。页面切换看 [router](../web/lib/router.ts) 和 [PATHS](../web/lib/paths.ts)，全局搜索看 [CommandPalette](../web/components/CommandPalette.tsx) 与 `GET /search`。
4. **请求返回**。[API 汇总](../web/lib/api.ts) 按域拆分，通用 [request<T>](../web/lib/api/http.ts) 加语言头，收到 401 发出事件。翻译入口为 [前端](../web/lib/i18n/index.ts)、[服务端](../server/i18n.ts) 及 [共享词典](../shared/i18n/)。样式从 [index.css](../web/styles/index.css) 追到 [tokens.css](../web/styles/tokens.css) 和各页 CSS。
5. **桌面与部署**。[desktop/main.ts](../desktop/main.ts) 的 `resolveTargetUrl` 按 [客户端配置](desktop.zh.md) 选址。窗口连接已有 Web 服务。托盘、快速便签、更新分别见 [tray](../desktop/tray.ts)、[quick-note](../desktop/quick-note.ts)、[updater](../desktop/updater.ts)。容器入口见 [Dockerfile](../Dockerfile)、[Compose](../docker-compose.yml) 与 [Caddyfile](../deploy/Caddyfile)。

## 跨模块数据流

- **便签和附件**。先上传二进制，返回 ID 与 URL。保存便签时 `syncNoteTags` 重建标签关系，`syncNoteAttachments` 按正文引用归属，最后 [hydrateNotes](../server/hydrate.ts) 组装响应。文件识别和 Range 见 [core](../server/attachments/core.ts)，驱动选择见 [storage](../server/storage/config.ts)。未引用文件由 `startAttachmentSweep` 定期清理。
- **主机和观测**。[采集脚本](../tools/node-metrics/node-metrics.sh) → [pollAll](../server/metrics/poll.ts) 经 HTTP 或 SSH 取 JSON → [saveSample](../server/metrics/store.ts)。登记主机可选择用 [planMonitors](../server/monitor/provision.ts) 批量建观测项，失败保留主机。单独的 `POST /api/monitors` 未在该版注册。
- **探针和出站**。[MonitorEngine](../server/monitor/engine.ts) 排程或 `probeNow` → `resolveOutbound` 合并单项与全局设置 → [HTTP、端口或 SSH 探针](../server/monitor/probes/) → [MonitorStore](../server/monitor/store.ts) → [buildMonitorsPayload](../server/monitor/payload.ts)。Push 由外部上报。全局设置读写看 [outbound](../server/routes/outbound.ts) 和 [脱敏视图](../server/monitor/outbound-view.ts)。
- **邮件**。[startMailSync → syncFolder](../server/mail/sync.ts) 经 [只读邮箱锁](../server/mail/pool.ts) 与 [UID 差集](../server/mail/diff.ts) 增量抓取元数据，再由 [repo](../server/mail/repo.ts) 持久化。[getMessage](../server/mail/client.ts) 查内存与库，按需回源。已读标记只写 `mail_local_read`。
- **快照与备份**。成功写请求调度 [scheduleSnapshot](../server/snapshot.ts)，[目标判定](../server/snapshot/target.ts) 默认跳过隔离库。部分观测操作另调 [refreshMonitorSnapshot](../server/monitor/backup.ts)。[定时备份](../server/backup/schedule.ts)、手动接口和 CLI 共用 `runBackup`。服务台账有独立文件和轮换副本，恢复范围见 [备份恢复](backup-restore.zh.md)。

## 其他工作树和审计仓

- `tmp/pinboard-dev-wt/` 与主仓共享 Git 历史。附件差异从 `server/attachments/core.ts`、`web/pages/notes/useAttachmentUpload.ts` 和 `UploadTray.tsx` 查起。`feat/frontend-refactor` 上的 `rb-landing`、`rb-compare` 与 `reactbits` 属于独立动效原型，未合入纯生产 `dev` 分支，也未列入八页路由。
- `scratch/pinfolio-audit/` 的 `server/index.ts` 直接组装路由和监听，`server/kuma/routes.ts` 负责旧观测，`server/mail/`、`metrics/`、`backup/` 分管邮件、主机和备份。`web/App.tsx` 组装七页，无服务部署页。对照旧审计结论时从该仓自己的 `tests/unit/` 和 `docs/` 查起，勿启动退役组件。
