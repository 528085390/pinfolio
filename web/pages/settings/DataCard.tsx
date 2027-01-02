import { Database, Download, Sparkles } from 'lucide-react'
import { resolveReportedStorage } from '../../../shared/system'
import { Button, Spinner } from '../../components/ui'
import { t } from '../../lib/i18n'
import type { SystemStatus } from '../../lib/api'
import { getDataExportCopy } from './data-export'
import type { SettingsState } from './useSettings'

export function DataCard({
  s,
  empty,
  systemStatus,
  systemLoading,
}: {
  s: SettingsState
  empty: boolean
  systemStatus: SystemStatus | null
  systemLoading: boolean
}) {
  const pending = systemLoading && !systemStatus
  const copy = getDataExportCopy(resolveReportedStorage(systemStatus))
  const engineLabel = pending
    ? '…'
    : copy.engine === 'unknown'
      ? t('未知')
      : copy.engine

  return (
    <div className="card sec-card set-card" data-testid="settings-data-card">
      <div className="set-card-head">
        <div className="section-title" style={{ margin: 0 }}>
          <Database size={14} /> {t('数据')}
        </div>
        <span className="set-count-pill mono" data-testid="data-card-engine">
          {engineLabel}
        </span>
      </div>
      {pending ? (
        <p className="sec-hint">{t('正在确认当前数据库存储方式…')}</p>
      ) : (
        <>
          <p className="sec-hint" style={{ marginBottom: 6 }}>{copy.summary}</p>
          <p className="sec-hint">{copy.backupHint}</p>
        </>
      )}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Button size="sm" variant="primary" onClick={s.exportData} disabled={s.busy === 'export'}>
          {s.busy === 'export' ? <Spinner /> : <Download size={14} />} {t('导出 JSON')}
        </Button>
        {empty ? (
          <Button size="sm" variant="ghost" onClick={s.seed} disabled={s.busy === 'seed'}>
            {s.busy === 'seed' ? <Spinner /> : <Sparkles size={14} />} {t('写入示例数据')}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
