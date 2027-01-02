import assert from 'node:assert/strict'
import { join } from 'node:path'
import { withTodayPage } from './today-fixture.mjs'

// 独立空库让三类资源自然取得同一编号，不依赖 ci 组中其他脚本的执行顺序。
await withTodayPage(async ({ page, api, base, assertNoOverflow }) => {
  const name = 'Atlas'
  const title = 'Review the route'
  const project = await api('/projects', { name })
  const note = await api('/notes', { content: '# Field guide\n\nChecklist for the north trail' })
  const { id } = note
  await api(`/projects/${project.id}/links`, { kind: 'note', id })
  await api('/notes/' + id, { scope: 'project_only', version: (await api('/notes/' + id)).version }, 'PATCH')
  const task = await api('/tasks', { title, description: 'See #' + id })
  assert.equal(id, project.id)
  assert.equal(id, task.id)
  const ref = await api('/notes', { content: `# Trail journal\n\nSee #${id}` })
  for (const title of ['Map', 'Water', 'Shelter', 'Transport', 'Weather']) {
    await api('/tasks', { title: `${title} · see #${id}` })
  }

  const input = page.locator('.palette-input')
  const items = page.locator('.palette-item')
  const labels = page.locator('.palette-item-label')
  const search = async q => {
    await page.keyboard.press('Control+k')
    await input.fill(q)
    await labels.filter({ hasText: 'Field guide' }).waitFor()
  }
  const fits = label => assertNoOverflow(label, ['.palette', '.palette-list', '.palette-item', '.modal-card'])
  for (const lang of ['zh', 'en']) {
    const en = lang === 'en'
    await page.evaluate(value => localStorage.setItem('pinboard-locale', value), lang)
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 })
      await page.goto(base + '/notes')
      const card = page.locator('#note-' + ref.id)
      await card.waitFor()
      const capture = async state => {
        await fits(state)
        const dir = process.env.E2E_SEARCH_SCREENSHOTS
        if (dir) await page.screenshot({ path: join(dir, `issue57-${lang}-${width}-${state}.png`) })
      }
      for (const q of ['#' + id, String(id)]) {
        await search(q)
        assert.equal(await page.locator('.palette-group').first().textContent(), en ? 'Exact ID matches' : '精确匹配 ID')
        const types = en ? ['Note', 'Task', 'Project'] : ['便签', '任务', '项目']
        for (const [i, type] of types.entries()) {
          const sub = await items.nth(i).locator('.snippet').textContent()
          assert.ok(sub.startsWith(type + ' #' + id + ' · '), sub)
        }
        assert.match(await items.first().innerText(), en ? /Project docs.*Atlas/ : /项目资料.*Atlas/)
        assert.equal(await labels.nth(1).textContent(), title)
        assert.equal(await labels.nth(2).textContent(), name)
        assert.match(await labels.nth(3).textContent(), /Trail journal/)
        assert.match(await labels.nth(4).textContent(), /Weather · see #/)
        await capture(q.startsWith('#') ? 'hash' : 'number')
        await input.press('ArrowDown')
        assert.equal(await items.nth(1).getAttribute('data-sel'), '1')
        if (q.startsWith('#')) {
          await input.press('ArrowUp')
          await input.press('Enter')
          await page.locator('.note-modal .is-scope').waitFor()
          await page.locator('.note-modal', { hasText: 'Field guide' }).waitFor()
          await fits('note')
          await page.keyboard.press('Escape')
          await page.locator('.note-modal').waitFor({ state: 'hidden' })
          await card.waitFor()
          assert.equal(page.url(), base + '/notes')
        } else {
          await input.press('Enter')
          await page.locator('.task-panel h3', { hasText: title }).waitFor()
          await page.keyboard.press('Escape')
          await page.locator('.task-panel').waitFor({ state: 'hidden' })
        }
      }
      await search('#' + id)
      await page.locator('.palette-item[data-more]').click()
      await labels.filter({ hasText: 'Map · see #' }).waitFor()
      assert.equal(await items.count(), 9)
      assert.equal(await labels.filter({ hasText: title }).count(), 1)
      await labels.nth(2).click()
      await page.locator('.proj-head h3', { hasText: '#' + id + ' · Atlas' }).waitFor()
      await search('note:' + id)
      assert.equal(await items.count(), 1)
      await input.press('Escape')
      await search('Field guide')
      assert.equal(await items.count(), 1)
      assert.equal(await page.locator('.palette-group').textContent(), en ? 'Notes' : '便签')
      await capture('title')
      await input.press('Escape')
      await input.waitFor({ state: 'hidden' })
      console.log('PASS', lang, width, 'ID, project docs, references, paging, navigation and title')
    }
  }
})
