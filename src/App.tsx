import { useEffect, useRef, useState } from 'react'
import { useStore } from './store'
import { api } from './api'
import { Sidebar } from './components/Sidebar'
import { ResultTabs } from './components/ResultTabs'
import { AiPanel } from './components/AiPanel'
import { ConnectionModal } from './components/ConnectionModal'
import { ModelModal } from './components/ModelModal'
import { Splitter } from './components/Splitter'
import { ThemeSwitch } from './components/ThemeSwitch'
import { LanguageSwitch } from './components/LanguageSwitch'
import { t } from './i18n'
import { PaneDock } from './components/PaneDock'
import { WorkspaceTabs } from './components/WorkspaceTabs'

/** 侧栏宽度持久化；AI 面板与数据区的排列/尺寸由 PaneDock 自行持久化 */
const LAYOUT_KEY = 'cylinx:layout'
const DEFAULT_LAYOUT = { sidebar: 252 }
const MIN = { sidebar: 180 }

/**
 * 品牌图标必须用【相对路径】，不能写成 "/app-icon.png"。
 * 打包后页面以 file://...app.asar/dist/index.html 加载，根相对 URL 会指向磁盘
 * 根目录而显示破图（开发时走 http 恰好正常）；与 index.html 里 ./assets/... 一致。
 */
const BRAND_ICON = './app-icon.png'
// public 资源万一缺失时，回退到构建期必然生成的 dist/icons/icon.png
const BRAND_ICON_FALLBACK = './icons/icon.png'

/** Windows 使用无边框窗口，需自己提供最小化 / 最大化 / 关闭按钮（经 IPC 控制） */
function WindowControls() {
  return (
    <div className="win-controls">
      <button className="win-btn" type="button" title={t('最小化')} aria-label={t('最小化')}
        onClick={() => window.api.win.minimize()}>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M1.5 6h9" />
        </svg>
      </button>
      <button className="win-btn" type="button" title={t('最大化 / 还原')} aria-label={t('最大化或还原')}
        onClick={() => window.api.win.toggleMaximize()}>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
        </svg>
      </button>
      <button className="win-btn win-btn-close" type="button" title={t('关闭')} aria-label={t('关闭')}
        onClick={() => window.api.win.close()}>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
        </svg>
      </button>
    </div>
  )
}

function loadLayout() {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    if (!raw) return { ...DEFAULT_LAYOUT }
    const p = JSON.parse(raw)
    return {
      sidebar: Math.max(MIN.sidebar, Number(p.sidebar) || DEFAULT_LAYOUT.sidebar)
    }
  } catch {
    return { ...DEFAULT_LAYOUT }
  }
}

export default function App() {
  const loadConnections = useStore((s) => s.loadConnections)
  const loadModels = useStore((s) => s.loadModels)
  const autoImportChannels = useStore((s) => s.autoImportChannels)
  const theme = useStore((s) => s.theme)
  const locale = useStore((s) => s.locale)
  const aiInputRef = useRef<HTMLTextAreaElement>(null)
  // preload 注入平台标识；macOS 由系统标题栏提供红黄绿按钮，不渲染自定义按钮
  const isWindows = window.api?.app?.platform === 'win32'

  // 三栏宽度由 state 驱动；拖动中即时更新，松手时持久化
  const [layout, setLayout] = useState(loadLayout)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    loadConnections()
    loadModels()
    // 启动时自动导入：免费模型 + 全部 WorkBuddy 账号（失败静默，不阻塞界面）
    autoImportChannels()
      .then(() => loadModels())
      .catch(() => {})
  }, [])

  // 首次挂载即应用持久化的主题（store 初始化只读取值，不在模块加载期碰 document）
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  // 首次挂载即应用持久化的界面语言
  useEffect(() => {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
    // 同步主进程：IPC 错误文案语言跟随界面
    void api.app.setLocale(locale)
  }, [locale])

  // 结果区最小宽度约束：窗口很窄时避免被挤没
  // 接收 Splitter 松手时的最终尺寸，避免读到 React 批处理中的旧 layout 闭包
  const commit = (sidebar?: number) => {
    setDragging(false)
    const next = typeof sidebar === 'number' ? { ...layout, sidebar } : layout
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(next))
  }

  const start = () => setDragging(true)

  return (
    <div className="app">
      <header className="header">
        {isWindows ? (
          /* Windows：品牌靠左；右上角依次为主题切换 + 窗口控制按钮。
             两者同处 header-right 容器并用 gap 分隔，确保切换控件不被
             关闭/最大化/最小化按钮覆盖，三个窗口按钮也都能正常点击。 */
          <>
            <div className={isWindows ? 'brand brand-left' : 'brand brand-right'}>
              <img
                className="brand-img"
                src={BRAND_ICON}
                alt="Cylinx"
                draggable={false}
                onError={(e) => {
                  const img = e.currentTarget
                  if (img.dataset.fallback) return
                  img.dataset.fallback = '1'
                  img.src = BRAND_ICON_FALLBACK
                }}
              />
              <span className="brand-name">Cylinx</span>
            </div>
            <div className="header-right">
              <ThemeSwitch />
              <LanguageSwitch />
              <WindowControls />
            </div>
          </>
        ) : (
          <div className="header-right">
            <ThemeSwitch />
            <LanguageSwitch />
            <div className="brand brand-right">
              <span className="brand-name">Cylinx</span>
              <img
                className="brand-img"
                src={BRAND_ICON}
                alt="Cylinx"
                draggable={false}
                onError={(e) => {
                  const img = e.currentTarget
                  if (img.dataset.fallback) return
                  img.dataset.fallback = '1'
                  img.src = BRAND_ICON_FALLBACK
                }}
              />
            </div>
          </div>
        )}
      </header>

      <div className={'body' + (dragging ? ' resizing' : '')}>
        {/* 左：连接/表结构 */}
        <div className="pane pane-sidebar" style={{ width: layout.sidebar }}>
          <Sidebar />
        </div>

        <Splitter
          axis="x"
          size={layout.sidebar}
          min={MIN.sidebar}
          max={600}
          onResize={(v) => setLayout((l) => ({ ...l, sidebar: v }))}
          onCommit={commit}
        />

        {/* 右：连接后标签化；每个标签内含 AI 聊天 + 数据展示区（可拖拽重排） */}
        <WorkspaceTabs>
          <PaneDock
            ai={<AiPanel inputRef={aiInputRef} />}
            main={<ResultTabs />}
          />
        </WorkspaceTabs>
      </div>

      <ConnectionModal />
      <ModelModal />
    </div>
  )
}
