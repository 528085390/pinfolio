import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import { isolatedEnv } from '../isolation.mjs'
import { createTar, readTar, type TarEntry } from '../../server/backup/tar.js'
import { restorePackage } from '../../server/backup/restore.js'
import { generateSecret } from '../../server/secrets/crypto.js'

const password = 'sqlite-test-login-20'
const bytes = Buffer.from('# 附件\nSQLite restore\n')
const ledger = {
  servers: [{ id: 'node-a', name: '测试主机' }],
  services: [{ id: 'svc', name: '测试服务', kind: 'service' }],
  deploys: [{ server: 'node-a', service: 'svc', runtime: 'compose', path: '/srv/example' }],
  monitors: {},
}

async function start(dataDir: string, servicesFile = '') {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port
  await new Promise<void>(resolve => socket.close(() => resolve()))
  const base = 'http://127.0.0.1:' + port
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: {
      ...process.env, ...isolatedEnv({ dataDir, port, password: '' }),
      DATABASE_URL: '', NODE_ENV: 'test', PINBOARD_SECRET: '', SERVICES_FILE: servicesFile,
      BACKUP: '1', BACKUP_DIR: join(dataDir, 'backups'), PINBOARD_METRICS_BASE: base + '/',
      MONITOR_ACTIONS: join(dataDir, 'monitor-actions.json'), MONITOR_SNAPSHOT: join(dataDir, 'monitors.md'),
    },
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  let log = ''
  child.stderr.on('data', chunk => { log += chunk })
  const closed = once(child, 'close')
  const stop = async () => { child.kill(); await closed }
  let cookie = ''
  async function request(path: string, body?: object) {
    const upload = Buffer.isBuffer(body)
    const res = await fetch(base + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, ...(upload ? { 'x-pinfolio-upload': '1' } : { 'content-type': 'application/json' }) },
      body: upload ? new Uint8Array(body) : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) assert.fail(path + ' ' + res.status + ' ' + await res.text())
    cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie
    return res
  }
  const json = async (path: string, body?: object) => (await request(path, body)).json()
  try {
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      const health = await json('health').catch(() => null)
      if (health) {
        assert.equal(health.testMode, true)
        assert.equal(health.isolated, true)
        return { json, request, stop }
      }
      await delay(100)
    }
    throw new Error('隔离实例启动失败 ' + log)
  } catch (err) {
    await stop()
    throw err
  }
}

