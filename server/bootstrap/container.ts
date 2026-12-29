import { Search } from '../contexts/search/application/search.js'
import { SqlSearchIndex } from '../contexts/search/infrastructure/sql-index.js'
import { createSearchRoute } from '../contexts/search/interfaces/http/search-route.js'
import { SavedViewsService } from '../contexts/saved-views/application/saved-views.js'
import { sqliteSavedViews } from '../contexts/saved-views/infrastructure/saved-views-store.js'
import { sqliteViewQueryPort } from '../contexts/saved-views/infrastructure/view-query-port.js'
import { createDashboardLayoutRoute, createSavedViewsRoute } from '../contexts/saved-views/interfaces/http/saved-views-route.js'
import { isTestMode } from '../test-mode.js'
import { Notifications } from '../contexts/monitoring/application/notifications.js'
import { SqlNotifications } from '../contexts/monitoring/infrastructure/notification-store.js'
import { NotificationTransport } from '../contexts/monitoring/infrastructure/notification-transport.js'
import { createNotificationsRoute } from '../contexts/monitoring/interfaces/http/notifications-route.js'
import { attachmentsRoute } from '../routes/attachments.js'
import { loadKey } from '../secrets/key.js'
import { Incidents } from '../contexts/monitoring/application/incidents.js'
import { createIncidentsRoute } from '../contexts/monitoring/interfaces/http/incidents-route.js'
import { SqliteIncidents } from '../contexts/monitoring/infrastructure/sqlite-incidents.js'
import { pushWatchJob } from '../contexts/monitoring/application/push-watch-job.js'
import { Scheduler } from '../shared/infrastructure/scheduler.js'
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { demoInfo } from '../demo.js'
import { redactLogText } from '../secrets/crypto.js'
import { scheduleSnapshot } from '../snapshot.js'

// 1. Identity
import { AgentAccess } from '../contexts/identity/application/agent-access.js'
import { sqliteAgentStore } from '../contexts/identity/infrastructure/agent-store.js'
import { Tasks } from '../contexts/tasks/application/tasks.js'
import { createTaskRoute } from '../contexts/tasks/interfaces/http/task-route.js'
import { sqliteTasks } from '../contexts/tasks/infrastructure/task-store.js'
import { Queue } from '../contexts/queue/application/queue.js'
import { createQueueRoute } from '../contexts/queue/interfaces/http/queue-route.js'
import { sqliteQueue } from '../contexts/queue/infrastructure/queue-store.js'
import { Relations } from '../contexts/relations/application/relations.js'
import { createRelationRoute } from '../contexts/relations/interfaces/http/relation-route.js'
import { workflow, deployments } from '../contexts/relations/infrastructure/sources.js'
import { sqliteRelations } from '../contexts/relations/infrastructure/relation-store.js'
import { Projects } from '../contexts/projects/application/projects.js'
import { sqliteProjects } from '../contexts/projects/infrastructure/project-store.js'
import { createProjectRoute } from '../contexts/projects/interfaces/http/project-route.js'
import { Collab } from '../contexts/collab/application/collab.js'
import { sqliteCollab } from '../contexts/collab/infrastructure/collab-store.js'
import { createCollabRoute } from '../contexts/collab/interfaces/http/collab-route.js'
import { Events } from '../contexts/events/application/events.js'
import { Automation } from '../contexts/events/application/automation.js'
import { automationStore } from '../contexts/events/infrastructure/automation-store.js'
import { createAutomationRoute } from '../contexts/events/interfaces/http/automation-route.js'
import { sqliteRunner, sqliteEvents } from '../contexts/events/infrastructure/event-store.js'
import { sqliteEventWebhooks } from '../contexts/events/infrastructure/webhook-store.js'
import { createEventRoute } from '../contexts/events/interfaces/http/event-route.js'
import { Inbox } from '../contexts/inbox/application/inbox.js'
import { InboxEnrichmentService } from '../contexts/inbox/application/enrichment.js'
import { MAX_PDF_SCAN_BYTES } from '../contexts/inbox/domain/enrichment.js'
import { sqliteInbox } from '../contexts/inbox/infrastructure/inbox-store.js'
import { createSafeUrlExtractor, defaultExtractAttachment, sqliteEnrichmentStore } from '../contexts/inbox/infrastructure/enrichment-store.js'
import { createInboxRoute } from '../contexts/inbox/interfaces/http/inbox-route.js'
import { findAttachment, openAttachment } from '../attachments/store.js'
import { receiptHash, hashToken, newSessionToken } from '../contexts/identity/domain/tokens.js'
import { createAgentRoute, ownerHandler } from '../contexts/identity/interfaces/http/agent-route.js'
import { normalizeCreateNoteInput } from '../contexts/notes/domain/note.js'
import { withTransaction } from '../db.js'
import { IdentityUseCases } from '../contexts/identity/application/identity-use-cases.js'
import { SqliteIdentityRepository } from '../contexts/identity/infrastructure/sqlite-identity-repository.js'
import { createAuthMiddleware } from '../contexts/identity/interfaces/http/auth-middleware.js'
import { createAuthRoute } from '../contexts/identity/interfaces/http/auth-route.js'

