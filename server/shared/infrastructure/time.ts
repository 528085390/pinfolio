/**
 * 纯时间工具（零 SQLite / 文件系统副作用）。
 */
export const nowIso = (): string => new Date().toISOString()
