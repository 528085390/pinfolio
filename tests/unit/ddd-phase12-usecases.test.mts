// 阶段 12 DDD 纯领域/用例层与阶段 11 nit 回归单测：
// 1. notes-route 非空非法 assetId（如 ?assetId=abc）返回空页而非全部便签；
// 2. monitoring 领域与用例（matchPushToken 拒 sha256:、buildMonitorPatch L1、OutboundUseCases）；
// 3. mail 领域与用例（KEY_SEP = '\0'、sameMailboxIdentity 大小写、MailSyncService 并发去重与零 unhandledRejection）；
// 4. hosts 领域与用例（parseHosts/addHost/patchHost/removeHost/summarizeProbe）；
// 5. backup 领域与用例（safeMember 拒路径穿越、BackupUseCases 互斥与失败落盘）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createNotesRoute } from '../../server/contexts/notes/interfaces/http/notes-route.js'
import { NotesUseCases } from '../../server/contexts/notes/application/notes-use-cases.js'
import type { NotesRepository } from '../../server/contexts/notes/domain/repositories.js'
import { buildMonitorPatch } from '../../server/contexts/monitoring/domain/patch.js'
import { hashPushToken, matchPushToken } from '../../server/contexts/monitoring/domain/push.js'
import { OutboundUseCases } from '../../server/contexts/monitoring/application/outbound-use-cases.js'
import { KEY_SEP, bodyKey } from '../../server/contexts/mail/domain/cache-keys.js'
import { sameMailboxIdentity } from '../../server/contexts/mail/domain/identity.js'
import { MailSyncService } from '../../server/contexts/mail/application/mail-sync-service.js'
import { addHost, patchHost, removeHost } from '../../server/contexts/hosts/domain/hostmeta.js'
import { pickProbeMonitor, summarizeProbe } from '../../server/contexts/hosts/domain/hostprobe.js'
import { isSafeBackupFileName, safeMember } from '../../server/contexts/backup/domain/core.js'
import { BackupUseCases } from '../../server/contexts/backup/application/backup-use-cases.js'
import type { DestState } from '../../server/contexts/backup/domain/repositories.js'

test('nit: notes-route 对非空非法 assetId 返回空页与 X-Total-Count: 0，不放宽返回全部便签', async () => {
  let queried = false
  const fakeRepo: NotesRepository = {
    findPage: async () => {
      queried = true
      return { items: [{ id: 1, content: 'should not leak' } as any], total: 1 }
    },
    findById: async () => null,
    create: async (cmd) => ({ id: 1, ...cmd } as any),
    update: async () => ({} as any),
    deleteWithAttachments: async () => {},
  }
  const app = createNotesRoute(new NotesUseCases(fakeRepo))

  const res = await app.request('/?assetId=abc')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('X-Total-Count'), '0')
  assert.deepEqual(await res.json(), [])
  assert.equal(queried, false, '非法 assetId 不应穿透到仓储全表查询')

  const valid = await app.request('/?assetId=42')
  assert.equal(valid.status, 200)
  assert.equal(queried, true)
})

test('monitoring 领域：matchPushToken 拒绝 sha256: 冒充并支持哈希/明文恒定时间匹配', () => {
  const plain = 'pb_push_example_token'
  const hashed = hashPushToken(plain)
  assert.equal(matchPushToken(plain, hashed), true)
  assert.equal(matchPushToken(plain, plain), true)
  assert.equal(matchPushToken(hashed, hashed), false)
  assert.equal(matchPushToken('SHA256:0000', hashed), false)
  assert.equal(matchPushToken('wrong', hashed), false)
})

test('monitoring 领域：buildMonitorPatch L1 严格整数与布尔校验', () => {
  const bean = { id: 1, name: 'API', interval: 60, timeout: 10, maxretries: 1, retryInterval: 5, showMsg: false }
  const badRetry = buildMonitorPatch({ retryInterval: '5.5' }, bean, { '1': bean })
  assert.ok('error' in badRetry && badRetry.status === 400)
  const badShowMsg = buildMonitorPatch({ showMsg: 'yes' }, bean, { '1': bean })
  assert.ok('error' in badShowMsg && badShowMsg.status === 400)
  const ok = buildMonitorPatch({ retryInterval: '15', showMsg: true }, bean, { '1': bean })
  assert.ok('next' in ok)
  if ('next' in ok) {
    assert.equal(ok.next.retryInterval, 15)
    assert.equal(ok.next.showMsg, true)
  }
})

