import { useEffect, useState } from 'react'
import { ChevronRight, NotebookPen, RefreshCw } from 'lucide-react'
import type { Incident, IncidentDetail, IncidentFilter } from '../../../shared/incidents'
import { incidentsApi } from '../../lib/api/incidents'
import { Button, Drawer, Empty, Spinner } from '../../components/ui'
import { localeTag, t } from '../../lib/i18n'

function date(at: string) {
  return new Date(at).toLocaleString(localeTag())
}

function kind(item: Incident) {
  return item.kind === 'missing' ? t('Push 断报') : t('探测或任务失败')
}

function eventLabel(event: IncidentDetail['timeline'][number]['event'] | null) {
  switch (event) {
    case 'opened': return t('首次发现')
    case 'last': return t('最后一次失败')
    case 'recovered': return t('故障已恢复')
    case 'reported': return t('重新收到上报')
    case 'maintenance': return t('进入维护')
    case 'paused': return t('已暂停')
    case 'deleted': return t('观测项已删除')
    case 'reconfigured': return t('断报规则已重设')
    default: return t('未结束')
  }
}

function review(item: IncidentDetail) {
  return [
    t('故障复盘 #{id} · 观测项 #{monitor}', { id: item.id, monitor: item.monitorId }),
    kind(item) + ' · ' + t('{n} 次异常', { n: item.occurrences }),
    ...item.timeline.map(e => eventLabel(e.event) + ' · ' + date(e.at)),
    '', t('影响范围'), '', t('故障原因'), '', t('处理与预防措施'), '',
  ].join('\n')
}

function IncidentDrawer({ id, close, changed }: { id: number; close: () => void; changed: () => void }) {
  const [item, setItem] = useState<IncidentDetail>()
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let alive = true
    incidentsApi.detail(id).then(data => { if (alive) setItem(data) })
      .catch(e => { if (alive) setError(e.message) })
    return () => { alive = false }
  }, [id])

  async function save() {
    if (!draft?.trim() || saving) return
    setError('')
    setSaving(true)
    try {
      await incidentsApi.confirm(id, draft)
      changed()
      setItem(await incidentsApi.detail(id))
      setDraft(undefined)
    } catch (e) { setError((e as Error).message) }
    finally { setSaving(false) }
  }

  return <Drawer open onClose={close} title={t('故障记录 #{id}', { id })} footer={<>
    <Button variant="ghost" onClick={close}>{t('关闭')}</Button>
    {item && !item.note && (draft === undefined
      ? <Button variant="primary" onClick={() => setDraft(review(item))}><NotebookPen size={15} />{t('生成复盘草稿')}</Button>
      : <Button variant="primary" disabled={saving || !draft.trim()} onClick={save}>{t('保存复盘便签')}</Button>)}
  </>}>
    {error && <div className="alert" role="alert">{error}</div>}
    {!item && !error && <Spinner />}
    {item && <section className="incident-detail">
      <strong>{kind(item)} · {t('{n} 次异常', { n: item.occurrences })}</strong>
      <p>{t('观测项')} #{item.monitorId} · {eventLabel(item.endReason)}</p>
      <ol aria-label={t('故障时间线')}>
        {item.timeline.map(e => <li key={e.event}>{eventLabel(e.event)} <time dateTime={e.at}>{date(e.at)}</time></li>)}
      </ol>
      {item.note ? <article>
        <strong>{t('复盘便签 #{id}', { id: item.note.id })}</strong>
        <p>{item.note.content}</p>
      </article> : draft !== undefined && <label>
        <span>{t('仅填写摘要，勿粘贴原始消息、网址或凭据。')}</span>
        <textarea className="input" rows={13} maxLength={4000} value={draft} aria-label={t('复盘草稿')}
          disabled={saving} onChange={e => setDraft(e.target.value)} />
      </label>}
    </section>}
  </Drawer>
}

export function IncidentDesk({ monitorId, clear, names, targetId, onTargetDone }: {
  targetId?: number; onTargetDone?: () => void
  monitorId?: number; clear: () => void; names: Map<number, string>
}) {
  const [filter, setFilter] = useState<IncidentFilter>('all')
  const [selected, setSelected] = useState<number>()
  useEffect(() => {
    if (targetId) {
      setSelected(targetId)
      onTargetDone?.()
    }
  }, [targetId, onTargetDone])
  const [items, setItems] = useState<Incident[]>([])
  const [cursor, setCursor] = useState<number>()
  const [next, setNext] = useState<number | null>(null)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    setError('')
    setLoading(true)
    if (!cursor) { setItems([]); setNext(null) }
    incidentsApi.list(filter, monitorId, cursor).then(page => {
      if (!alive) return
      setItems(prev => cursor ? [...prev, ...page.items] : page.items)
      setNext(page.nextCursor)
    }).catch(e => { if (alive) setError(e.message) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [filter, monitorId, cursor, revision])

  function refresh() { setCursor(undefined); setRevision(v => v + 1) }
  const filters = { all: t('全部'), open: t('未结束'), closed: t('已结束') }
  return <section className="incident-desk" aria-label={t('故障记录')}>
    <div className="filters">
      {(Object.keys(filters) as IncidentFilter[]).map(key =>
        <button key={key} className={'chip' + (filter === key ? ' active' : '')} aria-pressed={filter === key}
          onClick={() => { setCursor(undefined); setFilter(key) }}>{filters[key]}</button>)}
      {monitorId && <Button size="sm" onClick={clear}>{names.get(monitorId) || '#' + monitorId} · {t('清空筛选')}</Button>}
      <span className="grow" />
      <Button size="sm" onClick={refresh}><RefreshCw size={14} />{t('刷新')}</Button>
    </div>
    {error && <div className="alert" role="alert">{error}</div>}
    {!loading && !items.length && !error && <Empty title={t('暂无匹配的故障记录')} />}
    {items.map(item => <button key={item.id} className="incident-row" onClick={() => setSelected(item.id)}>
      <span className="incident-name"><strong>{names.get(item.monitorId) || t('观测项') + ' #' + item.monitorId}</strong>
        <small>#{item.id} · {kind(item)}</small></span>
      <span className={'incident-state ' + item.state}>{eventLabel(item.endReason)}</span>
      <span>{t('{n} 次异常', { n: item.occurrences })}</span>
      <time dateTime={item.openedAt}>{date(item.openedAt)}</time>
      {item.noteId ? <NotebookPen aria-label={t('复盘便签 #{id}', { id: item.noteId })} size={16} /> : <ChevronRight size={16} />}
    </button>)}
    {loading ? <Spinner /> : next && <Button onClick={() => {
      setCursor(next)
      if (cursor === next) setRevision(v => v + 1)
    }}>{t('加载更多故障记录')}</Button>}
    {selected && <IncidentDrawer key={selected} id={selected} close={() => setSelected(undefined)} changed={refresh} />}
  </section>
}
