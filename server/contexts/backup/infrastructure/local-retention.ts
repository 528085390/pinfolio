import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pickExpired } from '../domain/core.js'

// PG CLI 也走这里，不能导入会初始化 SQLite 的 local-storage。
export function pruneBackupDir(dir: string, keep: number, current?: string): string[] {
  if (!existsSync(dir)) return []
  const files = new Set(readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name))
  const removed: string[] = []
  for (const name of pickExpired([...files], keep, current)) {
    const file = join(dir, name)
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
    unlinkSync(file)
    removed.push(name)
    // 仅在主包删除成功后清理对应的普通文件，不跟随链接或单独扫描孤立清单。
    if (!files.has(name + '.manifest.json')) continue
    const sidecar = file + '.manifest.json'
    try {
      if (lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) unlinkSync(sidecar)
    } catch { /* 清单清理失败不影响主包 */ }
  }
  return removed
}
