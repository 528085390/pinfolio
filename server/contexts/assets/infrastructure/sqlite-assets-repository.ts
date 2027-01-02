import { all, get, nowIso, run, setAssetTags } from '../../../db.js'
import { hydrateAssets, hydrateNotes, type AssetRow, type NoteRow } from '../../../hydrate.js'
import type { PageParams } from '../../../shared/domain/pagination.js'
import type {
  AssetDetailView,
  AssetFilter,
  AssetView,
  CreateFieldCommand,
  FieldDefView,
  NormalizedAssetPayload,
  TagRecord,
  TagSummary,
  UpdateFieldCommand,
  UpdateTagCommand,
} from '../domain/asset.js'
import type { ExpiringAssetCandidate } from '../domain/expiry.js'
import type {
  AssetsRepository,
  ExpiryStatsRepository,
  FieldsRepository,
  TagsRepository,
} from '../domain/repositories.js'

function parseFieldRow(row: any): FieldDefView {
  let options: string[] = []
  try { options = JSON.parse(row.options || '[]') } catch { options = [] }
  return { ...row, options }
}

function existingToBody(r: AssetRow): Record<string, unknown> {
  let custom: Record<string, unknown> = {}
  try { custom = JSON.parse(r.custom || '{}') } catch { custom = {} }
  return {
    name: r.name,
    kind: r.kind,
    status: r.status,
    location: r.location,
    vendor: r.vendor,
    serial: r.serial,
    price: r.price,
    currency: r.currency,
    purchasedAt: r.purchased_at,
    expiresAt: r.expires_at,
    url: r.url,
    notes: r.notes,
    custom,
  }
}

/** SQLite 资产仓储适配器 */
export class SqliteAssetsRepository implements AssetsRepository {
  async findPage(filter: AssetFilter, page: PageParams): Promise<{ items: AssetView[]; total: number }> {
    const where: string[] = []
    const params: any[] = []
    if (filter.kind) { where.push('a.kind = ?'); params.push(filter.kind) }
    if (filter.status) { where.push('a.status = ?'); params.push(filter.status) }
    if (filter.q) {
      where.push('(a.name LIKE ? OR a.vendor LIKE ? OR a.serial LIKE ? OR a.location LIKE ? OR a.notes LIKE ? OR a.custom LIKE ? OR a.url LIKE ?)')
      for (let i = 0; i < 7; i++) params.push('%' + filter.q + '%')
    }
    if (filter.tag) {
      where.push('a.id IN (SELECT at.asset_id FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE t.name = ?)')
      params.push(filter.tag)
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : ''
    const total = Number(get<{ n: number }>('SELECT COUNT(*) AS n FROM assets a' + whereSql, ...params)?.n ?? 0)
    const sql = 'SELECT * FROM assets a' + whereSql +
      " ORDER BY CASE a.status WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END, a.updated_at DESC, a.id DESC LIMIT ? OFFSET ?"
    const rows = all<AssetRow>(sql, ...params, page.limit, page.offset)
    return { items: hydrateAssets(rows) as AssetView[], total }
  }

  async findDetailById(id: number): Promise<AssetDetailView | null> {
    const row = get<AssetRow>('SELECT * FROM assets WHERE id = ?', id)
    if (!row) return null
    const asset = hydrateAssets([row])[0] as AssetView
    const linked = all<NoteRow>('SELECT * FROM notes WHERE asset_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', id)
    return { ...asset, linkedNotes: hydrateNotes(linked) }
  }

  async findRawForMerge(id: number): Promise<Record<string, unknown> | null> {
    const row = get<AssetRow>('SELECT * FROM assets WHERE id = ?', id)
    return row ? existingToBody(row) : null
  }

  async create(p: NormalizedAssetPayload, tags: string[]): Promise<AssetView> {
    const now = nowIso()
    const { id } = run(
      'INSERT INTO assets (name, kind, status, location, vendor, serial, price, currency, purchased_at, expires_at, url, notes, custom, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      p.name, p.kind, p.status, p.location, p.vendor, p.serial, p.price, p.currency, p.purchased_at, p.expires_at, p.url, p.notes, p.custom, now, now,
    )
    setAssetTags(id, tags)
    return hydrateAssets(all<AssetRow>('SELECT * FROM assets WHERE id = ?', id))[0] as AssetView
  }

  async update(id: number, p: NormalizedAssetPayload, tags?: string[]): Promise<AssetView> {
    run(
      `UPDATE assets SET name=?, kind=?, status=?, location=?, vendor=?, serial=?, price=?, currency=?, purchased_at=?,
        deadline_revision = CASE WHEN COALESCE(expires_at,'') <> COALESCE(?,'') THEN deadline_revision + 1 ELSE deadline_revision END,
        expires_at=?, url=?, notes=?, custom=?, updated_at=? WHERE id=?`,
      p.name, p.kind, p.status, p.location, p.vendor, p.serial, p.price, p.currency, p.purchased_at, p.expires_at, p.expires_at, p.url, p.notes, p.custom, nowIso(), id,
    )
    if (tags !== undefined) setAssetTags(id, tags)
    return hydrateAssets(all<AssetRow>('SELECT * FROM assets WHERE id = ?', id))[0] as AssetView
  }

  async remove(id: number): Promise<void> {
    run('DELETE FROM assets WHERE id = ?', id)
  }
}

/** SQLite 标签仓储适配器 */
export class SqliteTagsRepository implements TagsRepository {
  async listSummaries(): Promise<TagSummary[]> {
    return all<TagSummary>([
      'SELECT t.id, t.name, t.color,',
      ' (SELECT COUNT(*) FROM note_tags WHERE tag_id = t.id) AS notes,',
      ' (SELECT COUNT(*) FROM asset_tags WHERE tag_id = t.id) AS assets',
      'FROM tags t ORDER BY (notes + assets) DESC, t.name ASC',
    ].join('\n'))
  }

