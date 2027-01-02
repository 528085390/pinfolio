// DDD 四个核心限界上下文 + 共享内核的纯领域与用例单元测试（零 SQLite / HTTP / FS 依赖）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ConflictError,
  DomainError,
  InsufficientStorageError,
  NotFoundError,
  PayloadTooLargeError,
  TooManyRequestsError,
  UnauthorizedError,
  ValidationError,
  isDomainError,
} from '../../server/shared/domain/errors.js'
import { parsePageParams, toPageResult } from '../../server/shared/domain/pagination.js'
import { isHttpUrl } from '../../server/shared/domain/url.js'
import { IdentityUseCases } from '../../server/contexts/identity/application/identity-use-cases.js'
import { LoginLimiter } from '../../server/contexts/identity/domain/limiter.js'
import type { IdentityRepository } from '../../server/contexts/identity/domain/repositories.js'
import type { ApiTokenRow, SessionRow } from '../../server/contexts/identity/domain/session.js'
import { ServicesUseCases } from '../../server/contexts/services/application/services-use-cases.js'
import type { ServicesData, ServicesLedger, ServicesPayload } from '../../server/contexts/services/domain/model.js'
import type { ServicesLedgerRepository } from '../../server/contexts/services/domain/repositories.js'
import { NotesUseCases } from '../../server/contexts/notes/application/notes-use-cases.js'
import type { NoteView } from '../../server/contexts/notes/domain/note.js'
import type { NotesRepository } from '../../server/contexts/notes/domain/repositories.js'
import { extractTags } from '../../server/contexts/notes/domain/tags.js'
import { attachmentIdsIn } from '../../server/contexts/notes/domain/attachments.js'
import {
  AssetsUseCases,
  ExpiryStatsUseCases,
  FieldsUseCases,
  TagsUseCases,
} from '../../server/contexts/assets/application/assets-use-cases.js'
import { classifyExpiry } from '../../server/contexts/assets/domain/expiry.js'
import type {
  AssetsRepository,
  ExpiryStatsRepository,
  FieldsRepository,
  TagsRepository,
} from '../../server/contexts/assets/domain/repositories.js'

test('shared/domain: DomainError 错误体系与分页值对象', () => {
  const cases: Array<[DomainError, number]> = [
    [new ValidationError('bad'), 400],
    [new UnauthorizedError('no'), 401],
    [new NotFoundError('missing'), 404],
    [new ConflictError('dup'), 409],
    [new PayloadTooLargeError('big'), 413],
    [new TooManyRequestsError('slow', { retryAfterSeconds: 12.2 }), 429],
    [new InsufficientStorageError('full'), 507],
  ]
  for (const [err, status] of cases) {
    assert.equal(isDomainError(err), true)
    assert.equal(err.status, status)
  }
  const limited = new TooManyRequestsError('slow', { retryAfterSeconds: 12.2 })
  assert.equal(limited.headers?.['Retry-After'], '13')
  assert.equal(isDomainError(new Error('plain')), false)

  assert.deepEqual(parsePageParams('20', '40'), { limit: 20, offset: 40 })
  assert.deepEqual(parsePageParams('9999', '-5'), { limit: 500, offset: 0 })
  assert.deepEqual(toPageResult(['a', 'b'], 5, 2), { items: ['a', 'b'], total: 5, offset: 2, hasMore: true })
  assert.equal(isHttpUrl('https://example.com'), true)
  assert.equal(isHttpUrl('javascript:alert(1)'), false)
})

