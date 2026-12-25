import type { DatabaseSync } from 'node:sqlite'
import { instanceId } from '../../../tunnel-core.js'
import type { BackupStateRepository, DestState } from '../domain/repositories.js'

export class SqliteBackupStateRepository implements BackupStateRepository {
  constructor(private readonly db: DatabaseSync) {}

  readState(key: string): DestState | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    if (!row?.value) return null
    try { return JSON.parse(row.value) as DestState } catch { return null }
  }

  writeState(key: string, s: DestState): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(s))
  }

  getInstanceId(): string {
    return instanceId(this.db)
  }
}
