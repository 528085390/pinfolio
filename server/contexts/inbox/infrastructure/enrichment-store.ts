import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, NotFoundError, ValidationError } from '../../../shared/domain/errors.js'
import { withProbeResponse } from '../../monitoring/infrastructure/outbound-dispatcher.js'
import { ProbeBlocked } from '../../monitoring/infrastructure/probe-target.js'
import { id, parseTags, type Input } from '../domain/inbox.js'
import {
  APPLY_FIELDS,
  contentHashForEnrichment,
  extractPdfTextBounded,
  extractPlainTextBounded,
  stripHtmlToText,
  type AppliedRecord,
  type EnrichmentResult,
  type InboxEnrichmentView,
} from '../domain/enrichment.js'
import type {
  AttachmentExtractFn,
  AttachmentMeta,
  EnrichmentStore,
  ItemSnapshot,
  StoredAttachmentRow,
  UrlExtractorPort,
} from '../application/enrichment.js'

type Value = string | number | null
type Rows = readonly Input[]
type Statement = { sql: string; args: Value[] }
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => new Date(v as string).toISOString()

function parseJson<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback
  if (typeof v === 'string') {
    try { return JSON.parse(v) as T } catch { return fallback }
  }
  return v as T
}

function mapItem(row: Input): ItemSnapshot {
  return {
    id: id(row.id),
    title: String(row.title),
    content: String(row.content),
    sourceType: String(row.source_type),
    sourceUrl: row.source_url ? String(row.source_url) : null,
    priority: String(row.priority),
    tags: parseTags(row.tags),
    status: String(row.status),
    version: id(row.version),
    spaceKey: String(row.space_key),
    contentFingerprint: String(row.content_fingerprint),
    capturedAt: iso(row.captured_at),
    updatedAt: iso(row.updated_at),
  }
}

function mapAttachment(row: Input): StoredAttachmentRow {
  return {
    id: id(row.id),
    itemId: id(row.item_id),
    attachmentId: id(row.attachment_id),
    role: row.role as StoredAttachmentRow['role'],
    state: row.state as StoredAttachmentRow['state'],
    name: String(row.name ?? ''),
    mime: String(row.mime ?? ''),
    kind: String(row.kind ?? 'file'),
    bytes: Number(row.bytes ?? 0),
    sha256: row.sha256 ? String(row.sha256) : null,
    extractedText: row.extracted_text ? String(row.extracted_text) : null,
    extractStatus: row.extract_status as StoredAttachmentRow['extractStatus'],
    createdAt: iso(row.created_at),
    committedAt: row.committed_at ? iso(row.committed_at) : null,
  }
}

function mapJob(row: Input): InboxEnrichmentView {
  return {
    id: id(row.id),
    itemId: id(row.item_id),
    inputVersion: id(row.input_version),
    contentHash: String(row.content_hash),
    mode: row.mode as InboxEnrichmentView['mode'],
    providerFingerprint: String(row.provider_fingerprint),
    status: row.status as InboxEnrichmentView['status'],
    version: id(row.version),
    attempts: Number(row.attempts ?? 0),
    result: parseJson<EnrichmentResult | null>(row.result_json, null),
    applied: parseJson<AppliedRecord[]>(row.applied_json, []),
    errorCode: row.error_code ? String(row.error_code) : null,
    batchId: row.batch_id ? String(row.batch_id) : null,
    createdAt: iso(row.created_at),
    startedAt: row.started_at ? iso(row.started_at) : null,
    finishedAt: row.finished_at ? iso(row.finished_at) : null,
    updatedAt: iso(row.updated_at),
  }
}

export const defaultExtractAttachment: AttachmentExtractFn = (meta, bytes) => {
  if (meta.mime.startsWith('image/')) return { status: 'needs_review', text: '' }
  if (!bytes || !bytes.byteLength) return { status: 'none', text: '' }
  if (meta.mime === 'application/pdf') {
    const res = extractPdfTextBounded(bytes)
    return { status: res.status, text: res.text }
  }
  if (meta.mime === 'text/plain' || meta.mime === 'text/markdown' || /\.(txt|md|markdown)$/i.test(meta.name)) {
    return extractPlainTextBounded(bytes)
  }
  return { status: 'unsupported', text: '' }
}

