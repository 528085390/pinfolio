import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { ConflictError, NotFoundError, UnauthorizedError } from '../../../shared/domain/errors.js'
import { redactSecrets } from '../../../secrets/crypto.js'
import { notePreviewLabels, t } from '../../../i18n.js'
import { noteHeading } from '../../../../shared/note-preview.js'
import { authorize, type Agent } from '../../identity/domain/agent.js'
import { identity, taskRange, visible } from '../../identity/infrastructure/agent-store.js'
import { activeAttemptColumns, activeAttemptJoin, presentExecution } from '../../tasks/infrastructure/task-execution.js'
import {
  conflict,
  emptyCounts,
  emptyGrouped,
  LINK_KINDS,
  positiveId,
  type CandidatePage,
  type NoteWrite,
  type LinkKind,
  type ProjectDetail,
  type ProjectLinkItem,
  type ProjectListFilter,
  type ProjectStore,
  type ProjectSummary,
  type Row,
  type SuggestionItem,
} from '../domain/project.js'

type Value = string | number | boolean | null
type Statement = { sql: string; args: Value[] }
type Rows = readonly Row[]
type NoteInput = Pick<NoteWrite, 'content' | 'pinned'>
type NoteResult = { id: number; updatedAt: string; version: number }
type Steps<T> = Generator<Statement | { note: NoteInput }, T, Rows>
type ServiceItem = { id: string; name: string }
type HostItem = { id: string; name: string }
export type ProjectCatalog = {
  services?: () => ServiceItem[]
  hosts?: () => HostItem[]
}

const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const iso = (v: unknown) => new Date(v as string).toISOString()
const safeLabel = (v: unknown) => redactSecrets(String(v ?? '')).slice(0, 160)
const unavailable = () => new NotFoundError('Project unavailable')

function projectRange(agent: Agent) {
  if (agent.projectIds === '*') return { sql: 'TRUE', args: [] as Value[] }
  const ids = agent.projectIds
  if (!ids.length) return { sql: 'FALSE', args: [] as Value[] }
  return { sql: 'id IN (' + ids.map(() => '?').join(',') + ')', args: [...ids] }
}

function* loadAgent(agentId?: number): Steps<Agent | undefined> {
  if (!agentId) return
  const [row] = yield query('SELECT id,scopes,expires_at,revoked_at,name FROM agent_tokens WHERE id=?', agentId)
  if (!row) throw new UnauthorizedError()
  const agent = identity(row)
  authorize(agent, 'projects:read')
  return agent
}

// 便签在项目/候选列表里的安全标题：只取 Markdown 标题（先脱敏），未命名便签绝不拿正文首行充当标题。
function noteTitle(content: unknown): string {
  const heading = noteHeading(String(content ?? ''), undefined, notePreviewLabels())
  return heading || t('无标题')
}

