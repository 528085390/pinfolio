import { randomUUID } from 'node:crypto'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/domain/errors.js'
import { id, invalid, type Input } from '../domain/inbox.js'
import {
  buildRuleEnrichment,
  classifyInboxAttachment,
  contentHashForEnrichment,
  defaultFollowUpKey,
  ENRICHMENT_HISTORY_LIMIT,
  ENRICHMENT_MODES,
  MAX_INBOX_ATTACHMENT_BYTES,
  STALE_UPLOAD_INTENT_TTL_MS,
  jaccardSimilarity,
  tokenizeForSimilarity,
  validateApplyInput,
  validateBatchEnrichmentInput,
  validateEnrichmentResult,
  validateIntentKey,
  validateRegisterUploadIntents,
  type AppliedRecord,
  type ApplyField,
  type EnrichmentMode,
  type EnrichmentResult,
  type ExtractStatus,
  type InboxAttachmentRole,
  type InboxAttachmentView,
  type InboxEnrichmentView,
  type InboxUploadIntentView,
  type LinkedTasksPage,
} from '../domain/enrichment.js'

export type ItemSnapshot = {
  id: number
  title: string
  content: string
  sourceType: string
  sourceUrl: string | null
  priority: string
  tags: string[]
  status: string
  version: number
  spaceKey: string
  contentFingerprint: string
  capturedAt: string
  updatedAt: string
}

export type AttachmentMeta = {
  id: number
  kind: string
  mime: string
  ext: string
  bytes: number
  name: string
  sha256: string | null
  state?: string
}

export type StoredAttachmentRow = {
  id: number
  itemId: number
  attachmentId: number
  role: InboxAttachmentRole
  state: 'staging' | 'committed' | 'removed'
  name: string
  mime: string
  kind: string
  bytes: number
  sha256: string | null
  extractedText: string | null
  extractStatus: ExtractStatus
  createdAt: string
  committedAt: string | null
}

export type DuplicateCandidate = {
  id: number
  title: string
  status: string
  reasons: Array<'fingerprint' | 'attachment_sha256' | 'similar_text'>
  similarity: number
}

export type EnrichmentProviderInput = {
  item: ItemSnapshot
  attachments: StoredAttachmentRow[]
  existingTags: string[]
  existingProjects: Array<{ id: number; name: string }>
}

export interface EnrichmentProvider {
  readonly mode: EnrichmentMode
  readonly fingerprint: string
  generate(input: EnrichmentProviderInput, signal: AbortSignal): Promise<unknown>
}

export type UrlExtractorPort = (url: string, signal: AbortSignal) => Promise<{
  finalUrl: string
  title: string | null
  text: string
  fetchedAt: string
}>

export interface EnrichmentStore {
  getItem(itemId: number): Promise<ItemSnapshot | undefined>
  getItemTarget(itemId: number): Promise<{ targetKind: string | null; targetId: number | null; status: string } | undefined>
  noteExists(noteId: number): Promise<boolean>
  listExistingTags(): Promise<string[]>
  listActiveProjects(): Promise<Array<{ id: number; name: string }>>
  listSameSpaceItems(spaceKey: string, excludeId: number, limit: number): Promise<Array<{
    id: number; title: string; content: string; status: string; contentFingerprint: string; attachmentShas: string[]
  }>>

  listAttachments(itemId: number): Promise<StoredAttachmentRow[]>
  findAttachmentMeta(attachmentId: number): Promise<AttachmentMeta | undefined>
  listLinkedTasks(params: {
    noteId: number
    limit: number
    cursor?: number
    defaultKeyHash?: string
  }): Promise<LinkedTasksPage>
  listUploadIntents(itemId: number): Promise<InboxUploadIntentView[]>
  findUploadIntent(itemId: number, key: string): Promise<InboxUploadIntentView | undefined>
  upsertPendingUploadIntentInTx(params: {
    itemId: number
    key: string
    fileName: string
    expectedBytes: number
    mime: string
    now: string
  }): Promise<{ intent: InboxUploadIntentView; alreadyCompleted: boolean; existingAttachment?: StoredAttachmentRow }>
  markUploadIntentFailedInTx(itemId: number, key: string, errorCode: string, now: string): Promise<InboxUploadIntentView | undefined>
  cancelUploadIntentInTx(itemId: number, key: string, now: string): Promise<InboxUploadIntentView>
  cancelAllUploadIntentsInTx(itemId: number, includeFailed: boolean, now: string): Promise<{ cancelled: number }>
  expireStaleUploadIntentsInTx(params: { itemId?: number; cutoffIso: string; now: string; excludeKeys?: string[] }): Promise<{ expired: number }>
  attachInTx(params: {
    itemId: number
    attachmentId: number
    role: InboxAttachmentRole
    name: string
    mime: string
    kind: string
    bytes: number
    sha256: string | null
    extractedText: string | null
    extractStatus: ExtractStatus
    intentKey?: string
    now: string
  }): Promise<{ attachment: StoredAttachmentRow; itemVersion: number; replayed?: boolean }>
  recoverAttachmentToNoteInTx(params: {
    itemId: number
    targetNoteId: number
    attachmentId: number
    role: InboxAttachmentRole
    name: string
    mime: string
    kind: string
    bytes: number
    sha256: string | null
    extractedText: string | null
    extractStatus: ExtractStatus
    intentKey?: string
    now: string
  }): Promise<{ attachment: StoredAttachmentRow; noteId: number; noteVersion: number; replayed: boolean }>
  detachInTx(itemId: number, attachmentId: number, now: string): Promise<{ itemVersion: number }>