type Step = Statement
type Steps<T> = Generator<Step, T, Rows>

function* attachSteps(pg: boolean, p: Parameters<EnrichmentStore['attachInTx']>[0]): Steps<{ attachment: StoredAttachmentRow; itemVersion: number }> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [item] = yield query('SELECT id, status, version FROM inbox_items WHERE id=?' + lock, p.itemId)
  if (!item) throw new NotFoundError('Inbox item unavailable')
  if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can accept attachments')
  const [existing] = yield query(
    'SELECT * FROM inbox_attachments WHERE item_id=? AND attachment_id=?' + lock,
    p.itemId, p.attachmentId,
  )
  let row: Input
  if (existing) {
    if (existing.state === 'committed') throw new ConflictError('Attachment already committed')
    const [updated] = yield query(
      `UPDATE inbox_attachments SET role=?, state='staging', name=?, mime=?, kind=?, bytes=?, sha256=?,
       extracted_text=?, extract_status=?, committed_at=NULL WHERE id=? RETURNING *`,
      p.role, p.name, p.mime, p.kind, p.bytes, p.sha256, p.extractedText, p.extractStatus, id(existing.id),
    )
    row = updated
  } else {
    const [inserted] = yield query(
      `INSERT INTO inbox_attachments(item_id,attachment_id,role,state,name,mime,kind,bytes,sha256,
       extracted_text,extract_status,created_at,committed_at)
       VALUES(?,?,?,'staging',?,?,?,?,?,?,?,?,NULL) RETURNING *`,
      p.itemId, p.attachmentId, p.role, p.name, p.mime, p.kind, p.bytes, p.sha256,
      p.extractedText, p.extractStatus, p.now,
    )
    row = inserted
  }
  const [bumped] = yield query(
    'UPDATE inbox_items SET version=version+1, updated_at=? WHERE id=? RETURNING version',
    p.now, p.itemId,
  )
  yield query(
    `UPDATE inbox_enrichments SET status='stale', version=version+1, updated_at=?
     WHERE item_id=? AND status IN ('queued','running','succeeded')`,
    p.now, p.itemId,
  )
  return { attachment: mapAttachment(row), itemVersion: id(bumped.version) }
}

function* detachSteps(pg: boolean, itemId: number, attachmentId: number, now: string): Steps<{ itemVersion: number }> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [item] = yield query('SELECT id, status, version FROM inbox_items WHERE id=?' + lock, itemId)
  if (!item) throw new NotFoundError('Inbox item unavailable')
  if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can detach attachments')
  const [att] = yield query(
    'SELECT id, state FROM inbox_attachments WHERE item_id=? AND attachment_id=?' + lock,
    itemId, attachmentId,
  )
  if (!att || att.state === 'removed') throw new NotFoundError('Attachment unavailable')
  if (att.state === 'committed') throw new ConflictError('Committed attachment cannot be detached')
  yield query("UPDATE inbox_attachments SET state='removed' WHERE id=?", id(att.id))
  const [bumped] = yield query(
    'UPDATE inbox_items SET version=version+1, updated_at=? WHERE id=? RETURNING version',
    now, itemId,
  )
  yield query(
    `UPDATE inbox_enrichments SET status='stale', version=version+1, updated_at=?
     WHERE item_id=? AND status IN ('queued','running','succeeded')`,
    now, itemId,
  )
  return { itemVersion: id(bumped.version) }
}

