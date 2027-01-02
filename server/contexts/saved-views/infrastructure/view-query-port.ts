import { createHash } from 'node:crypto'
import { notePreviewLabels, t } from '../../../i18n.js'
import { noteHeading, noteSummary } from '../../../../shared/note-preview.js'
import { staleCursor } from '../domain/saved-view.js'
import type { QueryExecutor } from '../../../shared/domain/unit-of-work.js'
import { monitorBucket } from '../../../../shared/monitor-status.js'
import type {
  AssetViewFilter,
  InboxViewFilter,
  MonitorViewFilter,
  NoteViewFilter,
  ResolvedWindow,
  TaskViewFilter,
  ViewFilter,
  ViewFilterIssue,
  ViewResourceKind,
} from '../../../../shared/views.js'
import {
  dayInTimeZone,
  resolveFixedDateWindow,
  resolveRelativeDateWindow,
} from '../domain/clock.js'
import type { QueryPortResult, ResolvedRefSummary, ViewQueryPort } from '../domain/repositories.js'

type Value = string | number | boolean | null
type Row = Record<string, unknown>
type QueryFn = (sql: string, args: Value[]) => Promise<readonly Row[]>

const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString())
const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
const pattern = (q: string) => '%' + q.replace(/[!%_]/g, '!$&') + '%'
const likeMatch = (field: string, pg: boolean) =>
  field + (pg ? ' COLLATE "C" ILIKE' : ' LIKE') + " ? ESCAPE '!'"

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ')
}

function parseJsonArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String)
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v)
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch { return [] }
  }
  return []
}

function buildWindow(
  mode: 'relative' | 'fixed' | undefined,
  preset: string | undefined,
  from: string | undefined,
  to: string | undefined,
  now: Date,
  timeZone: string,
): ResolvedWindow | null {
  if (mode === 'relative' && preset) return resolveRelativeDateWindow(preset, now, timeZone)
  if (mode === 'fixed' && (from || to)) return resolveFixedDateWindow(from, to, now, timeZone)
  return null
}

function emptyResult(
  resolvedWindow: ResolvedWindow | null,
  issues: ViewFilterIssue[],
  stale: boolean,
  resolvedRefs: ResolvedRefSummary,
): QueryPortResult {
  return {
    items: [],
    total: 0,
    totalExact: true,
    hasMore: false,
    nextCursor: null,
    resolvedWindow,
    issues,
    stale,
    resolvedRefs,
  }
}

async function inspectRefsImpl(
  run: QueryFn,
  resourceKind: ViewResourceKind,
  filter: ViewFilter,
  now: Date,
): Promise<{ issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary }> {
  const issues: ViewFilterIssue[] = []
  const resolvedRefs: ResolvedRefSummary = {}
  const nowMs = now.getTime()

  if (resourceKind === 'task') {
    const f = filter as TaskViewFilter
    if (f.projectId !== undefined) {
      const [proj] = await run('SELECT id, name, archived FROM projects WHERE id=?', [f.projectId])
      if (!proj) {
        issues.push({ code: 'missing_project', field: 'projectId', refId: f.projectId, severity: 'error' })
      } else {
        const archived = bool(proj.archived)
        resolvedRefs.project = { id: Number(proj.id), name: String(proj.name), archived }
        if (archived) {
          issues.push({
            code: 'archived_project',
            field: 'projectId',
            refId: f.projectId,
            severity: 'warning',
            label: String(proj.name),
          })
        }
      }
    }
    if (f.assignee?.kind === 'agent') {
      const [ag] = await run('SELECT id, name, revoked_at, expires_at FROM agent_tokens WHERE id=?', [f.assignee.id])
      if (!ag) {
        issues.push({ code: 'missing_agent', field: 'assignee', refId: f.assignee.id, severity: 'error' })
      } else {
        const active = ag.revoked_at == null && Number(ag.expires_at) > nowMs
        resolvedRefs.agent = { id: Number(ag.id), name: String(ag.name), active }
        if (!active) {
          issues.push({
            code: 'inactive_agent',
            field: 'assignee',
            refId: f.assignee.id,
            severity: 'warning',
            label: String(ag.name),
          })
        }
      }
    }
  } else if (resourceKind === 'note') {
    const f = filter as NoteViewFilter
    if (f.tagIds?.length) {
      const rows = await run(
        `SELECT id, name, color FROM tags WHERE id IN (${placeholders(f.tagIds.length)})`,
        f.tagIds,
      )
      const byId = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), name: String(r.name), color: String(r.color) }]))
      resolvedRefs.tags = []
      for (const tid of f.tagIds) {
        const found = byId.get(tid)
        if (!found) issues.push({ code: 'missing_tag', field: 'tagIds', refId: tid, severity: 'error' })
        else resolvedRefs.tags.push(found)
      }
    }
    if (f.assetId !== undefined) {
      const [asset] = await run('SELECT id, name FROM assets WHERE id=?', [f.assetId])
      if (!asset) issues.push({ code: 'missing_asset', field: 'assetId', refId: f.assetId, severity: 'error' })
      else resolvedRefs.asset = { id: Number(asset.id), name: String(asset.name) }
    }
  } else if (resourceKind === 'asset') {
    const f = filter as AssetViewFilter
    if (f.tagIds?.length) {
      const rows = await run(
        `SELECT id, name, color FROM tags WHERE id IN (${placeholders(f.tagIds.length)})`,
        f.tagIds,
      )
      const byId = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), name: String(r.name), color: String(r.color) }]))
      resolvedRefs.tags = []
      for (const tid of f.tagIds) {
        const found = byId.get(tid)
        if (!found) issues.push({ code: 'missing_tag', field: 'tagIds', refId: tid, severity: 'error' })
        else resolvedRefs.tags.push(found)
      }
    }
  } else if (resourceKind === 'inbox') {
    const f = filter as InboxViewFilter
    if (f.space?.kind === 'agent') {
      const [ag] = await run('SELECT id, name, revoked_at, expires_at FROM agent_tokens WHERE id=?', [f.space.id])
      if (!ag) issues.push({ code: 'missing_agent', field: 'space', refId: f.space.id, severity: 'error' })
      else {
        const active = ag.revoked_at == null && Number(ag.expires_at) > nowMs
        resolvedRefs.agent = { id: Number(ag.id), name: String(ag.name), active }
        if (!active) {
          issues.push({
            code: 'inactive_agent',
            field: 'space',
            refId: f.space.id,
            severity: 'warning',
            label: String(ag.name),
          })
        }
      }
    }
  }

  return { issues, stale: issues.some((i) => i.severity === 'error'), resolvedRefs }
}

