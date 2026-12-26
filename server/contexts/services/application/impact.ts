import { serviceImpact, type ImpactQuery, type ImpactReader } from '../domain/impact.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

export class QueryImpact {
  constructor(private ledger: Pick<ServicesLedgerRepository, 'readLedger'>, private cache: ImpactReader) {}

  execute(query: ImpactQuery) {
    const now = Date.now()
    return serviceImpact(query, this.ledger.readLedger(), this.cache.readCache(now), now)
  }
}
