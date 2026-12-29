import { Relations } from '../components/Relations'
import { SavedViewsBar } from '../components/SavedViewsBar'
import { useSavedView, ViewResultsPanel } from '../components/ViewResultsPanel'
import type { InboxViewFilter, SavedViewDto } from '../../shared/views'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { ArrowUpRight, Check, ChevronRight, Inbox, Paperclip, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { request } from '../lib/api'
import { humanBytes, uploadPercent } from '../lib/images'
import { t } from '../lib/i18n'
import { Spinner } from '../components/ui'
import { EnrichmentPanel, EnrichmentStatusBadge } from './inbox/EnrichmentPanel'
import { INBOX_ACCEPT, INBOX_BATCH_LIMIT, type Attempt, type InboxAttachment, type InboxEnrichment, type Item, type Page, type Receipt } from './inbox/types'
import { useInboxFiles } from './inbox/useInboxUpload'
import '../styles/inbox.css'

export type { Attempt }
type Props = { openTask: (id: number) => void; openNote: (id: number) => void; refreshMeta: () => void }

const Attempts = createContext<Map<string, Attempt> | null>(null)
const states = () => ({ pending: t('待整理'), converted: t('已转换'), dismissed: t('已忽略'), all: t('全部') })
const sources = () => ({ link: t('链接'), text: t('文字'), web: t('网页'), agent: 'Agent', api: 'API' })
const priorities = () => ({ normal: t('普通优先级'), high: t('高优先级'), low: t('低优先级') })
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)
const tags = (text: string) => text.split(/[,，\s]+/).filter(Boolean)
const intent = (path: string, payload: object, method = 'POST'): Attempt =>
  ({ path, method, body: JSON.stringify(payload), key: crypto.randomUUID() })

