import { t } from '../../../i18n.js'
import { validateOutboundBody } from '../domain/outbound.js'
import { AT_KEY, MODE_KEY, PROXY_KEY, buildProxyWrite, diffWritten, viewOf, type OutboundView } from '../domain/outbound-view.js'
import type {
  MonitorEnginePort,
  MonitorRepository,
  OutboundSettingsRepository,
  SecretEncryptorPort,
} from '../domain/repositories.js'

export interface OutboundUseCasesDeps {
  settingsRepo: OutboundSettingsRepository
  monitorRepo: MonitorRepository
  encryptor: SecretEncryptorPort
  getEngine: () => MonitorEnginePort | null
  scheduleSnapshot: () => void
  onRefreshError?: (err: unknown) => void
}

export type UpdateOutboundResult =
  | { ok: true; data: OutboundView & { rechecking: number } }
  | { ok: false; status: 400 | 500; error: string }

export class OutboundUseCases {
  constructor(private readonly deps: OutboundUseCasesDeps) {}

  async getOutbound(): Promise<OutboundView> {
    return viewOf(await this.deps.settingsRepo.readSettings())
  }

  async updateOutbound(body: unknown): Promise<UpdateOutboundResult> {
    const validated = validateOutboundBody(body)
    if (!validated.ok) return { ok: false, status: 400, error: validated.error }
    const payload = validated.value

    const before = await this.deps.settingsRepo.readSettings()
    const changedAt = new Date().toISOString()
    const proxyWrite = payload.mode === 'proxy' && payload.proxy
      ? buildProxyWrite(before[PROXY_KEY], payload.proxy)
      : undefined
    if (proxyWrite && typeof proxyWrite.password === 'string' && proxyWrite.password) {
      proxyWrite.password = this.deps.encryptor.encryptIfNeeded(proxyWrite.password)
    }

    await this.deps.settingsRepo.saveSettings(payload.mode, changedAt, proxyWrite)

    const after = await this.deps.settingsRepo.readSettings()
    const diffs = diffWritten({ mode: payload.mode, changedAt, proxy: proxyWrite }, after)
    if (diffs.length) {
      return { ok: false, status: 500, error: t('设置没有按预期写回：') + diffs.join('；') }
    }

    this.deps.scheduleSnapshot()

    try {
      await this.deps.getEngine()?.refreshSchedule()
    } catch (e: unknown) {
      this.deps.onRefreshError?.(e)
    }

    const rechecking = (await this.deps.monitorRepo.getAllMonitors(true)).length
    return { ok: true, data: { ...viewOf(after), rechecking } }
  }

  async recheck(): Promise<{ queued: number }> {
    await this.deps.getEngine()?.refreshSchedule()
    return { queued: (await this.deps.monitorRepo.getAllMonitors(true)).length }
  }
}

export { AT_KEY, MODE_KEY, PROXY_KEY }