function* applySteps(pg: boolean, p: Parameters<EnrichmentStore['applyEnrichmentInTx']>[0]): Steps<{ item: ItemSnapshot; job: InboxEnrichmentView }> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [item] = yield query('SELECT * FROM inbox_items WHERE id=?' + lock, p.itemId)
  if (!item) throw new NotFoundError('Inbox item unavailable')
  if (item.status !== 'pending') throw new ConflictError('Only pending inbox items can apply suggestions')
  if (id(item.version) !== p.expectedItemVersion) {
    throw new ConflictError('Inbox item changed. Refresh before applying.')
  }
  const [job] = yield query('SELECT * FROM inbox_enrichments WHERE id=? AND item_id=?' + lock, p.jobId, p.itemId)
  if (!job) throw new NotFoundError('Enrichment job unavailable')
  if (job.status !== 'succeeded') throw new ConflictError(`Cannot apply enrichment in status ${job.status}`)
  if (id(job.input_version) !== id(item.version)) {
    throw new ConflictError('Inbox enrichment is stale for current item version')
  }
  if (p.expectedJobVersion !== undefined && id(job.version) !== p.expectedJobVersion) {
    throw new ConflictError('Enrichment version changed. Refresh before applying.')
  }

  const selected = new Set(p.selectedFields)
  const nextTitle = selected.has('title')
    ? String(p.editedValues.title ?? p.result.suggestedTitle ?? item.title).trim() || String(item.title)
    : String(item.title)
  const existingTags = parseTags(item.tags)
  const nextTags = selected.has('tags')
    ? (Array.isArray(p.editedValues.tags) ? p.editedValues.tags as string[] : p.result.suggestedTags)
    : existingTags
  const nextPriority = selected.has('priority') && typeof p.editedValues.priority === 'string'
    ? p.editedValues.priority
    : String(item.priority)
  const nextContent = selected.has('summary')
    ? (() => {
      const summary = String(p.editedValues.summary ?? p.result.suggestedSummary ?? '').trim()
      const original = String(item.content)
      if (!summary) return original
      if (original.includes(summary)) return original
      return original ? `${original}\n\n---\n${summary}` : summary
    })()
    : String(item.content)

  const [updatedItem] = yield query(
    `UPDATE inbox_items SET title=?, content=?, tags=?, priority=?, version=version+1, updated_at=?
     WHERE id=? AND version=? AND status='pending' RETURNING *`,
    nextTitle, nextContent, JSON.stringify(nextTags), nextPriority, p.now, p.itemId, p.expectedItemVersion,
  )
  if (!updatedItem) throw new ConflictError('Inbox item changed. Refresh before applying.')

  const appliedHistory = parseJson<AppliedRecord[]>(job.applied_json, [])
  const record: AppliedRecord = {
    appliedAt: p.now,
    selectedFields: p.selectedFields,
    editedValues: p.editedValues,
    rejectedFields: APPLY_FIELDS.filter(f => !selected.has(f)),
    itemVersionBefore: p.expectedItemVersion,
    itemVersionAfter: id(updatedItem.version),
  }
  appliedHistory.push(record)

  const attRows = yield query("SELECT attachment_id, sha256, state FROM inbox_attachments WHERE item_id=? AND state<>'removed'", p.itemId)
  const newContentHash = contentHashForEnrichment(
    {
      title: String(updatedItem.title),
      content: String(updatedItem.content),
      sourceUrl: updatedItem.source_url ? String(updatedItem.source_url) : null,
      tags: parseTags(updatedItem.tags),
      priority: String(updatedItem.priority),
    },
    attRows.map(a => ({
      attachmentId: id(a.attachment_id),
      sha256: a.sha256 ? String(a.sha256) : null,
      state: String(a.state),
    })),
  )

  const [updatedJob] = yield query(
    `UPDATE inbox_enrichments SET input_version=?, content_hash=?, applied_json=?, updated_at=?, version=version+1
     WHERE id=? RETURNING *`,
    id(updatedItem.version), newContentHash, JSON.stringify(appliedHistory), p.now, p.jobId,
  )
  yield query(
    `UPDATE inbox_enrichments SET status='stale', version=version+1, updated_at=?
     WHERE item_id=? AND id<>? AND status IN ('queued','running','succeeded')`,
    p.now, p.itemId, p.jobId,
  )
  return { item: mapItem(updatedItem), job: mapJob(updatedJob) }
}

