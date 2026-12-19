import { API_BASE, UNAUTHORIZED_EVENT } from './http'
import { t } from '../i18n'

export type UploadedAttachment = {
  id: number
  url: string
  kind: string
  mime: string
  bytes: number
  name: string
}

export type UploadOptions = {
  /** 已传字节 / 总字节（来自 XHR 的 upload 进度事件） */
  onProgress?: (loaded: number, total: number) => void
  /** 取消上传：abort 后 promise 以 name === 'AbortError' 的 Error 拒绝 */
  signal?: AbortSignal
}

/**
 * 上传一个附件：请求体就是文件二进制，Content-Type 用文件自己的类型。
 * **不能走 request()** —— 那个函数会把 Content-Type 强改成 application/json。
 * 必须带 `x-pinfolio-upload: 1`：这是服务端放行非 JSON 请求体的唯一凭据（见 auth/middleware.ts）。
 * 用 XMLHttpRequest 而不是 fetch：只有它能拿到**请求体**的上传进度（1 GB 的附件没进度条没法用）。
 */
function upload(file: Blob, name?: string, opts: UploadOptions = {}): Promise<UploadedAttachment> {
  const qs = new URLSearchParams()
  if (name) qs.set('name', name)
  const q = qs.toString()
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const signal = opts.signal
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    function onAbort() {
      xhr.abort()
    }
    if (signal) {
      if (signal.aborted) {
        const err = new Error('aborted')
        err.name = 'AbortError'
        reject(err)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    xhr.open('POST', API_BASE + '/attachments' + (q ? '?' + q : ''))
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('x-pinfolio-upload', '1')
    xhr.upload.onprogress = (e) => {
      opts.onProgress?.(e.loaded, e.lengthComputable ? e.total : file.size)
    }
    xhr.onload = () => {
      finish(() => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as UploadedAttachment)
          } catch {
            reject(new Error(xhr.status + ' ' + xhr.statusText))
          }
          return
        }
        if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
        let msg = xhr.status + ' ' + xhr.statusText
        try {
          const j: any = JSON.parse(xhr.responseText)
          if (j && j.error) msg = j.error
        } catch {}
        reject(new Error(msg))
      })
    }
    xhr.onerror = () => finish(() => reject(new Error(t('网络错误'))))
    xhr.onabort = () => finish(() => {
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
    })
    xhr.send(file)
  })
}

export const attachmentsApi = {
  upload,
  /** 直接取附件的地址（正文里用相对路径 /api/attachments/<id>，渲染时再按部署前缀重写） */
  url: (id: number) => API_BASE + '/attachments/' + id,
}
