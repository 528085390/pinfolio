import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { encryptText, isEncrypted } from './crypto.js'

// 懒迁移：把已经躺在明文里的凭据就地加密。幂等——跑多少次结果都一样，
// 已经带 enc:v1: 的直接跳过，不会二次加密。
//
// 覆盖五处（spec 03 + B7）：
//   mail_accounts.password         库里明文列
//   data/kuma-pass.txt             Kuma 口令（同时写一份进 settings.kuma_pass）
//   data/metrics.json 的 base      含采集 token 的地址
//   monitors.ssh_*                 SSH 密码 / 私钥 / 口令短语
//   settings.monitorOutboundProxy  出站代理 JSON 中的 password

export type SecretMigration = { mail: number; kuma: number; metrics: number; monitors: number; outbound: number }

function hasTable(db: DatabaseSync, table: string): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table)
    return !!row
  } catch {
    return false
  }
}

function hasSettings(db: DatabaseSync): boolean {
  return hasTable(db, 'settings')
}

/** 邮箱密码：非空且没加密的逐条加密，返回改了几条。 */
export function migrateMailPasswords(db: DatabaseSync, key: Buffer): number {
  if (!hasTable(db, 'mail_accounts')) return 0
  const rows = db.prepare("SELECT id, password FROM mail_accounts WHERE password IS NOT NULL AND password <> ''").all() as any[]
  const upd = db.prepare('UPDATE mail_accounts SET password = ? WHERE id = ?')
  let n = 0
  for (const row of rows) {
    if (isEncrypted(row.password)) continue
    upd.run(encryptText(String(row.password), key), row.id)
    n++
  }
  return n
}

/** 原生监控 SSH 凭据：ssh_password / ssh_private_key / ssh_passphrase 非空且未加密的就地加密。 */
export function migrateMonitorSecrets(db: DatabaseSync, key: Buffer): number {
  if (!hasTable(db, 'monitors')) return 0
  const rows = db
    .prepare(
      "SELECT id, ssh_password, ssh_private_key, ssh_passphrase FROM monitors " +
        "WHERE (ssh_password IS NOT NULL AND ssh_password <> '') " +
        "OR (ssh_private_key IS NOT NULL AND ssh_private_key <> '') " +
        "OR (ssh_passphrase IS NOT NULL AND ssh_passphrase <> '')",
    )
    .all() as any[]
  const upd = db.prepare('UPDATE monitors SET ssh_password = ?, ssh_private_key = ?, ssh_passphrase = ? WHERE id = ?')
  let n = 0
  for (const row of rows) {
    let changed = false
    const encField = (val: unknown): string | null => {
      if (val === null || val === undefined || val === '') return (val ?? null) as string | null
      const s = String(val)
      if (isEncrypted(s)) return s
      changed = true
      return encryptText(s, key)
    }
    const pwd = encField(row.ssh_password)
    const pkey = encField(row.ssh_private_key)
    const pass = encField(row.ssh_passphrase)
    if (changed) {
      upd.run(pwd, pkey, pass, row.id)
      n++
    }
  }
  return n
}

/** 出站代理密码：settings.monitorOutboundProxy 的 JSON password 字段就地加密。 */
export function migrateOutboundSecret(db: DatabaseSync, key: Buffer): number {
  if (!hasSettings(db)) return 0
  const row = db.prepare("SELECT value FROM settings WHERE key = 'monitorOutboundProxy'").get() as { value?: string } | undefined
  if (!row?.value) return 0
  let parsed: any
  try {
    parsed = JSON.parse(row.value)
  } catch {
    return 0
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0
  if (typeof parsed.password !== 'string' || !parsed.password || isEncrypted(parsed.password)) return 0
  parsed.password = encryptText(parsed.password, key)
  db.prepare("UPDATE settings SET value = ? WHERE key = 'monitorOutboundProxy'").run(JSON.stringify(parsed))
  return 1
}

/** Kuma 口令：文件内容换成密文，并尽量同步进 settings.kuma_pass。 */
export function migrateKumaPass(db: DatabaseSync, key: Buffer, dataDir: string): number {
  const file = join(dataDir, 'kuma-pass.txt')
  if (!existsSync(file)) return 0
  const raw = readFileSync(file, 'utf8').trim()
  if (!raw) return 0
  const enc = isEncrypted(raw) ? raw : encryptText(raw, key)
  if (enc !== raw) writeFileSync(file, enc + '\n', 'utf8')
  if (hasSettings(db)) {
    const existing = db.prepare("SELECT value FROM settings WHERE key = 'kuma_pass'").get() as any
    if (!existing) {
      db.prepare("INSERT INTO settings (key, value) VALUES ('kuma_pass', ?)").run(enc)
    }
  }
  return enc === raw ? 0 : 1
}

/** metrics.json 的 base：只换 base，hosts 与其它未知键原样保留（先写临时文件再 rename）。 */
export function migrateMetricsBase(key: Buffer, dataDir: string): number {
  const file = join(dataDir, 'metrics.json')
  if (!existsSync(file)) return 0
  let json: any
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return 0
  }
  const base = typeof json?.base === 'string' ? json.base.trim() : ''
  if (!base || isEncrypted(base)) return 0
  json.base = encryptText(base, key)
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(json, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
  return 1
}

/** 一次性跑完五处（DB 写入用 BEGIN IMMEDIATE/COMMIT 保证原子性），返回各自改了几条。 */
export function migrateSecrets(db: DatabaseSync, key: Buffer, dataDir: string): SecretMigration {
  db.exec('BEGIN IMMEDIATE')
  let mail = 0
  let monitors = 0
  let outbound = 0
  try {
    mail = migrateMailPasswords(db, key)
    monitors = migrateMonitorSecrets(db, key)
    outbound = migrateOutboundSecret(db, key)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  }
  // 文件级迁移放在事务外（避免文件系统报错导致 DB 回滚）
  return {
    mail,
    kuma: migrateKumaPass(db, key, dataDir),
    metrics: migrateMetricsBase(key, dataDir),
    monitors,
    outbound,
  }
}