test('identity: 纯内存仓储覆盖初始化、策略、限流、改密踢旧会话与令牌生命周期', async () => {
  const settings = new Map<string, string>()
  const sessions = new Map<string, SessionRow & { token: string }>()
  const tokens = new Map<string, ApiTokenRow & { token: string }>()
  let seq = 0

  const repo: IdentityRepository = {
    getSetting: async (k) => settings.get(k) ?? null,
    setSetting: async (k, v) => { settings.set(k, v) },
    deleteSetting: async (k) => { settings.delete(k) },
    createSession: async (opts = {}) => {
      const id = 's' + (++seq)
      const token = 't_' + id
      const iso = new Date().toISOString()
      const expiresAt = new Date(Date.now() + 3600_000).toISOString()
      sessions.set(id, { id, token, ua: opts.ua ?? '', ip: opts.ip ?? '', createdAt: iso, lastSeenAt: iso, expiresAt })
      return { id, token, expiresAt }
    },
    findValidSession: async (token) => {
      for (const s of sessions.values()) if (s.token === token) return s
      return null
    },
    touchSession: async () => true,
    deleteSession: async (id) => { sessions.delete(id) },
    deleteOtherSessions: async (keepId) => {
      for (const id of [...sessions.keys()]) if (id !== keepId) sessions.delete(id)
    },
    deleteExpiredSessions: async () => 0,
    listSessions: async () => [...sessions.values()],
    createApiToken: async (name) => {
      const id = 'k' + (++seq)
      const token = 'pb_' + id
      tokens.set(id, { id, name, token, createdAt: new Date().toISOString(), lastUsedAt: null })
      return { id, name, token }
    },
    listApiTokens: async () => [...tokens.values()],
    deleteApiToken: async (id) => { tokens.delete(id) },
    findApiTokenByRawToken: async (raw) => {
      for (const t of tokens.values()) if (t.token === raw) return t.id
      return null
    },
  }

  const uc = new IdentityUseCases({ repo, limiter: new LoginLimiter({ maxFailures: 2, baseBackoffMs: 1000 }) })
  assert.equal((await uc.getAuthState(null)).setupRequired, true)
  await assert.rejects(() => uc.setupPassword('1234', { ua: 'test', ip: '1.1.1.1' }), ValidationError)

  const s1 = await uc.setupPassword('supersecret', { ua: 'ua1', ip: '1.1.1.1' })
  await assert.rejects(() => uc.setupPassword('anotherpass', { ua: 'ua2', ip: '1.1.1.1' }), ConflictError)

  const s2 = await uc.login('supersecret', { ua: 'ua2', ip: '2.2.2.2' })
  await assert.rejects(() => uc.login('wrong', { ua: 'ua', ip: '3.3.3.3' }), UnauthorizedError)
  await assert.rejects(() => uc.login('wrong', { ua: 'ua', ip: '3.3.3.3' }), UnauthorizedError)
  await assert.rejects(() => uc.login('supersecret', { ua: 'ua', ip: '3.3.3.3' }), TooManyRequestsError)

  const cur = (await uc.findCurrentSession(s1.token))!
  const devices = await uc.listDevices(cur)
  assert.equal(devices.length, 2)
  assert.equal(devices.find((d) => d.id === s1.id)?.current, true)
  assert.equal(devices.find((d) => d.id === s2.id)?.current, false)

  await uc.changePassword(cur, 'supersecret', 'newstrongpass')
  assert.equal((await uc.listDevices(cur)).length, 1)

  const apiTok = await uc.createApiToken(cur, '')
  assert.equal(apiTok.name, 'token')
  assert.equal(await uc.resolveBearerToken(apiTok.token), apiTok.id)
  await uc.revokeApiToken(cur, apiTok.id)
  assert.equal(await uc.resolveBearerToken(apiTok.token), null)
})

