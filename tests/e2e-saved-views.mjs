// e2e-saved-views.mjs — Issue #30 / #33 保存视图与自定义首页「我的视图」隔离浏览器验收
// 覆盖：505 便签 + 65 任务合成数据、保存/预览/编辑/置顶到首页、5 条还有更多、跳完整列表、
//       删除标签显示「筛选条件失效」不退化、权限拒绝(401/403)、注入拒绝(400)、
//       桌面双列(1280×860)与手机单列(390×844)编辑/重排、重载持久化与简单请求/内存采样。
import assert from 'node:assert/strict'
import http from 'node:http'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'

function rawRequest(urlStr, opts = {}) {
  const u = new URL(urlStr)
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let data = null
        try { data = JSON.parse(text) } catch { /* ignore */ }
        resolve({ status: res.statusCode, data, text })
      })
    })
    req.on('error', reject)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

const BASE = process.env.E2E_BASE
const TOKEN = process.env.PINBOARD_TOKEN
const PASSWORD = process.env.PINBOARD_PASSWORD || 'e2e-password'
if (!BASE || !TOKEN) {
  console.error('[e2e-saved-views] 必须通过 tests/run.mjs 传入 E2E_BASE 与 PINBOARD_TOKEN')
  process.exit(2)
}

async function api(path, opts = {}) {
  const res = await fetch(BASE + '/api' + path, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  })
  return { status: res.status, data: await res.json().catch(() => null) }
}

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const viewReqCount = { total: 0 }
  page.on('request', (req) => {
    if (req.url().includes('/api/views') || req.url().includes('/api/dashboard')) viewReqCount.total++
  })

  // 1. 登录获取 owner Cookie
  await page.goto(BASE + '/today', { waitUntil: 'networkidle' })
  await page.waitForSelector('input[type="password"]', { timeout: 10000 })
  await page.fill('input[type="password"]', PASSWORD)
  await page.click('button[type="submit"]')
  await page.waitForSelector('.today-page', { timeout: 15000 })

  const cookieHeader = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ')
  const ownerApi = (path, opts = {}) => rawRequest(BASE + '/api' + path, {
    ...opts,
    headers: {
      Cookie: cookieHeader,
      Origin: BASE,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  })

  // 2. 鉴权与注入安全边界（rawRequest 绕过 auth-shim 验证真实无凭据 401）
  const unauthRes = await rawRequest(BASE + '/api/views')
  assert.equal(unauthRes.status, 401, '未登录应 401, got: ' + unauthRes.status)
  assert.equal((await api('/views')).status, 403, 'Bearer Token 访问 /api/views 应 403')
  assert.equal((await ownerApi('/views', {
    method: 'POST',
    body: JSON.stringify({ name: 'bad', resourceKind: 'task', filter: { rawSql: 'DROP TABLE tasks' } }),
  })).status, 400, '未知/注入字段应 400')

  // 3. 合成数据：1 项目 + 1 标签 + 65 任务 + 505 便签，其他记录在浏览器中创建。
  const projRes = await ownerApi('/projects', {
    method: 'POST',
    body: JSON.stringify({ name: 'SV-Holiday', description: 'e2e project' }),
  })
  assert.equal(projRes.status, 201)
  const projectId = projRes.data.id

  const tagRes = await api('/tags', {
    method: 'POST',
    body: JSON.stringify({ name: 'sv-e2e', color: '#b4530a' }),
  })
  assert.ok(tagRes.status === 200 || tagRes.status === 201)
  const tagId = tagRes.data.id

  // 先插目标高优任务（未来 3 天），再批量插 64 条普通任务
  const targetDue = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10)
  const farDue = new Date(Date.now() + 60 * 86400_000).toISOString().slice(0, 10)
  const targetTask = await ownerApi('/tasks', {
    method: 'POST',
    body: JSON.stringify({ title: 'SV-HIGH-TARGET', priority: 'high', dueDate: targetDue }),
  })
  assert.equal(targetTask.status, 201)
  await ownerApi(`/projects/${projectId}/links`, {
    method: 'POST',
    body: JSON.stringify({ kind: 'task', id: targetTask.data.id }),
  })
  for (let i = 0; i < 64; i++) {
    const fill = await ownerApi('/tasks', {
      method: 'POST',
      body: JSON.stringify({ title: `SV-Fill-${i}`, priority: 'low', dueDate: farDue }),
    })
    assert.equal(fill.status, 201)
  }

  // 505 便签：最旧 7 条带 #sv-e2e（确保不在前 500 条）
  for (let i = 0; i < 505; i++) {
    const content = i < 7 ? `SV-NOTE-TAGGED-${i} #sv-e2e` : `SV-NOTE-FILL-${i}`
    const note = await api('/notes', { method: 'POST', body: JSON.stringify({ content }) })
    assert.ok(note.status === 200 || note.status === 201)
  }

  console.log('[e2e-saved-views] seeded 505 notes and 65 tasks')
  // 4. 创建保存视图（任务 + 便签）并挂到首页（便签限制 5 条，应显示还有 2 条）
  const taskView = await ownerApi('/views', {
    method: 'POST',
    body: JSON.stringify({
      name: 'SV Holiday High',
      icon: 'flag',
      resourceKind: 'task',
      filter: { priorities: ['high'], projectId, dueMode: 'relative', duePreset: 'next7d' },
      sort: 'due_desc',
      pinned: true,
    }),
  })
  assert.equal(taskView.status, 201)

  const noteView = await ownerApi('/views', {
    method: 'POST',
    body: JSON.stringify({
      name: 'SV Tagged Notes',
      icon: 'tag',
      resourceKind: 'note',
      filter: { tagIds: [tagId], archived: '0' },
      sort: 'newest',
    }),
  })
  assert.equal(noteView.status, 201)

  const layoutSave = await ownerApi('/dashboard/layout', {
    method: 'PUT',
    body: JSON.stringify({
      version: 1,
      widgets: [
        { viewId: taskView.data.id, layoutOrder: 0, presentation: 'list', limit: 5 },
        { viewId: noteView.data.id, layoutOrder: 1, presentation: 'list', limit: 5 },
      ],
    }),
  })
  assert.equal(layoutSave.status, 200)

  // 5. 桌面 1280×860 验收首页「我的视图」
  viewReqCount.total = 0
  await page.reload({ waitUntil: 'networkidle' })
  await page.waitForSelector('.my-views-grid', { timeout: 10000 })
  await page.waitForSelector('text=SV-HIGH-TARGET', { timeout: 10000 })
  await page.waitForSelector('text=还有 2 条', { timeout: 10000 })

  const cdp = await context.newCDPSession(page)
  const heap = await cdp.send('Runtime.getHeapUsage')
  const colsDesktop = await page.evaluate(() => getComputedStyle(document.querySelector('.my-views-grid')).gridTemplateColumns.split(' ').length)
  assert.equal(colsDesktop, 2, '桌面端「我的视图」应为双列')
  console.log(`[e2e-saved-views] desktop ok: cols=${colsDesktop}, viewReqs=${viewReqCount.total}, heap=${(heap.usedSize / 1048576).toFixed(1)} MiB`)

  // 6. 点击卡片标题打开同查询完整列表（便签 7 条）
  await page.click('.my-view-title:has-text("SV Tagged Notes")')
  await page.waitForSelector('.sv-results', { timeout: 10000 })
  await page.waitForSelector('.sv-results-head:has-text("共 7 条")', { timeout: 10000 })

  async function saveCurrent(name, expected) {
    await page.locator('.sv-bar').getByText('保存当前视图', { exact: true }).click()
    await page.getByLabel('视图名称').fill(name)
    const response = page.waitForResponse(r => r.url().endsWith('/api/views') && r.request().method() === 'POST')
    await page.locator('.sv-form').getByText('保存视图', { exact: true }).click()
    const created = await response
    assert.equal(created.status(), 201)
    const { id } = await created.json()
    const saved = (await ownerApi('/views/' + id)).data
    assert.notEqual(id, expected.id)
    assert.deepEqual(saved.filter, expected.filter, name)
    assert.equal(saved.sort, expected.sort, name)
    await page.locator(`.sv-chip.is-active[title="${name}"]`).waitFor()
    return saved
  }

  async function createInView(kind, view, width, matches = false) {
    const title = `New-${kind}-${width}-${matches}`
    const button = name => page.getByRole('button', { name, exact: true })
    if (kind === 'task') {
      await button('新建任务').click()
      await page.getByLabel('任务标题').fill(matches ? 'SV-Fill-' + title : title)
      if (matches) await page.locator('.task-edit select[name="priority"]').selectOption('low')
      await button('创建任务').click()
    } else if (kind === 'inbox') {
      await page.locator('.ib-capture textarea').fill(title)
      await page.locator('.ib-capture input[aria-label="标题（可选）"]').fill(title)
      if (matches) {
        await page.locator('.ib-capture select').selectOption('high')
        await page.locator('.ib-capture input[aria-label="标签"]').fill('sv')
      }
      await button('收录').click()
    } else if (kind === 'note') {
      await page.locator('.composer textarea').fill(title)
      await button('记下').click()
    } else if (kind === 'asset') {
      await button('登记资产').click()
      await page.locator('.drawer input.input').first().fill(title)
      await page.locator('.drawer button.btn-primary').click()
      await page.locator('.drawer-head', { hasText: '资产详情' }).waitFor()
      await page.keyboard.press('Escape')
    } else {
      await button('新建观测项').click()
      await button('Push').click()
      await page.locator('.monitor-create input[name="name"]').fill(title)
      await button('创建观测项').click()
      await page.locator('.drawer-head', { hasText: 'Push 接入凭据' }).waitFor()
      await page.keyboard.press('Escape')
    }
    const notice = matches ? '已创建，符合当前视图筛选条件' : '已创建但不在当前视图'
    await page.locator('.sv-results [role="status"]', { hasText: notice }).waitFor()
    assert.equal(await page.locator('.sv-chip.is-active').getAttribute('title'), view.name)
    assert.deepEqual((await ownerApi('/views/' + view.id)).data.filter, view.filter)
    assert.equal(await page.locator('.sv-result-title', { hasText: title }).count(), matches ? 1 : 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), kind + ' overflow')
  }

  const sources = [taskView.data, noteView.data]
  for (const [resourceKind, filter, sort] of [
    ['inbox', { priority: 'high', tags: ['sv'] }, 'captured_asc'],
    ['asset', { statuses: ['active'], expiryMode: 'relative', expiryPreset: 'next7d' }, 'expires_desc'],
    ['monitor', { states: ['paused'] }, 'name_asc'],
  ]) {
    const result = await ownerApi('/views', {
      method: 'POST', body: JSON.stringify({ name: 'SV-' + resourceKind, resourceKind, filter, sort }),
    })
    assert.equal(result.status, 201)
    sources.push(result.data)
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 })
    for (const source of sources) {
      const kind = source.resourceKind
      await page.goto(BASE + '/' + (kind === 'inbox' ? kind : kind + 's'))
      await page.locator(`.sv-chip[title="${source.name}"]`).click()
      const copy = await saveCurrent(`Copy-${width}-${kind}`, source)
      await createInView(kind, copy, width)
      if (kind === 'inbox') await createInView(kind, copy, width, true)
      if (kind === 'task') {
        await page.locator('.sv-result-title', { hasText: 'SV-HIGH-TARGET' }).waitFor()
        await page.locator('.sv-chip').getByText('默认列表').click()
        await page.locator('.task-filters').getByLabel('优先级').selectOption('low')
        await page.locator('.task-filters input').fill('SV-Fill')
        const temp = await saveCurrent(`Temp-${width}`, { filter: { priorities: ['low'], q: 'SV-Fill' }, sort: 'newest' })
        await createInView(kind, temp, width, true)
        await page.locator('.sv-results [role="status"] button').click()
        await page.locator('.task-panel h3', { hasText: `SV-Fill-New-task-${width}-true` }).waitFor()
        await page.locator('.task-panel [aria-label="关闭"]').click()

        // 编辑器的旧版本冲突不能静默覆盖，重读版本后由用户明确保存。
        await page.locator('.sv-active-meta [title="编辑"]').click()
        const renamed = temp.name + '-edited'
        await page.getByLabel('视图名称').fill(renamed)
        const concurrent = await ownerApi('/views/' + temp.id, {
          method: 'PATCH', body: JSON.stringify({ version: temp.version, name: temp.name + '-external' }),
        })
        assert.equal(concurrent.status, 200)
        const overwrite = page.locator('.sv-form').getByText('覆盖保存原视图')
        await overwrite.click()
        await page.locator('.sv-form [role="alert"]', { hasText: '其他操作修改' }).waitFor()
        assert.equal((await ownerApi('/views/' + temp.id)).data.name, concurrent.data.name)
        await page.locator('.sv-form').getByText('刷新版本').click()
        await page.locator('.sv-form [role="alert"]', { hasText: '已同步最新版本' }).waitFor()
        await overwrite.click()
        await page.locator(`.sv-chip.is-active[title="${renamed}"]`).waitFor()
      }
    }
    console.log(`[e2e-saved-views] ${width}px: 5 filter/sort copies + temporary task filters, 5 outside + 2 matching creations`)
  }
  await page.goto(BASE + '/notes')
  await page.locator('.sv-chip[title="SV Tagged Notes"]').click()
  await page.waitForSelector('.sv-results-head:has-text("共 7 条")')

  // 7. 删除被引用标签 → 刷新显示「筛选条件失效」且不退化为全库 505 条
  const delTag = await api(`/tags/${tagId}`, { method: 'DELETE' })
  assert.equal(delTag.status, 200)
  await page.click('.sv-results button:has-text("刷新")')
  await page.waitForSelector('.sv-banner.is-error:has-text("筛选条件失效")', { timeout: 10000 })

  // 8. 窄屏 390×844 验收单列、无水平溢出、配置首页布局与重排
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/today', { waitUntil: 'networkidle' })
  await page.waitForSelector('.my-views-grid', { timeout: 10000 })
  const colsMobile = await page.evaluate(() => getComputedStyle(document.querySelector('.my-views-grid')).gridTemplateColumns.split(' ').length)
  assert.equal(colsMobile, 1, '390px 窄屏「我的视图」应为单列')
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(overflow <= 2, `390px 出现水平溢出: ${overflow}px`)

  await page.click('button:has-text("配置首页视图")')
  await page.waitForSelector('.layout-editor-row', { timeout: 10000 })
  await page.click('.layout-editor-row button[aria-label="下移"]')
  await page.selectOption('.layout-editor-row >> nth=0 >> select', 'compact')
  await page.click('button:has-text("保存首页布局")')
  await page.waitForSelector('.my-view-card.is-compact', { timeout: 10000 })

  await page.reload()
  await page.locator('.my-view-card.is-compact').waitFor()
  assert.deepEqual(await page.locator('.my-view-title span').allTextContents(), [noteView.data.name, taskView.data.name])

  // 同位置、同组连续前移，组外已有置顶任务。另一登录会话核对落库顺序。
  for (const width of [1280, 390]) {
    const names = ['A', 'B', 'C'].map(letter => `Move-${width}-${letter}`)
    const group = []
    for (const name of names) {
      const created = await ownerApi('/views', {
        method: 'POST', body: JSON.stringify({
          name, resourceKind: 'task', filter: {}, pinned: width === 390, favorite: true,
        }),
      })
      assert.equal(created.status, 201)
      group.push(created.data)
    }
    await page.setViewportSize({ width, height: 844 })
    await page.goto(BASE + '/tasks')
    const chips = p => p.locator(`.sv-chip[title^="Move-${width}-"]`)
    const left = page.locator('.sv-bar [title="前移"]')
    const right = page.locator('.sv-bar [title="后移"]')
    await chips(page).last().click()
    assert.ok(await right.isDisabled())
    const [a, b, c] = names
    const check = async (p, expected) => {
      await p.waitForFunction(({ width, expected }) =>
        JSON.stringify([...document.querySelectorAll(`.sv-chip[title^="Move-${width}-"]`)].map(el => el.title)) === JSON.stringify(expected),
        { width, expected }, { timeout: 5000 })
    }
    // 邻居被其他会话修改时，必须显示 409 并允许基于刷新后的版本重试。
    const patch = await ownerApi('/views/' + group[1].id, {
      method: 'PATCH', body: JSON.stringify({ version: 1, icon: 'flag' }),
    })
    assert.equal(patch.status, 200)
    const conflict = page.waitForResponse(r => r.url().endsWith('/move'))
    await left.click()
    assert.equal((await conflict).status(), 409)
    await page.locator('.sv-bar [role="alert"]').filter({ hasText: '已变更' }).waitFor()
    await check(page, [a, b, c])
    await left.click()
    await check(page, [a, c, b])
    await left.click()
    await check(page, [c, a, b])
    assert.ok(await left.isDisabled())
    await right.click()
    await check(page, [a, c, b])
    await left.click()
    await check(page, [c, a, b])
    const other = await browser.newPage({ viewport: { width, height: 844 }, locale: 'en-US' })
    other.setDefaultTimeout(10000)
    await other.goto(BASE + '/tasks')
    await other.fill('input[type="password"]', PASSWORD)
    await other.click('button[type="submit"]')
    await check(other, [c, a, b])
    await other.locator('.sv-chip[title="SV Holiday High"]').click()
    assert.ok(await other.locator('.sv-bar [title="Move left"]').isDisabled())
    await other.getByRole('button', { name: 'New task', exact: true }).click()
    await other.getByLabel('Task title').fill('EN-outside-' + width)
    await other.getByRole('button', { name: 'Create task', exact: true }).click()
    await other.locator('.sv-results [role="status"]', { hasText: 'Created, but outside the current view.' }).waitFor()
    await other.close()
    console.log(`[e2e-saved-views] ${width}px: 409, boundaries, C/A/B in new session`)
  }

  const layoutAfterMoves = (await ownerApi('/dashboard/layout')).data
  assert.deepEqual(layoutAfterMoves.widgets.map(w => w.viewId), [noteView.data.id, taskView.data.id])

  // 9. 删除视图后源任务仍完好
  const delView = await ownerApi(`/views/${taskView.data.id}?version=${taskView.data.version}`, { method: 'DELETE' })
  assert.equal(delView.status, 200)
  const checkTask = await ownerApi(`/tasks/${targetTask.data.id}`)
  assert.equal(checkTask.status, 200)
  const finalLayout = (await ownerApi('/dashboard/layout')).data
  assert.deepEqual(finalLayout.widgets.map(w => w.viewId), [noteView.data.id])
  assert.equal(checkTask.data.title, 'SV-HIGH-TARGET')

  assert.deepEqual(errors, [], `控制台出现未预期异常: ${errors.join('; ')}`)
  console.log('[e2e-saved-views] ALL PASSED')
} finally {
  await browser.close()
}
