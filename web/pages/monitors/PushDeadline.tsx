import type { Monitor } from '../../lib/api'
import { fullTime } from '../../lib/format'
import { t } from '../../lib/i18n'

export function PushDeadline({ m }: { m: Monitor }) {
  if (m.type !== 'push') return null
  const watch = m.pushWatch
  const at = watch?.nextDeadlineAt
  return (
    <div className="push-deadline" data-state={watch?.enabled ? watch.state : 'off'}>
      {!watch?.enabled ? t('断报提醒已关闭') : !m.active ? t('已暂停计时') : <>
        <strong>{watch.state === 'ok' ? t('上报正常') : watch.state === 'missing' ? t('已断报') : t('待首报')}</strong>
        {at && <time dateTime={at}>{t('截止 {time}', {
          time: fullTime(at) + ':' + String(new Date(at).getSeconds()).padStart(2, '0'),
        })}</time>}
      </>}
    </div>
  )
}
