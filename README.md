# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**English** · [中文](README.zh.md) · [Documentation index](docs/README.md) · [Code map](docs/code-map.md) · [Baseline](docs/baseline.md) (Chinese)

pinfolio is a self-hosted, single-user dashboard for notes, inbox items, tasks, projects, Agent collaboration, events, assets, uptime monitoring, read-only mail, host metrics and service deployments. Since `0.6.0`, pinfolio has supported **PostgreSQL 17** (recommended for production, with structured JSON logging, `/api/ready`, `/api/system/status`, `/api/system/jobs`, and bundled `dist/migrate-sqlite-to-pg.js`) alongside legacy SQLite compatibility mode for local development and tests.

- **Get started** with [deployment](docs/deploy.md), [features](docs/features.md) and the [Windows client and Rust preview](docs/desktop.md). Use the [public demo](https://pinfolio.raylx.xyz) with sample data only.
- **Upgrading to 0.12.0?** Back up and verify recovery first. Upgrading from 0.11.1 or 0.11.0 adds **no new migrations** (PG17 stays at `0017_note_scope`, 0001–0017, 17 migrations; SQLite stays at `v27`; verify **64 application tables, 40 identity sequences and 28 high-water tables**). Release 0.12.0 adds direct project assignment on inbox conversion (#47: searchable optional project picker, non-auto-selected suggestions, multi-project sharing and `project_only`/normal scope for notes, lightweight task confirmation step, atomic transaction and receipt links, unchanged Agent scopes) and fixes the PostgreSQL backup page (#46: persistent `backup_runs` projection with `runKey` correlation, manifest-based recovery/drill commands, hidden PG remote controls returning 501, unified `BACKUP_HOUR`/`BACKUP_KEEP`/`BACKUP=0` scheduling and retention, and post-publish archive pruning). Upgrading from 0.10.1–0.10.3 applies PG17 `0017_note_scope` or SQLite `v27`; from 0.10.0 applies PG17 `0016–0017` or SQLite `v26–v27`; from 0.9.0 applies PG17 `0011–0017` or SQLite `v21–v27`. Roll back `pinfolio:0.11.1-ssh` and matching pre-upgrade backup together. See the [upgrade guide](docs/upgrade.md) for details and earlier upgrade paths.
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
