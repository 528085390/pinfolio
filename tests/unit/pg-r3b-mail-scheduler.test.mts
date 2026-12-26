import { realPg } from './pg-availability.mts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { isEncrypted } from '../../server/secrets/crypto.js'
import { migratePg, PgUnitOfWork, type PgConfig } from '../../server/db/pg/index.js'
import { MailSyncService } from '../../server/contexts/mail/application/mail-sync-service.js'
import type {
  MailReadOnlyImapPort,
  ReadOnlyMailboxSession,
} from '../../server/contexts/mail/domain/repositories.js'
import type { BodyEntry, MailAccountRow, MailRow } from '../../server/contexts/mail/domain/types.js'
import { ReadOnlyImapClientAdapter } from '../../server/contexts/mail/infrastructure/imap-client.js'
import { dropAllConnections } from '../../server/contexts/mail/infrastructure/imap-pool.js'
import { bodyKey } from '../../server/contexts/mail/domain/cache-keys.js'
import {
  bodyCache,
  clearFolderCaches,
  MemoryMailCacheAdapter,
} from '../../server/contexts/mail/infrastructure/memory-mail-cache.js'
import { createMailSyncScheduler } from '../../server/contexts/mail/infrastructure/mail-sync-scheduler.js'
import { PgMailAccountRepository } from '../../server/contexts/mail/infrastructure/pg-mail-account-repository.js'
import { PgMailRepo } from '../../server/contexts/mail/infrastructure/pg-mail-repo.js'
import { PgBackgroundJobsStore } from '../../server/shared/infrastructure/pg-background-jobs-store.js'
import { Scheduler } from '../../server/shared/infrastructure/scheduler.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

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

function makeFakeRow(accountId: number, folder: string, uid: number, opts: { unread?: boolean; date?: string } = {}): MailRow {
  return {
    accountId,
    folder,
    uid,
    subject: `Subject ${uid}`,
    from: { name: 'Sender', address: 'sender@example.com' },
    to: [{ name: 'Receiver', address: 'recv@example.com' }],
    date: opts.date ?? '2026-12-26T00:00:00.000Z',
    snippet: `Snippet for ${uid}`,
    unread: opts.unread ?? true,
    flagged: false,
    size: 512,
  }
}

