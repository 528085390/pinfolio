# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**中文** · [English](README.md) · [文档导航](docs/README.md) · [代码导航](docs/code-map.md) · [现状基线](docs/baseline.md)

pinfolio 是自托管的单用户应用。便签、信息收件箱、事务中心、项目空间、Agent 协作面板、事件中心、资产、观测、只读邮件、主机、服务、备份和设置共用一个 Web 服务。`0.6.0` 起支持 **PostgreSQL 17** 生产运行时（结构化 JSON 日志、`/api/ready`、`/api/system/status`、`/api/system/jobs`、容器内置 `dist/migrate-sqlite-to-pg.js` 离线迁库与对账 CLI），同时保留过渡期 SQLite 兼容模式供本地开发与测试使用；台账、附件与部分设置还涉及独立文件或对象存储。

- **开始使用**。先选 [部署方式](docs/deploy.zh.md)，再看 [功能说明](docs/features.zh.md) 和 [录入示例](docs/adding-assets.md)。Windows [桌面客户端](docs/desktop.zh.md) 和 [Rust 预览版](docs/desktop.zh.md#rust-桌面预览)连接已有服务。
- **升级到 0.15.1**。先备份并验证恢复。从 0.15.0（或 0.14.0 / 0.13.1 / 0.13.0 / 0.12.1）升级**无新增迁移**（PG17 仍为 `0018_db_perf_indexes`，0001–0018 共 18 项；SQLite 仍为 `v28`；核对 **64 张业务表、40 条 `IDENTITY` 序列与 28 张高水位表**）。补丁 0.15.1 修复 [Pinfolio Channel 渠道插件（Kettu MVP）](integrations/kettu-channel/README.zh.md) `plugin.json` 文案超出 Kettu 0.2.1 `PLUGIN_BOT_CHANNEL_LIMITS` 上限（`connection.help.en` 427→281、`extensions.description.en` 301→252）导致无法安装的问题，并新增长度回归测试（权限、`capabilities`、`roles` 与连接字段语义不变）；真机 Channel 派单验收待 0.15.1 部署后补测（已知限制及与 [`pinfolio-dispatcher`](integrations/kettu-dispatcher/README.zh.md) 同令牌/队列互斥说明见 [CHANGELOG](CHANGELOG.md)）。从 0.11.0–0.12.0 升级需应用 PG17 `0018` / SQLite `v28`；从 0.10.1–0.10.3 升级应用 PG17 `0017–0018` 或 SQLite `v27–v28`；从 0.10.0 升级应用 PG17 `0016–0018` 或 SQLite `v26–v28`；从 0.9.0 升级应用 PG17 `0011–0018` 或 SQLite `v21–v28`。演练 `0017` 旧包请用匹配 `0.12.0` 源码（`0.12.1–0.15.1` 演练会报 `migration-mismatch`）；`restorePgBackup` 仍兼容将 `0017` 快照恢复到 `0018` 目标库。回滚须将 `pinfolio:0.15.0-ssh` 与升级前备份一并恢复。详情及更早版本路径见[升级手册](docs/upgrade.zh.md)。
- **管理数据**。迁移前核对 [备份范围](docs/backup-restore.zh.md) 和 [升级步骤](docs/upgrade.zh.md)。遇到故障查 [常见问题](docs/faq.zh.md)。
- **参与开发**。从 [开发与测试](tests/README.md)、[API](docs/api.zh.md)、[贡献约定](CONTRIBUTING.md) 和 [安全报告渠道](SECURITY.md) 开始。
- [在线演示](https://pinfolio.raylx.xyz) 仅用于体验，请勿输入个人数据。

## 截图

下面全是**内置的示例数据**（设置页 → 「写入示例数据」，空库时也可以 `POST /api/seed`），没有作者的真实便签、邮箱和机器名：

| 便签 | 资产台账 |
|---|---|
| ![便签](docs/screenshots/notes.png) | ![资产台账](docs/screenshots/assets.png) |

| 服务（服务器 ↔ 部署关系） | 命令面板（Ctrl / ⌘ + K） |
|---|---|
| ![服务](docs/screenshots/services.png) | ![命令面板](docs/screenshots/palette.png) |

暗色模式，以及 390 px 宽的手机屏：

| 便签（暗色） | 手机上 |
|---|---|
| ![暗色便签](docs/screenshots/notes-dark.png) | ![手机上的便签](docs/screenshots/notes-mobile.png) |

[截图维护说明](tools/screenshots/README.md)

## 许可

[GNU AGPL-3.0-or-later](LICENSE)。自用、修改、商用都可以；如果把改过的版本当网络服务对外提供，
需要公开你的改动。不提供任何担保。
