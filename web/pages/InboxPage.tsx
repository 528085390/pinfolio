import { Relations } from '../components/Relations'
import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { InboxViewFilter, SavedViewDto } from '../../shared/views'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { ArrowUpRight, Check, ChevronRight, FolderKanban, Inbox, Paperclip, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react'
import { request } from '../lib/api'
import { humanBytes, uploadPercent } from '../lib/images'
import { t } from '../lib/i18n'
import { navigateProject } from '../lib/router'
import { taskState, queueState, queuePolicy } from '../lib/workflow'
import { agentCanAutoClaim, TaskQueuePolicyFields, useAssignees } from '../components/TaskDispatchFields'
import { Spinner } from '../components/ui'
import { EnrichmentPanel, EnrichmentStatusBadge } from './inbox/EnrichmentPanel'
import { ProjectTargetPicker } from './inbox/ProjectTargetPicker'
import { defaultFollowUpKey, INBOX_ACCEPT, INBOX_BATCH_LIMIT, type Attempt, type CandidateProject, type InboxAttachment, type InboxEnrichment, type InboxUploadIntent, type Item, type LinkedTask, type LinkedTasksPage, type NoteScope, type Page, type ProjectOption, type Receipt } from './inbox/types'
import { InboxUploadStore, summarizeItemQueue, useInboxUploadSnapshot, type StagedUploadItem } from './inbox/useInboxUpload'
import '../styles/inbox.css'

export type { Attempt }
type Props = { openTask: (id: number) => void; openNote: (id: number) => void; refreshMeta: () => void }

const Attempts = createContext<Map<string, Attempt> | null>(null)
const Uploads = createContext<InboxUploadStore | null>(null)
const states = () => ({ pending: t('待整理'), converted: t('已转换'), dismissed: t('已忽略'), all: t('全部') })
const sources = () => ({ link: t('链接'), text: t('文字'), web: t('网页'), agent: 'Agent', api: 'API' })
const priorities = () => ({ normal: t('普通优先级'), high: t('高优先级'), low: t('低优先级') })
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)
const tags = (text: string) => text.split(/[,，\s]+/).filter(Boolean)
const intent = (path: string, payload: object, method = 'POST'): Attempt =>
  ({ path, method, body: JSON.stringify(payload), key: crypto.randomUUID() })

const NON_ITEM_CONFLICT_CODES = new Set([
  'uploads_pending',
  'project_archived',
  'project_conflict',
  'project_unavailable',
  'target_unlinked',
  'no_active_project',
  'single_project_only',
  'assignee_unavailable',
  'assignee_forbidden',
  'assignee_queue_forbidden',
])

const PROJECT_REFRESH_CODES = new Set([
  'project_archived',
  'project_conflict',
  'project_unavailable',
])

const ASSIGNEE_REFRESH_CODES = new Set([
  'assignee_unavailable',
  'assignee_forbidden',
  'assignee_queue_forbidden',
])

function formatWriteError(status?: number, code?: string): string {
  if (code === 'uploads_pending') return t('尚有未完成的附件上传，请等待完成或取消上传后再操作。')
  if (code === 'project_archived') return t('所选项目已归档，未执行转换。请移除或改选其他活跃项目。')
  if (code === 'project_conflict') return t('所选项目版本已变更，未执行转换。请刷新项目列表核对后重试。')
  if (code === 'project_unavailable') return t('所选项目已删除或不可用，未执行转换。请移除或改选其他活跃项目。')
  if (code === 'no_active_project') return t('至少关联一个活跃项目才能设为项目资料。')
  if (code === 'single_project_only') return t('任务仅可归属一个项目，请只保留一个项目。')
  if (code === 'assignee_unavailable') return t('所选 Agent 已失效、撤销或不可用，未执行转换。请刷新负责人列表后重选。')
  if (code === 'assignee_forbidden') return t('所选 Agent 缺少任务读取权限（tasks:read），未执行转换。')
  if (code === 'assignee_queue_forbidden') return t('所选 Agent 缺少队列领取权限（tasks:write / queue:claim），未启用自动领取且未执行转换。')
  if (code === 'target_unlinked') return t('记录已转换，但原项目关联已被解除。请直接打开目标记录核对，不会重复创建。')
  if (status === 409) return t('记录已变更，请刷新后核对。')
  return t('未能保存，请检查输入和权限。')
}

// 超时和无效回执都保留同一份序列化请求，核对时不重新读取编辑框。
function useWrite(
  slot: string,
  done: (result: Receipt, attempt: Attempt) => void,
  opts?: { onProjectError?: () => void; onAssigneeError?: () => void; onTargetUnlinked?: () => void },
) {
  const [busy, setBusy] = useState(false)
  const inFlightRef = useRef(false)
  const attempts = useContext(Attempts)!
  const [pending, setPending] = useState(() => attempts.get(slot))
  const [error, setError] = useState('')
  const [errorCode, setErrorCode] = useState('')
  const [conflict, setConflict] = useState(false)
  async function submit(a: Attempt) {
    if (inFlightRef.current || busy) return
    inFlightRef.current = true
    attempts.set(slot, a)
    setBusy(true)
    setError('')
    setErrorCode('')
    try {
      const r = await request<Receipt>(a.path, { method: a.method, body: a.body,
        headers: { 'Idempotency-Key': a.key }, signal: AbortSignal.timeout(15000) })
      let expectedProjects = false
      let expectedDispatch = false
      let expectedQueue = false
      if (a.path.endsWith('/convert')) {
        try {
          const parsed = JSON.parse(a.body) as { projects?: unknown[]; assigneeKind?: string; queueEnabled?: boolean }
          expectedProjects = Array.isArray(parsed.projects) && parsed.projects.length > 0
          expectedDispatch = parsed.assigneeKind === 'agent'
          expectedQueue = parsed.queueEnabled === true
        } catch { /* ignore */ }
      }
      if (!r?.id || !r.version || (a.path.endsWith('/convert') && (!r.noteId && !r.taskId)) ||
          (expectedProjects && !Array.isArray(r.projectIds)) ||
          (expectedDispatch && !r.assigneeKind) ||
          (expectedQueue && typeof r.queueEnabled !== 'boolean') ||
          (a.path === '/inbox' && typeof r.deduplicated !== 'boolean')) throw new Error()
      attempts.delete(slot)
      setPending(undefined)
      done(r, a)
    } catch (e) {
      const err = e as { status?: number; code?: string }
      const status = err.status
      const code = err.code ?? ''
      if (!status || status === 408 || status >= 500) setPending(a)
      else {
        attempts.delete(slot)
        setPending(undefined)
        setErrorCode(code)
        setConflict(status === 409 && !NON_ITEM_CONFLICT_CODES.has(code))
        setError(formatWriteError(status, code))
        if (PROJECT_REFRESH_CODES.has(code)) opts?.onProjectError?.()
        if (ASSIGNEE_REFRESH_CODES.has(code)) opts?.onAssigneeError?.()
        if (code === 'target_unlinked') opts?.onTargetUnlinked?.()
      }
    } finally { inFlightRef.current = false; setBusy(false) }
  }
  const showProjectRefresh = PROJECT_REFRESH_CODES.has(errorCode) && !!opts?.onProjectError
  const showAssigneeRefresh = ASSIGNEE_REFRESH_CODES.has(errorCode) && !!opts?.onAssigneeError
  const notice = pending ? <div className="ib-feedback" role="status">
    {t('待核对，已保留本次请求。')}
    <button className="btn btn-sm" disabled={busy} onClick={() => submit(pending)}>{t('用原键重试')}</button>
  </div> : error && <div className="alert ib-write-alert" role="alert">
    <span>{error}</span>
    {showProjectRefresh && (
      <button type="button" className="btn btn-sm" onClick={() => opts!.onProjectError!()}>
        <RefreshCw size={13} /> {t('刷新项目列表')}
      </button>
    )}
    {showAssigneeRefresh && (
      <button type="button" className="btn btn-sm" onClick={() => opts!.onAssigneeError!()}>
        <RefreshCw size={13} /> {t('刷新负责人列表')}
      </button>
    )}
  </div>
  return { submit, busy, locked: busy || !!pending, notice, conflict, errorCode }
}

