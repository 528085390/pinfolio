# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**English** · [中文](README.zh.md) · [Documentation index](docs/README.md) · [Code map](docs/code-map.md) · [Baseline](docs/baseline.md) (Chinese)

pinfolio is a self-hosted, single-user dashboard for notes, inbox items, tasks, projects, Agent collaboration, events, assets, uptime monitoring, read-only mail, host metrics and service deployments. Since `0.6.0`, pinfolio has supported **PostgreSQL 17** (recommended for production, with structured JSON logging, `/api/ready`, `/api/system/status`, `/api/system/jobs`, and bundled `dist/migrate-sqlite-to-pg.js`) alongside legacy SQLite compatibility mode for local development and tests.

- **Get started** with [deployment](docs/deploy.md), [features](docs/features.md) and the [Windows client and Rust preview](docs/desktop.md). Use the [public demo](https://pinfolio.raylx.xyz) with sample data only.
- **Upgrading to 0.9.0?** Back up and verify recovery first. Upgrading from 0.8.0 adds no migrations. This release adds session note drafts and conflict recovery, prioritized task filters and pickers, owner-only task/inbox/project search, and collaboration review guards. `POST /api/search/query` now rejects Bearer tokens and old numeric task queue cursors must restart from page one. For [SQLite recovery](docs/backup-restore.md#sqlite-recovery), use `--data-dir` to prepare a runnable directory. From 0.6.6 or earlier, rehearse the [PG17 0006–0010 or SQLite v16–v20 migrations](docs/upgrade.md) in isolation.
- **Maintain an instance** with [backup and restore](docs/backup-restore.md), [upgrades](docs/upgrade.md) and [troubleshooting](docs/faq.md).
- **Contribute** using the [development guide](CONTRIBUTING.md), [tests](tests/README.md), [API reference](docs/api.md) and [security policy](SECURITY.md).

## Screenshots

Everything below is the built-in sample data (**Settings → Write sample data**, also `POST /api/seed` on an empty database) — no real notes, mailboxes or hostnames:

| Notes | Asset inventory |
|---|---|
| ![Notes](docs/screenshots/notes.png) | ![Assets](docs/screenshots/assets.png) |

| Service map (server ↔ deployment) | Command palette (Ctrl / ⌘ + K) |
|---|---|
| ![Service map](docs/screenshots/services.png) | ![Command palette](docs/screenshots/palette.png) |

Dark mode, and the same app at 390 px:

| Notes, dark | On a phone |
|---|---|
| ![Notes in dark mode](docs/screenshots/notes-dark.png) | ![Notes on a phone](docs/screenshots/notes-mobile.png) |

[Screenshot guide](tools/screenshots/README.md)

## License

[GNU AGPL-3.0-or-later](LICENSE). Self-host it, change it, use it commercially — if you run a modified
version as a network service, publish your changes. No warranty.
