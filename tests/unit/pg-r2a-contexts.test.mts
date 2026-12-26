import { realPg } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { ConflictError, UnauthorizedError, ValidationError } from '../../server/shared/domain/errors.js'
import { migratePg, PgUnitOfWork, type PgConfig } from '../../server/db/pg/index.js'
import { IdentityUseCases } from '../../server/contexts/identity/application/identity-use-cases.js'
import { PgIdentityRepository } from '../../server/contexts/identity/infrastructure/pg-identity-repository.js'
import {
  AssetsUseCases,
  ExpiryStatsUseCases,
  FieldsUseCases,
  TagsUseCases,
} from '../../server/contexts/assets/application/assets-use-cases.js'
import { Renewals } from '../../server/contexts/assets/application/renewals.js'
import { shanghaiDay } from '../../server/contexts/assets/domain/expiry.js'
import {
  PgAssetsRepository,
  PgExpiryStatsRepository,
  PgFieldsRepository,
  PgTagsRepository,
  readAssetLinksPg,
} from '../../server/contexts/assets/infrastructure/pg-assets-repository.js'
import { PgRenewalsRepository } from '../../server/contexts/assets/infrastructure/pg-renewals-repository.js'
import { QueryImpact } from '../../server/contexts/services/application/impact.js'
import { ServicesUseCases } from '../../server/contexts/services/application/services-use-cases.js'
import { PgServicesRepository } from '../../server/contexts/services/infrastructure/pg-services-repository.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

function addDays(day: string, delta: number): string {
  const [y, m, d] = day.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return dt.toISOString().slice(0, 10)
}

async function runWithRealPg<T>(fn: (baseConfig: PgConfig) => Promise<T>): Promise<T> {
  if (process.env.TEST_DATABASE_URL?.trim()) {
    const probe = await probeTestPg()
    if (!probe.available || !probe.baseConfig) {
      throw new Error(probe.reason ?? 'TEST_DATABASE_URL 不可用')
    }
    return fn(probe.baseConfig)
  }
  return withTempPgCluster(fn)
}

