import type { SearchItem, SearchResponse } from '../../../../shared/search.js'
import { cursorFor, parseSearch, type SearchIndex } from '../domain/query.js'

export class Search {
  constructor(private index: SearchIndex) {}

  async query(input: unknown): Promise<SearchResponse | undefined> {
    const request = parseSearch(input)
    if (!request) return
    const { term, scopes, limit, after, exact, exactScope } = request
    const groups = await Promise.all(scopes.map(async scope => {
      const rows: SearchItem[] = []
      const match = scope === 'mail' || (exactScope && scope !== exactScope) ? undefined : exact
      // 精确项不在字面匹配段内。游标落在精确项时，文字段仍从头开始。
      const afterExact = match && after && after.kind !== 'mail' && String(after.id) === String(match.id)
      // 观测组可能有两个同号对象，limit=1 时分两页返回。
      const nextIncident = afterExact && after.kind === 'monitor' && !exactScope
      if (match && (!after || nextIncident)) {
        const filter = nextIncident ? { id: match.id, kind: 'incident' as const } : match
        const hits = await this.index.find(scope, filter, limit + 1)
        for (const hit of hits) rows.push({ ...hit, exactId: true })
      }
      if (term && !exactScope && rows.length <= limit) {
        const filter = { term, excludeId: match?.id }
        rows.push(...await this.index.find(scope, filter, limit + 1 - rows.length, afterExact ? undefined : after))
      }
      const items = rows.slice(0, limit)
      const nextCursor = rows.length > limit ? cursorFor(term, items[limit - 1]) : null
      return { scope, items, nextCursor }
    }))
    return { groups }
  }
}
