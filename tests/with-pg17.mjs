// CI 为使用 TEST_DATABASE_URL 的套件创建一次性集群。F3–F5 仍用同一目录的工具各自建库。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import { withTempPgCluster } from './helpers/pg-test-harness.mts'

const [command, ...args] = process.argv.slice(2)
assert.ok(command, '请提供要在 PG17 临时集群上运行的命令')

await withTempPgCluster(async ({ port }) => {
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await client.connect()
    const { rows } = await client.query('SHOW server_version')
    console.log('TEST_DATABASE_URL PostgreSQL', rows[0].server_version)
    assert.match(rows[0].server_version, /^17\.\d+\b/)
  } finally {
    await client.end()
  }

  const result = spawnSync(command, args, {
    env: { ...process.env, TEST_DATABASE_URL: url },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  // 先让 withTempPgCluster 的 finally 停库并清理，再传递测试退出码。
  process.exitCode = result.status ?? 1
})