test('PG17 R2-A 集成测试：identity / assets+F1 / services+F2 全链路实跑与并发验证', realPg, async () => {
  await runWithRealPg(async (baseConfig) => {
    await withTestPgSchema(baseConfig, async (pool) => {
      await migratePg(pool)
      const uow = new PgUnitOfWork(pool)

      // ------------------------------------------------------------------
      // 1. identity: 密码初始化、登录/登出/过期清理、API Token 签发/鉴权/更新 last_used_at/吊销
      // ------------------------------------------------------------------
      {
        const idRepo = new PgIdentityRepository(uow)
        const idUc = new IdentityUseCases({ repo: idRepo, uow })

        assert.equal((await idUc.getAuthState(null)).setupRequired, true)
        const setupRace = await Promise.allSettled([
          idUc.setupPassword('strong-pass-1', { ua: 'test-ua-1', ip: '10.0.0.1' }),
          idUc.setupPassword('strong-pass-2', { ua: 'test-ua-2', ip: '10.0.0.2' }),
        ])
        const setupFulfilled = setupRace.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[]
        const setupRejected = setupRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
        assert.equal(setupFulfilled.length, 1, '并发 setupPassword 应仅 1 个成功')
        assert.equal(setupRejected.length, 1, '并发 setupPassword 应仅 1 个失败')
        assert.ok(setupRejected[0].reason instanceof ConflictError, '并发 setupPassword 冲突应抛 409 ConflictError')
        const s1 = setupFulfilled[0].value
        const winningPass = await idUc.login('strong-pass-1', { ua: 'probe', ip: '10.0.0.1' })
          .then(async (s) => { await idUc.logout(s.token); return 'strong-pass-1' })
          .catch(() => 'strong-pass-2')

        await assert.rejects(
          () => idUc.setupPassword('strong-pass-3', { ua: 'test-ua-3', ip: '10.0.0.3' }),
          ConflictError,
        )

        const s2 = await idUc.login(winningPass, { ua: 'test-ua-2', ip: '10.0.0.2' })
        await assert.rejects(
          () => idUc.login('wrong-pass', { ua: 'test-ua-3', ip: '10.0.0.3' }),
          UnauthorizedError,
        )

        // 插入一条已过期 session 并验证过期清理
        const expired = await idRepo.createSession({
          ua: 'expired-ua',
          ip: '10.0.0.9',
          now: Date.now() - 10_000,
          ttlMs: 1_000,
        })
        assert.equal(await idRepo.findValidSession(expired.token), null)
        const cleaned = await idUc.cleanupExpiredSessions()
        assert.equal(cleaned, 1)

        // ip 变更立即持久化
        assert.equal(await idRepo.touchSession(s1.id, Date.now(), 60_000, '10.0.0.11'), true)
        const curSession = (await idUc.findCurrentSession(s1.token))!
        assert.equal(curSession.ip, '10.0.0.11')

        // 登出 s2
        await idUc.logout(s2.token)
        assert.equal(await idUc.findCurrentSession(s2.token), null)

        // API Token 签发、鉴权、last_used_at 更新、列表脱敏、吊销
        const tok = await idUc.createApiToken(curSession, 'ci-bot')
        assert.equal(tok.name, 'ci-bot')
        const listedBefore = await idUc.listApiTokens(curSession)
        assert.equal(listedBefore.length, 1)
        assert.equal(listedBefore[0].lastUsedAt, null)
        assert.equal('token_hash' in (listedBefore[0] as any), false)
        assert.equal('token' in (listedBefore[0] as any), false)

        const resolvedId = await idUc.resolveBearerToken(tok.token)
        assert.equal(resolvedId, tok.id)
        const listedAfter = await idUc.listApiTokens(curSession)
        assert.ok(listedAfter[0].lastUsedAt !== null)

        await idUc.revokeApiToken(curSession, tok.id)
        assert.equal(await idUc.resolveBearerToken(tok.token), null)

        // 改密验证（事务原子更新 + 并发旧口令行锁防双通过）
        const changeRace = await Promise.allSettled([
          idUc.changePassword(curSession, winningPass, 'new-strong-pass-2a'),
          idUc.changePassword(curSession, winningPass, 'new-strong-pass-2b'),
        ])
        assert.equal(changeRace.filter((r) => r.status === 'fulfilled').length, 1, '并发 changePassword 应仅 1 个成功')
        const changeRejected = changeRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
        assert.equal(changeRejected.length, 1, '并发 changePassword 应仅 1 个失败')
        assert.ok(changeRejected[0].reason instanceof UnauthorizedError)
        const newPass = await idUc.login('new-strong-pass-2a', { ua: 'test-ua-4', ip: '10.0.0.4' })
          .then(() => 'new-strong-pass-2a')
          .catch(() => 'new-strong-pass-2b')
        assert.ok(newPass === 'new-strong-pass-2a' || newPass === 'new-strong-pass-2b')
      }

      // ------------------------------------------------------------------
      // 2. assets + F1: CRUD / 筛选分页 / 标签 / 字段 / 续费工作台 / 原子性 / 幂等 / 并发收敛
      // ------------------------------------------------------------------
      let createdHostAssetId = 0
      {
        const assetsUc = new AssetsUseCases(new PgAssetsRepository(uow, uow))
        const tagsUc = new TagsUseCases(new PgTagsRepository(uow))
        const fieldsUc = new FieldsUseCases(new PgFieldsRepository(uow))
        const expiryUc = new ExpiryStatsUseCases(new PgExpiryStatsRepository(uow))

        const field = await fieldsUc.createField({ key: 'region', label: '区域', type: 'select', options: ['tyo', 'sg'] })
        assert.equal(field.key, 'region')
        assert.deepEqual(field.options, ['tyo', 'sg'])
        await assert.rejects(() => fieldsUc.createField({ key: 'region', label: '重复' }), ConflictError)

        const tag = await tagsUc.createTag({ name: '#生产' })
        assert.equal(tag.name, '生产')
        await assert.rejects(() => tagsUc.createTag({ name: '生产' }), ConflictError)

        const today = shanghaiDay()
        const dueOverdue = addDays(today, -3)
        const dueWeek = addDays(today, 4)
        const dueMonth = addDays(today, 18)

        const a1 = await assetsUc.createAsset({
          name: 'Tokyo VPS',
          kind: 'server',
          status: 'active',
          price: 120,
          currency: 'CNY',
          expiresAt: dueOverdue,
          tags: ['生产', '东京'],
          custom: { hostId: 'os', monitorIds: [1], region: 'tyo' },
        })
        createdHostAssetId = a1.id
        const a2 = await assetsUc.createAsset({
          name: 'Domain USD',
          kind: 'domain',
          status: 'active',
          price: 15,
          currency: 'USD',
          expiresAt: dueWeek,
          tags: ['生产'],
        })
        await assetsUc.createAsset({
          name: 'SSL NoPrice',
          kind: 'service',
          status: 'active',
          expiresAt: dueMonth,
        })
        await assetsUc.createAsset({
          name: 'Bad Date Asset',
          kind: 'other',
          status: 'active',
          expiresAt: 'not-a-date',
        })

        // 筛选 + 分页 + 深分页
        const page1 = await assetsUc.listAssets({ q: '', kind: '', status: 'active', tag: '生产' }, '1', '0')
        assert.equal(page1.total, 2)
        assert.equal(page1.items.length, 1)
        const page2 = await assetsUc.listAssets({ q: '', kind: '', status: 'active', tag: '生产' }, '1', '1')
        assert.equal(page2.total, 2)
        assert.equal(page2.items.length, 1)
        assert.notEqual(page1.items[0].id, page2.items[0].id)
        const deep = await assetsUc.listAssets({ q: '', kind: '', status: '', tag: '' }, '10', '999')
        assert.equal(deep.items.length, 0)
        assert.equal(deep.total, 4)

        const detail = await assetsUc.getAssetDetail(a1.id)
        assert.equal(detail.tags.length, 2)

        const expirySummary = await expiryUc.getSummary()
        assert.equal(expirySummary.expired, 1)
        assert.equal(expirySummary.expiringSoon, 2)

        // F1 续费工作台：上海日分桶 + 分币种参考汇总 + 提醒 upsert
        const renewalsRepo = new PgRenewalsRepository(uow, uow)
        const writeRealNote = async (assetId: number, content: string): Promise<number> => {
          const now = new Date().toISOString()
          const r = await uow.query<{ id: string | number }>(
            `INSERT INTO notes (content, asset_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [content, assetId, now, now],
          )
          return Number(r.rows[0].id)
        }
        const renewals = new Renewals(renewalsRepo, writeRealNote, sha256)

        const wb = await renewals.list({ bucket: 'all', limit: '50', offset: '0' })
        assert.equal(wb.today, today)
        assert.deepEqual(wb.counts, { overdue: 1, week: 1, month: 1, invalid: 1 })
        assert.equal(wb.subtotals.CNY, 120)
        assert.equal(wb.subtotals.USD, 15)
        assert.equal(wb.missingPrice, 2)
        assert.equal(wb.pending, 3)

        // 提醒 snooze + mark
        const snoozeDate = addDays(today, 2)
        await renewals.reminder(a2.id, { expectedDue: dueWeek, snoozeUntil: snoozeDate })
        const wbAfterSnooze = await renewals.list({ bucket: 'week' })
        assert.equal(wbAfterSnooze.pending, 0)
        await renewals.reminder(a2.id, { expectedDue: dueWeek, snoozeUntil: null })
        assert.deepEqual(await renewals.reminder(a2.id, { expectedDue: dueWeek, shown: true }), { shown: true })
        assert.deepEqual(await renewals.reminder(a2.id, { expectedDue: dueWeek, shown: true }), { shown: false })

        // 续费登记：写便签失败时整笔 PG 事务干净回滚
        const failingRenewals = new Renewals(
          renewalsRepo,
          async () => { throw new Error('note write failed intentionally') },
          sha256,
        )
        const dueNext1 = addDays(dueOverdue, 365)
        await assert.rejects(
          () => failingRenewals.register(a1.id, {
            requestId: 'req-rollback-1',
            expectedDue: dueOverdue,
            newDue: dueNext1,
            amountMinor: 12000,
            currency: 'CNY',
            noteContent: 'will rollback',
          }),
          /note write failed intentionally/,
        )
        assert.equal((await assetsUc.getAssetDetail(a1.id)).expiresAt, dueOverdue)
        assert.equal((await renewals.history(a1.id)).length, 0)

        // 续费登记：成功提交 + 幂等返回 + 异 hash 409 冲突
        const regInput = {
          requestId: 'req-ok-1',
          expectedDue: dueOverdue,
          newDue: dueNext1,
          amountMinor: 12000,
          currency: 'CNY',
          noteContent: 'renewed 1y',
        }
        const r1 = await renewals.register(a1.id, regInput)
        const r1Replay = await renewals.register(a1.id, regInput)
        assert.equal(r1.id, r1Replay.id)
        assert.ok(r1.noteId && r1.noteId > 0)
        assert.equal((await assetsUc.getAssetDetail(a1.id)).expiresAt, dueNext1)

        await assert.rejects(
          () => renewals.register(a1.id, { ...regInput, amountMinor: 99999 }),
          ConflictError,
        )

        // 并发相同 idempotency_key（两个 Promise.all 并发请求安全收敛不报 500）
        const dueNext2 = addDays(dueWeek, 365)
        const concurrentInput = {
          requestId: 'req-concurrent-1',
          expectedDue: dueWeek,
          newDue: dueNext2,
          amountMinor: 1500,
          currency: 'USD',
        }
        const [c1, c2] = await Promise.all([
          renewals.register(a2.id, concurrentInput),
          renewals.register(a2.id, concurrentInput),
        ])
        assert.equal(c1.id, c2.id)
        assert.equal(c1.requestId, 'req-concurrent-1')
        assert.equal((await renewals.history(a2.id)).length, 1)

        // 验证直接触发 PG 23505 唯一约束冲突路径的安全回查收敛
        let raced = false
        const racedStore = {
          transaction: <T,>(fn: () => Promise<T>) => renewalsRepo.transaction(fn),
          candidates: () => renewalsRepo.candidates(),
          history: (id: number) => renewalsRepo.history(id),
          lookup: (key: string) => renewalsRepo.lookup(key),
          advance: async (_id: number, _due: string, _next: string) => 'Domain USD',
          insert: async (cmd: any, name: string, tdy: string, hash: string) => {
            if (!raced) {
              raced = true
              const err = new Error('duplicate key value violates unique constraint') as Error & { code?: string }
              err.code = '23505'
              throw err
            }
            return renewalsRepo.insert(cmd, name, tdy, hash)
          },
          clear: (id: number, due: string) => renewalsRepo.clear(id, due),
          link: (id: number, note: number) => renewalsRepo.link(id, note),
          current: (id: number) => renewalsRepo.current(id),
          mark: (id: number, due: string, tdy: string) => renewalsRepo.mark(id, due, tdy),
          snooze: (id: number, due: string, until: string | null) => renewalsRepo.snooze(id, due, until),
        }
        const racedRenewals = new Renewals(racedStore, writeRealNote, sha256)
        const rConverged = await racedRenewals.register(a2.id, concurrentInput)
        assert.equal(rConverged.id, c1.id)
      }

      // ------------------------------------------------------------------
      // 3. services + F2: 关系化台账 / 版本裁剪 / 乐观锁 409 / JSON 导入导出 / F2 影响查询
      // ------------------------------------------------------------------
      {
        // 插入 2 条真实 monitor 行以满足外键
        const now = new Date().toISOString()
        const m1Res = await uow.query<{ id: string | number }>(
          `INSERT INTO monitors (name, type, active, created_at, updated_at)
           VALUES ('HTTP OK', 'http', TRUE, $1, $1) RETURNING id`,
          [now],
        )
        const m2Res = await uow.query<{ id: string | number }>(
          `INSERT INTO monitors (name, type, active, created_at, updated_at)
           VALUES ('HTTP Down', 'http', TRUE, $1, $1) RETURNING id`,
          [now],
        )
        const m1 = Number(m1Res.rows[0].id)
        const m2 = Number(m2Res.rows[0].id)

        const svcRepo = new PgServicesRepository(uow, uow)
        const svcUc = new ServicesUseCases(svcRepo)

        const v1 = await svcUc.addServer(
          { id: 'os', name: 'OS Tokyo', vendor: 'OCI', ip: '1.1.1.1', user: 'ubuntu', assetId: createdHostAssetId, monitors: [m1] },
          { [String(m1)]: 'HTTP OK' },
        )
        assert.equal(v1.version, 1)
        const v2 = await svcUc.addService({ id: 'pinfolio', name: 'Pinfolio', kind: 'service', summary: 'main app' })
        assert.equal(v2.version, 2)
        const v3 = await svcUc.addDeploy(
          { server: 'os', service: 'pinfolio', path: '/opt/pinfolio', runtime: 'docker', monitor: [m1, m2], autostart: true },
          { [String(m2)]: 'HTTP Down' },
        )
        assert.equal(v3.version, 3)

        // 并发乐观锁 409 冲突测试（Promise.all 真实并发）
        const snapV3 = await svcUc.getLedger()
        assert.equal(snapV3.version, 3)
        const patchRace = await Promise.allSettled([
          svcUc.patchService('pinfolio', { summary: 'updated by window A' }, { expectedVersion: 3 }),
          svcUc.patchService('pinfolio', { summary: 'stale window B' }, { expectedVersion: 3 }),
        ])
        const patchOk = patchRace.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[]
        const patchFail = patchRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
        assert.equal(patchOk.length, 1, '并发 patchService 应仅 1 个成功')
        assert.equal(patchFail.length, 1, '并发 patchService 应恰好 1 个冲突')
        assert.equal(patchOk[0].value.version, 4)
        assert.ok(
          patchFail[0].reason instanceof ConflictError &&
          patchFail[0].reason.status === 409 &&
          patchFail[0].reason.code === 'conflict',
        )

        // JSON 导出 / 导入往返保真 + 容错诊断
        const exported = await svcUc.exportLedgerJson()
        const parsed = JSON.parse(exported)
        assert.equal(parsed.servers.length, 1)
        assert.equal(parsed.services.length, 1)
        assert.equal(parsed.deploys.length, 1)
        assert.equal(parsed.monitors[String(m1)], 'HTTP OK')

        const polluted = JSON.stringify({
          ...parsed,
          servers: [...parsed.servers, { id: 'bad id with spaces', name: 'bad' }],
        })
        const imported = await svcUc.importLedgerJson(polluted)
        assert.equal(imported.diagnostics.droppedServers, 1)
        assert.equal(imported.diagnostics.keptServers, 1)
        assert.ok(imported.diagnostics.warnings.includes('dropped_servers:1'))

        // 写入超过 20 个版本，验证 service_revisions 自动裁剪仅保留最近 20 份
        let ver = imported.payload.version!
        for (let i = 0; i < 20; i++) {
          const next = await svcUc.patchService('pinfolio', { summary: `rev-${i}` }, { expectedVersion: ver })
          ver = next.version!
        }
        const revs = await svcRepo.listRevisions()
        assert.equal(revs.length, 20)
        assert.equal(revs[0].version, ver)
        assert.equal(revs[19].version, ver - 19)

        // F2 影响查询：四类目标（host / service / monitor / asset）与 healthy / down / unknown
        const assetLinks = await readAssetLinksPg(uow)
        const impact = new QueryImpact(svcRepo, {
          readCache: async () => ({
            hosts: [{ id: 'os', name: 'OS Tokyo', fresh: true, monitors: [m1] }],
            monitors: [
              { id: m1, name: 'HTTP OK', active: true, status: 1 },
              { id: m2, name: 'HTTP Down', active: true, status: 0 },
            ],
            assets: assetLinks,
          }),
        })

        const byHost = await impact.execute({ kind: 'host', id: 'os' })
        assert.equal(byHost.target?.name, 'OS Tokyo')
        assert.equal(byHost.deployments.length, 1)
        assert.equal(byHost.deployments[0].status, 'down')

        const byService = await impact.execute({ kind: 'service', id: 'pinfolio' })
        assert.equal(byService.target?.name, 'Pinfolio')
        assert.equal(byService.summary.affectedDeployments, 1)

        const byMonitorOk = await impact.execute({ kind: 'monitor', id: String(m1) })
        assert.equal(byMonitorOk.target?.name, 'HTTP OK')
        assert.equal(byMonitorOk.summary.affectedDeployments, 1)

        const byAsset = await impact.execute({ kind: 'asset', id: String(createdHostAssetId) })
        assert.equal(byAsset.target?.name, 'Tokyo VPS')
        assert.equal(byAsset.summary.affectedDeployments, 1)

        // 再添加一个无心跳的部署验证 unknown，以及仅绑定 healthy monitor 的部署验证 healthy
        await svcUc.addService({ id: 'healthy-svc', name: 'Healthy', kind: 'service', summary: 'ok' })
        await svcUc.addService({ id: 'unknown-svc', name: 'Unknown', kind: 'service', summary: 'no beat' })
        await svcUc.addDeploy({ server: 'os', service: 'healthy-svc', path: '/opt/h', runtime: 'systemd', monitor: [m1] })
        await svcUc.addDeploy({ server: 'os', service: 'unknown-svc', path: '/opt/u', runtime: 'cron', monitor: [] })

        const hRes = await impact.execute({ kind: 'service', id: 'healthy-svc' })
        assert.equal(hRes.deployments[0].status, 'healthy')
        const uRes = await impact.execute({ kind: 'service', id: 'unknown-svc' })
        assert.equal(uRes.deployments[0].status, 'unknown')

        // 非法导入 JSON 抛 ValidationError
        await assert.rejects(() => svcUc.importLedgerJson('not-json'), ValidationError)
      }

      // 连接池无泄漏断言
      const stats = pool.stats()
      assert.equal(stats.totalCount, stats.idleCount, '连接池存在未归还连接')
      assert.equal(stats.waitingCount, 0)
    })
  })
})
