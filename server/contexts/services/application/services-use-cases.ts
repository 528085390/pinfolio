import { t } from '../../../i18n.js'
import { ValidationError } from '../../../shared/domain/errors.js'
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
import type { ServicesImportResult, ServicesPayload, ServicesSaveOptions } from '../domain/model.js'
import type { ServicesLedgerRepository } from '../domain/repositories.js'

/** 服务台账上下文用例服务（零 Hono / FS / PG 依赖）。 */
export class ServicesUseCases {
  constructor(private readonly repo: ServicesLedgerRepository) {}

  async getLedger(): Promise<ServicesPayload> {
    return this.repo.load()
  }

  async addServer(input: unknown, monitorNames?: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(addServer(current, input), monitorNames, opts)
  }

  async patchServer(id: string, patch: unknown, monitorNames?: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(patchServer(current, id, patch), monitorNames, opts)
  }

  async removeServer(id: string, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(removeServer(current, id), undefined, opts)
  }

  async addService(input: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(addService(current, input), undefined, opts)
  }

  async patchService(id: string, patch: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(patchService(current, id, patch), undefined, opts)
  }

  async removeService(id: string, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(removeService(current, id), undefined, opts)
  }

  async addDeploy(input: unknown, monitorNames?: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(addDeploy(current, input), monitorNames, opts)
  }

  async patchDeploy(key: string, patch: unknown, monitorNames?: unknown, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(patchDeploy(current, key, patch), monitorNames, opts)
  }

  async removeDeploy(key: string, opts?: ServicesSaveOptions): Promise<ServicesPayload> {
    const current = await this.repo.load()
    return this.apply(removeDeploy(current, key), undefined, opts)
  }

  async exportLedgerJson(): Promise<string> {
    if (this.repo.exportLedgerJson) return this.repo.exportLedgerJson()
    const payload = await this.repo.load()
    return JSON.stringify(
      {
        servers: payload.servers,
        services: payload.services,
        deploys: payload.deploys,
        monitors: payload.monitors,
      },
      null,
      2,
    ) + '\n'
  }

  async importLedgerJson(rawJson: string, opts?: ServicesSaveOptions): Promise<ServicesImportResult> {
    if (!this.repo.importLedgerJson) {
      throw new ValidationError(t('当前仓储不支持 JSON 导入'), { code: 'invalid', includeCode: true })
    }
    return this.repo.importLedgerJson(rawJson, opts)
  }

  private async apply(
    result: EditResult,
    monitorNames?: unknown,
    opts?: ServicesSaveOptions,
  ): Promise<ServicesPayload> {
    if (!result.ok) {
      throw toServicesDomainError(result.code, result.error)
    }
    const data = monitorNames === undefined ? result.data : mergeMonitorNames(result.data, monitorNames)
    return this.repo.save(data, opts)
  }
}