type QuerySpec = Parameters<ViewQueryPort['executeQuery']>[0]
type Order = [expression: string, direction: 'ASC' | 'DESC'][]

// 同一条语句内按完整集合统计、校验并取页。只物化 ID 和排序键，正文仅回查本页。
// 游标绑定锚点 ID 及全体键的摘要，按 ID 找回原生类型的锚点键，避免时间精度和文本排序损失。
async function readPage(run: QueryFn, pg: boolean, spec: QuerySpec, window: ResolvedWindow | null, source: {
  from: string
  fields: string
  where: string
  args: Value[]
  order: Order
  idDirection?: 'ASC' | 'DESC'
  cte?: string
}) {
  const { view, cursor, limit, checkId, now, timeZone, resourceKind, filter, sort } = spec
  const { from, fields, where, args, order, idDirection = 'DESC', cte } = source
  const keys: Order = order.map(([, direction], i) => ['k' + i, direction])
  keys.push(['id', idDirection])
  const select = order.map(([expr], i) => expr + ' AS k' + i).concat('id').join(', ')
  const orderBy = keys.map(([key, dir]) => 'p.' + key + ' ' + dir).join(', ')
  // 混合升降序的严格字典序。可空键前有空值分组键，同为空时继续比较 ID。
  const after = keys.reduceRight((tail, [key, dir]) => {
    const gt = 'p.' + key + (dir === 'ASC' ? ' > ' : ' < ') + 'a.' + key
    return tail ? gt + ' OR (p.' + key + ' IS NOT DISTINCT FROM a.' + key + ' AND (' + tail + '))' : gt
  }, '')
  const columns = keys.map(([key]) => key).join(', ')
  const tuple = pg ? 'json_build_array(' + columns + ')::text' : 'json_array(' + columns + ')'
  const aggregate = "string_agg(" + tuple + ", '' ORDER BY id)"
  // PG 只传回摘要，SQLite 在进程内哈希。预览和单页首屏无需计算集合摘要。
  const signature = pg ? "encode(sha256(convert_to(" + aggregate + ", 'UTF8')), 'hex')" : aggregate
  const needsDigest = cursor ? 'TRUE' : view ? 'counts.total > ?' : 'FALSE'
  const rows = await run(
    `${cte ? cte + ',' : 'WITH'} matching AS MATERIALIZED (
       SELECT ${select} FROM ${from} WHERE ${where}
     ), batch AS (
       SELECT p.* FROM matching p
       ${cursor ? 'JOIN matching a ON a.id=? WHERE ' + after : ''}
       ORDER BY ${orderBy} LIMIT ?
     ), counts AS (
       SELECT COUNT(*) AS total${checkId === undefined ? '' : ', COUNT(CASE WHEN id=? THEN 1 END) AS hits'}
       FROM matching
     )
     SELECT ${fields}, counts.total, ${checkId === undefined ? 'NULL' : 'counts.hits'} AS hits,
       ${view ? '(SELECT version FROM saved_views WHERE id=?)' : 'NULL'} AS view_version,
       CASE WHEN ROW_NUMBER() OVER (ORDER BY ${orderBy}) = 1 AND ${needsDigest}
         THEN (SELECT ${signature} FROM matching) END AS key_digest
     FROM counts LEFT JOIN batch p ON TRUE LEFT JOIN ${from} USING (id)
     ORDER BY ${orderBy}`,
    [...args, ...(cursor ? [cursor.id] : []), limit + 1, ...(checkId === undefined ? [] : [checkId]),
      ...(view ? [view.id] : []), ...(view && !cursor ? [limit] : [])],
  )
  const head = rows[0]
  if ((cursor && head.id == null) || (view && Number(head.view_version) !== view.version)) staleCursor()
  const fingerprint = (id: number) => createHash('sha256')
    .update(JSON.stringify([view, resourceKind, filter, sort, timeZone, now, window, id]))
    .update(String(head.key_digest))
    .digest('base64url')
  if (cursor && fingerprint(cursor.id) !== cursor.fingerprint) staleCursor()
  const page = head.id == null ? [] : rows.slice(0, limit)
  const hasMore = rows.length > limit
  const lastId = Number(page.at(-1)?.id)
  return {
    page,
    total: Number(head.total),
    matches: checkId === undefined ? undefined : Number(head.hits) > 0,
    hasMore,
    nextCursor: view && hasMore ? `sv1:${now.getTime()}:${lastId}:${fingerprint(lastId)}` : null,
  }
}

