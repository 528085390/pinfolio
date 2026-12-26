import type { Incident, IncidentEnd, IncidentFilter, IncidentKind } from '../../../../shared/incidents.js'
import type { MaybePromise } from './repositories.js'
export type WatchChange = 'reported' | 'paused' | 'deleted' | 'reconfigured'

export type IncidentEvent =
  | { kind: IncidentKind; at: string; end?: undefined }
  | { kind?: IncidentKind; at: string; end: IncidentEnd }

// 只取序号、状态和时间。故障历史不复制消息、目标地址或凭据。
export interface IncidentBeat { id: number | string; status: number; time: string | Date }

export function* incidentEvents(active: boolean, beats: readonly IncidentBeat[], missing: string | Date | null,
  change?: WatchChange): Generator<IncidentEvent> {
  if (active) {
    for (const beat of beats) {
      const at = beat.time instanceof Date ? beat.time.toISOString() : beat.time
      if (beat.status === 0) yield { kind: 'down', at }
      if (beat.status === 1) yield { kind: 'down', at, end: 'recovered' }
      if (beat.status === 3) yield { at, end: 'maintenance' }
    }
    if (missing) yield { kind: 'missing', at: missing instanceof Date ? missing.toISOString() : missing }
  }
  if (change) {
    const kind = change === 'reported' || change === 'reconfigured' ? 'missing' : undefined
    yield { kind, at: new Date().toISOString(), end: change }
  }
}

export interface IncidentQuery {
  state: IncidentFilter
  monitorId?: number
  cursor?: number
  limit: number
}

export interface IncidentRepository {
  list(query: IncidentQuery): MaybePromise<Incident[]>
  detail(id: number): MaybePromise<(Incident & { content: string | null }) | null>
  confirm(id: number, content: string): MaybePromise<number | null>
}
