import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { t } from '../../../../i18n.js'
import type { Notifications } from '../../application/notifications.js'
import { check, integer, InvalidNotification, object } from '../../domain/notifications.js'

function number(value: string | undefined, max = Number.MAX_SAFE_INTEGER) {
  check(value && /^[1-9]\d*$/.test(value))
  return integer(Number(value), 1, max)
}
async function body(c: Context) {
  check(c.req.header('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json')
  return c.req.json().catch(() => { throw new InvalidNotification() })
}
export function createNotificationsRoute(service: Notifications) {
  const app = new Hono()
  app.use('*', bodyLimit({
    maxSize: 32 * 1024,
    onError: c => c.json({ error: t('请检查通知参数和目标地址') }, 413),
  }))
  async function handle(c: Context, run: () => Promise<unknown>) {
    c.header('Cache-Control', 'no-store')
    try {
      const result = await run()
      if (!result) return c.json({ error: t('渠道不存在或不可用') }, 404)
      return c.json(result)
    } catch (error) {
      if (error instanceof InvalidNotification) return c.json({ error: t('请检查通知参数和目标地址') }, 400)
      return c.json({ error: t('通知渠道操作失败') }, 500)
    }
  }
  app.get('/', c => handle(c, () => service.list()))
  app.post('/', c => handle(c, async () => service.save(await body(c))))
  app.put('/:id', c => handle(c, async () => service.save(await body(c), number(c.req.param('id')))))
  app.patch('/:id', c => handle(c, async () => service.toggle(number(c.req.param('id')), await body(c))))
  app.delete('/:id', c => handle(c, () => service.remove(number(c.req.param('id')))))
  app.post('/:id/test', c => handle(c, async () => {
    object(await body(c), [])
    return service.test(number(c.req.param('id')))
  }))
  app.get('/deliveries', c => handle(c, async () => {
    const q = c.req.queries()
    check(Object.keys(q).every(k => ['cursor','limit'].includes(k) && q[k].length === 1))
    const limit = q.limit ? number(q.limit[0], 100) : 20
    const items = await service.history(q.cursor ? number(q.cursor[0]) : Number.MAX_SAFE_INTEGER, limit + 1)
    const more = items.length > limit
    if (more) items.pop()
    return { items, nextCursor: more ? items.at(-1)!.id : null }
  }))
  return app
}
