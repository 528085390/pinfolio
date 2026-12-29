import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { isolatedEnv } from './isolation.mjs'

// 与 SQLite 使用同一浏览器脚本和 runner。只在本次随机集群的临时 schema 签发测试身份。
const dataDir = mkdtempSync(join(tmpdir(), 'tasks-browser-'))
const password = randomBytes(24).toString('hex')
Object.assign(process.env, isolatedEnv({dataDir, port: 0, password}))
try {
  const { withTempPgCluster, withTestPgSchema } = await import('./helpers/pg-test-harness.mts')
  const { createPgAppContainer } = await import('../server/bootstrap/pg-container.ts')
  const { createPgHonoApp } = await import('../server/bootstrap/pg-app.ts')
  await withTempPgCluster(config => withTestPgSchema(config, async pool => {
    const version = (await pool.query('SHOW server_version')).rows[0].server_version
    assert.match(version, /^17\./)
    console.log('PostgreSQL', version)
    const container = await createPgAppContainer({ pool, dataDir, testMode: true, ownsPool: false })
    const app = createPgHonoApp(container)
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    try {
      if (!server.listening) await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port
      const auth = await (await fetch(base + '/api/auth/state')).json()
      if (auth.setupRequired) {
        const setup = await fetch(base + '/api/auth/setup', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({password}) })
        assert.equal(setup.status,200)
      }
      const token = 'pb_' + randomBytes(32).toString('base64url')
      await pool.query("INSERT INTO api_tokens(id,name,token_hash,created_at) VALUES ($1,'e2e',$2,NOW())",
        [randomBytes(8).toString('hex'),createHash('sha256').update(token).digest('hex')])
      const runner = spawn(process.execPath, ['tests/run.mjs','--only=ci'], {
        env: { ...process.env, E2E_BASE: base, PINBOARD_TOKEN: token, E2E_ONLY: 'e2e-tasks,e2e-task-queues,e2e-task-search,e2e-relations,e2e-saved-views,e2e-view-paging,e2e-project-board' },
        stdio: 'inherit', windowsHide: true,
      })
      const [code] = await once(runner, 'close')
      assert.equal(code,0)
    } finally {
      await new Promise(resolve => server.close(resolve))
      await container.close()
    }
  }))
} finally { rmSync(dataDir,{ recursive:true,force:true }) }