function* resolveLink(
  link: Row,
  agent: Agent | undefined,
  catalog: ProjectCatalog,
  pg: boolean,
): Steps<ProjectLinkItem | null> {
  const kind = String(link.kind) as LinkKind
  const resourceId = String(link.resource_id)
  const createdAt = iso(link.created_at)
  const linkId = positiveId(link.id)
  const missing = (): ProjectLinkItem | null => agent
    ? null
    : { id: linkId, kind, resourceId, title: null, status: 'unavailable', createdAt }

  if (kind === 'note') {
    if (agent) {
      if (!agent.scopes.includes('notes:read')) return null
      const range = visible(agent)
      const [row] = yield query(
        `SELECT id,content,version,archived FROM notes WHERE id=? AND NOT archived AND ${range.sql}`,
        positiveId(resourceId),
        ...range.args,
      )
      if (!row) return missing()
      return {
        id: linkId,
        kind,
        resourceId,
        title: noteTitle(row.content),
        status: 'available',
        meta: { version: Number(row.version) },
        createdAt,
      }
    }
    const noteId = positiveId(resourceId)
    const [row] = yield query(
      'SELECT id,content,version,archived,scope FROM notes WHERE id=?',
      noteId,
    )
    if (!row) {
      return {
        id: linkId,
        kind,
        resourceId,
        title: null,
        status: 'unavailable',
        meta: { reason: 'deleted' },
        createdAt,
      }
    }
    const scope = String(row.scope) === 'project_only' ? 'project_only' : 'normal'
    if (row.archived) {
      // 归档与删除分别展示：保持 status='unavailable'（兼容交付审核语义），同时附带只读标题与 reason='archived'。
      return {
        id: linkId,
        kind,
        resourceId,
        title: noteTitle(row.content),
        status: 'unavailable',
        meta: { reason: 'archived', archived: true, scope, version: Number(row.version) },
        createdAt,
      }
    }
    const [cnt] = yield query(
      `SELECT COUNT(*) AS n
       FROM project_links pl
       JOIN projects p ON p.id=pl.project_id
       WHERE pl.kind='note' AND pl.resource_id=? AND NOT p.archived`,
      String(noteId),
    )
    return {
      id: linkId,
      kind,
      resourceId,
      title: noteTitle(row.content),
      status: 'available',
      meta: {
        version: Number(row.version),
        scope,
        archived: false,
        activeProjectCount: Number(cnt?.n ?? 0),
      },
      createdAt,
    }
  }

  if (kind === 'task') {
    if (agent && !agent.scopes.includes('tasks:read')) return null
    const range = agent ? taskRange(agent) : { sql: 'TRUE', args: [] as Value[] }
    const [row] = yield query(
      `SELECT id,title,status,priority,assignee_kind,assignee_id,assignee_name,version FROM tasks WHERE id=? AND ${range.sql}`,
      positiveId(resourceId),
      ...range.args,
    )
    if (!row) return missing()
    return {
      id: linkId,
      kind,
      resourceId,
      title: safeLabel(row.title),
      status: 'available',
      meta: {
        taskStatus: String(row.status),
        priority: String(row.priority),
        assigneeKind: String(row.assignee_kind),
        assigneeId: String(row.assignee_id),
        assigneeName: String(row.assignee_name ?? ''),
        version: Number(row.version),
      },
      createdAt,
    }
  }

  if (kind === 'asset') {
    if (agent && !agent.scopes.includes('assets:read')) return null
    const [row] = yield query('SELECT id,name,kind FROM assets WHERE id=?', positiveId(resourceId))
    if (!row) return missing()
    return {
      id: linkId,
      kind,
      resourceId,
      title: safeLabel(row.name),
      status: 'available',
      meta: { assetKind: String(row.kind ?? '') },
      createdAt,
    }
  }

  if (kind === 'monitor') {
    if (agent && !agent.scopes.includes('monitors:read')) return null
    const [row] = yield query('SELECT id,name,active,type FROM monitors WHERE id=?', positiveId(resourceId))
    if (!row) return missing()
    return {
      id: linkId,
      kind,
      resourceId,
      title: safeLabel(row.name),
      status: 'available',
      meta: { active: Boolean(row.active), type: String(row.type ?? '') },
      createdAt,
    }
  }

  if (kind === 'service') {
    if (agent && !agent.scopes.includes('services:read')) return null
    if (catalog.services) {
      const found = catalog.services().find(s => s.id === resourceId)
      if (!found) return missing()
      return { id: linkId, kind, resourceId, title: safeLabel(found.name), status: 'available', createdAt }
    }
    if (pg) {
      const [row] = yield query('SELECT id,name,kind FROM services WHERE id=?', resourceId)
      if (!row) return missing()
      return {
        id: linkId,
        kind,
        resourceId,
        title: safeLabel(row.name),
        status: 'available',
        meta: { serviceKind: String(row.kind ?? 'service') },
        createdAt,
      }
    }
    return missing()
  }

  if (kind === 'host') {
    // 当前无 hosts:read Agent scope；默认零泄露隐藏，仅所有者可见。
    if (agent) return null
    if (catalog.hosts) {
      const found = catalog.hosts().find(h => h.id === resourceId)
      if (!found) return missing()
      return { id: linkId, kind, resourceId, title: safeLabel(found.name), status: 'available', createdAt }
    }
    if (pg) {
      const [row] = yield query('SELECT id,label FROM host_configs WHERE id=?', resourceId)
      if (!row) return missing()
      return { id: linkId, kind, resourceId, title: safeLabel(row.label), status: 'available', createdAt }
    }
    return missing()
  }

  return missing()
}

