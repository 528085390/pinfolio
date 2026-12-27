# Upgrading

English overview · [Canonical guide in Chinese](upgrade.zh.md) · [Documentation index](README.md)

## Upgrading to 0.6.5

Upgrading from 0.6.4 to `pinfolio:0.6.5-ssh` adds no migrations. PostgreSQL 17 still uses `0001`–`0004` and SQLite stays at v14. When upgrading directly from 0.6.3, startup applies [`0004_notifications.sql`](../server/db/pg/migrations/0004_notifications.sql) or SQLite v14 to add notification channels and queued deliveries without replaying past incidents.

**Before the first backup**, review [local retention](backup-restore.md) and copy any archives and manifests you need to keep to another directory. A successful local SQLite backup or PostgreSQL CLI backup now removes excess older archives of both default formats in the same directory. Set `BACKUP_KEEP` to a positive integer. The new archive counts toward the limit. PostgreSQL backups from the UI or in-process scheduler skip cleanup, but the next CLI run counts their default archives.

After switching, follow the [host checklist](deploy.md#daily-host-checks) to confirm container names and backup paths, then run `bash tools/os-healthcheck.sh --json` on the Linux Docker host for a read-only report. Backup age alone cannot verify recovery.

Review the [outbound checklist](upgrade.zh.md#升级前核对出站目标) and [probe settings](deploy.md#probe-destinations) before switching. SSRF checks block private probes, proxies, HTTP metrics and Webhooks by default. Set `PINFOLIO_PROBE_ALLOWLIST` in the application environment for required exceptions. Bind private Docker names to every resolved address and use final URLs.

Preserve the old release and a verified [backup](backup-restore.md). Test the target version on a separate copy. Roll back code and corresponding data together. See the [migration list](upgrade.zh.md#数据库演进).

Keep the encryption key. Check the first new PG17 backup with the [restore drill](backup-restore.md#pg17-restore-drill) using matching source. Before rollback, stop delivery and preserve the queue. Isolate outbound traffic until restored deliveries have been reviewed.

**F6 on Windows** requires an updated [desktop client](desktop.zh.md#断网随手记). Quick Note encrypts drafts locally and syncs pending notes and incident reviews after reconnection. Review uncertain submissions and empty the queue before switching instances or downgrading. Server backups exclude local drafts.

Use the [Windows installer and upgrade checklist](desktop.zh.md#windows-打包与升级验收) in a separate test account. Verify that pending drafts survive an in-place upgrade and sync once after reconnection.

When upgrading from a schema older than PostgreSQL migration 0003 or SQLite v13, the incident migration uses the highest existing heartbeat ID as the starting cursor. Verify [incident history and backup](backup-restore.md) before switching. Rolling back to a previous snapshot drops later incidents and notes.

## Agent schema

Upgrading a 0004 or SQLite v14 database to this checkout applies PG17 0005 or SQLite v15. Existing notes start at version 1. Pause clients before rollback and follow the [restore checklist](backup-restore.md#agent-restore) for revocations and receipts.
