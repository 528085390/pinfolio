import { useSyncExternalStore } from 'react'
import { API_BASE, UNAUTHORIZED_EVENT } from '../../lib/api/http'
import { request } from '../../lib/api'
import { t } from '../../lib/i18n'
import { INBOX_MAX_BYTES, type InboxAttachment, type Item } from './types'

export type StagedUploadItem = {
  key: number
  intentKey: string
  itemId: number | null
  file: File
  name: string
  size: number
  mime: string
  status: 'queued' | 'uploading' | 'done' | 'error' | 'cancelled'
  loaded: number
  error?: string
  errorCode?: string
  targetKind?: string | null
  targetId?: number | null
  uploaded?: InboxAttachment
}

export type CaptureQueueState = {
  itemId: number
  deduplicated: boolean
  cancelled: boolean
}

export type UploadQueueSnapshot = {
  items: StagedUploadItem[]
  draftError: string
  capture: CaptureQueueState | null
  version: number
}

const ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'txt', 'md', 'markdown', 'pdf'])
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain', 'text/markdown', 'application/pdf'])

export function isSupportedInboxFile(file: File): boolean {
  const ext = (file.name.split('.').pop() ?? '').toLowerCase()
  const mime = (file.type ?? '').split(';')[0].trim().toLowerCase()
  if (mime && ALLOWED_MIMES.has(mime)) return true
  if (ext && ALLOWED_EXTS.has(ext) && (!mime || mime === 'application/octet-stream')) return true
  return false
}

type UploadError = Error & { status?: number; code?: string }

function makeUploadError(message: string, status?: number, code?: string): UploadError {
  const err = new Error(message) as UploadError
  if (status !== undefined) err.status = status
  if (code) err.code = code
  return err
}

function sendXhrUpload<T>(
  url: string,
  file: File,
  opts: {
    intentKey?: string
    onProgress?: (loaded: number, total: number) => void
    signal?: AbortSignal
  } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => xhr.abort()
    if (opts.signal?.aborted) {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
      return
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    xhr.open('POST', url)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('x-pinfolio-upload', '1')
    if (opts.intentKey) xhr.setRequestHeader('x-upload-intent-key', opts.intentKey)
    xhr.upload.onprogress = e => opts.onProgress?.(e.loaded, e.lengthComputable ? e.total : file.size)
    xhr.onload = () => finish(() => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T)
        } catch {
          reject(makeUploadError(t('上传回执无效'), xhr.status, 'invalid_receipt'))
        }
        return
      }
      if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
      let msg = `${xhr.status} ${xhr.statusText}`
      let code: string | undefined
      try {
        const j = JSON.parse(xhr.responseText) as { error?: string; code?: string }
        if (j?.error) msg = j.error
        if (typeof j?.code === 'string') code = j.code
      } catch {}
      reject(makeUploadError(msg, xhr.status, code))
    })
    xhr.onerror = () => finish(() => reject(makeUploadError(t('网络错误'), 0, 'network_error')))
    xhr.onabort = () => finish(() => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
    })
    xhr.send(file)
  })
}