// 2. Services
import { QueryImpact } from '../contexts/services/application/impact.js'
import { ServicesUseCases } from '../contexts/services/application/services-use-cases.js'
import { JsonServicesRepository } from '../contexts/services/infrastructure/json-services-repository.js'
import { createServicesRoute } from '../contexts/services/interfaces/http/services-route.js'

// 3. Notes
import { NotesUseCases } from '../contexts/notes/application/notes-use-cases.js'
import { SqliteNotesRepository } from '../contexts/notes/infrastructure/sqlite-notes-repository.js'
import { createNotesRoute } from '../contexts/notes/interfaces/http/notes-route.js'

// 4. Assets
import { createHash } from 'node:crypto'
import { readAssetLinks } from '../contexts/assets/infrastructure/asset-links.js'
import { Renewals } from '../contexts/assets/application/renewals.js'
import { SqliteRenewals } from '../contexts/assets/infrastructure/sqlite-renewals.js'
import { createRenewalsRoute } from '../contexts/assets/interfaces/http/renewals-route.js'
import {
  AssetsUseCases,
  FieldsUseCases,
  TagsUseCases,
} from '../contexts/assets/application/assets-use-cases.js'
import {
  SqliteAssetsRepository,
  SqliteFieldsRepository,
  SqliteTagsRepository,
} from '../contexts/assets/infrastructure/sqlite-assets-repository.js'
import { createAssetsRoute } from '../contexts/assets/interfaces/http/assets-route.js'
import { createFieldsRoute } from '../contexts/assets/interfaces/http/fields-route.js'
import { createTagsRoute } from '../contexts/assets/interfaces/http/tags-route.js'

// 5. Monitoring
import { MonitorEngine, getGlobalEngine } from '../contexts/monitoring/application/monitor-engine.js'
import { MonitorsUseCases } from '../contexts/monitoring/application/monitoring-use-cases.js'
import { OutboundUseCases } from '../contexts/monitoring/application/outbound-use-cases.js'
import { FileMonitorMetadataAdapter } from '../contexts/monitoring/infrastructure/config-files.js'
import { SqliteMonitorBackupAdapter } from '../contexts/monitoring/infrastructure/monitor-backup.js'
import { DefaultMonitorProbeAdapter } from '../contexts/monitoring/infrastructure/probes/index.js'
import {
  MonitorStore,
  initMonitorTables,
} from '../contexts/monitoring/infrastructure/sqlite-monitor-repository.js'
import {
  DataDirSecretEncryptor,
  SqliteOutboundSettingsRepository,
} from '../contexts/monitoring/infrastructure/sqlite-outbound-repository.js'
import { createMonitorsRouteFromUseCases } from '../contexts/monitoring/interfaces/http/monitors-route.js'
import { createOutboundRouteFromUseCases } from '../contexts/monitoring/interfaces/http/outbound-route.js'
import { createPushRouteFromUseCases } from '../contexts/monitoring/interfaces/http/push-route.js'

