import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyText } from '../../web/lib/clipboard.js'

function withStubGlobals(
  stubs: { navigator?: unknown; document?: unknown },
  fn: () => Promise<void>,
) {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  if ('navigator' in stubs) {
    Object.defineProperty(globalThis, 'navigator', { value: stubs.navigator, configurable: true, writable: true })
  }
  if ('document' in stubs) {
    Object.defineProperty(globalThis, 'document', { value: stubs.document, configurable: true, writable: true })
  }
  return fn().finally(() => {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete (globalThis as any).navigator
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
    else delete (globalThis as any).document
  })
}

test('copyText：优先走 navigator.clipboard.writeText', async () => {
  let written = ''
  await withStubGlobals(
    {
      navigator: { clipboard: { writeText: async (t: string) => { written = t } } },
      document: undefined,
    },
    async () => {
      assert.equal(await copyText('hello pinfolio'), true)
      assert.equal(written, 'hello pinfolio')
    },
  )
})

test('copyText：Clipboard API 失败时回退 textarea 并在 finally 移除节点', async () => {
  let appended = 0
  let removed = 0
  let selected = false
  const fakeEl: any = {
    value: '',
    style: {},
    parentNode: null,
    setAttribute() {},
    select() { selected = true },
  }
  const fakeBody = {
    appendChild(el: any) { appended++; el.parentNode = fakeBody },
    removeChild(el: any) { removed++; el.parentNode = null },
  }
  await withStubGlobals(
    {
      navigator: { clipboard: { writeText: async () => { throw new Error('denied') } } },
      document: {
        body: fakeBody,
        createElement: () => fakeEl,
        execCommand: () => true,
      },
    },
    async () => {
      assert.equal(await copyText('fallback text'), true)
      assert.equal(fakeEl.value, 'fallback text')
      assert.equal(selected, true)
      assert.equal(appended, 1)
      assert.equal(removed, 1)
    },
  )
})

test('copyText：execCommand 抛错时仍移除 textarea 并返回 false', async () => {
  let removed = 0
  const fakeEl: any = {
    value: '',
    style: {},
    parentNode: null,
    setAttribute() {},
    select() {},
  }
  const fakeBody = {
    appendChild(el: any) { el.parentNode = fakeBody },
    removeChild(el: any) { removed++; el.parentNode = null },
  }
  await withStubGlobals(
    {
      navigator: { clipboard: { writeText: async () => { throw new Error('denied') } } },
      document: {
        body: fakeBody,
        createElement: () => fakeEl,
        execCommand: () => { throw new Error('boom') },
      },
    },
    async () => {
      assert.equal(await copyText('boom'), false)
      assert.equal(removed, 1)
    },
  )
})
