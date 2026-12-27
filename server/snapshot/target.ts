import { join, resolve } from 'node:path'

/**
 * 决定 SNAPSHOT.md 写到哪：**纯函数**，入参全给进来（不 import db.js，不读 process.env）。
 *
 * 为什么单独拆一个文件：`write.ts` 一 import 就拉着 db.js 开 SQLite，没法单测；
 * 而「隔离实例不写快照」这条护栏是踩过坑的（2026-10-21 空库把真库的快照盖了），得能锁住。
 *
 * 返回：
 * - 路径字符串 = 写到那里
 * - `null` = 不写快照
 *
 * 优先级：`PINBOARD_SNAPSHOT` 显式指定 > 隔离判定。显式指定时即便数据目录是隔离的也照写
 * （桌面端就是这么用的：数据目录和快照都放到用户目录，替掉项目根那份）。
 */
/**
 * 数据目录是不是隔离实例（不是 `<root>/data` 就算隔离）。
 * 单独导出是为了让 /api/health 能向测试运行器声明「我不是个人库」。
 */
export function isIsolatedDataDir(input: { root: string; dataDir: string }): boolean {
  return normalizeForCompare(input.dataDir) !== normalizeForCompare(join(input.root, 'data'))
}

export function resolveSnapshotTarget(input: {
  /** `process.env.PINBOARD_SNAPSHOT`；空串/纯空白按「没设置」处理（docker-compose 里常见 `VAR=`） */
  snapshotEnv: string | undefined
  /** 项目根（server/db.js 的 ROOT） */
  root: string
  /** 数据目录（server/db.js 的 DATA_DIR） */
  dataDir: string
}): string | null {
  const explicit = input.snapshotEnv?.trim()
  if (explicit) return explicit
  // 数据目录不是 <root>/data 就是隔离实例（邮件 e2e、桌面端那种），不写快照
  if (isIsolatedDataDir(input)) return null
  return join(input.root, 'SNAPSHOT.md')
}

/**
 * 决定一次 API 写操作要不要触发 SNAPSHOT.md 重建（纯函数，C3）。
 * 只认会影响便签 / 资产 / 标签 / 字段（含附件关联改动）的成功写请求；
 * 邮件已读、观测探测、Push 心跳、备份、服务台账、登录退出、主机指标都不再触发全量快照。
 */
const SNAPSHOT_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const SNAPSHOT_PREFIXES = ['/agent/notes', '/notes', '/assets', '/tags', '/fields']

export function shouldScheduleSnapshot(method: string, path: string, status: number): boolean {
  if (status >= 400) return false
  if (!SNAPSHOT_WRITE_METHODS.has(method.toUpperCase())) return false
  const stripped = path.startsWith('/api/') ? path.slice(4) : path === '/api' ? '/' : path
  if (method.toUpperCase() === 'PUT' && /^\/assets\/[^/]+\/reminder\/?$/.test(stripped)) return false
  if (method.toUpperCase() === 'POST' && /^\/incidents\/\d+\/note\/?$/.test(stripped)) return true
  if (method.toUpperCase() === 'POST' && /^\/inbox\/\d+\/convert\/?$/.test(stripped)) return true
  if (stripped === '/seed') return true
  return SNAPSHOT_PREFIXES.some((p) => stripped === p || stripped.startsWith(p + '/'))
}

/**
 * 比较两个目录用：resolve 归一（去掉尾部 /、折叠 . 与 ..），Windows 再折大小写。
 * 只用于判断，不用来拼落盘路径——返回给调用方的还是原样的 join。
 */
function normalizeForCompare(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}
