import { t } from '../../../i18n.js'
import { NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import type { IncidentDetail, IncidentPage } from '../../../../shared/incidents.js'
import type { IncidentRepository } from '../domain/incident.js'

function invalid() {
  return new ValidationError(t('故障记录参数不合法'), { code: 'invalid_incident', includeCode: true })
}

function positive(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid()
  return Number(value)
}

function missing() {
  return new NotFoundError(t('故障记录不存在'), { includeCode: true })
}

export function unsafeDraft() {
  return new ValidationError(t('请删除原始消息、网址、密钥和令牌，仅保留复盘摘要。'),
    { code: 'unsafe_draft', includeCode: true })
}

// 只接受纯文本摘要，不接受携带监控配置或原始消息的对象。
export function reviewContent(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  if (Object.keys(input).some(key => key !== 'content')) throw unsafeDraft()
  const value = (input as Record<string, unknown>).content
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) {
    throw new ValidationError(t('复盘正文须为 1 至 4000 个字符'), { includeCode: true })
  }
  const text = value.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]|\/\/|www\.|(?:https?|ftp|file|data|javascript)\s*:|%[0-9a-f]{2}|\/api\/|[\\<>]/i.test(text)
    || /(?:raw[\s_-]*)?(?:message|msg)\s*["']?\s*[:=]|原始消息|原始报文|密钥|令牌|口令|密码/i.test(text)
    || /authorization|bearer\b|cookie|password|passwd|passphrase|secret|token|(?:api|private|access)[\s_-]*key|(?:key|pwd)\s*[:=]|pb_push_|sk-|gh[pousr]_|AKIA|[a-z0-9_+/=-]{28}/i.test(text)) {
    throw unsafeDraft()
  }
  return value.trim()
}

export class Incidents {
  constructor(private repo: IncidentRepository) {}

  async list(query: Record<string, string>): Promise<IncidentPage> {
    const state = query.state ?? 'all'
    if (!['open', 'closed', 'all'].includes(state)) throw invalid()
    const limit = positive(query.limit ?? '30')
    if (limit > 100) throw invalid()
    const items = await this.repo.list({
      state: state as 'all' | 'open' | 'closed', limit: limit + 1,
      cursor: query.cursor === undefined ? undefined : positive(query.cursor),
      monitorId: query.monitorId === undefined ? undefined : positive(query.monitorId),
    })
    const more = items.length > limit
    if (more) items.pop()
    return { items, nextCursor: more ? items.at(-1)!.id : null }
  }

  async detail(raw: string): Promise<IncidentDetail> {
    const row = await this.repo.detail(positive(raw))
    if (!row) throw missing()
    const { content, ...item } = row
    const timeline: IncidentDetail['timeline'] = [{ event: 'opened', at: item.openedAt }]
    if (item.occurrences > 1) timeline.push({ event: 'last', at: item.lastAt })
    if (item.endReason && item.endedAt) timeline.push({ event: item.endReason, at: item.endedAt })
    return { ...item, timeline, note: item.noteId ? { id: item.noteId, content: content ?? '' } : null }
  }

  async confirm(raw: string, body: unknown) {
    const id = positive(raw)
    const noteId = await this.repo.confirm(id, reviewContent(body))
    if (!noteId) throw missing()
    return { noteId }
  }
}
