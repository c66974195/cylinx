import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../util'

interface Props {
  field: string
  x: number
  y: number
  onClose: () => void
}

/**
 * 字段列表的右键上下文菜单（固定定位，点空白关闭）。
 * 目前提供「复制字段名」。
 */
export function FieldContextMenu({ field, x, y, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })

  // 首次渲染后按实际尺寸校正位置，避免溢出屏幕边缘
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    setPos({
      x: Math.max(4, Math.min(x, vw - rect.width - 8)),
      y: Math.max(4, Math.min(y, vh - rect.height - 8))
    })
  }, [x, y])

  return (
    <>
      <div
        className="ctx-overlay"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div
        ref={ref}
        className="ctx-menu table-ctx-menu"
        style={{ left: pos.x, top: pos.y }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ctx-title" title={field}>
          {field}
        </div>
        <div
          className="ctx-item"
          onClick={() => {
            onClose()
            void copyToClipboard(field)
          }}
          title="复制字段名到剪贴板"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 3.5v-1a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 2.5v5A1.5 1.5 0 0 0 4 9h1" />
          </svg>
          复制字段名
        </div>
      </div>
    </>
  )
}
