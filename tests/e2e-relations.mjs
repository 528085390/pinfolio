import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1280, height: 860 } })
  page.setDefaultTimeout(10000)
  const errors = []
  const requests = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', r => {
    if (r.url().includes('/api/relations')) requests.push(r.method())
  })
  await login(page)
  const tag = 'rel-' + Date.now()
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true })
  async function api(path, data, method = data ? 'POST' : 'GET') {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data })
    assert.ok(res.ok(), method + ' ' + path.split('/')[0] + ' ' + res.status())
    return res.json()
  }
  const response = path => page.waitForResponse(r => r.url().endsWith('/api/' + path) && r.request().method() === 'POST')
  const drawer = page.locator('.drawer')
  const save = async () => {
    await button('保存', drawer).click()
    await drawer.waitFor({ state: 'hidden' })
  }
  await page.goto(BASE + '/monitors')
  await button('新建').click()
  await button('Push').click()
  await drawer.locator('input[name=name]').fill(tag)
  const monitor = response('monitors')
  await button('创建观测项').click()
  const mid = (await (await monitor).json()).monitor.id
  await page.goto(BASE + '/services')
  await button('加服务器', page.locator('.svc-bar-actions')).click()
  const fields = drawer.getByPlaceholder('例如 app-server')
  await fields.first().fill('rel-host')
  await fields.last().fill('Relation Host')
  await drawer.getByPlaceholder('203.0.113.2').fill('127.0.0.1')
  await save()
  for (const id of ['rel-a','rel-b']) {
    await button('加服务',page.locator('.svc-bar-actions')).click()
    await drawer.getByPlaceholder('例如 wbapi').fill(id)
    await drawer.getByPlaceholder('例如 网关 API').fill('同名服务')
    await save()
  }
  await api('services/deploys',{ service: 'rel-b', server: 'rel-host', monitor: [mid], path: '/opt/test', runtime: 'local' })

  // 合成历史记录，只用隔离会话。分页需要先翻过 20 个匹配项。
  const oldest = await api('notes',{ content: tag + ' history 0' })
  for (let i=1; i<=500; i+=10)
    await Promise.all(Array.from({ length: 10 },(_,j) => api('notes',{ content: tag + ' history ' + (i+j) })))
  for (let i=0; i<60; i+=10)
    await Promise.all(Array.from({ length: 10 },(_,j) => api('tasks',{ title: tag + ' task ' + (i+j) })))
  const history = await api('relations/candidates?kind=note&q=' + tag)
  assert.equal(history.items.length,20)
  let cursor = history.nextCursor
  let pages = 1
  let end = history
  while (cursor && pages < 30) {
    end = await api('relations/candidates?kind=note&q=' + tag + '&cursor=' + cursor)
    cursor = end.nextCursor
    pages++
  }
  assert.equal(pages,26)
  assert.equal(end.items.at(-1).stableRef.id,oldest.id)
  console.log('PASS 501 historical notes, 60 tasks, oldest note on page', pages)

  await page.goto(BASE + '/notes')
  await page.locator('.composer textarea').fill(tag + ' manual')
  const created = response('notes')
  await page.locator('.composer textarea').press('Control+Enter')
  const note = await (await created).json()
  const card = page.locator('article.note').filter({ hasText: tag + ' manual' })
  await card.waitFor()
  await page.goto(BASE + '/projects')
  await button('新建项目').click()
  await page.getByPlaceholder('项目名称').fill(tag)
  const added = response('projects')
  await button('保存项目').click()
  const project = await (await added).json()
  for (const [kind,id] of [['service','rel-b'],['note',note.id]])
    await api('projects/' + project.id + '/links',{ kind,id })

  await page.goto(BASE + '/notes')
  const panel = card.locator('.rel-panel')
  await panel.waitFor()
  assert.equal(requests.length,0)
  const cdp = await page.context().newCDPSession(page)
  const heap = async () => Math.round((await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576 * 10) / 10
  const before = await heap()
  await panel.locator('.rel-toggle').click()
  await panel.locator('.rel-row button',{ hasText: tag }).waitFor()
  assert.equal(requests.length,1)
  const timing = await page.evaluate(() => {
    const entry = performance.getEntriesByType('resource').find(e => e.name.includes('/api/relations?'))
    return { ms: Math.round(entry.duration), bytes: entry.decodedBodySize }
  })
  await button('关联资源',panel).click()
  const matches = panel.getByLabel('选择匹配项')
  await matches.locator('option[value="rel-b"]').waitFor({ state: 'attached' })
  assert.equal(await matches.locator('option').filter({ hasText: '同名服务' }).count(),2)
  assert.match(await matches.locator('option[value="rel-b"]').innerText(), /rel-host/)
  await matches.selectOption('rel-b')
  await button('选择对象',panel).click()
  await panel.getByLabel('关系类型').selectOption('documents')
  await button('确认关联',panel).click()
  const target = panel.locator('.rel-row button',{ hasText: 'rel-b' })
  await target.waitFor()
  assert.deepEqual(requests,['GET','GET','POST','GET'])
  console.log('PASS desktop collapsed=0 expanded=1 through create=' + requests.length,
    JSON.stringify({ ...timing, heapMiB: [before,await heap()] }))
  await target.click()
  await drawer.getByPlaceholder('例如 wbapi').waitFor()
  assert.equal(await drawer.getByPlaceholder('例如 wbapi').inputValue(),'rel-b')
  await drawer.getByPlaceholder('例如 网关 API').fill('改名服务')
  await save()
  await page.goto(BASE + '/notes')
  await panel.locator('.rel-toggle').click()
  await panel.locator('.rel-row button',{ hasText: '改名服务' }).click()
  const reverse = drawer.locator('.rel-panel')
  await reverse.locator('.rel-toggle').click()
  await reverse.getByText('部署关系').waitFor()
  await reverse.getByText('观测配置').waitFor()
  // 未命名便签在关系列表使用安全标题「无标题」，不再显示正文首行
  await reverse.locator('.rel-row button',{ hasText: '无标题' }).click()
  const preview = page.locator('.modal .rel-panel')
  await preview.locator('.rel-toggle').click()
  await preview.locator('.rel-row button',{ hasText: '项目 #' }).click()
  await page.locator('.proj-head',{ hasText: tag }).waitFor()
  console.log('PASS rename, reverse navigation, project, deployment and monitor')
  await page.setViewportSize({ width: 390,height: 844 })
  await page.goto(BASE + '/notes')
  await panel.locator('.rel-toggle').click()
  await button('关联资源',panel).click()
  await panel.getByLabel('资源类型').selectOption('note')
  await panel.getByLabel('搜索名称、ID 或片段').fill(tag + ' history')
  await button('加载更多',panel).click()
  await matches.locator('option').nth(40).waitFor({ state: 'attached' })
  await matches.selectOption({ index: 40 })
  await button('选择对象',panel).click()
  await panel.getByLabel('关系类型').selectOption('references')
  await panel.getByLabel('关系方向').selectOption('1')
  assert.ok(await panel.evaluate(n => n.scrollWidth <= n.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth))
  await button('确认关联',panel).click()
  await panel.locator('.rel-row button',{ hasText: '← 便签' }).waitFor()
  await panel.locator('.rel-row',{ hasText: '改名服务' }).getByText('移除人工关联').click()
  await panel.getByText('关联已移除').waitFor()
  assert.equal((await api('projects/' + project.id)).links.length,2)
  const svc = await api('relations?kind=service&id=rel-b')
  assert.deepEqual(svc.items.map(i => i.relationship).sort(),['deployment','membership','monitoring'])
  assert.deepEqual(errors,[])
  console.log('PASS 390px chooser, paging, direction, unlink and intact source records')
} finally { await browser.close() }