async function queryTasks(
  run: QueryFn,
  pg: boolean,
  spec: QuerySpec,
  refInfo: { issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary },
): Promise<QueryPortResult> {
  const { sort, now, timeZone } = spec
  const f = spec.filter as TaskViewFilter
  const window = buildWindow(f.dueMode, f.duePreset, f.dueFrom, f.dueTo, now, timeZone)
  if (refInfo.stale) return emptyResult(window, refInfo.issues, true, refInfo.resolvedRefs)

  const today = dayInTimeZone(now, timeZone)
  const nowIso = now.toISOString()
  const where: string[] = ['1=1']
  const args: Value[] = []
  const add = (sql: string, ...vals: Value[]) => { where.push(sql); args.push(...vals) }

  if (f.blocked) add(`EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks parent ON parent.id=d.depends_on_task_id
    WHERE d.task_id=tasks.id AND parent.status<>'done')`)
  if (f.statuses?.length) {
    add(`tasks.status IN (${placeholders(f.statuses.length)})`, ...f.statuses)
  } else if (f.dueMode === 'relative' && f.duePreset && ['today', 'this_week', 'next7d', 'next30d', 'overdue'].includes(f.duePreset)) {
    add("tasks.status NOT IN ('done','cancelled')")
  }
  if (f.priorities?.length) {
    add(`tasks.priority IN (${placeholders(f.priorities.length)})`, ...f.priorities)
  }
  if (f.assignee) {
    add('tasks.assignee_kind=?', f.assignee.kind)
    add('tasks.assignee_id=?', f.assignee.kind === 'owner' ? 'owner' : String(f.assignee.id))
  }
  if (f.projectId !== undefined) {
    add('tasks.project_id=?', f.projectId)
  }
  if (f.q) {
    const p = pattern(f.q)
    add(`(${likeMatch('tasks.title', pg)} OR ${likeMatch('tasks.description', pg)})`, p, p)
  }

  if (f.dueMode === 'relative' && f.duePreset) {
    if (f.duePreset === 'overdue') {
      // 已完成/取消任务绝不误列逾期
      add("tasks.status NOT IN ('done','cancelled')")
      add('((tasks.due_date IS NOT NULL AND tasks.due_date < ?) OR (tasks.due_at IS NOT NULL AND tasks.due_at < ?))', today, nowIso)
    } else if (f.duePreset === 'undated') {
      add('tasks.due_date IS NULL AND tasks.due_at IS NULL')
    } else if (f.duePreset === 'today' && window?.startIso && window?.endIso) {
      add('(tasks.due_date = ? OR (tasks.due_at >= ? AND tasks.due_at < ?))', today, window.startIso, window.endIso)
    } else if (window?.dateFrom && window?.dateTo && window?.startIso && window?.endIso) {
      add(
        '((tasks.due_date IS NOT NULL AND tasks.due_date >= ? AND tasks.due_date <= ?) OR (tasks.due_at >= ? AND tasks.due_at < ?))',
        window.dateFrom, window.dateTo, window.startIso, window.endIso,
      )
    }
  } else if (f.dueMode === 'fixed' && window) {
    const conds: string[] = []
    if (f.dueFrom && window.startIso) {
      conds.push('(tasks.due_date >= ? OR tasks.due_at >= ?)')
      args.push(f.dueFrom, window.startIso)
    }
    if (f.dueTo && window.endIso) {
      conds.push('(tasks.due_date <= ? OR tasks.due_at < ?)')
      args.push(f.dueTo, window.endIso)
    }
    if (conds.length) where.push('(' + conds.join(' AND ') + ')')
  }

  const whereSql = where.join(' AND ')

  const deadline = pg
    ? `CAST(EXTRACT(EPOCH FROM COALESCE(tasks.due_at, (tasks.due_date || 'T15:59:59.999Z')::timestamptz)) * 1000 AS BIGINT)`
    : `CAST(ROUND(unixepoch(COALESCE(tasks.due_at, tasks.due_date || 'T15:59:59.999Z'), 'subsec') * 1000) AS INTEGER)`
  const order: Order =
    sort === 'newest' ? []
    : sort === 'due_asc' ? [[`COALESCE(${deadline}, 8640000000000000)`, 'ASC']]
    : sort === 'due_desc' ? [['CASE WHEN due_at IS NULL AND due_date IS NULL THEN 1 ELSE 0 END', 'ASC'], [`COALESCE(${deadline}, 0)`, 'DESC']]
    : sort === 'submitted_desc' ? [['CASE WHEN submitted_at IS NULL THEN 1 ELSE 0 END', 'ASC'], ['submitted_at', 'DESC']]
    : sort === 'updated_desc' ? [['updated_at', 'DESC']]
    : [["CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END", 'ASC'], [`COALESCE(${deadline}, 8640000000000000)`, 'ASC']]

  const { page, ...paging } = await readPage(run, pg, spec, window, {
    from: 'tasks', where: whereSql, args, order,
    fields: `tasks.*,
       EXISTS(SELECT 1 FROM task_dependencies d JOIN tasks parent ON parent.id=d.depends_on_task_id WHERE d.task_id=tasks.id AND parent.status<>'done') AS blocked,
       (SELECT name FROM projects WHERE id=tasks.project_id) AS project_name`,
  })
  const items = page.map((r) => {
    const dueAt = r.due_at ? iso(r.due_at) : null
    const status = String(r.status)
    const active = status !== 'done' && status !== 'cancelled'
    return {
      id: Number(r.id),
      title: String(r.title),
      priority: String(r.priority),
      status,
      version: Number(r.version),
      dueDate: r.due_date ? String(r.due_date) : null,
      dueAt,
      blocked: bool(r.blocked),
      overdue: active && (dueAt ? dueAt < nowIso : !!r.due_date && String(r.due_date) < today),
      assigneeKind: String(r.assignee_kind),
      assigneeId: String(r.assignee_id),
      assigneeName: String(r.assignee_name),
      submittedAt: r.submitted_at ? iso(r.submitted_at) : null,
      updatedAt: iso(r.updated_at),
      ...(r.project_id != null ? { projectId: Number(r.project_id), projectName: r.project_name ? String(r.project_name) : '' } : {}),
    }
  })
  return {
    items,
    ...paging,
    totalExact: true,
    resolvedWindow: window,
    issues: refInfo.issues,
    stale: false,
    resolvedRefs: refInfo.resolvedRefs,
  }
}

