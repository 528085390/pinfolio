# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**English** · [中文](README.zh.md) · [Documentation index](docs/README.md) · [Code map](docs/code-map.md) · [Baseline](docs/baseline.md) (Chinese)

pinfolio is a self-hosted, single-user dashboard for notes, inbox items, tasks, projects, Agent collaboration, events, assets, uptime monitoring, read-only mail, host metrics and service deployments. Since `0.6.0`, pinfolio has supported **PostgreSQL 17** (recommended for production, with structured JSON logging, `/api/ready`, `/api/system/status`, `/api/system/jobs`, and bundled `dist/migrate-sqlite-to-pg.js`) alongside legacy SQLite compatibility mode for local development and tests.

- **Get started** with [deployment](docs/deploy.md), [features](docs/features.md) and the [Windows client and Rust preview](docs/desktop.md). Use the [public demo](https://pinfolio.raylx.xyz) with sample data only.
- **Upgrading to 0.15.0?** Back up and verify recovery first. Upgrading from 0.14.0 (or 0.13.1 / 0.13.0 / 0.12.1) requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations; SQLite stays at `v28`; verify **64 application tables, 40 identity sequences and 28 high-water tables**). Release 0.15.0 adds the optional standalone [Pinfolio Channel plugin for Kettu (MVP)](integrations/kettu-channel/README.md), using the official Bot Channel API with minimal `bots.bridge` + pinned HTTPS origin permissions to route tasks into the Bot's native top chat bar (mutually exclusive with [`pinfolio-dispatcher`](integrations/kettu-dispatcher/README.md) on the same token/queue; MVP has passed mock tests and review only, live acceptance is pending after deploying 0.15.0, and known limitations such as missing `sessionId`/`requestId`, ~3800-char reply truncation, and no cancel callback are listed in [CHANGELOG](CHANGELOG.md)). Upgrading from 0.11.0–0.12.0 applies PG17 `0018` / SQLite `v28`; from 0.10.1–0.10.3 applies PG17 `0017–0018` or SQLite `v27–v28`; from 0.10.0 applies PG17 `0016–0018` or SQLite `v26–v28`; from 0.9.0 applies PG17 `0011–0018` or SQLite `v21–v28`. Drill `0017` archives with matching `0.12.0` source (`0.12.1–0.15.0` drill reports `migration-mismatch`); `restorePgBackup` still accepts `0017` snapshots into a `0018` target. Roll back `pinfolio:0.14.0-ssh` and matching pre-upgrade backup together. See the [upgrade guide](docs/upgrade.md) for details and earlier upgrade paths.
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
