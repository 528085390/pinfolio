import type { ReactElement } from 'react'
import { Monitor, Moon, Palette, Sun } from 'lucide-react'
import { getLocale, setLocale, t, type Locale } from '../../lib/i18n'
import { DEFAULT_WALLPAPER } from '../../lib/theme-prefs'
import type { RefractPref, StylePref, ThemePref } from '../../lib/theme-prefs'

// label 用 getter：常量里存中文原文，渲染时才过 t()——放模块常量里翻译会被 import 时机冻住。
const THEMES: { v: ThemePref; get label(): string; icon: ReactElement }[] = [
  { v: 'light', get label() { return t('浅色') }, icon: <Sun size={14} /> },
  { v: 'dark', get label() { return t('深色') }, icon: <Moon size={14} /> },
  { v: 'system', get label() { return t('跟随系统') }, icon: <Monitor size={14} /> },
]

const STYLES: { v: StylePref; get label(): string }[] = [
  { v: 'paper', get label() { return t('暖纸') } },
  { v: 'glass', get label() { return t('玻璃') } },
]

const REFRACTS: { v: RefractPref; get label(): string }[] = [
  { v: 'off', get label() { return t('标准') } },
  { v: 'on', get label() { return t('折射') } },
]

const LOCALES: { v: Locale; label: string }[] = [
  { v: 'zh', get label() { return t('中文') } },
  { v: 'en', get label() { return t('English') } },
]

// 真折射只有 Chromium 能画（backdrop-filter: url(#filter) 在 WebKit / Gecko 是静默不绘制，
// 会退化成「没模糊的透明块」），所以开关只在 Chromium 上出现——与 glass.css 的
// @supports (-webkit-app-region: none) 用同一个判据
function canRefract(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('-webkit-app-region', 'none')
}

export function AppearanceCard({ theme, setTheme, style, setStyle, refract, setRefract, wallpaper, setWallpaper }: {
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
  const locale = getLocale()
  return (
    <div className="card sec-card set-card">
      <div className="section-title" style={{ marginTop: 0 }}>
        <Palette size={14} /> {t('外观')}
      </div>
      <p className="sec-hint">
        {t('实时切换暖纸 / 玻璃材质、浅深色调与界面语言，偏好自动保存在当前浏览器。')}
      </p>

      <div className="set-pref-list">
        <div className="row set-pref-row">
          <span className="set-pref-label">{t('风格')}</span>
          <div className="set-pref-opts">
            {STYLES.map((o) => (
              <button
                key={o.v}
                type="button"
                className={'chip set-style-chip' + (style === o.v ? ' active' : '')}
                onClick={() => setStyle(o.v)}
              >
                <span className={'set-swatch is-' + o.v} aria-hidden="true" />
                {o.label}
              </button>
            ))}
          </div>
        </div>

        {/* 壁纸：玻璃必须「背后有东西」才看得出来 */}
        {style === 'glass' ? (
          <div className="set-pref-sub">
            <div className="row set-pref-row">
              <span className="set-pref-label">{t('背景')}</span>
              <div className="set-pref-opts set-pref-grow">
                <button type="button" className={'chip' + (!wallpaper ? ' active' : '')} onClick={() => setWallpaper('')}>
                  {t('无')}
                </button>
                <button
                  type="button"
                  className={'chip' + (wallpaper ? ' active' : '')}
                  onClick={() => { if (!wallpaper) setWallpaper(DEFAULT_WALLPAPER) }}
                >
                  {t('图片')}
                </button>
                <input
                  className="input input-sm set-wallpaper-input"
                  value={wallpaper}
                  spellCheck={false}
                  aria-label={t('壁纸地址')}
                  placeholder={DEFAULT_WALLPAPER}
                  onChange={(e) => setWallpaper(e.target.value)}
                />
              </div>
            </div>
            <div className="field-hint set-pref-hint">
              {t('壁纸只在玻璃风格下生效：图片放在 web/public/wallpapers/，或填完整链接；相对路径按当前地址解析')}
            </div>
          </div>
        ) : null}

        {/* 折射只是玻璃的次级开关：暖纸下没有玻璃层可折射，非 Chromium 上也画不出来 */}
        {style === 'glass' && canRefract() ? (
          <div className="set-pref-sub">
            <div className="row set-pref-row">
              <span className="set-pref-label">{t('折射')}</span>
              <div className="set-pref-opts">
                {REFRACTS.map((o) => (
                  <button type="button" key={o.v} className={'chip' + (refract === o.v ? ' active' : '')} onClick={() => setRefract(o.v)}>
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            {refract === 'on' ? (
              <div className="field-hint set-pref-hint">
                {t('实验特性：Chromium 尚未修好 backdrop-filter 的位移贴图，翻开会有约 12px 整体错位')}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="row set-pref-row">
          <span className="set-pref-label">{t('主题')}</span>
          <div className="set-pref-opts">
            {THEMES.map((o) => (
              <button type="button" key={o.v} className={'chip' + (theme === o.v ? ' active' : '')} onClick={() => setTheme(o.v)}>
                {o.icon} {o.label}
              </button>
            ))}
          </div>
        </div>

        {/* 语言行保持为卡片内最后一个 .row（e2e-i18n.mjs 依赖 .card .row:last） */}
        <div className="row set-pref-row">
          <span className="set-pref-label">{t('语言')}</span>
          {LOCALES.map((o) => (
            <button type="button" key={o.v} className={'chip' + (locale === o.v ? ' active' : '')} onClick={() => setLocale(o.v)}>
              {o.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