function* saveExtractedSteps(
  pg: boolean,
  itemId: number,
  text: string,
  titleHint: string | null,
  expectedVersion: number,
  now: string,
): Steps<ItemSnapshot> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [item] = yield query('SELECT * FROM inbox_items WHERE id=?' + lock, itemId)
  if (!item) throw new NotFoundError('Inbox item unavailable')
  if (item.status !== 'pending' || id(item.version) !== expectedVersion) {
    throw new ConflictError('Inbox item changed. Refresh before continuing.')
  }
  const original = String(item.content)
  const nextContent = original.includes(text.slice(0, 80)) ? original : [original, text].filter(Boolean).join('\n\n').slice(0, 16000)
  const nextTitle = titleHint && String(item.title).trim().length <= 4 ? titleHint.slice(0, 200) : String(item.title)
  const [updated] = yield query(
    `UPDATE inbox_items SET title=?, content=?, version=version+1, updated_at=?
     WHERE id=? AND version=? AND status='pending' RETURNING *`,
    nextTitle, nextContent, now, itemId, expectedVersion,
  )
  if (!updated) throw new ConflictError('Inbox item changed. Refresh before continuing.')
  yield query(
    `UPDATE inbox_enrichments SET status='stale', version=version+1, updated_at=?
     WHERE item_id=? AND status IN ('queued','running','succeeded')`,
    now, itemId,
  )
  return mapItem(updated)
}

