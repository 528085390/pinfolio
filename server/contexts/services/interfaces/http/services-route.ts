import { Hono, type Context } from 'hono'
import { t } from '../../../../i18n.js'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { ServicesUseCases } from '../../application/services-use-cases.js'
import { JsonServicesRepository } from '../../infrastructure/json-services-repository.js'

const useCases = new ServicesUseCases(new JsonServicesRepository())

// 服务栏：读 + 写 data/services.json。
// GET 把文件解析后整份返回；写接口每次都返回整份 payload，前端拿到直接替换，不用再拉一次。
export const servicesRoute = new Hono()

function isJsonContentType(ct?: string | null): boolean {
  if (!ct) return false
  return ct.toLowerCase().includes('application/json')
}

function handle<T>(c: Context, fn: () => T): Response {
  try {
    return c.json(fn())
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err, { includeCode: true })
    throw err
  }
}

/** 写操作只收 application/json（跨站表单发不出这个 Content-Type，挡掉 CSRF）。 */
async function bodyOf(c: Context): Promise<Record<string, unknown> | null> {
  if (!isJsonContentType(c.req.header('content-type'))) return null
  const body: any = await c.req.json().catch(() => ({}))
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {}
}

/** 删除要手输 id 确认（沿用主机页的规矩）：confirm 就是那个 id。 */
function confirmed(c: Context, id: string): boolean {
  const confirm = (c.req.query('confirm') || '').trim().toLowerCase()
  return !!confirm && confirm === id.trim().toLowerCase()
}

/** 路径参数里的 key 可能带 %3A（部署 key 是 server:service），解一层保险。 */
function param(c: Context, name: string): string {
  const raw = c.req.param(name) || ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

servicesRoute.get('/', (c) => c.json(useCases.getLedger()))

// ---------- 服务器 ----------

servicesRoute.post('/servers', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.addServer(body, body.monitorNames))
})

servicesRoute.patch('/servers/:id', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.patchServer(param(c, 'id'), body, body.monitorNames))
})

servicesRoute.delete('/servers/:id', (c) => {
  const id = param(c, 'id')
  if (!confirmed(c, id)) return c.json({ error: t('要手输服务器 id（{id}）确认删除', { id }) }, 400)
  return handle(c, () => useCases.removeServer(id))
})

// ---------- 服务（JSON 里的 services 段；路径用 catalog 避开 /services/services） ----------

servicesRoute.post('/catalog', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.addService(body))
})

servicesRoute.patch('/catalog/:id', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.patchService(param(c, 'id'), body))
})

servicesRoute.delete('/catalog/:id', (c) => {
  const id = param(c, 'id')
  if (!confirmed(c, id)) return c.json({ error: t('要手输服务 id（{id}）确认删除', { id }) }, 400)
  return handle(c, () => useCases.removeService(id))
})

// ---------- 部署（key = server:service） ----------

servicesRoute.post('/deploys', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.addDeploy(body, body.monitorNames))
})

servicesRoute.patch('/deploys/:key', async (c) => {
  const body = await bodyOf(c)
  if (!body) return c.json({ error: t('需要 application/json') }, 415)
  return handle(c, () => useCases.patchDeploy(param(c, 'key'), body, body.monitorNames))
})

servicesRoute.delete('/deploys/:key', (c) => {
  const key = param(c, 'key')
  if (!confirmed(c, key)) return c.json({ error: t('要手输部署（{key}）确认删除', { key }) }, 400)
  return handle(c, () => useCases.removeDeploy(key))
})
