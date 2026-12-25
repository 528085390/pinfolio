#!/usr/bin/env node
// 标准备份包恢复 CLI（不打开当前实例的数据库，纯解包到独立目录）：
//   pnpm restore -- --backup <file.tar.gz> --target <空目录> [--services-file <台账路径>]
import { resolve } from 'node:path'
import { restorePackage } from '../server/backup/restore.js'

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i !== -1 ? process.argv[i + 1] : undefined
}

const file = arg('--backup') || arg('--restore')
const target = arg('--target')
const servicesFile = arg('--services-file')
if (!file || !target) {
  console.error('用法: pnpm restore -- --backup <file.tar.gz> --target <空目录> [--services-file <SERVICES_FILE>]')
  process.exit(2)
}

const currentData = process.env.PINBOARD_DATA ? resolve(process.env.PINBOARD_DATA) : resolve('data')
try {
  const report = restorePackage({ file, targetDir: target, servicesFile, currentDataDir: currentData })
  console.log('[restore] ' + report.restored.length + ' 个成员 -> ' + resolve(target))
  for (const w of report.warnings) console.log('[restore] ⚠ ' + w)
  for (const e of report.errors) console.error('[restore] ✘ ' + e)
  if (report.errors.length) process.exit(1)
} catch (e: any) {
  console.error('[restore] ' + String(e?.message || e))
  process.exit(2)
}
