import type { ReactNode } from 'react'

/** 标签右键菜单所需的最小标签结构（结果标签 / 工作区标签都满足） */
export interface MenuTab {
  id: string
}

interface Props {
  tabs: MenuTab[]
  ctxTab: { id: string; x: number; y: number }
  title: string
  onClose: () => void
  onCloseTabs: (ids: string[]) => void
  /** 额外的菜单项（如「重命名」），渲染在批量关闭项之前 */
  extraItems?: ReactNode
}

/**
 * 标签右键菜单公共组件：遮罩 + 定位菜单 + 批量关闭（其它 / 右侧 / 左侧 / 全部）。
 * ResultTabs / WorkspaceTabs 的关闭项逻辑逐字相同，统一在此维护。
 */
export function TabContextMenu({ tabs, ctxTab, title, onClose, onCloseTabs, extraItems }: Props) {
  const idx = tabs.findIndex((t) => t.id === ctxTab.id)
  const ids = tabs.map((t) => t.id)
  const other = ids.filter((id) => id !== ctxTab.id)
  const left = idx > 0 ? ids.slice(0, idx) : []
  const right = idx >= 0 && idx < tabs.length - 1 ? ids.slice(idx + 1) : []

  return (
    <>
      <div
        className="ctx-overlay"
        onClick={onClose}
        onContextMenu={(e) => { e.preventDefault(); onClose() }}
      />
      <div className="ctx-menu" style={{ left: ctxTab.x, top: ctxTab.y }} onClick={(e) => e.stopPropagation()}>
        <div className="ctx-title">{title}</div>
        {extraItems}
        <div
          className={'ctx-item' + (other.length === 0 ? ' disabled' : '')}
          onClick={() => { if (other.length === 0) return; onCloseTabs(other); onClose() }}
        >
          关闭其它（{other.length}）
        </div>
        <div
          className={'ctx-item' + (right.length === 0 ? ' disabled' : '')}
          onClick={() => { if (right.length === 0) return; onCloseTabs(right); onClose() }}
        >
          关闭右侧所有（{right.length}）
        </div>
        <div
          className={'ctx-item' + (left.length === 0 ? ' disabled' : '')}
          onClick={() => { if (left.length === 0) return; onCloseTabs(left); onClose() }}
        >
          关闭左侧所有（{left.length}）
        </div>
        <div className="ctx-sep" />
        <div className="ctx-item danger" onClick={() => { onCloseTabs(ids); onClose() }}>
          关闭所有（{tabs.length}）
        </div>
      </div>
    </>
  )
}
