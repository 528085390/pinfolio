import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { DomainError, ValidationError } from '../../../../shared/domain/errors.js'
import { sameOrigin, body, type ownerHandler } from '../../../identity/interfaces/http/agent-route.js'
import type { Inbox } from '../../application/inbox.js'
import type { InboxEnrichmentService } from '../../application/enrichment.js'
import { classifyInboxAttachment, MAX_INBOX_ATTACHMENT_BYTES } from '../../domain/enrichment.js'

async function streamUploadToAttachments(c: Context, attachments: Hono, name: string): Promise<{ id: number }> {
  const declaredMime = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
  const declaredLen = Number(c.req.header('content-length') ?? 0)
  if (Number.isFinite(declaredLen) && declaredLen > MAX_INBOX_ATTACHMENT_BYTES) {
    throw new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 })
  }
  // Pre-validate type hint before forwarding; magic bytes are verified again after save.
  if (declaredMime && declaredMime !== 'application/octet-stream') {
    const hint = classifyInboxAttachment({
      sniffedMime: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(declaredMime) ? declaredMime : null,
      declaredMime,
      name,
    })
    if (!hint.allowed) throw new ValidationError('Unsupported inbox attachment type')
  }
  // Enforce byte limit even for chunked uploads without Content-Length so we never spill into 1 GiB / orphan blobs.
  let boundedBody: ReadableStream<Uint8Array> | null = c.req.raw.body
  let tooLarge = false
  if (boundedBody) {
    const src = boundedBody.getReader()
    let seen = 0
    boundedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = await src.read()
        if (part.done) { controller.close(); return }
        seen += part.value.byteLength
        if (seen > MAX_INBOX_ATTACHMENT_BYTES) {
          tooLarge = true
          void src.cancel().catch(() => {})
          controller.error(new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 }))
          return
        }
        controller.enqueue(part.value)
      },
      cancel(reason) { return src.cancel(reason) },
    })
  }
  let res: Response
  try {
    res = await attachments.request('/?name=' + encodeURIComponent(name), {
      method: 'POST',
      body: boundedBody,
      headers: {
        'x-pinfolio-upload': '1',
        ...(c.req.header('content-length') ? { 'content-length': c.req.header('content-length')! } : {}),
        ...(c.req.header('content-type') ? { 'content-type': c.req.header('content-type')! } : {}),
      },
      // @ts-expect-error Node fetch requires duplex when streaming Request body
      duplex: 'half',
    })
  } catch (err) {
    if (tooLarge) {
      throw new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 })
    }
    if (err instanceof DomainError) throw err
    throw new DomainError('Upload failed', { code: 'upload_failed', status: 500 })
  }
  if (tooLarge) {
    throw new DomainError('Inbox attachment exceeds size limit', { code: 'attachment_too_large', status: 413 })
  }
  if (res.status !== 201) {
    const err = await res.json().catch(() => ({})) as { error?: string }
    throw new DomainError(err.error || 'Upload failed', { code: 'upload_failed', status: res.status })
  }
  return await res.json() as { id: number }
}