// 超时和无效回执都保留同一份序列化请求，核对时不重新读取编辑框。
function useWrite(slot: string, done: (result: Receipt, attempt: Attempt) => void) {
  const [busy, setBusy] = useState(false)
  const attempts = useContext(Attempts)!
  const [pending, setPending] = useState(() => attempts.get(slot))
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  async function submit(a: Attempt) {
    if (busy) return
    attempts.set(slot, a)
    setBusy(true)
    setError('')
    try {
      const r = await request<Receipt>(a.path, { method: a.method, body: a.body,
        headers: { 'Idempotency-Key': a.key }, signal: AbortSignal.timeout(15000) })
      if (!r?.id || !r.version || (a.path.endsWith('/convert') && !r.noteId && !r.taskId) ||
          (a.path === '/inbox' && typeof r.deduplicated !== 'boolean')) throw new Error()
      attempts.delete(slot)
      setPending(undefined)
      done(r, a)
    } catch (e) {
      const status = (e as { status?: number }).status
      if (!status || status === 408 || status >= 500) setPending(a)
      else {
        attempts.delete(slot)
        setPending(undefined)
        setConflict(status === 409)
        setError(status === 409 ? t('记录已变更，请刷新后核对。') : t('未能保存，请检查输入和权限。'))
      }
    } finally { setBusy(false) }
  }
  const notice = pending ? <div className="ib-feedback" role="status">
    {t('待核对，已保留本次请求。')}
    <button className="btn btn-sm" disabled={busy} onClick={() => submit(pending)}>{t('用原键重试')}</button>
  </div> : error && <div className="alert" role="alert">{error}</div>
  return { submit, busy, locked: busy || !!pending, notice, conflict }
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

function Capture({ select, refresh }: { select: (id: number) => void; refresh: (createdId?: number) => void }) {
  const [content, setContent] = useState('')
  const [title, setTitle] = useState('')
  const [labels, setLabels] = useState('')
  const [priority, setPriority] = useState('normal')
  const [saved, setSaved] = useState<{ receipt: Receipt; body: string }>()
  const [original, setOriginal] = useState<Item>()
  const [dragging, setDragging] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [dupNotice, setDupNotice] = useState(false)
  const uploader = useInboxFiles()

  useEffect(() => {
    setOriginal(undefined)
    if (!saved?.receipt.deduplicated) return
    let active = true
    request<Item>('/inbox/' + saved.receipt.id).then(row => { if (active) setOriginal(row) }).catch(() => {})
    return () => { active = false }
  }, [saved])

  const write = useWrite('capture', async (receipt, a) => {
    setSaved({ receipt, body: a.body })
    setDupNotice(false)
    if (uploader.files.length > 0) {
      if (receipt.deduplicated) {
        // Explicit notice when deduplication skips auto-attaching queued files.
        setDupNotice(true)
        refresh()
        return
      }
      const up = await uploader.uploadAll(receipt.id)
      if (!up.ok) {
        // Keep failed files & draft state visible so owner can retry without silently dropping attachments!
        refresh(receipt.id)
        return
      }
      uploader.clear()
    }
    setContent(''); setTitle(''); setLabels(''); setPriority('normal')
    refresh(receipt.deduplicated ? undefined : receipt.id)
  })

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(e.clipboardData?.files ?? [])
    if (!pasted.length) return
    e.preventDefault()
    uploader.add(pasted)
  }
  function onDrop(e: DragEvent<HTMLElement>) {
    const dropped = Array.from(e.dataTransfer?.files ?? [])
    if (!dropped.length) return
    e.preventDefault()
    setDragging(false)
    uploader.add(dropped)
  }
  const canSubmit = !write.locked && !uploader.busy && !uploader.hasFailed && (!!content.trim() || uploader.files.length > 0)

  return <section
    className={'card ib-capture' + (dragging ? ' is-dragging' : '')}
    onDragOver={e => { if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) { e.preventDefault(); setDragging(true) } }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }}
    onDrop={onDrop}
  >
    <form onSubmit={e => {
      e.preventDefault()
      if (!canSubmit) return
      setSaved(undefined)
      const fallbackText = content.trim() || uploader.files.map(f => f.name).join(', ')
      void write.submit(intent('/inbox', { content: fallbackText, title, tags: tags(labels), priority }))
    }}>
      <fieldset disabled={write.locked || uploader.busy}>
        <textarea rows={3} maxLength={16000} aria-label={t('粘贴链接或文字')} placeholder={t('粘贴链接或文字')}
          value={content} onChange={e => { setContent(e.target.value); setSaved(undefined) }} onPaste={onPaste} />
        <div className="ib-fields">
          <input className="input" maxLength={200} aria-label={t('标题（可选）')} placeholder={t('标题（可选）')}
            value={title} onChange={e => setTitle(e.target.value)} />
          <input className="input" aria-label={t('标签')} placeholder={t('标签，用逗号分隔')}
            value={labels} onChange={e => setLabels(e.target.value)} />
          <select className="input" aria-label={t('优先级')} value={priority} onChange={e => setPriority(e.target.value)}>{options(priorities())}</select>
          <input ref={fileRef} type="file" hidden multiple accept={INBOX_ACCEPT}
            onChange={e => { const list = Array.from(e.target.files ?? []); e.target.value = ''; uploader.add(list) }} />
          <button type="button" className="btn btn-sm" aria-label={t('添加附件')} onClick={() => fileRef.current?.click()}>
            <Paperclip size={15} /> {t('附件')}
          </button>
          <button className="btn btn-primary" disabled={!canSubmit}>{write.busy ? <Spinner /> : <Plus size={16} />}{t('收录')}</button>
        </div>
      </fieldset>
    </form>
    {uploader.error && <div className="alert" role="alert">{uploader.error}</div>}
    {dupNotice && <div className="alert" role="status">
      {t('已命中同空间去重，所选附件未自动附加。请打开原记录上传附件，或移除队列。')}
    </div>}
    {uploader.files.length > 0 && (
      <div className="ib-upload-tray" role="list" aria-label={t('收件箱附件队列')}>
        {uploader.files.map(f => {
          const pct = f.status === 'done' ? 100 : uploadPercent(f.loaded, f.size)
          return (
            <div key={f.key} className={`ib-upload-row is-${f.status}`} role="listitem">
              <span className="ib-upload-name">{f.name}</span>
              <span className="ib-upload-size">{humanBytes(f.size)}</span>
              <span className="ib-upload-state">
                {f.status === 'uploading' ? `${pct}%` : f.status === 'done' ? t('已上传') : f.status === 'error' ? t('失败') : t('待上传')}
              </span>
              {f.status === 'error' && saved?.receipt.id && (
                <button type="button" className="btn btn-sm" onClick={() => void uploader.uploadAll(saved.receipt.id, f.key).then(r => { if (r.ok) refresh() })}>
                  {t('重试')}
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-sm" aria-label={t('移除')} onClick={() => uploader.remove(f.key)}>
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>
    )}
    {write.notice}
    {saved && !write.locked && <div className="ib-feedback" role="status">
      <Check size={16} />
      <button className="ib-result" onClick={() => select(saved.receipt.id)}>
        {saved.receipt.deduplicated ? t('已存在，查看原记录') : t('已收录，查看记录')} #{saved.receipt.id}{original && ' · ' + original.title}
      </button>
      {saved.receipt.deduplicated && <button className="btn btn-sm" onClick={() => write.submit(intent('/inbox',
        { ...JSON.parse(saved.body), allowDuplicate: true, originItemId: saved.receipt.id }))}>{t('仍另存一份并关联来源')}</button>}
    </div>}
  </section>
}

function Review({ item, openTask, openNote, refresh, reload }: { item: Item; openTask: Props['openTask']; openNote: Props['openNote']; refresh: () => void; reload: () => void }) {
  const [converting, setConverting] = useState(false)
  const [content, setContent] = useState(item.content)
  const [title, setTitle] = useState(item.title)
  const [labels, setLabels] = useState(item.tags.join(', '))
  const [priority, setPriority] = useState(item.priority)
  const [atts, setAtts] = useState<InboxAttachment[]>([])
  const [taskCreated, setTaskCreated] = useState<number | null>(null)
  const [taskBusy, setTaskBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const uploader = useInboxFiles()
  const path = '/inbox/' + item.id

  useEffect(() => {
    setTitle(item.title)
    setContent(item.content)
    setLabels(item.tags.join(', '))
    setPriority(item.priority)
  }, [item.id, item.version])

  async function loadAtts() {
    try {
      const res = await request<{ items: InboxAttachment[] }>(`/inbox/${item.id}/attachments`)
      setAtts(res.items)
    } catch {}
  }
  useEffect(() => { void loadAtts() }, [item.id, item.version])

  const write = useWrite(path, () => { refresh(); reload() })
  const patch = (fields: object) => write.submit(intent(path, { version: item.version, ...fields }, 'PATCH'))
  const dirty = title !== item.title || labels !== item.tags.join(', ') || priority !== item.priority

  async function handleUploadMore(list: File[]) {
    if (!list.length) return
    uploader.add(list)
  }

  const queuedSig = uploader.files.filter(f => f.status === 'queued').map(f => f.key).join(',')
  useEffect(() => {
    if (!queuedSig || uploader.busy || item.status !== 'pending') return
    void uploader.uploadAll(item.id).then(r => {
      if (r.ok) { uploader.clear(); refresh(); reload() }
      else { void loadAtts() }
    })
  }, [queuedSig, uploader.busy, item.id, item.status])

  async function detach(attachmentId: number) {
    try {
      await request(`/inbox/${item.id}/attachments/${attachmentId}`, { method: 'DELETE' })
      refresh(); reload()
    } catch {}
  }

  async function createLinkedTask(noteId: number) {
    setTaskBusy(true)
    try {
      const created = await request<{ id: number }>('/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: item.title,
          description: item.sourceUrl ? `${t('来源')}：${item.sourceUrl}` : '',
          sourceKind: 'note',
          sourceId: noteId,
        }),
        headers: { 'Idempotency-Key': crypto.randomUUID() },
      })
      setTaskCreated(created.id)
    } finally { setTaskBusy(false) }
  }

  return <>
    <Meta item={item} />
    <h3>{item.title}</h3>
    {item.originItemId && <p>{t('原箱项')} #{item.originItemId}</p>}
    <pre>{item.content}</pre>
    {item.sourceUrl && /^https?:\/\//i.test(item.sourceUrl) && <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
      {item.sourceUrl} <ArrowUpRight size={14} /></a>}

    <section className="ib-atts">
      <div className="ib-enrich-head">
        <strong><Paperclip size={14} /> {t('附件')} ({atts.length})</strong>
        {item.status === 'pending' && <>
          <input ref={fileRef} type="file" hidden multiple accept={INBOX_ACCEPT}
            onChange={e => { const list = Array.from(e.target.files ?? []); e.target.value = ''; void handleUploadMore(list) }} />
          <button type="button" className="btn btn-sm" disabled={uploader.busy} onClick={() => fileRef.current?.click()}>
            <Paperclip size={13} /> {t('上传附件')}
          </button>
        </>}
      </div>
      {uploader.error && <div className="alert" role="alert">{uploader.error}</div>}
      {uploader.files.length > 0 && (
        <div className="ib-upload-tray" role="list" aria-label={t('收件箱附件队列')}>
          {uploader.files.map(f => {
            const pct = f.status === 'done' ? 100 : uploadPercent(f.loaded, f.size)
            return (
              <div key={f.key} className={`ib-upload-row is-${f.status}`} role="listitem">
                <span className="ib-upload-name">{f.name}</span>
                <span className="ib-upload-size">{humanBytes(f.size)}</span>
                <span className="ib-upload-state">
                  {f.status === 'uploading' ? `${pct}%` : f.status === 'done' ? t('已上传') : f.status === 'error' ? t('失败') : t('待上传')}
                </span>
                {f.status === 'error' && (
                  <button type="button" className="btn btn-sm" onClick={() => void uploader.uploadAll(item.id, f.key).then(r => { if (r.ok) { uploader.remove(f.key); refresh(); reload() } })}>
                    {t('重试')}
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm" aria-label={t('移除')} onClick={() => uploader.remove(f.key)}>
                  <X size={13} />
                </button>
              </div>
            )
          })}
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
    />

    {write.notice}
    {write.conflict && <button className="btn" onClick={reload}>{t('刷新记录')}</button>}
    {item.targetId ? (
      <div className="ib-actions">
        <button className="btn btn-primary" onClick={() => (item.targetKind === 'task' ? openTask : openNote)(item.targetId!)}>
          {item.targetKind === 'task' ? t('打开任务') : t('打开便签')} #{item.targetId}<ArrowUpRight size={15} /></button>
        {item.targetKind === 'note' && !taskCreated && (
          <button className="btn" disabled={taskBusy} onClick={() => void createLinkedTask(item.targetId!)}>
            {taskBusy ? <Spinner /> : <Plus size={14} />} {t('创建关联任务')}
          </button>
        )}
        {taskCreated && (
          <button className="btn" onClick={() => openTask(taskCreated)}>
            {t('打开任务')} #{taskCreated} <ArrowUpRight size={14} />
          </button>
        )}
      </div>
    ) : (
      <fieldset disabled={write.locked || write.conflict || uploader.busy}>
        {converting ? <>
          <label>{t('便签正文')}<textarea className="input" rows={6} maxLength={16000} autoFocus value={content} onChange={e => setContent(e.target.value)} /></label>
          <p>{t('标题、来源链接、暂存附件和标签会一同保留。')}</p>
        </> : <label>{t('标题')}<input className="input" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></label>}
        <label>{t('标签，用逗号分隔')}<input className="input" value={labels} onChange={e => setLabels(e.target.value)} /></label>
        {!converting && <label>{t('优先级')}<select className="input" value={priority} onChange={e => setPriority(e.target.value)}>{options(priorities())}</select></label>}
        <div className="ib-actions">
          {converting ? <>
            <button className="btn btn-primary" onClick={() => write.submit(intent(path + '/convert',
              { version: item.version, content, tags: tags(labels) }))}>{t('确认转为便签')}</button>
            <button className="btn" onClick={() => setConverting(false)}>{t('取消')}</button>
          </> : <>
            {dirty && <button className="btn btn-primary" disabled={!title.trim()} onClick={() => patch({ title, tags: tags(labels), priority })}>{t('保存分类')}</button>}
            {item.status === 'pending' && <button className="btn btn-primary" disabled={dirty} onClick={() => setConverting(true)}>{t('保留为便签')}</button>}
            {item.status === 'pending' && <button className="btn" disabled={dirty} onClick={() =>
              write.submit(intent(path + '/convert', { version: item.version, targetKind: 'task' }))}>{t('转待办')}</button>}
            <button className="btn" disabled={dirty} onClick={() => patch({ status: item.status === 'pending' ? 'dismissed' : 'pending' })}>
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
    {item ? <Review item={item} refresh={refresh} reload={reload} openTask={openTask} openNote={openNote} /> : failed
      ? <button className="btn" onClick={reload}>{t('加载失败，重试')}</button> : <Spinner />}
  </dialog>
}

export function QuickCapture({ attempts, openTask, openNote, refreshMeta }: Props & { attempts: Map<string, Attempt> }) {
  const [selected, select] = useState<number>()
  return <Attempts.Provider value={attempts}>
    <Capture select={select} refresh={refreshMeta} />
    {selected && <Detail id={selected} close={() => select(undefined)} openTask={openTask} openNote={openNote} refresh={refreshMeta} />}
  </Attempts.Provider>
}

export default function InboxPage({ openTask, openNote, refreshMeta, attempts, target, initialView, onClearInitialView }: Props & { target?: { id?: number }; attempts: Map<string, Attempt>; initialView?: SavedViewDto | null; onClearInitialView?: () => void }) {
  const [status, setStatus] = useState('pending')
  const [source, setSource] = useState('')
  const [tag, setTag] = useState('')
  const [selected, select] = useState<number>()
  const [editView, setEditView] = useState<SavedViewDto | null>(null)
  const { savedView, setSavedView, revision, createdId, refreshView } = useSavedView()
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
  return <Attempts.Provider value={attempts}><div className="page ib-page">
    <SavedViewsBar
      resourceKind="inbox"
      activeViewId={savedView?.id ?? null}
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
  </div></Attempts.Provider>
}
