import { db } from '../db.js'
import type { StoredSample } from '../contexts/hosts/domain/repositories.js'
import { SqliteHostSamplesRepository } from '../contexts/hosts/infrastructure/sqlite-host-samples-repo.js'

export type { StoredSample }

export const defaultHostSamplesRepo = new SqliteHostSamplesRepository(db)

export const saveSample = (host: string, ts: number, data: any) => defaultHostSamplesRepo.saveSample(host, ts, data)
export const latestSamples = () => defaultHostSamplesRepo.latestSamples()
export const seriesSince = (host: string, sinceTs: number) => defaultHostSamplesRepo.seriesSince(host, sinceTs)
export const pruneOld = (days = 30) => defaultHostSamplesRepo.pruneOld(days)
export const deleteSamples = (host: string) => defaultHostSamplesRepo.deleteSamples(host)
export const sampleCount = () => defaultHostSamplesRepo.sampleCount()
