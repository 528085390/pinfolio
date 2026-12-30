# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**中文** · [English](README.md) · [文档导航](docs/README.md) · [代码导航](docs/code-map.md) · [现状基线](docs/baseline.md)

pinfolio 是自托管的单用户应用。便签、信息收件箱、事务中心、项目空间、Agent 协作面板、事件中心、资产、观测、只读邮件、主机、服务、备份和设置共用一个 Web 服务。`0.6.0` 起支持 **PostgreSQL 17** 生产运行时（结构化 JSON 日志、`/api/ready`、`/api/system/status`、`/api/system/jobs`、容器内置 `dist/migrate-sqlite-to-pg.js` 离线迁库与对账 CLI），同时保留过渡期 SQLite 兼容模式供本地开发与测试使用；台账、附件与部分设置还涉及独立文件或对象存储。

- **开始使用**。先选 [部署方式](docs/deploy.zh.md)，再看 [功能说明](docs/features.zh.md) 和 [录入示例](docs/adding-assets.md)。Windows [桌面客户端](docs/desktop.zh.md) 和 [Rust 预览版](docs/desktop.zh.md#rust-桌面预览)连接已有服务。
- **升级到 0.12.0**。先备份并验证恢复。从 0.11.1 或 0.11.0 升级**无新增迁移**（PG17 仍为 `0017_note_scope`，0001–0017 共 17 项；SQLite 仍为 `v27`；核对 **64 张业务表、40 条 `IDENTITY` 序列与 28 张高水位表**）。本次次版本新增收件箱直接归入项目（#47：可搜索「归入项目（可选）」、候选不自动选中、转便签多项目共享与 `project_only`/普通作用域、转待办轻量确认区、同事务原子提交与回执直达、Agent 不扩权），并修复 PostgreSQL 备份页（#46：`backup_runs` 持久投影与 `runKey` 关联、按清单区分恢复/演练命令、PG17 隐藏远程副本并返回 501、统一 `BACKUP_HOUR`/`BACKUP_KEEP`/`BACKUP=0` 调度与保留策略，写包与清单成功后清理旧归档）。从 0.10.1–0.10.3 升级需应用 PG17 `0017_note_scope` 或 SQLite `v27`；从 0.10.0 升级需应用 PG17 `0016–0017` 或 SQLite `v26–v27`；从 0.9.0 升级需应用 PG17 `0011–0017` 或 SQLite `v21–v27`。回滚须将 `pinfolio:0.11.1-ssh` 与升级前备份一并恢复。详情及更早版本路径见[升级手册](docs/upgrade.zh.md)。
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
