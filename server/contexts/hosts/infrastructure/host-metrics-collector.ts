import { execFile } from 'node:child_process'
import { t } from '../../../i18n.js'
import { redactLogText } from '../../../secrets/crypto.js'
import { withProbeResponse } from '../../monitoring/infrastructure/outbound-dispatcher.js'
import type {
  HostMetricsCollectorPort,
  HostSamplesRepository,
  HostsConfigRepository,
  PollResult,
} from '../domain/repositories.js'

const POLL_MS = 60 * 1000
const MIN_GAP_MS = 45 * 1000
const FETCH_TIMEOUT_MS = 8000
const SSH_TIMEOUT_MS = 15000
const SSH_TARGET_RE = /^[A-Za-z0-9._@:\[\]-]+$/

export function isSshSource(base: string): boolean {
  return String(base ?? '').trim().startsWith('ssh:')
}

export function sshTargetOf(host: { id: string; address?: string }): string {
  const target = String(host.address || host.id).trim()
  if (!SSH_TARGET_RE.test(target)) throw new Error(t('主机地址不能当 SSH 目标：{v}', { v: target }))
  return target
}

function shellQuote(v: string): string {
  return "'" + String(v).replaceAll("'", "'\\''") + "'"
}

function readViaSsh(target: string, dir: string, id: string, refresh = false): Promise<string> {
  const file = String(dir || '').replace(/\/+$/, '') + '/' + id + '.json'
  const remote = refresh
    ? `sudo -n systemctl start node-metrics.service >/dev/null 2>&1 || true; cat ${shellQuote(file)}`
    : `cat ${shellQuote(file)}`
  return new Promise((resolve, reject) => {
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new', target, remote],
      { timeout: SSH_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || '')
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .pop()
          reject(new Error(msg || t('ssh 读取失败')))
          return
        }
        resolve(String(stdout ?? ''))
      },
    )
  })
}

function extractHostAlertSample(raw: any): { cpu_pct?: number; mem_pct?: number; disk_pct?: number } {
  const out: { cpu_pct?: number; mem_pct?: number; disk_pct?: number } = {}
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined
  const cpu = num(raw?.cpu_pct ?? raw?.cpu?.pct ?? raw?.cpu?.usage)
  if (cpu !== undefined) out.cpu_pct = cpu
  const mem = num(raw?.mem_pct ?? raw?.mem?.pct ?? raw?.memory?.pct)
  if (mem !== undefined) out.mem_pct = mem
  const disk = num(raw?.disk_pct ?? raw?.disk?.pct)
  if (disk !== undefined) out.disk_pct = disk
  return out
}

export class HostMetricsCollectorAdapter implements HostMetricsCollectorPort {
  private last: PollResult = { at: 0, ok: 0, failed: [] }
  private inflight: Promise<PollResult> | null = null
  private bootTimer: NodeJS.Timeout | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly config: HostsConfigRepository,
    private readonly samples: HostSamplesRepository,
    private readonly onSample?: (hostId: string, sample: { cpu_pct?: number; mem_pct?: number; disk_pct?: number }, observedAt: string) => Promise<unknown>,
  ) {}

  lastPoll(): PollResult {
    return this.last
  }

  async pollAll(force = false, collectFirst = false): Promise<PollResult> {
    if (this.inflight) return this.inflight
    const cfg = await this.config.getConfig()
    if (!cfg.base) {
      this.last = { at: Date.now(), ok: 0, failed: [{ id: '*', error: t('没配指标源 base（data/metrics.json）') }] }
      return this.last
    }
    if (!force && Date.now() - this.last.at < MIN_GAP_MS) return this.last

    const active = cfg.hosts.filter((h) => !h.paused)
    const sshMode = isSshSource(cfg.base)
    const sshDir = sshMode ? cfg.base.trim().slice(4) : ''

    this.inflight = (async () => {
      const results = await Promise.all(
        active.map(async (h) => {
          try {
            let j: any
            if (sshMode) {
              j = JSON.parse(await readViaSsh(sshTargetOf(h), sshDir, h.id, collectFirst))
            } else {
              j = await withProbeResponse(cfg.base + encodeURIComponent(h.id) + '.json', {
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                headers: { 'cache-control': 'no-cache' },
              }, async res => {
                if (!res.ok) throw new Error('HTTP ' + res.status)
                return res.json()
              })
            }
            if (!j || typeof j.ts !== 'number' || typeof j.host !== 'string') throw new Error(t('不是指标 JSON'))
            await this.samples.saveSample?.(h.id, Math.floor(j.ts), j)
            if (this.onSample) {
              const extracted = extractHostAlertSample(j)
              if (extracted.cpu_pct !== undefined || extracted.mem_pct !== undefined || extracted.disk_pct !== undefined) {
                try {
                  await this.onSample(h.id, extracted, new Date(Math.floor(j.ts) * 1000).toISOString())
                } catch (err) {
                  console.warn('[events] host alert evaluation failed: ' + redactLogText((err as Error)?.message || String(err)))
                }
              }
            }
            return null
          } catch (e: any) {
            const msg = redactLogText(e?.name === 'TimeoutError' ? t('超时') : e?.message || e)
            return { id: h.id, error: msg }
          }
        }),
      )
      const failed = results.filter((r): r is { id: string; error: string } => r !== null)
      this.last = { at: Date.now(), ok: active.length - failed.length, failed }
      try {
        await this.samples.pruneOld?.(30)
      } catch (e) {
        console.error('[metrics] 清理旧数据失败', redactLogText(e))
      }
      return this.last
    })()

    try {
      return await this.inflight
    } finally {
      this.inflight = null
    }
  }

  stopPoller(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer)
    if (this.timer) clearInterval(this.timer)
    this.bootTimer = null
    this.timer = null
  }

  startPoller(): () => void {
    if (this.timer) return () => this.stopPoller()
    const tick = () => {
      void this.pollAll().catch((e) => console.error('[metrics] 拉取失败', redactLogText(e)))
    }
    this.bootTimer = setTimeout(tick, 3000)
    this.bootTimer.unref?.()
    this.timer = setInterval(tick, POLL_MS)
    this.timer.unref?.()
    return () => this.stopPoller()
  }
}
