import { Relations } from '../components/Relations'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronRight, Inbox, Plus, X } from 'lucide-react'
import { request } from '../lib/api'
import { t } from '../lib/i18n'
import { Spinner } from '../components/ui'
import '../styles/inbox.css'

type Item = {
  id: number; version: number; title: string; content: string; tags: string[]; priority: string
  sourceType: string; sourceUrl: string | null; capturedAt: string; createdByKind: string
  createdByName: string; createdById: string; status: string; targetKind: string; targetId: number | null; originItemId: number | null
}
type Page = { items: Item[]; nextCursor: string | null }
type Receipt = { id: number; version: number; deduplicated?: boolean; noteId?: number; taskId?: number }
export type Attempt = { path: string; method: string; body: string; key: string }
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

function Meta({ item }: { item: Item }) {
  const source: Record<string, string> = sources()
  const status: Record<string, string> = states()
  const priority: Record<string, string> = priorities()
  return <span className="ib-meta">
    <span className="ib-source">{source[item.sourceType]}</span>
    <span>{item.createdByKind === 'owner' ? t('自己') : 'Agent · ' + item.createdByName + ' #' + item.createdById}</span>
    <time dateTime={item.capturedAt}>{new Date(item.capturedAt).toLocaleString()}</time>
    <span>{status[item.status]}</span>
    {item.priority !== 'normal' && <span className={'ib-' + item.priority}>{priority[item.priority]}</span>}
    {item.tags.map(tag => <span key={tag}>#{tag}</span>)}
  </span>
}

function Capture({ select, refresh }: { select: (id: number) => void; refresh: () => void }) {
  const [content, setContent] = useState('')
  const [title, setTitle] = useState('')
  const [labels, setLabels] = useState('')
  const [priority, setPriority] = useState('normal')
  const [saved, setSaved] = useState<{ receipt: Receipt; body: string }>()
  const [original, setOriginal] = useState<Item>()
  useEffect(() => {
    setOriginal(undefined)
    if (!saved?.receipt.deduplicated) return
    let active = true
    request<Item>('/inbox/' + saved.receipt.id).then(row => { if (active) setOriginal(row) }).catch(() => {})
    return () => { active = false }
  }, [saved])
  const write = useWrite('capture', (receipt, a) => {
    setSaved({ receipt, body: a.body })
    setContent(''); setTitle(''); setLabels(''); setPriority('normal')
    refresh()
  })
  return <section className="card ib-capture">
    <form onSubmit={e => {
      e.preventDefault()
      if (!write.locked && content.trim()) {
        setSaved(undefined)
        void write.submit(intent('/inbox', { content, title, tags: tags(labels), priority }))
      }
    }}>
      <fieldset disabled={write.locked}>
        <textarea rows={3} maxLength={16000} aria-label={t('粘贴链接或文字')} placeholder={t('粘贴链接或文字')}
          value={content} onChange={e => { setContent(e.target.value); setSaved(undefined) }} />
        <div className="ib-fields">
          <input className="input" maxLength={200} aria-label={t('标题（可选）')} placeholder={t('标题（可选）')}
            value={title} onChange={e => setTitle(e.target.value)} />
          <input className="input" aria-label={t('标签')} placeholder={t('标签，用逗号分隔')}
            value={labels} onChange={e => setLabels(e.target.value)} />
          <select className="input" aria-label={t('优先级')} value={priority} onChange={e => setPriority(e.target.value)}>{options(priorities())}</select>
          <button className="btn btn-primary" disabled={!content.trim()}>{write.busy ? <Spinner /> : <Plus size={16} />}{t('收录')}</button>
        </div>
      </fieldset>
    </form>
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
  const path = '/inbox/' + item.id
  const write = useWrite(path, () => { refresh(); reload() })
  const patch = (fields: object) => write.submit(intent(path, { version: item.version, ...fields }, 'PATCH'))
  const dirty = title !== item.title || labels !== item.tags.join(', ') || priority !== item.priority
  return <>
    <Meta item={item} />
    <h3>{item.title}</h3>
    {item.originItemId && <p>{t('原箱项')} #{item.originItemId}</p>}
    <pre>{item.content}</pre>
    {item.sourceUrl && /^https?:\/\//i.test(item.sourceUrl) && <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
      {item.sourceUrl} <ArrowUpRight size={14} /></a>}
    {write.notice}
    {write.conflict && <button className="btn" onClick={reload}>{t('刷新记录')}</button>}
    {item.targetId ? <button className="btn btn-primary" onClick={() => (item.targetKind === 'task' ? openTask : openNote)(item.targetId!)}>
      {item.targetKind === 'task' ? t('打开任务') : t('打开便签')} #{item.targetId}<ArrowUpRight size={15} /></button> :
    <fieldset disabled={write.locked || write.conflict}>
      {converting ? <>
        <label>{t('便签正文')}<textarea className="input" rows={6} maxLength={16000} autoFocus value={content} onChange={e => setContent(e.target.value)} /></label>
        <p>{t('标题、来源链接和标签会一同保留。')}</p>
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
    </fieldset>}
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

export default function InboxPage({ openTask, openNote, refreshMeta, attempts, target }: Props & { target?: { id?: number }; attempts: Map<string, Attempt> }) {
  const [status, setStatus] = useState('pending')
  const [source, setSource] = useState('')
  const [tag, setTag] = useState('')
  const [selected, select] = useState<number>()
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
    void load()
    return () => { seq.current++ }
  }, [query, epoch])
  const refresh = () => setEpoch(n => n + 1)
  return <Attempts.Provider value={attempts}><div className="page ib-page">
    <Capture select={select} refresh={refresh} />
    <div className="ib-filters">
      <select className="input" aria-label={t('整理状态')} value={status} onChange={e => setStatus(e.target.value)}>{options(states())}</select>
      <select className="input" aria-label={t('来源类型')} value={source} onChange={e => setSource(e.target.value)}>
        <option value="">{t('全部来源')}</option>{options(sources())}</select>
      <input className="input" placeholder={t('按标签筛选')} aria-label={t('按标签筛选')} value={tag} onChange={e => setTag(e.target.value)} />
    </div>
    <div className="ib-list" aria-busy={busy}>
      {list.items.map(row => <button key={row.id} className="ib-row" onClick={() => select(row.id)}>
        <span><strong>{row.title}</strong><Meta item={row} /></span><ChevronRight size={17} />
      </button>)}
    </div>
    {busy ? <Spinner /> : failed ? <button className="btn" onClick={() => load(list.nextCursor ?? undefined)}>{t('加载失败，重试')}</button>
      : !list.items.length ? <div className="empty"><Inbox size={24} />{t('暂无记录，粘贴链接或文字即可收录。')}</div>
      : list.nextCursor && <button className="btn" onClick={() => load(list.nextCursor!)}>{t('加载更多')}</button>}
    {selected && <Detail id={selected} close={() => select(undefined)} openTask={openTask} openNote={openNote} refresh={() => { refresh(); refreshMeta() }} />}
  </div></Attempts.Provider>
}
