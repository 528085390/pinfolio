import type { DatabaseSync } from 'node:sqlite'
import { encryptText, isEncrypted, readSecret } from '../../../secrets/crypto.js'
import { loadKey } from '../../../secrets/key.js'
import { AT_KEY, MODE_KEY, PROXY_KEY } from '../domain/outbound-view.js'
import type { OutboundSettingsRepository, SecretEncryptorPort } from '../domain/repositories.js'
import type { OutboundConfig } from '../domain/types.js'

export class SqliteOutboundSettingsRepository implements OutboundSettingsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
  ) {}

  readSettings(): Record<string, any> {
    const rows = this.db
      .prepare("SELECT key, value FROM settings WHERE key IN ('monitorOutboundMode', 'monitorOutboundProxy', 'monitorOutboundChangedAt')")
      .all() as Array<{ key: string; value: string }>
    const out: Record<string, any> = {}
    for (const r of rows) {
      if (r.key === PROXY_KEY) {
        try {
          out[r.key] = JSON.parse(r.value)
        } catch {
          out[r.key] = r.value
        }
      } else {
        out[r.key] = r.value
      }
    }
    return out
  }

  saveSettings(mode: 'direct' | 'proxy', changedAt: string, proxyWrite?: Record<string, any>): void {
    const upsert = this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `)
    upsert.run(MODE_KEY, mode)
    upsert.run(AT_KEY, changedAt)
    if (proxyWrite) {
      upsert.run(PROXY_KEY, JSON.stringify(proxyWrite))
    }
  }

  getGlobalOutbound(): OutboundConfig {
    try {
      const modeRow = this.db.prepare("SELECT value FROM settings WHERE key = 'monitorOutboundMode'").get() as any
      const proxyRow = this.db.prepare("SELECT value FROM settings WHERE key = 'monitorOutboundProxy'").get() as any
      if (modeRow && !['direct', 'proxy'].includes(modeRow.value)) throw new Error('Invalid outbound mode')
      const mode = modeRow?.value === 'proxy' ? 'proxy' : 'direct'
      let proxyUrl: string | null = null
      if (proxyRow?.value) {
        try {
          const parsed = JSON.parse(proxyRow.value)
          if (parsed && typeof parsed === 'object') {
            const proto = parsed.protocol || 'socks5h'
            const rawPwd = typeof parsed.password === 'string' ? parsed.password : ''
            const pwd = rawPwd && isEncrypted(rawPwd) ? readSecret(rawPwd, loadKey(this.dataDir)) : rawPwd
            const auth = parsed.username
              ? `${encodeURIComponent(parsed.username)}${pwd ? `:${encodeURIComponent(pwd)}` : ''}` + '@'
              : ''
            proxyUrl = `${proto}://${auth}${parsed.host}:${parsed.port}`
          } else if (typeof parsed === 'string') {
            proxyUrl = parsed
          }
        } catch {
          proxyUrl = String(proxyRow.value)
        }
      }
      return { mode, proxy: proxyUrl }
    } catch {
      throw new Error('Outbound settings unavailable')
    }
  }
}

export class DataDirSecretEncryptor implements SecretEncryptorPort {
  constructor(private readonly dataDir: string) {}

  encryptIfNeeded(plain: string): string {
    if (!plain || isEncrypted(plain)) return plain
    return encryptText(plain, loadKey(this.dataDir))
  }
}