test('services: 纯内存仓储覆盖聚合不变量、稳定错误码与 monitorNames 合并', async () => {
  let state: ServicesData = { servers: [], services: [], deploys: [], monitors: {} }
  const repo: ServicesLedgerRepository = {
    load: async (): Promise<ServicesPayload> => ({ ...state, file: 'memory.json' }),
    save: async (data): Promise<ServicesPayload> => { state = data; return { ...state, file: 'memory.json' } },
    readLedger: async (): Promise<ServicesLedger> => ({ status: 'ok', path: 'memory.json', raw: '{}', data: state }),
    listBackups: async () => [],
  }
  const uc = new ServicesUseCases(repo)

  await uc.addServer({ id: 'os', name: 'OS', vendor: 'OCI', ip: '1.1.1.1', user: 'ubuntu', monitors: [12] }, { '12': 'HTTP 200' })
  await uc.addService({ id: 'pin', name: 'Pinfolio', kind: 'service', summary: 'main' })
  await uc.addDeploy({ server: 'os', service: 'pin', path: '/opt/pin', runtime: 'docker' })
  assert.equal((await uc.getLedger()).monitors['12'], 'HTTP 200')

  await assert.rejects(
    () => uc.removeServer('os'),
    (err: unknown) => err instanceof ConflictError && err.code === 'conflict' && err.includeCode === true,
  )
  await assert.rejects(
    () => uc.removeService('ghost'),
    (err: unknown) => err instanceof NotFoundError && err.code === 'not_found' && err.includeCode === true,
  )
  await assert.rejects(
    () => uc.addServer({ id: 'BAD ID', name: 'bad' }),
    (err: unknown) => err instanceof ValidationError && err.code === 'invalid' && err.includeCode === true,
  )

  await uc.removeDeploy('os:pin')
  await uc.removeServer('os')
  await uc.removeService('pin')
  assert.equal((await uc.getLedger()).servers.length, 0)
})

test('notes: 纯内存仓储覆盖正文校验、空补丁跳过、A1 删除委派与标签/附件引用解析', async () => {
  let nextId = 1
  let deletedId: number | null = null
  let updateCalls = 0
  const store = new Map<number, NoteView>()

  const repo: NotesRepository = {
    findPage: async (_filter, page) => {
      const all = [...store.values()]
      return { items: all.slice(page.offset, page.offset + page.limit), total: all.length }
    },
    findById: async (id) => store.get(id) ?? null,
    create: async (cmd) => {
      const view: NoteView = {
        version: 1,
        id: nextId++,
        content: cmd.content,
        pinned: Boolean(cmd.pinned),
        archived: Boolean(cmd.archived),
        done: Boolean(cmd.done),
        scope: cmd.scope ?? 'normal',
        projects: [],
        assetId: cmd.assetId,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        tags: [],
        asset: null,
        attachments: [],
      }
      store.set(view.id, view)
      return view
    },
    update: async (id, patch) => {
      updateCalls++
      const cur = store.get(id)!
      const next: NoteView = {
        ...cur,
        content: patch.content ?? cur.content,
        pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : cur.pinned,
      }
      store.set(id, next)
      return next
    },
    deleteWithAttachments: async (id) => {
      deletedId = id
      store.delete(id)
    },
  }

  const uc = new NotesUseCases(repo)
  await assert.rejects(() => uc.createNote({ content: '   ' }), ValidationError)
  await assert.rejects(() => uc.getNote(999), NotFoundError)

  const n = await uc.createNote({ content: '记录 ![](/api/attachments/7) #运维 #待办' })
  assert.deepEqual(extractTags(n.content), ['运维', '待办'])
  assert.deepEqual(attachmentIdsIn(n.content), [7])

  const unchanged = await uc.updateNote(n.id, {})
  assert.equal(unchanged.id, n.id)
  assert.equal(updateCalls, 0)

  const updated = await uc.updateNote(n.id, { pinned: true })
  assert.equal(updated.pinned, true)
  assert.equal(updateCalls, 1)

  const page = await uc.listNotes({}, '10', '0')
  assert.equal(page.total, 1)
  assert.equal(page.hasMore, false)

  await assert.rejects(
    () => uc.deleteNote(n.id, { confirm: 'permanent' }),
    (e: unknown) => e instanceof ValidationError && e.code === 'invalid_version',
  )
  await assert.rejects(
    () => uc.deleteNote(n.id, { versionRaw: '', confirm: 'permanent' }),
    (e: unknown) => e instanceof ValidationError && e.code === 'invalid_version',
  )
  await assert.rejects(
    () => uc.deleteNote(n.id, { versionRaw: '' }),
    (e: unknown) => e instanceof ValidationError && e.code === 'invalid_version',
  )
  await assert.rejects(
    () => uc.deleteNote(n.id, { versionRaw: '1' }),
    (e: unknown) => e instanceof ValidationError && e.code === 'confirm_required',
  )
  await uc.deleteNote(n.id)
  assert.equal(deletedId, n.id)
  await assert.rejects(() => uc.getNote(n.id), NotFoundError)
})