export function createInboxRoute(
  inbox: Inbox,
  owner: ReturnType<typeof ownerHandler>,
  enrichment?: InboxEnrichmentService,
  attachments?: Hono,
) {
  const app = new Hono()
  app.use('*', sameOrigin)

  if (enrichment) {
    app.post('/enrichment/batch', owner(async c =>
      enrichment.requestBatch(await body(c), c.req.header('idempotency-key')), 202))
  }

  app.get('/', owner(c => inbox.list(c.req.query())))
  app.get('/:id', owner(c => inbox.get(c.req.param('id')!)))
  app.post('/', owner(async (c, requestId) =>
    (await inbox.capture(await body(c), { requestId }, c.req.header('idempotency-key'))).result, 201))
  app.patch('/:id', owner(async (c, requestId) =>
    inbox.update(c.req.param('id')!, await body(c), requestId, false, c.req.header('idempotency-key'))))
  app.post('/:id/convert', owner(async (c, requestId) =>
    inbox.update(c.req.param('id')!, await body(c), requestId, true, c.req.header('idempotency-key'))))

  if (enrichment) {
    app.get('/:id/linked-tasks', owner(c => enrichment.listLinkedTasks(c.req.param('id')!, c.req.query())))
    app.get('/:id/attachments', owner(async c => enrichment.listAttachmentsWithIntents(c.req.param('id')!)))
    app.post('/:id/attachments', owner(async c =>
      enrichment.attach(c.req.param('id')!, await body(c)), 201))
    app.post('/:id/upload-intents', owner(async c =>
      enrichment.registerUploadIntents(c.req.param('id')!, await body(c)), 201))
    app.post('/:id/upload-intents/cancel-all', owner(async c => {
      const payload = c.req.header('content-type')?.includes('application/json') ? await body(c) : {}
      return enrichment.cancelAllUploadIntents(c.req.param('id')!, payload)
    }))
    app.post('/:id/upload-intents/:key/cancel', owner(async c =>
      enrichment.cancelUploadIntent(c.req.param('id')!, c.req.param('key')!)))
    if (attachments) {
      app.post('/:id/attachments/upload', owner(async c => {
        if (c.req.header('x-pinfolio-upload') !== '1') {
          throw new ValidationError('Missing upload marker header')
        }
        const itemId = c.req.param('id')!
        const name = (c.req.query('name') || c.req.header('x-file-name') || '').trim()
        const declaredMime = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase()
        const declaredLen = Number(c.req.header('content-length') ?? 0)
        const intentKey = (c.req.query('intentKey') || c.req.header('x-upload-intent-key') || '').trim() || `srv-${randomUUID()}`
        const began = await enrichment.beginUploadIntent(itemId, {
          key: intentKey,
          name,
          bytes: Number.isFinite(declaredLen) && declaredLen > 0 ? declaredLen : 0,
          mime: declaredMime,
        })
        if (began.alreadyCompleted && began.existingAttachment) {
          return {
            attachment: began.existingAttachment,
            itemVersion: began.itemVersion,
            replayed: true,
          }
        }
        enrichment.markUploadStreamActive(Number(itemId), intentKey, true)
        try {
          const uploaded = await streamUploadToAttachments(c, attachments, name)
          return await enrichment.attach(itemId, { attachmentId: uploaded.id }, { intentKey })
        } catch (err) {
          const code = err instanceof DomainError ? err.code : 'upload_failed'
          await enrichment.failUploadIntent(itemId, intentKey, code)
          throw err
        } finally {
          enrichment.markUploadStreamActive(Number(itemId), intentKey, false)
        }
      }, 201))
      app.post('/:id/attachments/recover-upload', owner(async c => {
        if (c.req.header('x-pinfolio-upload') !== '1') {
          throw new ValidationError('Missing upload marker header')
        }
        const itemId = c.req.param('id')!
        const name = (c.req.query('name') || c.req.header('x-file-name') || '').trim()
        const rawIntentKey = (c.req.query('intentKey') || c.req.header('x-upload-intent-key') || '').trim() || undefined
        const checked = await enrichment.assertRecoverableTarget(
          itemId,
          c.req.query('targetNoteId'),
          c.req.query('confirm'),
          rawIntentKey,
        )
        if (checked.alreadyCompleted) {
          return { ...checked.alreadyCompleted, recovered: true }
        }
        const uploaded = await streamUploadToAttachments(c, attachments, name)
        return enrichment.recoverAttachToNote({
          itemId: checked.itemId,
          targetNoteId: checked.targetNoteId,
          attachmentId: uploaded.id,
          intentKey: checked.intentKey,
        })
      }, 201))
      app.get('/:id/attachments/:attachmentId', owner(async c => {
        const meta = await enrichment.assertBelongsToItem(c.req.param('id')!, c.req.param('attachmentId')!)
        const range = c.req.header('range')
        const res = await attachments.request('/' + meta.attachmentId, { headers: range ? { range } : {} })
        if (!res.ok) throw new DomainError('Attachment unavailable', { code: 'download_failed', status: res.status })
        const headers = new Headers(res.headers)
        headers.set('Cache-Control', 'no-store')
        return new Response(res.body, { status: res.status, headers })
      }))
    }
    app.delete('/:id/attachments/:attachmentId', owner(c =>
      enrichment.detach(c.req.param('id')!, c.req.param('attachmentId')!)))

    app.get('/:id/duplicates', owner(c => enrichment.duplicates(c.req.param('id')!)))

    app.get('/:id/enrichment/jobs/:jobId', owner(c =>
      enrichment.getJob(c.req.param('id')!, c.req.param('jobId')!)))
    app.get('/:id/enrichment', owner(c =>
      enrichment.getForItem(c.req.param('id')!)))
    app.post('/:id/enrichment', owner(async c => {
      const saved = await enrichment.requestEnrichment(
        c.req.param('id')!,
        await body(c),
        c.req.header('idempotency-key'),
      )
      return saved.job
    }, 201))
    app.post('/:id/enrichment/:jobId/cancel', owner(c =>
      enrichment.cancel(c.req.param('id')!, c.req.param('jobId')!)))
    app.post('/:id/enrichment/:jobId/retry', owner(c =>
      enrichment.retry(c.req.param('id')!, c.req.param('jobId')!)))
    app.post('/:id/enrichment/:jobId/apply', owner(async c =>
      enrichment.apply(c.req.param('id')!, c.req.param('jobId')!, await body(c))))
    app.post('/:id/extract-url', owner(async c =>
      enrichment.extractUrl(c.req.param('id')!, await body(c))))
  }
  return app
}
