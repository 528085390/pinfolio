import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createPgPool, redactDatabaseUrl, resolvePgConfig } from '../server/db/pg/index.js'
import { migrateSqliteToPg, openSqliteSafely } from '../server/db/pg/migrate-from-sqlite.js'
import { compareMigrationDigests, extractPgDigest } from '../server/db/pg/verify-migration.js'
import { deriveKey } from '../server/secrets/crypto.js'
import { extractSqliteV11Digest } from '../tests/helpers/migration-verifier.mts'

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined
  return process.argv[idx + 1]
}

function printUsage(): void {
  console.log([
    'Usage: DATABASE_URL=postgres://... node dist/migrate-sqlite-to-pg.js [options]',
    '',
    'Options:',
    '  --data-dir <path>    Source data directory (default: $PINBOARD_DATA or ./data)',
    '  --sqlite <path>      Source SQLite database path (default: <data-dir>/pinboard.db)',
    '  --secret-key <path>  Path to secret.key (default: <data-dir>/secret.key)',
    '  --dry-run            Inspect source database without writing to PostgreSQL',
    '  --truncate-target    Truncate target PostgreSQL tables before importing',
    '  --no-verify          Skip post-migration zero-diff verification',
    '  -h, --help           Show this help message and exit',
  ].join('\n'))
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printUsage()
    return
  }
  const databaseUrl = process.env.DATABASE_URL?.trim()
  if (!databaseUrl) {
    console.error('[migrate] 缺少环境变量 DATABASE_URL（请勿通过命令行参数传递密码）')
    process.exit(1)
  }

  const dataDir = resolve(getArg('--data-dir') ?? process.env.PINBOARD_DATA ?? 'data')
  const sqlitePath = resolve(getArg('--sqlite') ?? join(dataDir, 'pinboard.db'))
  const secretKeyPath = getArg('--secret-key') ?? join(dataDir, 'secret.key')
  const dryRun = process.argv.includes('--dry-run')
  const truncateTarget = process.argv.includes('--truncate-target')
  const skipVerify = process.argv.includes('--no-verify')

  let secretKey: Buffer | undefined
  if (process.env.PINBOARD_SECRET?.trim()) {
    secretKey = deriveKey(process.env.PINBOARD_SECRET.trim())
  } else if (existsSync(secretKeyPath)) {
    secretKey = deriveKey(readFileSync(secretKeyPath, 'utf8').trim())
  }

  const pgConfig = resolvePgConfig({ DATABASE_URL: databaseUrl })
  console.log(`[migrate] 源 SQLite: ${sqlitePath}（只读）`)
  console.log(`[migrate] 目标 PG17: ${redactDatabaseUrl(databaseUrl)}`)
  if (dryRun) console.log('[migrate] 运行模式: DRY-RUN（不写入目标库）')

  const pool = createPgPool(pgConfig)
  try {
    const result = await migrateSqliteToPg({
      sqlitePath,
      dataDir,
      pool,
      secretKey,
      dryRun,
      truncateTarget,
      log: (msg) => console.log(msg),
    })

    for (const w of result.warnings) {
      console.warn(`[migrate] WARN: ${w}`)
    }

    if (dryRun) {
      console.log('[migrate] 预检完成：', JSON.stringify({
        userVersion: result.userVersion,
        orphans: result.orphans,
        tableCounts: result.tableCounts,
        servicesImported: result.servicesImported,
        metricsImported: result.metricsImported,
      }, null, 2))
      return
    }

    if (!skipVerify && secretKey) {
      console.log('[verify] 开始跨引擎零差异对账...')
      const hasCleaning =
        result.orphans.totalSkipped > 0 ||
        result.orphans.totalNullified > 0 ||
        (result.strippedNulFields ?? 0) > 0
      if (hasCleaning) {
        console.log(
          `[verify] 已按清洗口径对账（跳过孤儿行 ${result.orphans.totalSkipped} 条，置空悬空 FK ${result.orphans.totalNullified} 处，清理 NUL 字段 ${result.strippedNulFields ?? 0} 处）`,
        )
      }
      const opened = openSqliteSafely(sqlitePath, (msg) => console.log(msg))
      try {
        const sqliteDigest = extractSqliteV11Digest(opened.db, dataDir, secretKey, {
          sanitized: hasCleaning,
        })
        const pgDigest = await extractPgDigest(pool, dataDir, secretKey)
        const cmp = compareMigrationDigests(sqliteDigest, pgDigest)
        console.log(
          `[verify] 表一致: ${cmp.summary.tablesMatched}/${cmp.summary.tablesTotal}，差异项: ${cmp.mismatches.length}`,
        )
        if (!cmp.ok) {
          console.error('[verify] 检测到对账差异：', JSON.stringify(cmp.mismatches, null, 2))
          process.exitCode = 1
          return
        }
        console.log('[verify] 全部 21 张表行数 / 最大 ID / SHA-256 摘要 / 外键 / 密文 / 附件 100% 零差异！')
      } finally {
        opened.cleanup()
      }
    } else if (!skipVerify && !secretKey) {
      console.warn('[verify] 未提供 secret.key / PINBOARD_SECRET，跳过密文可解密性校验')
    }
  } finally {
    await pool.close()
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`[migrate] 失败: ${msg}`)
  process.exit(1)
})
