import assert from 'node:assert/strict'

export type BaselineContractFetch = (
  path: string,
  init?: RequestInit,
  authed?: boolean,
) => Promise<Response>

/**
 * 存储引擎无关的黑盒 HTTP API 契约套件。
 * 当前在 SQLite v11 黄金样本与 PG17 实例上复用同一套断言验收零回退。
 */
export async function runBaselineApiContractSuite(
  req: BaselineContractFetch,
  ctx: { expectedOverdueDue: string; expectedBackupMember?: string },
): Promise<void> {
  const expectedBackupMember = ctx.expectedBackupMember ?? 'pinboard.db'

  // 1. 鉴权契约
  assert.equal((await req('/api/assets', {}, false)).status, 401)
  assert.equal((await req('/api/auth/state', {}, false)).status, 200)
  const assetsRes = await req('/api/assets')
  assert.equal(assetsRes.status, 200)
  const assetsBody = await assetsRes.json()
  assert.ok(Array.isArray(assetsBody) && assetsBody.length === 4)

  // 2. 出站策略契约：代理模式真实生效、凭据脱敏、禁止泄露明文与密文
  const outboundRes = await req('/api/outbound')
  assert.equal(outboundRes.status, 200)
  const outboundRaw = await outboundRes.text()
  assert.ok(!outboundRaw.includes('golden-proxy-pass'), '出站接口绝不能泄露明文代理密码')
  assert.ok(!outboundRaw.includes('enc:v1:'), '出站接口绝不能泄露原始密文')
  const outboundBody = JSON.parse(outboundRaw)
  assert.equal(outboundBody.mode, 'proxy')
  assert.equal(outboundBody.proxy?.protocol, 'socks5h')
  assert.equal(outboundBody.proxy?.hasPassword, true)

  // 3. F1 续费工作台：多币种汇总、invalid 日期分桶与幂等续费
  const renewalsRes = await req('/api/renewals')
  assert.equal(renewalsRes.status, 200)
  const renewalsBody = await renewalsRes.json()
  assert.equal(renewalsBody.total, 4)
  assert.equal(renewalsBody.counts.invalid, 1)
  assert.equal(renewalsBody.counts.overdue, 1)
  assert.equal(renewalsBody.counts.week, 1)
  assert.equal(renewalsBody.counts.month, 1)
  assert.equal(renewalsBody.missingPrice, 1)
  assert.deepEqual(renewalsBody.subtotals, { CNY: 170, USD: 12 })

  const renewPayload = {
    expectedDue: ctx.expectedOverdueDue,
    newDue: '2099-12-20',
    requestId: 'req-contract-replay-01',
    noteContent: '契约测试续费记录 #pg17',
    currency: 'CNY',
    amountMinor: 12000,
  }
  const r1 = await req('/api/assets/1/renewals', { method: 'POST', body: JSON.stringify(renewPayload) })
  assert.equal(r1.status, 200)
  const r1Body = await r1.json()
  const r2 = await req('/api/assets/1/renewals', { method: 'POST', body: JSON.stringify(renewPayload) })
  assert.equal(r2.status, 200)
  assert.deepEqual(await r2.json(), r1Body)
  const rConflict = await req('/api/assets/1/renewals', {
    method: 'POST',
    body: JSON.stringify({ ...renewPayload, amountMinor: 99999 }),
  })
  assert.equal(rConflict.status, 409)

  // 4. 便签与共享附件（纯 HTTP 黑盒校验：删一篇便签绝不误删仍被引用的共享附件 1）
  assert.equal((await req('/api/attachments/1')).status, 200)
  assert.equal((await req('/api/notes/2', { method: 'DELETE' })).status, 200)
  assert.equal((await req('/api/attachments/1')).status, 200)
  const notesRes = await req('/api/notes')
  assert.equal(notesRes.status, 200)
  const notesBody = await notesRes.json()
  const noteItems = Array.isArray(notesBody) ? notesBody : (notesBody.notes ?? notesBody.items ?? [])
  assert.ok(noteItems.some((n: any) => n.id === 1), '便签 1 仍应存在')
  assert.ok(!noteItems.some((n: any) => n.id === 2), '便签 2 应已删除')

  // 5. F2 服务影响查询：诊断边界条目 + 精确 healthy/down/unknown 状态断言
  const impactGwRes = await req('/api/services/impact?kind=service&id=api-gw')
  assert.equal(impactGwRes.status, 200)
  const impactGw = await impactGwRes.json()
  assert.ok(impactGw.warnings.includes('ledger_incomplete'))
  assert.ok(impactGw.unresolved.some((i: any) => i.code === 'unknown_monitor' && i.ref === '9999'))
  assert.equal(impactGw.deployments.length, 2)
  assert.ok(impactGw.deployments.every((d: any) => d.singleReplica === false))
  const depA = impactGw.deployments.find((d: any) => d.server === 'node-a')
  const depB = impactGw.deployments.find((d: any) => d.server === 'node-b')
  assert.equal(depA?.status, 'healthy')
  assert.equal(depB?.status, 'down')

  const impactBatchRes = await req('/api/services/impact?kind=service&id=batch-job')
  assert.equal(impactBatchRes.status, 200)
  const impactBatch = await impactBatchRes.json()
  assert.equal(impactBatch.deployments.length, 1)
  assert.equal(impactBatch.deployments[0].singleReplica, true)
  assert.equal(impactBatch.deployments[0].status, 'unknown')

  // 6. 观测列表与 24h 可用率（含暂停项）
  const monitorsRes = await req('/api/monitors')
  assert.equal(monitorsRes.status, 200)
  const monitorsBody = await monitorsRes.json()
  const flatMonitors = (monitorsBody.groups ?? []).flatMap((g: any) => g.monitors ?? [])
  assert.equal(monitorsBody.summary.total, 4)
  assert.equal(monitorsBody.summary.paused, 1)
  assert.equal(flatMonitors.length, 4)
  assert.ok(flatMonitors.some((m: any) => m.id === 4 && m.active === false))
  const mon1 = flatMonitors.find((m: any) => m.id === 1)
  assert.ok(mon1)
  assert.ok(typeof mon1.uptime24 === 'number')

  // 7. 邮件账号（不泄露明文密码）与本地只读缓存（超大 UID）
  const mailAcctsRes = await req('/api/mail/accounts')
  assert.equal(mailAcctsRes.status, 200)
  const mailAccts = await mailAcctsRes.json()
  const acctList = Array.isArray(mailAccts) ? mailAccts : mailAccts.accounts
  assert.ok(Array.isArray(acctList) && acctList.length === 1)
  assert.ok(!JSON.stringify(acctList).includes('golden-imap-app-password'))

  const mailMsgsRes = await req('/api/mail/messages?account=1&folder=INBOX&limit=20')
  assert.equal(mailMsgsRes.status, 200)
  const mailMsgsBody = await mailMsgsRes.json()
  assert.ok(Array.isArray(mailMsgsBody.items) && mailMsgsBody.items.length === 2)
  assert.ok(mailMsgsBody.items.some((m: any) => Number(m.uid) > 2 ** 31))

  // 8. 主机指标查询
  const hostsRes = await req('/api/hosts')
  assert.equal(hostsRes.status, 200)
  const hostsBody = await hostsRes.json()
  assert.ok(Array.isArray(hostsBody.hosts) && hostsBody.hosts.length === 2)

  // 9. 本地备份执行与清单校验
  const backupRunRes = await req('/api/backup/run', {
    method: 'POST',
    body: JSON.stringify({ only: 'local' }),
  })
  assert.equal(backupRunRes.status, 200)
  const backupRunBody = await backupRunRes.json()
  assert.equal(backupRunBody.ok, true)
  const backupListBody = await (await req('/api/backup/local')).json()
  const backupFile = backupListBody.files?.[0]?.name
  assert.ok(backupFile, '本地备份应生成至少 1 份备份包')
  const manifestRes = await req(`/api/backup/local/${encodeURIComponent(backupFile)}/manifest`)
  assert.equal(manifestRes.status, 200)
  const manifest = await manifestRes.json()
  assert.ok(Array.isArray(manifest.members) && manifest.members.length > 0)
  assert.ok(
    manifest.members.some((m: any) => m.name === expectedBackupMember),
    `备份清单缺少 ${expectedBackupMember}`,
  )
}