// 6. Mail
import { MailSyncService } from '../contexts/mail/application/mail-sync-service.js'
import { MailUseCases } from '../contexts/mail/application/mail-use-cases.js'
import { ReadOnlyImapClientAdapter } from '../contexts/mail/infrastructure/imap-client.js'
import { SqliteMailAccountRepository } from '../contexts/mail/infrastructure/mail-account-repo.js'
import { createMailSyncScheduler } from '../contexts/mail/infrastructure/mail-sync-scheduler.js'
import { MemoryMailCacheAdapter } from '../contexts/mail/infrastructure/memory-mail-cache.js'
import { SqliteMailMessageRepository } from '../contexts/mail/infrastructure/sqlite-mail-repo.js'
import { createMailRouteFromUseCases } from '../contexts/mail/interfaces/http/mail-route.js'

// 7. Hosts
import { HostsUseCases, STALE_SEC } from '../contexts/hosts/application/hosts-use-cases.js'
import { HostMetricsCollectorAdapter } from '../contexts/hosts/infrastructure/host-metrics-collector.js'
import { HostMonitorBridgeAdapter } from '../contexts/hosts/infrastructure/host-monitor-bridge.js'
import { JsonHostsConfigRepository } from '../contexts/hosts/infrastructure/json-hosts-config-repo.js'
import { JsonServiceRulesRepository } from '../contexts/hosts/infrastructure/json-service-rules-repo.js'
import { SqliteHostSamplesRepository } from '../contexts/hosts/infrastructure/sqlite-host-samples-repo.js'
import { createHostsRouteFromUseCases } from '../contexts/hosts/interfaces/http/hosts-route.js'

// 8. Backup
import { BackupUseCases } from '../contexts/backup/application/backup-use-cases.js'
import { LocalBackupStorageAdapter } from '../contexts/backup/infrastructure/local-storage.js'
import { RemoteBackupStorageAdapter } from '../contexts/backup/infrastructure/remote-storage.js'
import { SqliteBackupStateRepository } from '../contexts/backup/infrastructure/sqlite-backup-state-repo.js'
import { createBackupRouteFromUseCases } from '../contexts/backup/interfaces/http/backup-route.js'

export interface ContainerOptions {
  db: DatabaseSync
  dataDir: string
}

/**
 * 统一组合根（Composition Root）：
 * 集中组装全部 10 个限界上下文的 infrastructure 适配器与 application 用例，
 * 并以纯依赖注入方式创建各自 interfaces/http/ 路由与中间件。
 */
