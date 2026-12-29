import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, Copy, KeyRound, RotateCcw, ShieldAlert } from 'lucide-react'
import { request } from '../../lib/api'
import { localeTag, t } from '../../lib/i18n'
import { taskState } from '../../lib/workflow'
import {
  NoteGrantPicker,
  ProjectGrantPicker,
  TaskGrantPicker,
  type GrantRange,
  type NoteGrantItem,
  type ProjectGrantItem,
  type TaskGrantItem,
} from './AgentGrantPickers'
import '../../styles/inbox.css'

type NoteMeta = {
  id: number
  title: string
  archived: boolean
  scope: 'normal' | 'project_only'
  projects: Array<{ id: number; name: string; archived: boolean }>
}
type ProjectMeta = { id: number; name: string; archived: boolean }
type TaskMeta = { id: number; title: string; status: string; projectId: number | null; projectName: string | null }
type ResourceMeta = {
  notes: Record<string, NoteMeta>
  projects: Record<string, ProjectMeta>
  tasks: Record<string, TaskMeta>
}

type Agent = {
  id: number
  name: string
  description?: string
  scopes: string[]
  noteIds: number[] | '*'
  taskIds: number[] | '*'
  projectIds?: number[] | '*'
  expiresAt: number
  revokedAt: number | null
  lastUsedAt?: number | null
}

const emptyRange = <T,>(): GrantRange<T> => ({ wildcard: false, items: [] })

const SCOPE_DEPS: Record<string, string> = {
  'notes:write': 'notes:read',
  'inbox:write': 'inbox:read',
  'tasks:write': 'tasks:read',
  'queue:claim': 'tasks:read + tasks:write',
  'queue:report': 'tasks:read + tasks:write',
  'events:ack': 'events:read',
}

