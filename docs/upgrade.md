# Upgrading

English overview · [Canonical guide in Chinese](upgrade.zh.md) · [Documentation index](README.md)

## Upgrading to 0.16.4

**Back up before upgrading.** Check the retention rules below, pause writes and [back up](backup-restore.md) the database, configuration and attachments. Keep the encryption key and previous image. In an isolated environment, block outbound deliveries and Agent access, verify recovery with code matching the backup’s migrations and rehearse the upgrade on that copy.

**From 0.16.3**, upgrading to `pinfolio:0.16.4-ssh` requires **no new migrations** (PG17 stays at `0018_db_perf_indexes`, 0001–0018, 18 migrations total; SQLite stays at `v28`). Verify **64 application tables, 40 `IDENTITY` sequences and 28 high-water identity tables** (unchanged from 0.11.0–0.16.3 and 0.10.1–0.10.3; historical 0.10.0 archives remain 63/39/27; 0.9.0 archives remain 52/31/17). Project workspace and collaboration now share Agent execution stages (#58), global search ranks exact resource IDs first with kind labels (#57), Events separates historical queue failures from current recovery with later-attempt navigation (#59), and Settings Data export follows the actual SQLite/PG17 storage engine without leaking connection details (#60). See [CHANGELOG](../CHANGELOG.md).

**From 0.16.2, 0.16.1, 0.16.0, 0.15.1, 0.15.0, 0.14.0, 0.13.1, 0.13.0 or 0.12.1**, upgrading to 0.16.4 also requires **no new migrations** (0.13.0 added the optional dispatcher plugin, 0.13.1 patched its slow proxy request timeout, 0.14.0 added external Agent execution tracing and title/history/privacy enhancements, 0.15.0 added the optional Bot Channel plugin MVP, 0.15.1 fixed its manifest text lengths for Kettu 0.2.1, 0.16.0 delivered Issues #50–#53, 0.16.1 delivered Issue #54, 0.16.2 fixed Issues #55 and #56, and 0.16.3 delivered #635).

**From 0.12.0**, upgrading to 0.16.4 applies PG17 `0018_db_perf_indexes` (0001–0018, 18 migrations total) or SQLite `v28` (drops redundant `idx_host_metrics_host_ts`, adds 5 query/partial indexes, and sets PG17 table-level `autovacuum` parameters on `host_metrics`, `background_jobs`, and `incident_cursor`, alongside the 0.12.1 hot-query and queue hot-path optimizations).

**From 0.11.1 or 0.11.0**, upgrading to 0.16.4 applies PG17 `0018_db_perf_indexes` or SQLite `v28` on top of `0017_note_scope` / `v27`.

**From 0.10.3, 0.10.2 or 0.10.1**, upgrading to 0.16.4 applies PG17 `0017–0018` or SQLite `v27–v28` (from the `0016_inbox_upload_intents` / `v26` baseline; Issue #39 adds only the `notes.scope` column and `idx_notes_scope_archived` index). Security defaults from 0.11.0 remain strict: `notes.scope` does not grant or revoke Agent access, Web token issuance requires explicit selection (no implicit project-membership grant), and event subscription `reset` requires an explicit `startMode`.

**From 0.10.0**, startup applies PG17 `0016–0018` (`0016_inbox_upload_intents`, `0017_note_scope`, and `0018_db_perf_indexes`) or SQLite `v26–v28`.

**From 0.9.0, 0.8.0, 0.7.1 or 0.7.0**, startup applies PG17 `0011–0018` (`0011_relations` through `0018_db_perf_indexes`) or SQLite `v21–v28` after confirming the earlier baseline. Version 0.7.1 fixed a conflict with the `event_publish_state` seed during PG17 restore drills. Use the 0.12.1, 0.13.0, 0.13.1, 0.14.0, 0.15.0, 0.15.1, 0.16.0, 0.16.1, 0.16.2, 0.16.3 or 0.16.4 drill for `0018` backups (0001–0018); because `restore-drill` enforces an exact migration list and checksum match, drill `0017` archives from 0.11.0–0.12.0 with matching 0.12.0 source (`0018` code reports `migration-mismatch`), and use matching release source for older archives. `restorePgBackup` still accepts `0017` snapshots into a `0018`-migrated target. Production restores that truncate the target are unchanged.

**SQLite recovery**. Use the [recovery CLI with `--data-dir`](backup-restore.md#sqlite-recovery) to restore the database, local attachments, keys and service ledger together in a separate empty directory. Default extraction only stages files. Never use staging as `PINBOARD_DATA`. Point `PINBOARD_DATA` to the restored directory only when starting the isolated instance. Sign in and verify notes, attachments and the ledger before switching over.

**From 0.6.6 or earlier**, this release applies PG17 `0006–0018` or SQLite `v16–v28` at startup after any earlier pending migrations. Existing Agent tokens gain no new scopes. Check task, project, relation and queue access before issuing grants. Event webhooks and automation rules are off by default. Check destinations and signing keys before enabling webhooks. Only enabled host alert rules can trigger alerts.

After startup, check `schemaVersion` at `/api/system/status` against the table below. Run the [restore drill](backup-restore.md#pg17-restore-drill) on the first new PG17 logical backup. Verify 64 application tables and 40 sequences, including the ID high-water marks for 28 identity tables. Before rollback, pause writes and deliveries and preserve queues, subscription cursors and receipts. To roll back from 0.16.4 to 0.16.3, restore the 0.16.3 SSH image (pinfolio:0.16.3-ssh) together with the matching pre-upgrade backup. To roll back from 0.16.3 to 0.16.2, restore the 0.16.2 SSH image (pinfolio:0.16.2-ssh) together with the matching pre-upgrade backup. To roll back from 0.16.2 to 0.16.1, restore the 0.16.1 SSH image (pinfolio:0.16.1-ssh) together with the matching pre-upgrade backup. To roll back from 0.16.1 to 0.16.0, restore the 0.16.0 SSH image (pinfolio:0.16.0-ssh) together with the matching pre-upgrade backup. To roll back from 0.16.0 to 0.15.1, restore the 0.15.1 SSH image (pinfolio:0.15.1-ssh) together with the matching pre-upgrade backup. To roll back from 0.15.1 to 0.15.0, restore the 0.15.0 SSH image (pinfolio:0.15.0-ssh) together with the matching pre-upgrade backup. To roll back from 0.15.0 to 0.14.0, restore the 0.14.0 SSH image (pinfolio:0.14.0-ssh) together with the matching pre-upgrade backup. To roll back from 0.14.0 to 0.13.1, restore the 0.13.1 SSH image (pinfolio:0.13.1-ssh) together with the matching pre-upgrade backup. To roll back from 0.13.1 to 0.13.0, restore the 0.13.0 SSH image (pinfolio:0.13.0-ssh) together with the matching pre-upgrade backup. To roll back from 0.13.0–0.16.4 to 0.12.1, restore the 0.12.1 SSH image (pinfolio:0.12.1-ssh) together with the matching pre-upgrade backup. To roll back from 0.12.1–0.16.4 to 0.12.0, restore the 0.12.0 SSH image (pinfolio:0.12.0-ssh) together with the matching pre-upgrade backup (switching only the image is unsupported once migrated to `0018`/`v28`). To roll back to 0.11.1 or 0.11.0, restore the corresponding SSH image together with its matching pre-upgrade backup. To roll back to 0.10.3, restore the 0.10.3 SSH image together with the matching pre-upgrade backup (switching only the image is unsupported once migrated to `0017`/`v27`). Once migrated to `0016–0018`/`v26–v28`, rolling back to 0.10.0 requires restoring the 0.10.0 SSH image together with its matching pre-upgrade data.

## Schema requirements

Versions 0.6.2 and 0.6.3 require PG17 0003 or SQLite v13. Versions 0.6.4 and 0.6.5 require PG17 0004 or SQLite v14. Version 0.6.6 requires PG17 `0005_agent_access` or SQLite v15. Versions 0.7.0, 0.7.1, 0.8.0 and 0.9.0 require PG17 `0010_event_webhooks_sources` or SQLite v20 (52 application tables, 31 sequences, 17 high-water tables). Historical baselines keep `0011_relations` (v21) at 54/32/20, `0012_inbox_enrichment` (v22) at 56/34/22, and `0013–0014` (`v23–v24`) at 61/38/26. Version **0.10.0** requires PG17 `0015_queue_attempts` (0001–0015, 15 migrations) or SQLite `v25`: 63 application tables (adding `queue_attempts` and `queue_receipts`), 39 identity sequences and 27 high-water identity tables (adding `queue_attempts`). Version **0.10.1** and patches **0.10.2 / 0.10.3** (no new migrations) require PG17 `0016_inbox_upload_intents` (0001–0016, 16 migrations) or SQLite `v26` (Issue #32): **64 application tables, 40 identity sequences and 28 high-water tables** (adding `inbox_upload_intents`). Version **0.11.0** through **0.12.0** (no new migrations in 0.11.1 or 0.12.0) require PG17 `0017_note_scope` (0001–0017, 17 migrations) or SQLite `v27` (Issue #39: adds only the `notes.scope` column and index; counts remain **64 / 40 / 28**). Version **0.12.1–0.16.4** (no new migrations in 0.13.0, 0.13.1, 0.14.0, 0.15.0, 0.15.1, 0.16.0, 0.16.1, 0.16.2, 0.16.3 or 0.16.4) advances the migration endpoint to PG17 `0018_db_perf_indexes` (0001–0018, 18 migrations) or SQLite `v28` (drops redundant `idx_host_metrics_host_ts`, adds 5 query/partial indexes, and sets PG17 table-level `autovacuum` parameters on `host_metrics`, `background_jobs`, and `incident_cursor`; counts remain **64 / 40 / 28**). Because `restore-drill` requires an exact migration list and checksum match, drill `0017` archives with matching `0.12.0` source (under `0.12.1–0.16.4` / `0018` code they fail with `migration-mismatch`); `restorePgBackup` remains compatible with `0017` archives into a `0018`-migrated target.

| SQLite | PostgreSQL 17 | Changes |
| --- | --- | --- |
| [v16](../server/schema/inbox.ts) | [`0006_inbox`](../server/db/pg/migrations/0006_inbox.sql) | Inbox, deduplication and conversion receipts |
| [v17](../server/schema/tasks.ts) | [`0007_tasks`](../server/db/pg/migrations/0007_tasks.sql) | Tasks, dependencies and activity history |
| [v18](../server/schema/projects.ts) | [`0008_projects_collab`](../server/db/pg/migrations/0008_projects_collab.sql) | Project links, progress notes and Agent proposals |
| [v19](../server/schema/events.ts) | [`0009_events`](../server/db/pg/migrations/0009_events.sql) | Event log, handling status, subscriptions and independent cursors |
| [v20](../server/schema/event-webhooks.ts) | [`0010_event_webhooks_sources`](../server/db/pg/migrations/0010_event_webhooks_sources.sql) | Backup runs, asset deadline revisions, host alert rules and webhook deliveries |
| [v21](../server/schema/relations.ts) | [`0011_relations`](../server/db/pg/migrations/0011_relations.sql) | Owner links and receipts |
| [v22](../server/schema/inbox-enrichment.ts) | [`0012_inbox_enrichment`](../server/db/pg/migrations/0012_inbox_enrichment.sql) | Smart Inbox staging/committed attachments and suggestion jobs |
| [v23](../server/schema/automation-rules.ts) | [`0013_automation_rules`](../server/db/pg/migrations/0013_automation_rules.sql) | Constrained internal event automation rules, runs and actions |
| [v24](../server/schema/saved-views.ts) | [`0014_saved_views`](../server/db/pg/migrations/0014_saved_views.sql) | Saved personal views and Home “My Views” dashboard widgets |
| [v25](../server/schema/queue-attempts.ts) | [`0015_queue_attempts`](../server/db/pg/migrations/0015_queue_attempts.sql) | Durable Agent work queue (`queue_attempts`, `queue_receipts`, task queue settings) |
| [v26](../server/schema/inbox-upload-intents.ts) | [`0016_inbox_upload_intents`](../server/db/pg/migrations/0016_inbox_upload_intents.sql) | Inbox attachment upload intents (`inbox_upload_intents`, Issue #32) |
| [v27](../server/schema/note-scope.ts) | [`0017_note_scope`](../server/db/pg/migrations/0017_note_scope.sql) | Note project-doc display scope (`notes.scope` column and index, Issue #39; table/sequence/high-water counts unchanged) |
| [v28](../server/schema/db-perf-indexes.ts) | [`0018_db_perf_indexes`](../server/db/pg/migrations/0018_db_perf_indexes.sql) | 0.12.1 database performance indexes and PG17 table-level `autovacuum` parameters (drops redundant `idx_host_metrics_host_ts`, adds 5 query/partial indexes; counts remain **64 / 40 / 28**) |

## Earlier upgrades through 0.6.6

Upgrading from 0.6.5 or 0.6.4 to 0.6.6 applies PostgreSQL 17 [`0005_agent_access`](../server/db/pg/migrations/0005_agent_access.sql) or [SQLite v15](../server/schema/agent-access.ts) at startup. Both add `agent_tokens`, `agent_audit` and `notes.version`. Existing notes start at version 1 and updates increment it automatically. Upgrades from 0.6.3 first apply [PG17 0004](../server/db/pg/migrations/0004_notifications.sql) or SQLite v14 for queued notifications without replaying past incidents.

## Backup and deployment checks

**Before the first backup**, review [local retention](backup-restore.md) and copy any archives and manifests you need to keep to another directory. The UI, scheduler and CLI for both SQLite and PostgreSQL now remove excess older archives of both default formats after a successful local backup. Set `BACKUP_KEEP` to a positive integer. The new archive counts toward the limit. The PostgreSQL scheduler uses `BACKUP_HOUR` in server local time. Setting `BACKUP=0` disables PostgreSQL CLI backups too.

After switching, follow the [host checklist](deploy.md#daily-host-checks) to confirm container names and backup paths, then run `bash tools/os-healthcheck.sh --json` on the Linux Docker host for a read-only report. Backup age alone cannot verify recovery.

Review the [outbound checklist](upgrade.zh.md#升级前核对出站目标) and [probe settings](deploy.md#probe-destinations) before switching. SSRF checks block private probes, proxies, HTTP metrics and Webhooks by default. Set `PINFOLIO_PROBE_ALLOWLIST` in the application environment for required exceptions. Bind private Docker names to every resolved address and use final URLs.

Roll back code and corresponding data together. See the [migration list](upgrade.zh.md#数据库演进).

Use source matching the archive’s migration history for each restore drill. Keep outbound traffic blocked until you have reviewed restored deliveries.

**Windows desktop**. Electron remains the official release and update channel. The [Rust preview](desktop.zh.md#rust-桌面预览) installs alongside it with separate sessions and draft queues. Resolve uncertain submissions, sync all pending drafts and exit the original client before switching to avoid hotkey conflicts. Keep cookies and queues separate. Server backups exclude [offline drafts](desktop.zh.md#断网随手记).

Use the [Windows installer and upgrade checklist](desktop.zh.md#windows-打包与升级验收) in a separate test account. Verify that pending drafts survive an in-place upgrade and sync once after reconnection.

When upgrading from a schema older than PostgreSQL migration 0003 or SQLite v13, the incident migration uses the highest existing heartbeat ID as the starting cursor. Verify [incident history and backup](backup-restore.md) before switching. Rolling back to a previous snapshot drops later incidents and notes.

## Agent schema

Follow the [Agent guide](agent.md) ([Chinese](agent.zh.md)) to issue a separate expiring token per client. Omitting `scopes` grants only `notes:read`. Omitting `noteIds` grants no existing notes. Writes need both read and write scopes. Downloads require a currently linked, authorized note. Restricted tokens cannot access mail, credentials, backups, deletion or administration. Keep full-access script tokens away from Agents.

Before rollback, pause clients and save the revocation list and receipts. Restoring a snapshot can reactivate revoked tokens and lose later writes and receipts. Follow the [restore checklist](backup-restore.md#agent-restore) to reconcile grants and writes before reopening access or resuming retries.

## Task upgrade and restore

PG17 0007 and SQLite v17 add tasks, task_dependencies and task_activities. Restore tasks before edges and activities. Preserve both sequence high-water marks and compare receipts, references and token grants. A 0006 or v16 backup starts with empty tasks and unchanged grants. A 0007 snapshot must include all three tables and both sequences. SQLite verifies its full database copy on startup. Pause writes and preserve receipts before rollback.
