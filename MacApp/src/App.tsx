import { useEffect, useRef, useState } from 'react'
import { useStore } from './store'
import { Sidebar } from './components/Sidebar'
import { AiPanel } from './components/AiPanel'
import { ConnectionModal } from './components/ConnectionModal'
import { ModelModal } from './components/ModelModal'
import { Splitter } from './components/Splitter'
import { ThemeSwitch } from './components/ThemeSwitch'
import { PaneDock } from './components/PaneDock'
import { WorkspaceTabs } from './components/WorkspaceTabs'
import { ResultTabs } from './components/ResultTabs'

/** 侧栏宽度持久化；AI 面板与数据区的排列/尺寸由 PaneDock 自行持久化 */
const LAYOUT_KEY = 'cylinx:layout'
const DEFAULT_LAYOUT = { sidebar: 252 }
const MIN = { sidebar: 180 }

/**
 * 品牌图标必须用【相对路径】，不能写成 "/app-icon.png"。
 * 开发时页面由 http://localhost:5173 提供，绝对路径恰好能用；但打包后
 * win.loadFile('.../app.asar/dist/index.html') 以 file:// 加载，"/app-icon.png"
 * 会被解析成磁盘根目录下的 file:///app-icon.png，导致右上角显示破图占位符。
 * 与构建产物 index.html 中 ./assets/... 的相对路径策略保持一致。
 */
const BRAND_ICON = './app-icon.png'
// public 资源万一缺失时，回退到构建期必然生成的 dist/icons/icon.png
const BRAND_ICON_FALLBACK = './icons/icon.png'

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
  const aiInputRef = useRef<HTMLTextAreaElement>(null)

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
        {/* 右上角：主题切换 + 品牌区（同一容器内，避免 space-between 把它们分到两端） */}
        <div className="header-right">
          <ThemeSwitch />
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
