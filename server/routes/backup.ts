import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import { db } from '../db.js'
import { BackupUseCases } from '../contexts/backup/application/backup-use-cases.js'
import { LocalBackupStorageAdapter } from '../contexts/backup/infrastructure/local-storage.js'
import { RemoteBackupStorageAdapter } from '../contexts/backup/infrastructure/remote-storage.js'
import { SqliteBackupStateRepository } from '../contexts/backup/infrastructure/sqlite-backup-state-repo.js'
import { createBackupRouteFromUseCases } from '../contexts/backup/interfaces/http/backup-route.js'

const useCases = new BackupUseCases({
  state: new SqliteBackupStateRepository(db),
  local: new LocalBackupStorageAdapter(db),
  remote: new RemoteBackupStorageAdapter(db),
})

export const backupRoute = createBackupRouteFromUseCases(useCases, {
  createStream: (filePath) => createReadStream(filePath),
  fileName: (filePath) => basename(filePath),
})
