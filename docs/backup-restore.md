# Backup and restore

English overview · [Canonical guide in Chinese](backup-restore.zh.md) · [Documentation index](README.md)

For SQLite and PostgreSQL, the UI, scheduler and CLI apply `BACKUP_KEEP` after successful local publication. PostgreSQL waits for both archive and sidecar. Both default formats count in the same directory. The new archive takes one slot. Older archives expire by filename timestamp together with their manifest files. Use separate directories for independent retention. See [local retention](backup-restore.zh.md#本机归档保留) for naming, exclusions and configuration.

The page shows the latest recorded local outcome separately from the last successful archive. Check the directory for current availability. Open a manifest to copy commands for the listed snapshot type, adjust the path and verify recovery independently. The scheduler uses the server process time zone and `BACKUP_HOUR`. Setting `BACKUP=0` disables scheduling and local writes, including PostgreSQL CLI backups. Only SQLite primaries support remote database copies.

Fractional counts round down. PostgreSQL falls back to 14 for zero, empty or nonnumeric input and clamps negative values and positive fractions below one to one. SQLite skips local cleanup when the rounded value is below one or invalid. A failed deletion leaves its manifest in place and cleanup continues. Cleanup or counting errors produce warnings and leave the published backup successful.

The local count (`local.count`) includes all regular `.tar.gz` files in the directory except dot-prefixed names. Custom names count toward the display total even when excluded from cleanup. Directories and symbolic links are excluded.

## SQLite recovery

Use a trusted copy and check its independent digest. With Node 24 and the [CLI](../tools/restore.ts) that supports `--data-dir`, adjust the archive path and run from the project root.

```sh
pnpm restore -- --backup data/backups/pinfolio-20261226-0300.tar.gz --target data-restored --data-dir
```

- **Verified extraction** alone keeps archive paths. Omitting `--data-dir` selects this staging mode. Never start from staging. Rerun against the original archive with a fresh target.
- **Runnable SQLite directory** places the verified contents of `data/` next to `pinboard.db`. Legacy root files are accepted. Both modes require a separate new or empty directory outside the active data root. Missing or duplicate members, unsafe paths and size or SHA-256 mismatches fail before publication. Data mode also rejects mapping conflicts, missing local attachments and mismatched encryption keys. Exit codes are 0 for success, 1 for restore failures and 2 for usage, active-directory protection or unexpected errors.
- **Runtime verification** requires a separate isolated start. Clear `DATABASE_URL`, password overrides and stale `SERVICES_FILE`, then set `PINBOARD_DATA` to the absolute target. Sign in with the original password and check note counts, links, attachment bytes, services, servers, deployments and encrypted settings before switching over.

Supply the original `PINBOARD_SECRET` at restore and startup if it was external. Check warnings for missing ledgers and unverified keys. The CLI ignores the source ledger path and never automatically writes to the environment's `SERVICES_FILE`. To export an extra copy, pass `--services-file` with a new file outside both roots and configure that path at startup. Review root configuration paths and restore external objects separately. See the [recovery procedure](backup-restore.zh.md#恢复).

## PostgreSQL backups

For **PostgreSQL 17** (`0.6.0` / R4-A), logical snapshots (`pg-snapshot.json`) are exported inside a single `REPEATABLE READ READ ONLY` transaction without requiring external `pg_dump` binaries, packaged with compatible `data/services.json` and `data/metrics.json` ledgers, local `uploads/`, and `.manifest.json` SHA-256 verification. Production WAL archiving (`archive_timeout = 900` for RPO ≤ 15 min) and PITR recovery templates live under `deploy/pg17/`.

Incident history and per-monitor cursors are included in SQLite backups and PostgreSQL logical snapshots. Archives declaring 0003 must contain both tables before restore may truncate any target data. Legacy snapshots start at the highest restored heartbeat ID per monitor. Check note links and open incidents after restore.

Archives declaring 0004 require both channel and delivery tables. Restore incidents before channels, then deliveries. Keep the original encryption key and isolate outbound traffic until queued deliveries have been reviewed. See [restore precautions](backup-restore.zh.md#通知渠道恢复).

## PG17 restore drill

Run the [drill](../tools/restore-drill.ts) locally from a matching source checkout with Node 24 and frozen dependencies. Use a trusted read-only copy of a completed production archive and compare its SHA-256 with an independent record. Keep production credentials, connection settings and data volumes off the drill host.

Run the drill as a **non-root user** with a private, writable temporary directory. On an ARM64 Linux drill host running Debian 13, install the [PostgreSQL 17 server package](https://packages.debian.org/trixie/postgresql-17). If your distribution lacks version 17, follow the [PostgreSQL APT instructions for Debian](https://www.postgresql.org/download/linux/debian/) first. Package installation may create a system cluster. The drill creates its own cluster and needs no access to that service.

```sh
# One-time installation on a separate drill host
sudo apt-get update
sudo apt-get install postgresql-17

# From the checkout, as an ordinary user
export PG_BIN_DIR=/usr/lib/postgresql/17/bin
"$PG_BIN_DIR/postgres" --version
node --import tsx tools/restore-drill.ts --backup /readonly/sample.tar.gz --dry-run
node --import tsx tools/restore-drill.ts --backup /readonly/sample.tar.gz
```

Both modes accept project-generated PG archives with `manifest.json` first (up to 16 MiB). The reader limits decompression to the declared member sizes plus tar headers, padding and end blocks, with a 1 GiB ceiling on the uncompressed tar. It rejects links and trailing data. Allow additional memory for the parsed snapshot and database readback.

Preflight checks the embedded manifest, snapshot tables and migration checksums without starting PostgreSQL. Both modes report `archiveSha256` for the exact bytes read. Compare it with the independently recorded hash. The full run creates and removes a password-protected, loopback-only PG17 cluster. Require exit code `0` and `restored: true` in the JSON report for a successful restore. Version **0.11.0–0.12.0** (no new migrations in 0.11.1 or 0.12.0) requires migrations 0001–0017 (`0011_relations` through `0017_note_scope`) with matching checksums; **0.12.1–0.16.4** (no new migrations in 0.13.0, 0.13.1, 0.14.0, 0.15.0, 0.15.1, 0.16.0, 0.16.1, 0.16.2, 0.16.3 or 0.16.4) requires 0001–0018 (`0018_db_perf_indexes`, index and PG17 table-level `autovacuum` tuning only; table/sequence/high-water counts stay **64 / 40 / 28**). Because `restore-drill` strictly checks the exact migration list and checksums, `0017` archives fail with `migration-mismatch` when drilled by `0.12.1–0.16.4` (`0018`) code (both `--dry-run` and full run); drill `0017` archives with matching `0.12.0` source. `restorePgBackup` still accepts `0017` snapshots into a `0018`-migrated target. Historical **0.10.1–0.10.3** require 0001–0016 (`0016_inbox_upload_intents`, no new migrations in 0.10.2 / 0.10.3). Historical 0.10.0 drills use 0001–0015 (63 tables, 39 sequences, 27 high-water tables); historical 0.9.0 drills accept logical backups from 0.7.0–0.9.0 with matching migrations 0001–0010 and SQL checksums (52 tables, 31 sequences, 17 high-water tables). Intermediate baselines keep 0011 at 54/32/20, 0012 at 56/34/22, and 0013–0014 at 61/38/26. If an older drill failed with `restore-failed` due to an `event_publish_state` seed conflict, rerun it with matching 0.7.1–0.9.0 code on the same archive. Use matching source for older archives. On **0.12.1–0.16.4** (`0001–0018` / SQLite `v28`), **0.11.0–0.12.0** (`0001–0017` / SQLite `v27`, adding only `notes.scope` and its index) and **0.10.1–0.10.3** (`0001–0016` / SQLite `v26`), the drill checks row counts and hashes for all **64 application tables** and verifies **40 identity sequences** and **28 high-water tables**. For the tables in [`PG_HIGH_WATER_IDENTITY_TABLES`](../server/db/pg/verify-migration.ts), it checks the greater of the highest remaining ID and the last ID used in the source, even if the last row was deleted. Exit `1` indicates a failed check, execution or cleanup. Exit `2` indicates invalid arguments or an external target. See the [operator guide](backup-restore.zh.md#pg17-恢复演练) for resource needs, cleanup and limits. Verify key access, external objects and PITR separately.

Before reconnecting a restored 0.7.0, 0.7.1, 0.8.0, 0.9.0, 0.10.0, 0.10.1, 0.10.2, 0.10.3, 0.11.0, 0.11.1, 0.12.0, 0.12.1, 0.13.0, 0.13.1, 0.14.0, 0.15.0, 0.15.1, 0.16.0, 0.16.1, 0.16.2, 0.16.3 or 0.16.4 instance, review project links, manual relations, saved views, automation rules, queue attempts/receipts, Agent grants and proposals. Check event publication state, subscription checkpoints, host alert rules and webhook queues. Compare pending and in-flight deliveries with receiver logs to avoid duplicates. Verify access to the original encryption key separately.

## Agent restore

SQLite v15 and PG17 migration 0005 include agent_tokens, agent_audit and notes.version. Archives declaring 0005 must supply both tables, note versions and sequence metadata for notes and attachments before any target clearing. Restore identities before audit receipts, recalibrate both sequences and preserve note versions. Older sources start with empty Agent tables and version 1. SQLite v16 and PG17 migration 0006 add inbox_items and owner receipts. Preserve the inbox sequence high-water mark. Upgrading old backups grants no inbox scopes. Keep backups private. Client plaintext credentials are outside the server archive.

Restore in isolation. A snapshot can revive later revocations and lose subsequent writes and receipts. Review grants and last use, revoke or rotate credentials, then reconcile writes before resuming retries or exposing the service.

Never reuse deleted note or file IDs. For these two tables restore keeps the higher of the largest present ID and the source sequence's last used value. Verify grants, links, staged files and byte hashes. Restore external objects separately. A receipt alone cannot establish file availability.

## Task upgrade and restore

PG17 0007 and SQLite v17 add tasks, task_dependencies and task_activities. Restore tasks before edges and activities. Preserve both sequence high-water marks and compare receipts, references and token grants. A 0006 or v16 backup starts with empty tasks and unchanged grants. A 0007 snapshot must include all three tables and both sequences. SQLite verifies its full database copy on startup. Pause writes and preserve receipts before rollback.
