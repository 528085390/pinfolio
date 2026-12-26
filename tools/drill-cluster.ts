import childProcess from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createPgPool, type PgPoolHandle } from '../server/db/pg/pool.js'

const host = '127.0.0.1'

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      server.close(err => {
        if (err || !address || typeof address === 'string') reject(new Error('port'))
        else done(address.port)
      })
    })
  })
}

/** 只提供自建集群，调用者无法传入连接或数据目录。 */
export async function withDrillCluster<T>(
  run: (pool: PgPoolHandle, version: string) => Promise<T>,
): Promise<T> {
  const bin = process.env.PG_BIN_DIR
  if (!bin) throw new Error('PG_BIN_DIR')
  const exe = (name: string) => resolve(bin, name + (process.platform === 'win32' ? '.exe' : ''))
  const opts = { windowsHide: true, encoding: 'utf8' as const, timeout: 10_000 }
  for (const name of ['postgres', 'initdb', 'pg_ctl']) {
    const res = childProcess.spawnSync(exe(name), ['--version'], opts)
    if (res.status !== 0 || !/\(PostgreSQL\) 17\./.test(res.stdout)) throw new Error('PG_BIN_DIR')
  }

  const user = 'drill_' + randomBytes(12).toString('hex')
  const password = randomBytes(32).toString('hex')
  const root = mkdtempSync(join(tmpdir(), 'pinfolio-drill-'))
  const data = join(root, 'pgdata')
  const pwFile = join(root, 'password')
  // Windows 下 pg_ctl 启动的服务进程不能继承 Node 的管道句柄。
  const control = (...args: string[]) => childProcess.spawnSync(exe('pg_ctl'),
    ['-D', data, '-w', '-t', '60', ...args],
    { windowsHide: true, stdio: 'ignore', timeout: 75_000 })
  const pidFile = join(data, 'postmaster.pid')

  async function start() {
    // 释放监听到 postgres 绑定之间端口可能被抢占。仅在已退出且没有存活实例时换端口。
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await freePort()
      const res = control('-l', join(root, 'pg.log'), '-o', `-p ${port}`, 'start')
      if (res.status === 0) return port
      if (res.error || existsSync(pidFile)) break
    }
    throw new Error('pg_ctl')
  }

  function cleanup() {
    let failed = false
    try {
      if (existsSync(pidFile)) failed = control('-m', 'immediate', 'stop').status !== 0
    } catch {
      failed = true
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    } catch {
      failed = true
    }
    if (failed) throw new Error('cleanup')
  }

  const interrupt = () => {
    try {
      cleanup()
    } catch {
      console.error(JSON.stringify({ ok: false, error: 'cleanup' }))
    }
    process.exit(1)
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  let failed = false
  let pool: PgPoolHandle | undefined
  try {
    writeFileSync(pwFile, password + '\n', { mode: 0o600 })
    const init = childProcess.spawnSync(exe('initdb'), [
      '-D', data, '-U', user, '--auth=scram-sha-256', '--pwfile', pwFile, '--encoding=UTF8', '--no-locale',
    ], { ...opts, timeout: 120_000 })
    if (init.status !== 0) throw new Error('initdb')
    rmSync(pwFile)
    appendFileSync(join(data, 'postgresql.conf'),
      `\nlisten_addresses = '${host}'\nunix_socket_directories = ''\n`)
    const port = await start()

    pool = createPgPool({
      host, port, user, password, database: 'postgres', ssl: false,
      max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 5000, statementTimeoutMillis: 120000,
      applicationName: 'pinfolio-drill', options: `-c search_path=${user} -c timezone=UTC`,
    }, { slowQueryMs: 0, slowConnectMs: 0, onError: () => {} })
    const { rows: [server] } = await pool.query<{ dir: string; version: string; role: string }>(
      "SELECT current_setting('data_directory') AS dir, current_setting('server_version') AS version, current_user AS role",
    )
    if (!server.version.startsWith('17.') || server.role !== user ||
        realpathSync(server.dir) !== realpathSync(data)) throw new Error('isolation')
    await pool.query(`CREATE SCHEMA "${user}"`)
    return await run(pool, server.version)
  } catch (error) {
    failed = true
    throw error
  } finally {
    let closeFailed = false
    try {
      await pool?.close()
    } catch {
      closeFailed = true
    }
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    try {
      cleanup()
    } catch {
      closeFailed = true
    }
    if (closeFailed && !failed) throw new Error('cleanup')
  }
}
