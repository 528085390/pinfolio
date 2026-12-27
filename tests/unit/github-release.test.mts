import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { publishRelease } from '../../tools/github-release.mts'

test('两条工作流按标签共用互斥组，只有标签发布步骤持有 GH_TOKEN', () => {
  for (const file of ['release', 'desktop-release']) {
    const yaml = readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8')
    assert.match(yaml, /concurrency:\s+group: release-\$\{\{ github.ref_name \}\}\s+cancel-in-progress: false/)
    assert.doesNotMatch(yaml, /uses: [^@]+@(?![a-f0-9]{40}\b)/)
    const steps = yaml.split(/^      - /m)
    const publishers = steps.filter(step => step.includes('GH_TOKEN:'))
    assert.equal(publishers.length, 1)
    assert.match(publishers[0], /node tools\/github-release\.mts/)
    if (file === 'desktop-release') {
      // 两端一起核对官方 refs/tags/v4，避免单独升级上传器或下载器。
      assert.match(yaml, /actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02\b/)
      assert.match(yaml, /actions\/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093\b/)
      assert.match(yaml, /publish:\s+needs: build-windows\s+if: github.event_name == 'push' && startsWith\(github.ref, 'refs\/tags\/v'\)/)
      assert.match(publishers[0], /github-release\.mts desktop/)
      assert.match(yaml, /electron-builder --win nsis --x64 --publish never/)
      assert.doesNotMatch(yaml, /--publish always/)
    }
  }
})

const tag = 'v1.2.3-rc.1'
const names = ['pinfolio-Setup-1.2.3-rc.1.exe', 'pinfolio-Setup-1.2.3-rc.1.exe.blockmap', 'latest.yml']

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'release-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const name of names) writeFileSync(join(directory, name), name)
  const assets: { id: number, name: string, size: number, digest: string, state: string }[] = []
  let nextAssetId = 100
  const release = { id: 42, tag_name: tag, body: '', prerelease: false, assets }
  const writes: string[] = []
  const state = {
    exists: false, conflict: false, corrupt: false, failWrite: '',
    afterPatch: {} as { id?: number, body?: string, draft?: boolean },
  }
  const request: typeof fetch = async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(String(url))
    const path = pathname.replace('/repos/test/repo', '')
    if (options?.method === 'GET') {
      if (path === '/git/ref/tags/' + tag) return Response.json({})
      assert.equal(path, '/releases')
      const overrides = writes.includes('PATCH /releases/42') ? state.afterPatch : {}
      return Response.json(state.exists ? [{ ...release, ...overrides }] : [])
    }
    writes.push(options?.method + ' ' + path)
    if (writes.at(-1) === state.failWrite) return new Response('unavailable', { status: 503 })
    if (options?.method === 'DELETE') {
      const index = assets.findIndex(asset => path === '/releases/assets/' + asset.id)
      assert.notEqual(index, -1)
      assets.splice(index, 1)
      return new Response(null, { status: 204 })
    }
    if (path === '/releases/42/assets') {
      assert.equal(hostname, 'uploads.github.com')
      assert.equal(new Headers(options?.headers).get('Content-Type'), 'application/octet-stream')
      assert.equal(searchParams.has('label'), false)
      assert.ok(options?.body instanceof Blob)
      const name = searchParams.get('name')!
      const bytes = Buffer.from(await options.body.arrayBuffer())
      assert.equal(bytes.toString(), name)
      const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
      assets.push({ id: nextAssetId++, name, size: bytes.length, state: 'uploaded', digest: state.corrupt ? '' : digest })
      return Response.json({})
    }
    assert.equal(new Headers(options?.headers).get('Content-Type'), 'application/json')
    const data = JSON.parse(String(options?.body))
    if (options?.method === 'POST') {
      assert.equal(path, '/releases')
      assert.equal(data.tag_name, tag)
      assert.equal(state.exists, false)
      state.exists = true
      if (state.conflict) return new Response('already exists', { status: 422 })
    } else {
      assert.equal(path, '/releases/42')
      assert.equal(options?.method, 'PATCH')
      assert.equal('tag_name' in data || 'assets' in data, false)
    }
    return Response.json(Object.assign(release, data))
  }
  const run = (desktop: boolean) => publishRelease('test/repo', tag, '变更说明', 'fake', desktop ? directory : undefined, request)
  return { state, release, writes, run }
}

for (const first of [true, false]) {
  test(`发布顺序：${first ? '桌面' : '服务'}先完成，只创建一次，三件资产和正文同属 ID 42`, async t => {
    const { run, release, writes } = fixture(t)
    await run(first)
    assert.equal(release.body, '变更说明')
    await run(!first)
    await run(true) // 同一构建重跑无需重新上传
    assert.equal(release.prerelease, true)
    assert.deepEqual(release.assets.map(asset => asset.name), names)
    assert.equal(writes.filter(w => w === 'POST /releases').length, 1)
    assert.equal(writes.filter(w => w === 'PATCH /releases/42').length, 2)
  })
}

test('服务端更新已有 Release，创建遇到 422 也只复查后按 ID 更新', async t => {
  for (const exists of [true, false]) {
    const { state, run, writes, release } = fixture(t)
    state.exists = exists
    state.conflict = true
    await run(false)
    assert.deepEqual(writes, [...(exists ? [] : ['POST /releases']), 'PATCH /releases/42'])
    assert.equal(release.body, '变更说明')
  }
})

