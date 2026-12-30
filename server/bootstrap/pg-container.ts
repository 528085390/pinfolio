import { withProbeResponse } from '../contexts/monitoring/infrastructure/outbound-dispatcher.js'
import { Search } from '../contexts/search/application/search.js'
import { SqlSearchIndex } from '../contexts/search/infrastructure/sql-index.js'
import { createSearchRoute } from '../contexts/search/interfaces/http/search-route.js'
import { SavedViewsService } from '../contexts/saved-views/application/saved-views.js'
import { pgSavedViews } from '../contexts/saved-views/infrastructure/saved-views-store.js'
import { pgViewQueryPort } from '../contexts/saved-views/infrastructure/view-query-port.js'
import { createDashboardLayoutRoute, createSavedViewsRoute } from '../contexts/saved-views/interfaces/http/saved-views-route.js'
import { Notifications } from '../contexts/monitoring/application/notifications.js'
import { SqlNotifications } from '../contexts/monitoring/infrastructure/notification-store.js'
import { NotificationTransport } from '../contexts/monitoring/infrastructure/notification-transport.js'
import { createNotificationsRoute } from '../contexts/monitoring/interfaces/http/notifications-route.js'
import { pgParams } from '../contexts/monitoring/infrastructure/incident-statements.js'
import { Incidents } from '../contexts/monitoring/application/incidents.js'
import { createIncidentsRoute } from '../contexts/monitoring/interfaces/http/incidents-route.js'
import { PgIncidents } from '../contexts/monitoring/infrastructure/pg-incidents.js'
import { pushWatchJob } from '../contexts/monitoring/application/push-watch-job.js'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import {
  attachmentUrl,
  canInline,
  cleanFileName,
  contentDisposition,
  MAX_UPLOAD_BYTES,
} from '../attachments/core.js'
import { demoInfo } from '../demo.js'
import {
  getPgSchemaStatus,
  migratePg,
  PgUnitOfWork,
  type PgPoolHandle,
} from '../db/pg/index.js'
import { t } from '../i18n.js'
import { encryptText, isEncrypted, redactLogText } from '../secrets/crypto.js'
import { loadKey } from '../secrets/key.js'
import { PgBackgroundJobsStore } from '../shared/infrastructure/pg-background-jobs-store.js'
import { Scheduler } from '../shared/infrastructure/scheduler.js'
import { createSystemRoute } from '../shared/interfaces/system-route.js'
import { isIsolatedDataDir } from '../snapshot/target.js'
import { ROOT } from '../shared/infrastructure/paths.js'
import { isTestMode } from '../test-mode.js'
import { storage } from '../storage/index.js'

// 1. Identity
import { AgentAccess } from '../contexts/identity/application/agent-access.js'
import { pgAgentStore } from '../contexts/identity/infrastructure/agent-store.js'
import { Tasks } from '../contexts/tasks/application/tasks.js'
import { createTaskRoute } from '../contexts/tasks/interfaces/http/task-route.js'
import { pgTasks } from '../contexts/tasks/infrastructure/task-store.js'
import { Queue } from '../contexts/queue/application/queue.js'
import { createQueueRoute } from '../contexts/queue/interfaces/http/queue-route.js'
import { pgQueue } from '../contexts/queue/infrastructure/queue-store.js'
import { Relations } from '../contexts/relations/application/relations.js'
import { createRelationRoute } from '../contexts/relations/interfaces/http/relation-route.js'
import { workflow, deployments } from '../contexts/relations/infrastructure/sources.js'
import { pgRelations } from '../contexts/relations/infrastructure/relation-store.js'
import { Projects } from '../contexts/projects/application/projects.js'
import { pgProjects } from '../contexts/projects/infrastructure/project-store.js'
import { createProjectRoute } from '../contexts/projects/interfaces/http/project-route.js'
import { Collab } from '../contexts/collab/application/collab.js'
import { pgCollab } from '../contexts/collab/infrastructure/collab-store.js'
import { createCollabRoute } from '../contexts/collab/interfaces/http/collab-route.js'
import { Events } from '../contexts/events/application/events.js'
import { Automation } from '../contexts/events/application/automation.js'
import { automationStore } from '../contexts/events/infrastructure/automation-store.js'
import { createAutomationRoute } from '../contexts/events/interfaces/http/automation-route.js'
import { pgRunner, pgEvents } from '../contexts/events/infrastructure/event-store.js'
import { pgEventWebhooks } from '../contexts/events/infrastructure/webhook-store.js'
import { createEventRoute } from '../contexts/events/interfaces/http/event-route.js'
import { Inbox } from '../contexts/inbox/application/inbox.js'
import { InboxEnrichmentService } from '../contexts/inbox/application/enrichment.js'
import { MAX_PDF_SCAN_BYTES } from '../contexts/inbox/domain/enrichment.js'
import { pgInbox } from '../contexts/inbox/infrastructure/inbox-store.js'
import { createSafeUrlExtractor, defaultExtractAttachment, pgEnrichmentStore } from '../contexts/inbox/infrastructure/enrichment-store.js'
import { createInboxRoute } from '../contexts/inbox/interfaces/http/inbox-route.js'
import { receiptHash, hashToken, newSessionToken } from '../contexts/identity/domain/tokens.js'
import { createAgentRoute, ownerHandler } from '../contexts/identity/interfaces/http/agent-route.js'
import { normalizeCreateNoteInput } from '../contexts/notes/domain/note.js'
import { IdentityUseCases } from '../contexts/identity/application/identity-use-cases.js'
import { PgIdentityRepository } from '../contexts/identity/infrastructure/pg-identity-repository.js'
import { createAuthMiddleware } from '../contexts/identity/interfaces/http/auth-middleware.js'
import { createAuthRoute } from '../contexts/identity/interfaces/http/auth-route.js'

