import { basename, join, resolve } from 'node:path'
import { hasPgConnectionTarget, resolvePgConfig } from './db/pg/index.js'
import { checkProductionDatabaseConfig } from './shared/infrastructure/build-info.js'
import { t } from './i18n.js'

// 入口按 CLI 子命令与 DATABASE_URL 动态分流：
// - CLI 子命令（--reset-password / --new-token / --backup）优先分派，避免被生产防回落守卫误拦
// - PG17 模式：仅加载纯 PG 模块（绝不导入 server/db.ts，绝不创建或打开 pinboard.db）
// - SQLite 过渡模式启动 Web 服务：仅允许非生产环境或显式 PINFOLIO_ALLOW_SQLITE_FALLBACK=1

const argv = process.argv.slice(2)
const isResetPassword = argv.includes('--reset-password')
const tokenIdx = argv.indexOf('--new-token')
const isNewToken = tokenIdx !== -1
const isBackup = argv.includes('--backup')
const isCliCommand = isResetPassword || isNewToken || isBackup

if (!isCliCommand) {
  const dbCheck = checkProductionDatabaseConfig(process.env)
  if (!dbCheck.ok) {
    console.error(`[pinboard] ${dbCheck.error}`)
    process.exit(1)
  }
}

const pgConfig = resolvePgConfig(process.env)

