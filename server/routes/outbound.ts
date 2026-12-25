import { DATA_DIR, db } from '../db.js'
import { redactSecrets } from '../secrets/crypto.js'
import { scheduleSnapshot } from '../snapshot.js'
import { getGlobalEngine } from '../contexts/monitoring/application/monitor-engine.js'
import { OutboundUseCases } from '../contexts/monitoring/application/outbound-use-cases.js'
import { MonitorStore } from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import {
  DataDirSecretEncryptor,
  SqliteOutboundSettingsRepository,
} from '../contexts/monitoring/infrastructure/sqlite-outbound-repository.js'
import { createOutboundRouteFromUseCases } from '../contexts/monitoring/interfaces/http/outbound-route.js'

const useCases = new OutboundUseCases({
  settingsRepo: new SqliteOutboundSettingsRepository(db, DATA_DIR),
  monitorRepo: new MonitorStore(db),
  encryptor: new DataDirSecretEncryptor(DATA_DIR),
  getEngine: getGlobalEngine,
  scheduleSnapshot,
  onRefreshError: (e: any) => {
    console.warn('[outbound] 切换后重探没启动：' + redactSecrets(e?.message || e))
  },
})

export const outboundRoute = createOutboundRouteFromUseCases(useCases)