test('assets: 纯内存仓储覆盖字段/标签校验与全量到期分类', async () => {
  const assetRepo: AssetsRepository = {
    findPage: async () => ({ items: [], total: 0 }),
    findDetailById: async () => null,
    findRawForMerge: async () => null,
    create: async (p) => ({
      id: 1, name: p.name, kind: p.kind, status: p.status, location: p.location, vendor: p.vendor,
      serial: p.serial, price: p.price, currency: p.currency, purchasedAt: p.purchased_at,
      expiresAt: p.expires_at, url: p.url, notes: p.notes, custom: {}, createdAt: '', updatedAt: '',
      tags: [], noteCount: 0,
    }),
    update: async () => { throw new Error('unused') },
    remove: async () => {},
  }
  const assetsUc = new AssetsUseCases(assetRepo)
  await assert.rejects(() => assetsUc.createAsset({ name: '  ' }), ValidationError)
  await assert.rejects(() => assetsUc.getAssetDetail(42), NotFoundError)
  assert.equal((await assetsUc.createAsset({ name: 'Laptop' })).name, 'Laptop')

  const tagNames = new Set(['运维'])
  const tagsUc = new TagsUseCases({
    listSummaries: async () => [],
    noteCounts: async () => ({}),
    existsByName: async (n) => tagNames.has(n),
    create: async (name, color) => { tagNames.add(name); return { id: 1, name, color } },
    update: async () => undefined,
    remove: async () => {},
  } satisfies TagsRepository)
  await assert.rejects(() => tagsUc.createTag({ name: '  # ' }), ValidationError)
  await assert.rejects(() => tagsUc.createTag({ name: '#运维' }), ConflictError)
  assert.equal((await tagsUc.createTag({ name: '#新标签' })).name, '新标签')

  const fieldKeys = new Set(['renew_cycle'])
  const fieldsUc = new FieldsUseCases({
    listAll: async () => [],
    existsByKey: async (k) => fieldKeys.has(k),
    create: async (cmd) => ({ id: 1, ...cmd, sort: 10 }),
    update: async () => undefined,
    remove: async () => {},
  } satisfies FieldsRepository)
  await assert.rejects(() => fieldsUc.createField({ key: '1bad', label: 'bad' }), ValidationError)
  await assert.rejects(() => fieldsUc.createField({ key: 'renew_cycle', label: 'dup' }), ConflictError)
  assert.equal((await fieldsUc.createField({ key: 'region', label: 'Region', type: 'unknown' })).type, 'text')

  assert.equal(classifyExpiry(-1), 'expired')
  assert.equal(classifyExpiry(0), 'soon')
  assert.equal(classifyExpiry(30), 'soon')
  assert.equal(classifyExpiry(31), 'normal')
  assert.equal(classifyExpiry(null), null)

  const now = new Date('2026-12-01T12:00:00Z')
  const statsRepo: ExpiryStatsRepository = {
    listExpiringCandidates: async () => [
      { id: 1, name: 'exp', kind: 'domain', status: 'active', expiresAt: '2026-11-30' },
      { id: 2, name: 'soon', kind: 'server', status: 'active', expiresAt: '2026-12-15' },
      { id: 3, name: 'later', kind: 'device', status: 'active', expiresAt: '2027-02-01' },
      { id: 4, name: 'retired', kind: 'domain', status: 'retired', expiresAt: '2026-11-01' },
      { id: 5, name: 'bad', kind: 'other', status: 'active', expiresAt: 'invalid-date' },
    ],
  }
  const summary = await new ExpiryStatsUseCases(statsRepo).getSummary(now)
  assert.equal(summary.expired, 1)
  assert.equal(summary.expiringSoon, 1)
  assert.equal(summary.expiring.length, 3)
})
