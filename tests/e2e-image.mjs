// 便签图片：粘贴 / 拖拽 / 选文件 → 上传 → 正文 Markdown → 渲染 → 灯箱 → 删除回收。
// 数据全在隔离实例里（tests/run.mjs 起的那份），不碰 data/pinboard.db。
import { BASE } from './env.mjs'
import { CHROME as exe } from '../tools/chrome-path.mjs'
import { login } from './login.mjs'
import { chromium } from 'playwright-core'
import { request as httpRequest } from 'node:http'

const fails = []
const ok = (name, cond) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name)
  if (!cond) fails.push(name)
}

// 1×1 的 PNG（67 字节，够 sniffImage 认出来）
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const marker = 'E2E图片-' + Date.now()

// ---------- 接口层 ----------
// 上传必须带 x-pinfolio-upload: 1（服务端放行非 JSON 请求体的唯一凭据，也是 CSRF 防线）
const UP_HEADERS = { 'x-pinfolio-upload': '1' }
const up = (body, type, headers = {}) =>
  fetch(BASE + '/api/attachments', { method: 'POST', headers: { ...UP_HEADERS, 'Content-Type': type, ...headers }, body })

const r1 = await up(PNG, 'image/png')
const up1 = r1.ok ? await r1.json() : null
ok('POST /api/attachments 收下 PNG', r1.status === 201 && !!up1 && up1.mime === 'image/png')
ok('上传返回可直接用的 url', !!up1 && up1.url === '/api/attachments/' + up1.id)
ok('上传返回字节数', !!up1 && up1.bytes === PNG.length)

const img = await fetch(BASE + '/api/attachments/' + up1.id)
const imgBuf = Buffer.from(await img.arrayBuffer())
ok('GET 取回原图字节', img.ok && imgBuf.equals(PNG))
ok('GET 的 Content-Type 是图片', (img.headers.get('content-type') || '').startsWith('image/png'))
ok('GET 带 immutable 长缓存', (img.headers.get('cache-control') || '').includes('immutable'))

// SVG / 纯文本不再被拒：它们按「普通文件」收下，但**永远不 inline**（Content-Disposition: attachment + nosniff）
const rSvg = await up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml')
const svgUp = rSvg.ok ? await rSvg.json() : null
ok('SVG 当普通文件收下（kind=file）', rSvg.status === 201 && !!svgUp && svgUp.kind === 'file')
const svgGet = await fetch(BASE + '/api/attachments/' + svgUp.id)
ok('SVG 取回时不是 image/svg+xml', !(svgGet.headers.get('content-type') || '').includes('svg'))
ok('SVG 取回时强制下载 + nosniff',
  (svgGet.headers.get('content-disposition') || '').startsWith('attachment') &&
    (svgGet.headers.get('x-content-type-options') || '') === 'nosniff')

const rText = await up(Buffer.from('hello world, definitely not an image at all'), 'text/plain')
ok('纯文本当普通文件收下', rText.status === 201)
ok('空文件 400', (await up(Buffer.alloc(0), 'image/png')).status === 400)
// 单文件上限 1 GB（2026-12-19 起）：101 MB 真的收下（以前 100 MB 就会被 413 挡）
const big = Buffer.alloc(101 * 1024 * 1024)
PNG.copy(big)
ok('101 MB 能传（上限已抬到 1 GB）', (await up(big, 'image/png')).status === 201)
// 声明体积超限就地 413（1 GB 上限；body 不读完就给答复）——只声明 Content-Length，没必要真发 1 GB
const rTooBig = await new Promise((resolve, reject) => {
  const u = new URL(BASE + '/api/attachments')
  const req = httpRequest(
    {
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        ...UP_HEADERS,
        'Content-Type': 'image/png',
        'Content-Length': String(1024 * 1024 * 1024 + 1),
        ...(process.env.PINBOARD_TOKEN ? { Authorization: 'Bearer ' + process.env.PINBOARD_TOKEN } : {}),
      },
    },
    (res) => { res.resume(); resolve(res.statusCode) },
  )
  req.on('error', reject)
  req.end()
})
ok('超过 1 GB 给 413', rTooBig === 413)
ok('不存在的 id 给 404', (await fetch(BASE + '/api/attachments/99999999')).status === 404)
ok('缺标记头的上传给 400',
  (await fetch(BASE + '/api/attachments', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG })).status === 400)

