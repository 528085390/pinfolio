import type { DatabaseSync } from 'node:sqlite'
import { BackupUseCases, isBackupRunning } from '../contexts/backup/application/backup-use-cases.js'
import { localEnabled } from '../contexts/backup/domain/core.js'
import type { BackupStatus, DestState, RunReport } from '../contexts/backup/domain/repositories.js'
import { LocalBackupStorageAdapter } from '../contexts/backup/infrastructure/local-storage.js'
import { RemoteBackupStorageAdapter } from '../contexts/backup/infrastructure/remote-storage.js'
import { SqliteBackupStateRepository } from '../contexts/backup/infrastructure/sqlite-backup-state-repo.js'

export type { DestState, RunReport }
export type Status = BackupStatus
export { isBackupRunning, localEnabled }

function makeUseCases(db: DatabaseSync): BackupUseCases {
  return new BackupUseCases({
    state: new SqliteBackupStateRepository(db),
    local: new LocalBackupStorageAdapter(db),
    remote: new RemoteBackupStorageAdapter(db),
  })
}

export function runBackup(db: DatabaseSync, opts: { only?: 'local' | 'remote'; date?: Date } = {}): Promise<RunReport> {
  return makeUseCases(db).runBackup(opts)
}

export function backupStatus(db: DatabaseSync): Status {
  return makeUseCases(db).getStatus()
}
