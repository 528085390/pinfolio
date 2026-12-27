// 仅更新当前发布目标，保留历史版本、迁移说明和「未发布」内容。
import { accessSync, constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const valid = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/

// 每个文件在原目录所在文件系统内准备新旧副本，全部就绪后才逐个替换。
function applyChanges(changes) {
  const staged = []
  const replaced = []
  try {
    for (const [path, { before, after }] of changes) {
      const file = new URL(path, root)
      const stat = lstatSync(file)
      if (!stat.isFile()) throw new Error(path + ' 不是普通文件')
      accessSync(file, constants.W_OK)
      const dir = mkdtempSync(new URL('.bump-', file))
      const old = join(dir, 'original')
      const next = join(dir, 'next')
      staged.push({ path, file, dir, old, next })
      copyFileSync(file, old)
      if (readFileSync(old, 'utf8') !== before) throw new Error(path + ' 已被其他进程修改')
      writeFileSync(next, after, { mode: stat.mode })
    }
    for (const item of staged) {
      renameSync(item.next, item.file)
      replaced.push(item)
    }
  } catch (error) {
    console.error('失败前已替换文件：' + (replaced.map(item => item.path).join(', ') || '无'))
    for (const item of replaced.reverse()) {
      try {
        renameSync(item.old, item.file)
        console.error('已回滚：' + item.path)
      } catch (rollbackError) {
        item.keep = true
        console.error('回滚失败：' + item.path + '，原件保留在 ' + item.old, rollbackError.message)
      }
    }
    throw error
  } finally {
    for (const { dir, keep } of staged) {
      if (keep) continue
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch (error) {
        console.error('清理临时目录失败：' + dir, error.message)
        process.exitCode = 1
      }
    }
  }
}

function bump(args) {
  const dry = args.includes('--dry-run')
  const [target] = args.filter(arg => arg !== '--dry-run')
  if (args.length !== (dry ? 2 : 1) || !valid.test(target)) {
    throw new Error('用法: node tools/bump-version.mjs X.Y.Z [--dry-run]（三段数字，无前导零）')
  }
  const { version } = JSON.parse(read('package.json'))
  if (!valid.test(version)) throw new Error('package.json 版本格式错误')
  if (target.localeCompare(version, 'en', { numeric: true }) < 0) {
    throw new Error('目标版本不能低于 ' + version)
  }

  // 所有定位都成功后才开始写入，不依赖调用时的工作目录。
  const changes = new Map()
  function update(path, ...patterns) {
    const before = read(path)
    let after = before
    for (const pattern of patterns) {
      const matches = [...after.matchAll(pattern)]
      if (matches.length !== 1 || matches[0][1] !== version) {
        throw new Error(path + ' 未找到唯一的当前版本 ' + version + '，请检查版本或格式')
      }
      after = after.replace(pattern, match => match.replace(version, target))
    }
    if (before !== after) changes.set(path, { before, after })
  }

  update('package.json', /^  "version": "([\d.]+)"/gm)
  update('README.md', /Upgrading to ([\d.]+)\?/g)
  update('README.zh.md', /升级到 ([\d.]+)/g)
  update('docs/release.md', /^当前目标镜像为 `pinfolio:([\d.]+)-ssh`/gm)
  update('deploy/pg17/compose.pg17.example.yml', /^ +image: pinfolio:([\d.]+)-ssh$/gm)
  const image = /`pinfolio:([\d.]+)-ssh`/g
  update('docs/deploy.md', image)
  update('docs/deploy.zh.md', image)
  update('docs/upgrade.md', /^## Upgrading to ([\d.]+)$/gm, image)
  update('docs/upgrade.zh.md', /^## 升级到 ([\d.]+)$/gm, image)

  const log = read('CHANGELOG.md')
  const headings = [...log.matchAll(/^## (.*)$/gm)]
  const current = '## [' + version + ']'
  if (headings[0]?.[1] !== '[未发布]' || !headings[1]?.[0].startsWith(current) ||
      headings.filter(h => h[0].startsWith(current)).length !== 1) {
    throw new Error('CHANGELOG.md 应在未发布区后保留唯一的当前版本 ' + version)
  }
  if (target !== version) {
    if (headings.some(h => h[0].startsWith('## [' + target + ']'))) {
      throw new Error('CHANGELOG.md 已存在目标版本 ' + target)
    }
    const at = headings[1].index
    const entry = ['## [' + target + '] - 待发布 / Pending', '',
      '- TODO(pinfolio-release) 补充本次变更与升级注意事项。', '', ''].join(log.includes('\r\n') ? '\r\n' : '\n')
    changes.set('CHANGELOG.md', { before: log, after: log.slice(0, at) + entry + log.slice(at) })
  }

  if (!dry) applyChanges(changes)
  console.log((dry ? '[dry-run] ' : '') + version + ' -> ' + target + ' (' + changes.size + ' files)')
  for (const path of changes.keys()) console.log(path)
}

try {
  bump(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
