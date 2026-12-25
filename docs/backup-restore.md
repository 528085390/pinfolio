# Backup and restore

English overview · [Canonical guide in Chinese](backup-restore.zh.md) · [Documentation index](README.md)

Standard archives now include a valid service ledger (`data/services.json`) when present; inspect the manifest before restoring into a clean directory, keep the matching key and object store separately, and check older archives for missing ledger warnings. Follow the [recovery procedure](backup-restore.zh.md#恢复) and verify the restored data before switching instances.
