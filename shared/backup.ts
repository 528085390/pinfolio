export type BackupState = {
  ok: boolean
  at: string
  detail?: string
  error?: string
  count?: number
  archiveName?: string
  runKey?: string
}

export type LocalFile = { name: string; size: number; mtime: string }

export type BackupHistory = {
  state: BackupState | null
  lastSuccess: BackupState | null
  lastFailure: BackupState | null
}

export type BackupOverview = {
  backend: 'sqlite' | 'postgresql'
  capabilities: { remote: boolean }
  schedule: { enabled: boolean; hour: number; timeZone: string }
  retention: { keep: number | null; onLocalSuccess: boolean }
  local: BackupHistory & { enabled: boolean; count: number | null; listError: boolean; files: LocalFile[] }
}