function formatSummary(row: Row, counts: Record<LinkKind, number>): ProjectSummary {
  return {
    id: positiveId(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    archived: Boolean(row.archived),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    archivedAt: row.archived_at ? iso(row.archived_at) : null,
    counts,
  }
}

function* countLinks(projectId: number, agent: Agent | undefined, catalog: ProjectCatalog, pg: boolean): Steps<{
  counts: Record<LinkKind, number>
  items: ProjectLinkItem[]
  taskProgress: { todo: number; doing: number; in_review: number; done: number; cancelled: number }
}> {
  const rows = yield query(
    'SELECT id,kind,resource_id,created_at FROM project_links WHERE project_id=? ORDER BY kind ASC, id DESC',
    projectId,
  )
  const counts = emptyCounts()
  const items: ProjectLinkItem[] = []
  const taskProgress = { todo: 0, doing: 0, in_review: 0, done: 0, cancelled: 0 }
  for (const link of rows) {
    const resolved = yield* resolveLink(link, agent, catalog, pg)
    if (!resolved) continue
    items.push(resolved)
    counts[resolved.kind] += 1
    if (resolved.kind === 'task' && resolved.status === 'available' && resolved.meta?.taskStatus) {
      const st = String(resolved.meta.taskStatus) as keyof typeof taskProgress
      if (st in taskProgress) taskProgress[st] += 1
    }
  }
  return { counts, items, taskProgress }
}

function* listProjects(filter: ProjectListFilter, catalog: ProjectCatalog, pg: boolean): Steps<{
  items: ProjectSummary[]
  nextCursor: string | null
}> {
  const agent = yield* loadAgent(filter.agentId)
  const where: string[] = []
  const args: Value[] = []
  if (agent) {
    const range = projectRange(agent)
    where.push(range.sql)
    args.push(...range.args)
    where.push('NOT archived')
  } else if (filter.archived !== undefined) {
    where.push(filter.archived ? 'archived' : 'NOT archived')
  }
  const needle = (filter.q ?? '').toLowerCase()
  const take = filter.limit + 1
  const matched: Row[] = []
  let before = filter.cursor
  for (;;) {
    const stepWhere = [...where]
    const stepArgs = [...args]
    if (before) {
      stepWhere.push('id < ?')
      stepArgs.push(before)
    }
    const batchSize = needle ? 100 : take - matched.length
    const batch = yield query(
      'SELECT * FROM projects' + (stepWhere.length ? ' WHERE ' + stepWhere.join(' AND ') : '') + ' ORDER BY id DESC LIMIT ?',
      ...stepArgs,
      batchSize,
    )
    if (!batch.length) break
    for (const r of batch) {
      if (!needle ||
          String(r.name ?? '').toLowerCase().includes(needle) ||
          String(r.description ?? '').toLowerCase().includes(needle)) {
        matched.push(r)
        if (matched.length >= take) break
      }
    }
    if (matched.length >= take || batch.length < batchSize) break
    before = positiveId(batch.at(-1)!.id)
  }
  const slice = matched.slice(0, filter.limit)
  const items: ProjectSummary[] = []
  for (const r of slice) {
    const counts = agent ? (yield* countLinks(positiveId(r.id), agent, catalog, pg)).counts
      : yield* ownerCounts(positiveId(r.id))
    items.push(formatSummary(r, counts))
  }
  return {
    items,
    nextCursor: matched.length > filter.limit && items.length ? String(items.at(-1)!.id) : null,
  }
}

// 所有者计数包含不可用链接。Agent 必须走逐项授权的投影。
function* ownerCounts(projectId: number) {
  const counts = emptyCounts()
  const rows: Rows = yield query('SELECT kind, COUNT(*) AS n FROM project_links WHERE project_id=? GROUP BY kind', projectId)
  for (const row of rows) counts[row.kind as LinkKind] = Number(row.n)
  return counts
}

const phaseKey = (id: number) => 'projects.phase.' + id

function* materials(row: Row, cursor: number | undefined, catalog: ProjectCatalog, pg: boolean): Steps<ProjectDetail> {
  const id = positiveId(row.id)
  const counts = yield* ownerCounts(id)
  const taskProgress = { todo: 0, doing: 0, in_review: 0, done: 0, cancelled: 0, blocked: 0 }
  const taskExecution = { recovery: 0, running: 0, queued: 0, manual: 0, awaiting_review: 0 }
  const now = Date.now()
  // 无活跃尝试的任务按业务和队列状态聚合，有尝试的逐条核对租约与回执。
  const totals = yield query(`SELECT tasks.status, tasks.queue_state, ${activeAttemptColumns},
    COUNT(*) AS n, MAX(tasks.updated_at) AS latest,
    SUM(CASE WHEN EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks parent ON parent.id=d.depends_on_task_id
      WHERE d.task_id=tasks.id AND parent.status<>'done') THEN 1 ELSE 0 END) AS blocked
    FROM tasks ${activeAttemptJoin} WHERE tasks.project_id=?
    GROUP BY tasks.status, tasks.queue_state, active_qa.id`, id)
  let updatedAt = iso(row.updated_at)
  for (const item of totals) {
    taskProgress[item.status as keyof typeof taskProgress] += Number(item.n)
    const { executionState } = presentExecution(item, now)
    if (executionState !== 'todo' && executionState !== 'closed') taskExecution[executionState] += Number(item.n)
    taskProgress.blocked += Number(item.blocked)
    if (iso(item.latest) > updatedAt) updatedAt = iso(item.latest)
  }
  const rows = yield query("SELECT * FROM project_links WHERE project_id=? AND kind<>'task'" +
    (cursor ? ' AND id<?' : '') + ' ORDER BY id DESC LIMIT 21', id, ...(cursor ? [cursor] : []))
  const links: ProjectLinkItem[] = []
  const grouped = emptyGrouped()
  for (const link of rows.slice(0,20)) {
    const resolved = yield* resolveLink(link, undefined, catalog, pg)
    if (resolved) { links.push(resolved); grouped[resolved.kind].push(resolved) }
  }
  const [phase] = yield query('SELECT value FROM settings WHERE key=?', phaseKey(id))
  return { ...formatSummary(row, counts), updatedAt, phase: String(phase?.value ?? ''), taskProgress, taskExecution,
    links, grouped, nextCursor: rows.length > 20 ? String(rows[19].id) : null }
}

function* getProject(
  projectId: number,
  opts: { agentId?: number; q?: string; materials?: boolean; cursor?: number },
  catalog: ProjectCatalog,
  pg: boolean,
): Steps<ProjectDetail> {
  const agent = yield* loadAgent(opts.agentId)
  const where = ['id=?']
  const args: Value[] = [projectId]
  if (agent) {
    const range = projectRange(agent)
    where.push('NOT archived', range.sql)
    args.push(...range.args)
  }
  const [row] = yield query('SELECT * FROM projects WHERE ' + where.join(' AND '), ...args)
  if (!row) throw unavailable()
  if (!agent && opts.materials) return yield* materials(row, opts.cursor, catalog, pg)
  const resolved = yield* countLinks(projectId, agent, catalog, pg)
  const needle = (opts.q ?? '').toLowerCase()
  const links = needle
    ? resolved.items.filter(item =>
        (item.title ?? '').toLowerCase().includes(needle) ||
        (!agent && item.resourceId.toLowerCase().includes(needle)),
      )
    : resolved.items
  const grouped = emptyGrouped()
  const counts = emptyCounts()
  const taskProgress = { todo: 0, doing: 0, in_review: 0, done: 0, cancelled: 0 }
  for (const item of links) {
    grouped[item.kind].push(item)
    counts[item.kind] += 1
    if (item.kind === 'task' && item.status === 'available' && item.meta?.taskStatus) {
      const st = String(item.meta.taskStatus) as keyof typeof taskProgress
      if (st in taskProgress) taskProgress[st] += 1
    }
  }
  return {
    ...formatSummary(row, counts),
    links,
    grouped,
    ...(agent && !agent.scopes.includes('tasks:read') ? {} : { taskProgress }),
  }
}

function* createProject(input: { name: string; description: string }): Steps<ProjectSummary> {
  const now = new Date().toISOString()
  const [row] = yield query(
    'INSERT INTO projects(name,description,archived,version,created_at,updated_at) VALUES (?,?,?,?,?,?) RETURNING *',
    input.name,
    input.description,
    false,
    1,
    now,
    now,
  )
  return formatSummary(row, emptyCounts())
}

function* updateProject(
  projectId: number,
  version: number,
  patch: { name?: string; description?: string; phase?: string },
): Steps<ProjectSummary> {
  const [existing] = yield query('SELECT id,version FROM projects WHERE id=?', projectId)
  if (!existing) throw unavailable()
  if (Number(existing.version) !== version) conflict()
  const sets: string[] = ['version=version+1', 'updated_at=?']
  const args: Value[] = [new Date().toISOString()]
  if (patch.name !== undefined) { sets.push('name=?'); args.push(patch.name) }
  if (patch.description !== undefined) { sets.push('description=?'); args.push(patch.description) }
  const [row] = yield query(
    'UPDATE projects SET ' + sets.join(',') + ' WHERE id=? AND version=? RETURNING *',
    ...args,
    projectId,
    version,
  )
  if (!row) conflict()
  if (patch.phase !== undefined) {
    yield query('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      phaseKey(projectId), patch.phase)
  }
  return formatSummary(row, emptyCounts())
}

function* setArchived(projectId: number, version: number, archived: boolean): Steps<ProjectSummary & { orphanedProjectOnlyNotes?: Array<{ id: number; title: string }> }> {
  const [existing] = yield query('SELECT id,version FROM projects WHERE id=?', projectId)
  if (!existing) throw unavailable()
  if (Number(existing.version) !== version) conflict()
  const now = new Date().toISOString()
  const [row] = yield query(
    'UPDATE projects SET archived=?, archived_at=?, version=version+1, updated_at=? WHERE id=? AND version=? RETURNING *',
    archived,
    archived ? now : null,
    now,
    projectId,
    version,
  )
  if (!row) conflict()
  const summary = formatSummary(row, emptyCounts())
  if (!archived) return summary
  const linkedNotes = yield query(
    `SELECT n.id, n.content
     FROM project_links pl
     JOIN notes n ON pl.resource_id = CAST(n.id AS TEXT)
     WHERE pl.project_id=? AND pl.kind='note' AND NOT n.archived AND n.scope='project_only'
       AND NOT EXISTS (
         SELECT 1 FROM project_links other
         JOIN projects op ON op.id=other.project_id
         WHERE other.kind='note' AND other.resource_id=pl.resource_id AND NOT op.archived
       )
     ORDER BY n.id ASC`,
    projectId,
  )
  if (!linkedNotes.length) return summary
  return {
    ...summary,
    orphanedProjectOnlyNotes: linkedNotes.map(n => ({ id: positiveId(n.id), title: noteTitle(n.content) })),
  }
}

function* ensureTaskDependenciesCompatible(taskId: number, targetProjectId: number | null): Steps<void> {
  const rows = yield query(
    `SELECT t.id, t.project_id FROM task_dependencies d
     JOIN tasks t ON t.id = CASE WHEN d.task_id=? THEN d.depends_on_task_id ELSE d.task_id END
     WHERE d.task_id=? OR d.depends_on_task_id=?`,
    taskId,
    taskId,
    taskId,
  )
  for (const r of rows) {
    const depProject = r.project_id == null ? null : Number(r.project_id)
    if (depProject !== targetProjectId) {
      conflict('Task has dependencies in another project. Remove conflicting dependencies first.')
    }
  }
}

function* createNote(input: NoteWrite, pg: boolean): Steps<{ id: number; projectId: number }> {
  const { projectId, keyHash, inputHash, requestId, content, pinned } = input
  if (pg) yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('inbox:owner'))")
  const [prior] = yield query('SELECT * FROM agent_audit WHERE agent_id IS NULL AND key_hash=?', keyHash)
  if (prior) {
    if (prior.action !== 'project_note_create' || prior.input_hash !== inputHash) conflict('Idempotency key reused')
    const id = positiveId(prior.resource_id)
    const [linked] = yield query(`SELECT l.id FROM project_links l JOIN notes n ON CAST(n.id AS TEXT)=l.resource_id
      WHERE l.project_id=? AND l.kind='note' AND n.id=? AND NOT n.archived`, projectId, id)
    if (!linked) throw new ConflictError('Note no longer linked', { details: { resourceId: id } })
    return { id, projectId }
  }
  const [project] = yield query('SELECT version FROM projects WHERE id=? AND NOT archived' + (pg ? ' FOR UPDATE' : ''), projectId)
  if (!project) throw unavailable()
  if (Number(project.version) !== input.version) conflict()
  const [note] = yield { note: { content, pinned } }
  const id = positiveId(note.id)
  const now = iso(note.updatedAt)
  yield query("INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES (?,'note',?,?)",
    projectId, String(id), now)
  yield query('UPDATE projects SET updated_at=? WHERE id=?', now, projectId)
  yield query(`INSERT INTO agent_audit(agent_id,action,resource_id,occurred_at,status,request_id,key_hash,input_hash,
    note_version,note_updated_at) VALUES (NULL,'project_note_create',?,?,201,?,?,?,?,?)`,
    id, Date.now(), requestId, keyHash, inputHash, positiveId(note.version), now)
  return { id, projectId }
}

function* addLink(
  projectId: number,
  kind: LinkKind,
  resourceId: string,
  catalog: ProjectCatalog,
  pg: boolean,
): Steps<{ link: ProjectLinkItem; created: boolean }> {
  if (pg) {
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
  }
  const [proj] = yield query('SELECT id,archived FROM projects WHERE id=?' + (pg ? ' FOR UPDATE' : ''), projectId)
  if (!proj || proj.archived) throw unavailable()

  // Verify source resource exists and is linkable
  let title: string | null = null
  const meta: Record<string, unknown> = {}
  if (kind === 'note') {
    const [row] = yield query('SELECT id,content,archived,version FROM notes WHERE id=?', positiveId(resourceId))
    if (!row || row.archived) throw new NotFoundError('Note unavailable')
    title = noteTitle(row.content)
    meta.version = Number(row.version)
  } else if (kind === 'task') {
    const taskId = positiveId(resourceId)
    const [row] = yield query('SELECT id,title,status,priority,project_id,version FROM tasks WHERE id=?', taskId)
    if (!row) throw new NotFoundError('Task unavailable')
    const currentProj = row.project_id == null ? null : Number(row.project_id)
    if (currentProj !== null && currentProj !== projectId) {
      conflict('Task already belongs to another project')
    }
    yield* ensureTaskDependenciesCompatible(taskId, projectId)
    let nextVersion = Number(row.version)
    if (currentProj === null) {
      const [updated] = yield query(
        'UPDATE tasks SET project_id=?, updated_at=?, version=version+1 WHERE id=? RETURNING version',
        projectId,
        new Date().toISOString(),
        taskId,
      )
      nextVersion = updated ? Number(updated.version) : nextVersion + 1
    }
    title = safeLabel(row.title)
    meta.taskStatus = String(row.status)
    meta.priority = String(row.priority)
    meta.version = nextVersion
  } else if (kind === 'asset') {
    const [row] = yield query('SELECT id,name,kind FROM assets WHERE id=?', positiveId(resourceId))
    if (!row) throw new NotFoundError('Asset unavailable')
    title = safeLabel(row.name)
    meta.assetKind = String(row.kind ?? '')
  } else if (kind === 'monitor') {
    const [row] = yield query('SELECT id,name,active,type FROM monitors WHERE id=?', positiveId(resourceId))
    if (!row) throw new NotFoundError('Monitor unavailable')
    title = safeLabel(row.name)
    meta.active = Boolean(row.active)
    meta.type = String(row.type ?? '')
  } else if (kind === 'service') {
    if (catalog.services) {
      const found = catalog.services().find(s => s.id === resourceId)
      if (!found) throw new NotFoundError('Service unavailable')
      title = safeLabel(found.name)
    } else if (pg) {
      const [row] = yield query('SELECT id,name,kind FROM services WHERE id=?', resourceId)
      if (!row) throw new NotFoundError('Service unavailable')
      title = safeLabel(row.name)
      meta.serviceKind = String(row.kind ?? 'service')
    } else {
      throw new NotFoundError('Service unavailable')
    }
  } else if (kind === 'host') {
    if (catalog.hosts) {
      const found = catalog.hosts().find(h => h.id === resourceId)
      if (!found) throw new NotFoundError('Host unavailable')
      title = safeLabel(found.name)
    } else if (pg) {
      const [row] = yield query('SELECT id,label FROM host_configs WHERE id=?', resourceId)
      if (!row) throw new NotFoundError('Host unavailable')
      title = safeLabel(row.label)
    } else {
      throw new NotFoundError('Host unavailable')
    }
  }

  const [existing] = yield query(
    'SELECT id,created_at FROM project_links WHERE project_id=? AND kind=? AND resource_id=?',
    projectId,
    kind,
    resourceId,
  )
  if (existing) {
    return {
      created: false,
      link: {
        id: positiveId(existing.id),
        kind,
        resourceId,
        title,
        status: 'available',
        ...(Object.keys(meta).length ? { meta } : {}),
        createdAt: iso(existing.created_at),
      },
    }
  }

  const now = new Date().toISOString()
  const [inserted] = yield query(
    'INSERT INTO project_links(project_id,kind,resource_id,created_at) VALUES (?,?,?,?) RETURNING id,created_at',
    projectId,
    kind,
    resourceId,
    now,
  )
  yield query('UPDATE projects SET updated_at=? WHERE id=?', now, projectId)
  return {
    created: true,
    link: {
      id: positiveId(inserted.id),
      kind,
      resourceId,
      title,
      status: 'available',
      ...(Object.keys(meta).length ? { meta } : {}),
      createdAt: iso(inserted.created_at),
    },
  }
}

function* removeLink(
  projectId: number,
  spec: { linkId?: number; kind?: LinkKind; resourceId?: string },
  pg: boolean,
): Steps<{ ok: true; noteScopeWarning?: { noteId: number; scope: 'project_only'; activeProjectCount: number } }> {
  if (pg) {
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('task_dependencies'))")
  }
  const [link] = spec.linkId !== undefined
    ? yield query('SELECT id,kind,resource_id FROM project_links WHERE project_id=? AND id=?', projectId, spec.linkId)
    : yield query('SELECT id,kind,resource_id FROM project_links WHERE project_id=? AND kind=? AND resource_id=?', projectId, spec.kind!, spec.resourceId!)
  if (!link) throw new NotFoundError('Project link not found')

  if (String(link.kind) === 'task') {
    const taskId = positiveId(link.resource_id)
    const [task] = yield query('SELECT id,project_id FROM tasks WHERE id=?', taskId)
    if (task && Number(task.project_id) === projectId) {
      yield* ensureTaskDependenciesCompatible(taskId, null)
      yield query('UPDATE tasks SET project_id=NULL, updated_at=?, version=version+1 WHERE id=? AND project_id=?', new Date().toISOString(), taskId, projectId)
    }
  }
  yield query('DELETE FROM project_links WHERE project_id=? AND id=?', projectId, positiveId(link.id))
  yield query('UPDATE projects SET updated_at=? WHERE id=?', new Date().toISOString(), projectId)
  if (String(link.kind) === 'note') {
    const noteId = positiveId(link.resource_id)
    const [note] = yield query('SELECT scope, archived FROM notes WHERE id=?', noteId)
    if (note && !note.archived && String(note.scope) === 'project_only') {
      const [cnt] = yield query(
        `SELECT COUNT(*) AS n
         FROM project_links pl
         JOIN projects p ON p.id=pl.project_id
         WHERE pl.kind='note' AND pl.resource_id=? AND NOT p.archived`,
        String(noteId),
      )
      const activeProjectCount = Number(cnt?.n ?? 0)
      if (activeProjectCount === 0) {
        return {
          ok: true,
          noteScopeWarning: { noteId, scope: 'project_only', activeProjectCount: 0 },
        }
      }
    }
  }
  return { ok: true }
}

