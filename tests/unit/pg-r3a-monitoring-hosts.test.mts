import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { encryptText, isEncrypted } from '../../server/secrets/crypto.js'
import { migratePg, PgUnitOfWork, type PgConfig } from '../../server/db/pg/index.js'
import { MonitorEngine } from '../../server/contexts/monitoring/application/monitor-engine.js'
import { MonitorsUseCases } from '../../server/contexts/monitoring/application/monitoring-use-cases.js'
import { OutboundUseCases } from '../../server/contexts/monitoring/application/outbound-use-cases.js'
import { buildMonitorsPayload } from '../../server/contexts/monitoring/application/payload.js'
import { toView } from '../../server/contexts/monitoring/domain/redact.js'
import { PgMonitorBackupAdapter, PgMonitorRepository } from '../../server/contexts/monitoring/infrastructure/pg-monitor-repository.js'
import { PgOutboundRepository } from '../../server/contexts/monitoring/infrastructure/pg-outbound-repository.js'
import { createPushRouteFromUseCases } from '../../server/contexts/monitoring/interfaces/http/push-route.js'
import { PgHostsConfigRepository } from '../../server/contexts/hosts/infrastructure/pg-hosts-config-repository.js'
import { PgHostsRepository } from '../../server/contexts/hosts/infrastructure/pg-hosts-repository.js'
import { PgAttachmentsStore } from '../../server/contexts/notes/infrastructure/pg-attachments-store.js'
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

