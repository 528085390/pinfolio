// 仅用于工作请求元数据。插件单文件沙箱无法导入本模块，字段在双库契约中对照。
export const workStates = ['accepted', 'received', 'queued', 'running', 'waiting_user', 'approval_timeout',
  'delivered', 'completed', 'failed', 'cancelled', 'expired'] as const
export type WorkState = typeof workStates[number]
export type WorkObservation = {
  status: WorkState
  sessionId: string | null
  botId: string
  botName: string
  handle: string
  host: 'local'
  hostLabel: string
  project: string
}
export type WorkTrace = WorkObservation & { firstSeen: Partial<Record<WorkState, string>> }

const unsafe = /pf[al]_[\w-]+|pb_(?:push_|\w{20})|enc:v\d+:|(?:Bearer|Basic)\s+\S+|lease[_-]?proof|(?:password|passwd|secret|token|api[_ -]?key|authorization|凭据|密钥|口令|密码)["']?\s*[:=：]|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+@/i
export function workId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(id) && !unsafe.test(id)
}
export function workLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !unsafe.test(value) &&
    !/[\\/]|[\u0000-\u001f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(value)
}
