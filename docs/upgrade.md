# Upgrading

English overview · [Canonical guide in Chinese](upgrade.zh.md) · [Documentation index](README.md)

Review the [outbound checklist](upgrade.zh.md#升级前核对出站目标) and [probe settings](deploy.md#probe-destinations) before switching. Bind private Docker names to their actual addresses and use final URLs.

Preserve the old release and a verified [backup](backup-restore.md). Test the target version on a separate copy. Roll back code and corresponding data together. See the [migration list](upgrade.zh.md#数据库演进).

The 0.6.2 and 0.6.3 SSH images both require PostgreSQL migration 0003 or SQLite v13. Upgrading from 0.6.2 to 0.6.3 requires no additional migration.

When upgrading from an earlier schema, the incident migration uses the highest existing heartbeat ID as the starting cursor. Verify [incident history and backup](backup-restore.md) before switching. Rolling back to a previous snapshot drops later incidents and notes.

Notification channels require PostgreSQL migration 0004 or SQLite v14. Existing incidents are not replayed. Stop delivery and preserve the key and queue before rollback.