export function uploadToInbox(
  itemId: number,
  file: File,
  opts: { intentKey?: string; onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ attachment: InboxAttachment; itemVersion: number; replayed?: boolean }> {
  const qs = new URLSearchParams({
    name: file.name || 'file',
    ...(opts.intentKey ? { intentKey: opts.intentKey } : {}),
  }).toString()
  return sendXhrUpload(`${API_BASE}/inbox/${itemId}/attachments/upload?${qs}`, file, opts)
}

export function recoverUploadToNote(
  itemId: number,
  targetNoteId: number,
  file: File,
  opts: { intentKey?: string; onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ attachment: InboxAttachment; noteId: number; noteVersion: number; recovered: true; replayed?: boolean }> {
  const qs = new URLSearchParams({
    name: file.name || 'file',
    targetNoteId: String(targetNoteId),
    confirm: '1',
    ...(opts.intentKey ? { intentKey: opts.intentKey } : {}),
  }).toString()
  return sendXhrUpload(`${API_BASE}/inbox/${itemId}/attachments/recover-upload?${qs}`, file, opts)
}

/**
 * 登录会话级共享的收件箱上传队列存储。
 * 跨页（首页快速收录 ↔ 收件箱）、开关详情抽屉均共享同一实例，切页不会丢弃或中止进行中的上传。
 */
export class InboxUploadStore {
  private items: StagedUploadItem[] = []
  private draftError = ''
  private capture: CaptureQueueState | null = null
  private version = 0
  private nextKey = 0
  private controllers = new Map<number, AbortController>()
  private listeners = new Set<() => void>()
  private snapshot: UploadQueueSnapshot = { items: [], draftError: '', capture: null, version: 0 }
  private changeCallbacks = new Set<(itemId: number) => void>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): UploadQueueSnapshot => this.snapshot

  onItemChange(cb: (itemId: number) => void) {
    this.changeCallbacks.add(cb)
    return () => { this.changeCallbacks.delete(cb) }
  }

  private emit(changedItemId?: number, notifyChange = true) {
    this.version++
    this.snapshot = {
      items: this.items,
      draftError: this.draftError,
      capture: this.capture,
      version: this.version,
    }
    for (const l of this.listeners) l()
    if (notifyChange && changedItemId !== undefined) {
      for (const cb of this.changeCallbacks) cb(changedItemId)
    }
  }

  private updateItem(key: number, updater: (item: StagedUploadItem) => StagedUploadItem, notifyChange = true) {
    let changedId: number | undefined
    this.items = this.items.map(f => {
      if (f.key !== key) return f
      changedId = f.itemId ?? undefined
      return updater(f)
    })
    this.emit(changedId, notifyChange)
  }

  private validateAndBuild(list: File[], itemId: number | null): { accepted: StagedUploadItem[]; err: string } {
    let err = ''
    const accepted: StagedUploadItem[] = []
    for (const file of list) {
      if (!file.size) { err = t('空文件传不了'); continue }
      if (file.size > INBOX_MAX_BYTES) { err = t('收件箱附件单个上限 25 MB'); continue }
      if (!isSupportedInboxFile(file)) { err = t('仅支持 PNG、JPEG、WebP、TXT、MD 和 PDF 文件'); continue }
      accepted.push({
        key: ++this.nextKey,
        intentKey: `iu-${crypto.randomUUID()}`,
        itemId,
        file,
        name: file.name || t('未命名'),
        size: file.size,
        mime: (file.type || '').split(';')[0].trim().toLowerCase(),
        status: 'queued',
        loaded: 0,
      })
    }
    return { accepted, err }
  }

  addDraft(list: File[]): string {
    const { accepted, err } = this.validateAndBuild(list, null)
    this.draftError = err
    if (accepted.length) this.items = [...this.items, ...accepted]
    this.emit()
    return err
  }

  addForItem(itemId: number, list: File[]): string {
    const { accepted, err } = this.validateAndBuild(list, itemId)
    if (accepted.length) {
      this.items = [...this.items, ...accepted]
      this.emit(itemId)
    }
    return err
  }

  bindDraftToItem(itemId: number, keys: number[], opts: { deduplicated: boolean }) {
    const keySet = new Set(keys)
    if (!opts.deduplicated) {
      this.items = this.items.map(f => (f.itemId === null && keySet.has(f.key) ? { ...f, itemId } : f))
    }
    this.capture = { itemId, deduplicated: opts.deduplicated, cancelled: false }
    this.emit(itemId)
  }

  setCaptureResult(itemId: number, deduplicated: boolean) {
    this.capture = { itemId, deduplicated, cancelled: false }
    this.emit(itemId)
  }

  clearCaptureBanner() {
    if (!this.capture) return
    this.capture = null
    this.emit()
  }

  clearDraft() {
    const draft = this.items.filter(f => f.itemId === null)
    for (const entry of draft) {
      const ac = this.controllers.get(entry.key)
      if (ac) { ac.abort(); this.controllers.delete(entry.key) }
    }
    this.items = this.items.filter(f => f.itemId !== null)
    this.draftError = ''
    this.emit()
  }

  clearDoneForItem(itemId: number) {
    const next = this.items.filter(f => !(f.itemId === itemId && f.status === 'done'))
    if (next.length !== this.items.length) {
      this.items = next
      this.emit(itemId)
    }
  }

  async remove(key: number) {
    const entry = this.items.find(f => f.key === key)
    const ac = this.controllers.get(key)
    if (ac) {
      ac.abort()
      this.controllers.delete(key)
    }
    this.items = this.items.filter(f => f.key !== key)
    this.emit(entry?.itemId ?? undefined)
    if (entry?.itemId && entry.status !== 'done') {
      await request(`/inbox/${entry.itemId}/upload-intents/${encodeURIComponent(entry.intentKey)}/cancel`, {
        method: 'POST',
        body: '{}',
      }).catch(() => {})
    }
  }

  async cancelAllForItem(itemId: number) {
    const targets = this.items.filter(f => f.itemId === itemId && f.status !== 'done')
    for (const entry of targets) {
      const ac = this.controllers.get(entry.key)
      if (ac) {
        ac.abort()
        this.controllers.delete(entry.key)
      }
    }
    this.items = this.items.filter(f => !(f.itemId === itemId && f.status !== 'done'))
    if (this.capture?.itemId === itemId) {
      this.capture = { ...this.capture, cancelled: true }
    }
    this.emit(itemId)
    await request(`/inbox/${itemId}/upload-intents/cancel-all`, {
      method: 'POST',
      body: JSON.stringify({ includeFailed: true }),
    }).catch(() => {})
  }

  async uploadForItem(itemId: number, onlyKey?: number): Promise<{ ok: boolean; uploaded: InboxAttachment[]; failed: number }> {
    const snapshot = this.items.filter(
      f => f.itemId === itemId && f.status !== 'done' && f.status !== 'uploading' &&
        (onlyKey === undefined ? f.status !== 'cancelled' : f.key === onlyKey),
    )
    const uploaded: InboxAttachment[] = []
    let failed = 0
    for (const entry of snapshot) {
      if (this.controllers.has(entry.key)) continue
      const ac = new AbortController()
      this.controllers.set(entry.key, ac)
      this.updateItem(entry.key, f => ({ ...f, status: 'uploading', error: undefined, errorCode: undefined, loaded: 0 }))
      try {
        const res = await uploadToInbox(itemId, entry.file, {
          intentKey: entry.intentKey,
          signal: ac.signal,
          onProgress: loaded => this.updateItem(entry.key, f => ({ ...f, loaded }), false),
        })
        uploaded.push(res.attachment)
        this.updateItem(entry.key, f => ({
          ...f,
          status: 'done',
          loaded: entry.size,
          uploaded: res.attachment,
          error: undefined,
          errorCode: undefined,
        }))
      } catch (e) {
        const err = e as UploadError
        if (err?.name === 'AbortError' || err?.code === 'upload_cancelled') {
          this.updateItem(entry.key, f => ({
            ...f,
            status: 'cancelled',
            loaded: 0,
            error: err?.code === 'upload_cancelled' ? err.message : undefined,
            errorCode: err?.code === 'upload_cancelled' ? 'upload_cancelled' : undefined,
          }))
        } else {
          failed++
          const isConverted = err?.code === 'item_converted' ||
            (err?.status === 409 && /pending inbox items/i.test(err?.message ?? ''))
          let targetKind: string | null = null
          let targetId: number | null = null
          if (isConverted) {
            try {
              const latest = await request<Item>(`/inbox/${itemId}`)
              targetKind = latest.targetKind
              targetId = latest.targetId
            } catch {}
          }
          this.updateItem(entry.key, f => ({
            ...f,
            status: 'error',
            error: err?.message || t('附件上传失败'),
            errorCode: isConverted ? 'item_converted' : err?.code,
            targetKind,
            targetId,
          }))
        }
      } finally {
        this.controllers.delete(entry.key)
      }
    }
    const remainingIssues = this.items.some(
      f => f.itemId === itemId && (f.status === 'error' || f.status === 'queued' || f.status === 'uploading'),
    )
    return { ok: failed === 0 && !remainingIssues, uploaded, failed }
  }

  async recoverFileToNote(itemId: number, key: number, targetNoteId: number): Promise<{ ok: boolean; error?: string }> {
    const entry = this.items.find(f => f.key === key && f.itemId === itemId)
    if (!entry) return { ok: false, error: t('文件已移除') }
    if (this.controllers.has(key)) return { ok: false }
    const ac = new AbortController()
    this.controllers.set(key, ac)
    this.updateItem(key, f => ({ ...f, status: 'uploading', error: undefined, loaded: 0 }))
    try {
      const res = await recoverUploadToNote(itemId, targetNoteId, entry.file, {
        intentKey: entry.intentKey,
        signal: ac.signal,
        onProgress: loaded => this.updateItem(key, f => ({ ...f, loaded }), false),
      })
      this.updateItem(key, f => ({
        ...f,
        status: 'done',
        loaded: entry.size,
        uploaded: res.attachment,
        error: undefined,
        errorCode: undefined,
      }))
      return { ok: true }
    } catch (e) {
      const err = e as UploadError
      const msg = err?.message || t('附件上传失败')
      this.updateItem(key, f => ({
        ...f,
        status: 'error',
        error: msg,
      }))
      return { ok: false, error: msg }
    } finally {
      this.controllers.delete(key)
    }
  }
}

export function useInboxUploadSnapshot(store: InboxUploadStore): UploadQueueSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

export function summarizeItemQueue(items: StagedUploadItem[], itemId: number | null) {
  const list = items.filter(f => f.itemId === itemId)
  const total = list.length
  const done = list.filter(f => f.status === 'done').length
  const uploading = list.filter(f => f.status === 'uploading').length
  const queued = list.filter(f => f.status === 'queued').length
  const failed = list.filter(f => f.status === 'error').length
  const cancelled = list.filter(f => f.status === 'cancelled').length
  const busy = uploading > 0
  const hasFailed = failed > 0
  const hasPending = uploading > 0 || queued > 0
  const hasBlocking = hasPending || hasFailed
  return { list, total, done, uploading, queued, failed, cancelled, busy, hasFailed, hasPending, hasBlocking }
}