test('monitoring 用例：OutboundUseCases 校验、加密、回读与刷新调度', async () => {
  const settings: Record<string, any> = {}
  let refreshed = 0
  let snapshotCalled = 0
  const uc = new OutboundUseCases({
    settingsRepo: {
      readSettings: () => ({ ...settings }),
      saveSettings: (mode, changedAt, proxyWrite) => {
        settings.monitorOutboundMode = mode
        settings.monitorOutboundChangedAt = changedAt
        if (proxyWrite) settings.monitorOutboundProxy = proxyWrite
      },
      getGlobalOutbound: () => ({ mode: 'direct', proxy: null }),
    },
    monitorRepo: {
      getAllMonitors: () => [{ id: 1 } as any],
    } as any,
    encryptor: { encryptIfNeeded: (p) => `enc:${p}` },
    getEngine: () => ({ refreshSchedule: () => { refreshed++ } } as any),
    scheduleSnapshot: () => { snapshotCalled++ },
  })

  const bad = await uc.updateOutbound({ mode: 'proxy', proxy: { protocol: 'ftp', host: '127.0.0.1', port: 1080 } })
  assert.equal(bad.ok, false)

  const ok = await uc.updateOutbound({
    mode: 'proxy',
    proxy: { protocol: 'socks5h', host: '127.0.0.1', port: 10808, username: 'u', password: 'secret' },
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.data.mode, 'proxy')
    assert.equal(ok.data.proxy?.hasPassword, true)
    assert.equal('password' in (ok.data.proxy as any), false)
    assert.equal(ok.data.rechecking, 1)
  }
  assert.equal(settings.monitorOutboundProxy.password, 'enc:secret')
  assert.equal(refreshed, 1)
  assert.equal(snapshotCalled, 1)
})

test('mail 领域与同步用例：KEY_SEP=\\0、host 大小写等价、拒绝时零 unhandledRejection', async () => {
  assert.equal(KEY_SEP, '\u0000')
  assert.equal(bodyKey(1, 'INBOX', 9), `1\u0000INBOX\u00009`)
  assert.equal(
    sameMailboxIdentity(
      { host: 'imap.gmail.com', port: 993, username: 'a', email: 'a@g.com' },
      { host: 'IMAP.GMAIL.COM', port: 993, username: 'a', email: 'a@g.com' },
    ),
    true,
  )

  const statuses: string[] = []
  const sync = new MailSyncService({
    accounts: { listAccounts: () => [] } as any,
    messages: {
      markStatus: (_a: number, _f: string, status: string) => { statuses.push(status) },
    } as any,
    localRead: {} as any,
    cache: { accountEpoch: () => 1 } as any,
    imap: {
      withReadOnlySession: async () => { throw new Error('ECONNREFUSED') },
    } as any,
  })

  let unhandled: unknown = null
  const onUnhandled = (r: unknown) => { unhandled = r }
  process.once('unhandledRejection', onUnhandled)
  try {
    await assert.rejects(() => sync.syncFolder({ id: 1, proxy: '' } as any, 'INBOX'))
    await new Promise((r) => setImmediate(r))
    assert.equal(unhandled, null)
    assert.deepEqual(statuses, ['syncing', 'error'])
    assert.equal(sync.isSyncing(1, 'INBOX'), false)
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
})

test('hosts 领域：增删改与探针选择/统计纯函数', () => {
  const added = addHost([], { id: 'os', label: '东京 os', address: 'os-ssh' })
  assert.equal(added.ok, true)
  if (!added.ok) return
  const dup = addHost(added.hosts, { id: 'OS', label: 'dup' })
  assert.equal(dup.ok, false)
  const patched = patchHost(added.hosts, 'os', { paused: true, note: '维护中' })
  assert.equal(patched.ok, true)
  if (!patched.ok) return
  assert.equal(patched.hosts[0].paused, true)
  const removed = removeHost(patched.hosts, 'os')
  assert.equal(removed.ok, true)
  if (removed.ok) assert.equal(removed.hosts.length, 0)

  const pick = pickProbeMonitor([
    { id: 1, name: 'ssh', type: 'ssh', group_name: 'os', port: 22 },
    { id: 2, name: 'http', type: 'http', group_name: 'os', port: null },
    { id: 3, name: '443', type: 'port', group_name: 'os', port: 443 },
  ])
  assert.equal(pick?.id, 3)
  const summary = summarizeProbe(pick!, [
    { time: 't2', status: 0, ping: null, msg: 'fail' },
    { time: 't1', status: 1, ping: 12, msg: 'ok' },
  ])
  assert.equal(summary.latencyMs, 12)
  assert.equal(summary.lossPct, 50)
})

test('backup 领域与用例：safeMember 拒路径穿越、失败状态落盘', async () => {
  assert.equal(safeMember('pinboard.db'), true)
  assert.equal(safeMember('data/services.json'), true)
  assert.equal(safeMember('../evil'), false)
  assert.equal(safeMember('./a'), false)
  assert.equal(safeMember('a\0b'), false)
  assert.equal(safeMember('/abs'), false)
  assert.equal(isSafeBackupFileName('pinfolio-20261226-0100.tar.gz'), true)
  assert.equal(isSafeBackupFileName('../x.tar.gz'), false)

  const states = new Map<string, DestState>()
  const uc = new BackupUseCases({
    state: {
      readState: (k) => states.get(k) ?? null,
      writeState: (k, s) => { states.set(k, s) },
      getInstanceId: () => 'inst-1',
    },
    local: {
      archiveHeartbeats: () => null,
      buildPackageFile: async () => { throw new Error('disk full') },
      listLocal: () => [],
    } as any,
    remote: {
      loadConfig: () => null,
    } as any,
  })
  const report = await uc.runBackup({ only: 'local' })
  assert.equal(report.local?.ok, false)
  assert.match(report.local?.error || '', /disk full/)
  assert.equal(states.get('backup.local.state')?.ok, false)
  assert.equal(uc.isRunning(), false)
})
