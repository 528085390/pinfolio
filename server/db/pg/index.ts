export {
  DEFAULT_PG_CONNECTION_TIMEOUT_MS,
  DEFAULT_PG_IDLE_TIMEOUT_MS,
  DEFAULT_PG_POOL_MAX,
  DEFAULT_PG_STATEMENT_TIMEOUT_MS,
  describePgConfig,
  hasPgConnectionTarget,
  redactDatabaseUrl,
  resolvePgConfig,
} from './config.js'
export type { PgConfig, PgSslMode } from './config.js'

export { createPgPool } from './pool.js'
export type {
  CreatePgPoolOptions,
  PgClientHandle,
  PgPoolHandle,
  PgPoolStats,
} from './pool.js'

export { isRetryablePgError, MAX_PG_TX_RETRIES, PgUnitOfWork } from './uow.js'

export {
  computeSqlChecksum,
  getPgSchemaStatus,
  loadMigrationFiles,
  migratePg,
  PG_MIGRATION_LOCK_KEY,
  resolveMigrationsDir,
} from './migrator.js'
export type {
  AppliedMigrationRow,
  MigratePgOptions,
  MigratePgResult,
  MigrationFile,
  PgSchemaStatus,
} from './migrator.js'

export {
  ALL_SQLITE_V11_TABLES,
  canonicalizeRow,
  checkEncryptedField,
  compareMigrationDigests,
  extractPgDigest,
  hashCanonicalRows,
  PG_IDENTITY_TABLES,
  TABLE_COLUMN_TYPES,
  TABLE_META,
} from './verify-migration.js'
export type {
  AttachmentConsistencyReport,
  CanonicalColumnType,
  DatabaseDigest,
  ForeignKeyReport,
  MigrationComparisonResult,
  MigrationMismatch,
  SecretDigestReport,
  SqliteV11Table,
  TableDigest,
} from './verify-migration.js'
