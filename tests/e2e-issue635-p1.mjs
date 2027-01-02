// e2e-issue635-p1.mjs — Pinfolio #635 P1-1 / P1-2 验收
// P1-1 归档成果便签：待验收归档显式确认、归档后只读查看并显示归档状态、保持关联、恢复、删除边界、权限边界。
// P1-2 归档切换：请求未完成时骨架/禁用旧动作、按记录真实状态渲染动作、快速往返与乱序响应、冲突/陈旧删除被服务端拒绝。
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { BASE } from './env.mjs'
import { login } from './login.mjs'

const browser = await chromium.launch({ executablePath: CHROME })
try {
  const page = await browser.newPage({ locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1280, height: 860 } })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await login(page, BASE, { pin: false })

  const dialogs = []
  const dialogQueue = []
  page.on('dialog', async (d) => {
    dialogs.push(d.message())
    const action = dialogQueue.shift() ?? 'accept'
    if (action === 'dismiss') await d.dismiss()
    else await d.accept()
  })

  const raw = (path, opts = {}) => page.request.fetch(BASE + '/api' + path, opts)
  const api = async (path, data, method) => {
    const res = await raw(path, {
      method: method ?? (data === undefined ? 'GET' : 'POST'),
      headers: { 'Content-Type': 'application/json' },
      data: data === undefined ? undefined : JSON.stringify(data),
    })
    assert.ok(res.ok(), `${method ?? (data === undefined ? 'GET' : 'POST')} ${path} -> ${res.status()} ${await res.text()}`)
    return res.json()
  }
  const expectStatus = async (path, opts, status) => {
    const res = await raw(path, opts)
    assert.equal(res.status(), status, `${opts.method} ${path}`)
    return res.json()
  }
  const fits = async (label) => {
    const bad = await page.evaluate(() => {
      const nodes = [document.documentElement, ...document.querySelectorAll('.page, .note, .modal-card, .task-panel, .collab-item')]
      return nodes.filter((n) => n.scrollWidth > n.clientWidth + 2 || n.getBoundingClientRect().right > innerWidth + 2)
        .map((n) => n.className || n.tagName)
    })
    assert.deepEqual(bad, [], `overflow at ${label}: ${bad.join(', ')}`)
  }
  const noteCard = (id) => page.locator('#note-' + id)
  const key = 'P1-' + Date.now()

  // ---------- P1-1 基础场景：待验收任务的成果便签 ----------
  const resultNote = await api('/notes', { content: '# P1 交付成果 A\n\n合成交付说明 ' + key })
  const task = await api('/tasks', { title: key + '-review' })
  const submitted = await api('/tasks/' + task.id + '/submit', { version: task.version, summary: 'synthetic delivery A', resultNoteId: resultNote.id })
  assert.equal(submitted.status, 'in_review')

  await page.goto(BASE + '/notes')
  await noteCard(resultNote.id).waitFor()

  // 待验收成果归档：先说明影响并要求显式确认；取消则不改状态
  dialogQueue.push('dismiss')
  await noteCard(resultNote.id).getByRole('button', { name: '归档' }).click()
  await page.waitForTimeout(400)
  assert.ok(dialogs.at(-1)?.includes(`待验收任务 #${task.id}`), 'archive warning should name the pending task: ' + dialogs.at(-1))
  assert.ok(dialogs.at(-1)?.includes('归档不会删除便签'), 'archive warning should state archiving is not deletion')
  assert.equal((await api('/notes/' + resultNote.id)).archived, false)
  assert.equal((await api('/tasks/' + task.id)).status, 'in_review')

  // 确认后归档：保留原关联并标记 archived
  dialogQueue.push('accept')
  await noteCard(resultNote.id).getByRole('button', { name: '归档' }).click()
  await noteCard(resultNote.id).waitFor({ state: 'detached' })
  assert.match(dialogs.at(-1) ?? '', /是否仍要归档|仍要归档/)
  const archivedNote = await api('/notes/' + resultNote.id)
  assert.equal(archivedNote.archived, true)
  const taskWithArchived = await api('/tasks/' + task.id)
  assert.equal(taskWithArchived.status, 'in_review')
  assert.deepEqual(taskWithArchived.resultNote, { status: 'archived', id: resultNote.id, archived: true })
  assert.equal(taskWithArchived.resultNoteId, resultNote.id)

  // 任务历史 Delivery 直接只读查看归档成果并显示归档状态
  await page.goto(BASE + '/tasks')
  await page.locator('.tasks-page .ib-row', { hasText: key + '-review' }).click()
  const dialog = page.locator('dialog.task-panel')
  const archiveBtn = dialog.getByRole('button', { name: new RegExp(`成果便签 #${resultNote.id} · 已归档 · 只读`) })
  await archiveBtn.waitFor()
  await dialog.getByText('该成果便签已归档，仍保留原任务关联，可点击只读查看；归档不等同于删除。').waitFor()
  await archiveBtn.click()
  await page.waitForURL(BASE + '/notes')
  const noteModal = page.locator('.modal-card')
  await noteModal.getByText('便签 #' + resultNote.id, { exact: true }).waitFor()
  await noteModal.getByText('已归档 · 只读').first().waitFor()
  assert.equal(await noteModal.getByRole('button', { name: '编辑', exact: true }).count(), 0)
  assert.equal(await noteModal.locator('textarea').count(), 0)
  await noteModal.getByText('P1 交付成果 A').first().waitFor()
  await noteModal.getByRole('button', { name: '关闭', exact: true }).first().click()
  await noteModal.waitFor({ state: 'detached' })

  // 协作面板：待验收显示归档只读入口，验收不再误报不可用
  await page.goto(BASE + '/collab')
  const reviewCard = page.locator('.collab-grid section').first().locator('.collab-item', { hasText: '#' + task.id + ' ·' })
  const archivedLink = reviewCard.getByRole('button', { name: new RegExp(`#${resultNote.id} · 已归档 · 只读`) })
  await archivedLink.waitFor()
  assert.equal(await reviewCard.getByText(/成果便签不可用/).count(), 0)
  const beforeApprove = dialogs.length
  await reviewCard.getByRole('button', { name: '通过验收' }).click()
  await reviewCard.waitFor({ state: 'detached' })
  assert.equal(dialogs.length, beforeApprove, 'archived result note should not trigger unavailable warning')
  assert.equal((await api('/tasks/' + task.id)).status, 'done')

  // 已完成任务归档成果：归档无需额外确认；归档后 Delivery 仍可只读查看
  const doneResult = await api('/notes', { content: '# P1 已完成成果 B\n\n' + key })
  const doneTask = await api('/tasks', { title: key + '-done', assigneeKind: 'owner' })
  await api('/tasks/' + doneTask.id + '/submit', { version: doneTask.version, summary: 'done delivery', resultNoteId: doneResult.id })
  await api('/tasks/' + doneTask.id + '/approve', { version: (await api('/tasks/' + doneTask.id)).version })
  await page.goto(BASE + '/notes')
  await noteCard(doneResult.id).waitFor()
  const beforeDoneArchive = dialogs.length
  await noteCard(doneResult.id).getByRole('button', { name: '归档' }).click()
  await noteCard(doneResult.id).waitFor({ state: 'detached' })
  assert.equal(dialogs.length, beforeDoneArchive, 'archiving a done task result note does not need the pending-review confirm')
  assert.deepEqual((await api('/tasks/' + doneTask.id)).resultNote, { status: 'archived', id: doneResult.id, archived: true })
  await page.goto(BASE + '/tasks')
  await page.locator('.tasks-page .ib-row', { hasText: key + '-done' }).click()
  const dialog2 = page.locator('dialog.task-panel')
  await dialog2.getByRole('button', { name: new RegExp(`成果便签 #${doneResult.id} · 已归档 · 只读`) }).waitFor()
  await dialog2.getByRole('button', { name: '关闭', exact: true }).last().click()

  // 恢复归档成果：回到普通列表，任务历史恢复 available，原关联不变
  await page.goto(BASE + '/notes')
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await noteCard(doneResult.id).waitFor()
  await noteCard(doneResult.id).getByRole('button', { name: '恢复' }).click()
  await noteCard(doneResult.id).waitFor({ state: 'detached' })
  assert.equal((await api('/notes/' + doneResult.id)).archived, false)
  assert.deepEqual((await api('/tasks/' + doneTask.id)).resultNote, { status: 'available', id: doneResult.id })
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await page.locator('.filters').getByRole('button', { name: /^普通/ }).first().click()

  // 真删除成果便签：任务历史显示不可用（与归档明确区分），验收前需要确认
  const deletedResult = await api('/notes', { content: '# P1 被删除成果 C\n\n' + key })
  const delTask = await api('/tasks', { title: key + '-deleted' })
  await api('/tasks/' + delTask.id + '/submit', { version: delTask.version, summary: 'to be deleted', resultNoteId: deletedResult.id })
  await api('/notes/' + deletedResult.id, undefined, 'DELETE')
  const delDetail = await api('/tasks/' + delTask.id)
  assert.deepEqual(delDetail.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in delDetail))
  await page.goto(BASE + '/tasks')
  await page.locator('.tasks-page .ib-row', { hasText: key + '-deleted' }).click()
  await page.locator('dialog.task-panel').getByText('成果便签不可用，请在验收前核实交付内容。').waitFor()
  await page.locator('dialog.task-panel').getByRole('button', { name: '关闭', exact: true }).last().click()

  // 权限边界：受限 Agent 不因成果归档获得便签可见性
  const forAgent = await api('/notes', { content: '# P1 Agent 边界\n\nsecret-agent-marker-' + key })
  const agentTask = await api('/tasks', { title: key + '-agent' })
  await api('/tasks/' + agentTask.id + '/submit', { version: agentTask.version, summary: 'agent boundary', resultNoteId: forAgent.id })
  const grantTasks = await api('/auth/agents', {
    name: key + '-tasks-only',
    scopes: ['tasks:read'],
    taskIds: [agentTask.id],
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  })
  const agentGet = async (token) => {
    const res = await page.request.fetch(BASE + '/api/agent/tasks/' + agentTask.id, { headers: { authorization: 'Bearer ' + token } })
    assert.equal(res.status(), 200)
    return res.json()
  }
  const view1 = await agentGet(grantTasks.token)
  assert.deepEqual(view1.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in view1))
  assert.doesNotMatch(JSON.stringify(view1), /secret-agent-marker/)
  // 归档后仍不可见
  await api('/notes/' + forAgent.id, { archived: true, archiveConfirmed: true, version: (await api('/notes/' + forAgent.id)).version }, 'PATCH')
  const view2 = await agentGet(grantTasks.token)
  assert.deepEqual(view2.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in view2))
  // 即使有 notes:read 但便签不在授权范围，也不可见
  const grantNotes = await api('/auth/agents', {
    name: key + '-notes-read',
    scopes: ['tasks:read', 'notes:read'],
    taskIds: [agentTask.id],
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  })
  const view3 = await agentGet(grantNotes.token)
  assert.deepEqual(view3.resultNote, { status: 'unavailable' })
  assert.ok(!('resultNoteId' in view3))
  await api('/auth/agents/' + grantTasks.id + '/revoke', {})
  await api('/auth/agents/' + grantNotes.id + '/revoke', {})
  console.log('PASS P1-1 archived result history, pending-review confirm, restore, delete distinction and agent boundary')

  // ---------- P1-2 列表范围切换与危险操作 ----------
  const activeNote = await api('/notes', { content: '# P1 活跃便签\n\n普通列表 ' + key })
  const archNote = await api('/notes', { content: '# P1 归档便签\n\n归档列表 ' + key })
  await api('/notes/' + archNote.id, { archived: true, version: archNote.version }, 'PATCH')

  await page.goto(BASE + '/notes')
  await noteCard(activeNote.id).waitFor()
  assert.ok(await noteCard(activeNote.id).getByRole('button', { name: '归档' }).count() === 1)
  assert.equal(await page.locator('button[title="永久删除"]').count(), 0)

  // 延迟归档列表响应：请求未完成时只显示骨架，不把旧活跃卡片画成 Restore / 永久删除
  const archivedReady = Promise.withResolvers()
  const archivedRelease = Promise.withResolvers()
  let heldArchived = false
  await page.route((u) => u.pathname === '/api/notes' && u.searchParams.get('archived') === '1', async (route) => {
    if (heldArchived) return route.continue()
    heldArchived = true
    const res = await route.fetch()
    archivedReady.resolve()
    await archivedRelease.promise
    await route.fulfill({ response: res })
  })
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await archivedReady.promise
  await page.waitForTimeout(120)
  assert.ok(await page.locator('.note-skeleton').count() > 0, 'expected loading skeleton while archived list is pending')
  assert.equal(await page.locator('article.note:not(.note-skeleton)').count(), 0, 'stale notes must not render with archived actions')
  assert.equal(await page.locator('button[title="永久删除"]').count(), 0)
  assert.equal(await page.locator('button[title="恢复"]').count(), 0)
  const activeCard = page.locator('#note-' + activeNote.id)
  assert.equal(await activeCard.count(), 0)
  archivedRelease.resolve()
  await noteCard(archNote.id).waitFor()
  assert.equal(await page.locator('.note-skeleton').count(), 0)
  assert.equal(await noteCard(archNote.id).getByRole('button', { name: '恢复' }).count(), 1)
  assert.equal(await noteCard(archNote.id).getByRole('button', { name: '永久删除' }).count(), 1)
  assert.equal(await noteCard(archNote.id).getByRole('button', { name: '归档' }).count(), 0)
  await page.unroute((u) => u.pathname === '/api/notes' && u.searchParams.get('archived') === '1')
  console.log('PASS P1-2 delayed archived list shows skeleton without stale dangerous actions')

  // 快速往返 + 乱序响应：旧的归档响应晚到不能覆盖当前普通列表
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await noteCard(activeNote.id).waitFor()
  const staleReady = Promise.withResolvers()
  const staleRelease = Promise.withResolvers()
  let holdOnce = true
  await page.route((u) => u.pathname === '/api/notes' && u.searchParams.get('archived') === '1', async (route) => {
    if (!holdOnce) return route.continue()
    holdOnce = false
    const res = await route.fetch()
    staleReady.resolve()
    await staleRelease.promise
    await route.fulfill({ response: res })
  })
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await staleReady.promise
  // 立刻再切回普通列表；普通列表请求正常完成
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await noteCard(activeNote.id).waitFor()
  await page.waitForTimeout(150)
  // 放行迟到的归档响应
  staleRelease.resolve()
  await page.waitForTimeout(500)
  await noteCard(activeNote.id).waitFor()
  assert.equal(await noteCard(archNote.id).count(), 0, 'late archived response must not overwrite current normal list')
  assert.equal(await page.locator('button[title="永久删除"]').count(), 0)
  assert.ok(await noteCard(activeNote.id).getByRole('button', { name: '归档' }).count() === 1)
  await page.unroute((u) => u.pathname === '/api/notes' && u.searchParams.get('archived') === '1')
  console.log('PASS P1-2 rapid round-trip ignores out-of-order list response')

  // 陈旧归档卡片执行永久删除：服务端复核「已归档 + version」并拒绝，不删除活跃便签
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await noteCard(archNote.id).waitFor()
  // 后台并行恢复该便签，使页面上的归档卡片变成陈旧状态
  const freshArch = await api('/notes/' + archNote.id)
  await api('/notes/' + archNote.id, { archived: false, version: freshArch.version }, 'PATCH')
  await noteCard(archNote.id).getByRole('button', { name: '永久删除' }).click()
  await page.locator('.alert').getByText('只能永久删除已归档便签，请刷新后核对当前状态。').waitFor()
  await noteCard(archNote.id).waitFor({ state: 'detached' })
  const stillThere = await api('/notes/' + archNote.id)
  assert.equal(stillThere.archived, false)
  console.log('PASS P1-2 stale archived delete rejected server-side without data loss')

  // 恢复冲突：陈旧归档卡片遇到并发编辑（409）后改用最新版本恢复，且不覆盖并发写入的新正文
  const raceNote = await api('/notes', { content: '# P1 恢复冲突\n\n旧正文' })
  await api('/notes/' + raceNote.id, { archived: true, version: raceNote.version }, 'PATCH')
  // 当前仍在归档视图：切到普通再切回归档以重新拉取列表，出现在陈旧卡片场景里
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  await noteCard(raceNote.id).waitFor()
  const latestRace = await api('/notes/' + raceNote.id)
  await api('/notes/' + raceNote.id, { content: '# P1 恢复冲突\n\n并发编辑后的正文', version: latestRace.version }, 'PATCH')
  await noteCard(raceNote.id).getByRole('button', { name: '恢复' }).click()
  await noteCard(raceNote.id).waitFor({ state: 'detached' })
  const restoredRace = await api('/notes/' + raceNote.id)
  assert.equal(restoredRace.archived, false)
  assert.equal(restoredRace.content, '# P1 恢复冲突\n\n并发编辑后的正文')
  await page.locator('.filters').getByRole('button', { name: /已归档/ }).click()
  console.log('PASS P1-2 restore conflict refetches latest version without clobbering concurrent content')

  // 服务端危险写入校验矩阵（version + 显式确认）
  await api('/notes/' + archNote.id, { archived: true, version: stillThere.version }, 'PATCH')
  const cur = await api('/notes/' + archNote.id)
  const del = (id, query, extra = {}) => raw('/notes/' + id + query, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, ...extra })
  assert.equal((await del(archNote.id, '?version=' + cur.version)).status(), 400, 'missing explicit confirmation')
  assert.equal((await (await del(archNote.id, '?version=' + cur.version)).json()).code, 'confirm_required')
  const confirmOnly = await del(activeNote.id, '?confirm=permanent')
  assert.equal(confirmOnly.status(), 400, 'confirm without version must fail')
  assert.equal((await confirmOnly.json()).code, 'invalid_version')
  const emptyVer = await del(activeNote.id, '?version=&confirm=permanent')
  assert.equal(emptyVer.status(), 400, 'empty version must fail')
  assert.equal((await emptyVer.json()).code, 'invalid_version')
  const notArch = await del(activeNote.id, '?version=' + activeNote.version + '&confirm=permanent')
  assert.equal(notArch.status(), 409)
  assert.equal((await notArch.json()).code, 'note_not_archived')
  assert.equal((await api('/notes/' + activeNote.id)).id, activeNote.id, 'active note must survive rejected delete')
  const staleDel = await del(archNote.id, '?version=' + (cur.version + 3) + '&confirm=permanent')
  assert.equal(staleDel.status(), 409)
  assert.equal((await staleDel.json()).code, 'conflict')
  assert.equal((await api('/notes/' + archNote.id)).archived, true)
  const okDel = await del(archNote.id, '?version=' + cur.version + '&confirm=permanent')
  assert.equal(okDel.status(), 200)
  assert.equal((await raw('/notes/' + archNote.id)).status(), 404)
  console.log('PASS P1-2 server-side version/state/confirmation guards')

  // 移动端 390：归档任务详情与归档成果入口无横向溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/tasks')
  await page.locator('.tasks-page .ib-row', { hasText: key + '-review' }).click()
  await page.locator('dialog.task-panel').getByRole('button', { name: new RegExp(`成果便签 #${resultNote.id} · 已归档 · 只读`) }).waitFor()
  await fits('mobile 390 task detail archived result')
  await page.locator('dialog.task-panel').getByRole('button', { name: '关闭', exact: true }).last().click()
  await page.goto(BASE + '/notes')
  await noteCard(activeNote.id).waitFor()
  await fits('mobile 390 notes normal')

  assert.deepEqual(errors, [], 'browser page errors: ' + errors.join('; '))
  console.log('[e2e-issue635-p1] ALL CHECKS PASSED (desktop + mobile + slow network + permissions)')
} finally {
  await browser.close()
}
