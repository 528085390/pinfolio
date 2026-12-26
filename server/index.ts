import { hasPgConnectionTarget, resolvePgConfig } from './db/pg/index.js'
import { checkProductionDatabaseConfig } from './shared/infrastructure/build-info.js'
import { t } from './i18n.js'

// 入口按 DATABASE_URL 动态分流：
// - PG17 模式：仅加载纯 PG 模块（绝不导入 server/db.ts，绝不创建或打开 pinboard.db）
// - SQLite 过渡模式：仅允许非生产环境或显式 PINFOLIO_ALLOW_SQLITE_FALLBACK=1

const dbCheck = checkProductionDatabaseConfig(process.env)
if (!dbCheck.ok) {
  console.error(`[pinboard] ${dbCheck.error}`)
  process.exit(1)
}

if (hasPgConnectionTarget(resolvePgConfig(process.env))) {
  const { startPgServer } = await import('./bootstrap/pg-app.js')
  const handle = await startPgServer()
  console.log(`[pinboard] ${t('服务已启动')}: ${handle.url} (PG17)`)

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

  if (process.argv.includes('--reset-password')) {
    deleteSetting(db, 'password_hash')
    console.log('[pinboard] ' + t('密码已重置，请访问 Web 界面重新设置'))
    process.exit(0)
  }

  const tokenIdx = process.argv.indexOf('--new-token')
  if (tokenIdx !== -1) {
    const name = process.argv[tokenIdx + 1]
    if (!name) {
      console.error(t('用法: --new-token <名称>'))
      process.exit(1)
    }
    const { token } = createApiToken(db, name)
    console.log(`[pinboard] ${t('API Token「{name}」已生成（请妥善保存，仅显示一次）:', { name })}`)
    console.log(token)
    process.exit(0)
  }

  if (process.argv.includes('--backup')) {
    const only = process.argv.includes('--local') ? 'local' : process.argv.includes('--remote') ? 'remote' : undefined
    const report = await runBackup(db, { only })
    for (const [dest, r] of Object.entries(report)) {
      console.log('  ' + (dest === 'local' ? t('本机文件') : t('远端数据库')) + '  ->  ' + (r.ok ? t('成功：') + (r.detail || '') : t('失败：') + (r.error || '')))
    }
    const hasFailed = Object.values(report).some((r) => r && !r.ok)
    if (!Object.keys(report).length) {
      console.log('  没有可用的备份目的地（本机已关且未配置远端库）')
      process.exit(0)
    }
    process.exit(hasFailed ? 1 : 0)
  }

  const handle = await startServer()
  console.log(`[pinboard] ${t('服务已启动')}: ${handle.url}`)

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      await shutdownMail()
      await handle.close().catch(() => {})
      process.exit(0)
    })
  }
}
