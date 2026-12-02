import { useState, type ReactNode } from 'react'
import { useStore } from '../store'

/** 标签栏里的文件夹图标（参考截图：图标 + 文字 + 右侧关闭按钮） */
function FolderIcon() {
  return (
    <svg className="workspace-tab-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path d="M1.6 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.3 1.5h5.9a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H2.8a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
    </svg>
  )
}

/**
 * 右侧工作区标签栏：连接数据库后才显示。
 * 每个标签代表一套独立的「AI 对话 + 结果展示」工作区（快照由 store 管理）；
 * 标签栏样式参考系统标签页：圆角标签 + 图标 + 标题 + 关闭 ×，末尾为新增 + 按钮。
 */
export function WorkspaceTabs({ children }: { children: ReactNode }) {
  const activeConn = useStore((s) => s.activeConn)
  const tabs = useStore((s) => s.workspaceTabs)
  const activeId = useStore((s) => s.activeWorkspaceTabId)
  const selectTab = useStore((s) => s.selectWorkspaceTab)
  const addTab = useStore((s) => s.addWorkspaceTab)
  const removeTab = useStore((s) => s.removeWorkspaceTab)
  const closeTabs = useStore((s) => s.closeWorkspaceTabs)
  const renameTab = useStore((s) => s.renameWorkspaceTab)
  const running = useStore((s) => s.aiRunning || s.runningSql)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  /** 标签右键菜单：目标标签与点击位置 */
  const [ctxTab, setCtxTab] = useState<{ id: string; x: number; y: number } | null>(null)

  const openTabMenu = (e: React.MouseEvent, id: string) => {
    if (running) return
    e.preventDefault()
    setCtxTab({ id, x: e.clientX, y: e.clientY })
  }
  const closeTabMenu = () => setCtxTab(null)

  // 未连接时保持原来的单面板形态，不显示标签栏
  if (!activeConn) return <>{children}</>

  const commitRename = (id: string) => {
    renameTab(id, draft)
    setEditingId(null)
  }

  return (
    <div className="workspace-tabs">
      <div className="workspace-tabstrip">
        <div className="workspace-tablist">
          {tabs.map((tab) => {
            const active = tab.id === activeId
            return (
              <div
                key={tab.id}
                className={`workspace-tab${active ? ' active' : ''}`}
                title={running ? '任务执行中，暂不可切换标签' : '单击切换，双击重命名'}
                onClick={() => { if (!active && !running && editingId !== tab.id) void selectTab(tab.id) }}
                onDoubleClick={() => { setDraft(tab.title); setEditingId(tab.id) }}
                onContextMenu={(e) => openTabMenu(e, tab.id)}
              >
                <FolderIcon />
                {editingId === tab.id ? (
                  <input
                    className="workspace-tab-input"
                    value={draft}
                    autoFocus
                    maxLength={40}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => commitRename(tab.id)}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter') commitRename(tab.id)
                      else if (e.key === 'Escape') setEditingId(null)
                    }}
                  />
                ) : (
                  <span className="workspace-tab-title">{tab.title}</span>
                )}
                {!running ? (
                  <button
                    type="button"
                    className="workspace-tab-close"
                    title="删除标签"
                    aria-label={`删除标签 ${tab.title}`}
                    onClick={(e) => { e.stopPropagation(); void removeTab(tab.id) }}
                  >×</button>
                ) : null}
              </div>
            )
          })}
        </div>
        {!running ? (
          <button
            type="button"
            className="workspace-tab-add"
            title="新增标签（新的空白工作区）"
            aria-label="新增标签"
            onClick={() => void addTab()}
          >+</button>
        ) : null}
      </div>

      {ctxTab && (
        <>
          <div className="ctx-overlay" onClick={closeTabMenu} onContextMenu={(e) => { e.preventDefault(); closeTabMenu() }} />
          <div className="ctx-menu" style={{ left: ctxTab.x, top: ctxTab.y }} onClick={(e) => e.stopPropagation()}>
            <div className="ctx-title">关闭标签</div>
            {(() => {
              const idx = tabs.findIndex((t) => t.id === ctxTab!.id)
              const ids = tabs.map((t) => t.id)
              const other = ids.filter((id) => id !== ctxTab!.id)
              const left = idx > 0 ? ids.slice(0, idx) : []
              const right = idx >= 0 && idx < tabs.length - 1 ? ids.slice(idx + 1) : []
              return (
                <>
                  <div
                    className={'ctx-item' + (other.length === 0 ? ' disabled' : '')}
                    onClick={() => { if (other.length === 0) return; void closeTabs(other); closeTabMenu() }}
                  >
                    关闭其它（{other.length}）
                  </div>
                  <div
                    className={'ctx-item' + (right.length === 0 ? ' disabled' : '')}
                    onClick={() => { if (right.length === 0) return; void closeTabs(right); closeTabMenu() }}
                  >
                    关闭右侧所有（{right.length}）
                  </div>
                  <div
                    className={'ctx-item' + (left.length === 0 ? ' disabled' : '')}
                    onClick={() => { if (left.length === 0) return; void closeTabs(left); closeTabMenu() }}
                  >
                    关闭左侧所有（{left.length}）
                  </div>
                  <div className="ctx-sep" />
                  <div className="ctx-item danger" onClick={() => { void closeTabs(ids); closeTabMenu() }}>
                    关闭所有（{tabs.length}）
                  </div>
                </>
              )
            })()}
          </div>
        </>
      )}
      {/* key 随标签变化：切换时重建面板，顺带清空输入草稿等局部状态 */}
      <div className="workspace-tabs-body" key={activeId}>{children}</div>
    </div>
  )
}