test('SQLite 真实备份 → CLI 数据目录 → 新进程登录、关联、附件字节、台账和凭据读回', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pinfolio-restore-http-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const source = join(root, 'custom source')
  const servicesFile = join(root, 'custom ledger.json')
  const target = join(root, 'custom target')
  mkdirSync(source)
  mkdirSync(target)
  writeFileSync(servicesFile, JSON.stringify(ledger))
  writeFileSync(join(source, 'monitor-links.json'), '{}')
  const server = await start(source, servicesFile)
  let file: string
  let noteId: number
  let attachmentId: number
  try {
    await server.json('auth/setup', { password })
    const upload = await server.json('attachments?name=test.md', bytes)
    attachmentId = upload.id
    noteId = (await server.json('notes', { content: '[test.md](' + upload.url + ')' })).id
    await server.json('notes', { content: '第二条便签' })
    await server.json('relations', {
      fromRef: { kind: 'note', id: noteId }, toRef: { kind: 'service', id: 'svc' }, relationType: 'documents',
    })
    await server.json('backup/remote/config', {
      type: 'postgres', host: '127.0.0.1', port: 1, database: 'test', user: 'test', password: 'fixture-secret',
    })
    const backup = await server.json('backup/run', { only: 'local' })
    assert.equal(backup.report.local.ok, true)
    file = join(source, 'backups', (await server.json('backup/local')).files[0].name)
  } finally { await server.stop() }

  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'tools/restore.ts', '--backup', file, ...args], {
    encoding: 'utf8', env: { ...process.env, PINBOARD_DATA: source, PINBOARD_SECRET: '', SERVICES_FILE: servicesFile },
  })
  const stage = join(root, 'stage')
  const extracted = run('--target', stage)
  assert.equal(extracted.status, 0, extracted.stderr)
  assert.match(extracted.stdout, /仅暂存.*--data-dir/)
  assert.ok(existsSync(join(stage, 'data', 'services.json')))
  assert.equal(run('--target', source, '--data-dir').status, 2)
  assert.equal(run('--target', target, '--data-dir', '--services-file', servicesFile).status, 1)
  assert.deepEqual(readdirSync(target), [])
  const result = run('--target', target, '--data-dir')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /已校验解包.*忽略环境中的 SERVICES_FILE.*可运行数据目录.*未验证运行时读回/s)
  assert.deepEqual(readFileSync(join(target, 'pinboard.db')), readFileSync(join(stage, 'pinboard.db')))
  assert.deepEqual(readFileSync(join(target, 'secret.key')), readFileSync(join(source, 'secret.key')))
  assert.equal(readFileSync(join(target, 'monitor-links.json'), 'utf8'), '{}')
  assert.ok(!existsSync(join(target, 'data')))
  assert.deepEqual(readdirSync(target).filter(f => f.startsWith('pinboard.db-')), [])
  const db = new DatabaseSync(join(target, 'pinboard.db'), { readOnly: true })
  try {
    assert.ok(db.prepare('SELECT 1 FROM note_attachments WHERE note_id=? AND attachment_id=?').get(noteId, attachmentId))
    assert.match(String(db.prepare("SELECT value FROM settings WHERE key='backup.remote'").get()?.value), /enc:v1:/)
  } finally { db.close() }

  const restored = await start(target)
  try {
    assert.equal((await restored.json('auth/state')).setupRequired, false)
    await restored.json('auth/login', { password })
    const notes = await restored.json('notes?archived=all')
    assert.equal(notes.length, 2)
    assert.equal(notes.find((n: {id: number}) => n.id === noteId).content, '[test.md](/api/attachments/' + attachmentId + ')')
    const res = await restored.request('attachments/' + attachmentId)
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes)
    const links = await restored.json('relations?kind=service&id=svc&direction=in')
    assert.deepEqual(links.items.map((i: { stableRef: unknown }) => i.stableRef), [{ kind: 'note',id: noteId }])
    assert.equal(links.items[0].edge.relationType,'documents')
    const services = await restored.json('services')
    assert.equal(services.file, join(target, 'services.json'))
    assert.deepEqual(services.servers.map((s: {id: string}) => s.id), ['node-a'])
    assert.deepEqual(services.services.map((s: {id: string}) => s.id), ['svc'])
    assert.equal(services.deploys.length, 1)
    assert.equal(services.deploys[0].server, 'node-a')
    assert.equal(services.deploys[0].service, 'svc')
    assert.equal((await restored.json('backup')).remote.config.hasPassword, true)
  } finally { await restored.stop() }

  // 重新计算清单，证明检查覆盖文件与数据库之间的关联，而非只比对清单。
  const original = readTar(gunzipSync(readFileSync(file))).filter(e => e.name !== 'manifest.json')
  const dir = join(root, 'another')
  const custom = join(root, 'export', 'ledger.json')
  const previous = process.env.PINBOARD_SECRET
  t.after(() => {
    if (previous === undefined) delete process.env.PINBOARD_SECRET
    else process.env.PINBOARD_SECRET = previous
  })
  const attempt = (entries: TarEntry[], secret = '', targetDir = dir) => {
    const archive = join(root, 'legacy.tar.gz')
    writeFileSync(archive, gzipSync(createTar(withManifest(entries))))
    process.env.PINBOARD_SECRET = secret
    return restorePackage({ file: archive, targetDir, mode: 'data', servicesFile: targetDir === dir ? custom : undefined })
  }
  for (const [name, error] of [['data/secret.key', /缺少 secret.key/], ['data/uploads/1.bin', /本地附件/]] as const) {
    assert.match(attempt(original.filter(e => e.name !== name)).errors.join(), error)
  }
  assert.match(attempt(original.map(e => e.name === 'data/secret.key' ? { ...e, data: Buffer.from(generateSecret()) } : e)).errors.join(), /密钥不匹配/)
  assert.match(attempt(original, generateSecret()).errors.join(), /PINBOARD_SECRET 与归档/)
  assert.match(attempt(original.map(e => e.name === 'data/uploads/1.bin' ? { ...e, data: Buffer.alloc(bytes.length) } : e)).errors.join(), /本地附件/)
  assert.ok(!existsSync(dir) && !existsSync(custom))
  const external = join(root, 'environment-key')
  const secret = readFileSync(join(source, 'secret.key'), 'utf8').trim()
  const byEnv = attempt(original.filter(e => e.name !== 'data/secret.key'), secret, external)
  assert.deepEqual(byEnv.errors, [])
  assert.match(byEnv.warnings.join(), /同一 PINBOARD_SECRET/)
  assert.ok(!existsSync(join(external, 'secret.key')))
  const noLedger = attempt(original.filter(e => e.name !== 'data/services.json'), '', join(root, 'no-ledger'))
  assert.deepEqual(noLedger.errors, [])
  assert.match(noLedger.warnings.join(), /缺少服务部署台账/)
  assert.deepEqual(attempt(original.map(e => ({ ...e, name: e.name.replace(/^data\//, '') }))).errors, [])
  assert.deepEqual(JSON.parse(readFileSync(custom, 'utf8')), ledger)
  assert.deepEqual(readFileSync(join(dir, 'uploads/1.bin')), bytes)
  assert.deepEqual(JSON.parse(readFileSync(servicesFile, 'utf8')), ledger)
})

function withManifest(entries: TarEntry[]) {
  const members = entries.map(({ name, data }) => ({
    name, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
  }))
  return [{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ members })) }, ...entries]
}

test('SQLite 拒绝不完整、冲突、非法归档与非空或活跃目标，失败不发布任何成员', t => {
  const root = mkdtempSync(join(tmpdir(), 'pinfolio-restore-invalid-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const targetDir = join(root, 'dest')
  const currentDataDir = join(root, 'active')
  mkdirSync(targetDir)
  mkdirSync(currentDataDir)
  const file = join(root, 'test.tar.gz')
  const opts = { file, targetDir, currentDataDir, mode: 'data' as const }
  const db = { name: 'pinboard.db', data: Buffer.from('fixture') }
  const item = { name: 'data/services.json', data: Buffer.from('{}') }
  const valid = withManifest([db, item])
  const reject = (entries: TarEntry[], error: RegExp) => {
    writeFileSync(file, gzipSync(createTar(entries)))
    const report = restorePackage(opts)
    assert.match(report.errors.join(), error)
    assert.deepEqual(report.restored, [])
    assert.deepEqual(readdirSync(targetDir), [])
  }
  reject([...valid, valid[0]], /重复 manifest/)
  reject([...valid, item], /重复/)
  reject(withManifest([db, item, item]), /清单成员无效或重复/)
  reject(valid.slice(0, -1), /缺少清单成员/)
  reject(withManifest([item]), /缺少 SQLite/)
  reject([...valid.slice(0, -1), { ...item, data: Buffer.from('[]') }], /成员校验失败/)
  reject([...valid.slice(0, -1), { ...item, data: Buffer.from('!') }], /成员校验失败/)
  reject(withManifest([db, item, { ...item, name: 'services.json' }]), /冲突/)
  const missing = withManifest([db])
  missing[0].data = Buffer.from(JSON.stringify({ ...JSON.parse(missing[0].data.toString()), ledger: { status: 'ok' } }))
  reject(missing, /清单台账状态/)
  reject(withManifest([db, { ...item, data: Buffer.from('[]') }]), /services.json/)
  reject(withManifest([db, { ...item, data: Buffer.from('{"deploys":[{"server":"missing","service":"missing"}]}') }]), /部署关系/)
  for (const name of ['../outside', 'data/../outside', '/abs', 'D:/x', 'data/uploads/x:stream', 'data/CON', 'data/uploads/x.', 'data\\bad']) {
    reject(withManifest([db, { name, data: bytes }]), /非法路径/)
  }
  assert.equal(existsSync(join(root, 'outside')), false)
  for (const name of ['data/pinboard.db', 'pinboard.db-wal', 'pinboard.db-shm', 'unknown/file']) {
    reject(withManifest([db, { name, data: bytes }]), /无法映射/)
  }
  writeFileSync(file, gzipSync(createTar(valid).subarray(0, -512)))
  assert.match(restorePackage(opts).errors.join(), /tar end/)
  assert.throws(() => restorePackage({ ...opts, targetDir: currentDataDir }), /当前实例/)
  const alias = join(root, 'alias')
  symlinkSync(currentDataDir, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => restorePackage({ ...opts, targetDir: join(alias, 'new') }), /当前实例/)
  const linkedTarget = join(root, 'linked-target')
  symlinkSync(targetDir, linkedTarget, process.platform === 'win32' ? 'junction' : 'dir')
  assert.match(restorePackage({ ...opts, targetDir: linkedTarget }).errors.join(), /拒绝链接/)
  for (const name of ['pinboard.db-wal', 'pinboard.db', 'services.json']) {
    writeFileSync(join(targetDir, name), 'preserve')
    assert.match(restorePackage(opts).errors.join(), /空目录/)
    assert.equal(readFileSync(join(targetDir, name), 'utf8'), 'preserve')
  }
})
