import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type State = 'pending' | 'uncertain' | 'conflict' | 'rejected'
type Input = { content: string; incident: string; pinned: boolean }
type Draft = Input & { id: string; state: State }
type Cipher = Pick<Electron.SafeStorage, 'encryptString' | 'decryptString' | 'isEncryptionAvailable'>
type Request = (url: string, init: RequestInit) => Promise<Response>

function valid(input: Input) {
  return typeof input?.content === 'string' && !!input.content.trim() &&
    typeof input.pinned === 'boolean' && typeof input.incident === 'string' &&
    (!input.incident || (/^[1-9]\d*$/.test(input.incident) &&
      Number.isSafeInteger(Number(input.incident)) && input.content.trim().length <= 4000))
}

// 按服务地址和部署前缀隔离加密文件，不保存凭据。
export function openDrafts(dir: string, target: string, cipher: Cipher, request: Request) {
  const url = new URL(target)
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('Invalid service')
  const base = url.origin + url.pathname.replace(/\/+$/, '')
  const file = join(dir, 'drafts-v1-' + createHash('sha256').update(base).digest('hex') + '.bin')
  if (!cipher.isEncryptionAvailable()) throw Error('No secure storage')
  let items: Draft[] = []
  if (existsSync(file)) {
    const data = JSON.parse(cipher.decryptString(readFileSync(file)))
    if (data.base !== base || !Array.isArray(data.items) || !data.items.every((d: Draft) =>
      valid(d) && typeof d.id === 'string' && ['pending', 'uncertain', 'conflict', 'rejected'].includes(d.state)
    )) throw Error('Invalid draft file')
    items = data.items
  }

  function commit(next: Draft[]) {
    const bytes = cipher.encryptString(JSON.stringify({ base, items: next }))
    writeFileSync(file + '.tmp', bytes, { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
    items = next
  }

  let connection: 'unknown' | 'online' | 'offline' | 'login' | 'storage' = 'unknown'
  let busy = false
  let sending = ''
  function status(after = '') {
    const reviews = items.filter(d => d.state !== 'pending' && d.id !== sending)
    const index = reviews.findIndex(d => d.id === after)
    return { connection, busy, count: items.length, review: reviews[index + 1] ?? reviews[0] }
  }

  // 只允许替换或删除待核对项，不能改动在途请求。
  function save(input: Input | null, replace = '') {
    if (replace) {
      const draft = items.find(d => d.id === replace)
      if (!draft || draft.state === 'pending' || draft.id === sending) throw Error('Stale draft')
      if (input && Boolean(draft.incident) !== Boolean(input.incident)) throw Error('Invalid draft type')
    }
    const next = items.filter(d => d.id !== replace)
    if (input !== null) {
      if (!valid(input)) throw Error('Invalid draft')
      next.push({ id: randomUUID(), state: 'pending', incident: input.incident,
        pinned: !input.incident && input.pinned, content: input.content.trim() })
    }
    commit(next)
  }

  function api(path: string, body?: object) {
    return request(base + '/api/' + path, {
      credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
  }

  async function submit(d: Draft): Promise<State | 'done'> {
    const path = 'incidents/' + d.incident
    const res = d.incident
      ? await api(path + '/note', { content: d.content })
      : await api('notes', { content: d.content, pinned: d.pinned })
    if (res.status === 401) {
      connection = 'login'
      return 'pending'
    }
    if (res.status === 429) {
      connection = 'offline'
      return 'pending'
    }
    if (res.status >= 400 && res.status < 500) return 'rejected'
    if (!res.ok) throw Error('No confirmation')
    const result = await res.json()
    if (!d.incident) return res.status === 201 && Number.isSafeInteger(result.id) && result.id > 0
      ? 'done' : 'uncertain'
    // POST 成功也可能只是返回另一客户端先关联的便签，须回读核对。
    const detail = await api(path)
    if (!detail.ok) throw Error('Cannot verify')
    const { note } = await detail.json()
    const expected = d.content.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC').trim()
    return note && Number.isSafeInteger(result.noteId) && result.noteId > 0 &&
      note.id === result.noteId && note.content === expected ? 'done' : 'conflict'
  }

  function update(id: string, state: State | 'done') {
    commit(state === 'done' ? items.filter(d => d.id !== id)
      : items.map(d => d.id === id ? { ...d, state } : d))
  }

  async function sync(probe = false) {
    if (busy || (!probe && !items.some(d => d.state === 'pending'))) return
    busy = true
    try {
      try {
        const auth = await api('auth/state')
        if (!auth.ok) throw Error('Unavailable')
        const state = await auth.json()
        if (state.authed !== true || state.demo) {
          connection = 'login'
          return
        }
        connection = 'online'
      } catch {
        connection = 'offline'
        return
      }
      while (connection === 'online') {
        const d = items.find(item => item.state === 'pending')
        if (!d) break
        sending = d.id
        // 普通便签没有幂等键，发出前先落盘待核对状态，防止崩溃重启后重复提交。
        if (!d.incident) update(d.id, 'uncertain')
        let result: State | 'done'
        try {
          result = await submit(d)
        } catch {
          connection = 'offline'
          break
        }
        update(d.id, result)
        if (result === 'pending') break
      }
    } catch {
      connection = 'storage'
    } finally {
      sending = ''
      busy = false
    }
  }
  return { status, save, sync }
}
