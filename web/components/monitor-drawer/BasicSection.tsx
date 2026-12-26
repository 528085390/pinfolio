import type { Dispatch, SetStateAction } from 'react'
import { Field } from '../ui'
import { TYPE_LABEL, type MonitorFull, assetHref } from './display'
import { OUTBOUND_PINS, pinHintText, type MonitorForm, type OutboundPin } from './form'
import { useOutbound } from '../../pages/settings/useOutbound'
import { t } from '../../lib/i18n'

// 三选一的按钮文案（R3：这三条键在 shared/i18n/en/settings.ts 里早就有，别再写一份）
const PIN_LABEL: Record<OutboundPin, () => string> = {
  follow: () => t('跟随全局'),
  direct: () => t('钉：直连'),
  proxy: () => t('钉：代理'),
}

/** 基本信息：名字、介绍、检查频率（含常用档位）、出站模式，以及只读的类型 / 目标 / 分组 / 策略。 */
export function BasicSection({ form, setForm, m, linkedAssets, onOpenAsset }: {
  form: MonitorForm
  setForm: Dispatch<SetStateAction<MonitorForm>>
  m: MonitorFull
  linkedAssets?: Array<{ id: number; name: string }>
  onOpenAsset?: (id: number) => void
}) {
  // 当前全局模式只用于那行说明文字（「跟随全局（当前：经代理 socks5h …）」）。
  // 复用设置页那个 hook 的 GET；读不到时 pinHintText(null) 降级成「跟随全局」不带括号，
  // **绝不因此阻塞抽屉** —— 改名、改频率跟出站设置没有依赖关系。
  const outbound = useOutbound()

  return (
    <>
      <div className="section-title" style={{ marginTop: 22 }}>{t('基本信息')}</div>
      <div className="form-grid">
        <Field label={t('名称')} span hint={t('观测项名称须唯一')}>
          <input
            className="input"
            name="name"
            value={form.name}
            maxLength={120}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </Field>
        <Field label={t('介绍')} span hint={t('给这个观测项写一句人话，卡片上悬停可见')}>
          <textarea
            className="textarea"
            name="description"
            rows={2}
            maxLength={500}
            value={form.description}
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
        </Field>
        <Field label={m.type === 'push' ? t('预期上报周期（秒）') : t('检查频率（秒）')} hint={m.policy ? t('受下面的策略影响，真实频率可能不同') : t('20–86400 秒')}>
          <div className="monitor-drawer-inline">
            <input
              className="input"
              name="interval"
              type="number"
              min={20}
              max={86400}
              step={10}
              value={form.interval}
              onChange={(e) => {
                const interval = Number(e.target.value)
                setForm({ ...form, interval, timeout: m.type === 'push' && interval >= 20 ? Math.min(form.timeout, interval - 1) : form.timeout })
              }}
            />
            <div className="monitor-drawer-chips">
              {[30, 60, 300, 600, 1800].map((s) => (
                <button
                  key={s}
                  type="button"
                  className={'monitor-chip-btn' + (form.interval === s ? ' on' : '')}
                  onClick={() => setForm({ ...form, interval: s })}
                >
                  {s < 60 ? t('{n} 秒', { n: s }) : t('{n} 分', { n: s / 60 })}
                </button>
              ))}
            </div>
          </div>
        </Field>
        {/* 说明灰字跟着选中项走（task-12 C31）：钉死时不讲「跟随全局（当前：…）」，否则读起来像在描述选中项 */}
        {m.type !== 'push' && <Field
          label={t('出站模式')}
          span
          hint={form.outboundMode === 'follow' ? pinHintText(outbound.cfg) : t('这一项已钉死，不吃上面的全局设置')}
        >
          <div className="monitor-drawer-chips">
            {OUTBOUND_PINS.map((pin) => (
              <button
                key={pin}
                type="button"
                className={'monitor-chip-btn' + (form.outboundMode === pin ? ' on' : '')}
                onClick={() => setForm({ ...form, outboundMode: pin })}
              >
                {PIN_LABEL[pin]()}
              </button>
            ))}
          </div>
        </Field>}
        <Field label={t('类型 / 目标')}>
          <div className="monitor-drawer-readonly">
            <span className="monitor-chip">{TYPE_LABEL[m.type] || m.type}</span>
            <span className="monitor-drawer-target" title={m.target}>{m.target}</span>
          </div>
        </Field>
        {m.group ? (
          <Field label={t('分组')} span>
            <div className="monitor-drawer-readonly"><span className="monitor-drawer-target">{m.group}</span></div>
          </Field>
        ) : null}
        {linkedAssets && linkedAssets.length > 0 ? (
          <Field label={t('关联资产')} span>
            <div className="monitor-drawer-readonly" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {linkedAssets.map((a) => (
                <a
                  key={a.id}
                  className="monitor-asset-badge"
                  href={assetHref(a.id)}
                  onClick={(e) => {
                    if (onOpenAsset) {
                      e.preventDefault()
                      onOpenAsset(a.id)
                    }
                  }}
                  title={t('查看关联资产')}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 12,
                    padding: '2px 8px',
                    borderRadius: 4,
                    background: 'var(--surface-2, rgba(255,255,255,0.06))',
                    color: 'var(--accent, #6366f1)',
                    textDecoration: 'none',
                    cursor: 'pointer',
                  }}
                >
                  <span>🔗</span>
                  <span>{t('关联资产')}: {a.name}</span>
                </a>
              ))}
            </div>
          </Field>
        ) : null}
        {m.policy ? (
          <Field label={t('观测策略 · {name}', { name: m.policy.name })} span>
            <div className="monitor-drawer-policy">{m.policy.summary}</div>
          </Field>
        ) : null}
      </div>
    </>
  )
}
