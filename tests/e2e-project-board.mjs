import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce',
    permissions: ['clipboard-read','clipboard-write'] })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await login(page, BASE, { pin: false })
  const api = async (path, data, method = data ? 'POST' : 'GET', key) => {
    const res = await page.request.fetch(BASE + '/api/' + path, { method, data,
      headers: key ? { 'Idempotency-Key': key } : {} })
    assert.ok(res.ok(), method + ' ' + path + ' ' + res.status())
    return res.json()
  }
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const fits = async () => assert.deepEqual(await page.locator(
    '.projects-page,.proj-card,.proj-create,.proj-batch,.proj-progress,.proj-tasks,.task-edit,.composer,.task-filters'
  ).evaluateAll(nodes => nodes.filter(n => n.scrollWidth > n.clientWidth + 1 ||
    n.getBoundingClientRect().right > innerWidth + 1).map(n => n.className)), [])
  const key = 'Board' + Date.now()
  const head = page.locator('.proj-head')
  const tasks = page.locator('.proj-tasks')
  const editor = page.locator('.proj-create')
  const markers = []
  const projectURL = id => BASE + '/projects?project=' + id
  const open = async id => {
    await page.goto(projectURL(id))
    await head.locator('h3', { hasText: '#' + id + ' ·' }).waitFor()
  }
  const lost = async path => {
    await page.route('**/api/' + path, async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      const result = await route.fetch()
      assert.equal(result.status(),201)
      await route.abort('timedout')
    }, { times: 1 })
  }
  await page.goto(BASE + '/projects')
  for (let i = 0; i < 7; i++) {
    const width = i < 4 ? 1280 : 390
    await page.setViewportSize({ width, height: 844 })
    const name = key + '-p' + i
    await button('新建项目').click()
    await page.getByPlaceholder('项目名称').fill(name)
    await page.getByPlaceholder('项目描述').fill('Goal ' + i)
    await button('保存项目').click()
    await head.getByText('Goal ' + i).waitFor()
    const id = Number(new URL(page.url()).searchParams.get('project'))
    assert.ok(id > 0)
    markers.push(id)
    const title = name + '-next'
    await button('新建待办').click()
    await editor.getByLabel('任务标题').fill(title)
    await fits()
    if (i === 2 || i === 6) {
      await page.route('**/api/tasks', r => r.fulfill({ status:400,json:{error:'invalid'} }),{times:1})
      await button('创建任务',editor).click()
      await editor.getByRole('alert').waitFor()
      assert.equal((await api('tasks?projectId=' + id)).total,0)
      assert.equal(await editor.getByLabel('任务标题').inputValue(),title)
    }
    if (i === 0 || i === 4) await lost('tasks')
    await editor.locator('form').evaluate(form => { form.requestSubmit(); form.requestSubmit() })
    if (i === 0 || i === 4) await button('用原键重试', editor).click()
    await tasks.locator('.proj-link-row', { hasText: title }).waitFor()
    await button('新建便签').click()
    const composer = editor.locator('.composer')
    await composer.locator('textarea').fill('## ' + name + '-material')
    const file = { name: name + '.zip', mimeType:'application/zip', buffer:Buffer.from([80,75,3,4,0,255,i,0,10,13]) }
    await composer.locator('input[type=file]').setInputFiles(file)
    await page.waitForFunction(() => document.querySelector('.proj-create textarea')?.value.includes('/api/'))
    await fits()
    if (i === 1 || i === 5) await lost('projects/' + id + '/notes')
    if (i === 0 || i === 4) await api('projects/' + id, { phase: 'Pilot', version: 1 }, 'PATCH')
    await button('记下',composer).click()
    if (i === 1 || i === 5) await button('用原键重试',editor).click()
    if (i === 0 || i === 4) {
      await button('刷新记录',editor).click()
      await head.getByText(/Pilot/).waitFor()
      assert.match(await composer.locator('textarea').inputValue(), /material/)
      await button('记下',composer).click()
    }
    await page.locator('.proj-link-title', { hasText: name + '-material' }).waitFor()
    const detail = await api('projects/' + id)
    assert.equal(detail.counts.note,1)
    assert.equal(detail.counts.task,1)
    assert.equal(detail.taskProgress.todo,1)
    assert.equal((await api('tasks?projectId=' + id)).items[0].title,title)
    const note = await api('notes/' + detail.grouped.note[0].resourceId)
    assert.equal(note.scope,'normal')
    assert.deepEqual(note.projects.map(p => p.id),[id])
    assert.equal(note.attachments.length,1)
    assert.equal(note.attachments[0].bytes,file.buffer.length)
    const download = await page.request.get(BASE + '/api/attachments/' + note.attachments[0].id)
    assert.deepEqual(await download.body(),file.buffer)
    assert.equal((await api('notes?q=' + name + '-material')).length,1)
    await fits()
  }
  assert.equal(new Set(markers).size,7)
  console.log('PASS 7 projects with linked to-dos, uploaded notes, lost responses and 409 drafts')

  const [a,b] = markers
  const prefix = key + '-source-'
  const created = []
  for (let i = 0; i < 505; i++) created.push((await api('notes',{ content: prefix + i })).id)
  const add = async (title, fields = {}) => api('tasks',{ projectId:a, projectVersion:2, title:key + title, ...fields },'POST',randomUUID())
  const doing = await add('-doing')
  await api('tasks/' + doing.id,{ version:1,status:'doing' },'PATCH')
  const review = await add('-review')
  const submit = version => api('tasks/' + review.id + '/submit',{ version,summary:'Check' })
  await submit(1)
  const done = await add('-done')
  await api('tasks/' + done.id + '/approve',{ version:1 })
  const cancelled = await add('-cancelled')
  await api('tasks/' + cancelled.id + '/cancel',{ version:1 })
  await open(a)
  const progress = page.locator('.proj-progress')
  await progress.getByText(/1 \/ 4/).waitFor()
  for (const status of ['todo','doing','in_review','done','cancelled']) {
    assert.match(await progress.locator('[data-status=' + status + ']').innerText(), /1$/)
  }
  const dialog = page.locator('.task-panel')
  const reviewRow = tasks.locator('.proj-link-row', { hasText: key + '-review' }).locator('.proj-task-row')
  await reviewRow.click()
  await dialog.getByLabel('退回理由（必填）').fill('Again')
  await button('退回修改',dialog).click()
  await progress.locator('[data-status=doing]', { hasText:'2' }).waitFor()
  await button('关闭',dialog).click()
  await submit(3)
  await open(a)
  await reviewRow.click()
  await button('验收通过',dialog).click()
  await progress.getByText(/2 \/ 4/).waitFor()
  await button('关闭',dialog).click()
  const urgent = await add('-urgent',{priority:'high',dueDate:'2020-01-01'})
  for (let i=0;i<60;i++) await add('-bulk-' + i)
  console.log('PASS review/reject refresh, five task states, synthetic 505 notes and 66 tasks')

  for (const width of [1280,390]) {
    await page.setViewportSize({ width, height:844 })
    await open(a)
    const started = performance.now()
    await page.locator('.proj-next',{hasText:key + '-urgent'}).waitFor()
    await tasks.getByText('任务 (66)').waitFor()
    const rows = tasks.locator('.proj-link-row')
    await rows.nth(19).waitFor()
    assert.equal(await rows.count(),20)
    await button('加载更多',tasks).click()
    await rows.nth(39).waitFor()
    await tasks.getByLabel('全部状态').selectOption('todo')
    await tasks.getByLabel('全部优先级').selectOption('high')
    await tasks.getByLabel('全部截止时间').selectOption('overdue')
    await tasks.getByLabel('全部负责人').selectOption('owner')
    await tasks.getByText('任务 (1)').waitFor()
    await rows.getByText('#' + urgent.id + ' · ' + key + '-urgent').waitFor()
    console.log('PASS',width,'px queue page 20/66, next 40/66, high overdue 1/66 in',Math.round(performance.now()-started),'ms')
    await button('关联已有资料').click()
    await page.getByLabel('资源类型').selectOption('note')
    const search = page.getByLabel('搜索资源标题或 ID')
    await search.fill(prefix)
    await button('多选').click()
    const boxes = page.locator('.proj-options input')
    await boxes.nth(19).waitFor()
    const first = await boxes.nth(0).locator('..').innerText()
    await boxes.nth(0).check()
    await button('加载更多',page.locator('.proj-picker')).click()
    await boxes.nth(21).check()
    await button('取消多选').click()
    const before = (await api('projects/' + a)).counts.note
    await button('恢复多选').click()
    await page.getByText('已选择 2 项').waitFor()
    await fits()
    const confirm = button('确认关联所选项')
    const linkUrl = BASE + '/api/projects/' + a + '/links'
    const selected = await page.locator('.proj-batch .proj-link-row').evaluateAll(nodes =>
      nodes.map(n => n.textContent.match(/^#(\d+)/)[1]))
    const sent = []
    const conflictOnce = async route => {
      sent.push(route.request().postDataJSON().id)
      if (sent.length === 1) await route.fulfill({status:409,json:{error:'conflict'}})
      else await route.continue()
    }
    await page.route(linkUrl,conflictOnce)
    const rejected = page.waitForResponse(r => r.url() === linkUrl && r.status() === 409)
    await confirm.press('Enter')
    await rejected
    const batch = page.locator('.proj-batch')
    await batch.locator('.proj-warn').waitFor()
    await batch.locator('.proj-badge-ok').waitFor()
    assert.equal((await api('projects/' + a)).counts.note,before+1)
    await confirm.click()
    await batch.locator('.proj-badge-ok').nth(1).waitFor()
    await page.unroute(linkUrl,conflictOnce)
    assert.deepEqual(sent,[...selected,selected[0]])
    assert.equal(await search.inputValue(),prefix)
    assert.equal(await page.getByLabel('资源类型').inputValue(),'note')
    const after = await api('projects/' + a)
    assert.equal(after.counts.note,before+2)
    assert.ok(after.grouped.note.some(n => first.includes('#' + n.resourceId + ' ·')))
    assert.equal((await api('projects/' + b)).counts.note,1)
    await search.fill(prefix + '0')
    await page.locator('.proj-options label',{ hasText:'#' + created[0] + ' ·' }).waitFor()
    await button('复制项目链接').click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()),projectURL(a))
    await page.locator('.proj-list-item',{hasText:key+'-p1'}).click()
    await head.getByText('Goal 1').waitFor()
    await page.reload()
    await head.getByText('Goal 1').waitFor()
    await page.goBack()
    await head.getByText('Goal 0').waitFor()
    await page.keyboard.press('Control+k')
    await page.locator('.palette-input').fill(key+'-p1')
    await page.locator('.palette-item-label',{hasText:key+'-p1'}).filter({hasText:/p1$/}).first().click()
    await page.waitForURL(projectURL(b))
    await page.locator('.proj-link-title',{hasText:'-material'}).click()
    await page.locator('.modal .rel-toggle').click()
    await page.locator('.modal .rel-row button',{hasText:'项目 #'}).click()
    await page.waitForURL(projectURL(b))
    await page.goto(BASE + '/tasks')
    const filter = page.locator('.task-filters')
    await filter.getByLabel('项目').selectOption(String(a))
    await page.getByText('共 66 项任务').waitFor()
    await fits()
    await page.locator('.sv-bar').getByText('保存当前视图',{exact:true}).click()
    await page.getByLabel('视图名称').fill(key + width)
    const saved = page.waitForResponse(r => r.url().endsWith('/api/views') && r.request().method() === 'POST')
    await page.locator('.sv-form').getByText('保存视图',{exact:true}).click()
    assert.equal((await (await saved).json()).filter.projectId,a)
    await page.locator('.sv-results-head',{hasText:'共 66 条'}).waitFor()
    console.log('PASS',width,'px explicit batch, partial failure/retry, copy/refresh/back, search, note, saved project filter')
  }
  // 资料续页只选已加载项，工作台新便签保持普通范围。
  for (const id of created.slice(100,123)) await api('projects/' + b + '/links',{ kind:'note',id })
  await open(b)
  const docs = page.locator('.proj-link-title')
  assert.equal(await docs.count(),20)
  await button('全选已加载资料').click()
  assert.equal(await page.locator('.note-select-box:checked').count(),20)
  await button('加载更多资料').click()
  await docs.nth(23).waitFor()
  assert.equal(await page.locator('.note-select-box:checked').count(),20)
  await fits()
  await button('新建待办').click()
  const recoveryTitle = key + '-recover'
  await editor.getByLabel('任务标题').fill(recoveryTitle)
  await lost('tasks')
  await button('创建任务',editor).click()
  await button('用原键重试',editor).waitFor()
  const original = (await api('tasks?q=' + recoveryTitle)).items[0]
  await api('projects/' + b + '/links?kind=task&resourceId=' + original.id,undefined,'DELETE')
  await button('用原键重试',editor).click()
  await editor.getByText(/原记录已创建/).waitFor()
  assert.equal((await api('tasks?q=' + recoveryTitle)).total,1)
  assert.equal((await api('tasks?projectId=' + b + '&q=' + recoveryTitle)).total,0)
  await page.goto(projectURL(99999999))
  await page.getByText('项目不存在或无权访问',{ exact:false }).waitFor()
  await api('projects/' + b + '/archive',{version:1})
  await open(b)
  await button('恢复项目').waitFor()
  assert.equal(await button('新建待办').count(),0)
  assert.deepEqual(errors,[])
} finally {
  await browser.close()
}
