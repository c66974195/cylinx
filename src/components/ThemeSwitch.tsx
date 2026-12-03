import { useStore } from '../store'
import { t } from '../i18n'
import type { ThemeMode } from '../types'

/** 太阳图标（亮色段） */
function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4" />
    </svg>
  )
}

/** 月亮图标（暗色段） */
function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </svg>
  )
}

/**
 * 主题切换：双段分段控件（亮色 / 暗色），选中段高亮。
 * - 状态来自 store.theme，切换即调 setTheme（写 data-theme + 持久化）。
 * - -webkit-app-region:no-drag 由样式保证，避免无边框窗口下无法点击。
 */
export function ThemeSwitch() {
  const theme = useStore((s) => s.theme)
  const setTheme = useStore((s) => s.setTheme)
  const pick = (t: ThemeMode) => () => setTheme(t)

  return (
    <div className="theme-switch" role="group" aria-label={t('界面主题')}>
      <button
        type="button"
        className={'theme-seg' + (theme === 'light' ? ' active' : '')}
        aria-pressed={theme === 'light'}
        title={t('切换到亮色主题')}
        onClick={pick('light')}
      >
        <SunIcon />
        <span>{t('亮色')}</span>
      </button>
      <button
        type="button"
        className={'theme-seg' + (theme === 'dark' ? ' active' : '')}
        aria-pressed={theme === 'dark'}
        title={t('切换到暗色主题')}
        onClick={pick('dark')}
      >
        <MoonIcon />
        <span>{t('暗色')}</span>
      </button>
    </div>
  )
}
