import { Hono } from 'hono'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { db } from '../../../../db.js'
import { demoInfo } from '../../../../demo.js'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import { IdentityUseCases } from '../../application/identity-use-cases.js'
import { COOKIE_NAME, parseCookies, SESSION_MAX_AGE_SECONDS } from '../../domain/session.js'
import { SqliteIdentityRepository } from '../../infrastructure/sqlite-identity-repository.js'
import { clientIp, isHttps } from './auth-middleware.js'

const useCases = new IdentityUseCases({
  repo: new SqliteIdentityRepository(db),
  getDemoInfo: demoInfo,
})

function rawSessionToken(c: Context): string | undefined {
  return getCookie(c, COOKIE_NAME) || parseCookies(c.req.header('cookie') ?? '')[COOKIE_NAME]
}

function setSessionCookie(c: Context, token: string): void {
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
    secure: isHttps(c),
  })
}

function runAuth<T>(c: Context, fn: () => T): T | Response {
  try {
    return fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export const authRoute = new Hono()

authRoute.get('/state', (c) => {
  return c.json(useCases.getAuthState(rawSessionToken(c)))
})

authRoute.post('/setup', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { password?: string }
  return runAuth(c, () => {
    const s = useCases.setupPassword(String(body.password ?? ''), {
      ua: c.req.header('user-agent') ?? '',
      ip: clientIp(c),
    })
    setSessionCookie(c, s.token)
    return c.json({ ok: true })
  })
})

authRoute.post('/login', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { password?: string }
  return runAuth(c, () => {
    const s = useCases.login(String(body.password ?? ''), {
      ua: c.req.header('user-agent') ?? '',
      ip: clientIp(c),
    })
    setSessionCookie(c, s.token)
    return c.json({ ok: true })
  })
})

authRoute.post('/logout', (c) => {
  useCases.logout(getCookie(c, COOKIE_NAME))
  deleteCookie(c, COOKIE_NAME, { path: '/' })
  return c.json({ ok: true })
})

authRoute.post('/password', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { current?: string; next?: string }
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    useCases.changePassword(me, String(body.current ?? ''), String(body.next ?? ''))
    return c.json({ ok: true })
  })
})

authRoute.get('/tokens', (c) => {
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    return c.json(useCases.listApiTokens(me))
  })
})

authRoute.post('/tokens', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { name?: string }
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    return c.json(useCases.createApiToken(me, body.name))
  })
})

authRoute.delete('/tokens/:id', (c) => {
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    useCases.revokeApiToken(me, c.req.param('id'))
    return c.json({ ok: true })
  })
})

// ---- 设备管理（设置页用；需要已登录）----
authRoute.get('/sessions', (c) => {
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    return c.json(useCases.listDevices(me))
  })
})

authRoute.delete('/sessions/:id', (c) => {
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    useCases.revokeDevice(me, c.req.param('id'))
    return c.json({ ok: true })
  })
})

authRoute.post('/sessions/revoke-others', (c) => {
  return runAuth(c, () => {
    const me = useCases.findCurrentSession(rawSessionToken(c))
    useCases.revokeOtherDevices(me)
    return c.json({ ok: true })
  })
})
