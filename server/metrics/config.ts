import { DATA_DIR } from '../db.js'
import type { HostMeta, MetricsConfig } from '../contexts/hosts/domain/hostmeta.js'
import { JsonHostsConfigRepository } from '../contexts/hosts/infrastructure/json-hosts-config-repo.js'

export type { HostMeta, MetricsConfig }

export const defaultHostsConfigRepo = new JsonHostsConfigRepository(DATA_DIR)

export const metricsConfig = () => defaultHostsConfigRepo.getConfig()
export const resetMetricsConfig = () => defaultHostsConfigRepo.resetConfig()
export const saveHosts = (hosts: HostMeta[]) => defaultHostsConfigRepo.saveHosts(hosts)
