import { useEffect, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { request } from '../../lib/api'
import { t } from '../../lib/i18n'
import '../../styles/inbox.css'

type Agent = { taskIds: number[] | '*'; projectIds?: number[] | '*'; name: string; id: number; scopes: string[]; expiresAt: number; revokedAt: number | null }

export function AgentCard() {
  const [items, setItems] = useState<Agent[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [expiry, setExpiry] = useState('')
  const [scopes, setScopes] = useState<string[]>([])
  const [range, setRange] = useState('')
  const [projRange, setProjRange] = useState('')
  const [fresh, setFresh] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const choices = {
    'tasks:read': t('读取获准任务'), 'tasks:write': t('创建、开始和交付任务'),
    'queue:claim': t('自动领取队列任务'), 'queue:report': t('上报心跳、失败与队列交付'),
    'relations:read': t('读取两端均获准的关联'),
    'projects:read': t('读取获准项目'),
    'events:read': t('读取获准事件'), 'events:ack': t('确认事件消费游标'),
    'inbox:read': t('读取自己的箱项'), 'inbox:write': t('投递到自己的收件箱'),
    'notes:read': t('读取自己创建的便签'), 'notes:write': t('创建和更新自己的便签'),
    'assets:read': t('查看到期资产'), 'monitors:read': t('查看观测状态'), 'services:read': t('查看服务列表'),
  }
  async function load(next?: string) {
    const data = await request<{ items: Agent[]; nextCursor: string | null }>('/auth/agents' + (next ? '?cursor=' + next : ''))
    setItems(old => next ? [...old, ...data.items] : data.items)
    setCursor(data.nextCursor)
  }
  async function act(fn: () => Promise<void>) {
    setBusy(true)
    setFailed(false)
    try { await fn() } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  useEffect(() => { void act(() => load()) }, [])
  function toggle(scope: string, checked: boolean) {
    if (scope === 'queue:claim' || scope === 'queue:report') {
      setScopes(old => checked
        ? [...new Set([...old, 'tasks:read', 'tasks:write', scope])]
        : old.filter(s => s !== scope))
      return
    }
    const read = scope.replace(/:(write|ack)$/, ':read')
    const dep = scope.endsWith(':read') ? scope.replace(':read', ':write') : ''
    const ack = scope === 'events:read' ? 'events:ack' : ''
    const queueDeps = (scope === 'tasks:read' || scope === 'tasks:write') ? ['queue:claim', 'queue:report'] : []
    setScopes(old => checked
      ? [...new Set([...old, read, scope])]
      : old.filter(s => s !== scope && s !== dep && s !== ack && !queueDeps.includes(s)))
  }
  return <div className="card sec-card set-card set-card-sensitive ib-agents">
    <div className="section-title"><KeyRound size={15} />{t('受限 Agent 令牌')}</div>
    <p className="sec-hint">{t('写入需要读取权限。每个 Agent 只能访问自己的收件箱。')}</p>
    <form onSubmit={e => {
      e.preventDefault()
      void act(async () => {
        setFresh('')
        const taskIds = !scopes.includes('tasks:read') || !range.trim() ? [] :
          range.trim() === '*' ? '*' : range.trim().split(/[,，\s]+/).map(Number)
        const projectIds = !scopes.includes('projects:read') || !projRange.trim() ? [] :
          projRange.trim() === '*' ? '*' : projRange.trim().split(/[,，\s]+/).map(Number)
        const data = await request<{ token: string }>('/auth/agents', { method: 'POST',
          body: JSON.stringify({ name, scopes, taskIds, projectIds, expiresAt: new Date(expiry).toISOString() }) })
        setFresh(data.token)
        setRange(''); setProjRange(''); setScopes([]); setName(''); setExpiry('')
        await load()
      })
    }}>
      <div className="ib-fields">
        <label>{t('Agent 名称')}<input className="input" value={name} required maxLength={80} onChange={e => setName(e.target.value)} /></label>
        <label>{t('令牌到期时间')}<input className="input" type="datetime-local" required value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
      </div>
      <div className="ib-scopes">{Object.entries(choices).map(([scope, label]) =>
        <label key={scope}><input type="checkbox" checked={scopes.includes(scope)}
          onChange={e => toggle(scope, e.target.checked)} /> {label} <code>{scope}</code></label>)}</div>
      {scopes.includes('tasks:read') && <label>{t('额外任务 ID，逗号分隔，* 表示全部')}
        <input className="input" value={range} onChange={e => setRange(e.target.value)} />
        <small>{t('留空仅限自己创建或当前指派的任务。')}</small></label>}
      {scopes.includes('projects:read') && <label>{t('额外项目 ID，逗号分隔，* 表示全部')}
        <input className="input" value={projRange} onChange={e => setProjRange(e.target.value)} />
        <small>{t('留空仅限显式授权项目。加入项目不会扩大其他资源权限。')}</small></label>}
      <button className="btn btn-primary"  disabled={busy || !scopes.length || !name.trim() || !(Date.parse(expiry) > Date.now())}>{t('签发 Agent 令牌')}</button>
    </form>
    {failed && <div className="alert">{t('令牌操作失败，请重新核对列表。')} <button className="btn btn-sm" onClick={() => act(() => load())}>{t('刷新')}</button></div>}
    {fresh && <div className="ib-feedback">{t('令牌仅显示一次，请立即安全保存。')} <code>{fresh}</code>
      <button className="btn btn-sm" onClick={() => setFresh('')}>{t('关闭')}</button></div>}
    {items.map(item => <div className="ib-agent" key={item.id}>
      <div><strong>{item.name} #{item.id}</strong><div>{item.scopes.join(' · ')}</div>
        {item.scopes.includes('tasks:read') && <div>{t('额外任务范围')} {item.taskIds === '*' ? t('全部') : item.taskIds.join(', ') || '—'}</div>}
        {item.scopes.includes('projects:read') && <div>{t('额外项目范围')} {item.projectIds === '*' ? t('全部') : item.projectIds?.join(', ') || '—'}</div>}{new Date(item.expiresAt).toLocaleString()}</div>
      {item.revokedAt ? t('已撤销') : <button className="btn btn-sm" disabled={busy} onClick={() => {
        if (window.confirm(t('撤销此 Agent 令牌？'))) void act(async () => {
          await request('/auth/agents/' + item.id + '/revoke', { method: 'POST', body: '{}' })
          setFresh('')
          await load()
        })
      }}>{t('撤销令牌')}</button>}
    </div>)}
    {cursor && <button className="btn" disabled={busy} onClick={() => act(() => load(cursor))}>{t('加载更多')}</button>}
  </div>
}
