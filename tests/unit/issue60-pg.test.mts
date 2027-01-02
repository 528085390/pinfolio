// Issue #60 PG17 contract: /api/system/status storage capabilities match PostgreSQL,
// leak no connection details or absolute dataDir path, and /api/export keeps its contract.
import { realPg } from './pg-availability.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgHonoApp } from '../../server/bootstrap/pg-app.js'
import { createPgAppContainer } from '../../server/bootstrap/pg-container.js'
import { migratePg } from '../../server/db/pg/index.js'
import { deriveKey, generateSecret } from '../../server/secrets/crypto.js'
import { probeTestPg, withTempPgCluster, withTestPgSchema } from '../helpers/pg-test-harness.mts'

test('PG #60 contract: /api/system/status reports postgresql storage capabilities without leaks and /api/export stays unchanged', realPg, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'issue60-pg-'))
  const secretKey = deriveKey(generateSecret())
  try {
    const run = async (baseConfig: any) => {
      await withTestPgSchema(baseConfig, async (pool: any) => {
        await migratePg(pool)
        const container = await createPgAppContainer({
          pool,
          dataDir,
          secretKey,
          testMode: true,
          runMigrations: false,
          ownsPool: false,
        })
        const app = createPgHonoApp(container)
        try {
          const setupRes = await app.request('/api/auth/setup', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: 'issue60-pg-password' }),
          })
          assert.equal(setupRes.status, 200)
          const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''
          assert.ok(cookie)

          const statusRes = await app.request('/api/system/status', {
            headers: { cookie },
          })
          assert.equal(statusRes.status, 200)
          const statusBody = await statusRes.json() as Record<string, any>
          assert.equal(statusBody.database, 'postgresql')
          assert.deepEqual(statusBody.storage, {
            engine: 'postgresql',
            localFile: null,
            jsonExportScope: 'logical-subset',
            backupMethods: ['json-export', 'pg-logical-backup', 'database-backup'],
          })

          const serialized = JSON.stringify(statusBody)
          assert.equal(serialized.includes(dataDir), false, 'status must not leak absolute dataDir')
          assert.equal(serialized.includes('pinboard.db'), false, 'postgresql status must not mention pinboard.db')
          assert.doesNotMatch(serialized, /postgres(?:ql)?:\/\//i, 'status must not leak DSN')
          if (baseConfig.password) {
            assert.equal(serialized.includes(String(baseConfig.password)), false, 'status must not leak PG password')
          }
          if (baseConfig.user) {
            assert.equal(serialized.includes(String(baseConfig.user)), false, 'status must not leak PG user')
          }
          if (baseConfig.host) {
            assert.equal(serialized.includes(String(baseConfig.host)), false, 'status must not leak PG host')
          }
          if (baseConfig.database) {
            assert.equal(serialized.includes(String(baseConfig.database)), false, 'status must not leak PG database name')
          }

          // Synthetic note + export contract remains intact
          const noteRes = await app.request('/api/notes', {
            method: 'POST',
            headers: { cookie, 'content-type': 'application/json' },
            body: JSON.stringify({ content: '# Issue 60 synthetic PG note' }),
          })
          assert.equal(noteRes.status, 201)

          const exportRes = await app.request('/api/export', {
            headers: { cookie },
          })
          assert.equal(exportRes.status, 200)
          const exported = await exportRes.json() as Record<string, any>
          assert.equal(exported.app, 'pinboard')
          assert.equal(typeof exported.exportedAt, 'string')
          assert.ok(Array.isArray(exported.notes))
          assert.ok(Array.isArray(exported.assets))
          assert.ok(Array.isArray(exported.tags))
          assert.ok(Array.isArray(exported.fields))
          assert.ok(exported.notes.some((n: any) => String(n.content).includes('Issue 60 synthetic PG note')))
        } finally {
          await container.stopBackground()
        }
      })
    }
    if (process.env.TEST_DATABASE_URL?.trim()) {
      const probe = await probeTestPg()
      if (!probe.available || !probe.baseConfig) throw new Error(probe.reason ?? 'TEST_DATABASE_URL unavailable')
      await run(probe.baseConfig)
    } else {
      await withTempPgCluster(run)
    }
  } finally {
    try { rmSync(dataDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})
