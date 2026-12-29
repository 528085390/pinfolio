# pinfolio

[![CI](https://github.com/528085390/pinfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/528085390/pinfolio/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Image](https://img.shields.io/badge/ghcr.io-pinfolio-2496ed?logo=docker&logoColor=white)](https://github.com/528085390/pinfolio/pkgs/container/pinfolio)

**English** · [中文](README.zh.md) · [Documentation index](docs/README.md) · [Code map](docs/code-map.md) · [Baseline](docs/baseline.md) (Chinese)

pinfolio is a self-hosted, single-user dashboard for notes, inbox items, tasks, projects, Agent collaboration, events, assets, uptime monitoring, read-only mail, host metrics and service deployments. Since `0.6.0`, pinfolio has supported **PostgreSQL 17** (recommended for production, with structured JSON logging, `/api/ready`, `/api/system/status`, `/api/system/jobs`, and bundled `dist/migrate-sqlite-to-pg.js`) alongside legacy SQLite compatibility mode for local development and tests.

- **Get started** with [deployment](docs/deploy.md), [features](docs/features.md) and the [Windows client and Rust preview](docs/desktop.md). Use the [public demo](https://pinfolio.raylx.xyz) with sample data only.
- **Upgrading to 0.10.0?** Back up and verify recovery first. Upgrading from 0.9.0 applies PG17 `0011–0015` (`0015_queue_attempts`, 15 migrations) or SQLite `v21–v25`; verify 63 application tables, 39 identity sequences and 27 high-water tables. This release adds cross-module resource relations (#27), Smart Inbox attachments and local rule suggestions (#28), constrained event automation rules (#29), saved views and Home “My Views” widgets (#30), and the durable Agent work queue (#31). New Agent scopes (`relations:read`, `queue:claim`, `queue:report`), automation rules, URL extraction, task auto-claim/retry, notification channels and `event.v1` webhooks stay off by default. Roll back the image and matching pre-upgrade data together. See the [upgrade guide](docs/upgrade.md) for details and earlier upgrade paths.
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
