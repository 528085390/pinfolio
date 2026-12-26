import { Hono, type Context } from 'hono'
import { t } from '../../../../i18n.js'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { Incidents } from '../../application/incidents.js'

export function createIncidentsRoute(incidents: Incidents) {
  const app = new Hono()
  async function handle(c: Context, run: () => Promise<object>) {
    c.header('Cache-Control', 'no-store')
    try {
      return c.json(await run())
    } catch (error) {
      if (isDomainError(error)) return mapDomainError(c, error)
      // 数据库错误可能包含原文，日志和响应都只暴露固定提示。
      console.error('[incidents] transaction failed')
      return c.json({ error: t('故障记录操作失败') }, 500)
    }
  }
  app.get('/', c => handle(c, () => incidents.list(c.req.query())))
  app.get('/:id', c => handle(c, () => incidents.detail(c.req.param('id'))))
  app.post('/:id/note', async c => {
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    const body = await c.req.json().catch(() => null)
    if (!body) return c.json({ error: t('请求体不是合法 JSON') }, 400)
    return handle(c, () => incidents.confirm(c.req.param('id'), body))
  })
  return app
}
