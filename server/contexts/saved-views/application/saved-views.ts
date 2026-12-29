import {
  MAX_DASHBOARD_WIDGETS,
  type DashboardLayoutDto,
  type DashboardWidgetDto,
  type SavedViewDto,
  type ViewResourceKind,
  type ViewResultResponse,
} from '../../../../shared/views.js'
import { NotFoundError } from '../../../shared/domain/errors.js'
import { dayInTimeZone, DEFAULT_TIME_ZONE, resolveTimeZone } from '../domain/clock.js'
import type { SavedViewRow, SavedViewsStore, ViewQueryPort } from '../domain/repositories.js'
import {
  parseCreateView,
  parseMoveView,
  parsePositiveInt,
  parsePreviewView,
  parsePutDashboardLayout,
  parseResourceKind,
  parseResultsQuery,
  parseText,
  parseUpdateView,
  staleCursor,
} from '../domain/saved-view.js'

export type SavedViewsOptions = {
  now?: () => Date
  timeZone?: string
}

export class SavedViewsService {
  private readonly now: () => Date
  private readonly timeZone: string

  constructor(
    private readonly store: SavedViewsStore,
    private readonly queryPort: ViewQueryPort,
    opts: SavedViewsOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date())
    this.timeZone = resolveTimeZone(opts.timeZone ?? DEFAULT_TIME_ZONE)
  }

  private async decorate(row: SavedViewRow): Promise<SavedViewDto> {
    const refInfo = await this.queryPort.inspectRefs(row.resourceKind, row.filter, this.now())
    return {
      ...row,
      issues: refInfo.issues,
      stale: refInfo.stale,
      ...(Object.keys(refInfo.resolvedRefs).length ? { resolvedRefs: refInfo.resolvedRefs } : {}),
    }
  }

  async listViews(rawKind?: string): Promise<{ items: SavedViewDto[] }> {
    const kind: ViewResourceKind | undefined = rawKind ? parseResourceKind(rawKind) : undefined
    const rows = await this.store.listViews(kind)
    const items: SavedViewDto[] = []
    for (const row of rows) {
      items.push(await this.decorate(row))
    }
    return { items }
  }

  async getView(rawId: unknown): Promise<SavedViewDto> {
    const id = parsePositiveInt(rawId, 'id')
    const row = await this.store.getView(id)
    if (!row) throw new NotFoundError('View not found')
    return this.decorate(row)
  }

  async createView(raw: unknown): Promise<SavedViewDto> {
    const input = parseCreateView(raw)
    const nowIso = this.now().toISOString()
    const created = await this.store.createView(input, nowIso)
    return this.decorate(created)
  }

  async updateView(rawId: unknown, raw: unknown): Promise<SavedViewDto> {
    const id = parsePositiveInt(rawId, 'id')
    const existing = await this.store.getView(id)
    if (!existing) throw new NotFoundError('View not found')
    const patch = parseUpdateView(raw, existing.resourceKind)
    const updated = await this.store.updateView(id, patch, this.now().toISOString())
    return this.decorate(updated)
  }

  async moveView(rawId: unknown, raw: unknown) {
    await this.store.moveView(parsePositiveInt(rawId), parseMoveView(raw), this.now().toISOString())
    return { ok: true }
  }

  async duplicateView(rawId: unknown, rawBody?: unknown): Promise<SavedViewDto> {
    const id = parsePositiveInt(rawId, 'id')
    const existing = await this.store.getView(id)
    if (!existing) throw new NotFoundError('View not found')
    const rec = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody as Record<string, unknown>
      : {}
    const nextName = rec.name !== undefined
      ? parseText(rec.name, 120, true, 'name')
      : (existing.name + ' (Copy)').slice(0, 120)
    const created = await this.store.createView({
      name: nextName,
      icon: existing.icon,
      resourceKind: existing.resourceKind,
      filterSchemaVersion: 1,
      filter: existing.filter,
      sort: existing.sort,
      pinned: false,
      favorite: false,
      position: existing.position + 1,
    }, this.now().toISOString())
    return this.decorate(created)
  }

  async deleteView(rawId: unknown, rawVersion: unknown): Promise<{ ok: true }> {
    const id = parsePositiveInt(rawId, 'id')
    const version = parsePositiveInt(rawVersion, 'version')
    await this.store.deleteView(id, version)
    return { ok: true }
  }

  async preview(raw: unknown): Promise<Omit<ViewResultResponse, 'view'>> {
    const input = parsePreviewView(raw)
    const now = this.now()
    const res = await this.queryPort.executeQuery({
      resourceKind: input.resourceKind,
      filter: input.filter,
      sort: input.sort,
      limit: input.limit,
      now,
      timeZone: this.timeZone,
    })
    return {
      items: res.items,
      total: res.total,
      totalExact: res.totalExact,
      hasMore: res.hasMore,
      nextCursor: res.nextCursor,
      asOf: now.toISOString(),
      timeZone: this.timeZone,
      resolvedWindow: res.resolvedWindow,
      issues: res.issues,
      stale: res.stale,
    }
  }

  async queryResults(rawId: unknown, rawQuery: Record<string, string | undefined>): Promise<ViewResultResponse> {
    const id = parsePositiveInt(rawId, 'id')
    const { limit, cursor, checkId } = parseResultsQuery(rawQuery)
    const row = await this.store.getView(id)
    if (!row) throw new NotFoundError('View not found')
    const current = this.now()
    const now = cursor ? new Date(cursor.asOf) : current
    if (cursor && cursor.asOf > current.getTime()) staleCursor()
    const res = await this.queryPort.executeQuery({
      resourceKind: row.resourceKind,
      filter: row.filter,
      sort: row.sort,
      limit,
      view: { id, version: row.version },
      cursor,
      checkId,
      now,
      timeZone: this.timeZone,
    })
    if (cursor && res.resolvedWindow?.mode === 'relative' &&
        res.resolvedWindow.today !== dayInTimeZone(current, this.timeZone)) staleCursor()
    const view: SavedViewDto = {
      ...row,
      issues: res.issues,
      stale: res.stale,
      ...(Object.keys(res.resolvedRefs).length ? { resolvedRefs: res.resolvedRefs } : {}),
    }
    return {
      view,
      ...(checkId !== undefined ? { matches: res.matches ?? false } : {}),
      items: res.items,
      total: res.total,
      totalExact: res.totalExact,
      hasMore: res.hasMore,
      nextCursor: res.nextCursor,
      asOf: now.toISOString(),
      timeZone: this.timeZone,
      resolvedWindow: res.resolvedWindow,
      issues: res.issues,
      stale: res.stale,
    }
  }

  async getDashboardLayout(): Promise<DashboardLayoutDto> {
    const { version, widgets } = await this.store.getDashboardLayout()
    const out: DashboardWidgetDto[] = []
    for (const w of widgets) {
      const viewRow = await this.store.getView(w.viewId)
      if (!viewRow) continue
      out.push({
        ...w,
        view: await this.decorate(viewRow),
      })
    }
    return { version, maxWidgets: MAX_DASHBOARD_WIDGETS, widgets: out }
  }

  async putDashboardLayout(raw: unknown): Promise<DashboardLayoutDto> {
    const input = parsePutDashboardLayout(raw)
    const { version, widgets } = await this.store.putDashboardLayout(
      input.version,
      input.widgets,
      this.now().toISOString(),
    )
    const out: DashboardWidgetDto[] = []
    for (const w of widgets) {
      const viewRow = await this.store.getView(w.viewId)
      if (!viewRow) continue
      out.push({
        ...w,
        view: await this.decorate(viewRow),
      })
    }
    return { version, maxWidgets: MAX_DASHBOARD_WIDGETS, widgets: out }
  }
}