// 2. Services
import { QueryImpact } from '../contexts/services/application/impact.js'
import { ServicesUseCases } from '../contexts/services/application/services-use-cases.js'
import { PgServicesRepository } from '../contexts/services/infrastructure/pg-services-repository.js'
import { createServicesRoute } from '../contexts/services/interfaces/http/services-route.js'

// 3. Notes & Attachments
import { NotesUseCases } from '../contexts/notes/application/notes-use-cases.js'
import {
  AttachmentEmptyError,
  AttachmentIdleTimeoutError,
  AttachmentQuotaError,
  AttachmentTooLargeError,
  AttachmentUploadBusyError,
  PgAttachmentsStore,
  sweepPgAttachments,
} from '../contexts/notes/infrastructure/pg-attachments-store.js'
import { PgNotesRepository } from '../contexts/notes/infrastructure/pg-notes-repository.js'
import { createNotesRoute } from '../contexts/notes/interfaces/http/notes-route.js'

// 4. Assets & Renewals
import {
  AssetsUseCases,
  ExpiryStatsUseCases,
  FieldsUseCases,
  TagsUseCases,
} from '../contexts/assets/application/assets-use-cases.js'
import { Renewals } from '../contexts/assets/application/renewals.js'
import {
  PgAssetsRepository,
  PgFieldsRepository,
  PgTagsRepository,
} from '../contexts/assets/infrastructure/pg-assets-repository.js'
import { PgRenewalsRepository } from '../contexts/assets/infrastructure/pg-renewals-repository.js'
import { createAssetsRoute } from '../contexts/assets/interfaces/http/assets-route.js'
import { createFieldsRoute } from '../contexts/assets/interfaces/http/fields-route.js'
import { createRenewalsRoute } from '../contexts/assets/interfaces/http/renewals-route.js'
import { createTagsRoute } from '../contexts/assets/interfaces/http/tags-route.js'

// 5. Monitoring
import { MonitorEngine } from '../contexts/monitoring/application/monitor-engine.js'
import { MonitorsUseCases } from '../contexts/monitoring/application/monitoring-use-cases.js'
import { OutboundUseCases } from '../contexts/monitoring/application/outbound-use-cases.js'
import { FileMonitorMetadataAdapter } from '../contexts/monitoring/infrastructure/config-files.js'
import {
  PgMonitorBackupAdapter,
  PgMonitorRepository,
} from '../contexts/monitoring/infrastructure/pg-monitor-repository.js'
import { PgOutboundRepository } from '../contexts/monitoring/infrastructure/pg-outbound-repository.js'
import { DefaultMonitorProbeAdapter } from '../contexts/monitoring/infrastructure/probes/index.js'
import type { SecretEncryptorPort } from '../contexts/monitoring/domain/repositories.js'
import { createMonitorsRouteFromUseCases } from '../contexts/monitoring/interfaces/http/monitors-route.js'
import { createOutboundRouteFromUseCases } from '../contexts/monitoring/interfaces/http/outbound-route.js'
import { createPushRouteFromUseCases } from '../contexts/monitoring/interfaces/http/push-route.js'

// 6. Mail (strict read-only)
import { MailSyncService } from '../contexts/mail/application/mail-sync-service.js'
import { MailUseCases } from '../contexts/mail/application/mail-use-cases.js'
import { ReadOnlyImapClientAdapter } from '../contexts/mail/infrastructure/imap-client.js'
import { MemoryMailCacheAdapter } from '../contexts/mail/infrastructure/memory-mail-cache.js'
import { PgMailAccountRepository } from '../contexts/mail/infrastructure/pg-mail-account-repository.js'
import { PgMailRepo } from '../contexts/mail/infrastructure/pg-mail-repo.js'
import { createMailRouteFromUseCases } from '../contexts/mail/interfaces/http/mail-route.js'

// 7. Hosts
import { HostsUseCases, STALE_SEC } from '../contexts/hosts/application/hosts-use-cases.js'
import { HostMetricsCollectorAdapter } from '../contexts/hosts/infrastructure/host-metrics-collector.js'
import { HostMonitorBridgeAdapter } from '../contexts/hosts/infrastructure/host-monitor-bridge.js'
import { JsonServiceRulesRepository } from '../contexts/hosts/infrastructure/json-service-rules-repo.js'
import { PgHostsConfigRepository } from '../contexts/hosts/infrastructure/pg-hosts-config-repository.js'
import { PgHostsRepository } from '../contexts/hosts/infrastructure/pg-hosts-repository.js'
import { createHostsRouteFromUseCases } from '../contexts/hosts/interfaces/http/hosts-route.js'

// 8. Backup
import {
  collectPgBackup,
  type CollectPgBackupOptions,
} from '../contexts/backup/infrastructure/pg-backup-collect.js'
import { listBackupDir, pruneBackupDir } from '../contexts/backup/infrastructure/local-retention.js'
import { pgBackupHistory } from '../contexts/backup/infrastructure/pg-backup-history.js'
import { backupOverview } from '../contexts/backup/application/backup-status.js'
import { restorePgBackup } from '../contexts/backup/infrastructure/pg-backup-restore.js'
import { isSafeBackupFileName, localEnabled, msUntilBackup, pgKeepCount, scheduledEnabled } from '../contexts/backup/domain/core.js'

const UPLOAD_HEADER = 'x-pinfolio-upload'

export interface PgAppContainerOptions {
  pool: PgPoolHandle
  uow?: PgUnitOfWork
  dataDir: string
  secretKey?: Buffer
  testMode?: boolean
  runMigrations?: boolean
  drainTimeoutMs?: number
  /** 由调用方决定 close() 是否关闭传入的 pool（默认 true） */
  ownsPool?: boolean
}