  findJobById(jobId: number): Promise<InboxEnrichmentView | undefined>
  findJobByIdempotency(keyHash: string): Promise<{ job: InboxEnrichmentView; inputHash: string } | undefined>
  listJobsForItem(itemId: number, limit: number): Promise<InboxEnrichmentView[]>
  createJob(params: {
    itemId: number
    inputVersion: number
    contentHash: string
    mode: EnrichmentMode
    providerFingerprint: string
    status: 'queued' | 'running'
    idempotencyKeyHash: string | null
    idempotencyInputHash: string | null
    batchId: string | null
    now: string
  }): Promise<InboxEnrichmentView>
  markJobRunning(jobId: number, now: string): Promise<InboxEnrichmentView | undefined>
  finishJob(jobId: number, patch: {
    status: 'succeeded' | 'failed' | 'cancelled' | 'stale'
    result: EnrichmentResult | null
    errorCode: string | null
    now: string
  }): Promise<InboxEnrichmentView | undefined>
  retryJob(jobId: number, itemVersion: number, now: string): Promise<InboxEnrichmentView | undefined>
  cancelJob(jobId: number, now: string): Promise<InboxEnrichmentView | undefined>
  pruneItemJobs(itemId: number, keep: number): Promise<void>
  recoverUnfinishedJobs(now: string): Promise<number>
  applyEnrichmentInTx(params: {
    itemId: number
    jobId: number
    expectedItemVersion: number
    expectedJobVersion?: number
    selectedFields: ApplyField[]
    editedValues: Partial<Record<ApplyField, unknown>>
    result: EnrichmentResult
    now: string
  }): Promise<{ item: ItemSnapshot; job: InboxEnrichmentView }>
  saveExtractedText(itemId: number, text: string, titleHint: string | null, expectedVersion: number, now: string): Promise<ItemSnapshot>
}

export type AttachmentBytesReader = (attachmentId: number) => Promise<Uint8Array | null>
export type AttachmentExtractFn = (meta: AttachmentMeta, bytes: Uint8Array | null) => {
  status: ExtractStatus
  text: string
}

export type EnrichmentServiceOptions = {
  store: EnrichmentStore
  hash: (secret: string, kind: 'key' | 'input', value: string) => string
  ownerKey: () => string
  readAttachmentBytes: AttachmentBytesReader
  extractAttachment: AttachmentExtractFn
  providers?: Partial<Record<EnrichmentMode, EnrichmentProvider>>
  urlExtractor?: UrlExtractorPort
  urlExtractEnabled?: () => boolean
  concurrency?: number
  timeoutMs?: number
  maxHistory?: number
  maxAttachmentBytes?: number
}

export const defaultLocalRulesProvider: EnrichmentProvider = {
  mode: 'rules',
  fingerprint: 'local-rules-v1',
  async generate(input) {
    return buildRuleEnrichment({
      item: input.item,
      attachments: input.attachments.map(a => ({
        name: a.name,
        mime: a.mime,
        kind: a.kind,
        extractStatus: a.extractStatus,
        extractedText: a.extractedText,
      })),
      existingTags: input.existingTags,
      existingProjects: input.existingProjects,
    })
  },
}

function toAttachmentView(row: StoredAttachmentRow): InboxAttachmentView {
  return {
    id: row.id,
    itemId: row.itemId,
    attachmentId: row.attachmentId,
    role: row.role,
    state: row.state,
    name: row.name,
    mime: row.mime,
    kind: row.kind,
    bytes: row.bytes,
    sha256: row.sha256,
    url: `/api/inbox/${row.itemId}/attachments/${row.attachmentId}`,
    extractStatus: row.extractStatus,
    extractedPreview: row.extractedText ? row.extractedText.slice(0, 400) : null,
    createdAt: row.createdAt,
    committedAt: row.committedAt,
  }
}

