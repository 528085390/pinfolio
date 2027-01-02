import { tagColor } from '../../../shared/domain/tag-color.js'
import type { PageParams } from '../../../shared/domain/pagination.js'
import type { QueryExecutor, UnitOfWork } from '../../../shared/domain/unit-of-work.js'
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

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function toJsonObject(value: unknown): Record<string, any> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value || '{}')
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

function toJsonArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value || '[]')
      return Array.isArray(parsed) ? parsed.map(String) : []
    } catch {
      return []
    }
  }
  return []
}

function parseFieldRow(row: any): FieldDefView {
  return {
    id: Number(row.id),
    key: String(row.key),
    label: String(row.label),
    type: String(row.type),
    options: toJsonArray(row.options),
    sort: Number(row.sort),
  }
}

function existingToBody(r: any): Record<string, unknown> {
  return {
    name: r.name,
    kind: r.kind,
    status: r.status,
    location: r.location,
    vendor: r.vendor,
    serial: r.serial,
    price: r.price === null || r.price === undefined ? null : Number(r.price),
    currency: r.currency,
    purchasedAt: r.purchased_at ?? null,
    expiresAt: r.expires_at ?? null,
    url: r.url,
    notes: r.notes,
    custom: toJsonObject(r.custom),
  }
}

async function upsertTagPg(db: QueryExecutor, name: string): Promise<number> {
  await db.query(
    `INSERT INTO tags (name, color)
     VALUES ($1, $2)
     ON CONFLICT (name) DO NOTHING`,
    [name, tagColor(name)],
  )
  const res = await db.query<{ id: string | number }>('SELECT id FROM tags WHERE name = $1', [name])
  return Number(res.rows[0].id)
}

async function setAssetTagsPg(db: QueryExecutor, assetId: number, names: string[]): Promise<void> {
  await db.query('DELETE FROM asset_tags WHERE asset_id = $1', [assetId])
  const seen = new Set<string>()
  for (const raw of names) {
    const name = String(raw).trim().replace(/^#/, '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    const tagId = await upsertTagPg(db, name)
    await db.query(
      `INSERT INTO asset_tags (asset_id, tag_id)
       VALUES ($1, $2)
       ON CONFLICT (asset_id, tag_id) DO NOTHING`,
      [assetId, tagId],
    )
  }
}

async function hydrateAssetsPg(db: QueryExecutor, rows: readonly any[]): Promise<AssetView[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => Number(r.id))
  const tagRes = await db.query<{
    asset_id: string | number
    id: string | number
    name: string
    color: string
  }>(
    `SELECT at.asset_id, t.id, t.name, t.color
     FROM asset_tags at
     JOIN tags t ON t.id = at.tag_id
     WHERE at.asset_id = ANY($1::bigint[])`,
    [ids],
  )
  const byAsset = new Map<number, { id: number; name: string; color: string }[]>()
  for (const t of tagRes.rows) {
    const aid = Number(t.asset_id)
    const arr = byAsset.get(aid) ?? []
    arr.push({ id: Number(t.id), name: t.name, color: t.color })
    byAsset.set(aid, arr)
  }
  const countRes = await db.query<{ asset_id: string | number; n: string | number }>(
    `SELECT asset_id, COUNT(*)::bigint AS n
     FROM notes
     WHERE asset_id = ANY($1::bigint[])
     GROUP BY asset_id`,
    [ids],
  )
  const countMap = new Map<number, number>(countRes.rows.map((r) => [Number(r.asset_id), Number(r.n)]))

  return rows.map((r) => {
    const id = Number(r.id)
    return {
      id,
      name: String(r.name),
      kind: String(r.kind),
      status: String(r.status),
      location: String(r.location ?? ''),
      vendor: String(r.vendor ?? ''),
      serial: String(r.serial ?? ''),
      price: r.price === null || r.price === undefined ? null : Number(r.price),
      currency: String(r.currency ?? 'CNY'),
      purchasedAt: r.purchased_at ?? null,
      expiresAt: r.expires_at ?? null,
      url: String(r.url ?? ''),
      notes: String(r.notes ?? ''),
      custom: toJsonObject(r.custom),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
      tags: byAsset.get(id) ?? [],
      noteCount: countMap.get(id) ?? 0,
    } as AssetView
  })
}

