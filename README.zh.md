# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**中文** · [English](README.md) · [文档导航](docs/README.md) · [代码导航](docs/code-map.md) · [现状基线](docs/baseline.md)

pinfolio 是自托管的单用户应用。便签、信息收件箱、事务中心、项目空间、Agent 协作面板、事件中心、资产、观测、只读邮件、主机、服务、备份和设置共用一个 Web 服务。`0.6.0` 起支持 **PostgreSQL 17** 生产运行时（结构化 JSON 日志、`/api/ready`、`/api/system/status`、`/api/system/jobs`、容器内置 `dist/migrate-sqlite-to-pg.js` 离线迁库与对账 CLI），同时保留过渡期 SQLite 兼容模式供本地开发与测试使用；台账、附件与部分设置还涉及独立文件或对象存储。

- **开始使用**。先选 [部署方式](docs/deploy.zh.md)，再看 [功能说明](docs/features.zh.md) 和 [录入示例](docs/adding-assets.md)。Windows [桌面客户端](docs/desktop.zh.md) 和 [Rust 预览版](docs/desktop.zh.md#rust-桌面预览)连接已有服务。
- **升级到 0.9.0**。先备份并验证恢复。从 0.8.0 升级无新增迁移。新版补齐便签会话草稿与冲突恢复、任务优先级筛选与候选选择器、所有者专属的任务/收件箱/项目全局搜索，以及协作验收二次确认与清空刷新。`POST /api/search/query` 改为拒绝 Bearer 凭据，旧的纯 ID 任务队列游标需从首页重新获取。[恢复 SQLite](docs/backup-restore.zh.md#恢复) 时默认仅校验解包，加 `--data-dir` 才生成可运行目录。从 0.6.6 或更早版本升级时，在隔离副本上演练 [PG17 0006–0010 或 SQLite v16–v20 迁移](docs/upgrade.zh.md)。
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