function parseRangeHeader(header: string | null | undefined, total: number): { start: number; end: number } | 'invalid' | null {
  const raw = String(header ?? '').trim()
  if (!raw || !raw.startsWith('bytes=')) return null
  const spec = raw.slice(6).split(',')[0]?.trim()
  const m = /^(\d*)-(\d*)$/.exec(spec ?? '')
  if (!m) return 'invalid'
  const [, s, e] = m
  if (!s && !e) return 'invalid'
  if (!s) {
    const suffix = Number(e)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }
  const start = Number(s)
  const end = e ? Math.min(Number(e), total - 1) : total - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
    return 'invalid'
  }
  return { start, end }
}

/**
 * PG17 全栈组合根（显式异步工厂，导入零副作用）。
 * 完整装配全部 10 个限界上下文的 PG17 适配器、统一 Scheduler、只读 /api/ready 探针与优雅停机。
 */
export async function createPgAppContainer(opts: PgAppContainerOptions) {
  const { pool, dataDir } = opts
  const uow = opts.uow ?? new PgUnitOfWork(pool)
  const testMode = opts.testMode ?? isTestMode()
  const ownsPool = opts.ownsPool ?? true
  const drainTimeoutMs = opts.drainTimeoutMs ?? 10_000
  const getKey = () => {
    if (!opts.secretKey) {
      throw new Error(t('PG17 运行时未提供 secretKey'))
    }
    return opts.secretKey
  }

  if (opts.runMigrations !== false) {
    await migratePg(pool)
  }

  let draining = false
  const isDraining = () => draining

  // 1. Identity
  const identityRepo = new PgIdentityRepository(uow)
  const identityUseCases = new IdentityUseCases({ repo: identityRepo, getDemoInfo: demoInfo })
  const authMiddleware = createAuthMiddleware(identityUseCases)
  const authRoute = createAuthRoute(identityUseCases)

  // 2. Services
  const invalidateRelations = (): Promise<void> => relationStore.invalidate()
  const servicesRepo = new PgServicesRepository(uow, uow, invalidateRelations)
  const servicesUseCases = new ServicesUseCases(servicesRepo)

  // 3. Notes & Attachments
  const notesRepo = new PgNotesRepository(uow, uow)
  const attachmentsStore = new PgAttachmentsStore(uow, uow, { uploadDir: join(dataDir, 'uploads') })
  const agentStore = pgAgentStore(uow, w => w.resourceId
    ? notesRepo.update(w.resourceId, { content: w.content, version: w.version })
    : notesRepo.create(normalizeCreateNoteInput({ content: w.content })))
  const notesUseCases = new NotesUseCases(notesRepo)
  const notesRoute = createNotesRoute(notesUseCases)

  const attachmentsRoute = new Hono()
  attachmentsRoute.post('/', async (c) => {
    if (c.req.header(UPLOAD_HEADER) !== '1') {
      return c.json({ error: t('上传请求缺少标记头') }, 400)
    }
    const declared = Number(c.req.header('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      return c.json({ error: t('文件太大，单个上限 1 GB') }, 413)
    }
    const noteId = Number(c.req.query('noteId') || '') || null
    const name = cleanFileName(c.req.query('name') || c.req.header('x-file-name') || '')
    try {
      const row = await attachmentsStore.saveAttachmentStream({
        stream: c.req.raw.body,
        declaredBytes: Number.isFinite(declared) && declared > 0 ? declared : 0,
        maxBytes: MAX_UPLOAD_BYTES,
        name,
        noteId,
      })
      return c.json(
        { id: row.id, url: attachmentUrl(row.id), kind: row.kind, mime: row.mime, bytes: row.bytes, name: row.name },
        201,
      )
    } catch (err) {
      if (err instanceof AttachmentEmptyError) return c.json({ error: t('空文件') }, 400)
      if (err instanceof AttachmentTooLargeError) return c.json({ error: t('文件太大，单个上限 1 GB') }, 413)
      if (err instanceof AttachmentQuotaError) return c.json({ error: t('附件空间已满（上限 15 GB），先清理旧文件') }, 507)
      if (err instanceof AttachmentUploadBusyError) return c.json({ error: err.message }, 429)
      if (err instanceof AttachmentIdleTimeoutError) return c.json({ error: err.message }, 408)
      throw err
    }
  })

  attachmentsRoute.get('/:id', async (c) => {
    const id = Number(c.req.param('id'))
    if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: t('附件不存在') }, 404)
    const row = await attachmentsStore.findAttachment(id)
    if (!row) return c.json({ error: t('附件不存在') }, 404)

    const inline = canInline(row.mime)
    const rangeHeader = c.req.header('range')

    if (row.storage === 's3') {
      if (!row.object_key) return c.json({ error: t('附件文件已丢失') }, 404)
      const res = await storage().client!.getObject(row.object_key, rangeHeader?.trim() || undefined)
      const size = Number(res.headers['content-length'] ?? 0)
      const headers: Record<string, string> = {
        'Content-Type': inline ? row.mime : 'application/octet-stream',
        'Content-Length': String(size),
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Disposition': contentDisposition(row.name, `${row.id}.${row.ext}`, inline),
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
      }
      if (res.headers['content-range']) headers['Content-Range'] = res.headers['content-range']
      return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers })
    }

    const filePath = join(dataDir, 'uploads', `${row.id}.${row.ext}`)
    if (!existsSync(filePath)) return c.json({ error: t('附件文件已丢失') }, 404)
    const total = statSync(filePath).size
    const parsedRange = parseRangeHeader(rangeHeader, total)
    if (parsedRange === 'invalid') {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } })
    }

    const start = parsedRange ? parsedRange.start : 0
    const end = parsedRange ? parsedRange.end : Math.max(0, total - 1)
    const size = parsedRange ? end - start + 1 : total
    const status = parsedRange ? 206 : 200
    const stream = createReadStream(filePath, parsedRange ? { start, end } : undefined)
    const headers: Record<string, string> = {
      'Content-Type': inline ? row.mime : 'application/octet-stream',
      'Content-Length': String(size),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Disposition': contentDisposition(row.name, `${row.id}.${row.ext}`, inline),
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    }
    if (parsedRange) headers['Content-Range'] = `bytes ${start}-${end}/${total}`
    return new Response(Readable.toWeb(stream) as ReadableStream, { status, headers })
  })

  const inboxStore = pgInbox(uow, async content =>
    (await notesRepo.create(normalizeCreateNoteInput({ content }), false)).id)
  const inbox = new Inbox(inboxStore, receiptHash, () => (opts.secretKey ?? loadKey(dataDir)).toString('hex'))
  const inboxEnrichment = new InboxEnrichmentService({
    store: pgEnrichmentStore(uow),
    hash: receiptHash,
    ownerKey: () => (opts.secretKey ?? loadKey(dataDir)).toString('hex'),
    readAttachmentBytes: async (attachmentId) => {
      const row = await attachmentsStore.findAttachment(attachmentId)
      if (!row || row.kind === 'image' || row.state !== 'ready' || row.bytes > MAX_PDF_SCAN_BYTES) return null
      if (row.storage === 's3') {
        if (!row.object_key) return null
        const res = await storage().client!.getObject(row.object_key)
        if (!res.body) return null
        const reader = res.body.getReader()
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
      }
      const p = join(dataDir, 'uploads', `${row.id}.${row.ext}`)
      if (!existsSync(p)) return null
      return readFileSync(p).subarray(0, MAX_PDF_SCAN_BYTES)
    },
    extractAttachment: defaultExtractAttachment,
    urlExtractor: createSafeUrlExtractor(),
    urlExtractEnabled: () => process.env.INBOX_URL_EXTRACT === '1',
  })
  await inboxEnrichment.recoverOnStart()
  const tasks = new Tasks(pgTasks(uow), receiptHash, () => (opts.secretKey ?? loadKey(dataDir)).toString('hex'))
  const taskRoute = createTaskRoute(tasks, ownerHandler(identityUseCases, demoInfo))
  const inboxRoute = createInboxRoute(inbox, ownerHandler(identityUseCases, demoInfo), inboxEnrichment, attachmentsRoute)
  const projects = new Projects(pgProjects(uow, input => notesRepo.create(normalizeCreateNoteInput(input))),
    (kind, value) => receiptHash((opts.secretKey ?? loadKey(dataDir)).toString('hex'), kind, value))
  const projectRoute = createProjectRoute(projects, ownerHandler(identityUseCases, demoInfo))
  const collab = new Collab(pgCollab(uow))
  const collabRoute = createCollabRoute(collab, ownerHandler(identityUseCases, demoInfo))
  const events = new Events(
    pgEvents(uow),
    receiptHash,
    () => (opts.secretKey ?? loadKey(dataDir)).toString('hex'),
    pgEventWebhooks(uow, { getKey: () => opts.secretKey ?? loadKey(dataDir) }),
  )
  const automationWorkerEnabled = process.env.AUTOMATION_WORKER !== '0'
  const automation = new Automation(
    automationStore(pgRunner(uow), true),
    (kind, value) => receiptHash((opts.secretKey ?? loadKey(dataDir)).toString('hex'), kind, value),
    { workerEnabled: automationWorkerEnabled },
  )
  const automationRoute = createAutomationRoute(automation, ownerHandler(identityUseCases, demoInfo))
  const eventRoute = createEventRoute(events, ownerHandler(identityUseCases, demoInfo))
  const queue = new Queue({
    store: pgQueue(uow),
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
  const relationStore = pgRelations(uow, [workflow, deployments], {
    ledger: () => servicesRepo.load(), hosts: async () => (await hostsConfigRepo.getConfig()).hosts,
  })
  const relations = new Relations(relationStore, receiptHash, () => (opts.secretKey ?? loadKey(dataDir)).toString('hex'))
  const relationRoute = createRelationRoute(relations, ownerHandler(identityUseCases, demoInfo))
  const savedViewsNow = () => {
    if (testMode && process.env.PINFOLIO_TEST_CLOCK) {
      const ms = Date.parse(process.env.PINFOLIO_TEST_CLOCK)
      if (Number.isFinite(ms)) return new Date(ms)
    }
    return new Date()
  }
  const savedViewsService = new SavedViewsService(
    pgSavedViews(uow),
    pgViewQueryPort(uow),
    { now: savedViewsNow, timeZone: process.env.PINFOLIO_TIMEZONE },
  )
  const owner = ownerHandler(identityUseCases, demoInfo)
  const viewsRoute = createSavedViewsRoute(savedViewsService, owner)
  const dashboardRoute = createDashboardLayoutRoute(savedViewsService, owner)
  const agents = createAgentRoute(new AgentAccess(agentStore, inbox, tasks, projects, collab, events, relations, queue), identityUseCases, demoInfo, attachmentsRoute)

  // 4. Assets, Tags, Fields, Renewals
  const assetsRepo = new PgAssetsRepository(uow, uow)
  const tagsRepo = new PgTagsRepository(uow)
  const fieldsRepo = new PgFieldsRepository(uow)
  const renewalsRepo = new PgRenewalsRepository(uow, uow)
  const renewalsRoute = createRenewalsRoute(
    new Renewals(
      renewalsRepo,
      async (assetId, content) => (await notesUseCases.createNote({ assetId, content })).id,
      (value) => createHash('sha256').update(value).digest('hex'),
    ),
  )
  const assetsUseCases = new AssetsUseCases(assetsRepo)
  const tagsUseCases = new TagsUseCases(tagsRepo)
  const fieldsUseCases = new FieldsUseCases(fieldsRepo)
  const assetsRoute = createAssetsRoute(assetsUseCases)
  const tagsRoute = createTagsRoute(tagsUseCases)
  const fieldsRoute = createFieldsRoute(fieldsUseCases)

  // 5. Monitoring
  const monitorStore = new PgMonitorRepository(uow, uow, opts.secretKey)
  const outboundSettingsRepo = new PgOutboundRepository(
    uow,
    uow,
    opts.secretKey ? getKey : undefined,
  )
  const secretEncryptor: SecretEncryptorPort = {
    encryptIfNeeded(plain: string): string {
      if (!plain || isEncrypted(plain)) return plain
      return encryptText(plain, loadKey(dataDir))
    },
  }
  const monitorMetadata = new FileMonitorMetadataAdapter()
  const monitorBackup = new PgMonitorBackupAdapter()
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
    getEngine: () => monitorEngine,
    scheduleSnapshot: () => {},
    onRefreshError: (e: unknown) => {
      console.warn('[outbound] 切换后重探没启动：' + redactLogText((e as Error)?.message || String(e)))
    },
  })
  const incidentsRoute = createIncidentsRoute(new Incidents(new PgIncidents(uow,
    async content => (await notesUseCases.createNote({ content })).id)))
  const monitorsRoute = createMonitorsRouteFromUseCases(monitorsUseCases)
  const pushRoute = createPushRouteFromUseCases(monitorsUseCases)
  const outboundRoute = createOutboundRouteFromUseCases(outboundUseCases)

  // 6. Mail (strict read-only)
  const mailAccountRepo = new PgMailAccountRepository(uow, getKey)
  const mailMessageRepo = new PgMailRepo(uow, uow)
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

  // 7. Hosts
  const hostsConfigRepo = new PgHostsConfigRepository(
    uow,
    uow,
    opts.secretKey ? getKey : undefined,
    invalidateRelations,
  )
  const hostSamplesRepo = new PgHostsRepository(uow)
  const hostServiceRulesRepo = new JsonServiceRulesRepository()
  const hostMetricsCollector = new HostMetricsCollectorAdapter(
    hostsConfigRepo,
    hostSamplesRepo,
    (hostId, sample, observedAt) => events.evaluateHostSample(hostId, sample, observedAt),
  )
  const hostMonitorBridge = new HostMonitorBridgeAdapter(
    monitorStore,
    () => monitorEngine,
    hostServiceRulesRepo,
  )
  const hostsUseCases = new HostsUseCases({
    config: hostsConfigRepo,
    samples: hostSamplesRepo,
    serviceRules: hostServiceRulesRepo,
    collector: hostMetricsCollector,
    monitors: hostMonitorBridge,
  })
  const hostsRoute = createHostsRouteFromUseCases(hostsUseCases)

  // F2 Services impact (via async read-only PG aggregation)
  const servicesRoute = createServicesRoute(
    servicesUseCases,
    new QueryImpact(servicesRepo, {
      async readCache(now) {
        const [samples, beats, cfg, allMonitors, assetsRes] = await Promise.all([
          hostSamplesRepo.latestSamples(),
          monitorStore.getLatestHeartbeats(),
          hostsConfigRepo.getConfig(),
          monitorStore.getAllMonitors(),
          pool.query<{ id: string | number; name: string; custom: unknown }>(
            'SELECT id, name, custom FROM assets',
          ),
        ])
        return {
          hosts: cfg.hosts.map((h) => {
            const ts = samples.get(h.id)?.ts
            const age = Math.floor(now / 1000) - (ts ?? 0)
            return {
              id: h.id,
              name: h.label || h.id,
              monitors: h.monitors,
              fresh: !h.paused && age >= 0 && age <= STALE_SEC,
            }
          }),
          monitors: allMonitors.map((m) => ({
            id: m.id,
            name: m.name,
            active: m.active === 1,
            status: beats.get(m.id)?.status,
          })),
          assets: assetsRes.rows.map((row) => {
            const custom =
              typeof row.custom === 'string'
                ? (() => { try { return JSON.parse(row.custom) } catch { return null } })()
                : (row.custom as Record<string, unknown> | null)
            return {
              id: Number(row.id),
              name: String(row.name),
              hostId: typeof custom?.hostId === 'string' ? custom.hostId : undefined,
              monitorIds: Array.isArray(custom?.monitorIds)
                ? (custom.monitorIds as unknown[]).map(Number).filter(Number.isSafeInteger)
                : [],
            }
          }),
        }
      },
    }),
  )

  // 8. Backup (PG17 logical snapshot + restore)
  const backupDir = process.env.BACKUP_DIR || join(dataDir, 'backups')
  const getInstanceId = async (): Promise<string> => {
    const res = await pool.query<{ value: string }>(
      "SELECT value FROM settings WHERE key = 'instance_id'",
    )
    return res.rows[0]?.value || 'pinfolio-pg17'
  }
  const runPgBackup = async (override: Partial<CollectPgBackupOptions> & { trigger?: 'scheduled' | 'manual' | 'cli'; runKey?: string } = {}) => {
    const startedDate = override.date ?? new Date()
    const startedAt = startedDate.toISOString()
    const trigger = override.trigger ?? 'manual'
    const runKey = override.runKey ?? `pg-backup-${startedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
    try {
      const id = override.instanceId ?? (await getInstanceId())
      const result = await collectPgBackup({
        pool,
        dataDir,
        date: startedDate,
        instanceId: id,
        outputDir: override.outputDir ?? backupDir,
        fileName: override.fileName,
        externalDriver: override.externalDriver,
        externalBucket: override.externalBucket,
        externalPrefix: override.externalPrefix,
      })
      // 主包与边车均发布成功后才清理。显式指定的导出位置不参与自动保留。
      if (!override.outputDir && !override.fileName) {
        try {
          pruneBackupDir(backupDir, pgKeepCount(), basename(result.file))
        } catch {
          console.warn('[backup] Could not prune local archives')
        }
      }
      try {
        await events.recordBackupRun({
          runKey,
          trigger,
          status: 'succeeded',
          startedAt,
          finishedAt: new Date().toISOString(),
          archiveName: result.file ? result.file.split(/[/\\]/).pop() : '',
        })
      } catch (err) {
        console.warn('[backup] failed to record backup_runs: ' + redactLogText((err as Error)?.message || String(err)))
      }
      return result
    } catch (err) {
      try {
        await events.recordBackupRun({
          runKey,
          trigger,
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          errorSummary: redactLogText((err as Error)?.message || String(err)),
        })
      } catch (recErr) {
        console.warn('[backup] failed to record backup_runs: ' + redactLogText((recErr as Error)?.message || String(recErr)))
      }
      throw err
    }
  }

  const listLocalInDir = () => listBackupDir(backupDir)
  const safeBackupFile = (name: string): string | null =>
    isSafeBackupFileName(name) ? join(backupDir, name) : null

  const backupRoute = new Hono()
  backupRoute.get('/', async (c) => {
    return c.json({
      ...backupOverview('postgresql', await pgBackupHistory(pool), listLocalInDir, pgKeepCount()),
      remote: { enabled: false, state: null, config: null },
    })
  })
  backupRoute.get('/local', (c) => c.json({ files: listLocalInDir() }))
  backupRoute.get('/local/:name/manifest', async (c) => {
    const p = safeBackupFile(c.req.param('name'))
    if (!p) return c.json({ error: t('找不到这份备份或清单损坏') }, 404)
    const sidecar = p + '.manifest.json'
    if (!existsSync(sidecar)) return c.json({ error: t('找不到这份备份或清单损坏') }, 404)
    try {
      return c.json(JSON.parse(readFileSync(sidecar, 'utf8')))
    } catch {
      return c.json({ error: t('找不到这份备份或清单损坏') }, 404)
    }
  })
  backupRoute.get('/local/:name/download', (c) => {
    const p = safeBackupFile(c.req.param('name'))
    if (!p || !existsSync(p)) return c.json({ error: t('找不到这份备份') }, 404)
    return c.body(createReadStream(p) as any, 200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${basename(p)}"`,
    })
  })
  backupRoute.delete('/local/:name', (c) => {
    const p = safeBackupFile(c.req.param('name'))
    if (!p || !existsSync(p)) return c.json({ error: t('找不到这份备份') }, 404)
    unlinkSync(p)
    const sidecar = p + '.manifest.json'
    if (existsSync(sidecar)) {
      try { unlinkSync(sidecar) } catch { /* ignore */ }
    }
    return c.json({ ok: true })
  })
  backupRoute.all('/remote/*', c => c.json({ ok: false, error: t('PostgreSQL 主库暂不支持远程副本') }, 501))
  backupRoute.post('/run', async (c) => {
    const body = await c.req.json().catch(() => ({}))
    if (body?.only === 'remote') return c.json({ ok: false, error: t('PostgreSQL 主库暂不支持远程副本') }, 501)
    if (!localEnabled()) return c.json({ ok: false, error: t('本机备份已禁用') }, 409)
    try {
      const res = await runPgBackup()
      return c.json({
        ok: true,
        report: {
          local: {
            ok: true,
            at: new Date().toISOString(),
            detail: `${basename(res.file)} (${res.size} B)`,
          },
        },
      })
    } catch (err) {
      const error = redactLogText(err instanceof Error ? err.message : String(err))
      return c.json(
        {
          ok: false,
          error,
          report: {
            local: {
              ok: false,
              at: new Date().toISOString(),
              error,
            },
          },
        },
        500,
      )
    }
  })

  // Meta routes (PG-backed /health, /ready, /bootstrap, /search, /stats, /export)
  const metaRoute = new Hono()
  metaRoute.get('/health', async (c) => {
    const id = await getInstanceId()
    return c.json({
      ok: true,
      id,
      isolated: isIsolatedDataDir({ root: ROOT, dataDir }),
      testMode,
    })
  })

  // 只读就绪探针：校验非停机中 + PG ping + schema 状态（无任何写操作）
  metaRoute.get('/ready', async (c) => {
    if (isDraining()) {
      return c.json({ ready: false, reason: 'draining' }, 503)
    }
    try {
      await pool.ping()
      const schema = await getPgSchemaStatus(pool)
      if (schema.pending.length > 0 || schema.drifted.length > 0) {
        return c.json(
          {
            ready: false,
            reason: 'schema_not_ready',
            pending: schema.pending,
            drifted: schema.drifted,
          },
          503,
        )
      }
      return c.json({
        ready: true,
        appliedMigrations: schema.applied.length,
      })
    } catch (err) {
      return c.json(
        {
          ready: false,
          reason: 'db_unavailable',
          error: redactLogText(err instanceof Error ? err.message : String(err)),
        },
        503,
      )
    }
  })

  metaRoute.get('/bootstrap', async (c) => {
    const [tags, fields] = await Promise.all([
      tagsUseCases.listTags(),
      fieldsUseCases.listFields(),
    ])
    return c.json({ tags, fields })
  })

  metaRoute.get('/search', async (c) => {
    const q = (c.req.query('q') || '').trim()
    if (!q) return c.json({ notes: [], assets: [] })
    const [notesRes, assetsRes] = await Promise.all([
      notesUseCases.listNotes({ q, scope: 'all' }),
      assetsUseCases.listAssets({ q }),
    ])
    const notes = Array.isArray(notesRes) ? notesRes : notesRes.items
    const assets = Array.isArray(assetsRes) ? assetsRes : assetsRes.items
    return c.json({ notes: notes.slice(0, 8), assets: assets.slice(0, 8) })
  })

  const expiryStats = new ExpiryStatsUseCases({
    async listExpiringCandidates() {
      const res = await pool.query<{ id: string | number; name: string; kind: string; status: string; expires_at: string }>(
        "SELECT id, name, kind, status, expires_at FROM assets WHERE expires_at IS NOT NULL AND status <> 'retired' ORDER BY expires_at ASC",
      )
      return res.rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        kind: r.kind,
        status: r.status,
        expiresAt: r.expires_at,
      }))
    },
  })

  metaRoute.get('/stats', async (c) => {
    const countsRes = await pool.query<{
      notes: string
      archived: string
      notes_normal: string
      notes_project_only: string
      notes_project_only_orphan: string
      notes_done: string
      notes_pending: string
      assets: string
      active: string
      total_value: string
    }>(`
      SELECT
        (SELECT COUNT(*) FROM notes WHERE archived = FALSE) AS notes,
        (SELECT COUNT(*) FROM notes WHERE archived = TRUE) AS archived,
        (SELECT COUNT(*) FROM notes WHERE archived = FALSE AND scope = 'normal') AS notes_normal,
        (SELECT COUNT(*) FROM notes WHERE archived = FALSE AND scope = 'project_only') AS notes_project_only,
        (SELECT COUNT(*) FROM notes n WHERE n.archived = FALSE AND n.scope = 'project_only'
          AND NOT EXISTS (
            SELECT 1 FROM project_links pl
            JOIN projects p ON p.id = pl.project_id
            WHERE pl.kind = 'note' AND pl.resource_id = CAST(n.id AS TEXT) AND NOT p.archived
          )) AS notes_project_only_orphan,
        (SELECT COUNT(*) FROM notes WHERE archived = FALSE AND done = TRUE) AS notes_done,
        (SELECT COUNT(*) FROM notes WHERE archived = FALSE AND done = FALSE) AS notes_pending,
        (SELECT COUNT(*) FROM assets) AS assets,
        (SELECT COUNT(*) FROM assets WHERE status = 'active') AS active,
        (SELECT COALESCE(SUM(price), 0) FROM assets WHERE status <> 'retired') AS total_value
    `)
    const row = countsRes.rows[0]!
    const expiry = await expiryStats.getSummary()
    return c.json({
      notes: Number(row.notes),
      archived: Number(row.archived),
      notesNormal: Number(row.notes_normal),
      notesProjectOnly: Number(row.notes_project_only),
      notesProjectOnlyOrphan: Number(row.notes_project_only_orphan),
      notesDone: Number(row.notes_done),
      notesPending: Number(row.notes_pending),
      assets: Number(row.assets),
      active: Number(row.active),
      totalValue: Number(row.total_value),
      expiringSoon: expiry.expiringSoon,
      expired: expiry.expired,
      expiring: expiry.expiring,
    })
  })

  metaRoute.get('/export', async (c) => {
    const [notesRes, assetsRes, tags, fields] = await Promise.all([
      notesUseCases.listNotes({ archived: 'all', scope: 'all' }),
      assetsUseCases.listAssets({}),
      tagsUseCases.listTags(),
      fieldsUseCases.listFields(),
    ])
    return c.json({
      app: 'pinboard',
      exportedAt: new Date().toISOString(),
      notes: Array.isArray(notesRes) ? notesRes : notesRes.items,
      assets: Array.isArray(assetsRes) ? assetsRes : assetsRes.items,
      tags,
      fields,
    })
  })

  // 统一后台调度器（接管 background_jobs 租约与优雅排空）
  const jobsStore = new PgBackgroundJobsStore(pool)
  const scheduler = new Scheduler({ store: jobsStore })
  const notifications = new Notifications(
    new SqlNotifications(async (sql, args) => (await uow.query(pgParams(sql), args)).rows),
    new NotificationTransport(getKey),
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

  scheduler.register({
    name: 'sessions_cleanup',
    intervalMs: 60 * 60_000,
    run: async () => {
      await pool.query('DELETE FROM sessions WHERE expires_at < NOW()')
    },
  })

  scheduler.register({
    name: 'attachments_sweep',
    intervalMs: 6 * 60 * 60_000,
    run: async () => {
      await sweepPgAttachments(uow, uow, { uploadDir: join(dataDir, 'uploads') })
    },
  })

  scheduler.register({
    name: 'heartbeats_prune',
    intervalMs: 6 * 60 * 60_000,
    run: async () => {
      await pool.query("DELETE FROM heartbeats WHERE time < NOW() - INTERVAL '7 days'")
    },
  })

  scheduler.register({
    name: 'host_metrics_prune',
    intervalMs: 6 * 60 * 60_000,
    run: async () => {
      await pool.query(
        'DELETE FROM host_metrics WHERE ts < $1',
        [String(Math.floor(Date.now() / 1000) - 30 * 86_400)],
      )
    },
  })

  scheduler.register({
    name: 'mail_sync',
    intervalMs: 5 * 60_000,
    run: async () => {
      const accounts = await mailAccountRepo.listAccounts()
      for (const acc of accounts) {
        if (!acc.enabled) continue
        await mailSyncService.syncFolder(acc, 'INBOX').catch(() => {})
      }
    },
  })

  if (scheduledEnabled()) {
    scheduler.register({
      name: 'pg_backup',
      intervalMs: 24 * 60 * 60_000,
      nextDelayMs: msUntilBackup,
      run: async () => {
        await runPgBackup({ trigger: 'scheduled' })
      },
    })
  }

  // PG-backed /api/tunnel (100% detached from SQLite)
  const TUNNEL_URL_KEY = 'tunnel.public_url'
  const TUNNEL_ID_KEY = 'tunnel.instance_id'
  let lastTunnelProbe: {
    online: boolean | null
    checkedAt: string | null
    okAt: string | null
    latencyMs: number | null
    error: string | null
  } = { online: null, checkedAt: null, okAt: null, latencyMs: null, error: null }

  const normalizeTunnelUrl = (raw: unknown): string => {
    const text = String(raw ?? '').trim()
    if (!text) return ''
    let u: URL
    try {
      u = new URL(text)
    } catch {
      throw new Error(t('地址格式不对，示例：https://example.com/pinfolio'))
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(t('只支持 http / https'))
    return (u.origin + u.pathname).replace(/\/+$/, '')
  }

  const getTunnelInstanceId = async (): Promise<string> => {
    const res = await pool.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [TUNNEL_ID_KEY],
    )
    if (res.rows[0]?.value) return res.rows[0].value
    const id = randomUUID()
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [TUNNEL_ID_KEY, id],
    )
    const reread = await pool.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [TUNNEL_ID_KEY],
    )
    return reread.rows[0]?.value || id
  }

  const getTunnelPublicUrl = async (): Promise<string> => {
    const res = await pool.query<{ value: string }>(
      'SELECT value FROM settings WHERE key = $1',
      [TUNNEL_URL_KEY],
    )
    return res.rows[0]?.value ?? ''
  }

  const getTunnelStatus = async () => ({
    publicUrl: await getTunnelPublicUrl(),
    instanceId: await getTunnelInstanceId(),
    ...lastTunnelProbe,
  })

  const checkTunnelPg = async (timeoutMs = 5000) => {
    const url = await getTunnelPublicUrl()
    const checkedAt = new Date().toISOString()
    if (!url) {
      lastTunnelProbe = { online: null, checkedAt, okAt: null, latencyMs: null, error: null }
      return getTunnelStatus()
    }
    const started = Date.now()
    try {
      const { status, ok, body } = await withProbeResponse(url + '/api/health', {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'pinfolio-tunnel-probe' },
      }, async res => ({ status: res.status, ok: res.ok, body: await res.json().catch(() => null) as any }))
      const latencyMs = Date.now() - started
      if (!ok) throw new Error('HTTP ' + status)
      if (!body || body.ok !== true) throw new Error(t('健康检查返回异常'))
      const selfId = await getTunnelInstanceId()
      if (body.id !== selfId) throw new Error(t('公网地址指向的不是这台机器'))
      lastTunnelProbe = { online: true, checkedAt, okAt: checkedAt, latencyMs, error: null }
    } catch (e: any) {
      const msg = e?.name === 'TimeoutError' ? t('超时（{ms}ms）', { ms: timeoutMs }) : redactLogText(e?.message ?? e)
      lastTunnelProbe = { online: false, checkedAt, okAt: lastTunnelProbe.okAt, latencyMs: null, error: msg }
    }
    return getTunnelStatus()
  }

  const tunnelRoute = new Hono()
  tunnelRoute.get('/', async (c) => c.json(await getTunnelStatus()))
  tunnelRoute.post('/', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { publicUrl?: string }
    try {
      const clean = normalizeTunnelUrl(body.publicUrl)
      await pool.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [TUNNEL_URL_KEY, clean],
      )
      if (!clean) {
        lastTunnelProbe = { online: null, checkedAt: null, okAt: null, latencyMs: null, error: null }
      }
    } catch (e: any) {
      return c.json({ error: String(e?.message ?? e) }, 400)
    }
    return c.json(await checkTunnelPg())
  })
  tunnelRoute.post('/check', async (c) => c.json(await checkTunnelPg()))

  const systemRoute = createSystemRoute({
    database: 'postgresql',
    getInstanceId,
    getSchemaVersion: async () => {
      const schema = await getPgSchemaStatus(pool)
      if (!schema.applied.length) return null
      return schema.applied[schema.applied.length - 1]!.version
    },
    getPoolStats: () => pool.stats(),
    getLastBackup: () => {
      const files = listLocalInDir()
      const latest = files[0]
      if (!latest) return null
      const ageHours = Math.max(0, (Date.now() - Date.parse(latest.mtime)) / 3_600_000)
      return {
        file: latest.name,
        at: latest.mtime,
        size: latest.size,
        ageHours: Number.isFinite(ageHours) ? Number(ageHours.toFixed(1)) : null,
      }
    },
    getJobSnapshots: () => scheduler.getSnapshots(),
    listPersistedJobs: () => jobsStore.listAll(),
    backupEnabled: scheduledEnabled,
  })

  let closed = false
  let bgStopped = false
  let poolClosed = false
  const beginDrain = (): void => {
    draining = true
  }
  const stopBackground = async (): Promise<void> => {
    if (bgStopped) return
    bgStopped = true
    try {
      await scheduler.stop({ drainTimeoutMs })
    } catch { /* ignore */ }
    try {
      monitorEngine.stop()
    } catch { /* ignore */ }
    try {
      mailUseCases.shutdown()
    } catch { /* ignore */ }
    try {
      await inboxEnrichment.stop()
    } catch { /* ignore */ }
  }
  const closePool = async (): Promise<void> => {
    if (poolClosed || !ownsPool) return
    poolClosed = true
    await pool.close()
  }
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    beginDrain()
    await stopBackground()
    await closePool()
  }

  return {
    engine: 'pg17' as const,
    pool,
    uow,
    dataDir,
    testMode,
    isDraining,
    beginDrain,
    stopBackground,
    closePool,
    scheduler,
    metaRoute,
    tunnelRoute,
    systemRoute,
    attachmentsRoute,
    searchRoute: createSearchRoute(new Search(new SqlSearchIndex('pg',
      async (sql, args) => (await uow.query(sql, args)).rows))),
    identity: { useCases: identityUseCases, authMiddleware, agents, inboxRoute, taskRoute, queueRoute, queue, relationRoute, projectRoute, collabRoute, eventRoute, events, automationRoute, automation, route: authRoute },
    viewsRoute,
    dashboardRoute,
    services: { useCases: servicesUseCases, route: servicesRoute },
    notes: { useCases: notesUseCases, attachmentsStore, route: notesRoute },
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
      shutdown: () => mailUseCases.shutdown(),
    },
    hosts: {
      useCases: hostsUseCases,
      configRepo: hostsConfigRepo,
      samplesRepo: hostSamplesRepo,
      collector: hostMetricsCollector,
      route: hostsRoute,
      startPoller: () => hostMetricsCollector.startPoller(),
    },
    backup: {
      runPgBackup,
      restorePgBackup: (file: string, targetPool: PgPoolHandle, targetDir?: string) =>
        restorePgBackup({ file, pool: targetPool, targetDir }),
      route: backupRoute,
    },
    close,
  }
}

export type PgAppContainer = Awaited<ReturnType<typeof createPgAppContainer>>
