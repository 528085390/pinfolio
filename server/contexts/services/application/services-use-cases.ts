import {
  addDeploy,
  addServer,
  addService,
  mergeMonitorNames,
  patchDeploy,
  patchServer,
  patchService,
  removeDeploy,
  removeServer,
  removeService,
  toServicesDomainError,
  type EditResult,
} from '../domain/invariants.js'
import type { ServicesPayload } from '../domain/model.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

/** 服务台账上下文用例服务（零 Hono / FS 依赖）。 */
export class ServicesUseCases {
  constructor(private readonly repo: ServicesLedgerRepository) {}

  getLedger(): ServicesPayload {
    return this.repo.load()
  }

  addServer(input: unknown, monitorNames?: unknown): ServicesPayload {
    return this.apply(addServer(this.repo.load(), input), monitorNames)
  }

  patchServer(id: string, patch: unknown, monitorNames?: unknown): ServicesPayload {
    return this.apply(patchServer(this.repo.load(), id, patch), monitorNames)
  }

  removeServer(id: string): ServicesPayload {
    return this.apply(removeServer(this.repo.load(), id))
  }

  addService(input: unknown): ServicesPayload {
    return this.apply(addService(this.repo.load(), input))
  }

  patchService(id: string, patch: unknown): ServicesPayload {
    return this.apply(patchService(this.repo.load(), id, patch))
  }

  removeService(id: string): ServicesPayload {
    return this.apply(removeService(this.repo.load(), id))
  }

  addDeploy(input: unknown, monitorNames?: unknown): ServicesPayload {
    return this.apply(addDeploy(this.repo.load(), input), monitorNames)
  }

  patchDeploy(key: string, patch: unknown, monitorNames?: unknown): ServicesPayload {
    return this.apply(patchDeploy(this.repo.load(), key, patch), monitorNames)
  }

  removeDeploy(key: string): ServicesPayload {
    return this.apply(removeDeploy(this.repo.load(), key))
  }

  private apply(result: EditResult, monitorNames?: unknown): ServicesPayload {
    if (!result.ok) {
      throw toServicesDomainError(result.code, result.error)
    }
    const data = monitorNames === undefined ? result.data : mergeMonitorNames(result.data, monitorNames)
    return this.repo.save(data)
  }
}