function formatLocalDatetime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function AgentCard() {
  const formRef = useRef<HTMLFormElement>(null)
  const [items, setItems] = useState<Agent[]>([])
  const [meta, setMeta] = useState<ResourceMeta>({ notes: {}, projects: {}, tasks: {} })
  const [cursor, setCursor] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [expiry, setExpiry] = useState('')
  const [scopes, setScopes] = useState<string[]>([])
  const [noteRange, setNoteRange] = useState<GrantRange<NoteGrantItem>>(emptyRange())
  const [projectRange, setProjectRange] = useState<GrantRange<ProjectGrantItem>>(emptyRange())
  const [taskRange, setTaskRange] = useState<GrantRange<TaskGrantItem>>(emptyRange())
  const [reissueInfo, setReissueInfo] = useState<{ fromId: number; fromName: string; skipped: number } | null>(null)
  const [fresh, setFresh] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')

  const choices: Array<[string, string]> = [
    ['tasks:read', t('读取获准任务')],
    ['tasks:write', t('创建、开始和交付任务')],
    ['queue:claim', t('自动领取队列任务')],
    ['queue:report', t('上报心跳、失败与队列交付')],
    ['relations:read', t('读取两端均获准的关联')],
    ['projects:read', t('读取获准项目')],
    ['events:read', t('读取获准事件')],
    ['events:ack', t('确认事件消费游标')],
    ['inbox:read', t('读取自己的箱项')],
    ['inbox:write', t('投递到自己的收件箱')],
    ['notes:read', t('读取已授权便签（含自己创建及额外指定）')],
    ['notes:write', t('创建新便签，并更新上述已授权便签')],
    ['assets:read', t('查看到期资产')],
    ['monitors:read', t('查看观测状态')],
    ['services:read', t('查看服务列表')],
  ]

  async function load(next?: string) {
    const qs = '/auth/agents?includeMeta=1' + (next ? '&cursor=' + encodeURIComponent(next) : '')
    const data = await request<{ items: Agent[]; nextCursor: string | null; meta?: ResourceMeta }>(qs)
    setItems((old) => (next ? [...old, ...data.items] : data.items))
    setCursor(data.nextCursor)
    if (data.meta) {
      setMeta((old) =>
        next
          ? {
              notes: { ...old.notes, ...data.meta!.notes },
              projects: { ...old.projects, ...data.meta!.projects },
              tasks: { ...old.tasks, ...data.meta!.tasks },
            }
          : data.meta!,
      )
    }
  }

  async function act(fn: () => Promise<void>) {
    setBusy(true)
    setFailed(false)
    setErrorMsg('')
    try {
      await fn()
    } catch (err) {
      setFailed(true)
      const msg = err instanceof Error ? err.message : ''
      if (msg && !/pfa_/.test(msg)) setErrorMsg(msg)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void act(() => load())
  }, [])

  function toggle(scope: string, checked: boolean) {
    if (scope === 'queue:claim' || scope === 'queue:report') {
      setScopes((old) =>
        checked ? [...new Set([...old, 'tasks:read', 'tasks:write', scope])] : old.filter((s) => s !== scope),
      )
      return
    }
    const read = scope.replace(/:(write|ack)$/, ':read')
    const dep = scope.endsWith(':read') ? scope.replace(':read', ':write') : ''
    const ack = scope === 'events:read' ? 'events:ack' : ''
    const queueDeps = scope === 'tasks:read' || scope === 'tasks:write' ? ['queue:claim', 'queue:report'] : []
    setScopes((old) =>
      checked
        ? [...new Set([...old, read, scope])]
        : old.filter((s) => s !== scope && s !== dep && s !== ack && !queueDeps.includes(s)),
    )
  }

  function startReissue(item: Agent) {
    let skipped = 0
    setName(item.name)
    setScopes([...item.scopes])
    setExpiry(formatLocalDatetime(Date.now() + 30 * 86_400_000))
    setFresh('')
    setCopied(false)

    if (item.noteIds === '*') {
      setNoteRange({ wildcard: true })
    } else {
      const nextNotes: NoteGrantItem[] = []
      for (const id of item.noteIds ?? []) {
        const m = meta.notes[String(id)]
        if (!m || m.archived) {
          skipped += 1
          continue
        }
        nextNotes.push({ id: m.id, title: m.title || `#${m.id}`, scope: m.scope, projects: m.projects })
      }
      setNoteRange({ wildcard: false, items: nextNotes })
    }

    const pIds = item.projectIds ?? []
    if (pIds === '*') {
      setProjectRange({ wildcard: true })
    } else {
      const nextProjects: ProjectGrantItem[] = []
      for (const id of pIds) {
        const m = meta.projects[String(id)]
        if (!m || m.archived) {
          skipped += 1
          continue
        }
        nextProjects.push({ id: m.id, name: m.name })
      }
      setProjectRange({ wildcard: false, items: nextProjects })
    }

    if (item.taskIds === '*') {
      setTaskRange({ wildcard: true })
    } else {
      const nextTasks: TaskGrantItem[] = []
      for (const id of item.taskIds ?? []) {
        const m = meta.tasks[String(id)]
        if (!m) {
          skipped += 1
          continue
        }
        nextTasks.push({ id: m.id, title: m.title, status: m.status, projectId: m.projectId, projectName: m.projectName })
      }
      setTaskRange({ wildcard: false, items: nextTasks })
    }

    setReissueInfo({ fromId: item.id, fromName: item.name, skipped })
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function resetForm() {
    setName('')
    setExpiry('')
    setScopes([])
    setNoteRange(emptyRange())
    setProjectRange(emptyRange())
    setTaskRange(emptyRange())
    setReissueInfo(null)
  }

  const hasNotesRead = scopes.includes('notes:read')
  const hasNotesWrite = scopes.includes('notes:write')
  const hasProjectsRead = scopes.includes('projects:read')
  const hasTasksRead = scopes.includes('tasks:read')
  const hasQueue = scopes.includes('queue:claim') || scopes.includes('queue:report')
  const hasAnyWildcard =
    (hasNotesRead && noteRange.wildcard) ||
    (hasProjectsRead && projectRange.wildcard) ||
    (hasTasksRead && taskRange.wildcard)

  const canSubmit = !busy && scopes.length > 0 && name.trim().length > 0 && Date.parse(expiry) > Date.now()
  const now = Date.now()

  function renderNoteIdsList(item: Agent) {
    if (item.noteIds === '*') {
      return <span className="ib-badge is-warn">{t('全部未归档便签 (*)')}</span>
    }
    if (!item.noteIds?.length) {
      return <span className="ib-grant-muted">{t('仅自己创建的便签')}</span>
    }
    const chips = item.noteIds.map((id) => {
      const m = meta.notes[String(id)]
      return (
        <span key={id} className={`ib-agent-ref${!m || m.archived ? ' is-unavailable' : ''}`}>
          <span className="ib-grant-id">#{id}</span>{' '}
          {m ? (m.title || `#${id}`) : t('已删除或不可用')}
          {m?.scope === 'project_only' && <span className="ib-badge is-project-only">{t('项目资料')}</span>}
          {m?.archived && <span className="ib-badge is-warn">{t('已归档')}</span>}
          {m?.projects?.map((p) => (
            <span key={p.id} className="ib-badge is-muted">#{p.id} {p.name}</span>
          ))}
        </span>
      )
    })
    if (chips.length > 5) {
      return (
        <details className="ib-agent-details">
          <summary>{t('自己创建 + {n} 条额外便签', { n: chips.length })}</summary>
          <div className="ib-agent-refs">{chips}</div>
        </details>
      )
    }
    return (
      <div className="ib-agent-refs">
        <span className="ib-grant-muted">{t('自己创建 +')}</span>
        {chips}
      </div>
    )
  }

  function renderProjectIdsList(item: Agent) {
    const pIds = item.projectIds ?? []
    if (pIds === '*') {
      return <span className="ib-badge is-warn">{t('全部活跃项目 (*)')}</span>
    }
    if (!pIds.length) {
      return <span className="ib-grant-muted">{t('未授权项目')}</span>
    }
    const chips = pIds.map((id) => {
      const m = meta.projects[String(id)]
      return (
        <span key={id} className={`ib-agent-ref${!m || m.archived ? ' is-unavailable' : ''}`}>
          <span className="ib-grant-id">#{id}</span> {m ? m.name : t('已删除或不可用')}
          {m?.archived && <span className="ib-badge is-warn">{t('已归档')}</span>}
        </span>
      )
    })
    if (chips.length > 5) {
      return (
        <details className="ib-agent-details">
          <summary>{t('{n} 个已授权项目', { n: chips.length })}</summary>
          <div className="ib-agent-refs">{chips}</div>
        </details>
      )
    }
    return <div className="ib-agent-refs">{chips}</div>
  }

  function renderTaskIdsList(item: Agent) {
    if (item.taskIds === '*') {
      return <span className="ib-badge is-warn">{t('全部任务 (*)')}</span>
    }
    if (!item.taskIds?.length) {
      return <span className="ib-grant-muted">{t('仅自己创建或指派')}</span>
    }
    const chips = item.taskIds.map((id) => {
      const m = meta.tasks[String(id)]
      return (
        <span key={id} className={`ib-agent-ref${!m ? ' is-unavailable' : ''}`}>
          <span className="ib-grant-id">#{id}</span> {m ? m.title : t('已删除或不可用')}
          {m && <span className="ib-badge">{taskState(m.status)}</span>}
          {m?.projectName && <span className="ib-badge is-muted">#{m.projectId} {m.projectName}</span>}
        </span>
      )
    })
    if (chips.length > 5) {
      return (
        <details className="ib-agent-details">
          <summary>{t('自己创建或指派 + {n} 条额外任务', { n: chips.length })}</summary>
          <div className="ib-agent-refs">{chips}</div>
        </details>
      )
    }
    return (
      <div className="ib-agent-refs">
        <span className="ib-grant-muted">{t('自己创建或指派 +')}</span>
        {chips}
      </div>
    )
  }

  return (
    <div className="card sec-card set-card set-card-sensitive ib-agents">
      <div className="section-title">
        <KeyRound size={15} />
        {t('受限 Agent 令牌')}
      </div>
      <p className="sec-hint">
        {t('写入与队列权限会自动勾选依赖的读取权限。每个 Agent 只能访问自己的收件箱，加入项目不会扩大其他资源权限。')}
      </p>

      {reissueInfo && (
        <div className="ib-feedback is-neutral" role="status">
          <span>
            {t('已载入「{name}」(#{id}) 的授权配置。提交后会签发新令牌，轮换时请另行撤销旧令牌。', {
              name: reissueInfo.fromName,
              id: reissueInfo.fromId,
            })}
            {reissueInfo.skipped > 0
              ? ' ' + t('已跳过 {n} 个已归档或已删除的资源。', { n: reissueInfo.skipped })
              : ''}
          </span>
          <button type="button" className="btn btn-sm" onClick={resetForm}>
            {t('取消')}
          </button>
        </div>
      )}

      <form
        ref={formRef}
        className="ib-agent-form"
        onSubmit={(e) => {
          e.preventDefault()
          void act(async () => {
            setFresh('')
            setCopied(false)
            const noteIds = !hasNotesRead
              ? []
              : noteRange.wildcard
                ? '*'
                : noteRange.items.map((x) => x.id)
            const projectIds = !hasProjectsRead
              ? []
              : projectRange.wildcard
                ? '*'
                : projectRange.items.map((x) => x.id)
            const taskIds = !hasTasksRead
              ? []
              : taskRange.wildcard
                ? '*'
                : taskRange.items.map((x) => x.id)
            const data = await request<{ token: string }>('/auth/agents', {
              method: 'POST',
              body: JSON.stringify({
                name: name.trim(),
                scopes,
                noteIds,
                projectIds,
                taskIds,
                expiresAt: new Date(expiry).toISOString(),
              }),
            })
            setFresh(data.token)
            resetForm()
            await load()
          })
        }}
      >
        <div className="ib-fields">
          <label>
            {t('Agent 名称')}
            <input
              className="input"
              value={name}
              required
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            {t('令牌到期时间')}
            <input
              className="input"
              type="datetime-local"
              required
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
            />
          </label>
        </div>
        <div className="ib-expiry-presets" aria-label={t('快捷有效期')}>
          {[
            [1, t('+1 天')],
            [7, t('+7 天')],
            [30, t('+30 天')],
          ].map(([days, label]) => (
            <button
              key={days as number}
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setExpiry(formatLocalDatetime(Date.now() + (days as number) * 86_400_000))}
            >
              {label as string}
            </button>
          ))}
        </div>

        <div className="ib-scopes">
          {choices.map(([scope, label]) => {
            const dep = SCOPE_DEPS[scope]
            const depId = dep ? `scope-dep-${scope.replace(':', '-')}` : undefined
            return (
              <div key={scope} className="ib-scope-item">
                <label className="ib-scope-label">
                  <input
                    type="checkbox"
                    checked={scopes.includes(scope)}
                    aria-describedby={depId}
                    onChange={(e) => toggle(scope, e.target.checked)}
                  />
                  <span className="ib-scope-body">
                    <span>{label}</span>
                    <code>{scope}</code>
                  </span>
                </label>
                {dep && (
                  <span id={depId} className="ib-scope-dep">
                    {t('依赖 {deps}', { deps: dep })}
                  </span>
                )}
              </div>
            )
          })}
        </div>

        {hasNotesRead && (
          <NoteGrantPicker
            value={noteRange}
            onChange={setNoteRange}
            hasWrite={hasNotesWrite}
            disabled={busy}
          />
        )}
        {hasProjectsRead && (
          <ProjectGrantPicker
            value={projectRange}
            onChange={setProjectRange}
            disabled={busy}
          />
        )}
        {hasTasksRead && (
          <TaskGrantPicker
            value={taskRange}
            onChange={setTaskRange}
            disabled={busy}
          />
        )}

        {scopes.length > 0 && (
          <div className={`ib-grant-preview${hasAnyWildcard ? ' is-warn' : ''}`} data-testid="grant-preview">
            <div className="ib-grant-preview-head">
              {hasAnyWildcard ? <ShieldAlert size={14} /> : <KeyRound size={14} />}
              <strong>{t('最小权限预览')}</strong>
            </div>
            <div className="ib-grant-preview-row">
              <span className="ib-grant-preview-label">{t('能力范围')}</span>
              <span className="ib-grant-preview-val">{scopes.join(' · ')}</span>
            </div>
            {hasNotesRead && (
              <div className="ib-grant-preview-row">
                <span className="ib-grant-preview-label">{t('便签')}</span>
                <span className="ib-grant-preview-val">
                  {noteRange.wildcard
                    ? t('全部未归档便签 (*)')
                    : noteRange.items.length > 0
                      ? t('自己创建 + {n} 条额外便签：', { n: noteRange.items.length }) +
                        noteRange.items.slice(0, 5).map((x) => `#${x.id} ${x.title}`).join('、') +
                        (noteRange.items.length > 5 ? ' …' : '')
                      : t('仅自己创建的未归档便签')}
                  {' · '}
                  {hasNotesWrite ? t('可新建并更新以上便签') : t('只读')}
                </span>
              </div>
            )}
            {hasProjectsRead && (
              <div className="ib-grant-preview-row">
                <span className="ib-grant-preview-label">{t('项目')}</span>
                <span className="ib-grant-preview-val">
                  {projectRange.wildcard
                    ? t('全部活跃项目 (*)')
                    : projectRange.items.length > 0
                      ? projectRange.items.slice(0, 5).map((x) => `#${x.id} ${x.name}`).join('、') +
                        (projectRange.items.length > 5 ? ' …' : '')
                      : t('未授权项目（不返回任何项目）')}
                </span>
              </div>
            )}
            {hasTasksRead && (
              <div className="ib-grant-preview-row">
                <span className="ib-grant-preview-label">{t('任务')}</span>
                <span className="ib-grant-preview-val">
                  {taskRange.wildcard
                    ? t('全部任务 (*)')
                    : taskRange.items.length > 0
                      ? t('自己创建或指派 + {n} 条额外任务：', { n: taskRange.items.length }) +
                        taskRange.items.slice(0, 5).map((x) => `#${x.id} ${x.title}`).join('、') +
                        (taskRange.items.length > 5 ? ' …' : '')
                      : t('仅自己创建或当前指派的任务')}
                </span>
              </div>
            )}
            {hasQueue && (
              <div className="ib-grant-preview-row">
                <span className="ib-grant-preview-label">{t('队列依赖')}</span>
                <span className="ib-grant-preview-val">{t('已自动包含 tasks:read + tasks:write')}</span>
              </div>
            )}
            {hasAnyWildcard && (
              <div className="ib-grant-warn">
                <AlertTriangle size={13} />
                <span>{t('当前包含全量授权 (*)，请确认确实需要。')}</span>
              </div>
            )}
          </div>
        )}

        <div className="ib-agent-submit">
          <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
            {t('签发 Agent 令牌')}
          </button>
        </div>
      </form>

      {failed && (
        <div className="alert" role="alert">
          {errorMsg || t('令牌操作失败，请重新核对列表。')}{' '}
          <button type="button" className="btn btn-sm" onClick={() => void act(() => load())}>
            {t('刷新')}
          </button>
        </div>
      )}

      {fresh && (
        <div className="ib-feedback" data-testid="fresh-agent-token">
          <span>{t('令牌仅显示一次，请立即安全保存。')}</span>
          <code className="ib-fresh-code">{fresh}</code>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(fresh).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              }).catch(() => {})
            }}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? t('已复制') : t('复制')}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => { setFresh(''); setCopied(false) }}>
            {t('关闭')}
          </button>
        </div>
      )}

      <div className="ib-agent-list">
        {items.map((item) => {
          const isRevoked = item.revokedAt !== null
          const isExpired = !isRevoked && item.expiresAt <= now
          const itemHasNotes = item.scopes.includes('notes:read') || (item.noteIds === '*' || (Array.isArray(item.noteIds) && item.noteIds.length > 0))
          const itemHasNotesWrite = item.scopes.includes('notes:write')
          const itemHasProjects = item.scopes.includes('projects:read') || (item.projectIds === '*' || (Array.isArray(item.projectIds) && item.projectIds.length > 0))
          const itemHasTasks = item.scopes.includes('tasks:read') || (item.taskIds === '*' || (Array.isArray(item.taskIds) && item.taskIds.length > 0))
          const itemHasQueue = item.scopes.includes('queue:claim') || item.scopes.includes('queue:report')

          return (
            <div className="ib-agent" key={item.id} data-testid={`agent-token-${item.id}`}>
              <div className="ib-agent-main">
                <div className="ib-agent-head">
                  <strong>{item.name} #{item.id}</strong>
                  {isRevoked ? (
                    <span className="ib-badge is-muted">{t('已撤销')}</span>
                  ) : isExpired ? (
                    <span className="ib-badge is-warn">{t('已过期')}</span>
                  ) : (
                    <span className="ib-badge is-ok">{t('有效')}</span>
                  )}
                </div>
                {item.description && <div className="ib-grant-muted">{item.description}</div>}
                <div className="ib-agent-scopes">
                  {item.scopes.map((s) => (
                    <code key={s} className={`ib-scope-pill${/:(write|ack)$|^queue:/.test(s) ? ' is-write' : ''}`}>
                      {s}
                    </code>
                  ))}
                </div>
                <div className="ib-agent-grants">
                  {itemHasNotes && (
                    <div className="ib-agent-grant-row">
                      <span className="ib-agent-grant-label">{t('额外便签范围')}</span>
                      <div className="ib-agent-grant-val">
                        {renderNoteIdsList(item)}
                        {itemHasNotesWrite && (
                          <div className="ib-grant-muted">{t('可新建并更新上述已授权便签')}</div>
                        )}
                      </div>
                    </div>
                  )}
                  {itemHasProjects && (
                    <div className="ib-agent-grant-row">
                      <span className="ib-agent-grant-label">{t('额外项目范围')}</span>
                      <div className="ib-agent-grant-val">{renderProjectIdsList(item)}</div>
                    </div>
                  )}
                  {itemHasTasks && (
                    <div className="ib-agent-grant-row">
                      <span className="ib-agent-grant-label">{t('额外任务范围')}</span>
                      <div className="ib-agent-grant-val">{renderTaskIdsList(item)}</div>
                    </div>
                  )}
                  {itemHasQueue && (
                    <div className="ib-agent-grant-row">
                      <span className="ib-agent-grant-label">{t('队列依赖')}</span>
                      <div className="ib-agent-grant-val ib-grant-muted">
                        {t('依赖 tasks:read + tasks:write')}
                      </div>
                    </div>
                  )}
                </div>
                <div className="ib-agent-times">
                  <span>{t('到期：')}{new Date(item.expiresAt).toLocaleString(localeTag())}</span>
                  {item.lastUsedAt ? (
                    <span>{t('最近使用：')}{new Date(item.lastUsedAt).toLocaleString(localeTag())}</span>
                  ) : null}
                  {isRevoked && item.revokedAt ? (
                    <span>{t('撤销于：')}{new Date(item.revokedAt).toLocaleString(localeTag())}</span>
                  ) : null}
                </div>
              </div>
              <div className="ib-agent-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => startReissue(item)}
                >
                  <RotateCcw size={13} />
                  {t('重新签发')}
                </button>
                {!isRevoked && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(t('撤销此 Agent 令牌？'))) {
                        void act(async () => {
                          await request('/auth/agents/' + item.id + '/revoke', { method: 'POST', body: '{}' })
                          setFresh('')
                          await load()
                        })
                      }
                    }}
                  >
                    {t('撤销令牌')}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {cursor && (
        <button type="button" className="btn" disabled={busy} onClick={() => void act(() => load(cursor))}>
          {t('加载更多')}
        </button>
      )}
    </div>
  )
}
