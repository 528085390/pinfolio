// 测试隔离的纯逻辑：私有实例的环境变量与外部实例准入校验。
// 单独拆成无副作用模块，单测可直接打这里（tests/unit/test-isolation.test.mts）。

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])

/** 只许打本机回环上的实例——绝不连外部主机（个人服务器 / 公网域名） */
export function isLoopbackBase(base) {
  try {
    const u = new URL(String(base))
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * 外部实例（E2E_BASE）准入：必须自带测试身份且可识别为隔离实例。
 * 任何一条不满足就抛错，runner 绝不回退到本地 data/ 去铸 token。
 */
export function assertExternalInstance({ base, health, token }) {
  if (!isLoopbackBase(base)) {
    throw new Error('E2E_BASE 只允许本机回环地址（127.0.0.1 / localhost / [::1]），拒绝连接外部主机：' + base)
  }
  if (!health || health.ok !== true) {
    throw new Error('E2E_BASE 的 /api/health 没有返回 ok:true，拒绝继续：' + base)
  }
  if (health.isolated !== true && health.testMode !== true) {
    throw new Error(
      'E2E_BASE 指向的实例没有声明隔离（/api/health 需 isolated:true 或 testMode:true）；' +
      '禁止对个人库跑测试。请用 PINBOARD_DATA 指向独立目录启动实例：' + base,
    )
  }
  if (!token) {
    throw new Error(
      'E2E_BASE 外部实例必须自带 PINBOARD_TOKEN（测试身份）；runner 禁止回退到本地库铸 token。',
    )
  }
}

/** 私有实例的环境覆盖：显式关掉后台任务、历史导入、外部存储与快照写入 */
export function isolatedEnv({ dataDir, port, password }) {
  return {
    PINBOARD_DATA: dataDir,
    PINBOARD_TEST_MODE: '1',
    PINBOARD_SNAPSHOT: '',
    PORT: String(port),
    HOST: '127.0.0.1',
    PINBOARD_PASSWORD: password,
    PINBOARD_TOKEN: '',
    TRUST_PROXY: '',
    E2E_BASE: '',
    MAIL_E2E_BASE: '',
    MAIL_SYNC: '0',
    BACKUP: '0',
    KUMA_DIR: '',
    KUMA_DB_PATH: '',
    S3_DRIVER: 'local',
    S3_ENDPOINT: '',
    S3_REGION: '',
    S3_BUCKET: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
    ATTACHMENTS_QUOTA_BYTES: '',
  }
}
