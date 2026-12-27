import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pickExpired } from '../domain/core.js'
import type { LocalBackup } from '../domain/repositories.js'

// 页面统计目录里的归档文件，清理时才限定应用默认命名。
export function listBackupDir(dir: string): LocalBackup[] {
  if (!existsSync(dir)) return []
  const files: LocalBackup[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry
    if (!entry.isFile() || !name.endsWith('.tar.gz') || name.startsWith('.')) continue
    const st = lstatSync(join(dir, name), { throwIfNoEntry: false })
    if (st?.isFile()) files.push({ name, size: st.size, mtime: st.mtime.toISOString() })
  }
  return files.sort((a, b) => a.name < b.name ? 1 : -1)
}

// PG CLI 也走这里，不能导入会初始化 SQLite 的 local-storage。
export function pruneBackupDir(dir: string, keep: number, current?: string): string[] {
  if (!existsSync(dir)) return []
  const files = new Set(readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name))
  const removed: string[] = []
  for (const name of pickExpired([...files], keep, current)) {
    const file = join(dir, name)
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
      unlinkSync(file)
    } catch {
      console.warn('[backup] Could not remove expired archive')
      continue
    }
    removed.push(name)
    // 仅在主包删除成功后清理对应的普通文件，不跟随链接或单独扫描孤立清单。
    if (!files.has(name + '.manifest.json')) continue
    const sidecar = file + '.manifest.json'
    try {
      if (lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) unlinkSync(sidecar)
    } catch { console.warn('[backup] Could not remove expired manifest') }
  }
  return removed
}
