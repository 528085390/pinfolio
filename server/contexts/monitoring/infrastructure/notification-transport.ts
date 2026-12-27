import { once } from 'node:events'
import { createRequire } from 'node:module'
import { isIPv4 } from 'node:net'
import { connect } from 'node:tls'
import { ProbeBlocked, resolveProbeHost } from './probe-target.js'
import { withProbeResponse } from './outbound-dispatcher.js'
import { decryptText, encryptText } from '../../../secrets/crypto.js'
import { check, InvalidNotification, object, type Target, type Task, type Transport } from '../domain/notifications.js'
import type { Channel } from '../../../../shared/notifications.js'

export function publicAddress(ip: string) {
  const [a,b,c] = ip.split('.').map(Number)
  return isIPv4(ip) && a > 0 && a < 224 && a !== 10 && a !== 127
    && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113) && ip !== '168.63.129.16'
}

// SMTP 仍限公网 IPv4，探针的内网例外只用于 Webhook。
async function smtpAddress(host: string, signal: AbortSignal) {
  check(host.length <= 253 && host.includes('.') && host.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))
  const address = await resolveProbeHost(host, signal)
  if (!publicAddress(address)) throw new ProbeBlocked()
  return address
}

function parse(kind: Channel['kind'], input: unknown): Target {
  if (kind === 'webhook') {
    object(input, ['url'])
    const { url } = input
    check(typeof url === 'string' && url.length <= 4096 && /^https?:\/\//i.test(url) && !/[\s\x00-\x1f\x7f\\#]/.test(url))
    const u = new URL(url)
    check(!u.username && !u.password && u.port !== '0')
    return { url }
  }
  object(input, ['host','user','password','from','to'])
  const mailbox = /^[a-z0-9_+.-]+@[a-z0-9.-]+\.[a-z]{2,}$/i
  function field(v: unknown) {
    check(typeof v === 'string' && v.length && v.length <= 512 && !/[\x00-\x1f\x7f]/.test(v))
    return v
  }
  const from = field(input.from), to = field(input.to)
  check(mailbox.test(from) && mailbox.test(to))
  return { host: field(input.host), user: field(input.user), password: field(input.password), from, to }
}

export class NotificationTransport implements Transport {
  constructor(private key: () => Buffer) {}
  async seal(kind: Channel['kind'], input: unknown) {
    try {
      const target = parse(kind, input)
      const signal = AbortSignal.timeout(5000)
      if ('url' in target) await resolveProbeHost(new URL(target.url).hostname, signal)
      else await smtpAddress(target.host, signal)
      return encryptText(JSON.stringify(target), this.key())
    } catch { throw new InvalidNotification() }
  }
  async send(task: Task, signal: AbortSignal) {
    signal.throwIfAborted()
    const t = parse(task.channel.kind, JSON.parse(decryptText(task.ciphertext, this.key())))
    const body = JSON.stringify(task.message)
    if ('url' in t) {
      return withProbeResponse(t.url, {
        method: 'POST', signal, body, redirect: 'manual',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': task.message.key },
      }, async response => {
        if (!response.ok) throw new Error('Rejected')
      })
    }

    const address = await smtpAddress(t.host, signal)
    signal.throwIfAborted()
    // 复用 mailparser 已锁定的 SMTP 实现，使用独立凭据。
    const require = createRequire(import.meta.url)
    const mailer = createRequire(require.resolve('mailparser'))('nodemailer')
    const socket = connect({ host: address, port: 465, servername: isIPv4(t.host) ? undefined : t.host, rejectUnauthorized: true })
    const cancel = () => socket.destroy(new Error('Aborted'))
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await once(socket, 'secureConnect')
      signal.throwIfAborted()
      const transport = mailer.createTransport({
        host: address, port: 465, secure: true, auth: { user: t.user, pass: t.password },
        getSocket: (_: unknown, done: (err: null, opts: object) => void) => done(null, { connection: socket, secured: true }),
        disableFileAccess: true, disableUrlAccess: true, name: 'pinfolio.local',
      })
      await transport.sendMail({ from: t.from, to: t.to, subject: 'Pinfolio / ' + task.message.event, text: body })
    } finally {
      signal.removeEventListener('abort', cancel)
      socket.destroy()
    }
  }
}
