import { useEffect, useRef, useState, type MouseEvent } from 'react'

/** 表右键菜单动作（均显式携带目标表名，避免依赖会被菜单关闭清空的上下文状态） */
export interface TableMenuAction {
  /** 打开编辑表弹窗 */
  onEdit: (table: string) => void
  /** 转存 SQL：structure=仅结构；structure-data=结构+数据；data=仅数据 */
  onExport: (table: string, mode: 'structure' | 'structure-data' | 'data') => void
  /** 重命名 */
  onRename: (table: string) => void
  /** 复制表名 */
  onCopy: (table: string) => void
}

interface Props {
  table: string
  x: number
  y: number
  onClose: () => void
  action: TableMenuAction
}

/**
 * 表列表的右键上下文菜单（固定定位，点空白关闭）。
 * 仅在 SQL 类数据库下由 Sidebar 调用。
 */
export function TableContextMenu({ table, x, y, onClose, action }: Props) {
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

  const run = (fn: (t: string) => void) => () => {
    const t = table
    onClose()
    fn(t)
  }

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
        <div className="ctx-title" title={table}>
          {table}
        </div>
        <div className="ctx-item" onClick={run((t) => action.onCopy(t))} title="复制表名到剪贴板">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 3.5v-1a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 2.5v5A1.5 1.5 0 0 0 4 9h1" />
          </svg>
          复制表名
        </div>
        <div className="ctx-item" onClick={run((t) => action.onEdit(t))}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M11.3 2.9 13.1 4.7 5.8 12H4v-1.8z" />
            <path d="m10 4.2 1.8 1.8" />
          </svg>
          编辑表
        </div>
        <div
          className="ctx-item"
          onClick={run((t) => action.onExport(t, 'structure'))}
          title="生成 CREATE TABLE 脚本（不含数据）"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 2.5v7M5.3 7.2 8 9.9l2.7-2.7" />
            <path d="M3 11.6v1.4a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4v-1.4" />
          </svg>
          转存 SQL（仅结构）
        </div>
        <div
          className="ctx-item"
          onClick={run((t) => action.onExport(t, 'data'))}
          title="只生成 INSERT 语句（不含建表，用于导入到已有同名表）"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 8h9M5.8 5.5 3.5 8l2.3 2.5M10.2 5.5 12.5 8l-2.3 2.5" />
          </svg>
          转存 SQL（仅数据）
        </div>
        <div
          className="ctx-item"
          onClick={run((t) => action.onExport(t, 'structure-data'))}
          title="生成 CREATE TABLE + INSERT 脚本（含全表数据）"
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <ellipse cx="8" cy="3.6" rx="5.3" ry="2" />
            <path d="M2.7 3.6v8.8c0 1.1 2.4 2 5.3 2s5.3-.9 5.3-2V3.6" />
            <path d="M2.7 8c0 1.1 2.4 2 5.3 2s5.3-.9 5.3-2" />
          </svg>
          转存 SQL（结构和数据）
        </div>
        <div className="ctx-sep" />
        <div className="ctx-item" onClick={run((t) => action.onRename(t))}>
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3.5 12.5 12.5 3.5a1.4 1.4 0 0 1 2 2L5.5 14.5H3.5v-2z" />
          </svg>
          重命名
        </div>
      </div>
    </>
  )
}

/** 触发事件类型别名，供 Sidebar 复用 */
export type ContextMouseEvent = MouseEvent<HTMLDivElement>