async function queryNotes(
  run: QueryFn,
  pg: boolean,
  spec: QuerySpec,
  refInfo: { issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary },
): Promise<QueryPortResult> {
  const { sort } = spec
  const f = spec.filter as NoteViewFilter
  if (refInfo.stale) return emptyResult(null, refInfo.issues, true, refInfo.resolvedRefs)

  const where: string[] = ['1=1']
  const args: Value[] = []
  const add = (sql: string, ...vals: Value[]) => { where.push(sql); args.push(...vals) }

  const archived = f.archived ?? '0'
  if (archived !== 'all') add('n.archived=?', pg ? archived === '1' : archived === '1' ? 1 : 0)
  // 向后兼容：既存视图未指定 scope 时不做隐藏过滤。
  if (f.scope && f.scope !== 'all') add('n.scope=?', f.scope)
  if (f.done && f.done !== 'all') add('n.done=?', pg ? f.done === '1' : f.done === '1' ? 1 : 0)
  if (f.pinned !== undefined) add('n.pinned=?', pg ? f.pinned : Number(f.pinned))
  if (f.assetId !== undefined) add('n.asset_id=?', f.assetId)
  if (f.q) add(likeMatch('n.content', pg), pattern(f.q))
  if (f.tagIds?.length) {
    for (const tid of f.tagIds) {
      add('EXISTS (SELECT 1 FROM note_tags nt WHERE nt.note_id=n.id AND nt.tag_id=?)', tid)
    }
  }

  const whereSql = where.join(' AND ')
  const { page, ...paging } = await readPage(run, pg, spec, null, {
    from: 'notes n', where: whereSql, args,
    fields: 'n.id, n.content, n.pinned, n.archived, n.done, n.scope, n.asset_id, n.version, n.created_at, n.updated_at',
    order: sort === 'newest' ? []
      : sort === 'updated_desc' ? [['updated_at', 'DESC']]
      : [['pinned', 'DESC'], ['done', 'ASC'], ['created_at', 'DESC']],
  })
  const noteIds = page.map((r) => Number(r.id))
  const tagsByNote = new Map<number, Array<{ id: number; name: string; color: string }>>()
  if (noteIds.length) {
    const tagRows = await run(
      `SELECT nt.note_id, t.id, t.name, t.color
       FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id IN (${placeholders(noteIds.length)})
       ORDER BY t.id ASC`,
      noteIds,
    )
    for (const tr of tagRows) {
      const nid = Number(tr.note_id)
      const arr = tagsByNote.get(nid) ?? []
      arr.push({ id: Number(tr.id), name: String(tr.name), color: String(tr.color) })
      tagsByNote.set(nid, arr)
    }
  }
  const labels = notePreviewLabels()
  const items = page.map((r) => ({
    id: Number(r.id),
    content: String(r.content),
    // 列表预览只返回安全标题与脱敏摘要；未命名便签不再用正文首行充当标题。
    title: noteHeading(String(r.content), undefined, labels) || t('无标题'),
    summary: noteSummary(String(r.content), 72, labels),
    pinned: bool(r.pinned),
    archived: bool(r.archived),
    done: bool(r.done),
    scope: r.scope === 'project_only' ? 'project_only' : 'normal',
    assetId: r.asset_id == null ? null : Number(r.asset_id),
    version: Number(r.version ?? 1),
    tags: tagsByNote.get(Number(r.id)) ?? [],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }))
  return {
    items,
    ...paging,
    totalExact: true,
    resolvedWindow: null,
    issues: refInfo.issues,
    stale: false,
    resolvedRefs: refInfo.resolvedRefs,
  }
}

