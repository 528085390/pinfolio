import { reviewContent } from '../domain/review-draft.js'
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

export class Incidents {
  constructor(private repo: IncidentRepository) {}

  async list(query: Record<string, string>): Promise<IncidentPage> {
    const state = query.state ?? 'all'
    if (state !== 'open' && state !== 'closed' && state !== 'all') throw invalid()
    const limit = positive(query.limit ?? '30')
    if (limit > 100) throw invalid()
    const items = await this.repo.list({
      state, limit: limit + 1,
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
