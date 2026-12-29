import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
import { NotFoundError } from '../../../shared/domain/errors.js'
import type { ViewFilter, ViewIconKey, ViewResourceKind, WidgetPresentation } from '../../../../shared/views.js'
import type { DashboardWidgetRow, SavedViewRow, SavedViewsStore } from '../domain/repositories.js'
import { conflict, type CreateViewInput, type MoveViewInput, type PutDashboardWidgetInput, type UpdateViewPatch } from '../domain/saved-view.js'

type Value = string | number | boolean | null
type Row = Record<string, unknown>
type Rows = readonly Row[]
type Statement = { sql: string; args: Value[] }
type Steps<T> = Generator<Statement, T, Rows>
const query = (sql: string, ...args: Value[]): Statement => ({ sql, args })
const LAYOUT_VERSION_KEY = 'dashboard.layout.version'

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString())
const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
const num = (v: unknown) => Number(v)

function parseFilterJson(v: unknown): ViewFilter {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as ViewFilter
  if (typeof v === 'string') {
    try { return JSON.parse(v) as ViewFilter } catch { return {} }
  }
  return {}
}

function mapView(r: Row): SavedViewRow {
  return {
    id: num(r.id),
    name: String(r.name),
    icon: (r.icon ? String(r.icon) : null) as ViewIconKey | null,
    resourceKind: String(r.resource_kind) as ViewResourceKind,
    filterSchemaVersion: 1,
    filter: parseFilterJson(r.filter_json),
    sort: String(r.sort_key),
    pinned: bool(r.pinned),
    favorite: bool(r.favorite),
    position: num(r.position),
    version: num(r.version),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }
}

function mapWidget(r: Row): DashboardWidgetRow {
  return {
    id: num(r.id),
    viewId: num(r.view_id),
    layoutOrder: num(r.layout_order),
    presentation: String(r.presentation) as WidgetPresentation,
    limit: num(r.item_limit),
    version: num(r.version),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }
}

function* listViewsSteps(resourceKind?: ViewResourceKind): Steps<SavedViewRow[]> {
  const rows = resourceKind
    ? yield query(
        'SELECT * FROM saved_views WHERE resource_kind=? ORDER BY pinned DESC, favorite DESC, position ASC, id ASC',
        resourceKind,
      )
    : yield query(
        'SELECT * FROM saved_views ORDER BY pinned DESC, favorite DESC, position ASC, id ASC',
      )
  return rows.map(mapView)
}

function* getViewSteps(id: number): Steps<SavedViewRow | null> {
  const [row] = yield query('SELECT * FROM saved_views WHERE id=?', id)
  return row ? mapView(row) : null
}

function* createViewSteps(input: CreateViewInput, nowIso: string, pg: boolean): Steps<SavedViewRow> {
  const [row] = yield query(
    `INSERT INTO saved_views (name, icon, resource_kind, filter_schema_version, filter_json, sort_key, pinned, favorite, position, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ${pg ? '?::jsonb' : '?'}, ?, ?, ?, ?, 1, ?, ?) RETURNING *`,
    input.name,
    input.icon,
    input.resourceKind,
    input.filterSchemaVersion,
    JSON.stringify(input.filter),
    input.sort,
    pg ? input.pinned : Number(input.pinned),
    pg ? input.favorite : Number(input.favorite),
    input.position,
    nowIso,
    nowIso,
  )
  return mapView(row)
}

function* updateViewSteps(id: number, patch: UpdateViewPatch, nowIso: string, pg: boolean): Steps<SavedViewRow> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [current] = yield query('SELECT * FROM saved_views WHERE id=?' + lock, id)
  if (!current) throw new NotFoundError('View not found')
  if (num(current.version) !== patch.version) conflict('Saved view changed. Refresh before continuing.')

  const sets: string[] = []
  const args: Value[] = []
  if (patch.name !== undefined) { sets.push('name=?'); args.push(patch.name) }
  if (patch.icon !== undefined) { sets.push('icon=?'); args.push(patch.icon) }
  if (patch.filter !== undefined) {
    sets.push(pg ? 'filter_json=?::jsonb' : 'filter_json=?')
    args.push(JSON.stringify(patch.filter))
  }
  if (patch.sort !== undefined) { sets.push('sort_key=?'); args.push(patch.sort) }
  if (patch.pinned !== undefined) { sets.push('pinned=?'); args.push(pg ? patch.pinned : Number(patch.pinned)) }
  if (patch.favorite !== undefined) { sets.push('favorite=?'); args.push(pg ? patch.favorite : Number(patch.favorite)) }
  if (patch.position !== undefined) { sets.push('position=?'); args.push(patch.position) }
  sets.push('updated_at=?', 'version=version+1')
  args.push(nowIso, id, patch.version)

  const [updated] = yield query(
    `UPDATE saved_views SET ${sets.join(', ')} WHERE id=? AND version=? RETURNING *`,
    ...args,
  )
  if (!updated) conflict('Saved view changed. Refresh before continuing.')
  return mapView(updated)
}