async function queryInbox(
  run: QueryFn,
  pg: boolean,
  spec: QuerySpec,
  refInfo: { issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary },
): Promise<QueryPortResult> {
  const { sort, now, timeZone } = spec
  const f = spec.filter as InboxViewFilter
  const window = buildWindow(f.dateMode, f.datePreset, f.dateFrom, f.dateTo, now, timeZone)
  if (refInfo.stale) return emptyResult(window, refInfo.issues, true, refInfo.resolvedRefs)

  const where: string[] = ['1=1']
  const args: Value[] = []
  const add = (sql: string, ...vals: Value[]) => { where.push(sql); args.push(...vals) }

  if (f.status && f.status !== 'all') add('status=?', f.status)
  if (f.sourceType) add('source_type=?', f.sourceType)
  if (f.priority) add('priority=?', f.priority)
  if (f.space) add('space_key=?', f.space.kind === 'owner' ? 'owner' : 'agent:' + f.space.id)
  if (f.tags?.length) {
    for (const tag of f.tags) {
      if (pg) add('tags @> ?::jsonb', JSON.stringify([tag]))
      else add('EXISTS (SELECT 1 FROM json_each(tags) WHERE value=?)', tag)
    }
  }
  if (f.q) {
    const p = pattern(f.q)
    add(`(${likeMatch('title', pg)} OR ${likeMatch('content', pg)} OR ${likeMatch("COALESCE(source_url,'')", pg)})`, p, p, p)
  }
  if (window) {
    if (window.startIso) add('captured_at >= ?', window.startIso)
    if (window.endIso) add('captured_at < ?', window.endIso)
  }

  const whereSql = where.join(' AND ')
  const { page, ...paging } = await readPage(run, pg, spec, window, {
    from: 'inbox_items', where: whereSql, args,
    fields: 'inbox_items.id, title, source_type, source_url, priority, tags, status, version, space_key, created_by_name, captured_at, updated_at',
    order: sort === 'captured_asc' ? [['captured_at', 'ASC']]
      : sort === 'priority_desc' ? [["CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END", 'ASC'], ['captured_at', 'DESC']]
      : [['captured_at', 'DESC']],
    idDirection: sort === 'captured_asc' ? 'ASC' : 'DESC',
  })
  const items = page.map((r) => ({
    id: Number(r.id),
    title: String(r.title),
    sourceType: String(r.source_type),
    sourceUrl: r.source_url ? String(r.source_url) : null,
    priority: String(r.priority),
    tags: parseJsonArray(r.tags),
    status: String(r.status),
    version: Number(r.version),
    spaceKey: String(r.space_key),
    createdByName: String(r.created_by_name),
    capturedAt: iso(r.captured_at),
    updatedAt: iso(r.updated_at),
  }))
  return {
    items,
    ...paging,
    totalExact: true,
    resolvedWindow: window,
    issues: refInfo.issues,
    stale: false,
    resolvedRefs: refInfo.resolvedRefs,
  }
}

