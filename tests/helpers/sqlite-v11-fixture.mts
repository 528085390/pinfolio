import { createCipheriv, createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrate, MIGRATIONS } from '../../server/migrations.js'
import { deriveKey } from '../../server/secrets/crypto.js'
import { shanghaiDay } from '../../shared/expiry.js'

/** 确定性测试专用主密钥（32 字节 base64，零真实凭据） */
export const GOLDEN_SECRET_B64 = Buffer.from('pinfolio-r0-golden-fixture-key!!', 'utf8').toString('base64')

/** 确定性基准时间（ISO / 秒 / 毫秒） */
export const GOLDEN_NOW_ISO = '2026-12-26T04:00:00.000Z'
export const GOLDEN_NOW_MS = Date.parse(GOLDEN_NOW_ISO)
export const GOLDEN_NOW_SEC = Math.floor(GOLDEN_NOW_MS / 1000)

/** 确定性测试 Bearer API Token 明文（库里仅存 sha256 哈希） */
export const GOLDEN_API_TOKEN = 'pf_golden_r0_test_token_0001'
/** 确定性测试 Push Token 明文（库里仅存 sha256:<hex> 哈希） */
export const GOLDEN_PUSH_TOKEN = 'push_golden_r0_test_token_0001'

/** 确定性伪 1x1 PNG 字节（仅用于本地附件存在性与共享引用校验） */
const GOLDEN_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

const GOLDEN_ORPHAN_BYTES = Buffer.from('pinfolio-golden-orphan-grace-file\n', 'utf8')

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

/**
 * 确定性 AES-256-GCM 加密（格式与 server/secrets/crypto.ts 完全一致：enc:v1:<iv>:<tag>:<ct>）。
 * 仅用于黄金测试样本，IV 由固定 label 派生，保证重复生成摘要 100% 确定性。
 */
