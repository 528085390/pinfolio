import { BASE } from '../base'
import { localeTag } from '../i18n'

/** 所有 API 请求的出口：统一拼 /api 前缀、自动带 JSON 头、把后端的 error 文案抛成 Error。 */
export const UNAUTHORIZED_EVENT = 'pb:unauthorized'

/** 部署在子路径时（PINBOARD_BASE=/pinfolio/ 或注入的 __PB_BASE__），API 也带同一前缀，由反代剥掉。 */
export const API_BASE = BASE.replace(/\/$/, '') + '/api'

export type PageResult<T> = { items: T[]; total: number; hasMore: boolean }

async function fetchApiResponse(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {}
  // 写方法一律带 JSON 头（DELETE 没有 body 也带，省得撞上服务端的 CSRF 校验）
  const method = (init?.method ?? 'GET').toUpperCase()
  if (init?.body || (method !== 'GET' && method !== 'HEAD')) headers['Content-Type'] = 'application/json'
  // 服务端按这个头翻译错误文案（见 server/i18n.ts）
  headers['Accept-Language'] = localeTag()
  const res = await fetch(API_BASE + path, { ...init, headers: { ...headers, ...(init?.headers as any) } })
  if (!res.ok) {
    // 会话过期 / 被踢下线：通知外壳切回登录页
    if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    let msg = res.status + ' ' + res.statusText
    let code: string | undefined
    let resourceId: number | undefined
    try {
      const j: any = await res.json()
      if (j && j.error) msg = j.error
      if (res.status === 409 && Number.isSafeInteger(j?.resourceId) && j.resourceId > 0) resourceId = j.resourceId
      if (j && typeof j.code === 'string') code = j.code
    } catch {}
    throw Object.assign(new Error(msg), { status: res.status, ...(resourceId ? { resourceId } : {}), ...(code ? { code } : {}) })
  }
  return res
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetchApiResponse(path, init)
  return (await res.json()) as T
}

export async function requestPage<T>(path: string, init?: RequestInit): Promise<PageResult<T>> {
  const res = await fetchApiResponse(path, init)
  const items = (await res.json()) as T[]
  const rawTotal = res.headers.get('X-Total-Count')
  const parsedTotal = rawTotal !== null ? Number(rawTotal) : NaN
  const total = Number.isFinite(parsedTotal) && parsedTotal >= 0 ? Math.floor(parsedTotal) : items.length
  const rawHasMore = res.headers.get('X-Has-More')
  const hasMore = rawHasMore === 'true' ? true : rawHasMore === 'false' ? false : items.length < total
  return { items, total, hasMore }
}