export function createContainer({ db, dataDir }: ContainerOptions) {
  // 1. Identity
  const identityRepo = new SqliteIdentityRepository(db)
  const identityUseCases = new IdentityUseCases({ repo: identityRepo, getDemoInfo: demoInfo })
  const authMiddleware = createAuthMiddleware(identityUseCases)
  const authRoute = createAuthRoute(identityUseCases)

  // 2. Services
  const invalidateRelations = (): Promise<void> => relationStore.invalidate()
  const servicesRepo = new JsonServicesRepository(undefined, invalidateRelations)
  const servicesUseCases = new ServicesUseCases(servicesRepo)

  // 3. Notes
  const notesRepo = new SqliteNotesRepository()
  const agentStore = sqliteAgentStore((sql, args) => db.prepare(sql).all(...args),
    withTransaction, w => w.resourceId
      ? notesRepo.updateSync(w.resourceId, { content: w.content, version: w.version })
      : notesRepo.createSync(normalizeCreateNoteInput({ content: w.content })),
    () => servicesRepo.loadSync().services)
  const inboxStore = sqliteInbox((sql, args) => db.prepare(sql).all(...args), withTransaction,
    content => notesRepo.createSync(normalizeCreateNoteInput({ content }), false).id)
  const inbox = new Inbox(inboxStore, receiptHash, () => loadKey(dataDir).toString('hex'))
  const enrichmentStore = sqliteEnrichmentStore((sql, args) => db.prepare(sql).all(...args), withTransaction)
  const inboxEnrichment = new InboxEnrichmentService({
    store: enrichmentStore,
    hash: receiptHash,
    ownerKey: () => loadKey(dataDir).toString('hex'),
    readAttachmentBytes: async (attachmentId) => {
      const row = findAttachment(attachmentId)
      if (!row || row.kind === 'image' || row.bytes > MAX_PDF_SCAN_BYTES) return null
      const blob = await openAttachment(row)
      if (!blob?.body || blob.status !== 200) return null
      const reader = blob.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          total += part.value.byteLength
          if (total > MAX_PDF_SCAN_BYTES) { void reader.cancel().catch(() => {}); break }
          chunks.push(part.value)
        }
      } finally { try { reader.releaseLock() } catch {} }
      return Buffer.concat(chunks)
    },
    extractAttachment: defaultExtractAttachment,
    urlExtractor: createSafeUrlExtractor(),
    urlExtractEnabled: () => process.env.INBOX_URL_EXTRACT === '1',
  })
  void inboxEnrichment.recoverOnStart().catch(err => {
    console.warn('[inbox] enrichment recovery failed: ' + redactLogText((err as Error)?.message || String(err)))
  })
  const tasks = new Tasks(sqliteTasks((sql, args) => db.prepare(sql).all(...args), withTransaction), receiptHash, () => loadKey(dataDir).toString('hex'))
  const taskRoute = createTaskRoute(tasks, ownerHandler(identityUseCases, demoInfo))
  const inboxRoute = createInboxRoute(inbox, ownerHandler(identityUseCases, demoInfo), inboxEnrichment, attachmentsRoute)
  const hostsConfigRepo = new JsonHostsConfigRepository(dataDir, invalidateRelations)
  const projects = new Projects(sqliteProjects((sql, args) => db.prepare(sql).all(...(args as Array<string | number | null>)), withTransaction, {
    services: () => servicesRepo.loadSync().services.map(s => ({ id: s.id, name: s.name })),
    hosts: () => hostsConfigRepo.getConfig().hosts.map(h => ({ id: h.id, name: h.label })),
  }, input => notesRepo.createSync(normalizeCreateNoteInput(input))),
    (kind, value) => receiptHash(loadKey(dataDir).toString('hex'), kind, value))
  const projectRoute = createProjectRoute(projects, ownerHandler(identityUseCases, demoInfo))
  const collab = new Collab(sqliteCollab((sql, args) => db.prepare(sql).all(...(args as Array<string | number | null>)), withTransaction))
  const collabRoute = createCollabRoute(collab, ownerHandler(identityUseCases, demoInfo))
  const events = new Events(
    sqliteEvents((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)), withTransaction),
    receiptHash,
    () => loadKey(dataDir).toString('hex'),
    sqliteEventWebhooks(
      (sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)),
      withTransaction,
      { getKey: () => loadKey(dataDir) },
    ),
  )
  const automationWorkerEnabled = process.env.AUTOMATION_WORKER !== '0'
  const automation = new Automation(
    automationStore(sqliteRunner((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)), withTransaction), false),
    (kind, value) => receiptHash(loadKey(dataDir).toString('hex'), kind, value),
    { workerEnabled: automationWorkerEnabled },
  )
  const automationRoute = createAutomationRoute(automation, ownerHandler(identityUseCases, demoInfo))
  const eventRoute = createEventRoute(events, ownerHandler(identityUseCases, demoInfo))
  const queue = new Queue({
    store: sqliteQueue((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)), withTransaction),
    hashKey: receiptHash,
    hashProof: hashToken,
    generateProof: () => 'pfl_' + newSessionToken(),
    onEvent: (ev) => events.publish({
      type: ev.type,
      source: 'task',
      sourceKey: `queue:${ev.type}:${ev.attemptId}:${ev.fencingEpoch}`,
      resourceKind: 'task',
      resourceId: String(ev.taskId),
      occurredAt: ev.occurredAt,
      severity: ev.severity,
      summary: ev.summary,
      payload: ev.payload,
    }),
    onWarn: (msg) => console.warn(redactLogText(msg)),
  })
  const queueRoute = createQueueRoute(queue, ownerHandler(identityUseCases, demoInfo))
  const relationStore = sqliteRelations((sql, args) => db.prepare(sql).all(...args), withTransaction,
    [workflow, deployments], { ledger: () => servicesRepo.loadSync(), hosts: () => hostsConfigRepo.getConfig().hosts })
  const relations = new Relations(relationStore, receiptHash, () => loadKey(dataDir).toString('hex'))
  const relationRoute = createRelationRoute(relations, ownerHandler(identityUseCases, demoInfo))
  const savedViewsNow = () => {
    if (isTestMode() && process.env.PINFOLIO_TEST_CLOCK) {
      const ms = Date.parse(process.env.PINFOLIO_TEST_CLOCK)
      if (Number.isFinite(ms)) return new Date(ms)
    }
    return new Date()
  }
  const savedViewsService = new SavedViewsService(
    sqliteSavedViews((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v)), withTransaction),
    sqliteViewQueryPort((sql, args) => db.prepare(sql).all(...args.map(v => typeof v === 'boolean' ? Number(v) : v))),
    { now: savedViewsNow, timeZone: process.env.PINFOLIO_TIMEZONE },
  )
  const owner = ownerHandler(identityUseCases, demoInfo)
  const viewsRoute = createSavedViewsRoute(savedViewsService, owner)
  const dashboardRoute = createDashboardLayoutRoute(savedViewsService, owner)
  const agents = createAgentRoute(new AgentAccess(agentStore, inbox, tasks, projects, collab, events, relations, queue), identityUseCases, demoInfo, attachmentsRoute)
  const notesUseCases = new NotesUseCases(notesRepo)
  const notesRoute = createNotesRoute(notesUseCases)

  // 4. Assets (assets + tags + fields)
  const renewalsRoute = createRenewalsRoute(new Renewals(
    new SqliteRenewals(),
    async (assetId, content) => (await notesUseCases.createNote({ assetId, content })).id,
    value => createHash('sha256').update(value).digest('hex'),
  ))
  const assetsUseCases = new AssetsUseCases(new SqliteAssetsRepository())
  const tagsUseCases = new TagsUseCases(new SqliteTagsRepository())
  const fieldsUseCases = new FieldsUseCases(new SqliteFieldsRepository())
  const assetsRoute = createAssetsRoute(assetsUseCases)
  const tagsRoute = createTagsRoute(tagsUseCases)
  const fieldsRoute = createFieldsRoute(fieldsUseCases)

  // 5. Monitoring (monitors + push + outbound)
  initMonitorTables(db)
  const monitorStore = new MonitorStore(db)
  const outboundSettingsRepo = new SqliteOutboundSettingsRepository(db, dataDir)
  const secretEncryptor = new DataDirSecretEncryptor(dataDir)
  const monitorMetadata = new FileMonitorMetadataAdapter()
  const monitorBackup = new SqliteMonitorBackupAdapter(db, dataDir)
  const monitorProbe = new DefaultMonitorProbeAdapter()
  const monitorEngine = new MonitorEngine({
    store: monitorStore,
    probe: monitorProbe,
    onBeat: id => monitorStore.projectBeat(id),
    getGlobalOutbound: () => outboundSettingsRepo.getGlobalOutbound(),
  })
  const monitorsUseCases = new MonitorsUseCases({
    store: monitorStore,
    engine: monitorEngine,
    metadata: monitorMetadata,
    backup: monitorBackup,
    outbound: outboundSettingsRepo,
  })
  const outboundUseCases = new OutboundUseCases({
    settingsRepo: outboundSettingsRepo,
    monitorRepo: monitorStore,
    encryptor: secretEncryptor,
    getEngine: getGlobalEngine,
    scheduleSnapshot,
    onRefreshError: (e: any) => {
      console.warn('[outbound] 切换后重探没启动：' + redactLogText(e?.message || e))
    },
  })
  const scheduler = new Scheduler()
  const notifications = new Notifications(
    new SqlNotifications(async (sql, args) => db.prepare(sql).all(...args)),
    new NotificationTransport(() => loadKey(dataDir)),
  )
  const notificationsRoute = createNotificationsRoute(notifications)
  scheduler.register(notifications.job())
  scheduler.register(pushWatchJob(monitorStore, () => monitorStore.reconcileIncidents()))
  if (process.env.TASK_OVERDUE_SCAN !== '0') {
    scheduler.register({
      name: 'tasks_overdue_scan',
      intervalMs: 60_000,
      run: async () => {
        try {
          await events.scanOverdueTasks()
        } catch (err) {
          console.warn('[events] overdue scan failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  if (process.env.ASSET_EXPIRY_SCAN !== '0') {
    scheduler.register({
      name: 'assets_expiry_scan',
      intervalMs: 5 * 60_000,
      run: async () => {
        try {
          await events.scanAssetExpiry()
        } catch (err) {
          console.warn('[events] asset expiry scan failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  if (process.env.BACKUP_FAILURE_RECONCILE !== '0') {
    scheduler.register({
      name: 'backup_failures_reconcile',
      intervalMs: 60_000,
      run: async () => {
        try {
          await events.reconcileBackupFailures()
        } catch (err) {
          console.warn('[events] backup failure reconcile failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  if (process.env.EVENT_WEBHOOK_WORKER !== '0') {
    scheduler.register({
      name: 'event_webhook_dispatch',
      intervalMs: 5_000,
      run: async () => {
        try {
          await events.dispatchWebhooksOnce()
        } catch (err) {
          console.warn('[events] webhook dispatch failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  if (automationWorkerEnabled) {
    scheduler.register({
      name: 'automation_rules_worker',
      intervalMs: 5_000,
      run: async (signal) => {
        try {
          await automation.tick(signal)
        } catch (err) {
          console.warn('[automation] tick failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  if (process.env.QUEUE_EXPIRY_SCAN !== '0') {
    scheduler.register({
      name: 'queue_lease_expiry_scan',
      intervalMs: 15_000,
      run: async () => {
        try {
          await queue.expireDue()
        } catch (err) {
          console.warn('[queue] expiry scan failed: ' + redactLogText((err as Error)?.message || String(err)))
        }
      },
    })
  }
  const incidentsRoute = createIncidentsRoute(new Incidents(new SqliteIncidents(db,
    content => notesRepo.createSync({ content, assetId: null, pinned: 0, done: 0, archived: 0 }).id)))
  const monitorsRoute = createMonitorsRouteFromUseCases(monitorsUseCases)
  const pushRoute = createPushRouteFromUseCases(monitorsUseCases)
  const outboundRoute = createOutboundRouteFromUseCases(outboundUseCases)

  // 6. Mail (strict read-only IMAP)
  const mailAccountRepo = new SqliteMailAccountRepository(db, dataDir)
  const mailMessageRepo = new SqliteMailMessageRepository(db)
  const mailCache = new MemoryMailCacheAdapter()
  const mailImap = new ReadOnlyImapClientAdapter(mailMessageRepo)
  const mailSyncService = new MailSyncService({
    accounts: mailAccountRepo,
    messages: mailMessageRepo,
    localRead: mailAccountRepo,
    cache: mailCache,
    imap: mailImap,
  })
  const mailUseCases = new MailUseCases({
    accounts: mailAccountRepo,
    messages: mailMessageRepo,
    localRead: mailAccountRepo,
    cache: mailCache,
    imap: mailImap,
    sync: mailSyncService,
  })
  const mailRoute = createMailRouteFromUseCases(mailUseCases)
  const startMailSync = createMailSyncScheduler(mailAccountRepo, mailSyncService)

  // 7. Hosts
  const hostSamplesRepo = new SqliteHostSamplesRepository(db)
  const hostServiceRulesRepo = new JsonServiceRulesRepository()
  const hostMetricsCollector = new HostMetricsCollectorAdapter(
    hostsConfigRepo,
    hostSamplesRepo,
    (hostId, sample, observedAt) => events.evaluateHostSample(hostId, sample, observedAt),
  )
  const hostMonitorBridge = new HostMonitorBridgeAdapter(monitorStore, getGlobalEngine, hostServiceRulesRepo)
  const hostsUseCases = new HostsUseCases({
    config: hostsConfigRepo,
    samples: hostSamplesRepo,
    serviceRules: hostServiceRulesRepo,
    collector: hostMetricsCollector,
    monitors: hostMonitorBridge,
  })
  const hostsRoute = createHostsRouteFromUseCases(hostsUseCases)

  const servicesRoute = createServicesRoute(servicesUseCases, new QueryImpact(servicesRepo, {
    readCache(now) {
      const samples = hostSamplesRepo.latestSamples()
      const beats = monitorStore.getLatestHeartbeats()
      return {
        hosts: hostsConfigRepo.getConfig().hosts.map(h => {
          const ts = samples.get(h.id)?.ts
          const age = Math.floor(now / 1000) - (ts ?? 0)
          return { id: h.id, name: h.label || h.id, monitors: h.monitors,
            fresh: !h.paused && age >= 0 && age <= STALE_SEC }
        }),
        monitors: monitorStore.getAllMonitors().map(m => ({
          id: m.id, name: m.name, active: m.active === 1, status: beats.get(m.id)?.status,
        })),
        assets: readAssetLinks(db),
      }
    },
  }))

  // 8. Backup
  const backupUseCases = new BackupUseCases({
    state: new SqliteBackupStateRepository(db),
    local: new LocalBackupStorageAdapter(db),
    remote: new RemoteBackupStorageAdapter(db),
    redactError: msg => redactLogText(msg),
    onRun: (run) => events.recordBackupRun(run),
  })
  const backupRoute = createBackupRouteFromUseCases(backupUseCases, {
    createStream: (filePath) => createReadStream(filePath),
    fileName: (filePath) => basename(filePath),
  })

  return {
    searchRoute: createSearchRoute(new Search(new SqlSearchIndex('sqlite',
      async (sql, args) => db.prepare(sql).all(...args), () => servicesRepo.loadSync().services))),
    identity: { useCases: identityUseCases, authMiddleware, agents, inboxRoute, inboxEnrichment, taskRoute, queueRoute, queue, relationRoute, projectRoute, collabRoute, eventRoute, events, automationRoute, automation, route: authRoute },
    viewsRoute,
    dashboardRoute,
    services: { useCases: servicesUseCases, route: servicesRoute },
    notes: { useCases: notesUseCases, route: notesRoute },
    assets: {
      assetsUseCases,
      tagsUseCases,
      fieldsUseCases,
      assetsRoute,
      renewalsRoute,
      tagsRoute,
      fieldsRoute,
    },
    monitoring: {
      scheduler,
      store: monitorStore,
      engine: monitorEngine,
      monitorsUseCases,
      outboundUseCases,
      notificationsRoute,
      incidentsRoute,
      monitorsRoute,
      pushRoute,
      outboundRoute,
    },
    mail: {
      useCases: mailUseCases,
      sync: mailSyncService,
      route: mailRoute,
      startSync: startMailSync,
      shutdown: () => mailUseCases.shutdown(),
    },
    hosts: {
      useCases: hostsUseCases,
      collector: hostMetricsCollector,
      route: hostsRoute,
      startPoller: () => hostMetricsCollector.startPoller(),
    },
    backup: {
      useCases: backupUseCases,
      route: backupRoute,
    },
  }
}

export type AppContainer = ReturnType<typeof createContainer>