function deterministicEncrypt(plain: string, key: Buffer, label: string): string {
  const iv = createHash('sha256').update('golden-iv:' + label).digest().subarray(0, 12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return 'enc:v1:' + iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64')
}

function addDays(dayStr: string, delta: number): string {
  const [y, m, d] = dayStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return dt.toISOString().slice(0, 10)
}

export interface GoldenFixtureOptions {
  /** 可选基准时钟；确定性对账默认使用 GOLDEN_NOW_ISO，运行时契约测试传入 new Date() */
  now?: Date
}

export interface GoldenFixtureResult {
  dir: string
  dbPath: string
  servicesFile: string
  metricsFile: string
  secretFile: string
  secretB64: string
  secretKey: Buffer
  apiToken: string
  pushToken: string
  dueDates: {
    overdue: string
    week: string
    month: string
    snoozeUntil: string
  }
  close(): void
  db: DatabaseSync
}

/**
 * 在隔离目录 `dir` 生成确定性、零真实敏感数据的 SQLite v11 黄金迁库样本：
 * - 覆盖全部 21 张表非空数据
 * - 含中文/Emoji/多行 Markdown、超大整型 IMAP uid/uid_validity（> 2^31）
 * - 含 enc:v1: 密文（邮箱密码/代理、SSH 三元组、出站代理密码、metrics.json base）
 * - 含共享附件多便签绑定 + 孤儿宽限期附件 + S3 元数据附件
 * - 含 F1 多币种续费记录与 request_hash、F2 服务台账（多副本/单副本/诊断边界条目）
 * - 含暂停观测项、Push 令牌哈希与 7 天心跳
 */
export function createGoldenSqliteV11Fixture(
  dir: string,
  opts: GoldenFixtureOptions = {},
): GoldenFixtureResult {
  const nowDate = opts.now ?? new Date(GOLDEN_NOW_ISO)
  const nowIso = nowDate.toISOString()
  const nowMs = nowDate.getTime()
  const nowSec = Math.floor(nowMs / 1000)
  const today = shanghaiDay(nowDate)
  const dueOverdue = addDays(today, -6)
  const dueWeek = addDays(today, 4)
  const dueMonth = addDays(today, 20)
  const snoozeUntil = addDays(today, 2)
  const isoAtMinus = (ms: number) => new Date(nowMs - ms).toISOString()

  mkdirSync(join(dir, 'uploads'), { recursive: true })

  const secretFile = join(dir, 'secret.key')
  writeFileSync(secretFile, GOLDEN_SECRET_B64 + '\n', 'utf8')
  const secretKey = deriveKey(GOLDEN_SECRET_B64)

  const dbPath = join(dir, 'pinboard.db')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  migrate(db, MIGRATIONS.slice(0, 11))

  const enc = (plain: string, label: string) => deterministicEncrypt(plain, secretKey, label)
  const day = 86_400_000

  db.exec('BEGIN')
  try {
    // 1. settings
    const outboundProxy = JSON.stringify({
      protocol: 'socks5h',
      host: '127.0.0.1',
      port: 10808,
      username: 'golden-proxy-user',
      password: enc('golden-proxy-pass', 'outbound-proxy-pass'),
    })
    const insertSetting = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    insertSetting.run('monitorOutboundMode', 'proxy')
    insertSetting.run('monitorOutboundProxy', outboundProxy)
    insertSetting.run('locale', 'zh-CN')

    // 2. sessions
    db.prepare(
      'INSERT INTO sessions (id, token_hash, created_at, last_seen_at, expires_at, ua, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'sess-golden-01',
      sha256Hex('golden-session-raw-token'),
      isoAtMinus(day),
      nowIso,
      new Date(nowMs + 7 * day).toISOString(),
      'PinfolioGoldenTest/0.6.0',
      '127.0.0.1',
    )

    // 3. api_tokens
    db.prepare(
      'INSERT INTO api_tokens (id, name, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)',
    ).run('tok-golden-01', '黄金契约测试令牌', sha256Hex(GOLDEN_API_TOKEN), isoAtMinus(2 * day), nowIso)

    // 4. tags (migrations v1 已写入预设标签；再追加确定性自定义标签)
    const insertTag = db.prepare('INSERT INTO tags (name, color) VALUES (?, ?) ON CONFLICT(name) DO NOTHING')
    insertTag.run('pg17', '#0f766e')
    insertTag.run('迁移样本', '#b45309')
    const tagPg = (db.prepare('SELECT id FROM tags WHERE name = ?').get('pg17') as { id: number }).id
    const tagMig = (db.prepare('SELECT id FROM tags WHERE name = ?').get('迁移样本') as { id: number }).id

    // 5. field_defs
    db.prepare('INSERT INTO field_defs (id, key, label, type, options, sort) VALUES (?, ?, ?, ?, ?, ?)').run(
      1,
      'region',
      '区域',
      'select',
      JSON.stringify(['ap-tokyo-1', 'us-ashburn-1']),
      1,
    )
    db.prepare('INSERT INTO field_defs (id, key, label, type, options, sort) VALUES (?, ?, ?, ?, ?, ?)').run(
      2,
      'tier',
      '等级',
      'text',
      '[]',
      2,
    )

    // 6. assets（含 overdue / week / month / invalid 日期与多币种）
    const insertAsset = db.prepare(`
      INSERT INTO assets (
        id, name, kind, status, location, vendor, serial, price, currency,
        purchased_at, expires_at, url, notes, custom, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertAsset.run(
      1,
      '核心网关节点 node-a',
      'vps',
      'active',
      '东京',
      'GoldenCloud',
      'SN-GOLDEN-001',
      120,
      'CNY',
      '2025-12-20',
      dueOverdue, // overdue (-6d)
      'https://node-a.example.test',
      '主节点备注 🚀\n第二行 Markdown',
      JSON.stringify({ region: 'ap-tokyo-1', host: 'node-a', monitors: [1, 2] }),
      isoAtMinus(365 * day),
      nowIso,
    )
    insertAsset.run(
      2,
      '备用域名 example.test',
      'domain',
      'active',
      '全球',
      'GoldenReg',
      'DOM-002',
      12,
      'USD',
      '2025-12-30',
      dueWeek, // week bucket (+4d)
      'https://example.test',
      '自动续费关闭',
      JSON.stringify({ region: 'us-ashburn-1', host: 'node-b' }),
      isoAtMinus(200 * day),
      nowIso,
    )
    insertAsset.run(
      3,
      '测试存储桶',
      'cloud',
      'active',
      '东京',
      'GoldenOCI',
      'BKT-003',
      null,
      'USD',
      '2026-01-10',
      dueMonth, // month bucket (+20d)
      '',
      '无参考价边界样本',
      '{}',
      isoAtMinus(100 * day),
      nowIso,
    )
    insertAsset.run(
      4,
      '脏日期遗留资产',
      'other',
      'active',
      '',
      '',
      '',
      50,
      'CNY',
      null,
      'not-a-valid-date', // invalid bucket boundary
      '',
      '保留 invalid 日期分桶语义',
      '{}',
      isoAtMinus(50 * day),
      nowIso,
    )

    // 7. notes（中文 / Emoji / 多行 Markdown + 共享附件 /api/attachments/1）
    const insertNote = db.prepare(`
      INSERT INTO notes (id, content, pinned, archived, done, asset_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertNote.run(
      1,
      '# PG17 迁移备忘 🚀\n\n共享架构图：![arch](/api/attachments/1)\n\n- 核对行数\n- 核对密文 #pg17 #迁移样本',
      1,
      0,
      0,
      1,
      isoAtMinus(5 * day),
      nowIso,
    )
    insertNote.run(
      2,
      '第二篇引用同一附件的便签 📦\n\n![copy](/api/attachments/1)\n\n删除本篇不应误删附件 1 #pg17',
      0,
      0,
      1,
      2,
      isoAtMinus(3 * day),
      nowIso,
    )
    insertNote.run(
      3,
      '已归档便签（无附件）\n\n> 多行引用 ✅',
      0,
      1,
      0,
      null,
      isoAtMinus(10 * day),
      isoAtMinus(2 * day),
    )

    // 8. note_tags
    const insertNoteTag = db.prepare('INSERT INTO note_tags (note_id, tag_id) VALUES (?, ?)')
    insertNoteTag.run(1, tagPg)
    insertNoteTag.run(1, tagMig)
    insertNoteTag.run(2, tagPg)

    // 9. asset_tags
    const insertAssetTag = db.prepare('INSERT INTO asset_tags (asset_id, tag_id) VALUES (?, ?)')
    insertAssetTag.run(1, tagPg)
    insertAssetTag.run(2, tagMig)

    // 10. attachments（1: 共享本地图片；2: 孤儿宽限期本地文件；3: S3 附件元数据）
    const att1Name = '1.png'
    const att2Name = '2.txt'
    writeFileSync(join(dir, 'uploads', att1Name), GOLDEN_PNG_BYTES)
    writeFileSync(join(dir, 'uploads', att2Name), GOLDEN_ORPHAN_BYTES)

    const insertAtt = db.prepare(`
      INSERT INTO attachments (
        id, note_id, kind, mime, ext, bytes, name, storage, object_key, sha256, created_at, orphaned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertAtt.run(
      1,
      1,
      'image',
      'image/png',
      'png',
      GOLDEN_PNG_BYTES.length,
      'pg17-arch.png',
      'local',
      null,
      sha256Hex(GOLDEN_PNG_BYTES),
      isoAtMinus(5 * day),
      null,
    )
    insertAtt.run(
      2,
      null,
      'file',
      'text/plain',
      'txt',
      GOLDEN_ORPHAN_BYTES.length,
      'orphan-grace.txt',
      'local',
      null,
      sha256Hex(GOLDEN_ORPHAN_BYTES),
      isoAtMinus(4 * day),
      isoAtMinus(2 * day), // 宽限期内（未满 7 天）
    )
    insertAtt.run(
      3,
      null,
      'file',
      'application/pdf',
      'pdf',
      4096,
      'remote-spec.pdf',
      's3',
      'att/3.pdf',
      sha256Hex('golden-s3-object-3'),
      isoAtMinus(6 * day),
      isoAtMinus(1 * day),
    )

    // 11. note_attachments（共享附件 1 同时绑定便签 1 与便签 2）
    const insertNoteAtt = db.prepare(
      'INSERT INTO note_attachments (note_id, attachment_id, created_at) VALUES (?, ?, ?)',
    )
    insertNoteAtt.run(1, 1, isoAtMinus(5 * day))
    insertNoteAtt.run(2, 1, isoAtMinus(3 * day))

    // 12. monitors（HTTP 活跃 / SSH 含加密三元组 / Push 哈希令牌 / 暂停项）
    const insertMonitor = db.prepare(`
      INSERT INTO monitors (
        id, name, type, group_name, active, interval, timeout, maxretries, retry_interval, show_msg,
        url, keyword, invert_keyword, accepted_statuscodes, hostname, port,
        ssh_username, ssh_password, ssh_private_key, ssh_passphrase, ssh_auth_method, ssh_command,
        push_token, outbound_mode, policy_json, description, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertMonitor.run(
      1,
      'API 网关健康检查',
      'http',
      'node-a',
      1,
      60,
      20,
      2,
      5,
      1,
      'https://api.example.test/healthz',
      'ok',
      0,
      '200-299',
      null,
      null,
      null,
      null,
      null,
      null,
      'privateKey',
      null,
      null,
      'direct',
      JSON.stringify({ retry: 2, followRedirects: true }),
      '主网关探针',
      isoAtMinus(14 * day),
      nowIso,
    )
    insertMonitor.run(
      2,
      'node-b SSH 探针',
      'ssh',
      'node-b',
      1,
      120,
      30,
      1,
      10,
      0,
      null,
      null,
      0,
      '200-299',
      '10.0.0.2',
      22,
      'ops',
      enc('golden-ssh-password', 'mon-2-ssh-pass'),
      enc('-----BEGIN OPENSSH PRIVATE KEY-----\ngolden-test-key\n-----END OPENSSH PRIVATE KEY-----', 'mon-2-ssh-key'),
      enc('golden-ssh-passphrase', 'mon-2-ssh-phrase'),
      'privateKey',
      'echo ok',
      null,
      'auto',
      null,
      'SSH 加密凭据边界样本',
      isoAtMinus(14 * day),
      nowIso,
    )
    insertMonitor.run(
      3,
      '备份任务 Push 项',
      'push',
      'jobs',
      1,
      3600,
      30,
      1,
      5,
      0,
      null,
      null,
      0,
      '200-299',
      null,
      null,
      null,
      null,
      null,
      null,
      'privateKey',
      null,
      'sha256:' + sha256Hex(GOLDEN_PUSH_TOKEN),
      'direct',
      null,
      'Push 令牌哈希样本',
      isoAtMinus(14 * day),
      nowIso,
    )
    insertMonitor.run(
      4,
      '已暂停历史观测项',
      'http',
      'archive',
      0,
      300,
      15,
      1,
      5,
      0,
      'https://paused.example.test',
      null,
      0,
      '200-299',
      null,
      null,
      null,
      null,
      null,
      null,
      'privateKey',
      null,
      null,
      'direct',
      null,
      '暂停态边界样本',
      isoAtMinus(30 * day),
      isoAtMinus(7 * day),
    )

    // 13. heartbeats（覆盖 7 天；monitor 1 全正常，monitor 2 有 1 次 down）
    const insertBeat = db.prepare(`
      INSERT INTO heartbeats (
        id, monitor_id, status, ping, msg, time, duration, down_count,
        outbound_mode, outbound_result, outbound_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let beatId = 1
    for (let d = 6; d >= 0; d--) {
      const ts1 = new Date(nowMs - d * day - 600_000).toISOString()
      insertBeat.run(beatId++, 1, 1, 35 + d * 2, '200 OK', ts1, 40, 0, 'direct', 'direct', 'v1')
      const isDown = d === 0
      insertBeat.run(
        beatId++,
        2,
        isDown ? 0 : 1,
        isDown ? null : 120 + d * 5,
        isDown ? 'connection timeout' : 'ok',
        ts1,
        isDown ? 5000 : 150,
        isDown ? 1 : 0,
        'auto',
        'direct',
        'v1',
      )
    }
    // monitor 3 push 心跳
    insertBeat.run(beatId++, 3, 1, 12, 'push ok', isoAtMinus(3600_000), 12, 0, 'direct', 'direct', 'v1')
    // monitor 1 额外最近 1 条心跳确保 24h 内多样本
    insertBeat.run(beatId++, 1, 1, 28, '200 OK', isoAtMinus(60_000), 30, 0, 'direct', 'direct', 'v1')

    // 14. mail_accounts（含加密密码与代理）
    db.prepare(`
      INSERT INTO mail_accounts (
        id, label, email, host, port, username, password, security, proxy, enabled, sort, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      1,
      '黄金测试邮箱',
      'golden@example.test',
      'imap.example.test',
      993,
      'golden@example.test',
      enc('golden-imap-app-password', 'mail-1-pass'),
      'ssl',
      enc('socks5://127.0.0.1:10808', 'mail-1-proxy'),
      1,
      1,
      isoAtMinus(20 * day),
      nowIso,
    )

    // 15. mail_local_read（超大整型 UID > 2^31）
    const bigUid1 = 2_500_000_001
    const bigUid2 = 2_500_000_002
    db.prepare('INSERT INTO mail_local_read (account_id, folder, uid, read_at) VALUES (?, ?, ?, ?)').run(
      1,
      'INBOX',
      bigUid1,
      isoAtMinus(3600_000),
    )

    // 16. mail_messages（超大整型 UID + 中文/Emoji + 毫秒时间戳）
    const insertMsg = db.prepare(`
      INSERT INTO mail_messages (
        account_id, folder, uid, subject, from_name, from_addr, to_json, date, ts, snippet, unread, flagged, size, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertMsg.run(
      1,
      'INBOX',
      bigUid1,
      'PG17 迁移通知 🎉',
      '系统机器人',
      'noreply@example.test',
      JSON.stringify([{ name: 'Golden', address: 'golden@example.test' }]),
      nowIso,
      nowMs - 3600_000,
      '第一封大 UID 测试邮件摘要',
      0,
      1,
      2048,
      nowIso,
    )
    insertMsg.run(
      1,
      'INBOX',
      bigUid2,
      '续费提醒：核心网关',
      'Billing',
      'billing@example.test',
      JSON.stringify([{ name: 'Golden', address: 'golden@example.test' }]),
      nowIso,
      nowMs - 1800_000,
      '请核对本期账单金额',
      1,
      0,
      1024,
      nowIso,
    )

    // 17. mail_bodies
    db.prepare(`
      INSERT INTO mail_bodies (
        account_id, folder, uid, subject, from_json, to_json, cc_json, date, message_id,
        text, html, attachments_json, bytes, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      1,
      'INBOX',
      bigUid1,
      'PG17 迁移通知 🎉',
      JSON.stringify({ name: '系统机器人', address: 'noreply@example.test' }),
      JSON.stringify([{ name: 'Golden', address: 'golden@example.test' }]),
      '[]',
      nowIso,
      '<golden-msg-1@example.test>',
      '纯文本正文：超大 UID 2500000001 ✅',
      '<p>HTML 正文：<strong>PG17</strong></p>',
      JSON.stringify([{ filename: 'summary.txt', contentType: 'text/plain', size: 128 }]),
      512,
      nowIso,
    )

    // 18. mail_sync_state（uid_validity 与 uid_next 均 > 2^31）
    db.prepare(`
      INSERT INTO mail_sync_state (
        account_id, folder, uid_validity, uid_next, total, unseen, done, status, error, last_sync_at, ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(1, 'INBOX', '3000000123', 2_500_000_005, 2, 1, 1, 'ok', '', nowIso, 420)

    // 19. host_metrics
    const insertMetric = db.prepare(
      'INSERT INTO host_metrics (host, ts, data, received_at) VALUES (?, ?, ?, ?)',
    )
    insertMetric.run(
      'node-a',
      nowSec - 60,
      JSON.stringify({ cpu: 12.5, mem: { used: 1024, total: 4096 }, disk: { usedPct: 33 } }),
      nowIso,
    )
    insertMetric.run(
      'node-b',
      nowSec - 60,
      JSON.stringify({ cpu: 41.2, mem: { used: 2048, total: 4096 }, disk: { usedPct: 58 } }),
      nowIso,
    )

    // 20. asset_renewals（多币种 + request_hash）
    const insertRenewal = db.prepare(`
      INSERT INTO asset_renewals (
        id, asset_id, asset_name, old_due, new_due, amount_minor, currency, paid_at,
        note_id, request_id, created_at, request_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertRenewal.run(
      1,
      1,
      '核心网关节点 node-a',
      '2025-12-20',
      dueOverdue,
      12000,
      'CNY',
      '2025-12-19',
      1,
      'req-golden-cny-01',
      isoAtMinus(370 * day),
      sha256Hex('golden-renewal-cny-01'),
    )
    insertRenewal.run(
      2,
      2,
      '备用域名 example.test',
      '2025-12-30',
      dueWeek,
      1200,
      'USD',
      '2025-12-28',
      2,
      'req-golden-usd-01',
      isoAtMinus(360 * day),
      sha256Hex('golden-renewal-usd-01'),
    )

    // 21. renewal_reminders
    db.prepare(
      'INSERT INTO renewal_reminders (asset_id, due, shown_at, snooze_until) VALUES (?, ?, ?, ?)',
    ).run(1, dueOverdue, isoAtMinus(3600_000), null)
    db.prepare(
      'INSERT INTO renewal_reminders (asset_id, due, shown_at, snooze_until) VALUES (?, ?, ?, ?)',
    ).run(2, dueWeek, isoAtMinus(7200_000), snoozeUntil)

    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    db.close()
    throw err
  }

  // services.json：多副本（api-gw）、单副本（batch-job）、资产/观测关联、1 条诊断边界条目（unknown_monitor 9999）
  const servicesFile = join(dir, 'services.json')
  const servicesJson = {
    servers: [
      {
        id: 'node-a',
        name: 'Tokyo Node A',
        vendor: 'GoldenCloud',
        ip: '192.0.2.10',
        user: 'ops',
        note: '主节点',
        assetId: 1,
        monitors: [1],
      },
      {
        id: 'node-b',
        name: 'Tokyo Node B',
        vendor: 'GoldenCloud',
        ip: '192.0.2.20',
        user: 'ops',
        note: '备节点',
        assetId: 2,
        monitors: [2],
      },
    ],
    services: [
      {
        id: 'api-gw',
        name: 'API Gateway',
        kind: 'service',
        summary: '双副本网关',
        assetId: 1,
      },
      {
        id: 'batch-job',
        name: 'Nightly Batch',
        kind: 'task',
        summary: '单副本批处理',
      },
    ],
    deploys: [
      {
        server: 'node-a',
        service: 'api-gw',
        path: '/opt/api-gw',
        runtime: 'systemd',
        port: '8080',
        monitor: [1],
        autostart: true,
      },
      {
        server: 'node-b',
        service: 'api-gw',
        path: '/opt/api-gw',
        runtime: 'systemd',
        port: '8080',
        monitor: [2],
        autostart: true,
      },
      {
        server: 'node-a',
        service: 'batch-job',
        path: '/opt/batch-job',
        runtime: 'cron',
        // 故意构造的诊断边界条目：引用不存在的 monitor 9999
        monitor: [9999],
      },
    ],
    monitors: {
      '1': 'API 网关健康检查',
      '2': 'node-b SSH 探针',
      '3': '备份任务 Push 项',
    },
  }
  writeFileSync(servicesFile, JSON.stringify(servicesJson, null, 2) + '\n', 'utf8')

  // metrics.json：加密 base + 两台主机配置
  const metricsFile = join(dir, 'metrics.json')
  const metricsJson = {
    base: enc('https://metrics.example.test/collect?token=golden-metrics-token', 'metrics-base'),
    hosts: [
      {
        id: 'node-a',
        label: 'Tokyo Node A',
        note: '主节点',
        units: ['api-gw.service'],
        monitors: [1],
      },
      {
        id: 'node-b',
        label: 'Tokyo Node B',
        note: '备节点',
        units: ['api-gw.service'],
        monitors: [2],
      },
    ],
  }
  writeFileSync(metricsFile, JSON.stringify(metricsJson, null, 2) + '\n', 'utf8')

  return {
    dir,
    dbPath,
    servicesFile,
    metricsFile,
    secretFile,
    secretB64: GOLDEN_SECRET_B64,
    secretKey,
    apiToken: GOLDEN_API_TOKEN,
    pushToken: GOLDEN_PUSH_TOKEN,
    dueDates: {
      overdue: dueOverdue,
      week: dueWeek,
      month: dueMonth,
      snoozeUntil,
    },
    db,
    close() {
      db.close()
    },
  }
}
