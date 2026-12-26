import { serviceImpact, type ImpactQuery, type ImpactReader } from '../domain/impact.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

export class QueryImpact {
  constructor(
    private ledger: Pick<ServicesLedgerRepository, 'readLedger'>,
    private cache: ImpactReader,
  ) {}

  async execute(query: ImpactQuery) {
    const now = Date.now()
    const [ledger, cache] = await Promise.all([
      this.ledger.readLedger(),
      this.cache.readCache(now),
    ])
    return serviceImpact(query, ledger, cache, now)
  }
}
