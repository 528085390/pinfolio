import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { t } from '../../../../i18n.js'
import type { Search } from '../../application/search.js'

export function createSearchRoute(search: Search) {
  const app = new Hono()
  app.post('/query', bodyLimit({ maxSize: 32 * 1024 }), async c => {
    c.header('Cache-Control', 'no-store')
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return c.json({ error: t('写操作必须用 application/json') }, 415)
    }
    const body = await c.req.json().catch(() => null)
    try {
      const result = await search.query(body)
      if (!result) return c.json({ error: t('搜索参数无效') }, 400)
      return c.json(result)
    } catch {
      return c.json({ error: t('搜索失败，请稍后重试') }, 500)
    }
  })
  return app
}
