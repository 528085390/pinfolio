import { t } from '../../../i18n.js'
import { isEncrypted, readSecret } from '../../../secrets/crypto.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { AT_KEY, MODE_KEY, PROXY_KEY } from '../domain/outbound-view.js'
import type { OutboundSettingsRepository } from '../domain/repositories.js'
import type { OutboundConfig } from '../domain/types.js'

/**
 * PostgreSQL 17 全局出站配置仓储：
 * - saveSettings 在单一 UnitOfWork 事务内原子写入模式、代理配置与变更时间戳；
 * - 【P0 安全红线】getGlobalOutbound 读取数据库发生异常时绝不静默降级回落 direct，必须向上抛错阻止该次探测！
 */
export class PgOutboundRepository implements OutboundSettingsRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow: UnitOfWork,
    private readonly secretKeyLoader?: () => Buffer,
  ) {}

  async readSettings(): Promise<Record<string, any>> {
    const res = await this.db.query<{ key: string; value: string }>(
      `SELECT key, value
       FROM settings
       WHERE key IN ($1, $2, $3)`,
      [MODE_KEY, PROXY_KEY, AT_KEY],
    )
    const out: Record<string, any> = {}
    for (const r of res.rows) {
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

  async saveSettings(
    mode: 'direct' | 'proxy',
    changedAt: string,
    proxyWrite?: Record<string, any>,
  ): Promise<void> {
    await this.uow.withTransaction(async () => {
      const upsertSql = `
        INSERT INTO settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      `
      // 顺序执行，避免 pg@9 单事务并发告警
      await this.db.query(upsertSql, [MODE_KEY, mode])
      await this.db.query(upsertSql, [AT_KEY, changedAt])
      if (proxyWrite) {
        await this.db.query(upsertSql, [PROXY_KEY, JSON.stringify(proxyWrite)])
      }
    })
  }

  /**
   * 读取全局出站策略。
   * 注意：数据库异常绝不吞没并降级为 direct——必须向上抛错阻止探测（蓝图 §1.2 / P0 安全红线）。
   */
  async getGlobalOutbound(): Promise<OutboundConfig> {
    const res = await this.db.query<{ key: string; value: string }>(
      `SELECT key, value FROM settings WHERE key IN ($1, $2)`,
      [MODE_KEY, PROXY_KEY],
    )
    let modeRaw: string | undefined
    let proxyRaw: string | undefined
    for (const r of res.rows) {
      if (r.key === MODE_KEY) modeRaw = r.value
      else if (r.key === PROXY_KEY) proxyRaw = r.value
    }

    if (modeRaw !== undefined && modeRaw !== 'direct' && modeRaw !== 'proxy') {
      throw new Error('Invalid outbound mode')
    }
    const mode: 'direct' | 'proxy' = modeRaw === 'proxy' ? 'proxy' : 'direct'
    let proxyUrl: string | null = null
    if (proxyRaw) {
      try {
        const parsed = JSON.parse(proxyRaw)
        if (parsed && typeof parsed === 'object') {
          const proto = parsed.protocol || 'socks5h'
          const rawPwd = typeof parsed.password === 'string' ? parsed.password : ''
          const pwd =
            rawPwd && isEncrypted(rawPwd)
              ? this.secretKeyLoader
                ? readSecret(rawPwd, this.secretKeyLoader())
                : (() => {
                    throw new Error(t('代理凭据已加密但未提供解密密钥'))
                  })()
              : rawPwd
          const auth = parsed.username
            ? `${encodeURIComponent(parsed.username)}${pwd ? `:${encodeURIComponent(pwd)}` : ''}@`
            : ''
          proxyUrl = `${proto}://${auth}${parsed.host}:${parsed.port}`
        } else if (typeof parsed === 'string') {
          proxyUrl = parsed
        }
      } catch (err) {
        if (mode === 'proxy') throw err
        proxyUrl = String(proxyRaw)
      }
    }

    return { mode, proxy: proxyUrl }
  }
}
