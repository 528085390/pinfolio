import test from 'node:test'
import assert from 'node:assert/strict'
import { PATHS, TITLES, pageFromPath, pathForPage } from '../../web/lib/paths.js'

test('pageFromPath：规范页面', () => {
  assert.equal(pageFromPath('/today'), 'today')
  assert.equal(pageFromPath('/', '', 'notes'), 'notes')
  assert.equal(pageFromPath('/notes'), 'notes')
  assert.equal(pageFromPath('/inbox'), 'inbox')
  assert.equal(pageFromPath('/mail'), 'mail')
  assert.equal(pageFromPath('/assets'), 'assets')
  assert.equal(pageFromPath('/monitors'), 'monitors')
  assert.equal(pageFromPath('/hosts'), 'hosts')
  assert.equal(pageFromPath('/services'), 'services')
  assert.equal(pageFromPath('/backup'), 'backup')
  assert.equal(pageFromPath('/settings'), 'settings')
})

test('pageFromPath：尾斜杠与大小写都归一', () => {
  assert.equal(pageFromPath('/mail/'), 'mail')
  assert.equal(pageFromPath('/assets//'), 'assets')
  assert.equal(pageFromPath('/MAIL'), 'mail')
  // 双斜杠开头不是浏览器会给的形态，落到便签页即可（实测行为，别改成猜的）
  assert.equal(pageFromPath('//assets//'), 'notes')
})

test('pageFromPath：根路径默认今天，未知路径回便签页', () => {
  assert.equal(pageFromPath('/'), 'today')
  assert.equal(pageFromPath(''), 'today')
  assert.equal(pageFromPath('/nope'), 'notes')
})

test('pathForPage：每个页面都有规范路径', () => {
  for (const page of Object.keys(PATHS)) {
    assert.equal(pathForPage(page as keyof typeof PATHS), '/' + page)
  }
  assert.equal(pathForPage('notes'), '/notes')
})

test('子路径部署：base 前缀可剥可加', () => {
  assert.equal(pageFromPath('/pinfolio/mail', '/pinfolio/'), 'mail')
  assert.equal(pageFromPath('/pinfolio', '/pinfolio/'), 'today')
  assert.equal(pageFromPath('/pinfolio/', '/pinfolio/'), 'today')
  assert.equal(pageFromPath('/pinfolio/mail/', '/pinfolio/'), 'mail')
  // 前缀没命中就按原路径判断，别把 /mailx 当成 base 之外的怪路径
  assert.equal(pageFromPath('/mail', '/pinfolio/'), 'mail')
  assert.equal(pathForPage('mail', '/pinfolio/'), '/pinfolio/mail')
  assert.equal(pathForPage('notes', '/pinfolio'), '/pinfolio/notes')
  assert.equal(pathForPage('notes', '/'), '/notes')
})

test('PATHS / TITLES：键集合一致', () => {
  assert.deepEqual(Object.keys(PATHS).sort(), Object.keys(TITLES).sort())
  assert.equal(TITLES.monitors, '观测台')
  assert.equal(TITLES.hosts, '主机')
  assert.equal(TITLES.services, '服务')
})
