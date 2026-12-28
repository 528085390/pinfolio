# Upgrading

English overview · [Canonical guide in Chinese](upgrade.zh.md) · [Documentation index](README.md)

## Upgrading to 0.6.6

**Back up before upgrading.** Check the retention rules below, pause writes and [back up](backup-restore.md) the database, configuration and attachments. Keep the encryption key and previous image. In an isolated environment, block outbound deliveries and Agent access, verify recovery with the previous version and rehearse the upgrade on that copy.

Upgrading from 0.6.5 or 0.6.4 to `pinfolio:0.6.6-ssh` applies PostgreSQL 17 [`0005_agent_access`](../server/db/pg/migrations/0005_agent_access.sql) or [SQLite v15](../server/schema/agent-access.ts) at startup. Both add `agent_tokens`, `agent_audit` and `notes.version`. Existing notes start at version 1 and updates increment it automatically. Upgrades from 0.6.3 first apply [PG17 0004](../server/db/pg/migrations/0004_notifications.sql) or SQLite v14 for queued notifications without replaying past incidents.

**Before the first backup**, review [local retention](backup-restore.md) and copy any archives and manifests you need to keep to another directory. A successful local SQLite backup or PostgreSQL CLI backup now removes excess older archives of both default formats in the same directory. Set `BACKUP_KEEP` to a positive integer. The new archive counts toward the limit. PostgreSQL backups from the UI or in-process scheduler skip cleanup, but the next CLI run counts their default archives.

After switching, follow the [host checklist](deploy.md#daily-host-checks) to confirm container names and backup paths, then run `bash tools/os-healthcheck.sh --json` on the Linux Docker host for a read-only report. Backup age alone cannot verify recovery.

Review the [outbound checklist](upgrade.zh.md#升级前核对出站目标) and [probe settings](deploy.md#probe-destinations) before switching. SSRF checks block private probes, proxies, HTTP metrics and Webhooks by default. Set `PINFOLIO_PROBE_ALLOWLIST` in the application environment for required exceptions. Bind private Docker names to every resolved address and use final URLs.

Roll back code and corresponding data together. See the [migration list](upgrade.zh.md#数据库演进).

Run the [restore drill](backup-restore.md#pg17-restore-drill) on the first new PG17 logical backup using matching source. Verify all 37 application tables and 19 sequences. Preserve the highest IDs ever used for notes and attachments. Before rollback, stop delivery and preserve the queue. Isolate outbound traffic until restored deliveries have been reviewed.

**Windows desktop**. Electron remains the official release and update channel. The [Rust preview](desktop.zh.md#rust-桌面预览) installs alongside it with separate sessions and draft queues. Resolve uncertain submissions, sync all pending drafts and exit the original client before switching to avoid hotkey conflicts. Keep cookies and queues separate. Server backups exclude [offline drafts](desktop.zh.md#断网随手记).

Use the [Windows installer and upgrade checklist](desktop.zh.md#windows-打包与升级验收) in a separate test account. Verify that pending drafts survive an in-place upgrade and sync once after reconnection.

When upgrading from a schema older than PostgreSQL migration 0003 or SQLite v13, the incident migration uses the highest existing heartbeat ID as the starting cursor. Verify [incident history and backup](backup-restore.md) before switching. Rolling back to a previous snapshot drops later incidents and notes.

## Agent schema

Follow the [Agent guide](agent.md) ([Chinese](agent.zh.md)) to issue a separate expiring token per client. Omitting `scopes` grants only `notes:read`. Omitting `noteIds` grants no existing notes. Writes need both read and write scopes. Downloads require a currently linked, authorized note. Restricted tokens cannot access mail, credentials, backups, deletion or administration. Keep full-access script tokens away from Agents.

Before rollback, pause clients and save the revocation list and receipts. Restoring a snapshot can reactivate revoked tokens and lose later writes and receipts. Follow the [restore checklist](backup-restore.md#agent-restore) to reconcile grants and writes before reopening access or resuming retries.

## Task upgrade and restore

PG17 0007 and SQLite v17 add tasks, task_dependencies and task_activities. Restore tasks before edges and activities. Preserve both sequence high-water marks and compare receipts, references and token grants. A 0006 or v16 backup starts with empty tasks and unchanged grants. A 0007 snapshot must include all three tables and both sequences. SQLite verifies its full database copy on startup. Pause writes and preserve receipts before rollback.
