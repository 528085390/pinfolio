import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, ClipboardEvent, DragEvent, RefObject } from 'react'
import { api } from '../../lib/api'
import {
  attachmentKindFromMime,
  fileMarkdown,
  imageMarkdown,
  insertSnippet,
  MAX_UPLOAD_BYTES,
  normalizeImageType,
  pickFiles,
} from '../../lib/images'
import { t } from '../../lib/i18n'

/** 超过这个体积才压：小图再压只会掉画质 */
const COMPRESS_ABOVE_BYTES = 300 * 1024
/** 长边上限：2000px 在手机和桌面上都够清楚，体积却只有原图的零头 */
const MAX_EDGE = 2000

/**
 * 浏览器端压一遍再传（见 docs/features.md「便签图片」）：
 * 手机原图 5 MB → 200~400 KB 的 WebP，公网传也不卡。
 * GIF 原样传（压了就丢动画）；解码不了（HEIC 之类）也原样传，让服务端给明确的错。
 */
async function compress(file: File): Promise<Blob> {
  if (file.type === 'image/gif' || file.size <= COMPRESS_ABOVE_BYTES) return file
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    const w = Math.max(1, Math.round(bitmap.width * scale))
    const h = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) { bitmap.close?.(); return file }
    ctx.drawImage(bitmap, 0, 0, w, h)
    bitmap.close?.()
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85))
    // 压完反而更大（本来就优化过的图）就用原图
    if (!blob || blob.size >= file.size) return file
    return blob
  } catch {
    return file
  }
}

export type UploadStatus = 'queued' | 'uploading' | 'done' | 'error'
export type UploadItem = {
  /** 本地自增 key（不是服务端附件 id） */
  key: number
  name: string
  /** 实际要传的字节数（图片压缩后是压完的体积） */
  size: number
  kind: 'image' | 'video' | 'audio' | 'file'
  status: UploadStatus
  loaded: number
  error?: string
}

type Options = {
  locked: boolean
  /** 当前正文 */
  value: string
  /** 正文变更（受控 textarea 的 setter） */
  onChange: (next: string) => void
  taRef: RefObject<HTMLTextAreaElement | null>
  onError: (msg: string) => void
}

/**
 * 附件入口：粘贴 / 拖拽 / 选文件 → 进上传队列（逐条进度）→ 每条传完就在光标处插 Markdown。
 * 图片走浏览器压缩 + `![](…)`；其它文件原样上传 + `[文件名](…)`（视频/音频/下载卡片由渲染侧决定）。
 * composer 与行内编辑框共用这一个 hook（各自持有一份 items / dragging 状态）。
 */
