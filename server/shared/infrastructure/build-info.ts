import pkg from '../../../package.json' with { type: 'json' }
import {
  normalizeDatabaseEngine,
  type DatabaseEngine,
  type ReportedDatabaseEngine,
} from '../../../shared/system.js'
import { hasPgConnectionTarget, resolvePgConfig } from '../../db/pg/config.js'

export const APP_VERSION = pkg.version

export type { DatabaseEngine, ReportedDatabaseEngine }

export interface BuildInfo {
  readonly version: string
  readonly commit: string
  readonly schemaVersion: string | number | null
  readonly database: ReportedDatabaseEngine
  readonly buildTime: string | null
  readonly nodeVersion: string
  readonly uptimeSec: number
}

export interface GetBuildInfoOptions {
  readonly database: ReportedDatabaseEngine
  readonly schemaVersion: string | number | null
  readonly env?: NodeJS.ProcessEnv
  readonly uptimeSec?: number
}

function normalizeCommit(raw: string | undefined): string {
  const s = raw?.trim()
  if (!s || s.toLowerCase() === 'unknown') return 'dev'
  return s
}

function normalizeBuildTime(raw: string | undefined): string | null {
  const s = raw?.trim()
  if (!s || s.toLowerCase() === 'unknown') return null
  return s
}

export function getBuildInfo(opts: GetBuildInfoOptions): BuildInfo {
  const env = opts.env ?? process.env
  return {
    version: APP_VERSION,
    commit: normalizeCommit(env.PINFOLIO_COMMIT),
    schemaVersion: opts.schemaVersion,
    database: normalizeDatabaseEngine(opts.database),
    buildTime: normalizeBuildTime(env.PINFOLIO_BUILD_TIME),
    nodeVersion: process.version,
    uptimeSec: Math.max(0, Math.floor(opts.uptimeSec ?? process.uptime())),
  }
}

export function checkProductionDatabaseConfig(env: NodeJS.ProcessEnv = process.env): {
  ok: boolean
  mode: DatabaseEngine
  error?: string
} {
  const pgConfig = resolvePgConfig(env)
  if (hasPgConnectionTarget(pgConfig)) {
    return { ok: true, mode: 'postgresql' }
  }
  const isProd = env.NODE_ENV?.trim().toLowerCase() === 'production'
  const allowFallback = env.PINFOLIO_ALLOW_SQLITE_FALLBACK?.trim() === '1'
  if (isProd && !allowFallback) {
    return {
      ok: false,
      mode: 'sqlite',
      error:
        'NODE_ENV=production requires DATABASE_URL (PostgreSQL 17). ' +
        'Refusing to silently fall back to SQLite. ' +
        'Set DATABASE_URL, or explicitly set PINFOLIO_ALLOW_SQLITE_FALLBACK=1 to opt into legacy SQLite mode.',
    }
  }
  return { ok: true, mode: 'sqlite' }
}
