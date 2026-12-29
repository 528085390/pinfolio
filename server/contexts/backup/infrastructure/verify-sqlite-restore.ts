import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { decryptText, deriveKey } from '../../../secrets/crypto.js'
import { verifyRelationSnapshot } from '../../../schema/relations.js'
import { parseServices } from '../../../services/parse.js'
import type { Manifest } from '../domain/core.js'

type Member = Manifest['members'][number] & { data: Buffer }

function parseConfig(text: string, name: string) {
  // JSON.parse 的原始报错可能带有凭据片段。
  try { return JSON.parse(text) } catch { throw new Error(name + ' 解析失败') }
}

export function verifyLedger(data: Buffer) {
  const raw = parseConfig(data.toString('utf8'), 'services.json')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('services.json 顶层必须是对象')
  const parsed = parseServices(raw)
  for (const field of ['servers', 'services', 'deploys'] as const) {
    if (field in raw && (!Array.isArray(raw[field]) || parsed[field].length !== raw[field].length)) {
      throw new Error('services.json 存在无法读回的记录或部署关系：' + field)
    }
  }
}

// 仅读取临时目录中的已校验快照。不要导入 db.ts 或调用会自动生成密钥的 loadKey。
export function verifySqliteRestore(dir: string, files: Map<string, Member>, warnings: string[]) {
  const env = process.env.PINBOARD_SECRET?.trim()
  const archived = files.get('secret.key')
  const fileKey = archived && deriveKey(archived.data.toString('utf8').trim())
  const key = env ? deriveKey(env) : fileKey
  if (fileKey && key && !fileKey.equals(key)) throw new Error('PINBOARD_SECRET 与归档 secret.key 不匹配')
  if (env && !fileKey) warnings.push('启动时须提供同一 PINBOARD_SECRET，工具不会把环境密钥写入目录。')

  let checked = 0
  const check = (value: unknown) => {
    if (typeof value !== 'string' || !value.startsWith('enc:')) return
    if (!key) throw new Error('快照含密文，缺少 secret.key 或原 PINBOARD_SECRET')
    decryptText(value, key)
    checked++
  }
  const metrics = files.get('metrics.json')
  if (metrics) check(parseConfig(metrics.data.toString('utf8'), 'metrics.json')?.base)
  check(files.get('kuma-pass.txt')?.data.toString('utf8').trim())

  const db = new DatabaseSync(join(dir, 'pinboard.db'), { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('pinboard.db 完整性检查失败')
    verifyRelationSnapshot(db)
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
    if (!tables.has('notes') || !tables.has('settings')) throw new Error('缺少 Pinfolio 便签或设置表')
    const columns = (table: string) => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r => r.name))

    if (tables.has('attachments')) {
      const cols = columns('attachments')
      const storage = cols.has('storage') ? 'storage' : "'local'"
      const digest = cols.has('sha256') ? 'sha256' : 'NULL'
      for (const row of db.prepare(`SELECT id, ext, bytes, ${digest} AS digest, ${storage} AS driver FROM attachments`).iterate()) {
        if (row.driver === 's3') continue
        const path = `uploads/${row.id}.${row.ext}`
        const file = files.get(path)
        if (row.driver !== 'local' || !file || file.size !== row.bytes || (row.digest && file.sha256 !== row.digest)) {
          throw new Error('本地附件缺失或与数据库不符：' + path)
        }
      }
    }

    // 兼容早于相应表或列的快照。只检查凭据字段，不把便签正文等用户输入当作密文。
    for (const [table, names] of Object.entries({
      mail_accounts: ['password', 'proxy'],
      monitors: ['ssh_password', 'ssh_private_key', 'ssh_passphrase'],
      notification_channels: ['target'],
      event_webhook_subscriptions: ['secret_enc', 'prev_secret_enc'],
    })) {
      if (!tables.has(table)) continue
      const cols = columns(table)
      const fields = names.filter(n => cols.has(n))
      if (!fields.length) continue
      for (const row of db.prepare(`SELECT ${fields.join(',')} FROM ${table}`).iterate()) {
        for (const field of fields) check(row[field])
      }
    }
    for (const row of db.prepare("SELECT key, value FROM settings WHERE key IN ('backup.remote','monitorOutboundProxy','kuma_pass')").iterate()) {
      if (row.key === 'kuma_pass') check(row.value)
      else if (row.value) {
        // 旧代理配置允许直接存 URL，只有对象格式才有独立的密码字段。
        if (row.key === 'monitorOutboundProxy' && !String(row.value).trimStart().startsWith('{')) continue
        check(parseConfig(String(row.value), String(row.key))?.password)
      }
    }
    if (!checked) warnings.push('未发现可验证的密文，无法确认主密钥匹配。')
  } finally {
    db.close()
  }
}
