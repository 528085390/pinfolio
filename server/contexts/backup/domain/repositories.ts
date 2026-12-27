import type { Manifest, RemoteConfig, RemoteRow } from './core.js'

export type DestState = { ok: boolean; at: string; detail?: string; error?: string; count?: number }
export type RunReport = { local?: DestState; remote?: DestState }
export type LocalBackup = { name: string; size: number; mtime: string }

export type BuiltPackageFile = {
  name: string
  tmpFile: string
  size: number
  sha256: string
  manifest: Manifest
  cleanup(): void
}

export type BackupStatus = {
  local: { enabled: boolean; count: number; state: DestState | null }
  remote: { enabled: boolean; state: DestState | null; config: (Omit<RemoteConfig, 'password'> & { hasPassword: boolean }) | null }
}

export interface BackupStateRepository {
  readState(key: string): DestState | null
  writeState(key: string, s: DestState): void
  getInstanceId(): string
}

export interface BackupLocalStoragePort {
  archiveHeartbeats(day: Date, opts?: { overwrite?: boolean }): string | null
  buildPackageFile(date: Date, instanceId: string): Promise<BuiltPackageFile>
  publishLocal(pkg: Pick<BuiltPackageFile, 'name' | 'tmpFile' | 'size' | 'manifest'>): { file: string; size: number }
  pruneLocal(keep?: number, current?: string): string[]
  listLocal(): LocalBackup[]
  readManifestAsync(name: string): Promise<Manifest | null>
  backupPath(name: string): string | null
  exists(filePath: string): boolean
  readFileBytes(filePath: string): Buffer
  writeDownloadedBackup(targetPath: string, data: Buffer): void
  deleteLocal(name: string): boolean
  keepCount(): number
}

export interface BackupRemoteStoragePort {
  loadConfig(): RemoteConfig | null
  saveConfig(input: Partial<RemoteConfig>): RemoteConfig
  clearConfig(): void
  testConnection(cfg: RemoteConfig): Promise<{ ok: true; version: string }>
  upload(
    cfg: RemoteConfig,
    row: { id: string; instanceId: string; filename: string; createdAt: string; sha256: string; data: Buffer },
  ): Promise<void>
  listRows(cfg: RemoteConfig, instanceId?: string): Promise<RemoteRow[]>
  fetchRow(cfg: RemoteConfig, id: string): Promise<{ filename: string; data: Buffer } | null>
  deleteRow(cfg: RemoteConfig, id: string): Promise<void>
  pruneRows(cfg: RemoteConfig, keep?: number, instanceId?: string): Promise<number>
}
