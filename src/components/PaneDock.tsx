import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Splitter } from './Splitter'
import { t } from '../i18n'

/** AI 面板相对数据区的位置 */
export type DockPos = 'left' | 'right' | 'top' | 'bottom'

interface DockLayout {
  pos: DockPos
  /** 水平排列时 AI 面板宽度 */
  width: number
  /** 垂直排列时 AI 面板高度 */
  height: number
}

const STORAGE_KEY = 'cylinx:pane-dock'
const DEFAULT_LAYOUT: DockLayout = { pos: 'right', width: 460, height: 360 }
const MIN_SIZE = 280
const MAX_W = 1000
const MAX_H = 900

function loadLayout(): DockLayout {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_LAYOUT }
    const p = JSON.parse(raw)
    const pos = ['left', 'right', 'top', 'bottom'].includes(p.pos) ? (p.pos as DockPos) : DEFAULT_LAYOUT.pos
    return {
      pos,
      width: Math.min(MAX_W, Math.max(MIN_SIZE, Number(p.width) || DEFAULT_LAYOUT.width)),
      height: Math.min(MAX_H, Math.max(MIN_SIZE, Number(p.height) || DEFAULT_LAYOUT.height))
    }
  } catch {
    return { ...DEFAULT_LAYOUT }
  }
}

/** 把目标点映射到四个停靠区（对角线四等分）：离哪条边最近就停靠到哪侧 */
export function dockZone(
  rect: { left: number; top: number; width: number; height: number },
  x: number,
  y: number
): DockPos {
  const rx = rect.width > 0 ? (x - rect.left) / rect.width - 0.5 : 0
  const ry = rect.height > 0 ? (y - rect.top) / rect.height - 0.5 : 0
  if (Math.abs(rx) >= Math.abs(ry)) return rx < 0 ? 'left' : 'right'
  return ry < 0 ? 'top' : 'bottom'
}

/** 拖动数据区面板时，目标区需要取反（数据区去左侧 = AI 在右侧） */
export function oppositeDock(pos: DockPos): DockPos {
  switch (pos) {
    case 'left': return 'right'
    case 'right': return 'left'
    case 'top': return 'bottom'
    case 'bottom': return 'top'
  }
}

interface DragState {
  panel: 'ai' | 'main'
  startX: number
  startY: number
}

interface PaneDockProps {
  /** AI 面板内容 */
  ai: ReactNode
  /** 数据展示区内容 */
  main: ReactNode
}

/**
 * 可拖拽停靠的双面板布局：AI 面板与数据展示区可交换左右/上下位置。
 * 左侧连接栏由 App 单独渲染，不在此组件内。
 * 面板顶部的拖拽条按住后移动即可看到四个停靠区，松手完成重排；尺寸由分隔条调整并持久化。
 */