  async noteCounts(filter: { archived: boolean; scope: 'normal' | 'project_only' | 'all' }): Promise<Record<string, number>> {
    const where = ['n.archived = ?']
    const params: any[] = [filter.archived ? 1 : 0]
    if (filter.scope !== 'all') { where.push('n.scope = ?'); params.push(filter.scope) }
    const rows = all<{ tag_id: number; n: number }>(
      'SELECT nt.tag_id AS tag_id, COUNT(*) AS n FROM note_tags nt JOIN notes n ON n.id = nt.note_id ' +
      'WHERE ' + where.join(' AND ') + ' GROUP BY nt.tag_id', ...params,
    )
    const out: Record<string, number> = {}
    for (const r of rows) out[String(r.tag_id)] = Number(r.n)
    return out
  }

  async existsByName(name: string): Promise<boolean> {
    return Boolean(get('SELECT id FROM tags WHERE name = ?', name))
  }

  async create(name: string, color: string): Promise<TagRecord> {
    const { id } = run('INSERT INTO tags (name, color) VALUES (?, ?)', name, color)
    return get<TagRecord>('SELECT * FROM tags WHERE id = ?', id)!
  }

  async update(id: number, patch: UpdateTagCommand): Promise<TagRecord | undefined> {
    const sets: string[] = []
    const params: any[] = []
    if (patch.name !== undefined) { sets.push('name = ?'); params.push(patch.name) }
    if (patch.color !== undefined) { sets.push('color = ?'); params.push(patch.color) }
    params.push(id)
    run('UPDATE tags SET ' + sets.join(', ') + ' WHERE id = ?', ...params)
    return get<TagRecord>('SELECT * FROM tags WHERE id = ?', id)
  }

  async remove(id: number): Promise<void> {
    run('DELETE FROM tags WHERE id = ?', id)
  }
}

/** SQLite 自定义字段仓储适配器 */
export class SqliteFieldsRepository implements FieldsRepository {
  async listAll(): Promise<FieldDefView[]> {
    return all<any>('SELECT * FROM field_defs ORDER BY sort ASC, id ASC').map(parseFieldRow)
  }

  async existsByKey(key: string): Promise<boolean> {
    return Boolean(get('SELECT id FROM field_defs WHERE key = ?', key))
  }

  async create(cmd: CreateFieldCommand): Promise<FieldDefView> {
    const maxSort = get<{ m: number }>('SELECT COALESCE(MAX(sort), 0) AS m FROM field_defs')!.m
    const { id } = run(
      'INSERT INTO field_defs (key, label, type, options, sort) VALUES (?,?,?,?,?)',
      cmd.key, cmd.label, cmd.type, JSON.stringify(cmd.options), maxSort + 10,
    )
    return parseFieldRow(get('SELECT * FROM field_defs WHERE id = ?', id))
  }

  async update(id: number, patch: UpdateFieldCommand): Promise<FieldDefView | undefined> {
    const sets: string[] = []
    const params: any[] = []
    if (patch.label !== undefined) { sets.push('label = ?'); params.push(patch.label) }
    if (patch.type !== undefined) { sets.push('type = ?'); params.push(patch.type) }
    if (patch.options !== undefined) { sets.push('options = ?'); params.push(JSON.stringify(patch.options)) }
    if (patch.sort !== undefined) { sets.push('sort = ?'); params.push(patch.sort) }
    params.push(id)
    run('UPDATE field_defs SET ' + sets.join(', ') + ' WHERE id = ?', ...params)
    return parseFieldRow(get('SELECT * FROM field_defs WHERE id = ?', id))
  }

  async remove(id: number): Promise<void> {
    run('DELETE FROM field_defs WHERE id = ?', id)
  }
}

/** SQLite 到期统计只读仓储适配器 */
export class SqliteExpiryStatsRepository implements ExpiryStatsRepository {
  async listExpiringCandidates(): Promise<ExpiringAssetCandidate[]> {
    return all<ExpiringAssetCandidate>(
      'SELECT id, name, kind, status, expires_at AS expiresAt FROM assets WHERE expires_at <> ? AND status <> ? ORDER BY expires_at, id',
      '', 'retired',
    )
  }
}