async function queryAssets(
  run: QueryFn,
  pg: boolean,
  spec: QuerySpec,
  refInfo: { issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary },
): Promise<QueryPortResult> {
  const { sort, now, timeZone } = spec
  const f = spec.filter as AssetViewFilter
  const window = buildWindow(f.expiryMode, f.expiryPreset, f.expiryFrom, f.expiryTo, now, timeZone)
  if (refInfo.stale) return emptyResult(window, refInfo.issues, true, refInfo.resolvedRefs)

  const today = dayInTimeZone(now, timeZone)
  const where: string[] = ['1=1']
  const args: Value[] = []
  const add = (sql: string, ...vals: Value[]) => { where.push(sql); args.push(...vals) }

  if (f.statuses?.length) add(`a.status IN (${placeholders(f.statuses.length)})`, ...f.statuses)
  if (f.kind) add('a.kind=?', f.kind)
  if (f.q) {
    const p = pattern(f.q)
    add(
      `(${likeMatch('a.name', pg)} OR ${likeMatch('a.vendor', pg)} OR ${likeMatch('a.serial', pg)} OR ${likeMatch('a.location', pg)} OR ${likeMatch('a.notes', pg)} OR ${likeMatch('a.url', pg)})`,
      p, p, p, p, p, p,
    )
  }
  if (f.tagIds?.length) {
    for (const tid of f.tagIds) {
      add('EXISTS (SELECT 1 FROM asset_tags at WHERE at.asset_id=a.id AND at.tag_id=?)', tid)
    }
  }

  const dayPatternSql = pg
    ? "a.expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'"
    : "a.expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'"
  const validDaySql = pg
    ? `CASE WHEN a.expires_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND substr(a.expires_at,1,4) <> '0000'
         THEN (
           substr(a.expires_at,6,2)::int BETWEEN 1 AND 12
           AND substr(a.expires_at,9,2)::int BETWEEN 1 AND (
             CASE substr(a.expires_at,6,2)::int
               WHEN 2 THEN CASE WHEN (substr(a.expires_at,1,4)::int % 400 = 0) OR (substr(a.expires_at,1,4)::int % 4 = 0 AND substr(a.expires_at,1,4)::int % 100 <> 0) THEN 29 ELSE 28 END
               WHEN 4 THEN 30 WHEN 6 THEN 30 WHEN 9 THEN 30 WHEN 11 THEN 30
               ELSE 31
             END
           )
         )
         ELSE FALSE END`
    : "(a.expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND substr(a.expires_at,1,4) <> '0000' AND strftime('%Y-%m-%d', a.expires_at) = a.expires_at)"

  if (f.expiryMode === 'relative' && f.expiryPreset) {
    if (f.expiryPreset === 'undated') {
      add("(a.expires_at IS NULL OR a.expires_at = '')")
    } else if (f.expiryPreset === 'invalid') {
      add(`a.status <> 'retired' AND a.expires_at IS NOT NULL AND a.expires_at <> '' AND NOT (${validDaySql})`)
    } else {
      add("a.status <> 'retired' AND a.expires_at IS NOT NULL AND a.expires_at <> '' AND " + dayPatternSql)
      if (f.expiryPreset === 'overdue') {
        add('a.expires_at < ?', today)
      } else if (f.expiryPreset === 'today') {
        add('a.expires_at = ?', today)
      } else if (window?.dateFrom && window?.dateTo) {
        add('a.expires_at >= ? AND a.expires_at <= ?', window.dateFrom, window.dateTo)
      }
    }
  } else if (f.expiryMode === 'fixed' && window) {
    add("a.status <> 'retired' AND a.expires_at IS NOT NULL AND a.expires_at <> '' AND " + dayPatternSql)
    if (f.expiryFrom) add('a.expires_at >= ?', f.expiryFrom)
    if (f.expiryTo) add('a.expires_at <= ?', f.expiryTo)
  }

  const whereSql = where.join(' AND ')
  const { page, ...paging } = await readPage(run, pg, spec, window, {
    from: 'assets a', where: whereSql, args,
    fields: 'a.id, a.name, a.kind, a.status, a.location, a.vendor, a.price, a.currency, a.expires_at, a.updated_at',
    order: sort === 'expires_asc' || sort === 'expires_desc'
      ? [["CASE WHEN expires_at IS NULL OR expires_at='' THEN 1 ELSE 0 END", 'ASC'],
         ["COALESCE(expires_at, '')", sort === 'expires_asc' ? 'ASC' : 'DESC']]
      : sort === 'updated_desc' ? [['updated_at', 'DESC']]
      : sort === 'newest' ? []
      : [["CASE status WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END", 'ASC'], ['updated_at', 'DESC']],
  })
  const assetIds = page.map((r) => Number(r.id))
  const tagsByAsset = new Map<number, Array<{ id: number; name: string; color: string }>>()
  if (assetIds.length) {
    const tagRows = await run(
      `SELECT at.asset_id, t.id, t.name, t.color
       FROM asset_tags at JOIN tags t ON t.id = at.tag_id
       WHERE at.asset_id IN (${placeholders(assetIds.length)})
       ORDER BY t.id ASC`,
      assetIds,
    )
    for (const tr of tagRows) {
      const aid = Number(tr.asset_id)
      const arr = tagsByAsset.get(aid) ?? []
      arr.push({ id: Number(tr.id), name: String(tr.name), color: String(tr.color) })
      tagsByAsset.set(aid, arr)
    }
  }
  const items = page.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    kind: String(r.kind),
    status: String(r.status),
    location: String(r.location ?? ''),
    vendor: String(r.vendor ?? ''),
    price: r.price == null ? null : Number(r.price),
    currency: String(r.currency ?? 'CNY'),
    expiresAt: r.expires_at ? String(r.expires_at) : null,
    tags: tagsByAsset.get(Number(r.id)) ?? [],
    updatedAt: iso(r.updated_at),
  }))
  return {
    items,
    ...paging,
    totalExact: true,
    resolvedWindow: window,
    issues: refInfo.issues,
    stale: false,
    resolvedRefs: refInfo.resolvedRefs,
  }
}

