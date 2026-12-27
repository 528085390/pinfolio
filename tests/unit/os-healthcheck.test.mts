import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const windows = process.platform === 'win32'
const bash = windows
  ? resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe')
  : '/bin/bash'
const supported = { skip: !existsSync(bash) || (!windows && process.platform !== 'linux') }
const script = fileURLToPath(new URL('../../tools/os-healthcheck.sh', import.meta.url)).replaceAll('\\', '/')

// 在当前 shell 注入替身，不接触 Docker、PG 或宿主磁盘指标。find 和 date 读取临时备份。
const harness = `
df() {
  echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
  echo 'disk 100 85 15 85% /'
}
timeout() {
  [[ $2 == docker ]] || return 1
  shift 2
  case "$*" in
    inspect*"pinfolio-demo") echo "running $DEMO_HEALTH 3" ;;
    inspect*"pinfolio"|inspect*"pinfolio-pg17") echo 'running healthy 0' ;;
    'exec pinfolio-pg17 pg_isready '*) return "$PG_RC" ;;
    'exec pinfolio-pg17 psql '*'SELECT failed_count FROM pg_catalog.pg_stat_archiver') echo 1 ;;
    'system df --format '*) echo 'Images|1.24GB'; echo 'Build Cache|0B' ;;
    *) return 1 ;;
  esac
}
source "$0"
`

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'pinfolio-health-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'backup sets'))
  const backup = join(cwd, 'backup sets', 'pinfolio-pg-2026-12-27T02-04-45-820Z.tar.gz')
  writeFileSync(backup, 'sample')
  const run = (env: NodeJS.ProcessEnv = {}, args = ['--json']) =>
    spawnSync(bash, ['--noprofile', '--norc', '-c', harness, script, ...args], {
      cwd, encoding: 'utf8',
      env: {
        ...process.env, DEMO_HEALTH: 'healthy', PG_RC: '0',
        PG_CONTAINER: 'pinfolio-pg17', BACKUP_DIR: '.', BACKUP_GLOB: '',
        MAX_DISK_PCT: '85', MAX_RESTARTS: '3', MAX_WAL_FAILURES: '1', MAX_BACKUP_HOURS: '36', ...env,
      },
    })
  return { cwd, backup, run }
}

test('巡检阈值包含上限，文本和 JSON 给出全部检查', supported, t => {
  const { run } = fixture(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.checks.length, 9)
  assert.match(report.checks.at(-1).detail, /images=1.24GB build_cache=0B/)
  assert.match(run({}, []).stdout, /OK +backup +latest=.*Z age_seconds=/)
})

test('巡检汇总异常，旁路文件不能掩盖过期或缺失的备份，非法参数退出 2', supported, t => {
  const { backup, run } = fixture(t)
  utimesSync(backup, 1, 1)
  writeFileSync(backup + '.sha256', 'newer')
  const result = run({ MAX_DISK_PCT: '84', MAX_RESTARTS: '2', MAX_WAL_FAILURES: '0', PG_RC: '1' })
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, false)
  assert.deepEqual(report.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { check: string }) => c.check),
    ['root', 'data', 'pinfolio-demo', 'pg_isready', 'wal', 'backup'])
  const missing = run({ BACKUP_GLOB: 'absent', DEMO_HEALTH: 'unhealthy' }, [])
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /FAIL +pinfolio-demo .*health=unhealthy/)
  assert.match(missing.stdout, /FAIL +backup +missing .*BACKUP_GLOB=absent/)
  assert.equal(run({ MAX_DISK_PCT: '101' }).status, 2)
  assert.equal(run({}, ['--bad']).status, 2)
})

test('巡检跟随入口目录链接，区分逻辑包与物理基备，缺失时安全回显匹配模式', supported, t => {
  const { cwd, backup, run } = fixture(t)
  symlinkSync(join(cwd, 'backup sets'), join(cwd, 'linked'), windows ? 'junction' : 'dir')
  const env = { BACKUP_DIR: 'linked' }
  assert.equal(run(env).status, 0)
  rmSync(backup)
  writeFileSync(join(cwd, 'backup sets', 'pg-base-20261227T030000Z.tar.gz'), 'physical')
  const missing = run(env)
  assert.equal(missing.status, 1)
  assert.ok(missing.stdout.includes('BACKUP_GLOB=pinfolio-*.tar.gz'))
  assert.equal(run({ ...env, BACKUP_GLOB: 'pg-base-*.tar.gz' }).status, 0)
  const pattern = 'quote"\\line\n\t\u0001*.gz'
  const report = JSON.parse(run({ ...env, BACKUP_GLOB: pattern }).stdout)
  assert.equal(report.checks.find((c: { check: string }) => c.check === 'backup').detail,
    'missing or unreadable BACKUP_GLOB=' + pattern)
})