// 手写一条带图的便签（模拟「图是别的客户端传的」），后面用来验渲染与回收
const apiNote = await (await fetch(BASE + '/api/notes', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ content: marker + ' 接口建的\n\n![](/api/attachments/' + up1.id + ')' }),
})).json()
ok('正文引用图片的便签能建', !!apiNote.id)

// ---------- 界面层 ----------
const browser = await chromium.launch({ executablePath: exe })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'zh-CN' })
const page = await ctx.newPage()
const errors = []
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()) })
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
page.on('dialog', (d) => d.accept())

await login(page)
await page.goto(BASE + '/notes', { waitUntil: 'networkidle' })

// 选文件上传
await page.setInputFiles('.composer input[type=file]', { name: '截图.png', mimeType: 'image/png', buffer: PNG })
await page.waitForFunction(() => {
  const ta = document.querySelector('.composer textarea')
  return !!ta && /\/api\/attachments\/\d+/.test(ta.value)
}, null, { timeout: 15000 })
const draft = await page.inputValue('.composer textarea')
ok('选文件后正文插入了 Markdown', /!\[\]\(\/api\/attachments\/\d+\)/.test(draft))

// 上传队列（UploadTray）：传完的条目留在输入框下面，标「已上传」；✕ 只移除条目，不动正文
const doneItem = page.locator('.upload-tray .upload-item.is-done').first()
ok('上传完成后列表里有这条附件', (await doneItem.count()) === 1)
ok('条目显示文件名', (await doneItem.innerText()).includes('截图.png'))
ok('条目显示「已上传」', (await doneItem.innerText()).includes('已上传'))
await doneItem.locator('.upload-x').click()
await page.waitForFunction(() => !document.querySelector('.upload-tray .upload-item'), null, { timeout: 5000 })
ok('点 ✕ 只移除列表条目，正文引用还在', /\/api\/attachments\/\d+/.test(await page.inputValue('.composer textarea')))

