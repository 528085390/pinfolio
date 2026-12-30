import { Hono } from 'hono'
import { t } from '../../../../i18n.js'
import type { BackupUseCases } from '../../application/backup-use-cases.js'
import { localEnabled } from '../../domain/core.js'

export interface BackupFileStreamPort {
  createStream(filePath: string): NodeJS.ReadableStream
  fileName(filePath: string): string
}

export function createBackupRouteFromUseCases(
  useCases: BackupUseCases,
  files: BackupFileStreamPort,
): Hono {
  const app = new Hono()

  app.get('/', (c) => c.json(useCases.getStatus()))

  app.get('/local', (c) => c.json({ files: useCases.listLocal() }))

  app.get('/local/:name/manifest', async (c) => {
    const m = await useCases.readManifest(c.req.param('name'))
    if (!m) return c.json({ error: t('找不到这份备份或清单损坏') }, 404)
    return c.json(m)
  })

  app.get('/local/:name/download', (c) => {
    const p = useCases.getLocalFilePath(c.req.param('name'))
    if (!p) return c.json({ error: t('找不到这份备份') }, 404)
    return c.body(files.createStream(p) as any, 200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="' + files.fileName(p) + '"',
    })
  })

  app.delete('/local/:name', (c) => {
    const ok = useCases.deleteLocal(c.req.param('name'))
    return ok ? c.json({ ok: true }) : c.json({ error: t('找不到这份备份') }, 404)
  })

  app.post('/run', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const only = body?.only === 'local' || body?.only === 'remote' ? body.only : undefined
    if (only === 'local' && !localEnabled()) {
      return c.json({ ok: false, error: t('本机备份已禁用') }, 409)
    }
    const report = await useCases.runBackup({ only })
    if (!report.local && !report.remote) return c.json({ ok: false, error: t('没有可用的目的地') }, 409)
    return c.json({ ok: !Object.values(report).some((r) => r && !r.ok), report, status: useCases.getStatus() })
  })

  app.get('/remote', async (c) => c.json(await useCases.listRemote()))

  app.post('/remote/test', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const r = await useCases.testRemote(body)
    if (!r.ok) return c.json({ ok: false, error: r.error }, 400)
    return c.json({ ok: true, version: r.version })
  })

  app.post('/remote/config', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const r = useCases.saveRemoteConfig(body)
    if (!r.ok) return c.json({ ok: false, error: r.error }, 400)
    return c.json({ ok: true, config: r.config })
  })

  app.delete('/remote/config', (c) => c.json(useCases.clearRemoteConfig()))

  app.delete('/remote/:id', async (c) => {
    const r = await useCases.deleteRemote(c.req.param('id'))
    if (!r.ok) return c.json({ error: r.error }, r.status)
    return c.json({ ok: true })
  })

  app.post('/remote/:id/download', async (c) => {
    const r = await useCases.downloadRemoteToLocal(c.req.param('id'))
    if (!r.ok) return c.json({ error: r.error }, r.status)
    return c.json({ ok: true, file: files.fileName(r.target), size: r.size })
  })

  return app
}
