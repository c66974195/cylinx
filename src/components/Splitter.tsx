import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n'

export type SplitterAxis = 'x' | 'y'

interface SplitterProps {
  /** 拖动方向 */
  axis: SplitterAxis
  /** 当前尺寸（像素） */
  size: number
  /** 最小尺寸 */
  min: number
  /** 最大尺寸 */
  max: number
  /** 尺寸变化回调（拖动过程中持续触发） */
  onResize: (size: number) => void
  /** 拖动结束回调（用于持久化） */
  onCommit?: (size: number) => void
  /** 视觉厚度 */
  thickness?: number
  /**
   * 尺寸增长方向：
   * - 'forward'：delta 为正时增大（默认，适用于向右/向下拖）
   * - 'backward'：delta 为负时增大（适用于从面板上边界向上拖，如聊天输入区高度）
   */
  growOn?: 'forward' | 'backward'
}

/**
 * 可拖动分隔条：沿 x（垂直分隔条，改宽度）或 y（水平分隔条，改高度）拖动调整相邻面板尺寸。
 * - 指针捕获保证快速拖动不丢失
 * - 拖动时动态设置 body 光标与 user-select，避免文本被选中
 * - 拖动过程不触发 React 重渲染（直接改相邻元素尺寸），结束时才 commit
 */
export function Splitter({
  axis,
  size,
  min,
  max,
  onResize,
  onCommit,
  thickness = 4,
  growOn = 'forward',
}: SplitterProps) {
  const [dragging, setDragging] = useState(false)
  const startPos = useRef(0)
  const startSize = useRef(size)
  const lastSize = useRef(size)
  // 回调放进 ref：父组件每次重渲染都会生成新的 onResize/onCommit 内联函数，
  // 若把它们放进下面拖动 effect 的依赖，会导致拖动中 effect 被反复销毁重建，
  // 局部变量 lastSize 被重置为拖动起始值，松手时把尺寸还原（看起来"拖了又弹回"）。
  const onResizeRef = useRef(onResize)
  const onCommitRef = useRef(onCommit)
  onResizeRef.current = onResize
  onCommitRef.current = onCommit

  const getPos = useCallback(
    (e: MouseEvent | TouchEvent) =>
      axis === 'x'
        ? 'touches' in e
          ? e.touches[0].clientX
          : e.clientX
        : 'touches' in e
          ? e.touches[0].clientY
          : e.clientY,
    [axis]
  )

  const clamp = (v: number) => Math.min(max, Math.max(min, Math.round(v)))

  useEffect(() => {
    if (!dragging) return

    const move = (e: MouseEvent | TouchEvent) => {
      const delta = getPos(e) - startPos.current
      const signed = growOn === 'backward' ? -delta : delta
      lastSize.current = clamp(startSize.current + signed)
      onResizeRef.current(lastSize.current)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.removeEventListener('touchmove', move)
      document.removeEventListener('touchend', up)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setDragging(false)
      // 用 ref 里的回调与最终尺寸：不受父组件重渲染影响，松手时提交的是拖动结束值
      onCommitRef.current?.(lastSize.current)
    }

    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    document.addEventListener('touchmove', move, { passive: true })
    document.addEventListener('touchend', up)

    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'

    return () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.removeEventListener('touchmove', move)
      document.removeEventListener('touchend', up)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    // 注意：onResize/onCommit 刻意不放进依赖（已通过 ref 读取），
    // 否则父组件重渲染会重建监听并让 lastSize 回到起点。
  }, [dragging, axis, getPos, min, max, growOn])

  const onStart = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault()
    startPos.current = getPos(e.nativeEvent as any)
    startSize.current = size
    lastSize.current = size
    setDragging(true)
  }

  return (
    <div
      className={'splitter splitter-' + axis + (dragging ? ' dragging' : '')}
      style={{ flexBasis: thickness }}
      onMouseDown={onStart}
      onTouchStart={onStart}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-valuenow={Math.round(size)}
      title={t('拖动调整大小')}
    />
  )
}
