// 由 smoke.mjs 打包后在独立 Electron 进程运行，使用实际浮窗、预加载桥和系统密钥。
import { app, BrowserWindow, safeStorage, session } from 'electron'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createQuickNoteWindow } from '../../desktop/quick-note.ts'
import { openDrafts } from '../../desktop/drafts.ts'

const dir = process.env.PINFOLIO_SMOKE_PROFILE
app.setPath('userData', dir)

async function run() {
  await app.whenReady()
  const posts = []
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (!req.headers.cookie?.includes('test=ok')) return res.end('{"authed":false}')
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      posts.push([req.url, JSON.parse(body)])
      if (req.url === '/api/notes') {
        started.resolve()
        await release.promise
      }
    }
    res.writeHead(req.url === '/api/notes' ? 201 : 200)
    res.end(JSON.stringify({ authed: true, id: 5, noteId: 6, note: { id: 6, content: 'summary' } }))
  })
  async function listen(port) {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
  }
  await listen(0)
  const port = server.address().port
  const url = 'http://127.0.0.1:' + port
  const ses = session.defaultSession
  await ses.cookies.set({ url, name: 'test', value: 'ok', httpOnly: true, sameSite: 'lax' })
  const open = () => openDrafts(dir, url, safeStorage, (target, init) => ses.fetch(target, init))
  let queue = await open()
  const createWindow = () => createQuickNoteWindow(url, undefined, { BrowserWindow, drafts: queue })
  let win = createWindow()
  const js = script => win.webContents.executeJavaScript(script)
  async function idle() {
    while (queue.status().busy) await sleep(25)
  }
  await once(win.webContents, 'did-finish-load')
  await js('queue.onclick()')
  await idle()
  assert.equal(queue.status().connection, 'online')
  await new Promise(resolve => server.close(resolve))
  await js('queue.onclick()')
  await idle()
  assert.equal(queue.status().connection, 'offline')
  await js('refresh()')
  assert.match(await js('queue.textContent'), /离线.*本地 0/)

  await js("noteInput.value='remove'; submitNote()")
  await js("noteInput.value='memo'; pinnedCheckbox.checked=true; submitNote()")
  await js("mode.value='review'; incident.value='22'; noteInput.value='summary'; submitNote()")
  await idle()
  assert.equal(queue.status().count, 3)
  await js("window.confirm=()=>true; noteInput.value='unsaved'; pending.onclick()")
  assert.equal(await js('preview.open && pendingText.value'), 'remove')
  await js('nextPending.onclick()')
  assert.equal(await js('pendingText.value'), 'memo')
  await js('nextPending.onclick()')
  assert.equal(await js('pendingText.value'), 'summary')
  await js('nextPending.onclick()')
  assert.equal(await js('pendingText.value'), 'remove')
  await js('removePending.onclick()')
  assert.equal(queue.status().count, 2)
  assert.equal(await js('noteInput.value'), 'unsaved')
  assert.equal(await js('saveBtn.getBoundingClientRect().bottom <= innerHeight'), true)
  win.destroy()

  queue = await open()
  assert.equal(queue.status().count, 2)
  win = createWindow()
  await once(win.webContents, 'did-finish-load')
  await js('queue.onclick()')
  await idle()
  await js('pending.onclick()')
  assert.equal(await js('pendingText.value'), 'memo')
  await listen(port)
  await js("window.dispatchEvent(new Event('online'))")
  await started.promise
  await js('refresh()')
  assert.equal(await js('preview.open && removePending.disabled && pendingTitle.textContent'), '发送中')
  await queue.sync()
  release.resolve()
  await idle()
  await queue.sync()
  await js('refresh()')
  assert.equal(await js('preview.open'), false)
  assert.equal((await open()).status().count, 0)
  assert.deepEqual(posts, [
    ['/api/notes', { content: 'memo', pinned: true }],
    ['/api/incidents/22/note', { content: 'summary' }],
  ])
  server.close()
  writeFileSync(join(dir, 'drafts-smoke.ok'), 'ok')
}

app.on('window-all-closed', () => {})
run().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
