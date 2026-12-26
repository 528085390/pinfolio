import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type State = 'pending' | 'uncertain' | 'conflict' | 'rejected'
type Input = { content: string; incident: string; pinned: boolean }
type Draft = Input & { id: string; state: State }
type Cipher = Pick<Electron.SafeStorage, 'encryptStringAsync' | 'decryptStringAsync' | 'isAsyncEncryptionAvailable'>
type Request = (url: string, init: RequestInit) => Promise<Response>

function valid(input: Input) {
  return typeof input?.content === 'string' && !!input.content.trim() &&
    typeof input.pinned === 'boolean' && typeof input.incident === 'string' &&
    (!input.incident || (/^[1-9]\d*$/.test(input.incident) &&
      Number.isSafeInteger(Number(input.incident)) && input.content.trim().length <= 4000))
}

// 按服务地址和部署前缀隔离加密文件，不保存凭据。
export async function openDrafts(dir: string, target: string, cipher: Cipher, request: Request, now = Date.now) {
  const url = new URL(target)
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('Invalid service')
  const base = url.origin + url.pathname.replace(/\/+$/, '')
  const file = join(dir, 'drafts-v1-' + createHash('sha256').update(base).digest('hex') + '.bin')
  if (!await cipher.isAsyncEncryptionAvailable()) throw Error('No secure storage')
  let items: Draft[] = []
  if (existsSync(file)) {
    const { result, shouldReEncrypt } = await cipher.decryptStringAsync(readFileSync(file))
    const data = JSON.parse(result)
    if (data.base !== base || !Array.isArray(data.items) || !data.items.every((d: Draft) =>
      valid(d) && typeof d.id === 'string' && ['pending', 'uncertain', 'conflict', 'rejected'].includes(d.state)
    )) throw Error('Invalid draft file')
    items = data.items
    if (shouldReEncrypt) await commit(items)
  }

  async function commit(next: Draft[]) {
    const bytes = await cipher.encryptStringAsync(JSON.stringify({ base, items: next }))
    writeFileSync(file + '.tmp', bytes, { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
    items = next
  }

  // 加密期间允许新操作排队。读取、修改和落盘串行执行，网络请求不占用写锁。
  let tail = Promise.resolve()
  function serial<T>(run: () => Promise<T>) {
    const task = tail.then(run)
    tail = task.then(() => {}, () => {})
    return task
  }

  let connection: 'unknown' | 'online' | 'offline' | 'login' | 'storage' | 'limited' = 'unknown'
  let busy = false
  let sending = ''
  let delay = 0
  let retryAt = 0

  function status(after = '') {
    function next(pending: boolean) {
      const drafts = items.filter(d => (d.state === 'pending') === pending && d.id !== sending)
      return drafts[drafts.findIndex(d => d.id === after) + 1] ?? drafts[0]
    }
    const stillPending = items.some(d => d.id === after && d.state === 'pending')
    return { connection, busy, count: items.length, review: next(false), pending: next(true), sending, stillPending }
  }

  function save(input: Input | null, replace = '') {
    return serial(async () => {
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
      await commit(next)
    })
  }

  function removePending(id: string) {
    return serial(async () => {
      if (sending === id || !items.some(d => d.id === id && d.state === 'pending')) throw Error('Stale draft')
      await update(id, 'done')
    })
  }

  async function api(path: string, body?: object) {
    const response = await request(base + '/api/' + path, {
      credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
    if (response.status === 429) {
      delay = Math.min(delay * 2 || 30_000, 300_000)
      retryAt = now() + delay
      connection = 'limited'
    }
    return response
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
    if (res.status === 429) return 'pending'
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
    return commit(state === 'done' ? items.filter(d => d.id !== id)
      : items.map(d => d.id === id ? { ...d, state } : d))
  }

  async function sync() {
    if (busy || now() < retryAt) return
    busy = true
    try {
      try {
        const auth = await api('auth/state')
        if (auth.status === 429) return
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
      for (;;) {
        const d = await serial(async () => {
          const draft = items.find(item => item.state === 'pending')
          if (!draft) return
          sending = draft.id
          // 普通便签发出前先落盘待核对状态，防止崩溃重启后重复提交。
          if (!draft.incident) await update(draft.id, 'uncertain')
          return draft
        })
        if (!d) {
          delay = 0
          break
        }
        let result: State | 'done'
        try {
          result = await submit(d)
        } catch {
          if (now() >= retryAt) connection = 'offline'
          break
        }
        await serial(() => update(d.id, result))
        sending = ''
        if (result === 'pending') break
        delay = 0
      }
    } catch {
      connection = 'storage'
    } finally {
      sending = ''
      busy = false
    }
  }
  return { status, save, removePending, sync }
}

export type DraftQueue = Awaited<ReturnType<typeof openDrafts>>