// 传得慢的时候能看见进度条：用 route 卡住这次 POST，断言中间态后再放行
let releaseUpload
const gate = new Promise((r) => { releaseUpload = r })
await page.route('**/api/attachments*', async (route) => {
  if (route.request().method() !== 'POST') return route.continue()
  await gate
  await route.continue()
})
await page.setInputFiles('.composer input[type=file]', { name: '慢图.png', mimeType: 'image/png', buffer: PNG })
await page.waitForSelector('.upload-tray .upload-item.is-uploading', { timeout: 5000 })
const slowItem = page.locator('.upload-tray .upload-item.is-uploading').first()
ok('上传中条目显示进度条', (await slowItem.locator('.upload-bar i').count()) === 1)
ok('上传中条目显示百分比', /\d+%/.test(await slowItem.locator('.upload-state').innerText()))
releaseUpload()
await page.waitForFunction(() => {
  const ta = document.querySelector('.composer textarea')
  return !!ta && (ta.value.match(/\/api\/attachments\//g) || []).length >= 2
}, null, { timeout: 15000 })
ok('放行后传完并插入 Markdown', (await page.inputValue('.composer textarea')).match(/\/api\/attachments\//g).length === 2)
await page.unroute('**/api/attachments*')

// 粘贴上传（模拟剪贴板里的图）
const pasteMarker = marker + ' 粘贴'
await page.fill('.composer textarea', pasteMarker + ' ')
await page.evaluate(async (b64) => {
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  const dt = new DataTransfer()
  dt.items.add(new File([arr], 'paste.png', { type: 'image/png' }))
  const ta = document.querySelector('.composer textarea')
  ta.focus()
  ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
}, PNG.toString('base64'))
await page.waitForFunction((m) => {
  const ta = document.querySelector('.composer textarea')
  return !!ta && ta.value.includes(m) && /\/api\/attachments\/\d+/.test(ta.value)
}, pasteMarker, { timeout: 15000 })
ok('粘贴图片后正文插入了 Markdown', /\/api\/attachments\/\d+/.test(await page.inputValue('.composer textarea')))

await page.click('.composer button.btn-primary')
await page.waitForTimeout(900)
ok('保存便签后上传列表清空', (await page.locator('.upload-tray .upload-item').count()) === 0)

const card = page.locator('.note', { hasText: pasteMarker }).first()
ok('带图便签出现在列表', await card.count() === 1)
const cardImg = card.locator('.note-body img').first()
ok('便签里的图渲染成 <img>', await card.locator('.note-body img').count() === 1)
const src = await cardImg.getAttribute('src')
// 存进正文的是部署无关的 /api/attachments/<id>；渲染时再按 API_BASE 补前缀（公网是 /pinfolio/api），
// 开发态（API_BASE = /api）重写后仍是同一串，所以这里只断言「本站绝对路径 + 指向图片接口」
ok('图片地址是本站的 /api/attachments/<id>', !!src && /\/api\/attachments\/\d+$/.test(src) && !/^https?:/.test(src))
ok('图片真的加载出来了（naturalWidth > 0）', await cardImg.evaluate((el) => el.complete && el.naturalWidth > 0))

// 灯箱
await cardImg.click()
await page.waitForTimeout(300)
ok('点图打开灯箱', await page.locator('.lightbox img').count() === 1)
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
ok('Esc 关闭灯箱', await page.locator('.lightbox').count() === 0)

// 行内编辑里也能加图
await card.locator('button[title="编辑"]').click()
await page.waitForTimeout(250)
await page.setInputFiles('.note input[type=file]', { name: 'second.png', mimeType: 'image/png', buffer: PNG })
await page.waitForFunction(() => {
  const ta = document.querySelector('.note textarea')
  return !!ta && (ta.value.match(/\/api\/attachments\//g) || []).length === 2
}, null, { timeout: 15000 })
ok('行内编辑里插图成功', ((await page.inputValue('.note textarea')).match(/\/api\/attachments\//g) || []).length === 2)
await page.click('.note button.btn-primary')
await page.waitForTimeout(800)
ok('保存后两张图都在', await card.locator('.note-body img').count() === 2)

// 拖拽上传（新便签）
const dropMarker = marker + ' 拖拽'
await page.fill('.composer textarea', dropMarker + ' ')
await page.evaluate(async (b64) => {
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  const dt = new DataTransfer()
  dt.items.add(new File([arr], 'drop.png', { type: 'image/png' }))
  const box = document.querySelector('.composer')
  box.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }))
  box.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
}, PNG.toString('base64'))
await page.waitForFunction((m) => {
  const ta = document.querySelector('.composer textarea')
  return !!ta && ta.value.includes(m) && /\/api\/attachments\/\d+/.test(ta.value)
}, dropMarker, { timeout: 15000 })
ok('拖拽图片后正文插入了 Markdown', /\/api\/attachments\/\d+/.test(await page.inputValue('.composer textarea')))

// 清空草稿，别把这条留在库里
await page.fill('.composer textarea', '')

// ---------- 回收 ----------
const notes = await (await fetch(BASE + '/api/notes?archived=all')).json()
const ids = new Set()
for (const n of notes) {
  if (!n.content.includes(marker)) continue
  for (const m of n.content.matchAll(/\/api\/attachments\/(\d+)/g)) ids.add(Number(m[1]))
  await fetch(BASE + '/api/notes/' + n.id, { method: 'DELETE' })
}
ok('删掉便签后它的图也回收了', ids.size > 0 && (await fetch(BASE + '/api/attachments/' + [...ids][0])).status === 404)
await fetch(BASE + '/api/notes/' + apiNote.id, { method: 'DELETE' })

console.log('ERRORS:', errors.length ? JSON.stringify(errors, null, 1) : 'none')
await browser.close()

if (fails.length) {
  console.log('\nFAILED (' + fails.length + ')：' + fails.join(' | '))
  process.exit(1)
}