function buildStore(
  pg: boolean,
  run: (stmt: Statement) => Promise<Rows>,
  runSteps: <T>(gen: () => Steps<T>) => Promise<T>,
): EnrichmentStore {
  const jsonParam = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v))

  return {
    async getItem(itemId) {
      const [row] = await run(query('SELECT * FROM inbox_items WHERE id=?', itemId))
      return row && mapItem(row)
    },
    async listExistingTags() {
      const rows = await run(query('SELECT name FROM tags ORDER BY id ASC LIMIT 200'))
      return rows.map(r => String(r.name))
    },
    async listActiveProjects() {
      const rows = await run(query(
        'SELECT id, name FROM projects WHERE ' + (pg ? 'NOT archived' : 'archived=0') + ' ORDER BY id DESC LIMIT 100',
      ))
      return rows.map(r => ({ id: id(r.id), name: String(r.name) }))
    },
    async listSameSpaceItems(spaceKey, excludeId, limit) {
      const rows = await run(query(
        'SELECT id, title, content, status, content_fingerprint FROM inbox_items WHERE space_key=? AND id<>? ORDER BY id DESC LIMIT ?',
        spaceKey, excludeId, limit,
      ))
      const result = []
      for (const r of rows) {
        const oid = id(r.id)
        const atts = await run(query(
          "SELECT sha256 FROM inbox_attachments WHERE item_id=? AND state<>'removed' AND sha256 IS NOT NULL",
          oid,
        ))
        result.push({
          id: oid,
          title: String(r.title),
          content: String(r.content),
          status: String(r.status),
          contentFingerprint: String(r.content_fingerprint),
          attachmentShas: atts.map(a => String(a.sha256)),
        })
      }
      return result
    },
    async listAttachments(itemId) {
      const rows = await run(query('SELECT * FROM inbox_attachments WHERE item_id=? ORDER BY id ASC', itemId))
      return rows.map(mapAttachment)
    },
    async findAttachmentMeta(attachmentId): Promise<AttachmentMeta | undefined> {
      const [row] = await run(query(
        'SELECT id, kind, mime, ext, bytes, name, sha256' + (pg ? ', state' : '') + ' FROM attachments WHERE id=?',
        attachmentId,
      ))
      if (!row) return undefined
      return {
        id: id(row.id),
        kind: String(row.kind),
        mime: String(row.mime),
        ext: String(row.ext),
        bytes: Number(row.bytes),
        name: String(row.name ?? ''),
        sha256: row.sha256 ? String(row.sha256) : null,
        state: row.state ? String(row.state) : 'ready',
      }
    },
    attachInTx: p => runSteps(() => attachSteps(pg, p)),
    detachInTx: (itemId, attachmentId, now) => runSteps(() => detachSteps(pg, itemId, attachmentId, now)),
    async findJobById(jobId) {
      const [row] = await run(query('SELECT * FROM inbox_enrichments WHERE id=?', jobId))
      return row && mapJob(row)
    },
    async findJobByIdempotency(keyHash) {
      const [row] = await run(query('SELECT * FROM inbox_enrichments WHERE idempotency_key_hash=?', keyHash))
      if (!row) return undefined
      return { job: mapJob(row), inputHash: String(row.idempotency_input_hash) }
    },
    async listJobsForItem(itemId, limit) {
      const rows = await run(query('SELECT * FROM inbox_enrichments WHERE item_id=? ORDER BY id DESC LIMIT ?', itemId, limit))
      return rows.map(mapJob)
    },
    async createJob(p) {
      const [row] = await run(query(
        `INSERT INTO inbox_enrichments(item_id,input_version,content_hash,mode,provider_fingerprint,status,
         version,attempts,result_json,applied_json,error_code,idempotency_key_hash,idempotency_input_hash,
         batch_id,created_at,started_at,finished_at,updated_at)
         VALUES(?,?,?,?,?,?,1,0,NULL,'[]',NULL,?,?,?,?,NULL,NULL,?) RETURNING *`,
        p.itemId, p.inputVersion, p.contentHash, p.mode, p.providerFingerprint, p.status,
        p.idempotencyKeyHash, p.idempotencyInputHash, p.batchId, p.now, p.now,
      ))
      return mapJob(row)
    },
    async markJobRunning(jobId, now) {
      const [row] = await run(query(
        `UPDATE inbox_enrichments SET status='running', attempts=attempts+1, started_at=?, updated_at=?, version=version+1
         WHERE id=? AND status='queued' RETURNING *`,
        now, now, jobId,
      ))
      return row && mapJob(row)
    },
    async finishJob(jobId, patch) {
      const [row] = await run(query(
        `UPDATE inbox_enrichments SET status=?, result_json=?, error_code=?, finished_at=?, updated_at=?, version=version+1
         WHERE id=? AND status IN ('queued','running') RETURNING *`,
        patch.status, jsonParam(patch.result), patch.errorCode, patch.now, patch.now, jobId,
      ))
      return row && mapJob(row)
    },
    async retryJob(jobId, itemVersion, now) {
      const [row] = await run(query(
        `UPDATE inbox_enrichments SET status='queued', error_code=NULL, finished_at=NULL, updated_at=?, version=version+1
         WHERE id=? AND status IN ('failed','cancelled') AND input_version=? RETURNING *`,
        now, jobId, itemVersion,
      ))
      return row && mapJob(row)
    },
    async cancelJob(jobId, now) {
      const [row] = await run(query(
        `UPDATE inbox_enrichments SET status='cancelled', error_code='cancelled', finished_at=?, updated_at=?, version=version+1
         WHERE id=? AND status IN ('queued','running') RETURNING *`,
        now, now, jobId,
      ))
      return row && mapJob(row)
    },
    async pruneItemJobs(itemId, keep) {
      const rows = await run(query(
        "SELECT id FROM inbox_enrichments WHERE item_id=? AND status NOT IN ('queued','running') ORDER BY id DESC",
        itemId,
      ))
      if (rows.length <= keep) return
      const dropIds = rows.slice(keep).map(r => id(r.id))
      for (const dropId of dropIds) {
        await run(query("DELETE FROM inbox_enrichments WHERE id=? AND status NOT IN ('queued','running')", dropId))
      }
    },
    async recoverUnfinishedJobs(now) {
      const rows = await run(query(
        `UPDATE inbox_enrichments SET status='failed', error_code='interrupted_by_restart', finished_at=?, updated_at=?, version=version+1
         WHERE status IN ('queued','running') RETURNING id`,
        now, now,
      ))
      return rows.length
    },
    applyEnrichmentInTx: p => runSteps(() => applySteps(pg, p)),
    saveExtractedText: (itemId, text, titleHint, expectedVersion, now) =>
      runSteps(() => saveExtractedSteps(pg, itemId, text, titleHint, expectedVersion, now)),
  }
}