export function useAttachmentUpload({ value, onChange, taRef, onError, locked }: Options) {
  const [items, setItems] = useState<UploadItem[]>([])
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const failed = useRef(new Map<number, File>())
  const [notice, setNotice] = useState<'canceled' | 'removed' | ''>('')
  const keyRef = useRef(0)
  /** 每条的上传控制器：上传中/排队中 → abort() 即取消；已完成/失败 → 已删掉，直接移出列表 */
  const abortRefs = useRef(new Map<number, AbortController>())
  useEffect(() => {
    const controllers = abortRefs.current
    return () => { for (const ac of controllers.values()) ac.abort() }
  }, [])
  // 上传要几百毫秒，期间用户可能还在打字：始终拿最新的正文来插，别把新打的字冲掉
  const valueRef = useRef(value)
  valueRef.current = value

  const busy = items.filter((it) => it.status === 'queued' || it.status === 'uploading').length

  function patch(key: number, p: Partial<UploadItem>) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...p } : it)))
  }
  function drop(key: number) {
    setItems((prev) => prev.filter((it) => it.key !== key))
  }

  async function addFiles(files: File[], append = false) {
    if (locked) return
    setNotice('')
    const list = pickFiles(files)
    if (!list.length) {
      if (files.length) onError(t('空文件传不了'))
      return
    }
    const tooBig = list.find((f) => f.size > MAX_UPLOAD_BYTES)
    if (tooBig) {
      onError(t('「{name}」超过 1 GB，传不了', { name: tooBig.name }))
      return
    }
    const ta = taRef.current
    const start = append ? valueRef.current.length : ta?.selectionStart ?? valueRef.current.length
    const end = append ? start : ta?.selectionEnd ?? start
    // 串行上传：每传完一条就把光标挪到它那段 Markdown 的末尾，下一条接在后面
    let cursor = { start, end }
    let original = valueRef.current

    const batch = list.map((file) => ({ key: ++keyRef.current, file, ac: new AbortController() }))
    for (const b of batch) abortRefs.current.set(b.key, b.ac)
    setItems((prev) => [
      ...prev,
      ...batch.map(({ key, file }) => ({
        key,
        name: file.name || t('未命名'),
        size: file.size,
        kind: attachmentKindFromMime(file.type),
        status: 'queued' as const,
        loaded: 0,
      })),
    ])

    for (const { key, file, ac } of batch) {
      if (ac.signal.aborted) {
        abortRefs.current.delete(key)
        drop(key)
        continue
      }
      patch(key, { status: 'uploading' })
      try {
        const isImage = !!normalizeImageType(file.type)
        let blob: Blob = file
        if (isImage) {
          blob = await compress(file)
          if (blob.size !== file.size) patch(key, { size: blob.size })
        }
        const up = await api.attachments.upload(blob, file.name, {
          signal: ac.signal,
          onProgress: (loaded) => patch(key, { loaded }),
        })
        if (ac.signal.aborted) continue
        const snippet = isImage ? imageMarkdown(up.id) : fileMarkdown(up.id, up.name || file.name)
        patch(key, { status: 'done', loaded: up.bytes, size: up.bytes })
        // 上传期间若用户改了选区内的内容，改为追加，避免旧坐标覆盖新输入。
        if (original !== valueRef.current) cursor = { start: valueRef.current.length, end: valueRef.current.length }
        const r = insertSnippet(valueRef.current, snippet, cursor.start, cursor.end)
        original = valueRef.current = r.text
        onChange(r.text)
        cursor = { start: r.caret, end: r.caret }
        // 受控组件：等 React 把新值画进 textarea，再放光标
        requestAnimationFrame(() => {
          const el = taRef.current
          if (!el || el !== ta || el.value !== r.text) return
          el.focus()
          el.setSelectionRange(r.caret, r.caret)
        })
      } catch (e: any) {
        if (ac.signal.aborted || e?.name === 'AbortError') {
          drop(key) // 用户取消：列表里拿掉，也不插正文
        } else {
          const msg = e && e.message ? t('附件上传失败：{msg}', { msg: e.message }) : t('附件上传失败')
          patch(key, { status: 'error', error: msg })
          failed.current.set(key, file)
        }
      } finally {
        abortRefs.current.delete(key)
      }
    }
  }

  /** ✕：上传中（或排队中）= 取消上传；已完成 / 失败 = 从列表里移除（正文里已插入的引用不动） */
  function remove(key: number) {
    if (locked) return
    const ac = abortRefs.current.get(key)
    if (ac) {
      ac.abort()
      abortRefs.current.delete(key)
      setNotice('canceled')
    }
    if (items.some(it => it.key === key && it.status === 'done')) {
      setNotice('removed')
    }
    failed.current.delete(key)
    drop(key)
  }

  function retry(key: number) {
    const file = failed.current.get(key)
    if (!file || locked) return
    remove(key)
    void addFiles([file], true)
  }

  function allowSave() {
    if (locked || busy || abortRefs.current.size) return false
    return !failed.current.size || confirm(t('放弃所有上传失败的附件，只保存当前正文及其中的附件引用？'))
  }

  // 保存只清队列。只有用户主动放弃草稿才会取消未完成的请求。
  function clear() {
    failed.current.clear()
    setItems([])
    setDragging(false)
    setNotice('')
  }

  function discard() {
    for (const ac of abortRefs.current.values()) ac.abort()
    abortRefs.current.clear()
    clear()
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (!files.length) return // 纯文本粘贴照旧交给浏览器
    e.preventDefault()
    void addFiles(files)
  }

  function onDrop(e: DragEvent<HTMLElement>) {
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (!files.length) return
    e.preventDefault()
    setDragging(false)
    void addFiles(files)
  }

  function onDragOver(e: DragEvent<HTMLElement>) {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    setDragging(true)
  }

  function onDragLeave(e: DragEvent<HTMLElement>) {
    // 在子元素之间移动也会触发 dragleave，出了容器才算离开
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDragging(false)
  }

  function pickFilesDialog() {
    fileRef.current?.click()
  }

  function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? [])
    e.target.value = '' // 同一个文件连选两次也要能触发
    void addFiles(files)
  }

  return {
    items,
    busy,
    dragging,
    fileRef,
    pickFiles: pickFilesDialog,
    onFileChange,
    onPaste,
    onDrop,
    onDragOver,
    onDragLeave,
    addFiles,
    notice, retry, allowSave, discard,
    remove,
    clear,
  }
}
