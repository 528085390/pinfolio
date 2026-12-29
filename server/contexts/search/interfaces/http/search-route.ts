import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { demoInfo } from '../../../../demo.js'
import { t } from '../../../../i18n.js'
import type { Search } from '../../application/search.js'

// 两个组合根均在鉴权前挂载，覆盖鉴权和请求体限制提前返回的响应。
export const searchNoStore: MiddlewareHandler = async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
}

export function createSearchRoute(search: Search) {
  const app = new Hono()
  // 通用鉴权也接受旧 API 令牌。跨资源搜索只允许非演示站的所有者会话。
  const owner: MiddlewareHandler = async (c, next) => {
    if (!c.get('sessionId') || c.req.header('authorization') || demoInfo()) return c.json({ error: 'forbidden' }, 403)
    return next()
  }
  app.use('*', owner)
  app.post('/query', bodyLimit({
    maxSize: 32 * 1024,
    onError: c => c.json({ error: t('搜索请求过大') }, 413),
  }), async c => {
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