export function PaneDock({ ai, main }: PaneDockProps) {
  const [layout, setLayout] = useState<DockLayout>(loadLayout)
  const [dragActive, setDragActive] = useState(false)
  const [zone, setZone] = useState<DockPos | null>(null)
  const [cursor, setCursor] = useState({ x: 0, y: 0 })
  const containerRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const zoneRef = useRef<DockPos | null>(null)

  const horizontal = layout.pos === 'left' || layout.pos === 'right'
  const aiFirst = layout.pos === 'left' || layout.pos === 'top'
  const currentSize = horizontal ? layout.width : layout.height

  const persist = (next: DockLayout) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* 忽略存储失败 */
    }
  }

  const applyPos = (pos: DockPos) => {
    setLayout((l) => {
      const next = { ...l, pos }
      persist(next)
      return next
    })
  }

  const startDrag = (panel: 'ai' | 'main', e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault()
    const point = 'touches' in e ? e.touches[0] : e
    const st: DragState = { panel, startX: point.clientX, startY: point.clientY }
    dragRef.current = st
    // 先监听一次，移动超过阈值才真正进入拖拽，避免点击拖拽条误触发
    const armMove = (ev: MouseEvent | TouchEvent) => {
      const p = 'touches' in ev ? ev.touches[0] : ev
      if (Math.hypot(p.clientX - st.startX, p.clientY - st.startY) > 4) {
        setDragActive(true)
        document.body.style.userSelect = 'none'
        document.body.style.cursor = 'grabbing'
        cleanupArm()
      }
    }
    const armUp = () => cleanupArm()
    const cleanupArm = () => {
      document.removeEventListener('mousemove', armMove)
      document.removeEventListener('mouseup', armUp)
      document.removeEventListener('touchmove', armMove)
      document.removeEventListener('touchend', armUp)
    }
    document.addEventListener('mousemove', armMove)
    document.addEventListener('mouseup', armUp)
    document.addEventListener('touchmove', armMove, { passive: true })
    document.addEventListener('touchend', armUp)
  }

  // 真正拖拽中：实时计算停靠区高亮，松手应用新布局
  useEffect(() => {
    if (!dragActive) return
    const move = (ev: MouseEvent | TouchEvent) => {
      const p = 'touches' in ev ? ev.touches[0] : ev
      setCursor({ x: p.clientX, y: p.clientY })
      const el = containerRef.current
      if (!el) return
      const z = dockZone(el.getBoundingClientRect(), p.clientX, p.clientY)
      zoneRef.current = z
      setZone(z)
    }
    const up = () => {
      const st = dragRef.current
      if (st && zoneRef.current) {
        applyPos(st.panel === 'ai' ? zoneRef.current : oppositeDock(zoneRef.current))
      }
      dragRef.current = null
      zoneRef.current = null
      setZone(null)
      setDragActive(false)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    document.addEventListener('touchmove', move, { passive: true })
    document.addEventListener('touchend', up)
    return () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.removeEventListener('touchmove', move)
      document.removeEventListener('touchend', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }, [dragActive])

  const commitSize = (v: number) => {
    setLayout((l) => {
      const next = horizontal ? { ...l, width: v } : { ...l, height: v }
      persist(next)
      return next
    })
  }

  const dragBar = (panel: 'ai' | 'main', label: string) => (
    <div
      className={'dock-dragbar' + (dragActive && dragRef.current?.panel === panel ? ' dragging' : '')}
      onMouseDown={(e) => startDrag(panel, e)}
      onTouchStart={(e) => startDrag(panel, e)}
      title={t('按住拖动，可把面板停靠到左 / 右 / 上 / 下')}
      role="button"
      aria-label={t('拖动{label}面板调整位置', { label })}
    >
      <span className="dock-grip" aria-hidden="true">⠿</span>
      <span className="dock-dragbar-label">{label}</span>
      <span className="dock-dragbar-hint">{t('拖动调整位置')}</span>
    </div>
  )

  const aiPane = (
    <section className="dock-pane dock-ai" style={horizontal ? { width: currentSize, flex: '0 0 auto' } : { height: currentSize, flex: '0 0 auto' }}>
      {dragBar('ai', t('AI 助手'))}
      <div className="dock-pane-body">{ai}</div>
    </section>
  )
  const mainPane = (
    <main className="dock-pane dock-main">
      {dragBar('main', t('数据展示'))}
      <div className="dock-pane-body">{main}</div>
    </main>
  )
  const splitter = (
    <Splitter
      axis={horizontal ? 'x' : 'y'}
      size={currentSize}
      min={MIN_SIZE}
      max={horizontal ? MAX_W : MAX_H}
      growOn={aiFirst ? 'forward' : 'backward'}
      onResize={commitSize}
      onCommit={(v) => {
        setLayout((l) => {
          const next = horizontal ? { ...l, width: v } : { ...l, height: v }
          persist(next)
          return next
        })
      }}
    />
  )

  const ZONES: DockPos[] = ['left', 'right', 'top', 'bottom']
  const zoneLabel: Record<DockPos, string> = { left: t('停靠到左侧'), right: t('停靠到右侧'), top: t('停靠到上方'), bottom: t('停靠到下方') }

  return (
    <div className={'pane-dock ' + (horizontal ? 'dock-horizontal' : 'dock-vertical')} ref={containerRef}>
      {aiFirst ? <>{aiPane}{splitter}{mainPane}</> : <>{mainPane}{splitter}{aiPane}</>}
      {dragActive && (
        <div className="dock-overlay">
          {ZONES.map((z) => (
            <div key={z} className={`dock-zone dock-zone-${z}${zone === z ? ' active' : ''}`}>
              <span className="dock-zone-tag">{zoneLabel[z]}</span>
            </div>
          ))}
          <div className="dock-overlay-tip" style={{ left: cursor.x, top: cursor.y }}>{t('松手放置')}</div>
        </div>
      )}
    </div>
  )
}