test('PG17 R3-B 集成测试：mail PG17 仓储 + 只读增量同步 + Scheduler & background_jobs', realPg, async () => {
  const secretKey = randomBytes(32)
  await runWithRealPg(async (baseConfig) => {
    await withTestPgSchema(baseConfig, async (pool) => {
      await migratePg(pool)
      const uow = new PgUnitOfWork(pool)
      const accountRepo = new PgMailAccountRepository(uow, () => secretKey)
      const mailRepo = new PgMailRepo(uow, uow)
      const cache = new MemoryMailCacheAdapter()

      // ====================================================================
      // 1. PgMailAccountRepository: CRUD + enc:v1: 密文落库（password & proxy）
      // ====================================================================
      const created = await accountRepo.createAccount({
        label: 'Primary IMAP',
        email: 'user@example.com',
        host: 'imap.example.com',
        port: 993,
        username: 'user',
        password: 'super-secret-password',
        security: 'ssl',
        proxy: 'socks5://proxyuser:proxypass@127.0.0.1:10808',
        enabled: 1,
        sort: 1,
      })
      assert.ok(created.id > 0)
      assert.equal(created.password, 'super-secret-password')
      assert.equal(created.proxy, 'socks5://proxyuser:proxypass@127.0.0.1:10808')

      const rawAcc = await pool.query<{ password: string; proxy: string }>(
        'SELECT password, proxy FROM mail_accounts WHERE id = $1',
        [String(created.id)],
      )
      assert.equal(isEncrypted(rawAcc.rows[0]!.password), true, 'password 必须 enc:v1: 加密存储')
      assert.equal(isEncrypted(rawAcc.rows[0]!.proxy), true, 'proxy 必须 enc:v1: 加密存储')

      const updated = await accountRepo.updateAccount(created.id, { label: 'Primary IMAP v2', password: '' })
      assert.equal(updated?.label, 'Primary IMAP v2')
      assert.equal(updated?.password, 'super-secret-password', '空密码更新不得抹掉原密码')

      // ====================================================================
      // 2. 大整数安全：uid = 2500000001 (> 2^31) & uid_validity = '3000000123'
      // ====================================================================
      const BIG_UID = 2500000001
      const BIG_UID_VALIDITY = '3000000123'
      const BIG_UID_NEXT = 2500000099

      await mailRepo.insertRows(created.id, 'INBOX', [makeFakeRow(created.id, 'INBOX', BIG_UID, { unread: true })])
      assert.equal(await mailRepo.hasMessage(created.id, 'INBOX', BIG_UID), true)
      const paged = await mailRepo.pageRows([created.id], 'INBOX', 0, 10)
      assert.equal(paged.total, 1)
      assert.equal(paged.items[0]!.uid, BIG_UID)

      await mailRepo.putBody({
        accountId: created.id,
        folder: 'INBOX',
        uid: BIG_UID,
        subject: 'Big UID Body',
        from: { name: 'Sender', address: 'sender@example.com' },
        to: [{ name: 'Receiver', address: 'recv@example.com' }],
        cc: [],
        date: '2026-12-26T00:00:00.000Z',
        messageId: '<big@example.com>',
        text: 'hello bigint',
        html: '<p>hello bigint</p>',
        attachments: [],
      })
      const body = await mailRepo.getBody(created.id, 'INBOX', BIG_UID)
      assert.equal(body?.uid, BIG_UID)
      assert.equal(body?.text, 'hello bigint')

      await accountRepo.markLocalRead(created.id, 'INBOX', BIG_UID)
      const lrKeys = await accountRepo.localReadKeys([created.id], 'INBOX')
      assert.equal(lrKeys.has(`${created.id}:${BIG_UID}`), true)

      await mailRepo.saveState({
        accountId: created.id,
        folder: 'INBOX',
        uidValidity: BIG_UID_VALIDITY,
        uidNext: BIG_UID_NEXT,
        total: 1,
        unseen: 1,
        done: 1,
        status: 'idle',
        error: '',
        lastSyncAt: '2026-12-26T00:00:00.000Z',
        ms: 42,
      })
      const st = await mailRepo.getState(created.id, 'INBOX')
      assert.equal(st?.uid_validity, BIG_UID_VALIDITY)
      assert.equal(st?.uid_next, BIG_UID_NEXT)
      assert.equal(st?.done, 1)

      // ON DELETE CASCADE 级联清理 4 张子表
      assert.equal(await accountRepo.deleteAccount(created.id), true)
      for (const tbl of ['mail_messages', 'mail_bodies', 'mail_local_read', 'mail_sync_state']) {
        const cnt = await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${tbl} WHERE account_id = $1`, [String(created.id)])
        assert.equal(Number(cnt.rows[0]!.n), 0, `删除账号后 ${tbl} 必须经 ON DELETE CASCADE 清空`)
      }

      // ====================================================================
      // 3. MailSyncService + Fake 只读 IMAP：
      //    - IMAP 等待期间连接池无活跃借出连接（totalCount === idleCount）
      //    - 断点续传（maxNew 分批抓取）
      //    - UIDVALIDITY 变化原子清空 4 张表
      //    - 失败同步不触发 unhandledRejection
      // ====================================================================
      const syncAcc = await accountRepo.createAccount({
        label: 'Sync Test',
        email: 'sync@example.com',
        host: 'imap.sync.test',
        port: 993,
        username: 'sync',
        password: 'pw',
        security: 'ssl',
        enabled: 1,
        sort: 0,
      })

      let fakeState = {
        uidValidity: '3000000123',
        allUids: [2500000001, 2500000002, 2500000003],
        unseenUids: [2500000001, 2500000003],
        shouldFail: false,
        sawActiveConnDuringImap: false,
      }

      const fakeImap: MailReadOnlyImapPort = {
        testConnection: async () => ({ server: 'fake', folders: 1, encrypted: true }),
        listFolders: async () => [{ path: 'INBOX', name: 'INBOX', delimiter: '/', specialUse: '\\Inbox' }],
        getMessage: async (a: MailAccountRow, folder: string, uid: number): Promise<BodyEntry> => ({
          at: Date.now(),
          attachments: [],
          message: {
            accountId: a.id,
            folder,
            uid,
            subject: `Body ${uid}`,
            from: null,
            to: [],
            cc: [],
            date: '2026-12-26T00:00:00.000Z',
            messageId: `<${uid}@test>`,
            text: `text ${uid}`,
            html: null,
            attachments: [],
          },
        }),
        withReadOnlySession: async (a, folder, isStale, fn) => {
          if (fakeState.shouldFail) throw new Error('Simulated IMAP failure')
          if (isStale()) return { aborted: true }
          const session: ReadOnlyMailboxSession = {
            snapshot: () => ({
              uidValidity: fakeState.uidValidity,
              uidNext: Math.max(...fakeState.allUids, 0) + 1,
              exists: fakeState.allUids.length,
            }),
            searchUids: async () => {
              // 断言：IMAP 搜索等待期间绝不持有 PG 事务/连接
              const st = pool.stats()
              if (uow.isInTransaction() || st.totalCount !== st.idleCount) {
                fakeState.sawActiveConnDuringImap = true
              }
              return { all: [...fakeState.allUids], unseen: [...fakeState.unseenUids] }
            },
            fetchEnvelopes: async (uids) => {
              const st = pool.stats()
              if (uow.isInTransaction() || st.totalCount !== st.idleCount) {
                fakeState.sawActiveConnDuringImap = true
              }
              return uids.map((uid) => makeFakeRow(a.id, folder, uid, { unread: fakeState.unseenUids.includes(uid) }))
            },
          }
          const value = await fn(session)
          return { aborted: false, value }
        },
        dropConnection: () => {},
        dropAllConnections: () => {},
      }

      const syncService = new MailSyncService({
        accounts: accountRepo,
        messages: mailRepo,
        localRead: accountRepo,
        cache,
        imap: fakeImap,
      })

      // 3a. 断点续传：先抓 maxNew=2，再抓剩余 1 封
      const part1 = await syncService.syncFolder(syncAcc, 'INBOX', { maxNew: 2 })
      assert.equal(part1.added, 2)
      assert.equal(part1.partial, true)
      assert.equal(part1.done, 2)
      assert.equal(fakeState.sawActiveConnDuringImap, false, 'IMAP 网络等待期间严禁持有 PG 连接或事务')

      const part2 = await syncService.syncFolder(syncAcc, 'INBOX')
      assert.equal(part2.added, 1)
      assert.equal(part2.partial, false)
      assert.equal(part2.done, 3)

      // 写入正文与本地已读，准备验证 UIDVALIDITY 变更原子重置
      await mailRepo.putBody({
        accountId: syncAcc.id,
        folder: 'INBOX',
        uid: 2500000001,
        subject: 'old',
        from: null,
        to: [],
        cc: [],
        date: '2026-12-26T00:00:00.000Z',
        messageId: null,
        text: 'old body',
        html: null,
        attachments: [],
      })
      await accountRepo.markLocalRead(syncAcc.id, 'INBOX', 2500000001)
      const oldEpoch = cache.folderEpoch(syncAcc.id, 'INBOX')

      // 3b. UIDVALIDITY 变更 -> 原子清空旧 4 表并同步新 UID
      fakeState.uidValidity = '3000000999'
      fakeState.allUids = [2500000010]
      fakeState.unseenUids = []
      const resetOutcome = await syncService.syncFolder(syncAcc, 'INBOX')
      assert.equal(resetOutcome.done, 1)
      assert.equal(await mailRepo.hasMessage(syncAcc.id, 'INBOX', 2500000001), false)
      assert.equal(await mailRepo.getBody(syncAcc.id, 'INBOX', 2500000001), undefined)
      assert.equal((await accountRepo.localReadKeys([syncAcc.id], 'INBOX')).size, 0)
      assert.notEqual(cache.folderEpoch(syncAcc.id, 'INBOX'), oldEpoch, 'UIDVALIDITY 重置应递增 folderEpoch')
      assert.equal((await mailRepo.getState(syncAcc.id, 'INBOX'))?.uid_validity, '3000000999')

      // 3c. 失败同步不触发 unhandledRejection
      fakeState.shouldFail = true
      let syncUnhandled: unknown = null
      const onSyncUnhandled = (reason: unknown) => { syncUnhandled = reason }
      process.once('unhandledRejection', onSyncUnhandled)
      try {
        await assert.rejects(() => syncService.syncFolder(syncAcc, 'INBOX'), /Simulated IMAP failure/)
        await new Promise<void>((r) => setImmediate(r))
        assert.equal(syncUnhandled, null, '同步失败不得触发 unhandledRejection')
        const errState = await mailRepo.getState(syncAcc.id, 'INBOX')
        assert.equal(errState?.status, 'error')
      } finally {
        process.removeListener('unhandledRejection', onSyncUnhandled)
      }

      // 3d. 在途按 UID 删除不回填旧正文（folderEpoch + hasMessage）
      bodyCache.clear()
      const rawMsg = Buffer.from(
        'From: a@example.com\r\nTo: b@example.com\r\nSubject: PG Race Test\r\n' +
        'Date: Fri, 25 Dec 2026 10:00:00 +0000\r\nMessage-ID: <pg-race@example.com>\r\n\r\nhello pg race\r\n',
        'utf8',
      )
      let onUidFetchRace: () => Promise<void> = async () => {}
      const imapServer = createServer((socket) => {
        socket.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] stub ready\r\n')
        let buf = ''
        socket.on('data', async (chunk) => {
          buf += chunk.toString('utf8')
          let idx: number
          while ((idx = buf.indexOf('\r\n')) !== -1) {
            const line = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            const m = line.match(/^(\S+)\s+(.*)$/)
            if (!m) continue
            const [, tag, rest] = m
            const upper = rest.toUpperCase()
            if (upper.startsWith('CAPABILITY')) {
              socket.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n')
              socket.write(`${tag} OK CAPABILITY completed\r\n`)
            } else if (upper.startsWith('LOGIN')) {
              socket.write(`${tag} OK LOGIN completed\r\n`)
            } else if (upper.startsWith('EXAMINE') || upper.startsWith('SELECT')) {
              socket.write('* FLAGS (\\Seen)\r\n')
              socket.write('* 1 EXISTS\r\n')
              socket.write('* OK [UIDVALIDITY 100] UIDs valid\r\n')
              socket.write('* OK [UIDNEXT 2] Predicted next UID\r\n')
              socket.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
            } else if (upper.startsWith('UID FETCH')) {
              await onUidFetchRace()
              socket.write(`* 1 FETCH (UID 1 BODY[] {${rawMsg.length}}\r\n`)
              socket.write(rawMsg)
              socket.write(')\r\n')
              socket.write(`${tag} OK FETCH completed\r\n`)
            } else if (upper.startsWith('LOGOUT')) {
              socket.write('* BYE\r\n')
              socket.write(`${tag} OK LOGOUT completed\r\n`)
              socket.end()
            } else {
              socket.write(`${tag} OK ignored\r\n`)
            }
          }
        })
      })
      await new Promise<void>((resolve) => imapServer.listen(0, '127.0.0.1', resolve))
      const imapPort = (imapServer.address() as AddressInfo).port
      try {
        const raceAcc = await accountRepo.createAccount({
          label: 'race',
          email: 'race@example.com',
          host: '127.0.0.1',
          port: imapPort,
          username: 'race',
          password: 'pw',
          security: 'none',
          enabled: 1,
          sort: 0,
        })
        await mailRepo.insertRows(raceAcc.id, 'INBOX', [makeFakeRow(raceAcc.id, 'INBOX', 1)])
        onUidFetchRace = async () => {
          await mailRepo.deleteRows(raceAcc.id, 'INBOX', [1])
          await mailRepo.deleteBodies(raceAcc.id, 'INBOX', [1])
          await accountRepo.deleteLocalRead(raceAcc.id, 'INBOX', [1])
          clearFolderCaches(raceAcc.id, 'INBOX', [1])
        }
        const realAdapter = new ReadOnlyImapClientAdapter(mailRepo)
        const raceEntry = await realAdapter.getMessage(raceAcc, 'INBOX', 1)
        assert.equal(raceEntry.message.uid, 1)
        assert.equal(await mailRepo.getBody(raceAcc.id, 'INBOX', 1), undefined, '在途删除后不得回填 mail_bodies')
        assert.equal(bodyCache.has(bodyKey(raceAcc.id, 'INBOX', 1)), false, '在途删除后不得回填 bodyCache')
      } finally {
        dropAllConnections()
        await new Promise<void>((resolve) => imapServer.close(() => resolve()))
      }

      // ====================================================================
      // 4. 静态红线：server/contexts/mail/ 零 IMAP 写操作
      // ====================================================================
      const walkTs = (dir: string): string[] => {
        const out: string[] = []
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) out.push(...walkTs(full))
          else if (entry.name.endsWith('.ts')) out.push(full)
        }
        return out
      }
      let sawReadOnly = false
      for (const full of walkTs(join(process.cwd(), 'server', 'contexts', 'mail'))) {
        const code = readFileSync(full, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '')
        assert.doesNotMatch(
          code,
          /\.(?:messageFlagsAdd|messageFlagsRemove|messageFlagsSet|messageDelete|messageMove|messageCopy|append|mailboxCreate)\s*\(/,
          full,
        )
        assert.doesNotMatch(code, /['"`]\s*STORE\b/i, full)
        if (code.includes('getMailboxLock') && code.includes('readOnly: true')) sawReadOnly = true
      }
      assert.equal(sawReadOnly, true, '必须保持 getMailboxLock(..., { readOnly: true })')

      // ====================================================================
      // 5. Scheduler + PgBackgroundJobsStore
      // ====================================================================
      const jobsStore = new PgBackgroundJobsStore(uow)
      const schedulerErrors: string[] = []
      const scheduler = new Scheduler({
        store: jobsStore,
        onError: (jobName, err) => schedulerErrors.push(`${jobName}:${err instanceof Error ? err.message : String(err)}`),
      })

      let schedUnhandled: unknown = null
      const onSchedUnhandled = (reason: unknown) => { schedUnhandled = reason }
      process.once('unhandledRejection', onSchedUnhandled)
      try {
        // 5a. 幂等启动 + 单飞防重入
        let slowRuns = 0
        let releaseSlow!: () => void
        const slowStarted = new Promise<void>((resolve) => {
          scheduler.register({
            name: 'slow-singleflight',
            intervalMs: 60_000,
            run: async () => {
              slowRuns += 1
              resolve()
              await new Promise<void>((r) => { releaseSlow = r })
            },
          })
        })
        scheduler.start()
        scheduler.start() // 重复 start() 必须 no-op

        const p1 = scheduler.runNow('slow-singleflight')
        await slowStarted
        const p2 = await scheduler.runNow('slow-singleflight')
        assert.equal(p2, false, '上一轮未完成时必须跳过并发重入')
        releaseSlow()
        assert.equal(await p1, true)
        assert.equal(slowRuns, 1)
        const slowSnap = scheduler.getSnapshots().find((s) => s.name === 'slow-singleflight')
        assert.equal(slowSnap?.skippedCount, 1)
        assert.equal(slowSnap?.status, 'succeeded')

        // 5b. 异常隔离 + 连续失败计数递增 & 恢复后清零
        let shouldThrow = true
        scheduler.register({
          name: 'flaky-job',
          intervalMs: 60_000,
          run: async () => {
            if (shouldThrow) throw new Error('boom')
          },
        })
        await scheduler.runNow('flaky-job')
        await scheduler.runNow('flaky-job')
        let flaky = scheduler.getSnapshots().find((s) => s.name === 'flaky-job')
        assert.equal(flaky?.status, 'failed')
        assert.equal(flaky?.consecutiveFailures, 2)
        assert.equal(flaky?.lastError, 'boom')

        shouldThrow = false
        await scheduler.runNow('flaky-job')
        flaky = scheduler.getSnapshots().find((s) => s.name === 'flaky-job')
        assert.equal(flaky?.status, 'succeeded')
        assert.equal(flaky?.consecutiveFailures, 0)
        assert.equal(flaky?.lastError, null)

        // 5c. 优雅停机触发 AbortSignal 并等待在途任务收尾
        let abortedSeen = false
        let abortFinished = false
        const abortTaskStarted = new Promise<void>((resolve) => {
          scheduler.register({
            name: 'graceful-abort',
            intervalMs: 60_000,
            run: async (signal) => {
              resolve()
              await new Promise<void>((r) => {
                signal.addEventListener('abort', () => {
                  abortedSeen = true
                  setTimeout(() => {
                    abortFinished = true
                    r()
                  }, 25)
                }, { once: true })
              })
            },
          })
        })
        const abortRun = scheduler.runNow('graceful-abort')
        await abortTaskStarted
        const stopRes = await scheduler.stop({ drainTimeoutMs: 2000 })
        await abortRun
        assert.equal(abortedSeen, true, 'stop() 必须触发 AbortSignal')
        assert.equal(abortFinished, true, 'stop() 必须等待在途任务收尾')
        assert.equal(stopRes.drained, true)
        assert.deepEqual(stopRes.pendingJobs, [])

        await new Promise<void>((r) => setImmediate(r))
        assert.equal(schedUnhandled, null, 'Scheduler 不得触发 unhandledRejection')

        // 5d. PgBackgroundJobsStore 持久化回读核对
        const persisted = await jobsStore.listAll()
        const names = persisted.map((j) => j.jobName)
        assert.ok(names.includes('slow-singleflight'))
        assert.ok(names.includes('flaky-job'))
        assert.ok(names.includes('graceful-abort'))
        const persistedFlaky = persisted.find((j) => j.jobName === 'flaky-job')!
        assert.equal(persistedFlaky.status, 'succeeded')
        assert.equal(persistedFlaky.lastError, null)
        assert.ok(persistedFlaky.lastStartedAt)
        assert.ok(persistedFlaky.lastFinishedAt)
        assert.equal(persistedFlaky.meta.consecutiveFailures, 0)
        assert.equal(persistedFlaky.meta.runCount, 3)
      } finally {
        process.removeListener('unhandledRejection', onSchedUnhandled)
      }

      // ====================================================================
      // 6. 连接池零泄漏检查
      // ====================================================================
      const poolStats = pool.stats()
      assert.equal(poolStats.totalCount, poolStats.idleCount, `连接池泄漏: total=${poolStats.totalCount} idle=${poolStats.idleCount}`)
      assert.equal(poolStats.waitingCount, 0, `连接池存在等待队列: waiting=${poolStats.waitingCount}`)
    })
  })
})

