---
id: bqj.pinboard
parent: bqj
summary: pinfolio 八页应用（便签/资产/观测/邮件/主机/服务/备份/设置），7788 单进程
when: 加便签/资产、改观测项、动 7788 代码或库、查运行状态
updated: 2026-12-25
---

# pinfolio

## 先读哪份

从 [文档总控台](docs/README.md) 找主题真源。先查 [代码导航](docs/code-map.md)，改模块前读 [架构约束](docs/architecture.md)。开发与提交遵循 [贡献指南](CONTRIBUTING.md)，每次改动按 [同步清单](docs/README.md#代码变更同步文档检查清单) 核对。
录入只看 [录入手册](docs/adding-assets.md)，测试先看 [隔离要求](tests/README.md)。旧版状态与计数见 [基线快照](docs/baseline.md)，不能推断生产环境。

## 红线

1. **只监听 127.0.0.1 且必须登录**；远程访问另建反代 + HTTPS；`TRUST_PROXY=1` 才读 `X-Forwarded-*`，勿裸奔公网。
2. **邮件页只读**：不许出现一行 `STORE`；只读靠 `getMailboxLock(readOnly:true)` + `BODY.PEEK`，「本页已读」只写本地 `mail_local_read`。
3. **`tools/pinboard.ps1` 必须 UTF-8 带 BOM**（首 3 字节 `239,187,191`）；`run-pinboard.vbs` 必须 CRLF，否则 PowerShell 5.1 静默失败。
4. **观测引擎原生内化，勿再引回 Kuma**：探针直读 `pinboard.db`；`server/monitor/migrate.ts` 的 Kuma 导入器与 `server/backup` 的 `includeKuma`/`kuma-pass.txt` 仅历史兼容，**勿再启用**。
5. **测试数据绝不进真实库**：测试/手工验证都不许写 `data/pinboard.db`；`pnpm test:e2e` 自带隔离实例。
6. **卡片刻度与页面宽度都只有一份**：紧凑卡片尺寸写在 `web/styles/assets.css` 的 `.asset-grid.is-compact` / `.asset-card.is-compact`，观测台、资产页、服务页共用；内容宽度上限写在 `web/styles/tokens.css` 的 `--page-max`（1700px），`.page-wide` / `.page-notes` / `page-monitors` / `page-svc` / `mail-page` 都取它，备份页也挂 `.page-wide`，只有纯表单页（`.page` 980 / 设置页 860）故意窄。**别往各页自己的 css 里再复制一套数字**（曾因此三页三种尺寸、切页就变宽窄，2026-11-10 统一）。

## 工作区边界

工作区上级说明位于 `E:\bqj\AGENTS.md`，独立克隆时可能不存在。本机旧库冻结留作回滚，不启动旧实例，不用本地快照判断线上状态。线上运维以 os 侧记录和实际实例为准。
提交信息英文，注释与内部文档中文。别手改两个 SNAPSHOT 文件。
