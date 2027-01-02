import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

// 暂扣已读完的真实 JSON，让取消请求后仍可能到达的响应进入前端处理逻辑。
async function holdNextPage(page) {
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = async (...args) => {
      const response = await fetch(...args)
      if (/\/views\/\d+\/results\?.*cursor=/.test(response.url)) {
        window.fetch = fetch
        const body = await response.json()
        response.json = () => new Promise(resolve => { window.releasePage = () => resolve(body) })
      }
      return response
    }
  })
}

async function releasePage(page) {
  await page.evaluate(() => {
    window.releasePage()
    delete window.releasePage
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
}

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => { if (msg.text().includes('same key')) errors.push(msg.text()) })
  await login(page, BASE, { pin: false })
  const api = async (path, data, method = 'POST') => {
    const r = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(r.ok(), method + ' ' + path + ' ' + r.status())
    return r.json()
  }
  const panel = page.locator('.sv-results')
  const titles = panel.locator('.sv-result-title')
  const more = panel.getByRole('button', { name: /加载更多|Load more/ })
  const refresh = panel.locator('.sv-results-head button')
  const select = view => page.locator(`.sv-chip[title="${view.name}"]`).click()
  const expectRows = async (expected, total = expected.length) => {
    await titles.nth(expected.length - 1).waitFor()
    assert.deepEqual(await titles.allTextContents(), expected)
    assert.ok((await panel.locator('.sv-results-head').innerText()).includes('共 ' + total + ' 条'))
    assert.equal(await more.count(), Number(expected.length < total))
  }
  const conflict = async (english = false) => {
    const response = page.waitForResponse(r => r.url().includes('cursor=') && r.url().includes('/results?'))
    await more.click()
    const r = await response
    assert.equal(r.status(), 409)
    assert.equal((await r.json()).code, 'view_cursor_stale')
    const alert = panel.getByRole('alert')
    await alert.getByText(english ? /date range changed/ : /日期范围已变化/).waitFor()
    assert.equal(await titles.count(), 0)
    assert.equal(await more.count(), 0)
    assert.doesNotMatch(await panel.innerText(), /共 \d+ 条/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2))
    await alert.getByRole('button', { name: english ? 'Refresh list' : '刷新列表' }).click()
  }

  let requests = 0
  page.on('request', r => { if (r.url().includes('/results?') && r.url().includes('cursor=')) requests++ })
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const q = 'SV37-' + width + '-'
    const task = n => api('tasks', { title: q + n })
    const tasks = [], notes = []
    for (let i = 1; i <= 25; i++) {
      tasks.push(await task(i))
      notes.push(await api('notes', { content: `# ${q + i}\n正文` }))
    }
    const view = (resourceKind, sort, filter = { q }) =>
      api('views', { name: q + resourceKind + sort, resourceKind, filter, sort })
    const latest = await view('task', 'newest')
    const queue = await view('task', 'queue', { q, statuses: ['todo'] })
    const note = await view('note', 'newest')
    const descending = n => Array.from({ length: n }, (_, i) => q + (n - i))
    const checkAll = async expected => {
      await expectRows(expected.slice(0, 20), expected.length)
      await more.click()
      await expectRows(expected)
    }

    await page.goto(BASE + '/tasks')
    await select(latest)
    await expectRows(descending(25).slice(0, 20), 25)
    await task(26)
    await conflict()
    await checkAll(descending(26))

    await select(queue)
    await expectRows(descending(26).slice(0, 20), 26)
    const promoted = await api('tasks/' + tasks[0].id, { version: tasks[0].version, priority: 'high' }, 'PATCH')
    await conflict()
    await expectRows([q + 1, ...descending(26).slice(0, 19)], 26)
    await api('tasks/' + tasks[0].id, { version: promoted.version, status: 'doing' }, 'PATCH')
    await conflict()
    await checkAll(descending(26).slice(0, -1))

    // 同一事件循环内双击，仅发一次续页。刷新或切换后迟到的响应不能追加。
    for (const switching of [false, true]) {
      await select(latest)
      if (switching) await refresh.click()
      const total = switching ? 27 : 26
      await expectRows(descending(total).slice(0, 20), total)
      await holdNextPage(page)
      const before = requests
      await more.evaluate(el => { el.click(); el.click() })
      await page.waitForFunction(() => !!window.releasePage)
      assert.equal(requests, before + 1)
      if (switching) await select(queue)
      else { await task(27); await refresh.click() }
      await expectRows(descending(27).slice(0, 20), switching ? 26 : 27)
      await releasePage(page)
      await expectRows(descending(27).slice(0, 20), switching ? 26 : 27)
    }
    const renamed = q + 'edited'
    await api('views/' + queue.id, { version: queue.version, name: renamed, sort: 'newest', filter: { q: q + 27 } }, 'PATCH')
    await conflict()
    await expectRows([q + 27])
    await page.locator(`.sv-chip.is-active[title="${renamed}"]`).waitFor()
    await page.locator('.sv-active-meta').getByText('最新创建').waitFor()

    await page.goto(BASE + '/notes')
    await select(note)
    await expectRows(descending(25).slice(0, 20), 25)
    await api('notes/' + notes[24].id, undefined, 'DELETE')
    await conflict()
    await checkAll(descending(24))
    console.log(`[e2e-view-paging] ${width}px: 25→26 tasks, 25→24 notes, priority, filter, double click, late responses, remote edit OK`)

    if (width === 390) {
      await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
      await page.reload()
      await select(note)
      await more.waitFor()
      await api('notes', { content: `# ${q + 26}\nbody` })
      await conflict(true)
      await titles.first().waitFor()
      assert.equal(await titles.first().textContent(), q + 26)
    }
  }

  // #635 P2-3 回归：未命名便签在保存视图结果中只显示安全标题（中文「无标题」/ 英文「Untitled」），
  // 不拿正文首行充当标题，且含秘密链接/口令时不泄露原文。
  const sq = 'SV635-'
  const secret = 'SYNTHETICVIEWSECRET' + Date.now()
  await api('notes', { content: `${sq}plain-first-line\nsecond-line` })
  await api('notes', { content: `${sq} https://example.invalid/reset?token=${secret}\npassword: ${secret}` })
  const safeView = await api('views', {
    name: sq + 'safe', resourceKind: 'note', filter: { q: sq }, sort: 'newest',
  })
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'zh'))
  await page.reload()
  await select(safeView)
  await titles.nth(1).waitFor()
  assert.deepEqual(await titles.allTextContents(), ['无标题', '无标题'])
  const zhText = await panel.innerText()
  assert.doesNotMatch(zhText, new RegExp(secret))
  assert.doesNotMatch(zhText, /example\.invalid/)
  assert.match(zhText, /\[链接已脱敏\]/)
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.reload()
  await select(safeView)
  await titles.nth(1).waitFor()
  assert.deepEqual(await titles.allTextContents(), ['Untitled', 'Untitled'])
  const enText = await panel.innerText()
  assert.doesNotMatch(enText, new RegExp(secret))
  assert.doesNotMatch(enText, /example\.invalid/)
  assert.match(enText, /\[redacted link\]/)
  console.log('[e2e-view-paging] #635 P2-3 safe note title & redaction regression OK (zh/en)')
  assert.deepEqual(errors, [])
  console.log('[e2e-view-paging] ALL PASSED')
} finally {
  await browser.close()
}