// 仅所有者可查。按类型分页，先过滤已关联项；写入仍由 addLink 复查源和依赖。
function* candidates(
  projectId: number, { kind, q, cursor }: Parameters<ProjectStore['candidates']>[1], catalog: ProjectCatalog, pg: boolean,
): Steps<CandidatePage> {
  const [project] = yield query('SELECT id FROM projects WHERE id=? AND NOT archived', projectId)
  if (!project) throw unavailable()
  const size = 20
  const needle = q.toLowerCase()
  const source = kind === 'host' ? catalog.hosts : kind === 'service' ? catalog.services : undefined
  let rows: Rows
  if (source) {
    const linked = yield query('SELECT resource_id FROM project_links WHERE project_id=? AND kind=?', projectId, kind)
    const ids = new Set(linked.map(row => String(row.resource_id)))
    rows = source().filter(r => !ids.has(r.id) &&
      (r.name.toLowerCase().includes(needle) || r.id.toLowerCase().includes(needle)))
      .slice(cursor, cursor + size + 1).map(r => ({ id: r.id, label: r.name, state: 'available' }))
  } else {
    if (!pg && (kind === 'host' || kind === 'service')) return { items: [], nextCursor: null }
    // 表名及字段仅来自白名单，关键词的 % 和 _ 按字面值处理。
    const [table, label, state, condition] = {
      note: ['notes', 'content', "CASE WHEN done THEN 'done' ELSE 'active' END", 'NOT archived'],
      task: ['tasks', 'title', 'status', 'project_id IS NULL'],
      asset: ['assets', 'name', 'status', 'TRUE'],
      monitor: ['monitors', 'name', "CASE WHEN active THEN 'enabled' ELSE 'disabled' END", 'TRUE'],
      service: ['services', 'name', "'available'", 'TRUE'],
      host: ['host_configs', 'label', "'available'", 'TRUE'],
    }[kind]
    const pattern = '%' + needle.replace(/[!%_]/g, '!$&') + '%'
    rows = yield query(
      `SELECT r.id, ${label} AS label, ${state} AS state FROM ${table} r
       WHERE ${condition} AND (lower(${label}) LIKE ? ESCAPE '!' OR lower(CAST(r.id AS TEXT)) LIKE ? ESCAPE '!')
       AND NOT EXISTS (SELECT 1 FROM project_links l WHERE l.project_id=? AND l.kind=? AND l.resource_id=CAST(r.id AS TEXT))
       ORDER BY r.id DESC LIMIT ? OFFSET ?`,
      pattern, pattern, projectId, kind, size + 1, cursor,
    )
  }
  return {
    items: rows.slice(0, size).map(r => ({
      resourceId: String(r.id), title: kind === 'note' ? noteTitle(r.label) : safeLabel(r.label), status: String(r.state),
    })),
    nextCursor: rows.length > size ? String(cursor + size) : null,
  }
}

