import { Activity, Bell, Database, Globe, Network, Palette, ShieldCheck, SlidersHorizontal, Workflow } from 'lucide-react'
import type { FieldDef, Stats, Tag } from '../lib/api'
import type { RefractPref, StylePref, ThemePref } from '../lib/theme-prefs'
import { t } from '../lib/i18n'
import { AppearanceCard } from './settings/AppearanceCard'
import { AutomationCard } from './settings/AutomationCard'
import { DataCard } from './settings/DataCard'
import { NotificationsCard } from './settings/NotificationsCard'
import { OutboundCard } from './settings/OutboundCard'
import { AgentCard } from './settings/AgentCard'
import { SecurityCard } from './settings/SecurityCard'
import { SystemStatusCard, useSystemStatus } from './settings/SystemStatusCard'
import { TunnelCard } from './settings/TunnelCard'
import { FieldsCard } from './settings/FieldsCard'
import { TagsCard } from './settings/TagsCard'
import { useSettings } from './settings/useSettings'

// 组合层：保持纯表单页 860px 克制宽度，顶部锚点条直达各配置分组，状态与动作都在 useSettings 里。
export function SettingsPage({ tags, fields, stats, refreshMeta, theme, setTheme, style, setStyle, refract, setRefract, wallpaper, setWallpaper }: {
  tags: Tag[]
  fields: FieldDef[]
  stats: Stats | null
  refreshMeta: () => void
  theme: ThemePref
  setTheme: (t: ThemePref) => void
  style: StylePref
  setStyle: (v: StylePref) => void
  refract: RefractPref
  setRefract: (v: RefractPref) => void
  /** 壁纸地址（空串 = 关） */
  wallpaper: string
  setWallpaper: (v: string) => void
}) {
  const s = useSettings({ refreshMeta })
  const systemState = useSystemStatus()
  const empty = !stats || (stats.notes === 0 && stats.assets === 0)

  return (
    <div className="page page-settings" style={{ maxWidth: 860 }}>
      <nav className="set-nav" aria-label={t('设置分组导航')}>
        <a className="set-nav-link" href="#sec-appearance"><Palette size={13} /> {t('外观主题')}</a>
        <a className="set-nav-link" href="#sec-schema"><SlidersHorizontal size={13} /> {t('字段与标签')}</a>
        <a className="set-nav-link" href="#sec-data"><Database size={13} /> {t('数据导出')}</a>
        <a className="set-nav-link is-sensitive" href="#sec-security"><ShieldCheck size={13} /> {t('安全与令牌')}</a>
        <a className="set-nav-link is-sensitive" href="#sec-notifications"><Bell size={13} /> {t('通知渠道')}</a>
        <a className="set-nav-link" href="#sec-automation"><Workflow size={13} /> {t('自动化规则')}</a>
        <a className="set-nav-link is-sensitive" href="#sec-outbound"><Network size={13} /> {t('出站代理')}</a>
        <a className="set-nav-link" href="#sec-tunnel"><Globe size={13} /> {t('公网访问')}</a>
        <a className="set-nav-link" href="#sec-system"><Activity size={13} /> {t('系统运行状态')}</a>
      </nav>

      {s.msg ? <div className="alert set-alert">{s.msg}</div> : null}

      <section id="sec-appearance" className="set-anchor">
        <AppearanceCard
          theme={theme}
          setTheme={setTheme}
          style={style}
          setStyle={setStyle}
          refract={refract}
          setRefract={setRefract}
          wallpaper={wallpaper}
          setWallpaper={setWallpaper}
        />
      </section>

      <section id="sec-schema" className="set-anchor set-stack">
        <FieldsCard s={s} fields={fields} />
        <TagsCard s={s} tags={tags} />
      </section>

      <section id="sec-data" className="set-anchor">
        <DataCard
          s={s}
          empty={empty}
          systemStatus={systemState.status}
          systemLoading={systemState.loading}
        />
      </section>

      <section id="sec-security" className="set-anchor set-stack">
        <SecurityCard />
        <AgentCard />
      </section>

      <section id="sec-notifications" className="set-anchor">
        <NotificationsCard />
      </section>

      <section id="sec-automation" className="set-anchor">
        <AutomationCard />
      </section>

      <section id="sec-outbound" className="set-anchor">
        <OutboundCard />
      </section>

      <section id="sec-tunnel" className="set-anchor">
        <TunnelCard />
      </section>

      <section id="sec-system" className="set-anchor">
        <SystemStatusCard state={systemState} />
      </section>
    </div>
  )
}
