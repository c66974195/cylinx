import { useStore } from '../store'
import { t } from '../i18n'
import type { Locale } from '../i18n'

/** 地球图标 */
function GlobeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.7 2.5 15.3 0 18M12 3c-2.5 2.7-2.5 15.3 0 18" />
    </svg>
  )
}

/**
 * 语言切换：双段分段控件（中文 / EN），选中段高亮。
 * 与 ThemeSwitch 同款交互，状态来自 store.locale，切换即调 setLocale。
 */
export function LanguageSwitch() {
  const locale = useStore((s) => s.locale)
  const setLocale = useStore((s) => s.setLocale)
  const pick = (l: Locale) => () => setLocale(l)

  return (
    <div className="theme-switch lang-switch" role="group" aria-label={t('界面语言')}>
      <button
        type="button"
        className={'theme-seg' + (locale === 'zh-CN' ? ' active' : '')}
        aria-pressed={locale === 'zh-CN'}
        title={t('切换到中文界面')}
        onClick={pick('zh-CN')}
      >
        <GlobeIcon />
        <span>中</span>
      </button>
      <button
        type="button"
        className={'theme-seg' + (locale === 'en' ? ' active' : '')}
        aria-pressed={locale === 'en'}
        title={t('切换到英文界面')}
        onClick={pick('en')}
      >
        <GlobeIcon />
        <span>EN</span>
      </button>
    </div>
  )
}