async function queryMonitors(
  run: QueryFn,
  pg: boolean,
  spec: QuerySpec,
  refInfo: { issues: ViewFilterIssue[]; stale: boolean; resolvedRefs: ResolvedRefSummary },
): Promise<QueryPortResult> {
  const { sort } = spec
  const f = spec.filter as MonitorViewFilter
  const where: string[] = ['1=1']
  const args: Value[] = []
  const add = (sql: string, ...vals: Value[]) => { where.push(sql); args.push(...vals) }

  if (f.groups?.length) add(`m.group_name IN (${placeholders(f.groups.length)})`, ...f.groups)
  if (f.type) add('m.type=?', f.type)
  if (f.q) {
    const p = pattern(f.q)
    add(`(${likeMatch('m.name', pg)} OR ${likeMatch('m.group_name', pg)})`, p, p)
  }

  const latestJoin = pg
    ? `LEFT JOIN LATERAL (
      SELECT hb.status, hb.ping, hb.time
      FROM heartbeats hb
      WHERE hb.monitor_id = m.id
      ORDER BY hb.time DESC, hb.id DESC
      LIMIT 1
    ) lh ON TRUE`
    : `LEFT JOIN heartbeats lh ON lh.id = (
      SELECT hb.id
      FROM heartbeats hb
      WHERE hb.monitor_id = m.id
      ORDER BY hb.time DESC, hb.id DESC
      LIMIT 1
    )`
  const activeFalse = pg ? 'NOT m.active' : 'm.active = 0'
  const displayStateExpr = `CASE
    WHEN ${activeFalse} THEN 'paused'
    WHEN pw.missing_since IS NOT NULL THEN 'missing'
    WHEN pw.monitor_id IS NOT NULL AND pw.last_received_at IS NULL THEN 'waiting_first'
    WHEN lh.status = 1 THEN 'up'
    WHEN lh.status = 0 THEN 'down'
    WHEN lh.status = 2 THEN 'pending'
    ELSE 'unknown'
  END`

  const outerWhere: string[] = ['1=1']
  const outerArgs: Value[] = [...args]
  if (f.states?.length) {
    outerWhere.push(`display_state IN (${placeholders(f.states.length)})`)
    outerArgs.push(...f.states)
  }

  const cteSql = `WITH evaluated AS MATERIALIZED (
    SELECT m.id, m.name, m.type, m.group_name, m.active, m.interval,
      pw.monitor_id AS pw_id, pw.last_received_at AS pw_last, pw.missing_since AS pw_missing,
      lh.status AS last_status,
      lh.ping AS last_ping,
      lh.time AS last_time,
      ${displayStateExpr} AS display_state
    FROM monitors m
    LEFT JOIN push_watch pw ON pw.monitor_id = m.id
    ${latestJoin}
    WHERE ${where.join(' AND ')}
  )`

  const { page, ...paging } = await readPage(run, pg, spec, null, {
    cte: cteSql, from: 'evaluated', fields: 'evaluated.*', where: outerWhere.join(' AND '), args: outerArgs,
    order: sort === 'name_asc' ? [['name', 'ASC']]
      : sort === 'id_asc' || sort === 'id_desc' ? []
      : [[`CASE display_state
          WHEN 'down' THEN 0
          WHEN 'missing' THEN 1
          WHEN 'pending' THEN 2
          WHEN 'waiting_first' THEN 3
          WHEN 'unknown' THEN 4
          WHEN 'up' THEN 5
          ELSE 6 END`, 'ASC']],
    idDirection: sort === 'id_desc' ? 'DESC' : 'ASC',
  })
  const items = page.map((r) => {
    const active = bool(r.active)
    const status = r.last_status == null ? null : Number(r.last_status)
    const displayState = String(r.display_state)
    const pushWatchState = r.pw_id == null
      ? undefined
      : !active ? 'paused'
      : r.pw_missing != null ? 'missing'
      : r.pw_last == null ? 'waiting_first'
      : 'ok'
    return {
      id: Number(r.id),
      name: String(r.name),
      type: String(r.type),
      group: String(r.group_name ?? ''),
      active,
      status,
      displayState,
      bucket: monitorBucket({ active, status, ...(pushWatchState ? { pushWatch: { state: pushWatchState } } : {}) }),
      ping: r.last_ping == null ? null : Number(r.last_ping),
      lastTime: r.last_time ? iso(r.last_time) : null,
      interval: Number(r.interval),
      ...(pushWatchState ? { pushWatchState, missingSince: r.pw_missing ? iso(r.pw_missing) : null } : {}),
    }
  })
  return {
    items,
    ...paging,
    totalExact: true,
    resolvedWindow: null,
    issues: refInfo.issues,
    stale: false,
    resolvedRefs: refInfo.resolvedRefs,
  }
}

