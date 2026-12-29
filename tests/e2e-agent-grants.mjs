// e2e-agent-grants.mjs — Issue #41 Web 签发受限 Agent 令牌细粒度授权验收
// 覆盖：项目 A/B、A 内 X(project_only)/Y(normal)、任务 T；
//       仅通过 Web 签发 A+X（只读与读写+任务）、实时 dist/pinfolio-mcp.mjs 与 dist/pinfolio.mjs 验证；
//       依赖联动、通配符二次确认、列表显示范围与 API 一致、重新签发、撤销即时生效、
//       审计/日志不泄露明文、1280px 桌面 + 390px 窄屏无横向溢出、中英文 i18n。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { CHROME } from '../tools/chrome-path.mjs'
import { API, BASE } from './env.mjs'
import { login } from './login.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PATH = join(ROOT, 'dist', 'pinfolio.mjs')
const MCP_PATH = join(ROOT, 'dist', 'pinfolio-mcp.mjs')

function runNode(script, args, token, stdin = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, PINFOLIO_URL: BASE, PINFOLIO_TOKEN: token },
      windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
    if (stdin) child.stdin.end(stdin)
    else child.stdin.end()
  })
}

async function mcpSession(token, calls) {
  const rpc = (method, id, params) => JSON.stringify({ jsonrpc: '2.0', method, id, params })
  const lines = [
    rpc('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-41', version: '1' } }),
    rpc('notifications/initialized'),
    ...calls.map((c, idx) => rpc('tools/call', 10 + idx, { name: c.name, arguments: c.args ?? {} })),
  ]
  const res = await runNode(MCP_PATH, [], token, lines.join('\n') + '\n')
  assert.equal(res.code, 0, `MCP exit=${res.code} stderr=${res.err}`)
  assert.doesNotMatch(res.out + res.err, /pfa_/, 'MCP leaked token')
  const parsed = res.out.trim().split('\n').map((l) => JSON.parse(l))
  return parsed.filter((m) => m.id >= 10).map((m) => ({
    id: m.id,
    isError: Boolean(m.result?.isError),
    data: m.result?.content?.[0]?.text ? JSON.parse(m.result.content[0].text) : null,
  }))
}

