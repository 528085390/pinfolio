import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export const PREMIGRATE_RE = /^pre-migrate-v\d+-\d{14}\.db$/

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

export function snapshotBeforeMigrate(db: DatabaseSync, dataDir: string, fromVersion: number, keep = 5, now = new Date()): string | null {
  if (fromVersion <= 0) return null
  const dir = join(dataDir, 'backups')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'pre-migrate-v' + fromVersion + '-' + stamp(now) + '.db')
  if (existsSync(file)) return file
  db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'")
  prunePremigrate(dir, keep)
  return file
}

export function prunePremigrate(dir: string, keep = 5): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((n) => PREMIGRATE_RE.test(n))
  } catch {
    return []
  }
  const sorted = names
    .map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t)
  const dead = sorted.slice(Math.max(0, keep)).map((x) => x.n)
  for (const n of dead) {
    try { rmSync(join(dir, n), { force: true }) } catch { /* ignore */ }
  }
  return dead
}
