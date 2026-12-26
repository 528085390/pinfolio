import { RenewalDesk } from './assets/RenewalDesk'
import { Plus, Package } from 'lucide-react'
import type { FieldDef, Stats, Tag } from '../lib/api'
import { Button, Empty, Spinner } from '../components/ui'
import { AssetDrawer } from '../components/AssetDrawer'
import { useAssets } from './assets/useAssets'
import { AssetStats } from './assets/AssetStats'
import { AssetFilters } from './assets/AssetFilters'
import { AssetTagBar } from './assets/AssetTagBar'
import { AssetCard } from './assets/AssetCard'
import { AssetTable } from './assets/AssetTable'
import { t } from '../lib/i18n'

export function AssetsPage({ tags, fields, stats, refreshMeta, openAssetId, setOpenAssetId }: {
  tags: Tag[]
  fields: FieldDef[]
  stats: Stats | null
  refreshMeta: () => void
  openAssetId: number | 'new' | null
  setOpenAssetId: (v: number | 'new' | null) => void
}) {
  const A = useAssets({ tags, refreshMeta })

  return (
    <div className="page page-wide">
      <AssetStats
        stats={stats}
        status={A.status}
        expiryFilter={A.expiryFilter}
        onSelectStatus={A.setStatus}
        onSelectExpiry={A.setExpiryFilter}
      />

      <RenewalDesk onSaved={A.onSaved} onEdit={setOpenAssetId} />

      <AssetFilters
        kind={A.kind}
        onKind={A.setKind}
        status={A.status}
        onStatus={A.setStatus}
        searchInput={A.searchInput}
        onSearchInput={A.setSearchInput}
        view={A.view}
        onView={A.setView}
        onNew={() => setOpenAssetId('new')}
      />

      <AssetTagBar usedTags={A.usedTags} tag={A.tag} onTag={A.setTag} />

      {A.error ? <div className="alert" style={{ marginTop: 14 }}>{A.error}</div> : null}

      {A.loading && A.assets.length === 0 ? (
        <div className="empty"><Spinner /></div>
      ) : A.assets.length === 0 ? (
        <Empty
          icon={<Package size={22} />}
          title={A.filtered ? t('没有匹配的资产') : t('还没有登记资产')}
          text={A.filtered ? t('换个筛选条件试试。') : t('设备、服务器、域名、订阅账号——都记在这里。字段可以自己加。')}
          action={A.filtered ? (
            <Button variant="ghost" size="sm" onClick={A.clearFilters}>{t('清空筛选')}</Button>
          ) : (
            <Button variant="primary" size="sm" onClick={() => setOpenAssetId('new')}><Plus size={14} /> {t('登记第一件')}</Button>
          )}
        />
      ) : A.view === 'grid' ? (
        <div className="asset-grid is-compact" style={{ marginTop: 14 }}>
          {A.assets.map((a) => <AssetCard key={a.id} asset={a} fields={fields} onClick={() => setOpenAssetId(a.id)} />)}
        </div>
      ) : (
        <AssetTable assets={A.assets} onOpen={setOpenAssetId} />
      )}

      {A.hasMore ? (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 18 }}>
          <Button variant="ghost" size="sm" onClick={A.loadMore} disabled={A.loadingMore}>
            {A.loadingMore ? <Spinner /> : null}
            {t('加载更多（已显示 {shown} / 共 {total}）', { shown: A.assets.length, total: A.total })}
          </Button>
        </div>
      ) : null}

      <AssetDrawer
        open={openAssetId !== null}
        assetId={openAssetId}
        fields={fields}
        tags={tags}
        onClose={() => setOpenAssetId(null)}
        onSaved={A.onSaved}
      />
    </div>
  )
}