function makeQueryPort(run: QueryFn, pg: boolean): ViewQueryPort {
  return {
    inspectRefs: (kind, filter, now = new Date()) => inspectRefsImpl(run, kind, filter, now),
    async executeQuery(spec) {
      const { resourceKind, filter, now } = spec
      const refInfo = await inspectRefsImpl(run, resourceKind, filter, now)
      if (spec.cursor && refInfo.stale) staleCursor()
      switch (resourceKind) {
        case 'task':
          return queryTasks(run, pg, spec, refInfo)
        case 'note':
          return queryNotes(run, pg, spec, refInfo)
        case 'inbox':
          return queryInbox(run, pg, spec, refInfo)
        case 'asset':
          return queryAssets(run, pg, spec, refInfo)
        case 'monitor':
          return queryMonitors(run, pg, spec, refInfo)
      }
    },
  }
}

export function sqliteViewQueryPort(exec: (sql: string, args: Value[]) => readonly Row[]): ViewQueryPort {
  return makeQueryPort(async (sql, args) => exec(sql, args), false)
}

export function pgViewQueryPort(db: QueryExecutor): ViewQueryPort {
  return makeQueryPort(async (sql, args) => {
    let i = 0
    const pgSql = sql.replace(/\?/g, () => '$' + ++i)
    return (await db.query(pgSql, args)).rows
  }, true)
}