if (hasPgConnectionTarget(pgConfig)) {
  if (isCliCommand) {
    const { createPgPool } = await import('./db/pg/pool.js')
    const pool = createPgPool(pgConfig)
    try {
      if (isResetPassword) {
        const { PgIdentityRepository } = await import('./contexts/identity/infrastructure/pg-identity-repository.js')
        const identityRepo = new PgIdentityRepository(pool)
        await identityRepo.deleteSetting('password_hash')
        console.log('[pinboard] ' + t('密码已重置，请访问 Web 界面重新设置'))
        process.exitCode = 0
      } else if (isNewToken) {
        const name = argv[tokenIdx + 1]
        if (!name || name.startsWith('-')) {
          console.error(t('用法: --new-token <名称>'))
          process.exitCode = 1
        } else {
          const { PgIdentityRepository } = await import('./contexts/identity/infrastructure/pg-identity-repository.js')
          const identityRepo = new PgIdentityRepository(pool)
          const { token } = await identityRepo.createApiToken(name)
          console.log('[pinboard] ' + t('API Token「{name}」已生成（请妥善保存，仅显示一次）:', { name }))
          console.log(token)
          process.exitCode = 0
        }
      } else if (isBackup) {
        const { localEnabled, pgKeepCount } = await import('./contexts/backup/domain/core.js')
        const onlyLocal = argv.includes('--local')
        const onlyRemote = argv.includes('--remote')
        if (onlyRemote && !onlyLocal) {
          console.error('[pinboard] ' + t('PG17 模式暂不支持 --remote 单独备份，请使用 --backup --local 或配置 WAL 归档'))
          process.exitCode = 1
        } else if (!localEnabled()) {
          console.error('[pinboard] ' + t('本机备份已禁用'))
          process.exitCode = 1
        } else {
          const { DATA_DIR } = await import('./shared/infrastructure/paths.js')
          const { collectPgBackup } = await import('./contexts/backup/infrastructure/pg-backup-collect.js')
          const { pruneBackupDir } = await import('./contexts/backup/infrastructure/local-retention.js')
          const { PgUnitOfWork } = await import('./db/pg/uow.js')
          const { pgEvents } = await import('./contexts/events/infrastructure/event-store.js')
          const { redactLogText } = await import('./secrets/crypto.js')
          const { randomUUID } = await import('node:crypto')
          const dataDir = process.env.PINBOARD_DATA ? resolve(process.env.PINBOARD_DATA) : DATA_DIR
          const backupDir = process.env.BACKUP_DIR ? resolve(process.env.BACKUP_DIR) : join(dataDir, 'backups')
          const keep = pgKeepCount()
          const idRes = await pool.query<{ value: string }>(
            "SELECT value FROM settings WHERE key = 'instance_id'",
          ).catch(() => ({ rows: [] as Array<{ value: string }> }))
          const instanceId = idRes.rows[0]?.value || 'pinfolio-pg17'
          const startedDate = new Date()
          const startedAt = startedDate.toISOString()
          const runKey = `pg-cli-${startedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
          const eventsStore = pgEvents(new PgUnitOfWork(pool))
          try {
            const res = await collectPgBackup({
              pool,
              dataDir,
              date: startedDate,
              instanceId,
              outputDir: backupDir,
            })
            try {
              await eventsStore.recordBackupRun({
                runKey,
                trigger: 'cli',
                status: 'succeeded',
                startedAt,
                finishedAt: new Date().toISOString(),
                archiveName: basename(res.file),
              })
            } catch (recErr) {
              console.warn('[backup] failed to record backup_runs: ' + redactLogText((recErr as Error)?.message || String(recErr)))
            }
            try {
              pruneBackupDir(backupDir, keep, basename(res.file))
            } catch {
              console.warn('[backup] Could not prune local archives')
            }
            console.log('  ' + t('本机文件') + '  ->  ' + t('成功：') + `${basename(res.file)} (${res.size} B)`)
            process.exitCode = 0
          } catch (backupErr) {
            try {
              await eventsStore.recordBackupRun({
                runKey,
                trigger: 'cli',
                status: 'failed',
                startedAt,
                finishedAt: new Date().toISOString(),
                errorSummary: redactLogText((backupErr as Error)?.message || String(backupErr)),
              })
            } catch (recErr) {
              console.warn('[backup] failed to record backup_runs: ' + redactLogText((recErr as Error)?.message || String(recErr)))
            }
            throw backupErr
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[pinboard] ' + t('失败：') + msg)
      process.exitCode = 1
    } finally {
      await pool.close().catch(() => {})
    }
    process.exit(process.exitCode ?? 0)
  }

  const { startPgServer } = await import('./bootstrap/pg-app.js')
  const handle = await startPgServer()
  console.log('[pinboard] ' + t('服务已启动') + ': ' + handle.url + ' (PG17)')

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      await handle.close().catch(() => {})
      process.exit(0)
    })
  }
} else {
  const { startServer } = await import('./app.js')
  const { db } = await import('./db.js')
  const { createApiToken, deleteSetting } = await import('./auth/store.js')
  const { runBackup } = await import('./backup/run.js')
  const { shutdownMail } = await import('./mail/routes.js')

  if (isResetPassword) {
    deleteSetting(db, 'password_hash')
    console.log('[pinboard] ' + t('密码已重置，请访问 Web 界面重新设置'))
    process.exit(0)
  }

  if (isNewToken) {
    const name = argv[tokenIdx + 1]
    if (!name) {
      console.error(t('用法: --new-token <名称>'))
      process.exit(1)
    }
    const { token } = createApiToken(db, name)
    console.log('[pinboard] ' + t('API Token「{name}」已生成（请妥善保存，仅显示一次）:', { name }))
    console.log(token)
    process.exit(0)
  }

  if (isBackup) {
    const only = argv.includes('--local') ? 'local' : argv.includes('--remote') ? 'remote' : undefined
    const report = await runBackup(db, { only, trigger: 'cli' })
    for (const [dest, r] of Object.entries(report)) {
      console.log('  ' + (dest === 'local' ? t('本机文件') : t('远端数据库')) + '  ->  ' + (r.ok ? t('成功：') + (r.detail || '') : t('失败：') + (r.error || '')))
    }
    const hasFailed = Object.values(report).some((r) => r && !r.ok)
    if (!Object.keys(report).length) {
      console.log('  ' + t('没有可用的备份目的地（本机已关且未配置远端库）'))
      process.exit(0)
    }
    process.exit(hasFailed ? 1 : 0)
  }

  const handle = await startServer()
  console.log('[pinboard] ' + t('服务已启动') + ': ' + handle.url)

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      await shutdownMail()
      await handle.close().catch(() => {})
      process.exit(0)
    })
  }
}