const browser = await chromium.launch({ executablePath: CHROME || undefined, headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const pageErrors = []
  const consoleLeaks = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  page.on('console', (m) => {
    if (/pfa_[\w-]{43}/.test(m.text())) consoleLeaks.push(m.text().replace(/pfa_[\w-]{43}/g, 'pfa_REDACTED'))
  })

  await login(page, BASE, { pin: false })

  const api = async (path, data, method = data !== undefined ? 'POST' : 'GET') => {
    const res = await page.request.fetch(API + path, { method, data })
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()}`)
    return res.json()
  }

  const assertNoOverflow = async (label) => {
    const bad = await page.evaluate(() => {
      const els = [
        document.documentElement,
        ...document.querySelectorAll('.page, .ib-agents, .ib-grant-box, .ib-grant-candidates, .ib-grant-preview, .ib-agent, .ib-agent-ref'),
      ]
      return els.filter((x) => x.scrollWidth > x.clientWidth + 2).map((x) => x.className || x.tagName)
    })
    assert.deepEqual(bad, [], `Horizontal overflow at ${label}: ${bad.join(', ')}`)
  }

  // 1. Seed synthetic projects A & B, notes X (project_only), Y (normal) in A, Z in B, task T in A
  const projA = await api('/projects', { name: 'AG-Alpha', description: 'Authorized project A' })
  const projB = await api('/projects', { name: 'AG-Beta', description: 'Hidden project B' })

  const noteX = await api('/notes', { content: 'AG_DOC_X 项目核心说明\n初始内容' })
  const noteY = await api('/notes', { content: 'AG_DOC_Y 同项目未授权资料\n绝不可见' })
  const noteZ = await api('/notes', { content: 'AG_DOC_Z 项目B资料\n绝不可见' })

  await api(`/projects/${projA.id}/links`, { kind: 'note', id: noteX.id })
  await api(`/projects/${projA.id}/links`, { kind: 'note', id: noteY.id })
  await api(`/projects/${projB.id}/links`, { kind: 'note', id: noteZ.id })
  const noteXScoped = await api(`/notes/${noteX.id}`, { scope: 'project_only', version: noteX.version }, 'PATCH')
  assert.equal(noteXScoped.scope, 'project_only')

  const taskT = await api('/tasks', { title: 'AG_TASK_T 协作任务' })
  await api(`/projects/${projA.id}/links`, { kind: 'task', id: taskT.id })

  // 2. Open Settings -> Restricted Agent tokens (desktop 1280)
  await page.goto(BASE + '/settings')
  const card = page.locator('.ib-agents')
  await card.waitFor()
  await assertNoOverflow('desktop settings initial')

  // Verify scope dependency linkage
  const notesRead = card.getByRole('checkbox', { name: /notes:read/ })
  const notesWrite = card.getByRole('checkbox', { name: /notes:write/ })
  const tasksRead = card.getByRole('checkbox', { name: /tasks:read/ })
  const tasksWrite = card.getByRole('checkbox', { name: /tasks:write/ })
  const queueClaim = card.getByRole('checkbox', { name: /queue:claim/ })
  const projectsRead = card.getByRole('checkbox', { name: /projects:read/ })

  assert.equal(await notesRead.isChecked(), false)
  assert.equal(await notesWrite.isChecked(), false)
  await notesWrite.check()
  assert.equal(await notesRead.isChecked(), true)
  await notesRead.uncheck()
  assert.equal(await notesWrite.isChecked(), false)

  await queueClaim.check()
  assert.equal(await tasksRead.isChecked(), true)
  assert.equal(await tasksWrite.isChecked(), true)
  await card.getByTestId('grant-preview').getByText('已自动包含 tasks:read + tasks:write').waitFor()
  await tasksRead.uncheck()
  assert.equal(await tasksWrite.isChecked(), false)
  assert.equal(await queueClaim.isChecked(), false)

  // 3. Issue A + X (read-only) strictly via Web UI
  await card.getByLabel('Agent 名称').fill('ag-reader-ui')
  await card.getByRole('button', { name: '+7 天' }).click()
  await notesRead.check()
  await projectsRead.check()

  const notePicker = card.getByTestId('grant-notes-picker')
  await notePicker.getByRole('combobox', { name: '按项目筛选候选便签' }).selectOption(String(projA.id))
  await notePicker.getByTestId(`candidate-note-${noteX.id}`).waitFor()
  await notePicker.getByTestId(`candidate-note-${noteY.id}`).waitFor()
  assert.equal(await notePicker.getByTestId(`candidate-note-${noteZ.id}`).count(), 0)
  // Verify X shows project_only badge
  await notePicker.getByTestId(`candidate-note-${noteX.id}`).getByText('项目资料').waitFor()

  // Verify wildcard secondary confirmation can be cancelled cleanly
  await notePicker.getByRole('button', { name: '改为授权全部未归档便签 (*)' }).click()
  const confirmBox = notePicker.getByRole('alertdialog')
  await confirmBox.waitFor()
  await confirmBox.getByRole('button', { name: '取消' }).click()
  await notePicker.getByText('已选 0 / 200').waitFor()

  // Explicitly select ONLY X (never Y)
  await notePicker.getByTestId(`candidate-note-${noteX.id}`).locator('input[type="checkbox"]').check()
  await notePicker.getByText('已选 1 / 200').waitFor()
  const selectedX = notePicker.getByTestId(`selected-note-${noteX.id}`)
  await selectedX.getByText('AG_DOC_X').waitFor()
  await selectedX.getByText('项目资料').waitFor()
  await selectedX.getByText('AG-Alpha').waitFor()

  // Explicitly select ONLY Project A
  const projPicker = card.getByTestId('grant-projects-picker')
  await projPicker.getByPlaceholder('搜索项目名称或 ID').fill('AG-Alpha')
  await projPicker.getByTestId(`candidate-project-${projA.id}`).waitFor()
  await projPicker.getByTestId(`candidate-project-${projA.id}`).locator('input[type="checkbox"]').check()
  await projPicker.getByText('已选 1 / 200').waitFor()
  await projPicker.getByTestId(`selected-project-${projA.id}`).getByText('AG-Alpha').waitFor()

  // Check least-privilege preview before issuing
  const preview = card.getByTestId('grant-preview')
  await preview.getByText('最小权限预览').waitFor()
  await preview.getByText(/AG_DOC_X/).waitFor()
  await preview.getByText(/只读/).waitFor()
  await preview.getByText(/AG-Alpha/).waitFor()
  await assertNoOverflow('desktop grant form filled')

  await card.getByRole('button', { name: '签发 Agent 令牌' }).click()
  const freshBox = card.getByTestId('fresh-agent-token')
  await freshBox.waitFor()
  const roToken = (await freshBox.locator('code').textContent())?.trim() ?? ''
  assert.match(roToken, /^pfa_[\w-]{43}$/)
  await freshBox.getByRole('button', { name: '关闭' }).click()
  await freshBox.waitFor({ state: 'detached' })

  // Verify issued card matches /api/auth/agents?includeMeta=1 and omits plaintext token
  const listRes = await api('/auth/agents?includeMeta=1')
  const roEntry = listRes.items.find((it) => it.name === 'ag-reader-ui')
  assert.ok(roEntry)
  assert.deepEqual(roEntry.noteIds, [noteX.id])
  assert.deepEqual(roEntry.projectIds, [projA.id])
  const roCard = card.getByTestId(`agent-token-${roEntry.id}`)
  await roCard.getByText(`#${noteX.id}`).first().waitFor()
  await roCard.getByText(/AG_DOC_X/).first().waitFor()
  await roCard.getByText('项目资料').first().waitFor()
  assert.equal(await roCard.getByText(/AG-Alpha/).count(), 2)
  assert.doesNotMatch((await card.textContent()) ?? '', /pfa_[\w-]{43}/)

  // 4. Real MCP stdio & CLI checks with UI-issued token
  const roMcp = await mcpSession(roToken, [
    { name: 'project_get', args: { id: projA.id } },
    { name: 'note_get', args: { id: noteX.id } },
    { name: 'note_get', args: { id: noteY.id } },
    { name: 'project_get', args: { id: projB.id } },
    { name: 'note_get', args: { id: noteZ.id } },
  ])
  assert.equal(roMcp[0].isError, false)
  assert.equal(roMcp[0].data.counts.note, 1)
  assert.deepEqual(roMcp[0].data.grouped.note.map((n) => Number(n.resourceId)), [noteX.id])
  assert.equal(roMcp[1].isError, false)
  assert.match(roMcp[1].data.content, /AG_DOC_X/)
  assert.equal(roMcp[2].isError, true)
  assert.equal(roMcp[3].isError, true)
  assert.equal(roMcp[4].isError, true)

  const cliProj = await runNode(CLI_PATH, ['projects', 'get', String(projA.id), '--json'], roToken)
  assert.equal(cliProj.code, 0, cliProj.err)
  assert.equal(JSON.parse(cliProj.out).counts.note, 1)
  assert.doesNotMatch(cliProj.out + cliProj.err, /pfa_/)

  // 5. Reissue with notes:write + tasks:read + Task T
  await roCard.getByRole('button', { name: '重新签发' }).click()
  await card.getByText(/已载入「ag-reader-ui」/).waitFor()
  await card.getByLabel('Agent 名称').fill('ag-writer-ui')
  await notesWrite.check()
  await tasksRead.check()
  const taskPicker = card.getByTestId('grant-tasks-picker')
  await taskPicker.getByPlaceholder('搜索任务标题或 ID').fill('AG_TASK_T')
  await taskPicker.getByTestId(`candidate-task-${taskT.id}`).waitFor()
  await taskPicker.getByTestId(`candidate-task-${taskT.id}`).locator('input[type="checkbox"]').check()
  await taskPicker.getByText('已选 1 / 200').waitFor()
  await taskPicker.getByTestId(`selected-task-${taskT.id}`).getByText('AG-Alpha').waitFor()
  await card.getByTestId('grant-preview').getByText(/可新建并更新以上便签/).waitFor()

  await card.getByRole('button', { name: '签发 Agent 令牌' }).click()
  await freshBox.waitFor()
  const rwToken = (await freshBox.locator('code').textContent())?.trim() ?? ''
  assert.match(rwToken, /^pfa_[\w-]{43}$/)
  await freshBox.getByRole('button', { name: '关闭' }).click()

  const rwList = await api('/auth/agents?includeMeta=1')
  const rwEntry = rwList.items.find((it) => it.name === 'ag-writer-ui')
  assert.ok(rwEntry)
  assert.deepEqual(rwEntry.noteIds, [noteX.id])
  assert.deepEqual(rwEntry.projectIds, [projA.id])
  assert.deepEqual(rwEntry.taskIds, [taskT.id])

  const rwMcp = await mcpSession(rwToken, [
    { name: 'project_get', args: { id: projA.id } },
    { name: 'note_update', args: { id: noteX.id, version: noteXScoped.version, content: 'AG_DOC_X 已由 MCP 更新', key: 'mcp-upd-x-1' } },
    { name: 'note_get', args: { id: noteY.id } },
    { name: 'project_get', args: { id: projB.id } },
    { name: 'task_get', args: { id: taskT.id } },
  ])
  assert.equal(rwMcp[0].data.counts.note, 1)
  assert.equal(rwMcp[0].data.counts.task, 1)
  assert.equal(rwMcp[1].isError, false)
  assert.equal(rwMcp[1].data.version, noteXScoped.version + 1)
  assert.equal(rwMcp[2].isError, true)
  assert.equal(rwMcp[3].isError, true)
  assert.equal(rwMcp[4].isError, false)

  // 6. Revoke takes effect immediately via Web UI
  page.once('dialog', (d) => d.accept())
  const rwCard = card.getByTestId(`agent-token-${rwEntry.id}`)
  await rwCard.getByRole('button', { name: '撤销令牌' }).click()
  await rwCard.getByText('已撤销').waitFor()
  const afterRevoke = await page.request.get(`${API}/agent/notes/${noteX.id}`, {
    headers: { Authorization: `Bearer ${rwToken}` },
  })
  assert.equal(afterRevoke.status(), 401)

  // 7. Audit log never exposes plaintext tokens
  const audit = await api('/auth/agents/audit?limit=50')
  assert.doesNotMatch(JSON.stringify(audit), /pfa_/)

  // 8. Mobile 390px: multi-candidate search + no horizontal overflow + English i18n
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(BASE + '/settings')
  await card.waitFor()
  await card.getByRole('checkbox', { name: /notes:read/ }).check()
  const mPicker = card.getByTestId('grant-notes-picker')
  await mPicker.getByPlaceholder('搜索便签标题、正文或 ID').fill('AG_DOC_')
  await mPicker.getByTestId(`candidate-note-${noteX.id}`).waitFor()
  await mPicker.getByTestId(`candidate-note-${noteY.id}`).waitFor()
  await mPicker.getByTestId(`candidate-note-${noteX.id}`).locator('input[type="checkbox"]').check()
  await mPicker.getByTestId(`candidate-note-${noteY.id}`).locator('input[type="checkbox"]').check()
  await mPicker.getByText('已选 2 / 200').waitFor()
  await assertNoOverflow('mobile 390 zh')

  // Switch to English and check 390px again
  await page.evaluate(() => localStorage.setItem('pinboard-locale', 'en'))
  await page.reload()
  await card.getByText('Restricted Agent tokens').waitFor()
  await card.getByRole('checkbox', { name: /notes:read/ }).check()
  await card.getByText('Note grant scope').waitFor()
  await card.getByText('Least-privilege preview').waitFor()
  await card.getByRole('button', { name: 'Reissue' }).first().waitFor()
  await assertNoOverflow('mobile 390 en')

  assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`)
  assert.deepEqual(consoleLeaks, [], 'Console leaked token')
  console.log('PASS e2e-agent-grants (Issue #41 Web UI + MCP/CLI + revoke + 390px + zh/en)')
} finally {
  await browser.close()
}