export function sqliteEnrichmentStore(
  run: (sql: string, args: Value[]) => Rows,
  transaction: <T>(fn: () => T) => T,
): EnrichmentStore {
  return buildStore(
    false,
    async s => run(s.sql, s.args),
    async <T>(gen: () => Steps<T>) => transaction(() => {
      const steps = gen()
      let next = steps.next()
      while (!next.done) {
        const s = next.value
        next = steps.next(run(s.sql, s.args))
      }
      return next.value
    }),
  )
}

export function pgEnrichmentStore(uow: UnitOfWork & QueryExecutor): EnrichmentStore {
  const exec = async ({ sql, args }: Statement) => {
    let i = 0
    return (await uow.query(sql.replace(/\?/g, () => '$' + ++i), args)).rows
  }
  return buildStore(true, exec, <T>(gen: () => Steps<T>) => uow.withTransaction(async () => {
    const steps = gen()
    let next = steps.next()
    while (!next.done) {
      next = steps.next(await exec(next.value))
    }
    return next.value
  }))
}

/**
 * 可选网页正文提取器（默认关闭）。
 * 严格 HTTP(S)、无 Cookie、逐跳校验 DNS/私网/localhost/云元数据（复用 withProbeResponse）、限制响应体与时间。
 */
export const createSafeUrlExtractor = (maxBytes = 512 * 1024, maxHops = 3): UrlExtractorPort => async (rawUrl, signal) => {
  let current = rawUrl
  for (let hop = 0; hop <= maxHops; hop++) {
    let parsed: URL
    try { parsed = new URL(current) } catch { throw new ValidationError('Invalid URL') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new ProbeBlocked()
    }
    const result = await withProbeResponse(
      current,
      {
        method: 'GET',
        signal,
        headers: {
          'User-Agent': 'Pinfolio-Inbox/1.0',
          'Accept': 'text/html, text/plain;q=0.9, application/xhtml+xml;q=0.8',
        },
      },
      async res => {
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location')
          if (!loc) throw new ValidationError('Redirect missing location')
          return { redirect: new URL(loc, current).toString() }
        }
        if (res.status < 200 || res.status >= 300) {
          throw new ValidationError(`Remote returned HTTP ${res.status}`)
        }
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        if (!ct.includes('text/html') && !ct.includes('text/plain') && !ct.includes('application/xhtml+xml')) {
          throw new ValidationError('Unsupported remote content type')
        }
        const reader = res.body?.getReader()
        if (!reader) return { body: '' }
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const part = await reader.read()
          if (part.done) break
          total += part.value.byteLength
          if (total > maxBytes) {
            void reader.cancel().catch(() => {})
            break
          }
          chunks.push(part.value)
        }
        const buf = Buffer.concat(chunks)
        const html = buf.toString('utf8')
        const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
        const title = titleMatch ? stripHtmlToText(titleMatch[1], 200) : null
        const text = ct.includes('text/plain') ? html.trim().slice(0, 8000) : stripHtmlToText(html, 8000)
        return { body: text, title }
      },
    )
    if ('redirect' in result && result.redirect) {
      current = result.redirect
      continue
    }
    return {
      finalUrl: current,
      title: result.title ?? null,
      text: result.body ?? '',
      fetchedAt: new Date().toISOString(),
    }
  }
  throw new ValidationError('Too many redirects')
}
