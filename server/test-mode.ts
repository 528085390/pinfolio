// 测试隔离模式：由 tests/run.mjs 给私有实例设 PINBOARD_TEST_MODE=1。
// 只关掉后台定时器、历史导入与快照写入，HTTP API 行为不变（纯函数，单测可直接打这里）。

export function isTestMode(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.PINBOARD_TEST_MODE ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes'
}
