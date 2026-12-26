import { t } from '../i18n.js'
import { join } from 'node:path'
import { DATA_DIR } from '../shared/infrastructure/paths.js'

/** 本地附件真身目录。跟着库一起进备份包（见 server/backup/collect.ts），否则换机恢复全是破图 */
export const UPLOAD_DIR = join(DATA_DIR, 'uploads')

/** 正文里没人引用后还留多久（给「删了又想粘回来」留后悔窗口） */
export const ORPHAN_TTL_DAYS = 7

/** 单进程同时允许的流式上传数（避免并发 1 GB 撑爆内存与磁盘 IO） */
export const MAX_CONCURRENT_UPLOADS = 4

/** 单块读取空闲超时（毫秒）：慢但持续传输的大文件不受影响，卡死的连接会及时回收 */
export const UPLOAD_IDLE_TIMEOUT_MS = 120_000

/** 附件总量满了。路由据此回 507，别让用户以为是自己网络坏了 */
export class AttachmentQuotaError extends Error {
  bytes: number
  quota: number
  constructor(bytes: number, quota: number) {
    super(t('附件空间已满'))
    this.name = 'AttachmentQuotaError'
    this.bytes = bytes
    this.quota = quota
  }
}

export class AttachmentTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(t('文件太大，单个上限 {mb} MB', { mb: Math.round(maxBytes / (1024 * 1024)) }))
    this.name = 'AttachmentTooLargeError'
  }
}

export class AttachmentEmptyError extends Error {
  constructor() {
    super(t('空文件'))
    this.name = 'AttachmentEmptyError'
  }
}

export class AttachmentUploadBusyError extends Error {
  constructor(limit: number) {
    super(t('当前上传并发已达上限（{limit}），请稍后重试', { limit }))
    this.name = 'AttachmentUploadBusyError'
  }
}

export class AttachmentIdleTimeoutError extends Error {
  constructor() {
    super(t('上传超时（长时间未收到数据）'))
    this.name = 'AttachmentIdleTimeoutError'
  }
}