function* moveViewSteps(id: number, input: MoveViewInput, nowIso: string): Steps<void> {
  const rows = yield query(
    `SELECT v.id, v.version, v.position FROM saved_views v
     JOIN saved_views src ON src.id=? AND v.resource_kind=src.resource_kind
       AND v.pinned=src.pinned AND v.favorite=src.favorite
     ORDER BY v.position, v.id`, id,
  )
  const group = [...rows]
  const index = group.findIndex(row => num(row.id) === id)
  const next = index + (input.direction === 'before' ? -1 : 1)
  if (index < 0 || num(group[index].version) !== input.version ||
      num(group[next]?.id) !== input.neighborId || num(group[next]?.version) !== input.neighborVersion) {
    conflict()
  }

  // 交换后按组内顺序消除并列位置。即便位置数值未变，移动双方也要推进版本。
  const neighbor = group[next]
  group[next] = group[index]
  group[index] = neighbor
  for (const [position, row] of group.entries()) {
    if (position !== index && position !== next && num(row.position) === position) continue
    const [updated] = yield query(
      'UPDATE saved_views SET position=?, updated_at=?, version=version+1 WHERE id=? AND version=? RETURNING id',
      position, nowIso, num(row.id), num(row.version),
    )
    if (!updated) conflict()
  }
}

function* deleteViewSteps(id: number, version: number, pg: boolean): Steps<void> {
  const lock = pg ? ' FOR UPDATE' : ''
  const [current] = yield query('SELECT id, version FROM saved_views WHERE id=?' + lock, id)
  if (!current) throw new NotFoundError('View not found')
  if (num(current.version) !== version) conflict('Saved view changed. Refresh before continuing.')
  if (pg) {
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('dashboard_layout'))")
  }
  const [hadWidget] = yield query('SELECT id FROM dashboard_widgets WHERE view_id=? LIMIT 1', id)
  const deleted = yield query('DELETE FROM saved_views WHERE id=? AND version=? RETURNING id', id, version)
  if (!deleted.length) conflict('Saved view changed. Refresh before continuing.')
  // 如果删除的视图正挂在首页组件上，顺带递增布局版本，避免旧布局编辑静默覆盖
  if (hadWidget) {
    const [verRow] = yield query('SELECT value FROM settings WHERE key=?' + lock, LAYOUT_VERSION_KEY)
    const curVer = verRow ? Math.max(1, Number(verRow.value) || 1) : 1
    yield query(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      LAYOUT_VERSION_KEY,
      String(curVer + 1),
    )
  }
}

function* getLayoutSteps(): Steps<{ version: number; widgets: DashboardWidgetRow[] }> {
  const [verRow] = yield query('SELECT value FROM settings WHERE key=?', LAYOUT_VERSION_KEY)
  const version = verRow ? Math.max(1, Math.trunc(Number(verRow.value) || 1)) : 1
  const rows = yield query('SELECT * FROM dashboard_widgets ORDER BY layout_order ASC, id ASC')
  return { version, widgets: rows.map(mapWidget) }
}