async function hydrateLinkedNotesPg(db: QueryExecutor, rows: readonly any[]): Promise<any[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => Number(r.id))
  const tagRes = await db.query<{
    note_id: string | number
    id: string | number
    name: string
    color: string
  }>(
    `SELECT nt.note_id, t.id, t.name, t.color
     FROM note_tags nt
     JOIN tags t ON t.id = nt.tag_id
     WHERE nt.note_id = ANY($1::bigint[])`,
    [ids],
  )
  const byNote = new Map<number, { id: number; name: string; color: string }[]>()
  for (const t of tagRes.rows) {
    const nid = Number(t.note_id)
    const arr = byNote.get(nid) ?? []
    arr.push({ id: Number(t.id), name: t.name, color: t.color })
    byNote.set(nid, arr)
  }

  const assetIds = [...new Set(rows.map((r) => (r.asset_id == null ? null : Number(r.asset_id))).filter((x): x is number => x !== null))]
  const assetMap = new Map<number, { id: number; name: string; kind: string }>()
  if (assetIds.length) {
    const aRes = await db.query<{ id: string | number; name: string; kind: string }>(
      'SELECT id, name, kind FROM assets WHERE id = ANY($1::bigint[])',
      [assetIds],
    )
    for (const a of aRes.rows) {
      assetMap.set(Number(a.id), { id: Number(a.id), name: a.name, kind: a.kind })
    }
  }

  const attRes = await db.query<{
    id: string | number
    note_id: string | number
    kind: string
    mime: string
    name: string
    bytes: string | number
  }>(
    `SELECT id, note_id, kind, mime, name, bytes
     FROM attachments
     WHERE note_id = ANY($1::bigint[])
     ORDER BY id`,
    [ids],
  )
  const attByNote = new Map<number, any[]>()
  for (const a of attRes.rows) {
    const nid = Number(a.note_id)
    const arr = attByNote.get(nid) ?? []
    arr.push({
      id: Number(a.id),
      kind: a.kind,
      mime: a.mime,
      name: a.name,
      bytes: Number(a.bytes),
    })
    attByNote.set(nid, arr)
  }

  return rows.map((r) => {
    const id = Number(r.id)
    const assetId = r.asset_id == null ? null : Number(r.asset_id)
    return {
      id,
      content: String(r.content ?? ''),
      version: r.version,
      pinned: Boolean(r.pinned),
      archived: Boolean(r.archived),
      done: Boolean(r.done),
      assetId,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
      tags: byNote.get(id) ?? [],
      asset: assetId !== null ? assetMap.get(assetId) ?? null : null,
      attachments: attByNote.get(id) ?? [],
    }
  })
}

/**
 * PostgreSQL 17 资产仓储适配器。
 * 接收 QueryExecutor 与可选 UnitOfWork，多步写操作（创建/更新资产 + 同步标签）保持原子事务。
 */
export class PgAssetsRepository implements AssetsRepository {
  constructor(
    private readonly db: QueryExecutor,
    private readonly uow?: UnitOfWork,
  ) {}

