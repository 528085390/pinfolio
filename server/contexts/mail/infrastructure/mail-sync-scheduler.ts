import type { MailAccountRepository, MailSyncPort } from '../domain/repositories.js'

let activeStop: (() => void) | null = null

export function createMailSyncScheduler(accounts: MailAccountRepository, sync: MailSyncPort): () => () => void {
  return function startMailSync(): () => void {
    if (String(process.env.MAIL_SYNC ?? '').trim() === '0') return () => {}
    if (activeStop) return () => {}
    const minutes = Math.max(1, Number(process.env.MAIL_SYNC_MINUTES || 5) || 5)
    const delay = Math.max(0, Number(process.env.MAIL_SYNC_START_DELAY_MS || 8000) || 0)
    let stopped = false
    let running = false
    const tick = async () => {
      if (stopped || running) return
      running = true
      try {
        for (const a of await accounts.listAccounts(false)) {
          if (stopped) break
          try {
            await sync.syncFolder(a, 'INBOX')
          } catch (err) {
            console.warn('[mail] 定时同步失败 account=' + a.id + ' ' + (err instanceof Error ? err.message : String(err)))
          }
        }
      } finally {
        running = false
      }
    }
    const first = setTimeout(() => { void tick() }, delay)
    const timer = setInterval(() => { void tick() }, minutes * 60_000)
    ;(first as any).unref?.()
    ;(timer as any).unref?.()
    const stop = () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      if (activeStop === stop) activeStop = null
    }
    activeStop = stop
    return stop
  }
}
