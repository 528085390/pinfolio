# Upgrading

English overview · [Canonical guide in Chinese](upgrade.zh.md) · [Documentation index](README.md)

Preserve the old release and a verified [backup](backup-restore.md). Test the target version on a separate copy. Roll back code and corresponding data together. See the [migration list](upgrade.zh.md#数据库演进).

The 0.6.2 and 0.6.3 SSH images both require PostgreSQL migration 0003 or SQLite v13. Upgrading from 0.6.2 to 0.6.3 requires no additional migration.

When upgrading from an earlier schema, the incident migration uses the highest existing heartbeat ID as the starting cursor. Verify [incident history and backup](backup-restore.md) before switching. Rolling back to a previous snapshot drops later incidents and notes.
