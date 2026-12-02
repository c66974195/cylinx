import { useEffect, useRef, useState } from 'react'

/**
 * 右键菜单定位：首次渲染后按菜单实际尺寸校正位置，避免溢出屏幕边缘。
 * FieldContextMenu / TableContextMenu 共用，逻辑逐字相同。
 */
export function useMenuPosition(x: number, y: number) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })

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

  return { ref, pos }
}
