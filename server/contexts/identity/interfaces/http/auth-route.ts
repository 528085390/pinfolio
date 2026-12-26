import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { isDomainError } from '../../../../shared/domain/errors.js'
import { mapDomainError } from '../../../../shared/interfaces/http-error.js'
import type { IdentityUseCases } from '../../application/identity-use-cases.js'
import { COOKIE_NAME, parseCookies, SESSION_MAX_AGE_SECONDS } from '../../domain/session.js'
import { clientIp, isHttps } from './auth-middleware.js'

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

async function runAuth<T>(c: Context, fn: () => Promise<T>): Promise<T | Response> {
  try {
    return await fn()
  } catch (err) {
    if (isDomainError(err)) return mapDomainError(c, err)
    throw err
  }
}

export function createAuthRoute(useCases: IdentityUseCases): Hono {
  const authRoute = new Hono()

  authRoute.get('/state', async (c) => {
    return c.json(await useCases.getAuthState(rawSessionToken(c)))
  })

  authRoute.post('/setup', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { password?: string }
    return runAuth(c, async () => {
      const s = await useCases.setupPassword(String(body.password ?? ''), {
        ua: c.req.header('user-agent') ?? '',
        ip: clientIp(c),
      })
      setSessionCookie(c, s.token)
      return c.json({ ok: true })
    })
  })

  authRoute.post('/login', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { password?: string }
    return runAuth(c, async () => {
      const s = await useCases.login(String(body.password ?? ''), {
        ua: c.req.header('user-agent') ?? '',
        ip: clientIp(c),
      })
      setSessionCookie(c, s.token)
      return c.json({ ok: true })
    })
  })

  authRoute.post('/logout', async (c) => {
    await useCases.logout(getCookie(c, COOKIE_NAME))
    deleteCookie(c, COOKIE_NAME, { path: '/' })
    return c.json({ ok: true })
  })

  authRoute.post('/password', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { current?: string; next?: string }
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      await useCases.changePassword(me, String(body.current ?? ''), String(body.next ?? ''))
      return c.json({ ok: true })
    })
  })

  authRoute.get('/tokens', async (c) => {
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      return c.json(await useCases.listApiTokens(me))
    })
  })

  authRoute.post('/tokens', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: string }
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      return c.json(await useCases.createApiToken(me, body.name))
    })
  })

  authRoute.delete('/tokens/:id', async (c) => {
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      await useCases.revokeApiToken(me, c.req.param('id'))
      return c.json({ ok: true })
    })
  })

  authRoute.get('/sessions', async (c) => {
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      return c.json(await useCases.listDevices(me))
    })
  })

  authRoute.delete('/sessions/:id', async (c) => {
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      await useCases.revokeDevice(me, c.req.param('id'))
      return c.json({ ok: true })
    })
  })

  authRoute.post('/sessions/revoke-others', async (c) => {
    return runAuth(c, async () => {
      const me = await useCases.findCurrentSession(rawSessionToken(c))
      await useCases.revokeOtherDevices(me)
      return c.json({ ok: true })
    })
  })

  return authRoute
}