function* putLayoutSteps(
  expectedVersion: number,
  widgets: PutDashboardWidgetInput[],
  nowIso: string,
  pg: boolean,
): Steps<{ version: number; widgets: DashboardWidgetRow[] }> {
  if (pg) {
    yield query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('dashboard_layout'))")
  }
  const lock = pg ? ' FOR UPDATE' : ''
  const [verRow] = yield query('SELECT value FROM settings WHERE key=?' + lock, LAYOUT_VERSION_KEY)
  const curVersion = verRow ? Math.max(1, Math.trunc(Number(verRow.value) || 1)) : 1
  if (curVersion !== expectedVersion) {
    conflict('Dashboard layout changed. Refresh before continuing.')
  }

  // 校验所有引用的视图均存在
  for (const w of widgets) {
    const [exists] = yield query('SELECT id FROM saved_views WHERE id=?', w.viewId)
    if (!exists) throw new NotFoundError(`View #${w.viewId} not found`)
  }

  // 保留既有 widget id（更新同 view_id 行）并删除不再需要的组件
  const existingRows = yield query('SELECT * FROM dashboard_widgets')
  const existingByView = new Map<number, DashboardWidgetRow>()
  for (const r of existingRows) {
    const mapped = mapWidget(r)
    existingByView.set(mapped.viewId, mapped)
  }
  const wantedViews = new Set(widgets.map((w) => w.viewId))
  for (const old of existingByView.values()) {
    if (!wantedViews.has(old.viewId)) {
      yield query('DELETE FROM dashboard_widgets WHERE id=?', old.id)
    }
  }

  const out: DashboardWidgetRow[] = []
  for (let i = 0; i < widgets.length; i++) {
    const w = widgets[i]
    const prev = existingByView.get(w.viewId)
    if (prev) {
      const changed = prev.layoutOrder !== i || prev.presentation !== w.presentation || prev.limit !== w.limit
      if (changed) {
        const [saved] = yield query(
          `UPDATE dashboard_widgets SET layout_order=?, presentation=?, item_limit=?, version=version+1, updated_at=?
           WHERE id=? RETURNING *`,
          i, w.presentation, w.limit, nowIso, prev.id,
        )
        out.push(mapWidget(saved))
      } else {
        out.push(prev)
      }
    } else {
      const [inserted] = yield query(
        `INSERT INTO dashboard_widgets (view_id, layout_order, presentation, item_limit, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?) RETURNING *`,
        w.viewId, i, w.presentation, w.limit, nowIso, nowIso,
      )
      out.push(mapWidget(inserted))
    }
  }

  const nextVersion = curVersion + 1
  yield query(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    LAYOUT_VERSION_KEY,
    String(nextVersion),
  )

  return { version: nextVersion, widgets: out }
}

function makeStore(run: <T>(steps: Steps<T>, write: boolean) => Promise<T>, pg: boolean): SavedViewsStore {
  return {
    listViews: (kind) => run(listViewsSteps(kind), false),
    getView: (id) => run(getViewSteps(id), false),
    createView: (input, nowIso) => run(createViewSteps(input, nowIso, pg), true),
    updateView: (id, patch, nowIso) => run(updateViewSteps(id, patch, nowIso, pg), true),
    moveView: (id, input, nowIso) => run(moveViewSteps(id, input, nowIso), true),
    deleteView: (id, version) => run(deleteViewSteps(id, version, pg), true),
    getDashboardLayout: () => run(getLayoutSteps(), false),
    putDashboardLayout: (ver, widgets, nowIso) => run(putLayoutSteps(ver, widgets, nowIso, pg), true),
  }
}

export function sqliteSavedViews(
  exec: (sql: string, args: Value[]) => Rows,
  transaction: <T>(fn: () => T) => T,
): SavedViewsStore {
  return makeStore(async (steps, write) => {
    const run = () => {
      let step = steps.next()
      while (!step.done) step = steps.next(exec(step.value.sql, step.value.args))
      return step.value
    }
    return write ? transaction(run) : run()
  }, false)
}

export function pgSavedViews(uow: UnitOfWork & QueryExecutor): SavedViewsStore {
  return makeStore((steps, write) => {
    const run = async () => {
      let step = steps.next()
      while (!step.done) {
        let i = 0
        const sql = step.value.sql.replace(/\?/g, () => '$' + ++i)
        step = steps.next((await uow.query(sql, step.value.args)).rows)
      }
      return step.value
    }
    if (!write) return run()
    return uow.withTransaction(async () => {
      // 统一串行化视图写事务，防止校验相邻关系后插入新行或切换分组。
      await uow.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext('saved_views'))")
      return run()
    })
  }, true)
}