test('创建前确认 Git 标签存在，标签已删除时禁止 POST', async () => {
  const calls: string[] = []
  const request: typeof fetch = async (url, options) => {
    assert.equal(options?.method, 'GET')
    const path = new URL(String(url)).pathname
    calls.push(options?.method + ' ' + path)
    return path === '/repos/test/repo/releases' ? Response.json([]) : new Response(null, { status: 404 })
  }
  await assert.rejects(publishRelease('test/repo', tag, 'notes', 'fake', undefined, request), /HTTP 404/)
  assert.deepEqual(calls, ['GET /repos/test/repo/releases', 'GET /repos/test/repo/git/ref/tags/' + tag])
})

test('桌面更新后复查的唯一 ID 已变化，上传前停止', async t => {
  const { state, run, writes } = fixture(t)
  state.exists = true
  state.afterPatch = { id: 43 }
  await assert.rejects(run(true), /Expected release 42 .*found 43/)
  assert.deepEqual(writes, ['PATCH /releases/42'])
})

test('PATCH 成功但回读正文不符或仍为草稿，验收失败', async t => {
  for (const mismatch of [{ body: 'old' }, { draft: true }]) {
    const { state, run, writes } = fixture(t)
    state.exists = true
    state.afterPatch = mismatch
    await assert.rejects(run(false), /Release metadata mismatch/)
    assert.deepEqual(writes, ['PATCH /releases/42'])
  }
})

test('替换 blockmap 时删除或上传失败，重跑只修复该附件', async t => {
  const remove = 'DELETE /releases/assets/101'
  const upload = 'POST /releases/42/assets'
  for (const failed of [remove, upload]) {
    const { state, run, writes, release } = fixture(t)
    await run(true)
    release.assets[1].digest = 'sha256:old'
    writes.length = 0
    state.failWrite = failed
    await assert.rejects(run(true), /HTTP 503/)
    assert.equal(writes.at(-1), failed)
    assert.equal(release.assets.length, failed === remove ? 3 : 2)

    state.failWrite = ''
    writes.length = 0
    await run(true)
    assert.deepEqual(writes, ['PATCH /releases/42', ...(failed === remove ? [remove] : []), upload])
    assert.deepEqual(release.assets.map(asset => asset.id), [100, 102, 103])
    assert.equal(release.assets[2].name, names[1])
  }
})

test('发布 CLI 缺少任一必填环境变量时直接退出', () => {
  const required = { GITHUB_REPOSITORY: 'test/repo', GITHUB_REF_NAME: tag, GH_TOKEN: 'fake' }
  for (const key of Object.keys(required)) {
    const result = spawnSync(process.execPath, ['tools/github-release.mts', 'service'], {
      cwd: new URL('../../', import.meta.url), encoding: 'utf8',
      env: { ...process.env, ...required, [key]: undefined },
    })
    assert.equal(result.status, 1, key)
    assert.match(result.stderr, /Expected service or desktop, GITHUB_REPOSITORY, GITHUB_REF_NAME and GH_TOKEN/)
  }
})

test('分页发现同标签的不同 ID，列出全部冲突并停止写入', async () => {
  const request: typeof fetch = async (url, options) => {
    assert.equal(options?.method, 'GET')
    if (String(url).endsWith('page=1')) {
      return Response.json([{ tag_name: tag, id: 7 }], { headers: { Link: '<page=2>; rel="next"' } })
    }
    return Response.json([{ tag_name: 'v1.2.3', id: 5 }, { tag_name: tag, id: 9, draft: true }])
  }
  await assert.rejects(publishRelease('test/repo', tag, 'notes', 'fake', undefined, request), /Duplicate releases.*7, 9/)
})

test('创建返回 422 后复查为空或出现多个 ID 时停止，不再次创建或更新', async () => {
  for (const ids of [[], [7, 9]]) {
    let posts = 0
    const request: typeof fetch = async (url, options) => {
      if (options?.method === 'POST') {
        assert.equal(++posts, 1)
        return new Response('already exists', { status: 422 })
      }
      assert.equal(options?.method, 'GET')
      if (String(url).includes('/git/ref/')) return Response.json({})
      return Response.json(posts ? ids.map(id => ({ id, tag_name: tag })) : [])
    }
    await assert.rejects(publishRelease('test/repo', tag, 'notes', 'fake', undefined, request),
      ids.length ? /Duplicate releases.*7, 9/ : /HTTP 422/)
    assert.equal(posts, 1)
  }
})

test('重跑只替换摘要不符的 blockmap，保留安装包和清单', async t => {
  const { run, release, writes } = fixture(t)
  await run(true)
  release.assets[1].digest = 'sha256:old'
  writes.length = 0
  await run(true)
  assert.deepEqual(writes, ['PATCH /releases/42', 'DELETE /releases/assets/101', 'POST /releases/42/assets'])
  assert.deepEqual(release.assets.map(asset => asset.id), [100, 102, 103])
  assert.equal(release.assets[2].name, names[1])
})

test('列表查询失败不能当作空列表，上传后缺摘要不能通过验收', async t => {
  const request: typeof fetch = async (_, options) => {
    assert.equal(options?.method, 'GET')
    return new Response('', { status: 403 })
  }
  await assert.rejects(publishRelease('test/repo', tag, 'notes', 'fake', undefined, request), /HTTP 403/)
  const { state, run } = fixture(t)
  state.corrupt = true
  await assert.rejects(run(true), /mismatched asset.*\.exe/)
})