  private async runInTx<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
    if (this.uow) return this.uow.withTransaction((tx) => fn(tx))
    return fn(this.db)
  }

  async findPage(filter: AssetFilter, page: PageParams): Promise<{ items: AssetView[]; total: number }> {
    const where: string[] = []
    const params: unknown[] = []
    const push = (val: unknown) => {
      params.push(val)
      return `$${params.length}`
    }

    if (filter.kind) where.push(`a.kind = ${push(filter.kind)}`)
    if (filter.status) where.push(`a.status = ${push(filter.status)}`)
    if (filter.q) {
      const p = push(`%${filter.q}%`)
      where.push(
        `(a.name ILIKE ${p} OR a.vendor ILIKE ${p} OR a.serial ILIKE ${p} OR a.location ILIKE ${p} OR a.notes ILIKE ${p} OR a.custom::text ILIKE ${p} OR a.url ILIKE ${p})`,
      )
    }
    if (filter.tag) {
      const p = push(filter.tag)
      where.push(
        `a.id IN (SELECT at.asset_id FROM asset_tags at JOIN tags t ON t.id = at.tag_id WHERE t.name = ${p})`,
      )
    }
    const whereSql = where.length ? ` WHERE ${where.join(' AND ')}` : ''
    const totalRes = await this.db.query<{ n: string | number }>(
      `SELECT COUNT(*)::bigint AS n FROM assets a${whereSql}`,
      params,
    )
    const total = Number(totalRes.rows[0]?.n ?? 0)

    const limitPh = push(page.limit)
    const offsetPh = push(page.offset)
    const listRes = await this.db.query<any>(
      `SELECT a.* FROM assets a${whereSql}
       ORDER BY CASE a.status WHEN 'active' THEN 0 WHEN 'idle' THEN 1 ELSE 2 END, a.updated_at DESC, a.id DESC
       LIMIT ${limitPh} OFFSET ${offsetPh}`,
      params,
    )
    return { items: await hydrateAssetsPg(this.db, listRes.rows), total }
  }

  async findDetailById(id: number): Promise<AssetDetailView | null> {
    const res = await this.db.query<any>('SELECT * FROM assets WHERE id = $1', [id])
    const row = res.rows[0]
    if (!row) return null
    const asset = (await hydrateAssetsPg(this.db, [row]))[0]
    const notesRes = await this.db.query<any>(
      'SELECT * FROM notes WHERE asset_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100',
      [id],
    )
    return { ...asset, linkedNotes: await hydrateLinkedNotesPg(this.db, notesRes.rows) }
  }

  async findRawForMerge(id: number): Promise<Record<string, unknown> | null> {
    const res = await this.db.query<any>('SELECT * FROM assets WHERE id = $1', [id])
    return res.rows[0] ? existingToBody(res.rows[0]) : null
  }

  async create(p: NormalizedAssetPayload, tags: string[]): Promise<AssetView> {
    return this.runInTx(async (tx) => {
      const now = new Date().toISOString()
      const res = await tx.query<any>(
        `INSERT INTO assets (
           name, kind, status, location, vendor, serial, price, currency,
           purchased_at, expires_at, url, notes, custom, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15)
         RETURNING *`,
        [
          p.name,
          p.kind,
          p.status,
          p.location,
          p.vendor,
          p.serial,
          p.price,
          p.currency,
          p.purchased_at,
          p.expires_at,
          p.url,
          p.notes,
          p.custom,
          now,
          now,
        ],
      )
      const row = res.rows[0]
      await setAssetTagsPg(tx, Number(row.id), tags)
      return (await hydrateAssetsPg(tx, [row]))[0]
    })
  }

  async update(id: number, p: NormalizedAssetPayload, tags?: string[]): Promise<AssetView> {
    return this.runInTx(async (tx) => {
      const res = await tx.query<any>(
        `UPDATE assets
         SET name=$1, kind=$2, status=$3, location=$4, vendor=$5, serial=$6,
             price=$7, currency=$8, purchased_at=$9,
             deadline_revision = CASE WHEN COALESCE(expires_at,'') <> COALESCE($10,'') THEN deadline_revision + 1 ELSE deadline_revision END,
             expires_at=$10, url=$11,
             notes=$12, custom=$13::jsonb, updated_at=$14
         WHERE id=$15
         RETURNING *`,
        [
          p.name,
          p.kind,
          p.status,
          p.location,
          p.vendor,
          p.serial,
          p.price,
          p.currency,
          p.purchased_at,
          p.expires_at,
          p.url,
          p.notes,
          p.custom,
          new Date().toISOString(),
          id,
        ],
      )
      if (tags !== undefined) {
        await setAssetTagsPg(tx, id, tags)
      }
      return (await hydrateAssetsPg(tx, res.rows))[0]
    })
  }

  async remove(id: number): Promise<void> {
    await this.db.query('DELETE FROM assets WHERE id = $1', [id])
  }
}

/** PostgreSQL 17 标签仓储适配器 */
export class PgTagsRepository implements TagsRepository {
  constructor(private readonly db: QueryExecutor) {}

  async listSummaries(): Promise<TagSummary[]> {
    const res = await this.db.query<{
      id: string | number
      name: string
      color: string
      notes: string | number
      assets: string | number
    }>(
      `SELECT t.id, t.name, t.color,
         (SELECT COUNT(*)::bigint FROM note_tags WHERE tag_id = t.id) AS notes,
         (SELECT COUNT(*)::bigint FROM asset_tags WHERE tag_id = t.id) AS assets
       FROM tags t
       ORDER BY (
         (SELECT COUNT(*) FROM note_tags WHERE tag_id = t.id) +
         (SELECT COUNT(*) FROM asset_tags WHERE tag_id = t.id)
       ) DESC, t.name ASC`,
    )
    return res.rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      color: r.color,
      notes: Number(r.notes),
      assets: Number(r.assets),
    }))
  }

  async noteCounts(filter: { archived: boolean; scope: 'normal' | 'project_only' | 'all' }): Promise<Record<string, number>> {
    const params: unknown[] = [filter.archived]
    let where = 'n.archived = $1'
    if (filter.scope !== 'all') { params.push(filter.scope); where += ` AND n.scope = $${params.length}` }
    const res = await this.db.query<{ tag_id: string | number; n: string | number }>(
      `SELECT nt.tag_id AS tag_id, COUNT(*)::bigint AS n
       FROM note_tags nt JOIN notes n ON n.id = nt.note_id
       WHERE ${where}
       GROUP BY nt.tag_id`,
      params,
    )
    const out: Record<string, number> = {}
    for (const r of res.rows) out[String(r.tag_id)] = Number(r.n)
    return out
  }

  async existsByName(name: string): Promise<boolean> {
    const res = await this.db.query('SELECT id FROM tags WHERE name = $1', [name])
    return res.rows.length > 0
  }

  async create(name: string, color: string): Promise<TagRecord> {
    const res = await this.db.query<any>(
      'INSERT INTO tags (name, color) VALUES ($1, $2) RETURNING id, name, color',
      [name, color],
    )
    const r = res.rows[0]
    return { id: Number(r.id), name: r.name, color: r.color }
  }

  async update(id: number, patch: UpdateTagCommand): Promise<TagRecord | undefined> {
    const sets: string[] = []
    const params: unknown[] = []
    const push = (val: unknown) => {
      params.push(val)
      return `$${params.length}`
    }
    if (patch.name !== undefined) sets.push(`name = ${push(patch.name)}`)
    if (patch.color !== undefined) sets.push(`color = ${push(patch.color)}`)
    if (!sets.length) return undefined
    const idPh = push(id)
    const res = await this.db.query<any>(
      `UPDATE tags SET ${sets.join(', ')} WHERE id = ${idPh} RETURNING id, name, color`,
      params,
    )
    const r = res.rows[0]
    return r ? { id: Number(r.id), name: r.name, color: r.color } : undefined
  }

  async remove(id: number): Promise<void> {
    await this.db.query('DELETE FROM tags WHERE id = $1', [id])
  }
}