function Meta({ item, enrichStatus, enrichMode }: { item: Item; enrichStatus?: string; enrichMode?: string }) {
  const source: Record<string, string> = sources()
  const status: Record<string, string> = states()
  const priority: Record<string, string> = priorities()
  return <span className="ib-meta">
    <span className="ib-source">{source[item.sourceType]}</span>
    <span>{item.createdByKind === 'owner' ? t('自己') : 'Agent · ' + item.createdByName + ' #' + item.createdById}</span>
    <time dateTime={item.capturedAt}>{new Date(item.capturedAt).toLocaleString()}</time>
    <span>{status[item.status]}</span>
    {item.priority !== 'normal' && <span className={'ib-' + item.priority}>{priority[item.priority]}</span>}
    {enrichStatus && enrichStatus !== 'not_requested' && <EnrichmentStatusBadge status={enrichStatus} mode={enrichMode} />}
    {item.tags.map(tag => <span key={tag}>#{tag}</span>)}
  </span>
}

function UploadQueueTray({
  files,
  uploads,
  onAfterChange,
  itemFallback,
}: {
  files: StagedUploadItem[]
  uploads: InboxUploadStore
  onAfterChange?: () => void
  itemFallback?: { id: number; targetKind: string | null; targetId: number | null }
}) {
  const [confirmRecoverKey, setConfirmRecoverKey] = useState<number | null>(null)
  const [recoverBusyKey, setRecoverBusyKey] = useState<number | null>(null)
  if (!files.length) return null
  return (
    <div className="ib-upload-tray" role="list" aria-label={t('收件箱附件队列')}>
      {files.map(f => {
        const pct = f.status === 'done' ? 100 : uploadPercent(f.loaded, f.size)
        const targetKind = f.targetKind ?? (itemFallback && f.errorCode === 'item_converted' ? itemFallback.targetKind : null)
        const targetId = f.targetId ?? (itemFallback && f.errorCode === 'item_converted' ? itemFallback.targetId : null)
        const canRecoverToNote = f.status === 'error' && f.errorCode === 'item_converted' && f.itemId != null && targetKind === 'note' && targetId != null
        const convertedToTask = f.status === 'error' && f.errorCode === 'item_converted' && targetKind === 'task' && targetId != null
        return (
          <div key={f.key} className={`ib-upload-row is-${f.status}`} role="listitem">
            <span className="ib-upload-name">{f.name}</span>
            <span className="ib-upload-size">{humanBytes(f.size)}</span>
            <span className="ib-upload-state">
              {f.status === 'uploading' ? `${pct}%` : f.status === 'done' ? t('已上传') : f.status === 'error' ? t('失败') : f.status === 'cancelled' ? t('已取消') : t('待上传')}
            </span>
            {f.status === 'error' && f.itemId != null && !canRecoverToNote && !convertedToTask && f.errorCode !== 'upload_cancelled' && (
              <button type="button" className="btn btn-sm" onClick={() => void uploads.uploadForItem(f.itemId!, f.key).then(r => { if (r.ok) onAfterChange?.() })}>
                {t('重试')}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" aria-label={t('移除')} onClick={() => void uploads.remove(f.key).then(() => onAfterChange?.())}>
              <X size={13} />
            </button>
            {f.status === 'cancelled' && f.errorCode === 'upload_cancelled' && (
              <div className="ib-upload-recover" role="status">
                <span>{t('上传已被其他窗口取消，如需附件请重新添加文件。')}</span>
              </div>
            )}
            {canRecoverToNote && (
              <div className="ib-upload-recover" role="alert">
                <span>{t('文件还未入库（该记录已转为便签 #{id}）', { id: targetId! })}</span>
                {confirmRecoverKey === f.key ? <>
                  <span>{t('确认将 {name} 附加到便签 #{id}？', { name: f.name, id: targetId! })}</span>
                  <button type="button" className="btn btn-primary btn-sm" disabled={recoverBusyKey === f.key} onClick={() => {
                    setRecoverBusyKey(f.key)
                    void uploads.recoverFileToNote(f.itemId!, f.key, targetId!).then(r => {
                      setRecoverBusyKey(null)
                      if (r.ok) { setConfirmRecoverKey(null); onAfterChange?.() }
                    })
                  }}>{t('确认附加')}</button>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirmRecoverKey(null)}>{t('取消')}</button>
                </> : (
                  <button type="button" className="btn btn-sm" onClick={() => setConfirmRecoverKey(f.key)}>
                    {t('附加到目标便签 #{id}', { id: targetId! })}
                  </button>
                )}
              </div>
            )}
            {convertedToTask && (
              <div className="ib-upload-recover" role="alert">
                <span>{t('文件还未入库（该记录已转为任务 #{id}）', { id: targetId! })}</span>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function Capture({ select, refresh, onCaptured }: { onCaptured?: () => void; select: (id: number) => void; refresh: (createdId?: number) => void }) {
  const uploads = useContext(Uploads)!
  const snap = useInboxUploadSnapshot(uploads)
  const draft = summarizeItemQueue(snap.items, null)
  const activeCapture = snap.capture
  const activeQueue = activeCapture ? summarizeItemQueue(snap.items, activeCapture.itemId) : null
  const [content, setContent] = useState('')
  const [title, setTitle] = useState('')
  const [labels, setLabels] = useState('')
  const [priority, setPriority] = useState('normal')
  const [lastBody, setLastBody] = useState('')
  const [original, setOriginal] = useState<Item>()
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const pendingDraftKeysRef = useRef<number[]>([])

  useEffect(() => {
    setOriginal(undefined)
    if (!activeCapture?.deduplicated) return
    let active = true
    request<Item>('/inbox/' + activeCapture.itemId).then(row => { if (active) setOriginal(row) }).catch(() => {})
    return () => { active = false }
  }, [activeCapture?.itemId, activeCapture?.deduplicated])

  const write = useWrite('capture', (receipt, a) => {
    if (!receipt.deduplicated) onCaptured?.()
    setLastBody(a.body)
    const keys = pendingDraftKeysRef.current
    pendingDraftKeysRef.current = []
    if (keys.length > 0) {
      if (receipt.deduplicated) {
        uploads.bindDraftToItem(receipt.id, keys, { deduplicated: true })
        refresh()
        return
      }
      uploads.bindDraftToItem(receipt.id, keys, { deduplicated: false })
      setContent(''); setTitle(''); setLabels(''); setPriority('normal')
      refresh(receipt.id)
      void uploads.uploadForItem(receipt.id).then(() => { refresh(receipt.id) })
      return
    }
    uploads.setCaptureResult(receipt.id, !!receipt.deduplicated)
    setContent(''); setTitle(''); setLabels(''); setPriority('normal')
    refresh(receipt.deduplicated ? undefined : receipt.id)
  })

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(e.clipboardData?.files ?? [])
    if (!pasted.length) return
    e.preventDefault()
    uploads.addDraft(pasted)
  }
  function onDrop(e: DragEvent<HTMLElement>) {
    const dropped = Array.from(e.dataTransfer?.files ?? [])
    if (!dropped.length) return
    e.preventDefault()
    setDragging(false)
    uploads.addDraft(dropped)
  }

  const canSubmit = !write.locked && !draft.busy && !draft.hasFailed && (!!content.trim() || draft.total > 0)
  const visibleCaptureFiles = activeCapture && !activeCapture.deduplicated
    ? (activeQueue?.list ?? []).filter(f => f.status !== 'done')
    : []
  const captureHasFiles = !!activeQueue && activeQueue.total > 0
  const captureStatus: 'none' | 'dedup' | 'uploading' | 'partial_failed' | 'cancelled' | 'all_done' | 'text_done' =
    !activeCapture ? 'none'
      : activeCapture.deduplicated ? 'dedup'
      : activeQueue?.hasFailed ? 'partial_failed'
      : activeQueue?.hasPending ? 'uploading'
      : activeCapture.cancelled ? 'cancelled'
      : captureHasFiles ? 'all_done'
      : 'text_done'

  return <section
    className={'card ib-capture' + (dragging ? ' is-dragging' : '')}
    onDragOver={e => { if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) { e.preventDefault(); setDragging(true) } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
    onDrop={onDrop}
  >
    <form onSubmit={e => {
      e.preventDefault()
      if (!canSubmit) return
      uploads.clearCaptureBanner()
      const draftFiles = draft.list.filter(f => f.status !== 'cancelled')
      pendingDraftKeysRef.current = draftFiles.map(f => f.key)
      const fallbackText = content.trim() || draftFiles.map(f => f.name).join(', ')
      const payload: Record<string, unknown> = { content: fallbackText, title, tags: tags(labels), priority }
      if (draftFiles.length > 0) {
        payload.uploadIntents = draftFiles.map(f => ({ key: f.intentKey, name: f.name, bytes: f.size, mime: f.mime }))
      }
      void write.submit(intent('/inbox', payload))
    }}>
      <fieldset disabled={write.locked || draft.busy}>
        <textarea rows={3} maxLength={16000} aria-label={t('粘贴链接或文字')} placeholder={t('粘贴链接或文字')}
          value={content} onChange={e => { setContent(e.target.value) }} onPaste={onPaste} />
        <div className="ib-fields">
          <input className="input" maxLength={200} aria-label={t('标题（可选）')} placeholder={t('标题（可选）')}
            value={title} onChange={e => setTitle(e.target.value)} />
          <input className="input" aria-label={t('标签')} placeholder={t('标签，用逗号分隔')}
            value={labels} onChange={e => setLabels(e.target.value)} />
          <select className="input" aria-label={t('优先级')} value={priority} onChange={e => setPriority(e.target.value)}>{options(priorities())}</select>
          <input ref={fileRef} type="file" hidden multiple accept={INBOX_ACCEPT}
            onChange={e => { const list = Array.from(e.target.files ?? []); e.target.value = ''; uploads.addDraft(list) }} />
          <button type="button" className="btn btn-sm" aria-label={t('添加附件')} onClick={() => fileRef.current?.click()}>
            <Paperclip size={15} /> {t('附件')}
          </button>
          <button className="btn btn-primary" disabled={!canSubmit}>{write.busy ? <Spinner /> : <Plus size={16} />}{t('收录')}</button>
        </div>
      </fieldset>
    </form>
    {snap.draftError && <div className="alert" role="alert">{snap.draftError}</div>}
    {activeCapture?.deduplicated && draft.total > 0 && <div className="alert" role="status">
      {t('已命中同空间去重，所选附件未自动附加。请打开原记录上传附件，或移除队列。')}
    </div>}
    <UploadQueueTray files={draft.list} uploads={uploads} />
    {write.notice}
    {captureStatus === 'uploading' && activeCapture && activeQueue && (
      <div className="ib-feedback is-uploading" role="status">
        <Spinner />
        <span>{t('文字已保存，正在上传 {done}/{total}', { done: activeQueue.done, total: activeQueue.total })}</span>
        <button className="ib-result" onClick={() => select(activeCapture.itemId)}>
          {t('查看记录')} #{activeCapture.itemId}
        </button>
        <button type="button" className="btn btn-sm" onClick={() => void uploads.cancelAllForItem(activeCapture.itemId).then(() => refresh(activeCapture.itemId))}>
          {t('取消上传')}
        </button>
      </div>
    )}
    {captureStatus === 'partial_failed' && activeCapture && activeQueue && (
      <div className="alert" role="alert">
        <span>{t('部分文件失败（已上传 {done}/{total}，失败 {failed}）', { done: activeQueue.done, total: activeQueue.total, failed: activeQueue.failed })}</span>
        {' '}
        <button className="ib-result" onClick={() => select(activeCapture.itemId)}>
          {t('查看记录')} #{activeCapture.itemId}
        </button>
      </div>
    )}
    {captureStatus === 'cancelled' && activeCapture && (
      <div className="ib-feedback is-neutral" role="status">
        <span>{t('仅保留文字，已取消上传')}</span>
        <button className="ib-result" onClick={() => select(activeCapture.itemId)}>
          {t('查看记录')} #{activeCapture.itemId}
        </button>
      </div>
    )}
    {(captureStatus === 'all_done' || captureStatus === 'text_done' || captureStatus === 'dedup') && activeCapture && !write.locked && (
      <div className="ib-feedback" role="status">
        <Check size={16} />
        <button className="ib-result" onClick={() => select(activeCapture.itemId)}>
          {captureStatus === 'dedup' ? t('已存在，查看原记录')
            : captureStatus === 'all_done' ? t('全部收录') + ' · ' + t('查看记录')
            : t('已收录，查看记录')} #{activeCapture.itemId}{original && ' · ' + original.title}
        </button>
        {captureStatus === 'dedup' && lastBody && <button className="btn btn-sm" onClick={() => {
          const parsed = JSON.parse(lastBody) as Record<string, unknown>
          delete parsed.uploadIntents
          const draftFiles = draft.list.filter(f => f.status !== 'cancelled')
          pendingDraftKeysRef.current = draftFiles.map(f => f.key)
          if (draftFiles.length > 0) {
            parsed.uploadIntents = draftFiles.map(f => ({ key: f.intentKey, name: f.name, bytes: f.size, mime: f.mime }))
          }
          void write.submit(intent('/inbox', { ...parsed, allowDuplicate: true, originItemId: activeCapture.itemId }))
        }}>{t('仍另存一份并关联来源')}</button>}
      </div>
    )}
    {visibleCaptureFiles.length > 0 && (
      <UploadQueueTray files={visibleCaptureFiles} uploads={uploads} onAfterChange={refresh} />
    )}
  </section>
}

function LinkedTasksSection({ item, noteId, openTask, openNote }: {
  item: Item
  noteId: number
  openTask: Props['openTask']
  openNote: Props['openNote']
}) {
  const [tasks, setTasks] = useState<LinkedTask[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [defaultTaskId, setDefaultTaskId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [showCustom, setShowCustom] = useState(false)
  const [customTitle, setCustomTitle] = useState('')
  const [customDesc, setCustomDesc] = useState('')
  const seqRef = useRef(0)

  async function loadTasks(cursor?: string) {
    const seq = ++seqRef.current
    if (!cursor) { setLoading(true); setLoadFailed(false) }
    try {
      const qs = new URLSearchParams({ limit: '5', ...(cursor ? { cursor } : {}) }).toString()
      const page = await request<LinkedTasksPage>(`/inbox/${item.id}/linked-tasks?${qs}`)
      if (seq !== seqRef.current) return
      setTotal(page.total)
      setDefaultTaskId(page.defaultTaskId)
      setNextCursor(page.nextCursor)
      setTasks(prev => cursor ? [...prev, ...page.items] : page.items)
    } catch {
      if (seq === seqRef.current) setLoadFailed(true)
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    void loadTasks()
    return () => { seqRef.current++ }
  }, [item.id, noteId])

  const defaultWrite = useWrite(`followup:${item.id}:${noteId}`, () => {
    void loadTasks()
  })
  const customWrite = useWrite(`custom-task:${item.id}:${noteId}`, () => {
    setCustomTitle('')
    setCustomDesc('')
    setShowCustom(false)
    void loadTasks()
  })

  function createDefaultFollowUp() {
    const key = defaultFollowUpKey(item.id, noteId)
    void defaultWrite.submit({
      path: '/tasks',
      method: 'POST',
      key,
      body: JSON.stringify({
        title: item.title,
        description: item.sourceUrl ? item.sourceUrl : '',
        sourceKind: 'note',
        sourceId: noteId,
      }),
    })
  }

  const primaryTaskId = defaultTaskId ?? (tasks[0]?.id ?? null)

  return (
    <section className="ib-linked-tasks" aria-label={t('关联任务')}>
      <div className="ib-enrich-head">
        <strong>{t('关联任务')} ({total})</strong>
        <button type="button" className="btn btn-sm" onClick={() => void loadTasks()}>{t('刷新')}</button>
      </div>
      {loadFailed && (
        <button type="button" className="btn btn-sm" onClick={() => void loadTasks()}>{t('加载失败，重试')}</button>
      )}
      {loading && <Spinner />}
      {!loading && tasks.length > 0 && (
        <div className="ib-linked-list" role="list">
          {tasks.map(tk => (
            <button key={tk.id} type="button" className="ib-linked-row" role="listitem" onClick={() => openTask(tk.id)}>
              <span className="ib-linked-title">#{tk.id} {tk.title}</span>
              <span className="ib-mode-chip">{taskState(tk.status)}</span>
              {tk.id === defaultTaskId && <span className="ib-mode-chip">{t('默认跟进')}</span>}
              <ArrowUpRight size={13} />
            </button>
          ))}
          {nextCursor && (
            <button type="button" className="btn btn-sm" onClick={() => void loadTasks(nextCursor)}>{t('加载更多')}</button>
          )}
        </div>
      )}
      {!loading && !loadFailed && total === 0 && (
        <p className="ib-enrich-note">{t('暂无关联跟进任务。')}</p>
      )}
      {defaultWrite.notice}
      {customWrite.notice}
      <div className="ib-actions">
        <button className="btn btn-primary" onClick={() => openNote(noteId)}>
          {t('打开便签')} #{noteId}<ArrowUpRight size={15} />
        </button>
        {!loading && primaryTaskId != null ? (
          <button type="button" className="btn" onClick={() => openTask(primaryTaskId)}>
            {t('打开任务')} #{primaryTaskId} <ArrowUpRight size={14} />
          </button>
        ) : (
          <button type="button" className="btn" disabled={loading || defaultWrite.locked} onClick={createDefaultFollowUp}>
            {defaultWrite.busy ? <Spinner /> : <Plus size={14} />} {t('创建关联任务')}
          </button>
        )}
        <button type="button" className="btn" onClick={() => setShowCustom(v => !v)}>
          <Plus size={14} /> {t('新建其他关联任务')}
        </button>
      </div>
      {showCustom && (
        <form className="ib-custom-task-form" onSubmit={e => {
          e.preventDefault()
          const trimmed = customTitle.trim()
          if (!trimmed || customWrite.locked) return
          void customWrite.submit(intent('/tasks', {
            title: trimmed,
            description: customDesc.trim(),
            sourceKind: 'note',
            sourceId: noteId,
          }))
        }}>
          <p className="ib-enrich-note">{t('将创建另一项独立任务，不会覆盖或合并已有任务。')}</p>
          <label>{t('任务标题')}
            <input className="input" maxLength={200} required value={customTitle} onChange={e => setCustomTitle(e.target.value)} placeholder={t('例如：核对附件清单')} />
          </label>
          <label>{t('任务说明（可选）')}
            <textarea className="input" rows={2} maxLength={4000} value={customDesc} onChange={e => setCustomDesc(e.target.value)} />
          </label>
          <div className="ib-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={customWrite.locked || !customTitle.trim()}>
              {customWrite.busy ? <Spinner /> : <Plus size={13} />} {t('确认创建')}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setShowCustom(false)}>{t('取消')}</button>
          </div>
        </form>
      )}
    </section>
  )
}

function ConvertedTargetBanner({ item, openProject, onLinked }: {
  item: Item
  openProject: (id: number) => void
  onLinked: () => void
}) {
  const isNote = item.targetKind === 'note'
  const projects = item.targetProjects ?? []
  const [showLink, setShowLink] = useState(false)
  const [pick, setPick] = useState<ProjectOption[]>([])
  const [linking, setLinking] = useState(false)
  const [linkMsg, setLinkMsg] = useState('')
  const [linkErr, setLinkErr] = useState('')
  const canLink = isNote || projects.length === 0

  async function submitLinks() {
    if (!pick.length || !item.targetId || linking) return
    setLinking(true)
    setLinkMsg('')
    setLinkErr('')
    const failed: string[] = []
    let ok = 0
    for (const p of pick) {
      try {
        await request(`/projects/${p.id}/links`, {
          method: 'POST',
          body: JSON.stringify({ kind: isNote ? 'note' : 'task', id: String(item.targetId) }),
        })
        ok += 1
      } catch {
        failed.push(`#${p.id} ${p.name}`)
      }
    }
    setLinking(false)
    if (failed.length) {
      setLinkErr(t('部分项目关联失败：{names}（请核对项目状态或跨项目依赖）', { names: failed.join('、') }))
    }
    if (ok > 0) {
      setPick([])
      setShowLink(false)
      setLinkMsg(t('已补关联 {n} 个项目（未重复创建记录）', { n: ok }))
      onLinked()
    }
  }

  return (
    <section className="ib-target-receipt" aria-label={t('转换结果')}>
      <div className="ib-target-head">
        <strong>
          <Check size={14} />{' '}
          {isNote ? t('已转为便签 #{id}', { id: item.targetId! }) : t('已转为任务 #{id}', { id: item.targetId! })}
        </strong>
        {isNote && item.targetScope && (
          <span className={'ib-badge' + (item.targetScope === 'project_only' ? ' is-project-only' : '')}>
            {item.targetScope === 'project_only' ? t('项目资料') : t('普通')}
          </span>
        )}
      </div>
      <div className="ib-target-projects">
        <span className="ib-proj-sub">{t('所属项目')}：</span>
        {projects.length === 0 ? (
          <span className="ib-grant-muted">{t('未归入项目')}</span>
        ) : (
          projects.map(p => (
            <button
              key={p.id}
              type="button"
              className="btn btn-sm ib-open-proj-btn"
              onClick={() => openProject(p.id)}
            >
              <FolderKanban size={13} />
              <span>{t('打开项目')}：{p.name} (#{p.id})</span>
              {p.archived && <span className="ib-badge is-muted">{t('已归档')}</span>}
              <ArrowUpRight size={13} />
            </button>
          ))
        )}
      </div>
      {!isNote && item.targetTask && (
        <div className="ib-target-dispatch" role="status">
          <span className="ib-proj-sub">{t('负责人')}：</span>
          <span>
            {item.targetTask.assigneeKind === 'agent'
              ? `${item.targetTask.assigneeName} #${item.targetTask.assigneeId}`
              : t('由我处理')}
          </span>
          <span className="ib-badge">
            {item.targetTask.queueEnabled ? queueState(item.targetTask.queueState) : t('未启用自动领取')}
          </span>
          {(item.targetTask.dueAt || item.targetTask.dueDate) && (
            <span className="ib-grant-muted">
              {t('截止时间')}：{item.targetTask.dueAt ? new Date(item.targetTask.dueAt).toLocaleString() : item.targetTask.dueDate}
            </span>
          )}
        </div>
      )}
      {linkMsg && <div className="ib-feedback" role="status">{linkMsg}</div>}
      {linkErr && <div className="alert" role="alert">{linkErr}</div>}
      {canLink ? (
        <div className="ib-post-link">
          <button type="button" className="btn btn-sm" onClick={() => { setShowLink(v => !v); setLinkErr('') }}>
            <FolderKanban size={13} /> {showLink ? t('收起补关联') : t('补关联项目')}
          </button>
          {showLink && (
            <div className="ib-post-link-body">
              <p className="ib-proj-hint">{t('直接关联现有目标记录，不会再次创建新便签或任务。')}</p>
              <ProjectTargetPicker
                mode={isNote ? 'multi' : 'single'}
                selected={pick}
                onChange={setPick}
                excludeIds={projects.map(p => p.id)}
                disabled={linking}
                label={t('选择要补关联的项目')}
              />
              <div className="ib-actions">
                <button type="button" className="btn btn-primary btn-sm" disabled={linking || !pick.length} onClick={() => void submitLinks()}>
                  {linking ? <Spinner /> : <Check size={13} />} {t('确认补关联')}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => { setShowLink(false); setPick([]) }}>{t('取消')}</button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p className="ib-proj-hint">{t('任务仅可归属一个项目，如需变更请前往项目空间处理。')}</p>
      )}
    </section>
  )
}

function Review({ item, openTask, openNote, refresh, reload, silentReload, close }: {
  item: Item
  openTask: Props['openTask']
  openNote: Props['openNote']
  refresh: () => void
  reload: () => void
  silentReload: () => void
  close: () => void
}) {
  const uploads = useContext(Uploads)!
  const uploadSnap = useInboxUploadSnapshot(uploads)
  const localQueue = summarizeItemQueue(uploadSnap.items, item.id)

  const [convertingMode, setConvertingMode] = useState<'note' | 'task' | null>(null)
  const [confirmCancelUploads, setConfirmCancelUploads] = useState(false)
  const [content, setContent] = useState(item.content)
  const [title, setTitle] = useState(item.title)
  const [labels, setLabels] = useState(item.tags.join(', '))
  const [priority, setPriority] = useState(item.priority)
  const [taskTitle, setTaskTitle] = useState(item.title)
  const [taskDesc, setTaskDesc] = useState(item.content)
  const [taskPriority, setTaskPriority] = useState(item.priority)
  const [taskDueMode, setTaskDueMode] = useState<'' | 'date' | 'time'>('')
  const [taskDueValue, setTaskDueValue] = useState('')
  const [taskAssignee, setTaskAssignee] = useState('owner')
  const [taskQueueEnabled, setTaskQueueEnabled] = useState(false)
  const [taskQueuePolicy, setTaskQueuePolicy] = useState('manual_only')
  const [taskQueueAutoRetry, setTaskQueueAutoRetry] = useState(false)
  const [taskQueueLeaseTtlS, setTaskQueueLeaseTtlS] = useState(300)
  const [taskQueueMaxAttempts, setTaskQueueMaxAttempts] = useState(1)
  const { agents, failed: agentsFailed, loading: agentsLoading, reload: reloadAgents } = useAssignees(true)
  const [selectedProjects, setSelectedProjects] = useState<ProjectOption[]>([])
  const [noteScope, setNoteScope] = useState<NoteScope>('normal')
  const [candidates, setCandidates] = useState<CandidateProject[]>([])
  const [candidateNotice, setCandidateNotice] = useState('')
  const [projRefreshToken, setProjRefreshToken] = useState(0)
  const [atts, setAtts] = useState<InboxAttachment[]>([])
  const [uploadIntents, setUploadIntents] = useState<InboxUploadIntent[]>([])
  const [uploadErr, setUploadErr] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const path = '/inbox/' + item.id

  const selectedAgent = taskAssignee !== 'owner'
    ? agents.find(a => String(a.id) === taskAssignee)
    : undefined
  const isAgentTask = taskAssignee !== 'owner'
  const selectedAgentLoading = isAgentTask && agentsLoading
  const selectedAgentUnavailable = isAgentTask && !agentsLoading && !selectedAgent
  const selectedAgentCanClaim = agentCanAutoClaim(selectedAgent)
  const canSubmitAutoClaim = isAgentTask && taskQueueEnabled && selectedAgentCanClaim && !selectedAgentUnavailable && !selectedAgentLoading
  const invalidDue = taskDueMode === 'date'
    ? !/^\d{4}-\d{2}-\d{2}$/.test(taskDueValue)
    : taskDueMode === 'time'
      ? !taskDueValue || !Number.isFinite(Date.parse(taskDueValue))
      : false

  useEffect(() => {
    if (taskAssignee !== 'owner' && !selectedAgentCanClaim && taskQueueEnabled) {
      setTaskQueueEnabled(false)
    }
  }, [taskAssignee, selectedAgentCanClaim, taskQueueEnabled])

  useEffect(() => {
    setConvertingMode(null)
    setConfirmCancelUploads(false)
    setTaskDueMode('')
    setTaskDueValue('')
    setTaskAssignee('owner')
    setTaskQueueEnabled(false)
    setTaskQueuePolicy('manual_only')
    setTaskQueueAutoRetry(false)
    setTaskQueueLeaseTtlS(300)
    setTaskQueueMaxAttempts(1)
    setSelectedProjects([])
    setNoteScope('normal')
    setCandidateNotice('')
  }, [item.id])

  useEffect(() => {
    setTitle(item.title)
    setContent(item.content)
    setLabels(item.tags.join(', '))
    setPriority(item.priority)
    setTaskTitle(item.title)
    setTaskDesc(item.content)
    setTaskPriority(item.priority)
  }, [item.id, item.version])

  const activeSelectedProjects = selectedProjects.filter(p => !p.archived && !p.missing)
  const hasInvalidSelected = selectedProjects.some(p => p.archived || p.missing)
  useEffect(() => {
    if (activeSelectedProjects.length === 0 && noteScope === 'project_only') {
      setNoteScope('normal')
    }
  }, [activeSelectedProjects.length, noteScope])

  async function loadAtts() {
    try {
      const res = await request<{ items: InboxAttachment[]; uploadIntents?: InboxUploadIntent[] }>(`/inbox/${item.id}/attachments`)
      setAtts(res.items)
      setUploadIntents(res.uploadIntents ?? [])
    } catch {}
  }
  useEffect(() => { void loadAtts() }, [item.id, item.version])
  useEffect(() => {
    return uploads.onItemChange(changedId => {
      if (changedId === item.id) void loadAtts()
    })
  }, [uploads, item.id])

  const write = useWrite(path, () => { refresh(); reload() }, {
    onProjectError: () => setProjRefreshToken(n => n + 1),
    onAssigneeError: () => reloadAgents(),
    onTargetUnlinked: () => { refresh(); reload() },
  })
  const patch = (fields: object) => write.submit(intent(path, { version: item.version, ...fields }, 'PATCH'))
  const dirty = title !== item.title || labels !== item.tags.join(', ') || priority !== item.priority

  function openProject(projectId: number) {
    close()
    navigateProject(projectId)
  }

  async function handlePickCandidate(c: CandidateProject) {
    setCandidateNotice('')
    try {
      const detail = await request<ProjectOption>(`/projects/${c.id}`)
      if (detail.archived) {
        setCandidateNotice(t('候选项目 #{id} {name} 已归档，不可选择。', { id: c.id, name: detail.name }))
        return
      }
      const next: ProjectOption = { id: detail.id, name: detail.name, version: detail.version, archived: false }
      setSelectedProjects(prev => {
        if (convertingMode === 'task') return [next]
        return prev.some(p => p.id === next.id) ? prev : [...prev, next]
      })
      if (!convertingMode) setConvertingMode('note')
    } catch {
      setCandidateNotice(t('候选项目 #{id} {name} 已删除或不可用，不可选择。', { id: c.id, name: c.name }))
    }
  }

  function handleEnterMode(mode: 'note' | 'task') {
    setCandidateNotice('')
    if (mode === 'task') {
      setTaskTitle(item.title)
      setTaskDesc(item.content)
      setTaskPriority(item.priority)
      setTaskDueMode('')
      setTaskDueValue('')
      setTaskAssignee('owner')
      setTaskQueueEnabled(false)
      setTaskQueuePolicy('manual_only')
      setTaskQueueAutoRetry(false)
      setTaskQueueLeaseTtlS(300)
      setTaskQueueMaxAttempts(1)
      if (selectedProjects.length > 1) setSelectedProjects([selectedProjects[0]])
      reloadAgents()
    }
    setConvertingMode(mode)
  }

  function handleConfirmNote() {
    if (uploadBlocked || hasInvalidSelected) return
    const payload: Record<string, unknown> = {
      version: item.version,
      content,
      tags: tags(labels),
    }
    if (activeSelectedProjects.length > 0) {
      payload.projects = activeSelectedProjects.map(p => ({ id: p.id, version: p.version }))
      payload.scope = noteScope
    }
    void write.submit(intent(path + '/convert', payload))
  }

  function handleConfirmTask() {
    if (uploadBlocked || hasInvalidSelected || !taskTitle.trim() || invalidDue || selectedAgentLoading || selectedAgentUnavailable) return
    if (isAgentTask && taskQueueEnabled && !selectedAgentCanClaim) return
    const payload: Record<string, unknown> = {
      version: item.version,
      targetKind: 'task',
    }
    if (taskTitle.trim() !== item.title) payload.title = taskTitle.trim()
    if (taskDesc !== item.content) payload.content = taskDesc
    if (taskPriority !== item.priority) payload.priority = taskPriority
    if (activeSelectedProjects.length === 1) {
      payload.projects = [{ id: activeSelectedProjects[0].id, version: activeSelectedProjects[0].version }]
    }
    if (taskDueMode === 'date') payload.dueDate = taskDueValue
    else if (taskDueMode === 'time') payload.dueAt = new Date(taskDueValue).toISOString()
    if (isAgentTask) {
      payload.assigneeKind = 'agent'
      payload.assigneeId = Number(taskAssignee)
      if (taskQueueEnabled) {
        payload.queueEnabled = true
        payload.queuePolicy = taskQueuePolicy
        payload.queueLeaseTtlS = Number.isFinite(taskQueueLeaseTtlS)
          ? Math.min(86400, Math.max(30, Math.round(taskQueueLeaseTtlS)))
          : 300
        payload.queueMaxAttempts = Number.isFinite(taskQueueMaxAttempts)
          ? Math.min(20, Math.max(1, Math.round(taskQueueMaxAttempts)))
          : 1
        const canAutoRetry = taskQueuePolicy === 'safe_readonly' || taskQueuePolicy === 'idempotent'
        payload.queueAutoRetry = canAutoRetry && taskQueueAutoRetry
      } else {
        payload.queueEnabled = false
      }
    }
    void write.submit(intent(path + '/convert', payload))
  }

  function handleUploadMore(list: File[]) {
    if (!list.length) return
    const err = uploads.addForItem(item.id, list)
    setUploadErr(err)
    if (!err) {
      void uploads.uploadForItem(item.id).then(r => {
        void loadAtts()
        if (r.ok) { refresh(); reload() }
      })
    }
  }

  const serverPendingIntents = uploadIntents.filter(ui => ui.state === 'pending')
  const orphanServerPending = serverPendingIntents.filter(
    ui => !localQueue.list.some(l => l.intentKey === ui.key && (l.status === 'queued' || l.status === 'uploading')),
  )
  const visibleLocalFiles = localQueue.list.filter(f => f.status !== 'done')
  const uploadBlocked = item.status === 'pending' && (localQueue.hasBlocking || serverPendingIntents.length > 0)

  async function detach(attachmentId: number) {
    try {
      await request(`/inbox/${item.id}/attachments/${attachmentId}`, { method: 'DELETE' })
      refresh(); reload()
    } catch {}
  }

  const noteTargetPreview = activeSelectedProjects.length
    ? t('保留为便签 → {projects} → {scope}', {
        projects: activeSelectedProjects.map(p => `#${p.id} ${p.name}`).join('、') +
          (activeSelectedProjects.length > 1 ? ' ' + t('（同一份不复制）') : ''),
        scope: noteScope === 'project_only' ? t('项目资料') : t('普通便签'),
      })
    : t('保留为便签 → 默认便签列表 → 普通便签')

  const taskTargetPreview = activeSelectedProjects.length === 1
    ? t('转待办 → #{id} {name}', { id: activeSelectedProjects[0].id, name: activeSelectedProjects[0].name })
    : t('转待办 → 默认事务中心')

  return <>
    <Meta item={item} />
    <h3>{item.title}</h3>
    {item.originItemId && <p>{t('原箱项')} #{item.originItemId}</p>}
    {convertingMode ? (
      <details className="ib-origin-preview">
        <summary>{t('查看原始正文')}</summary>
        <pre>{item.content}</pre>
      </details>
    ) : (
      <pre>{item.content}</pre>
    )}
    {item.sourceUrl && /^https?:\/\//i.test(item.sourceUrl) && <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
      {item.sourceUrl} <ArrowUpRight size={14} /></a>}

    <section className="ib-atts">
      <div className="ib-enrich-head">
        <strong><Paperclip size={14} /> {t('附件')} ({atts.length})</strong>
        {item.status === 'pending' && <>
          <input ref={fileRef} type="file" hidden multiple accept={INBOX_ACCEPT}
            onChange={e => { const list = Array.from(e.target.files ?? []); e.target.value = ''; handleUploadMore(list) }} />
          <button type="button" className="btn btn-sm" disabled={localQueue.busy} onClick={() => fileRef.current?.click()}>
            <Paperclip size={13} /> {t('上传附件')}
          </button>
        </>}
      </div>
      {uploadErr && <div className="alert" role="alert">{uploadErr}</div>}
      <UploadQueueTray
        files={visibleLocalFiles}
        uploads={uploads}
        itemFallback={{ id: item.id, targetKind: item.targetKind, targetId: item.targetId }}
        onAfterChange={() => { void loadAtts(); refresh(); reload() }}
      />
      {orphanServerPending.length > 0 && (
        <div className="ib-upload-tray" role="list" aria-label={t('收件箱附件队列')}>
          {orphanServerPending.map(ui => (
            <div key={ui.key} className="ib-upload-row is-uploading" role="listitem">
              <Spinner />
              <span className="ib-upload-name">{ui.fileName || ui.key}</span>
              <span className="ib-upload-size">{humanBytes(ui.expectedBytes)}</span>
              <span className="ib-upload-state">{t('其他窗口上传中')}</span>
            </div>
          ))}
        </div>
      )}
      {atts.map(a => (
        <div key={a.id} className="ib-att-row">
          <a href={`/api/inbox/${item.id}/attachments/${a.attachmentId}`} target="_blank" rel="noopener noreferrer">
            {a.name || `#${a.attachmentId}`}
          </a>
          <span className="ib-mode-chip">{a.state === 'committed' ? t('已入库') : t('暂存中')}</span>
          <span className="ib-upload-size">{humanBytes(a.bytes)}</span>
          {a.extractStatus === 'needs_review' && <span className="ib-mode-chip">{t('需复核')}</span>}
          {item.status === 'pending' && a.state === 'staging' && (
            <button type="button" className="btn btn-ghost btn-sm" aria-label={t('移除附件')} onClick={() => void detach(a.attachmentId)}>
              <Trash2 size={13} />
            </button>
          )}
        </div>
      ))}
    </section>

    <EnrichmentPanel
      item={item}
      onApplied={() => { refresh(); reload() }}
      onConflict={reload}
      onCandidatesLoaded={setCandidates}
      onPickCandidate={c => void handlePickCandidate(c)}
    />
    {candidateNotice && <div className="alert" role="alert">{candidateNotice}</div>}

    {write.notice}
    {write.conflict && <button className="btn" onClick={reload}>{t('刷新记录')}</button>}
    {uploadBlocked && (
      <div className={'ib-upload-block-bar' + (localQueue.hasFailed ? ' is-error' : '')} role="status">
        {localQueue.hasPending && <Spinner />}
        <span>
          {localQueue.hasFailed
            ? t('部分文件上传失败，请重试、移除或仅保留文字后再转换或忽略。')
            : localQueue.hasPending
              ? t('附件上传中（{done}/{total}），完成后才能转换或忽略。', { done: localQueue.done, total: localQueue.total })
              : t('检测到 {n} 个未完成的附件上传，完成后才能转换或忽略。', { n: serverPendingIntents.length })}
        </span>
        {confirmCancelUploads ? <>
          <button type="button" className="btn btn-sm" onClick={() => {
            setConfirmCancelUploads(false)
            void uploads.cancelAllForItem(item.id).then(() => { void loadAtts(); refresh() })
          }}>{t('确认取消上传')}</button>
          <button type="button" className="btn btn-sm" onClick={() => setConfirmCancelUploads(false)}>{t('继续等待')}</button>
        </> : <>
          <button type="button" className="btn btn-sm" onClick={() => void loadAtts()}>{t('刷新')}</button>
          <button type="button" className="btn btn-sm" onClick={() => setConfirmCancelUploads(true)}>{t('仅保留文字，取消上传')}</button>
        </>}
      </div>
    )}
    {item.targetId ? (
      <>
        <ConvertedTargetBanner item={item} openProject={openProject} onLinked={() => { refresh(); silentReload() }} />
        {item.targetKind === 'note' ? (
          <LinkedTasksSection item={item} noteId={item.targetId} openTask={openTask} openNote={openNote} />
        ) : (
          <div className="ib-actions">
            <button className="btn btn-primary" onClick={() => openTask(item.targetId!)}>
              {t('打开任务')} #{item.targetId}<ArrowUpRight size={15} /></button>
          </div>
        )}
      </>
    ) : (
      <fieldset disabled={write.locked || write.conflict}>
        {convertingMode === 'note' ? <>
          <label>{t('便签正文')}<textarea className="input" rows={6} maxLength={16000} autoFocus value={content} onChange={e => setContent(e.target.value)} /></label>
          <label>{t('标签，用逗号分隔')}<input className="input" value={labels} onChange={e => setLabels(e.target.value)} /></label>
          <p>{t('标题、来源链接、暂存附件和标签会一同保留。')}</p>
          <ProjectTargetPicker
            mode="multi"
            selected={selectedProjects}
            onChange={setSelectedProjects}
            candidates={candidates}
            disabled={write.locked || write.conflict}
            refreshToken={projRefreshToken}
          />
          <label className={'ib-scope-opt' + (activeSelectedProjects.length === 0 ? ' is-disabled' : '')}>
            <input
              type="checkbox"
              checked={noteScope === 'project_only'}
              disabled={write.locked || write.conflict || activeSelectedProjects.length === 0}
              onChange={e => setNoteScope(e.target.checked ? 'project_only' : 'normal')}
            />
            <span>
              <strong>{t('仅在项目资料视图显示')}</strong>
              <small>
                {activeSelectedProjects.length === 0
                  ? t('请先选择至少一个活跃项目，才可设为项目资料（默认普通便签）')
                  : t('从默认便签首页收起，仍可在所属项目与全局搜索中访问；不复制多份，不扩大 Agent 权限。')}
              </small>
            </span>
          </label>
          <div className="ib-target-preview" role="status">{noteTargetPreview}</div>
        </> : convertingMode === 'task' ? <>
          <label>{t('任务标题')}<input className="input" maxLength={200} autoFocus value={taskTitle} onChange={e => setTaskTitle(e.target.value)} /></label>
          <label>{t('任务描述')}<textarea className="input" rows={4} maxLength={16000} value={taskDesc} onChange={e => setTaskDesc(e.target.value)} /></label>
          <div className="ib-task-grid">
            <label>{t('优先级')}<select className="input" value={taskPriority} onChange={e => setTaskPriority(e.target.value)}>{options(priorities())}</select></label>
            <label>{t('负责人')}
              <select className="input" value={taskAssignee} onChange={e => {
                const next = e.target.value
                setTaskAssignee(next)
                if (next === 'owner') setTaskQueueEnabled(false)
                else {
                  const found = agents.find(a => String(a.id) === next)
                  if (!agentCanAutoClaim(found)) setTaskQueueEnabled(false)
                }
              }}>
                <option value="owner">{t('由我处理')}</option>
                {selectedAgentUnavailable && <option value={taskAssignee}>{t('已失效 Agent #{id}', { id: taskAssignee })}</option>}
                {agents.map(a => <option key={a.id} value={String(a.id)}>{a.name} #{a.id}</option>)}
              </select>
            </label>
            <label>{t('截止方式')}
              <select className="input" value={taskDueMode} onChange={e => {
                setTaskDueMode(e.target.value as '' | 'date' | 'time')
                setTaskDueValue('')
              }}>
                <option value="">{t('无截止时间')}</option>
                <option value="date">{t('自然日（上海）')}</option>
                <option value="time">{t('精确时刻（本地）')}</option>
              </select>
            </label>
            {taskDueMode && (
              <label>{t('截止时间')}
                <input key={taskDueMode} className="input" required
                  type={taskDueMode === 'date' ? 'date' : 'datetime-local'}
                  step={taskDueMode === 'date' ? 1 : 'any'}
                  value={taskDueValue}
                  onChange={e => setTaskDueValue(e.target.value)} />
              </label>
            )}
          </div>
          {agentsFailed && (
            <div className="alert ib-write-alert" role="alert">
              <span>{t('负责人列表加载失败')}</span>
              <button type="button" className="btn btn-sm" onClick={reloadAgents}>{t('重试')}</button>
            </div>
          )}
          {selectedAgentUnavailable && (
            <div className="alert" role="alert">{t('所选 Agent 已失效或不可用，请改选其他负责人。')}</div>
          )}
          {isAgentTask && !selectedAgentUnavailable && (
            <div className="ib-dispatch-box">
              <div className="ib-dispatch-scopes">
                <span className="ib-proj-sub">{t('权限')}：</span>
                {selectedAgent?.scopes.filter(s => s.startsWith('tasks:') || s.startsWith('queue:')).map(s => (
                  <span key={s} className="ib-scope-pill">{s}</span>
                ))}
              </div>
              <label className={'ib-scope-opt' + (!selectedAgentCanClaim ? ' is-disabled' : '')}>
                <input
                  type="checkbox"
                  checked={selectedAgentCanClaim && taskQueueEnabled}
                  disabled={write.locked || write.conflict || !selectedAgentCanClaim}
                  onChange={e => setTaskQueueEnabled(e.target.checked)}
                />
                <span>
                  <strong>{t('允许该 Agent 自动领取')}</strong>
                  <small>
                    {selectedAgentCanClaim
                      ? t('默认关闭。开启后任务创建即进入待领取队列，Agent 可按租约自动领取并提交验收。')
                      : t('该 Agent 缺少 tasks:write 或 queue:claim 权限，仅可手动指派，不可启用自动领取。')}
                  </small>
                </span>
              </label>
              {selectedAgentCanClaim && taskQueueEnabled && (
                <details className="ib-advanced-policy">
                  <summary>{t('高级重试与租约设置')}</summary>
                  <TaskQueuePolicyFields
                    policy={taskQueuePolicy} onPolicyChange={setTaskQueuePolicy}
                    autoRetry={taskQueueAutoRetry} onAutoRetryChange={setTaskQueueAutoRetry}
                    leaseTtlS={taskQueueLeaseTtlS} onLeaseTtlSChange={setTaskQueueLeaseTtlS}
                    maxAttempts={taskQueueMaxAttempts} onMaxAttemptsChange={setTaskQueueMaxAttempts}
                    disabled={write.locked || write.conflict}
                  />
                </details>
              )}
            </div>
          )}
          <ProjectTargetPicker
            mode="single"
            selected={selectedProjects}
            onChange={setSelectedProjects}
            candidates={candidates}
            disabled={write.locked || write.conflict}
            refreshToken={projRefreshToken}
          />
          <div className="ib-target-preview" role="status">
            <div>{taskTargetPreview}</div>
            <dl className="ib-dispatch-summary">
              <div>
                <dt>{t('指派')}</dt>
                <dd>{isAgentTask ? (selectedAgent ? `${selectedAgent.name} #${selectedAgent.id}` : `#${taskAssignee}`) : t('由我处理')}</dd>
              </div>
              {isAgentTask && selectedAgent && (
                <div>
                  <dt>{t('权限')}</dt>
                  <dd>{selectedAgent.scopes.filter(s => s.startsWith('tasks:') || s.startsWith('queue:')).join(', ') || t('仅 tasks:read')}</dd>
                </div>
              )}
              <div>
                <dt>{t('执行队列')}</dt>
                <dd>{canSubmitAutoClaim
                  ? t('启用自动领取 · {policy} · 租约 {ttl}s · 上限 {max}', {
                      policy: queuePolicy(taskQueuePolicy),
                      ttl: Number.isFinite(taskQueueLeaseTtlS) ? Math.min(86400, Math.max(30, Math.round(taskQueueLeaseTtlS))) : 300,
                      max: Number.isFinite(taskQueueMaxAttempts) ? Math.min(20, Math.max(1, Math.round(taskQueueMaxAttempts))) : 1,
                    })
                  : t('未启用自动领取')}</dd>
              </div>
              {taskDueMode && !invalidDue && (
                <div>
                  <dt>{t('截止时间')}</dt>
                  <dd>{taskDueMode === 'date' ? taskDueValue : new Date(taskDueValue).toLocaleString()}</dd>
                </div>
              )}
            </dl>
          </div>
        </> : <>
          <label>{t('标题')}<input className="input" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label>{t('标签，用逗号分隔')}<input className="input" value={labels} onChange={e => setLabels(e.target.value)} /></label>
          <label>{t('优先级')}<select className="input" value={priority} onChange={e => setPriority(e.target.value)}>{options(priorities())}</select></label>
        </>}
        <div className={'ib-actions' + (convertingMode ? ' is-sticky' : '')}>
          {convertingMode === 'note' ? <>
            <button className="btn btn-primary" disabled={uploadBlocked || hasInvalidSelected} onClick={handleConfirmNote}>
              {t('确认转为便签')}
            </button>
            <button className="btn" onClick={() => setConvertingMode(null)}>{t('取消')}</button>
          </> : convertingMode === 'task' ? <>
            <button className="btn btn-primary" disabled={uploadBlocked || hasInvalidSelected || !taskTitle.trim() || invalidDue || selectedAgentLoading || selectedAgentUnavailable} onClick={handleConfirmTask}>
              {canSubmitAutoClaim ? t('创建并启用自动领取') : t('创建待办')}
            </button>
            <button className="btn" onClick={() => setConvertingMode(null)}>{t('取消')}</button>
          </> : <>
            {dirty && <button className="btn btn-primary" disabled={!title.trim()} onClick={() => patch({ title, tags: tags(labels), priority })}>{t('保存分类')}</button>}
            {item.status === 'pending' && <button className="btn btn-primary" disabled={dirty || uploadBlocked} onClick={() => handleEnterMode('note')}>{t('保留为便签')}</button>}
            {item.status === 'pending' && <button className="btn" disabled={dirty || uploadBlocked} onClick={() => handleEnterMode('task')}>{t('转待办')}</button>}
            <button className="btn" disabled={dirty || (item.status === 'pending' && uploadBlocked)} onClick={() => patch({ status: item.status === 'pending' ? 'dismissed' : 'pending' })}>
              {item.status === 'pending' ? t('忽略') : t('恢复待整理')}</button>
          </>}
        </div>
      </fieldset>
    )}
  </>
}

function Detail({ id, close, refresh, openTask, openNote }: { id: number; close: () => void; refresh: () => void; openTask: Props['openTask']; openNote: Props['openNote'] }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [item, setItem] = useState<Item>()
  const [failed, setFailed] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const reload = () => { setItem(undefined); setEpoch(n => n + 1) }
  const silentReload = () => { setEpoch(n => n + 1) }
  useLayoutEffect(() => {
    const opener = document.activeElement
    const el = dialog.current!
    el.showModal()
    return () => {
      el.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
      else document.querySelector<HTMLTextAreaElement>('.ib-capture textarea')?.focus()
    }
  }, [])
  useEffect(() => {
    let active = true
    setFailed(false)
    request<Item>('/inbox/' + id).then(row => { if (active) setItem(row) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id, epoch])
  return <dialog ref={dialog} className="ib-detail" aria-label={t('收件箱详情')} onCancel={close}>
    <header><strong>{t('收件箱详情')} #{id}</strong><button className="btn btn-ghost" aria-label={t('关闭')} onClick={close}><X size={17} /></button></header>
    {item && <Relations kind="inbox" id={id} />}
    {item ? <Review item={item} refresh={refresh} reload={reload} silentReload={silentReload} openTask={openTask} openNote={openNote} close={close} /> : failed
      ? <button className="btn" onClick={reload}>{t('加载失败，重试')}</button> : <Spinner />}
  </dialog>
}

export function QuickCapture({ attempts, uploads, openTask, openNote, refreshMeta, onCaptured }: Props & { onCaptured?: () => void; attempts: Map<string, Attempt>; uploads: InboxUploadStore }) {
  const [selected, select] = useState<number>()
  return <Attempts.Provider value={attempts}><Uploads.Provider value={uploads}>
    <Capture select={select} refresh={refreshMeta} onCaptured={onCaptured} />
    {selected && <Detail id={selected} close={() => select(undefined)} openTask={openTask} openNote={openNote} refresh={refreshMeta} />}
  </Uploads.Provider></Attempts.Provider>
}

export default function InboxPage({ openTask, openNote, refreshMeta, attempts, uploads, target, initialView, onClearInitialView }: Props & { target?: { id?: number }; attempts: Map<string, Attempt>; uploads: InboxUploadStore; initialView?: SavedViewDto | null; onClearInitialView?: () => void }) {
  const [status, setStatus] = useState('pending')
  const [source, setSource] = useState('')
  const [tag, setTag] = useState('')
  const [selected, select] = useState<number>()
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const { savedView, setSavedView, syncView, revision, createdId, refreshView } = useSavedView()
  useEffect(() => {
    if (initialView) {
      setSavedView(initialView)
      onClearInitialView?.()
    }
  }, [initialView, onClearInitialView])
  const [checkedIds, setCheckedIds] = useState<number[]>([])
  const [batchJobs, setBatchJobs] = useState<Record<number, { id: number; status: string; mode: string }>>({})
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchMsg, setBatchMsg] = useState('')

  useEffect(() => {
    if (!target) return
    if (target.id) select(target.id)
    else document.querySelector<HTMLTextAreaElement>('.ib-capture textarea')?.focus()
  }, [target])
  const [list, setList] = useState<Page>({ items: [], nextCursor: null })
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const seq = useRef(0)
  const query = new URLSearchParams({ status, ...(source && { sourceType: source }), ...(tag && { tag: tag.trim() }) }).toString()
  async function load(cursor?: string) {
    const n = ++seq.current
    setBusy(true)
    setFailed(false)
    try {
      const page = await request<Page>('/inbox?' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''))
      if (n === seq.current) setList(old => cursor ? { ...page, items: [...old.items, ...page.items] } : page)
    } catch { if (n === seq.current) setFailed(true) }
    finally { if (n === seq.current) setBusy(false) }
  }
  useEffect(() => {
    setList({ items: [], nextCursor: null })
    setCheckedIds([])
    void load()
    return () => { seq.current++ }
  }, [query, epoch])

  const activeJobs = Object.entries(batchJobs).filter(([, j]) => j.status === 'queued' || j.status === 'running')
  const activeJobKey = activeJobs.map(([iid, j]) => `${iid}:${j.id}`).sort().join(',')
  useEffect(() => {
    if (!activeJobKey) return
    const snapshot = activeJobKey.split(',').map(pair => pair.split(':'))
    const timer = setInterval(() => {
      for (const [iid, jid] of snapshot) {
        void request<InboxEnrichment>(`/inbox/${iid}/enrichment/jobs/${jid}`).then(next => {
          setBatchJobs(prev => ({ ...prev, [Number(iid)]: { id: next.id, status: next.status, mode: next.mode } }))
        }).catch(() => {})
      }
    }, 800)
    return () => clearInterval(timer)
  }, [activeJobKey])

  async function cancelBatchActive() {
    if (!activeJobs.length) return
    setBatchBusy(true)
    try {
      await Promise.all(activeJobs.map(([iid, j]) =>
        request<InboxEnrichment>(`/inbox/${iid}/enrichment/${j.id}/cancel`, { method: 'POST', body: '{}' })
          .then(next => setBatchJobs(prev => ({ ...prev, [Number(iid)]: { id: next.id, status: next.status, mode: next.mode } })))
          .catch(() => {})))
      setBatchMsg(t('已取消运行中的批量任务'))
    } finally { setBatchBusy(false) }
  }

  function toggleCheck(id: number) {
    setCheckedIds(prev => prev.includes(id)
      ? prev.filter(x => x !== id)
      : prev.length >= INBOX_BATCH_LIMIT ? prev : [...prev, id])
  }

  async function runBatchEnrich() {
    if (!checkedIds.length) return
    setBatchBusy(true); setBatchMsg('')
    try {
      const res = await request<{ jobs: InboxEnrichment[]; rejected: Array<{ itemId: number; code: string }> }>(
        '/inbox/enrichment/batch',
        {
          method: 'POST',
          body: JSON.stringify({ itemIds: checkedIds, mode: 'rules', key: crypto.randomUUID() }),
        },
      )
      const next: Record<number, { id: number; status: string; mode: string }> = { ...batchJobs }
      for (const j of res.jobs) next[j.itemId] = { id: j.id, status: j.status, mode: j.mode }
      setBatchJobs(next)
      setBatchMsg(t('已提交 {n} 条规则建议任务', { n: res.jobs.length }))
      setCheckedIds([])
    } catch {
      setBatchMsg(t('批量生成失败，请重试'))
    } finally { setBatchBusy(false) }
  }

  const refresh = (id?: number) => { setEpoch(n => n + 1); refreshView(id) }
  return <Attempts.Provider value={attempts}><Uploads.Provider value={uploads}><div className="page ib-page">
    <SavedViewsBar
      resourceKind="inbox"
      activeView={savedView}
      onSelectView={setSavedView}
      externalEditView={editView}
      onClearExternalEdit={() => setEditView(null)}
      onChanged={refreshView}
      getCurrentFilter={(): InboxViewFilter => {
        const f: InboxViewFilter = { status: status as InboxViewFilter['status'] }
        if (source) f.sourceType = source as InboxViewFilter['sourceType']
        if (tag.trim()) f.tags = [tag.trim().replace(/^#/, '')]
        return f
      }}
    />
    <Capture select={select} refresh={refresh} />
    {savedView ? (
      <ViewResultsPanel
        view={savedView}
        onViewUpdated={syncView}
        revision={revision}
        createdId={createdId}
        onEdit={() => setEditView(savedView)}
        onOpenItem={(item) => select(Number(item.id))}
      />
    ) : <>
    <div className="ib-filters">
      <select className="input" aria-label={t('整理状态')} value={status} onChange={e => setStatus(e.target.value)}>{options(states())}</select>
      <select className="input" aria-label={t('来源类型')} value={source} onChange={e => setSource(e.target.value)}>
        <option value="">{t('全部来源')}</option>{options(sources())}</select>
      <input className="input" placeholder={t('按标签筛选')} aria-label={t('按标签筛选')} value={tag} onChange={e => setTag(e.target.value)} />
    </div>
    {(checkedIds.length > 0 || activeJobs.length > 0 || batchMsg) && (
      <div className="ib-batch-bar" role="status">
        {checkedIds.length > 0 && <>
          <span>{t('已选 {n}/{max} 条', { n: checkedIds.length, max: INBOX_BATCH_LIMIT })}</span>
          <button type="button" className="btn btn-primary btn-sm" disabled={batchBusy} onClick={() => void runBatchEnrich()}>
            <Sparkles size={13} /> {t('批量生成建议')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setCheckedIds([])}>{t('清空选择')}</button>
        </>}
        {activeJobs.length > 0 && (
          <button type="button" className="btn btn-sm" disabled={batchBusy} onClick={() => void cancelBatchActive()}>
            <X size={13} /> {t('取消全部')} ({activeJobs.length})
          </button>
        )}
        {batchMsg && <span>{batchMsg}</span>}
      </div>
    )}
    <div className="ib-list" aria-busy={busy}>
      {list.items.map(row => {
        const bj = batchJobs[row.id]
        return <div key={row.id} className="ib-row-wrap">
          {row.status === 'pending' && (
            <input type="checkbox" className="ib-row-check" aria-label={t('选择') + ' ' + row.title}
              checked={checkedIds.includes(row.id)} onChange={() => toggleCheck(row.id)} />
          )}
          <button className="ib-row" onClick={() => select(row.id)}>
            <span><strong>{row.title}</strong><Meta item={row} enrichStatus={bj?.status} enrichMode={bj?.mode} /></span><ChevronRight size={17} />
          </button>
        </div>
      })}
    </div>
    {busy ? <Spinner /> : failed ? <button className="btn" onClick={() => load(list.nextCursor ?? undefined)}>{t('加载失败，重试')}</button>
      : !list.items.length ? <div className="empty"><Inbox size={24} />{t('暂无记录，粘贴链接或文字即可收录。')}</div>
      : list.nextCursor && <button className="btn" onClick={() => load(list.nextCursor!)}>{t('加载更多')}</button>}
    </>}
    {selected && <Detail id={selected} close={() => select(undefined)} openTask={openTask} openNote={openNote} refresh={() => { refresh(); refreshMeta() }} />}
  </div></Uploads.Provider></Attempts.Provider>
}
