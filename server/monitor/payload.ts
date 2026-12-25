import type { LinkRule } from '../contexts/monitoring/domain/links.js'
import type { QuickLink } from '../contexts/monitoring/domain/quick.js'
import type { MonitorRepository } from '../contexts/monitoring/domain/repositories.js'
import {
  BEAT_MSG_MAX,
  BEAT_WINDOW,
  buildMonitorsPayload as buildMonitorsPayloadCore,
  clipMsg,
  mapBeat,
  toIso,
  toneChar,
  type Group,
  type Monitor,
  type MonitorsPayload,
} from '../contexts/monitoring/application/payload.js'
import { FileMonitorMetadataAdapter } from '../contexts/monitoring/infrastructure/config-files.js'

const defaultMetadata = new FileMonitorMetadataAdapter()

export function buildMonitorsPayload(
  store: MonitorRepository,
  options: {
    base?: string
    slug?: string
    title?: string
    now?: string
    quick?: QuickLink[]
    links?: LinkRule[]
  } = {},
): MonitorsPayload {
  return buildMonitorsPayloadCore(store, { metadata: defaultMetadata, ...options })
}

export { BEAT_MSG_MAX, BEAT_WINDOW, clipMsg, mapBeat, toIso, toneChar }
export type { Group, Monitor, MonitorsPayload }