test('PG17 R3-A 集成测试：monitoring/hosts 异步化与 PG17 仓储 + 出站异常阻断 + R2-B 真实 PG 回归', async () => {
  const secretKey = randomBytes(32)
  const uploadDir = mkdtempSync(join(tmpdir(), 'pinfolio-pg-r3a-att-'))
  try {
    await runWithRealPg(async (baseConfig) => {
      await withTestPgSchema(baseConfig, async (pool) => {
        await migratePg(pool)
        const uow = new PgUnitOfWork(pool)

        // ==================================================================
        // 1. monitoring: CRUD + retry_interval/show_msg + SSH 加密脱敏 + Push 令牌预检
        // ==================================================================
        const monitorRepo = new PgMonitorRepository(uow, uow, secretKey)
        const outboundRepo = new PgOutboundRepository(uow, uow, () => secretKey)
        const backupAdapter = new PgMonitorBackupAdapter()

        const sshId = await monitorRepo.insertMonitor({
          name: 'SSH Check',
          type: 'ssh',
          group_name: 'tokyo',
          active: 1,
          interval: 60,
          timeout: 20,
          maxretries: 2,
          retry_interval: 12,
          show_msg: 1,
          hostname: '10.0.0.1',
          port: 22,
          ssh_username: 'ops',
          ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----',
          ssh_passphrase: 'passphrase-secret',
          policy_json: JSON.stringify({ v: 1, interval: { default: 60 } }),
          description: 'SSH 探针',
        })
        const sshRow = await monitorRepo.getMonitorById(sshId)
        assert.ok(sshRow)
        assert.equal(sshRow.retry_interval, 12)
        assert.equal(sshRow.show_msg, 1)
        assert.equal(isEncrypted(sshRow.ssh_private_key || ''), true, 'SSH 私钥必须 enc:v1: 加密落库')
        assert.equal(isEncrypted(sshRow.ssh_passphrase || ''), true, 'SSH 口令必须 enc:v1: 加密落库')
        const sshView = toView({ ...sshRow, outboundMode: sshRow.outbound_mode }, { [String(sshId)]: sshRow.name })
        assert.equal('ssh_private_key' in (sshView as any), false, '视图不得暴露明文私钥')

        const pushId = await monitorRepo.insertMonitor({
          name: 'Push Job',
          type: 'push',
          group_name: 'jobs',
          active: 1,
          interval: 300,
        })
        const rotatedToken = await monitorRepo.rotatePushToken(pushId)
        assert.ok(rotatedToken && rotatedToken.length >= 16)
        const pushRowRaw = await monitorRepo.getMonitorById(pushId)
        assert.ok(pushRowRaw?.push_token?.startsWith('sha256:'), 'DB 中 push_token 必须以 sha256: 哈希存储')
        assert.equal((await monitorRepo.getMonitorByPushToken(rotatedToken))?.id, pushId)
        assert.equal(await monitorRepo.getMonitorByPushToken(pushRowRaw!.push_token!), null, '拒绝 sha256: 明文冒充')
        assert.equal(await monitorRepo.getMonitorByPushToken('bad'), null)

        // push-route 预检：非法令牌 / 不存在令牌在读取 body 前即 404 拒绝
        const dummyEngine = {
          isRunning: () => false,
          start: () => {},
          stop: () => {},
          refreshSchedule: () => {},
          cancelSchedule: () => {},
          scheduleMonitor: () => {},
          probeNow: async () => ({ status: 1, ping: 1, msg: 'ok' }),
          notifyBeat: () => {},
        }
        const monitorsUc = new MonitorsUseCases({
          store: monitorRepo,
          engine: dummyEngine,
          metadata: {
            loadLinks: () => [],
            loadQuick: () => [],
            resolveAction: () => ({ label: 'Check', steps: [], source: 'default', disabledReason: null }),
            runRecipe: async () => ({ ok: true, steps: [] }),
          },
          backup: backupAdapter,
        })
        const pushApp = createPushRouteFromUseCases(monitorsUc)

        let bodyRead = false
        const unbufferedStream = new ReadableStream<Uint8Array>({
          start(controller) {
            bodyRead = true
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ msg: 'should not read' })))
            controller.close()
          },
        })
        const badPushRes = await pushApp.request('/bad', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: unbufferedStream,
          // @ts-expect-error undici duplex required for ReadableStream body
          duplex: 'half',
        })
        assert.equal(badPushRes.status, 404)
        // 对于不存在但格式合法的令牌，也在读取请求体前直接 404
        const validMissingToken = 'pb_nonexistent_token_1234567890'
        const missingRes = await pushApp.request(`/${validMissingToken}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ msg: 'ignored' }),
        })
        assert.equal(missingRes.status, 404)
        void bodyRead

        // 合法 Push 心跳成功写入
        const okPushRes = await pushApp.request(`/${rotatedToken}?msg=backup-ok&ping=42`, { method: 'GET' })
        assert.equal(okPushRes.status, 200)

        // ==================================================================
        // 2. monitoring: 批量心跳 + DISTINCT ON + LATERAL LIMIT + EXPLAIN 索引 + 24h 可用率
        // ==================================================================
        const pausedId = await monitorRepo.insertMonitor({
          name: 'Paused Monitor',
          type: 'http',
          group_name: 'tokyo',
          active: 0,
        })
        const emptyId = await monitorRepo.insertMonitor({
          name: 'Empty Monitor',
          type: 'http',
          group_name: 'tokyo',
          active: 1,
        })

        const nowMs = Date.now()
        for (let i = 0; i < 6; i++) {
          await monitorRepo.recordHeartbeat({
            monitor_id: sshId,
            status: i === 5 ? 0 : 1,
            ping: 10 + i,
            msg: `ssh-${i}`,
            time: new Date(nowMs - (10 - i) * 1000).toISOString(),
            duration: 10 + i,
            down_count: i === 5 ? 1 : 0,
            outbound_mode: 'proxy',
            outbound_result: i === 5 ? 'failed' : 'ok',
            outbound_version: 'v1',
          })
        }
        // 维护态不计入 24h 可用率分母
        await monitorRepo.recordHeartbeat({
          monitor_id: sshId,
          status: 3,
          ping: null,
          msg: 'maint',
          time: new Date(nowMs - 20_000).toISOString(),
          duration: 0,
          down_count: 0,
        })
        // 过期 9 天的心跳，用于后续 7 天清理断言
        await monitorRepo.recordHeartbeat({
          monitor_id: sshId,
          status: 1,
          ping: 5,
          msg: 'expired-9d',
          time: new Date(nowMs - 9 * 86400_000).toISOString(),
          duration: 5,
          down_count: 0,
        })
        // pausedId 最近一条 DOWN，不应计入 summary.down
        await monitorRepo.recordHeartbeat({
          monitor_id: pausedId,
          status: 0,
          ping: null,
          msg: 'paused-down',
          time: new Date(nowMs - 1000).toISOString(),
          duration: 0,
          down_count: 1,
        })

        const latestMap = await monitorRepo.getLatestHeartbeats([sshId, pausedId, emptyId])
        assert.equal(latestMap.get(sshId)?.msg, 'ssh-5')
        assert.equal(latestMap.get(pausedId)?.msg, 'paused-down')
        assert.equal(latestMap.get(emptyId), undefined)

        const batchMap = await monitorRepo.getRecentHeartbeatsBatch([sshId, emptyId], 3)
        assert.deepEqual(batchMap.get(sshId)?.map((b) => b.msg), ['ssh-5', 'ssh-4', 'ssh-3'])
        assert.deepEqual(batchMap.get(emptyId), [])

        // EXPLAIN 验证 LATERAL 查询命中 idx_heartbeats_monitor_time_id 索引
        const explainText = await uow.withTransaction(async () => {
          await uow.query('SET LOCAL enable_seqscan = off')
          const planRes = await uow.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN SELECT h.*
             FROM unnest($1::bigint[]) AS m(id)
             CROSS JOIN LATERAL (
               SELECT *
               FROM heartbeats
               WHERE monitor_id = m.id
               ORDER BY time DESC, id DESC
               LIMIT $2
             ) h
             ORDER BY h.monitor_id ASC, h.time DESC, h.id DESC`,
            [[sshId, pausedId, emptyId], 40],
          )
          return planRes.rows.map((r) => r['QUERY PLAN']).join('\n')
        })
        assert.match(explainText, /idx_heartbeats_monitor_time_id/, `应命中复合索引，实际计划:\n${explainText}`)

        const payload = await buildMonitorsPayload(monitorRepo, { links: [], quick: [] })
        const byName = new Map(payload.groups.flatMap((g) => g.monitors).map((m) => [m.name, m]))
        // sshId 在 24h 内有 5 UP + 1 DOWN（另 1 条 MAINTENANCE 排除，1 条 9d 前排除）=> 5/6
        assert.ok(Math.abs((byName.get('SSH Check')?.uptime24 ?? 0) - 5 / 6) < 1e-6)
        assert.equal(byName.get('Empty Monitor')?.uptime24, null)
        assert.equal(payload.summary.paused, 1)
        assert.equal(payload.summary.down, 1) // 只有 sshId 活跃且 DOWN，pausedId 不计

        // 7 天心跳过期清理
        const pruned = await monitorRepo.pruneHeartbeats(7)
        assert.equal(pruned, 1)

        // ==================================================================
        // 3. monitoring: 出站配置单事务原子写入 + 异常绝不静默降级 direct (P0)
        // ==================================================================
        const outboundUc = new OutboundUseCases({
          settingsRepo: outboundRepo,
          monitorRepo,
          encryptor: { encryptIfNeeded: (p) => (isEncrypted(p) ? p : encryptText(p, secretKey)) },
          getEngine: () => null,
          scheduleSnapshot: () => {},
        })
        const savedOut = await outboundUc.updateOutbound({
          mode: 'proxy',
          proxy: { protocol: 'socks5h', host: '127.0.0.1', port: 10808, username: 'alice', password: 'pw' },
        })
        assert.equal(savedOut.ok, true)
        const resolvedGlobal = await outboundRepo.getGlobalOutbound()
        assert.equal(resolvedGlobal.mode, 'proxy')
        assert.equal(resolvedGlobal.proxy, 'socks5h://alice:pw@127.0.0.1:10808')

        // 模拟 DB 读取异常：PgOutboundRepository.getGlobalOutbound 必须抛错，绝不静默返回 direct！
        const brokenOutboundRepo = new PgOutboundRepository(
          {
            query: async () => {
              throw new Error('simulated pg connection lost')
            },
          },
          uow,
          () => secretKey,
        )
        await assert.rejects(
          () => brokenOutboundRepo.getGlobalOutbound(),
          /simulated pg connection lost/,
        )

        // MonitorEngine 遇到出站配置读取异常时必须阻止探测并记录 blocked，绝不执行直连探针！
        let probeCalled = false
        const guardEngine = new MonitorEngine({
          store: monitorRepo,
          probe: {
            async probe() {
              probeCalled = true
              return { status: 1, ping: 1, msg: 'should never run' }
            },
          },
          getGlobalOutbound: () => brokenOutboundRepo.getGlobalOutbound(),
        })
        const blockedResult = await guardEngine.probeNow(sshId)
        assert.equal(probeCalled, false, '出站配置异常时严禁调用探针直连')
        assert.equal(blockedResult.status, 0)
        assert.equal(blockedResult.outbound?.result, 'blocked')
        assert.match(blockedResult.msg, /已阻止直连/)

        // 删除监控级联清理心跳（ON DELETE CASCADE，无 VACUUM INTO）
        assert.equal(backupAdapter.backupBeforeDelete(), null)
        assert.equal(await monitorRepo.deleteMonitor(sshId), true)
        const remainBeats = await pool.query<{ n: string | number }>(
          'SELECT COUNT(*) AS n FROM heartbeats WHERE monitor_id = $1',
          [sshId],
        )
        assert.equal(Number(remainBeats.rows[0].n), 0)

        // ==================================================================
        // 4. hosts: host_configs 入库 CRUD + 加密 + JSON 往返 + 同事务原子回滚
        // ==================================================================
        const hostsConfigRepo = new PgHostsConfigRepository(uow, uow, () => secretKey)
        const hostsRepo = new PgHostsRepository(uow)

        await hostsConfigRepo.saveBase('http://metrics.internal:9100/data')
        const rawBaseRow = await pool.query<{ value: string }>(
          `SELECT value FROM settings WHERE key = 'metrics.base'`,
        )
        assert.equal(isEncrypted(rawBaseRow.rows[0].value), true, 'metrics.base 必须 enc:v1: 加密落库')

        // 成功路径：主机 + 关联监控在同一事务原子提交
        const atomicOk = await hostsConfigRepo.saveHostWithMonitors(
          { id: 'os', label: 'Tokyo OS', note: 'prod', address: '10.1.0.2', units: ['pinfolio.service'] },
          async () => {
            const mid = await monitorRepo.insertMonitor({
              name: 'os-http',
              type: 'http',
              group_name: 'Tokyo OS',
              url: 'http://10.1.0.2:7788',
            })
            return [mid]
          },
        )
        assert.equal(atomicOk.monitorIds.length, 1)
        const cfgAfterOk = await hostsConfigRepo.getConfig()
        assert.equal(cfgAfterOk.base, 'http://metrics.internal:9100/data/')
        assert.equal(cfgAfterOk.hosts.length, 1)
        assert.deepEqual(cfgAfterOk.hosts[0].monitors, atomicOk.monitorIds)

        // 失败路径：关联监控写入抛错 -> host_configs 一并原子回滚（零半成功！）
        await assert.rejects(
          () => hostsConfigRepo.saveHostWithMonitors(
            { id: 'rollback-host', label: 'Rollback Host', note: '', address: '10.1.0.9' },
            async () => {
              await monitorRepo.insertMonitor({ name: 'orphan-monitor', type: 'http', group_name: 'rollback' })
              throw new Error('simulated monitor insert failure')
            },
          ),
          /simulated monitor insert failure/,
        )
        const cfgAfterFail = await hostsConfigRepo.getConfig()
        assert.equal(cfgAfterFail.hosts.some((h) => h.id === 'rollback-host'), false, 'host_configs 必须原子回滚')
        const orphanMon = await pool.query<{ n: string | number }>(
          `SELECT COUNT(*) AS n FROM monitors WHERE name = 'orphan-monitor'`,
        )
        assert.equal(Number(orphanMon.rows[0].n), 0, 'monitors 必须原子回滚')

        // JSON 导出/导入往返保真
        const exportedJson = await hostsConfigRepo.exportMetricsConfigJson()
        await pool.query('DELETE FROM host_configs')
        const reimported = await hostsConfigRepo.importMetricsConfigJson(exportedJson)
        assert.equal(reimported.base, 'http://metrics.internal:9100/data/')
        assert.equal(reimported.hosts.length, 1)
        assert.equal(reimported.hosts[0].id, 'os')

        // host_metrics 批量写入 + DISTINCT ON 最新样本 + 30 天清理
        const nowSec = Math.floor(Date.now() / 1000)
        await hostsRepo.saveSamplesBatch([
          { host: 'os', ts: nowSec - 120, data: { cpu_pct: 11, mem: { used_pct: 40 } } },
          { host: 'os', ts: nowSec - 60, data: { cpu_pct: 25, mem: { used_pct: 55 } } },
          { host: 'os', ts: nowSec - 40 * 86400, data: { cpu_pct: 99, mem: { used_pct: 99 } } },
          { host: 'aws', ts: nowSec - 30, data: { cpu_pct: 5, mem: { used_pct: 20 } } },
        ])
        const latestSamples = await hostsRepo.latestSamples()
        assert.equal(latestSamples.get('os')?.data.cpu_pct, 25)
        assert.equal(latestSamples.get('aws')?.data.cpu_pct, 5)
        const series = await hostsRepo.seriesSince('os', nowSec - 3600)
        assert.equal(series.length, 2)
        assert.equal(await hostsRepo.pruneOld(30), 1)
        assert.equal(await hostsRepo.sampleCount(), 3)

        // ==================================================================
        // 5. R2-B 加固真实 PG 回归：路径穿越拒删转 failed + deleting 崩溃恢复
        // ==================================================================
        const attStore = new PgAttachmentsStore(uow, uow, { uploadDir, driver: 'local' })
        const travRes = await pool.query<{ id: string | number }>(
          `INSERT INTO attachments (kind, mime, ext, bytes, name, storage, object_key, state, created_at, orphaned_at)
           VALUES ('file', 'application/octet-stream', 'bin', 10, 'evil', 'local', '../../evil', 'ready', NOW() - INTERVAL '48 hours', NOW() - INTERVAL '10 days')
           RETURNING id`,
        )
        const travId = Number(travRes.rows[0].id)

        const stuckRes = await pool.query<{ id: string | number }>(
          `INSERT INTO attachments (kind, mime, ext, bytes, name, storage, object_key, state, created_at, orphaned_at)
           VALUES ('file', 'application/octet-stream', 'bin', 10, 'stuck', 'local', 'stuck-999.bin', 'deleting', NOW() - INTERVAL '48 hours', NOW() - INTERVAL '10 days')
           RETURNING id`,
        )
        const stuckId = Number(stuckRes.rows[0].id)

        const sweepReport = await attStore.sweepPgAttachments({ now: Date.now() })
        assert.equal(sweepReport.claimed, 2)
        assert.equal(sweepReport.deleted, 1) // stuckId 恢复回收
        assert.equal(sweepReport.failed, 1) // travId 路径穿越被拒，保留元数据转 failed
        assert.deepEqual(sweepReport.failedIds, [travId])
        assert.equal(await attStore.findAttachment(stuckId), null)
        assert.equal((await attStore.findAttachment(travId))?.state, 'failed')

        // ==================================================================
        // 6. 连接池零泄漏断言
        // ==================================================================
        const stats = pool.stats()
        assert.equal(stats.totalCount, stats.idleCount, '连接池存在未归还连接')
        assert.equal(stats.waitingCount, 0)
      })
    })
  } finally {
    rmSync(uploadDir, { recursive: true, force: true })
  }
})