/** PostgreSQL 17 自定义字段仓储适配器 */
export class PgFieldsRepository implements FieldsRepository {
  constructor(private readonly db: QueryExecutor) {}

  async listAll(): Promise<FieldDefView[]> {
    const res = await this.db.query<any>('SELECT * FROM field_defs ORDER BY sort ASC, id ASC')
    return res.rows.map(parseFieldRow)
  }

  async existsByKey(key: string): Promise<boolean> {
    const res = await this.db.query('SELECT id FROM field_defs WHERE key = $1', [key])
    return res.rows.length > 0
  }

  async create(cmd: CreateFieldCommand): Promise<FieldDefView> {
    const maxRes = await this.db.query<{ m: string | number }>(
      'SELECT COALESCE(MAX(sort), 0) AS m FROM field_defs',
    )
    const nextSort = Number(maxRes.rows[0]?.m ?? 0) + 10
    const res = await this.db.query<any>(
      `INSERT INTO field_defs (key, label, type, options, sort)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING *`,
      [cmd.key, cmd.label, cmd.type, JSON.stringify(cmd.options), nextSort],
    )
    return parseFieldRow(res.rows[0])
  }

  async update(id: number, patch: UpdateFieldCommand): Promise<FieldDefView | undefined> {
    const sets: string[] = []
    const params: unknown[] = []
    const push = (val: unknown) => {
      params.push(val)
      return `$${params.length}`
    }
    if (patch.label !== undefined) sets.push(`label = ${push(patch.label)}`)
    if (patch.type !== undefined) sets.push(`type = ${push(patch.type)}`)
    if (patch.options !== undefined) sets.push(`options = ${push(JSON.stringify(patch.options))}::jsonb`)
    if (patch.sort !== undefined) sets.push(`sort = ${push(patch.sort)}`)
    if (!sets.length) return undefined
    const idPh = push(id)
    const res = await this.db.query<any>(
      `UPDATE field_defs SET ${sets.join(', ')} WHERE id = ${idPh} RETURNING *`,
      params,
    )
    return res.rows[0] ? parseFieldRow(res.rows[0]) : undefined
  }

  async remove(id: number): Promise<void> {
    await this.db.query('DELETE FROM field_defs WHERE id = $1', [id])
  }
}

/** PostgreSQL 17 到期统计只读仓储适配器 */
export class PgExpiryStatsRepository implements ExpiryStatsRepository {
  constructor(private readonly db: QueryExecutor) {}

  async listExpiringCandidates(): Promise<ExpiringAssetCandidate[]> {
    const res = await this.db.query<any>(
      `SELECT id, name, kind, status, expires_at AS "expiresAt"
       FROM assets
       WHERE expires_at IS NOT NULL AND expires_at <> '' AND status <> 'retired'
       ORDER BY expires_at, id`,
    )
    return res.rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      kind: String(r.kind),
      status: String(r.status),
      expiresAt: String(r.expiresAt),
    }))
  }
}

/** PG 版资产关联只读查询（与 F2 影响查询及主机卡口径一致） */
export async function readAssetLinksPg(db: QueryExecutor) {
  const res = await db.query<{ id: string | number; name: string; custom: unknown }>(
    'SELECT id, name, custom FROM assets ORDER BY id',
  )
  return res.rows.map((row) => {
    const asset = { id: Number(row.id), name: String(row.name) }
    const custom = toJsonObject(row.custom)
    return {
      ...asset,
      hostId: typeof custom?.hostId === 'string' ? custom.hostId : undefined,
      monitorIds: Array.isArray(custom?.monitorIds)
        ? (custom.monitorIds as unknown[]).map(Number).filter(Number.isSafeInteger)
        : [],
    }
  })
}
