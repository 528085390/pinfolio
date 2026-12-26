import type { SearchResponse } from '../../../../shared/search.js'
import { cursorFor, parseSearch, type SearchIndex } from '../domain/query.js'

export class Search {
  constructor(private index: SearchIndex) {}

  async query(input: unknown): Promise<SearchResponse | undefined> {
    const request = parseSearch(input)
    if (!request) return
    const { term, scopes, limit, after } = request
    const groups = await Promise.all(scopes.map(async scope => {
      const rows = term ? await this.index.find(scope, term, limit + 1, after) : []
      const items = rows.slice(0, limit)
      const nextCursor = rows.length > limit ? cursorFor(term, items[limit - 1]) : null
      return { scope, items, nextCursor }
    }))
    return { groups }
  }
}
