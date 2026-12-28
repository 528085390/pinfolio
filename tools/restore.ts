#!/usr/bin/env node
// 默认仅暂存，--data-dir 生成独立的 SQLite 数据根。两种模式都不启动服务。
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { restorePackage } from '../server/backup/restore.js'

try {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  const { values } = parseArgs({ args, options: {
    backup: { type: 'string' }, restore: { type: 'string' }, target: { type: 'string' },
    'services-file': { type: 'string' }, 'data-dir': { type: 'boolean' },
  } })
  const file = values.backup || values.restore
  const target = values.target
  const servicesFile = values['services-file']
  const runnable = values['data-dir']
  if (!file || !target || servicesFile === '') {
    throw new Error('用法: pnpm restore -- --backup <file.tar.gz> --target <空目录> [--data-dir] [--services-file <新台账路径>]')
  }

  const report = restorePackage({ file, targetDir: target, servicesFile, mode: runnable ? 'data' : 'stage' })
  for (const e of report.errors) console.error('[restore] ✘ ' + e)
  if (report.errors.length) process.exit(1)
  console.log('[restore] 已校验解包 ' + report.restored.length + ' 个成员 -> ' + resolve(target))
  for (const w of report.warnings) console.log('[restore] ⚠ ' + w)
  if (servicesFile) console.log('[restore] 自定义台账启动时请设 SERVICES_FILE=' + report.ledger.path)
  if (runnable) {
    console.log('[restore] 已还原 SQLite 可运行数据目录。核对外部配置并取消 DATABASE_URL 后，可设 PINBOARD_DATA=' + resolve(target) + ' 启动。')
  } else {
    console.log('[restore] 仅暂存，不能直接作为 PINBOARD_DATA。请用同一备份加 --data-dir 并指定另一个空 --target。')
  }
  console.log('[restore] 未验证运行时读回。请在隔离环境启动并登录，核对便签、附件字节、服务部署关系和凭据。')
} catch (e: any) {
  console.error('[restore] ' + String(e?.message || e))
  process.exit(2)
}
