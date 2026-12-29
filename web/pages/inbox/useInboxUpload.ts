import { useRef, useState } from 'react'
import { API_BASE, UNAUTHORIZED_EVENT } from '../../lib/api/http'
import { t } from '../../lib/i18n'
import { INBOX_MAX_BYTES, type InboxAttachment } from './types'

export type StagedUploadItem = {
  key: number
  file: File
  name: string
  size: number
  status: 'queued' | 'uploading' | 'done' | 'error'
  loaded: number
  error?: string
  uploaded?: InboxAttachment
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

export function uploadToInbox(
  itemId: number,
  file: File,
  opts: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ attachment: InboxAttachment; itemVersion: number }> {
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
    const qs = new URLSearchParams({ name: file.name || 'file' }).toString()
    xhr.open('POST', `${API_BASE}/inbox/${itemId}/attachments/upload?${qs}`)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('x-pinfolio-upload', '1')
    xhr.upload.onprogress = e => opts.onProgress?.(e.loaded, e.lengthComputable ? e.total : file.size)
    xhr.onload = () => finish(() => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText))
        } catch {
          reject(new Error(t('上传回执无效')))
        }
        return
      }
      if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
      let msg = `${xhr.status} ${xhr.statusText}`
      try {
        const j = JSON.parse(xhr.responseText)
        if (j?.error) msg = j.error
      } catch {}
      reject(new Error(msg))
    })
    xhr.onerror = () => finish(() => reject(new Error(t('网络错误'))))
    xhr.onabort = () => finish(() => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
    })
    xhr.send(file)
  })
}

export function useInboxFiles() {
  const [files, setFiles] = useState<StagedUploadItem[]>([])
  const [error, setError] = useState('')
  const keyRef = useRef(0)
  const controllers = useRef(new Map<number, AbortController>())

  const busy = files.some(f => f.status === 'uploading')
  const hasFailed = files.some(f => f.status === 'error')
  const pendingCount = files.filter(f => f.status !== 'done').length

  function add(list: File[]) {
    setError('')
    const accepted: StagedUploadItem[] = []
    for (const file of list) {
      if (!file.size) { setError(t('空文件传不了')); continue }
      if (file.size > INBOX_MAX_BYTES) { setError(t('收件箱附件单个上限 25 MB')); continue }
      if (!isSupportedInboxFile(file)) { setError(t('仅支持 PNG、JPEG、WebP、TXT、MD 和 PDF 文件')); continue }
      accepted.push({ key: ++keyRef.current, file, name: file.name || t('未命名'), size: file.size, status: 'queued', loaded: 0 })
    }
    if (accepted.length) setFiles(prev => [...prev, ...accepted])
  }

  function remove(key: number) {
    const ac = controllers.current.get(key)
    if (ac) { ac.abort(); controllers.current.delete(key) }
    setFiles(prev => prev.filter(f => f.key !== key))
  }

  function clear() {
    for (const ac of controllers.current.values()) ac.abort()
    controllers.current.clear()
    setFiles([])
    setError('')
  }

  async function uploadAll(itemId: number, onlyKey?: number): Promise<{ ok: boolean; uploaded: InboxAttachment[] }> {
    const snapshot = files.filter(f => f.status !== 'done' && (onlyKey === undefined || f.key === onlyKey))
    const uploaded: InboxAttachment[] = []
    let allOk = true
    for (const entry of snapshot) {
      const ac = new AbortController()
      controllers.current.set(entry.key, ac)
      setFiles(prev => prev.map(f => f.key === entry.key ? { ...f, status: 'uploading', error: undefined, loaded: 0 } : f))
      try {
        const res = await uploadToInbox(itemId, entry.file, {
          signal: ac.signal,
          onProgress: loaded => setFiles(prev => prev.map(f => f.key === entry.key ? { ...f, loaded } : f)),
        })
        uploaded.push(res.attachment)
        setFiles(prev => prev.map(f => f.key === entry.key ? { ...f, status: 'done', loaded: entry.size, uploaded: res.attachment } : f))
      } catch (e) {
        allOk = false
        if ((e as Error)?.name === 'AbortError') {
          setFiles(prev => prev.map(f => f.key === entry.key ? { ...f, status: 'queued', loaded: 0 } : f))
        } else {
          const msg = (e as Error)?.message || t('附件上传失败')
          setFiles(prev => prev.map(f => f.key === entry.key ? { ...f, status: 'error', error: msg } : f))
        }
      } finally {
        controllers.current.delete(entry.key)
      }
    }
    return { ok: allOk, uploaded }
  }

  return { files, error, busy, hasFailed, pendingCount, add, remove, clear, uploadAll }
}