function* suggestLinks(projectId: number, tag: string | undefined, catalog: ProjectCatalog, pg: boolean): Steps<SuggestionItem[]> {
  const [proj] = yield query('SELECT id,name FROM projects WHERE id=?', projectId)
  if (!proj) throw unavailable()
  const keyword = (tag ?? String(proj.name)).trim().replace(/^#/, '')
  if (!keyword) return []
  const needle = keyword.toLowerCase()
  const existingRows = yield query('SELECT kind,resource_id FROM project_links WHERE project_id=?', projectId)
  const linked = new Set(existingRows.map(r => `${r.kind}:${r.resource_id}`))
  const out: SuggestionItem[] = []
  const push = (kind: LinkKind, resourceId: string, title: string) => {
    if (linked.has(`${kind}:${resourceId}`)) return
    if (out.length >= 40) return
    out.push({ kind, resourceId, title: safeLabel(title), matchedTag: keyword })
  }

  // Notes matching tag or text
  const noteRows = yield query(
    `SELECT DISTINCT n.id, n.content FROM notes n
     LEFT JOIN note_tags nt ON nt.note_id=n.id
     LEFT JOIN tags t ON t.id=nt.tag_id
     WHERE NOT n.archived AND (lower(COALESCE(t.name,''))=? OR lower(n.content) LIKE ?)
     ORDER BY n.id DESC LIMIT 20`,
    needle,
    '%' + needle + '%',
  )
  for (const r of noteRows) push('note', String(r.id), noteTitle(r.content))

  // Assets matching tag or name
  const assetRows = yield query(
    `SELECT DISTINCT a.id, a.name FROM assets a
     LEFT JOIN asset_tags at ON at.asset_id=a.id
     LEFT JOIN tags t ON t.id=at.tag_id
     WHERE lower(COALESCE(t.name,''))=? OR lower(a.name) LIKE ?
     ORDER BY a.id DESC LIMIT 20`,
    needle,
    '%' + needle + '%',
  )
  for (const r of assetRows) push('asset', String(r.id), String(r.name))

  // Tasks matching title or description
  const taskRows = yield query(
    'SELECT id,title FROM tasks WHERE project_id IS NULL AND (lower(title) LIKE ? OR lower(description) LIKE ?) ORDER BY id DESC LIMIT 20',
    '%' + needle + '%',
    '%' + needle + '%',
  )
  for (const r of taskRows) push('task', String(r.id), String(r.title))

  // Monitors matching name
  const monRows = yield query(
    'SELECT id,name FROM monitors WHERE lower(name) LIKE ? ORDER BY id DESC LIMIT 10',
    '%' + needle + '%',
  )
  for (const r of monRows) push('monitor', String(r.id), String(r.name))

  // Services matching name
  const services = catalog.services
    ? catalog.services()
    : pg
      ? (yield query('SELECT id,name FROM services ORDER BY name ASC LIMIT 50')).map(r => ({ id: String(r.id), name: String(r.name) }))
      : []
  for (const s of services) {
    if (s.name.toLowerCase().includes(needle) || s.id.toLowerCase().includes(needle)) push('service', s.id, s.name)
  }

  // Hosts matching name
  const hosts = catalog.hosts
    ? catalog.hosts()
    : pg
      ? (yield query('SELECT id,label FROM host_configs ORDER BY label ASC LIMIT 50')).map(r => ({ id: String(r.id), name: String(r.label) }))
      : []
  for (const h of hosts) {
    if (h.name.toLowerCase().includes(needle) || h.id.toLowerCase().includes(needle)) push('host', h.id, h.name)
  }

  return out
}

function makeStore(
  run: <T>(steps: Steps<T>, write: boolean) => Promise<T>,
  catalog: ProjectCatalog,
  pg: boolean,
): ProjectStore {
  return {
    list: filter => run(listProjects(filter, catalog, pg), false),
    get: (id, opts = {}) => run(getProject(id, opts, catalog, pg), false),
    createNote: input => run(createNote(input, pg), true),
    create: input => run(createProject(input), true),
    update: (id, version, patch) => run(updateProject(id, version, patch), true),
    setArchived: (id, version, archived) => run(setArchived(id, version, archived), true),
    addLink: (id, kind, resourceId) => run(addLink(id, kind, resourceId, catalog, pg), true),
    removeLink: (id, spec) => run(removeLink(id, spec, pg), true),
    candidates: (id, filter) => run(candidates(id, filter, catalog, pg), false),
    suggest: (id, tag) => run(suggestLinks(id, tag, catalog, pg), false),
  }
}

export function sqliteProjects(
  exec: (sql: string, args: Value[]) => Rows,
  transaction: <T>(fn: () => T) => T,
  catalog: ProjectCatalog,
  writeNote: (input: NoteInput) => NoteResult,
): ProjectStore {
  return makeStore(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) {
        if ('note' in step.value) { step = steps.next([writeNote(step.value.note)]); continue }
        const args = step.value.args.map(a => typeof a === 'boolean' ? (a ? 1 : 0) : a)
        step = steps.next(exec(step.value.sql, args))
      }
      return step.value
    }
    return write ? transaction(run) : run()
  }, catalog, false)
}

export function pgProjects(uow: UnitOfWork & QueryExecutor, writeNote: (input: NoteInput) => Promise<NoteResult>, catalog: ProjectCatalog = {}): ProjectStore {
  return makeStore((steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        if ('note' in step.value) { step = steps.next([await writeNote(step.value.note)]); continue }
        let i = 0
        const sql = step.value.sql.replace(/\?/g, () => '$' + ++i)
        step = steps.next((await uow.query(sql, step.value.args)).rows)
      }
      return step.value
    }
    return write ? uow.withTransaction(run) : run()
  }, catalog, true)
}

export { LINK_KINDS }