test('P0 回归：createMailSyncScheduler 在 listAccounts() 异步拒绝时不触发 unhandledRejection 且 stop() 正常清理', async () => {
  const prevDelay = process.env.MAIL_SYNC_START_DELAY_MS
  const prevEnabled = process.env.MAIL_SYNC
  process.env.MAIL_SYNC = '1'
  process.env.MAIL_SYNC_START_DELAY_MS = '10'

  let listCalls = 0
  let unhandled: unknown = null
  const onUnhandled = (reason: unknown) => { unhandled = reason }
  process.once('unhandledRejection', onUnhandled)

  const failingAccounts = {
    listAccounts: async () => {
      listCalls += 1
      throw new Error('simulated pg listAccounts failure password=super-secret')
    },
    getAccount: async () => undefined,
    createAccount: async () => { throw new Error('unused') },
    updateAccount: async () => undefined,
    deleteAccount: async () => false,
  }
  const unusedSync = {
    syncFolder: async () => { throw new Error('should not be called') },
    syncInBackground: () => {},
    isSyncing: () => false,
    anySyncing: () => false,
    invalidateAccountSync: () => {},
  }

  const startMailSync = createMailSyncScheduler(failingAccounts, unusedSync)
  const stop = startMailSync()
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.ok(listCalls >= 1, '定时 tick 应至少调用一次 listAccounts')
    assert.equal(unhandled, null, 'listAccounts() 异步拒绝不得触发 unhandledRejection')
  } finally {
    stop()
    process.removeListener('unhandledRejection', onUnhandled)
    if (prevDelay === undefined) delete process.env.MAIL_SYNC_START_DELAY_MS
    else process.env.MAIL_SYNC_START_DELAY_MS = prevDelay
    if (prevEnabled === undefined) delete process.env.MAIL_SYNC
    else process.env.MAIL_SYNC = prevEnabled
  }
})