export class InboxEnrichmentService {
  private readonly store: EnrichmentStore
  private readonly providers: Partial<Record<EnrichmentMode, EnrichmentProvider>>
  private readonly concurrency: number
  private readonly timeoutMs: number
  private readonly maxHistory: number
  private readonly maxAttachmentBytes: number
  private readonly queue: number[] = []
  private readonly activeJobs = new Set<number>()
  private readonly activeControllers = new Map<number, AbortController>()
  private readonly pendingResolvers = new Map<number, Array<() => void>>()
  private readonly activeUploads = new Set<string>()
  private runningCount = 0

  constructor(private readonly opts: EnrichmentServiceOptions) {
    this.store = opts.store
    this.providers = { rules: defaultLocalRulesProvider, ...(opts.providers ?? {}) }
    this.concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 3))
    this.timeoutMs = Math.max(50, Math.min(120_000, opts.timeoutMs ?? 15_000))
    this.maxHistory = Math.max(2, opts.maxHistory ?? ENRICHMENT_HISTORY_LIMIT)
    this.maxAttachmentBytes = opts.maxAttachmentBytes ?? MAX_INBOX_ATTACHMENT_BYTES
  }

  async recoverOnStart(): Promise<number> {
    const now = new Date()
    const cutoffIso = new Date(now.getTime() - STALE_UPLOAD_INTENT_TTL_MS).toISOString()
    const recoveredJobs = await this.store.recoverUnfinishedJobs(now.toISOString())
    await this.store.expireStaleUploadIntentsInTx({ cutoffIso, now: now.toISOString() })
    return recoveredJobs
  }

  private activeUploadToken(itemId: number, key: string): string {
    return `${itemId}:${key}`
  }

  markUploadStreamActive(itemId: number, key: string, active: boolean): void {
    const token = this.activeUploadToken(itemId, key)
    if (active) this.activeUploads.add(token)
    else this.activeUploads.delete(token)
  }

  async expireStaleUploadIntents(itemId?: number, ttlMs = STALE_UPLOAD_INTENT_TTL_MS): Promise<number> {
    const now = new Date()
    const cutoffIso = new Date(now.getTime() - Math.max(0, ttlMs)).toISOString()
    const excludeKeys: string[] = []
    if (itemId !== undefined) {
      const prefix = `${itemId}:`
      for (const token of this.activeUploads) {
        if (token.startsWith(prefix)) excludeKeys.push(token.slice(prefix.length))
      }
    }
    const res = await this.store.expireStaleUploadIntentsInTx({
      itemId,
      cutoffIso,
      now: now.toISOString(),
      ...(excludeKeys.length ? { excludeKeys } : {}),
    })
    return res.expired
  }

  async stop(): Promise<void> {
    this.queue.length = 0
    for (const ac of this.activeControllers.values()) ac.abort()
    const inflight = [...this.activeJobs]
    if (inflight.length) {
      await Promise.all(inflight.map(jobId => this.waitForJob(jobId)))
    }
    this.activeControllers.clear()
  }

  private hashKey(action: string, payload: unknown, key?: string) {
    if (key === undefined) return { keyHash: null, inputHash: null }
    if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) invalid()
    const secret = this.opts.ownerKey()
    return {
      keyHash: this.opts.hash(secret, 'key', key),
      inputHash: this.opts.hash(secret, 'input', JSON.stringify([action, payload])),
    }
  }

  async listAttachments(rawItemId: string): Promise<InboxAttachmentView[]> {
    const itemId = id(rawItemId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    const rows = await this.store.listAttachments(itemId)
    return rows.filter(r => r.state !== 'removed').map(toAttachmentView)
  }

  async listLinkedTasks(rawItemId: string, rawQuery: Input): Promise<LinkedTasksPage> {
    const itemId = id(rawItemId)
    if (Object.keys(rawQuery).some(k => k !== 'limit' && k !== 'cursor')) invalid()
    const limit = rawQuery.limit === undefined ? 10 : id(rawQuery.limit)
    if (limit > 50) invalid()
    const cursor = rawQuery.cursor === undefined ? undefined : id(rawQuery.cursor)
    const target = await this.store.getItemTarget(itemId)
    if (!target) throw new NotFoundError('Inbox item unavailable')
    if (target.status !== 'converted' || target.targetKind !== 'note' || !target.targetId) {
      return { items: [], total: 0, nextCursor: null, defaultTaskId: null }
    }
    const defaultKeyHash = this.opts.hash(this.opts.ownerKey(), 'key', defaultFollowUpKey(itemId, target.targetId))
    return this.store.listLinkedTasks({
      noteId: target.targetId,
      limit,
      cursor,
      defaultKeyHash,
    })
  }

  async listAttachmentsWithIntents(rawItemId: string): Promise<{
    items: InboxAttachmentView[]
    uploadIntents: InboxUploadIntentView[]
  }> {
    const itemId = id(rawItemId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    await this.expireStaleUploadIntents(itemId)
    const [rows, uploadIntents] = await Promise.all([
      this.store.listAttachments(itemId),
      this.store.listUploadIntents(itemId),
    ])
    return {
      items: rows.filter(r => r.state !== 'removed').map(toAttachmentView),
      uploadIntents,
    }
  }

  async registerUploadIntents(rawItemId: string, body: Input): Promise<{ items: InboxUploadIntentView[] }> {
    const itemId = id(rawItemId)
    const parsed = validateRegisterUploadIntents(body)
    const now = new Date().toISOString()
    const items: InboxUploadIntentView[] = []
    for (const entry of parsed) {
      const saved = await this.store.upsertPendingUploadIntentInTx({
        itemId,
        key: entry.key,
        fileName: entry.name,
        expectedBytes: entry.bytes,
        mime: entry.mime,
        now,
      })
      items.push(saved.intent)
    }
    return { items }
  }

  async beginUploadIntent(rawItemId: string, params: {
    key: string
    name: string
    bytes: number
    mime: string
  }): Promise<{
    intent: InboxUploadIntentView
    alreadyCompleted: boolean
    existingAttachment?: InboxAttachmentView
    itemVersion?: number
  }> {
    const itemId = id(rawItemId)
    const key = validateIntentKey(params.key)
    const saved = await this.store.upsertPendingUploadIntentInTx({
      itemId,
      key,
      fileName: params.name.slice(0, 255),
      expectedBytes: Math.max(0, Math.min(this.maxAttachmentBytes, Math.floor(params.bytes || 0))),
      mime: params.mime.slice(0, 128).toLowerCase(),
      now: new Date().toISOString(),
    })
    if (saved.alreadyCompleted && saved.existingAttachment) {
      const item = await this.store.getItem(itemId)
      return {
        intent: saved.intent,
        alreadyCompleted: true,
        existingAttachment: toAttachmentView(saved.existingAttachment),
        itemVersion: item?.version ?? 1,
      }
    }
    return { intent: saved.intent, alreadyCompleted: false }
  }

  async failUploadIntent(rawItemId: string, rawKey: string, errorCode: string): Promise<void> {
    try {
      const itemId = id(rawItemId)
      const key = validateIntentKey(rawKey)
      await this.store.markUploadIntentFailedInTx(itemId, key, errorCode.slice(0, 64), new Date().toISOString())
    } catch {
      // Best-effort intent state recording; never mask the underlying upload error.
    }
  }

  async cancelUploadIntent(rawItemId: string, rawKey: string): Promise<InboxUploadIntentView> {
    const itemId = id(rawItemId)
    const key = validateIntentKey(rawKey)
    return this.store.cancelUploadIntentInTx(itemId, key, new Date().toISOString())
  }

  async cancelAllUploadIntents(rawItemId: string, body: Input = {}): Promise<{ ok: true; cancelled: number }> {
    const itemId = id(rawItemId)
    const includeFailed = body.includeFailed !== false
    const res = await this.store.cancelAllUploadIntentsInTx(itemId, includeFailed, new Date().toISOString())
    return { ok: true, cancelled: res.cancelled }
  }

  async assertRecoverableTarget(rawItemId: string, rawTargetNoteId: string | undefined, rawConfirm: string | undefined, rawIntentKey?: string): Promise<{
    itemId: number
    targetNoteId: number
    intentKey?: string
    alreadyCompleted?: { attachment: InboxAttachmentView; noteId: number; replayed: true }
  }> {
    const itemId = id(rawItemId)
    if (rawConfirm !== '1' && rawConfirm !== 'true') {
      throw new ValidationError('Explicit confirmation is required to recover attachment to note')
    }
    const targetNoteId = id(rawTargetNoteId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    const itemRow = await this.store.getItemTarget(itemId)
    if (!itemRow || item.status !== 'converted' || itemRow.targetKind !== 'note' || itemRow.targetId !== targetNoteId) {
      throw new ConflictError('Inbox item is not converted to the specified target note', {
        code: 'target_mismatch',
        includeCode: true,
      })
    }
    if (!(await this.store.noteExists(targetNoteId))) {
      throw new NotFoundError('Target note unavailable')
    }
    const intentKey = rawIntentKey ? validateIntentKey(rawIntentKey) : undefined
    if (intentKey) {
      const existing = await this.store.findUploadIntent(itemId, intentKey)
      if (existing && existing.state === 'completed' && existing.attachmentId) {
        const atts = await this.store.listAttachments(itemId)
        const found = atts.find(a => a.attachmentId === existing.attachmentId && a.state === 'committed')
        if (found) {
          return {
            itemId,
            targetNoteId,
            intentKey,
            alreadyCompleted: { attachment: toAttachmentView(found), noteId: targetNoteId, replayed: true },
          }
        }
      }
    }
    return { itemId, targetNoteId, intentKey }
  }

  async recoverAttachToNote(params: {
    itemId: number
    targetNoteId: number
    attachmentId: number
    intentKey?: string
  }): Promise<{ attachment: InboxAttachmentView; noteId: number; noteVersion: number; recovered: true; replayed: boolean }> {
    const meta = await this.store.findAttachmentMeta(params.attachmentId)
    if (!meta) throw new NotFoundError('Attachment unavailable')
    if (meta.state && meta.state !== 'ready') {
      throw new ConflictError('Attachment upload is not complete')
    }
    if (meta.bytes > this.maxAttachmentBytes) {
      throw new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 })
    }
    const classified = classifyInboxAttachment({
      sniffedMime: meta.mime,
      declaredMime: meta.mime,
      name: meta.name,
    })
    if (!classified.allowed) {
      throw new ValidationError('Unsupported inbox attachment type')
    }
    const bytes = await this.opts.readAttachmentBytes(params.attachmentId)
    const extracted = this.opts.extractAttachment(meta, bytes)
    const saved = await this.store.recoverAttachmentToNoteInTx({
      itemId: params.itemId,
      targetNoteId: params.targetNoteId,
      attachmentId: params.attachmentId,
      role: classified.role,
      name: meta.name,
      mime: classified.normalizedMime,
      kind: classified.kind,
      bytes: meta.bytes,
      sha256: meta.sha256,
      extractedText: extracted.text || null,
      extractStatus: extracted.status,
      intentKey: params.intentKey,
      now: new Date().toISOString(),
    })
    return {
      attachment: toAttachmentView(saved.attachment),
      noteId: saved.noteId,
      noteVersion: saved.noteVersion,
      recovered: true,
      replayed: saved.replayed,
    }
  }

  async attach(rawItemId: string, body: Input, opts?: { intentKey?: string }): Promise<{ attachment: InboxAttachmentView; itemVersion: number; replayed?: boolean }> {
    const itemId = id(rawItemId)
    if (Object.keys(body).some(k => k !== 'attachmentId' && k !== 'role')) invalid()
    const attachmentId = id(body.attachmentId)
    const intentKey = opts?.intentKey ? validateIntentKey(opts.intentKey) : undefined
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    if (item.status !== 'pending') {
      throw new ConflictError('Only pending inbox items can accept attachments', {
        code: 'item_converted',
        includeCode: true,
      })
    }

    const meta = await this.store.findAttachmentMeta(attachmentId)
    if (!meta) throw new NotFoundError('Attachment unavailable')
    if (meta.state && meta.state !== 'ready') {
      throw new ConflictError('Attachment upload is not complete')
    }
    if (meta.bytes > this.maxAttachmentBytes) {
      throw new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 })
    }
    const classified = classifyInboxAttachment({
      sniffedMime: meta.mime,
      declaredMime: meta.mime,
      name: meta.name,
    })
    if (!classified.allowed) {
      throw new ValidationError('Unsupported inbox attachment type')
    }

    const bytes = await this.opts.readAttachmentBytes(attachmentId)
    const extracted = this.opts.extractAttachment(meta, bytes)
    const role: InboxAttachmentRole =
      body.role === 'source' || body.role === 'image' || body.role === 'document'
        ? body.role
        : classified.role
    const saved = await this.store.attachInTx({
      itemId,
      attachmentId,
      role,
      name: meta.name,
      mime: classified.normalizedMime,
      kind: classified.kind,
      bytes: meta.bytes,
      sha256: meta.sha256,
      extractedText: extracted.text || null,
      extractStatus: extracted.status,
      intentKey,
      now: new Date().toISOString(),
    })
    return { attachment: toAttachmentView(saved.attachment), itemVersion: saved.itemVersion, ...(saved.replayed ? { replayed: true } : {}) }
  }

  async detach(rawItemId: string, rawAttachmentId: string): Promise<{ ok: true; itemVersion: number }> {
    const itemId = id(rawItemId)
    const attachmentId = id(rawAttachmentId)
    const saved = await this.store.detachInTx(itemId, attachmentId, new Date().toISOString())
    return { ok: true, itemVersion: saved.itemVersion }
  }

  async assertBelongsToItem(rawItemId: string, rawAttachmentId: string): Promise<InboxAttachmentView> {
    const itemId = id(rawItemId)
    const attachmentId = id(rawAttachmentId)
    const rows = await this.store.listAttachments(itemId)
    const found = rows.find(r => r.attachmentId === attachmentId && r.state !== 'removed')
    if (!found) throw new NotFoundError('Attachment unavailable')
    return toAttachmentView(found)
  }

  async duplicates(rawItemId: string): Promise<{ items: DuplicateCandidate[] }> {
    const itemId = id(rawItemId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    const myAtts = await this.store.listAttachments(itemId)
    const myShas = new Set(myAtts.filter(a => a.state !== 'removed' && a.sha256).map(a => a.sha256!))
    const myTokens = tokenizeForSimilarity(`${item.title} ${item.content}`)
    const others = await this.store.listSameSpaceItems(item.spaceKey, item.id, 200)
    const matches: DuplicateCandidate[] = []
    for (const o of others) {
      const reasons: DuplicateCandidate['reasons'] = []
      if (o.contentFingerprint === item.contentFingerprint) reasons.push('fingerprint')
      if (o.attachmentShas.some(s => myShas.has(s))) reasons.push('attachment_sha256')
      const sim = jaccardSimilarity(myTokens, tokenizeForSimilarity(`${o.title} ${o.content}`))
      if (sim >= 0.45 && !reasons.includes('fingerprint')) reasons.push('similar_text')
      if (reasons.length) {
        matches.push({ id: o.id, title: o.title, status: o.status, reasons, similarity: Number(sim.toFixed(2)) })
      }
    }
    matches.sort((a, b) => b.similarity - a.similarity || b.id - a.id)
    return { items: matches.slice(0, 10) }
  }

  async getForItem(rawItemId: string): Promise<{ latest: InboxEnrichmentView | null; status: string; items: InboxEnrichmentView[] }> {
    const itemId = id(rawItemId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    const items = await this.store.listJobsForItem(itemId, this.maxHistory)
    const latest = items[0] ?? null
    return { latest, status: latest ? latest.status : 'not_requested', items }
  }

  async getJob(rawItemId: string, rawJobId: string): Promise<InboxEnrichmentView> {
    const itemId = id(rawItemId)
    const jobId = id(rawJobId)
    const job = await this.store.findJobById(jobId)
    if (!job || job.itemId !== itemId) throw new NotFoundError('Enrichment job unavailable')
    return job
  }

  async requestEnrichment(
    rawItemId: string,
    body: Input,
    headerKey?: string,
  ): Promise<{ job: InboxEnrichmentView; replayed: boolean }> {
    const itemId = id(rawItemId)
    const allowed = ['version', 'mode', 'key', 'sync']
    if (Object.keys(body).some(k => !allowed.includes(k))) invalid()
    const mode = (body.mode ?? 'rules') as EnrichmentMode
    if (!(ENRICHMENT_MODES as readonly string[]).includes(mode)) invalid()
    const provider = this.providers[mode]
    if (!provider) {
      throw new ForbiddenError(`Enrichment mode "${mode}" is disabled or not configured`)
    }
    const sync = body.sync === true
    if (body.sync !== undefined && typeof body.sync !== 'boolean') invalid()
    const key = (typeof body.key === 'string' ? body.key : undefined) ?? headerKey
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can be enriched')
    if (body.version !== undefined && id(body.version) !== item.version) {
      throw new ConflictError('Inbox item changed. Refresh before generating suggestions.')
    }

    const { keyHash, inputHash } = this.hashKey('inbox_enrich', [itemId, item.version, mode], key)
    if (keyHash) {
      const prior = await this.store.findJobByIdempotency(keyHash)
      if (prior) {
        if (prior.inputHash !== inputHash) throw new ConflictError('Idempotency key reused')
        return { job: prior.job, replayed: true }
      }
    }

    const atts = await this.store.listAttachments(itemId)
    const contentHash = contentHashForEnrichment(item, atts)
    const now = new Date().toISOString()
    const job = await this.store.createJob({
      itemId,
      inputVersion: item.version,
      contentHash,
      mode,
      providerFingerprint: provider.fingerprint,
      status: 'queued',
      idempotencyKeyHash: keyHash,
      idempotencyInputHash: inputHash,
      batchId: null,
      now,
    })
    await this.store.pruneItemJobs(itemId, this.maxHistory)
    this.enqueue(job.id)
    if (sync) {
      await this.waitForJob(job.id)
      const finished = await this.store.findJobById(job.id)
      return { job: finished ?? job, replayed: false }
    }
    return { job, replayed: false }
  }

  async requestBatch(body: Input, headerKey?: string): Promise<{
    batchId: string
    jobs: InboxEnrichmentView[]
    rejected: Array<{ itemId: number; code: string }>
  }> {
    const parsed = validateBatchEnrichmentInput(body)
    const provider = this.providers[parsed.mode]
    if (!provider) {
      throw new ForbiddenError(`Enrichment mode "${parsed.mode}" is disabled or not configured`)
    }
    const batchKey = parsed.key ?? headerKey
    const batchId = batchKey ? `batch-${this.opts.hash(this.opts.ownerKey(), 'key', batchKey).slice(0, 16)}` : randomUUID()
    const jobs: InboxEnrichmentView[] = []
    const rejected: Array<{ itemId: number; code: string }> = []
    const now = new Date().toISOString()

    for (const itemId of parsed.itemIds) {
      const item = await this.store.getItem(itemId)
      if (!item) { rejected.push({ itemId, code: 'not_found' }); continue }
      if (item.status !== 'pending') { rejected.push({ itemId, code: 'not_pending' }); continue }
      const itemKey = batchKey ? `${batchKey}:${itemId}` : undefined
      const { keyHash, inputHash } = this.hashKey('inbox_enrich_batch', [itemId, item.version, parsed.mode], itemKey)
      if (keyHash) {
        const prior = await this.store.findJobByIdempotency(keyHash)
        if (prior) {
          if (prior.inputHash !== inputHash) { rejected.push({ itemId, code: 'key_conflict' }); continue }
          // Never re-execute already succeeded jobs on batch replay
          jobs.push(prior.job)
          continue
        }
      }
      const atts = await this.store.listAttachments(itemId)
      const contentHash = contentHashForEnrichment(item, atts)
      const job = await this.store.createJob({
        itemId,
        inputVersion: item.version,
        contentHash,
        mode: parsed.mode,
        providerFingerprint: provider.fingerprint,
        status: 'queued',
        idempotencyKeyHash: keyHash,
        idempotencyInputHash: inputHash,
        batchId,
        now,
      })
      await this.store.pruneItemJobs(itemId, this.maxHistory)
      jobs.push(job)
      this.enqueue(job.id)
    }
    return { batchId, jobs, rejected }
  }

  async cancel(rawItemId: string, rawJobId: string): Promise<InboxEnrichmentView> {
    const job = await this.getJob(rawItemId, rawJobId)
    if (job.status === 'cancelled') return job
    if (job.status !== 'queued' && job.status !== 'running') {
      throw new ConflictError(`Cannot cancel enrichment in status ${job.status}`)
    }
    const qIdx = this.queue.indexOf(job.id)
    if (qIdx >= 0) this.queue.splice(qIdx, 1)
    const ac = this.activeControllers.get(job.id)
    if (ac) ac.abort()
    const updated = await this.store.cancelJob(job.id, new Date().toISOString())
    this.notifyWaiters(job.id)
    if (!updated) throw new ConflictError('Enrichment job state changed')
    return updated
  }

  async retry(rawItemId: string, rawJobId: string): Promise<InboxEnrichmentView> {
    const job = await this.getJob(rawItemId, rawJobId)
    if (job.status === 'succeeded') {
      throw new ConflictError('Succeeded enrichment cannot be retried')
    }
    if (job.status !== 'failed' && job.status !== 'cancelled') {
      throw new ConflictError(`Cannot retry enrichment in status ${job.status}`)
    }
    const item = await this.store.getItem(job.itemId)
    if (!item || item.status !== 'pending') throw new ConflictError('Inbox item is no longer pending')
    if (job.inputVersion !== item.version) {
      throw new ConflictError('Inbox item changed; generate a new suggestion instead')
    }
    const updated = await this.store.retryJob(job.id, item.version, new Date().toISOString())
    if (!updated) throw new ConflictError('Enrichment job cannot be retried')
    this.enqueue(updated.id)
    return updated
  }

  async apply(rawItemId: string, rawJobId: string, body: Input): Promise<{ item: ItemSnapshot; enrichment: InboxEnrichmentView }> {
    const itemId = id(rawItemId)
    const jobId = id(rawJobId)
    const parsed = validateApplyInput(body)
    const job = await this.getJob(rawItemId, rawJobId)
    if (job.status !== 'succeeded' || !job.result) {
      throw new ConflictError(`Cannot apply enrichment in status ${job.status}`)
    }
    if (parsed.jobVersion !== undefined && parsed.jobVersion !== job.version) {
      throw new ConflictError('Enrichment version changed. Refresh before applying.')
    }
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can apply suggestions')
    if (item.version !== parsed.version || job.inputVersion !== item.version) {
      throw new ConflictError('Inbox item changed. Refresh before applying.')
    }
    const saved = await this.store.applyEnrichmentInTx({
      itemId,
      jobId,
      expectedItemVersion: parsed.version,
      expectedJobVersion: parsed.jobVersion,
      selectedFields: parsed.selectedFields,
      editedValues: parsed.editedValues,
      result: job.result,
      now: new Date().toISOString(),
    })
    return { item: saved.item, enrichment: saved.job }
  }

  async extractUrl(rawItemId: string, body: Input): Promise<{ item: ItemSnapshot; extractedLength: number }> {
    if (!this.opts.urlExtractEnabled?.() || !this.opts.urlExtractor) {
      throw new ForbiddenError('URL extraction is disabled by default')
    }
    const itemId = id(rawItemId)
    const item = await this.store.getItem(itemId)
    if (!item) throw new NotFoundError('Inbox item unavailable')
    if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can extract URL content')
    const expectedVersion = id(body.version)
    if (expectedVersion !== item.version) throw new ConflictError('Inbox item changed. Refresh before extracting.')
    const targetUrl = typeof body.url === 'string' && body.url ? body.url : item.sourceUrl
    if (!targetUrl) throw new ValidationError('No source URL available')
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 8_000)
    timer.unref?.()
    try {
      const extracted = await this.opts.urlExtractor(targetUrl, ac.signal)
      const updated = await this.store.saveExtractedText(
        itemId,
        extracted.text,
        extracted.title,
        expectedVersion,
        new Date().toISOString(),
      )
      return { item: updated, extractedLength: extracted.text.length }
    } finally {
      clearTimeout(timer)
    }
  }

  private enqueue(jobId: number) {
    if (!this.queue.includes(jobId)) this.queue.push(jobId)
    this.drain()
  }

  private drain() {
    while (this.runningCount < this.concurrency && this.queue.length > 0) {
      const nextId = this.queue.shift()!
      this.activeJobs.add(nextId)
      this.runningCount++
      void this.execute(nextId).finally(() => {
        this.activeJobs.delete(nextId)
        this.runningCount--
        this.notifyWaiters(nextId)
        this.drain()
      })
    }
  }

  private notifyWaiters(jobId: number) {
    const waiters = this.pendingResolvers.get(jobId)
    if (!waiters) return
    this.pendingResolvers.delete(jobId)
    for (const resolve of waiters) resolve()
  }

  waitForJob(jobId: number): Promise<void> {
    if (!this.queue.includes(jobId) && !this.activeJobs.has(jobId) && !this.activeControllers.has(jobId)) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      const list = this.pendingResolvers.get(jobId)
      if (list) list.push(resolve)
      else this.pendingResolvers.set(jobId, [resolve])
    })
  }

  private async execute(jobId: number) {
    const now = new Date().toISOString()
    const claimed = await this.store.markJobRunning(jobId, now)
    if (!claimed) return
    const item = await this.store.getItem(claimed.itemId)
    if (!item || item.status !== 'pending' || item.version !== claimed.inputVersion) {
      await this.store.finishJob(jobId, { status: 'stale', result: null, errorCode: 'input_changed', now: new Date().toISOString() })
      return
    }
    const provider = this.providers[claimed.mode]
    if (!provider) {
      await this.store.finishJob(jobId, { status: 'failed', result: null, errorCode: 'provider_unavailable', now: new Date().toISOString() })
      return
    }

    const ac = new AbortController()
    this.activeControllers.set(jobId, ac)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort()
    }, this.timeoutMs)
    timer.unref?.()

    try {
      const [attachments, existingTags, existingProjects] = await Promise.all([
        this.store.listAttachments(item.id),
        this.store.listExistingTags(),
        this.store.listActiveProjects(),
      ])
      const rawResult = await new Promise<unknown>((resolve, reject) => {
        if (ac.signal.aborted) { reject(new Error('aborted')); return }
        const onAbort = () => reject(new Error('aborted'))
        ac.signal.addEventListener('abort', onAbort, { once: true })
        Promise.resolve(provider.generate({
          item,
          attachments: attachments.filter(a => a.state !== 'removed'),
          existingTags,
          existingProjects,
        }, ac.signal)).then(
          val => { ac.signal.removeEventListener('abort', onAbort); resolve(val) },
          err => { ac.signal.removeEventListener('abort', onAbort); reject(err) },
        )
      })
      if (ac.signal.aborted) {
        if (timedOut) {
          await this.store.finishJob(jobId, { status: 'failed', result: null, errorCode: 'timeout', now: new Date().toISOString() })
        }
        return
      }
      const allowedSources = new Set<string>([
        'content', 'url', 'attachment',
        ...attachments.filter(a => a.state !== 'removed').map(a => (a.name || 'attachment').slice(0, 200)),
      ])
      const knownProjectIds = new Set(existingProjects.map(p => p.id))
      const validated = validateEnrichmentResult(rawResult, {
        sourceUrl: item.sourceUrl,
        capturedAt: item.capturedAt,
        knownProjectIds,
        allowedSourceLabels: allowedSources,
      })

      // Re-check item version right before committing result
      const latestItem = await this.store.getItem(item.id)
      if (!latestItem || latestItem.status !== 'pending' || latestItem.version !== claimed.inputVersion) {
        await this.store.finishJob(jobId, { status: 'stale', result: null, errorCode: 'input_changed', now: new Date().toISOString() })
        return
      }
      await this.store.finishJob(jobId, {
        status: 'succeeded',
        result: validated,
        errorCode: null,
        now: new Date().toISOString(),
      })
    } catch (err) {
      const code = timedOut
        ? 'timeout'
        : ac.signal.aborted
          ? 'cancelled'
          : err instanceof ValidationError
            ? 'invalid_result'
            : 'provider_error'
      if (code === 'cancelled') return
      await this.store.finishJob(jobId, { status: 'failed', result: null, errorCode: code, now: new Date().toISOString() })
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(jobId)
    }
  }
}

export type { AppliedRecord }
