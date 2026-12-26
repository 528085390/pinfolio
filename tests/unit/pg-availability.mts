// 只有未配置测试环境时跳过。显式设置了错误的路径或连接时，测试仍须失败。
export const PG_BIN_DIR = process.env.PG_BIN_DIR?.trim()
export const localPgOnly = { skip: PG_BIN_DIR ? false : 'requires PG_BIN_DIR (PostgreSQL 17)' }
export const realPg = { skip: PG_BIN_DIR || process.env.TEST_DATABASE_URL?.trim()
  ? false : 'requires PG_BIN_DIR or TEST_DATABASE_URL' }
