import { useEffect, useMemo, useRef, useState } from 'react'
import ReactCodeMirror from '@uiw/react-codemirror'
import { EditorView, keymap } from '@codemirror/view'
import { Prec } from '@codemirror/state'
import { acceptCompletion, closeCompletion, currentCompletions, moveCompletionSelection, selectedCompletionIndex } from '@codemirror/autocomplete'
import { useStore } from '../store'
import { normalizeDbType, isSqlConn } from '../connType'
import { sqlAutocompletionExtensions } from '../sqlCompletions'
import { ResultGrid } from './ResultGrid'

/**
 * 数据展示区：查询结果标签栏 + 结果表格。
 * 每次执行查询由 store.openResultTab 产生一个新标签，标签之间结果互相独立，
 * 可点击切换、点 × 关闭（关闭当前标签时自动激活相邻标签）。
 */
export function ResultTabs() {
  const tabs = useStore((s) => s.resultTabs)
  const activeId = useStore((s) => s.activeResultTabId)
  const selectTab = useStore((s) => s.selectResultTab)
  const closeTab = useStore((s) => s.closeResultTab)
  const closeTabs = useStore((s) => s.closeResultTabs)
  const renameTab = useStore((s) => s.renameResultTab)
  const executeSql = useStore((s) => s.executeSql)
  /** 标签内联重命名：编辑中的标签 id 与输入值 */
  const [editId, setEditId] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const startRename = (id: string) => {
    const t = tabs.find((x) => x.id === id)
    if (!t) return
    setEditId(id)
    setEditValue(t.title)
  }
  const commitRename = () => {
    if (editId) renameTab(editId, editValue)
    setEditId(null)
    setEditValue('')
  }
  /** 标签右键菜单：目标标签与点击位置 */
  const [ctxTab, setCtxTab] = useState<{ id: string; x: number; y: number } | null>(null)
  const openTabMenu = (e: React.MouseEvent, id: string) => {
    e.preventDefault()
    setCtxTab({ id, x: e.clientX, y: e.clientY })
  }
  const closeTabMenu = () => setCtxTab(null)
  const activeTab = tabs.find((t) => t.id === activeId)
  // SQL 文本域：可编辑，修改后可就地重新执行（不新建标签）
  const [editSql, setEditSql] = useState('')
  useEffect(() => { setEditSql(activeTab?.sql ?? '') }, [activeId, activeTab?.sql])
  const sqlText = editSql.trim()
  // SQL 文本域显示当前标签对应的查询语句（只读，便于查看/复制）
  const sqlLines = sqlText ? sqlText.split('\n').length : 0
  const canExpand = sqlLines > 2
  const sqlDirty = !!activeTab && sqlText !== (activeTab.sql ?? '').trim()
  // 默认折叠为两行；切换标签时回到折叠态
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [activeId])

  // SQL 文本域复用与输入框一致的补全（关键字 / 表名 / 别名 . 字段），支持就地重跑
  const tables = useStore((s) => s.tables)
  const schemaDetail = useStore((s) => s.schemaDetail)
  const activeConn = useStore((s) => s.activeConn)
  const theme = useStore((s) => s.theme)
  const dbType = normalizeDbType(activeConn?.type)
  const sqlMode = isSqlConn(activeConn)
  const runRef = useRef({ editSql: '', activeId: null as string | null, dirty: false })
  runRef.current = { editSql, activeId, dirty: sqlDirty }
  const sqlCmExtensions = useMemo(() => [
    ...sqlAutocompletionExtensions({ dbType, tables, schemaDetail, sqlMode }),
    Prec.highest(keymap.of([
      {
        key: 'Tab',
        run: (view) => {
          if (currentCompletions(view.state).length === 0) return false
          if (selectedCompletionIndex(view.state) == null) moveCompletionSelection(true)(view)
          return acceptCompletion(view)
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          if (selectedCompletionIndex(view.state) != null && acceptCompletion(view)) return true
          closeCompletion(view)
          const r = runRef.current
          if (r.dirty && r.activeId) void executeSql(r.editSql, undefined, { tabId: r.activeId })
          return true
        },
      },
      {
        key: 'Shift-Enter',
        run: (view) => {
          closeCompletion(view)
          const { head } = view.state.selection.main
          view.dispatch({
            changes: { from: head, insert: '\n' },
            selection: { anchor: head + 1 },
            scrollIntoView: true,
          })
          return true
        },
      },
    ])),
    EditorView.lineWrapping,
  ], [dbType, tables, schemaDetail, sqlMode, executeSql])

  // 活动标签元素：新建/切换标签后把它滚入可视范围（标签栏可横向滚动）
  const activeTabRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'end' })
  }, [activeId])

  return (
    <div className="result-tabs">
      {tabs.length > 0 && (
        <div className="result-tabstrip">
          <div className="result-tablist">
            {tabs.map((tab) => {
              const active = tab.id === activeId
              return (
                <div
                  key={tab.id}
                  ref={active ? activeTabRef : undefined}
                  className={`result-tab${active ? ' active' : ''}`}
                  title={tab.title}
                  onClick={() => { if (!active) selectTab(tab.id) }}
                  onDoubleClick={() => startRename(tab.id)}
                  onContextMenu={(e) => openTabMenu(e, tab.id)}
                >
                  {editId === tab.id ? (
                    <input
                      className="result-tab-input"
                      value={editValue}
                      autoFocus
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => setEditValue(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') { e.preventDefault(); commitRename() }
                        if (e.key === 'Escape') { setEditId(null); setEditValue('') }
                      }}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                    />
                  ) : (
                    <span className="result-tab-title" title="双击重命名">{tab.title}</span>
                  )}
                  <button
                    type="button"
                    className="result-tab-close"
                    title="关闭该结果标签"
                    aria-label={`关闭结果标签 ${tab.title}`}
                    onClick={(e) => { e.stopPropagation(); closeTab(tab.id) }}
                    onContextMenu={(e) => e.stopPropagation()}
                  >×</button>
                </div>
              )
            })}
          </div>
        </div>
      )}
      {ctxTab && (
        <>
          <div className="ctx-overlay" onClick={closeTabMenu} onContextMenu={(e) => { e.preventDefault(); closeTabMenu() }} />
          <div className="ctx-menu" style={{ left: ctxTab.x, top: ctxTab.y }} onClick={(e) => e.stopPropagation()}>
            <div className="ctx-title">标签操作</div>
            <div
              className="ctx-item"
              onClick={() => { startRename(ctxTab!.id); closeTabMenu() }}
            >
              重命名
            </div>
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
                    onClick={() => { if (other.length === 0) return; closeTabs(other); closeTabMenu() }}
                  >
                    关闭其它（{other.length}）
                  </div>
                  <div
                    className={'ctx-item' + (right.length === 0 ? ' disabled' : '')}
                    onClick={() => { if (right.length === 0) return; closeTabs(right); closeTabMenu() }}
                  >
                    关闭右侧所有（{right.length}）
                  </div>
                  <div
                    className={'ctx-item' + (left.length === 0 ? ' disabled' : '')}
                    onClick={() => { if (left.length === 0) return; closeTabs(left); closeTabMenu() }}
                  >
                    关闭左侧所有（{left.length}）
                  </div>
                  <div className="ctx-sep" />
                  <div className="ctx-item danger" onClick={() => { closeTabs(ids); closeTabMenu() }}>
                    关闭所有（{tabs.length}）
                  </div>
                </>
              )
            })()}
          </div>
        </>
      )}
      {sqlText && (
        <div className="result-sqlbar">
          <div className={'result-sqlview' + (expanded ? ' expanded' : '')}>
            <ReactCodeMirror
              value={editSql}
              onChange={setEditSql}
              extensions={sqlCmExtensions}
              editable={!activeTab?.running}
              theme={theme === 'light' ? 'light' : 'dark'}
              basicSetup={{ autocompletion: true, highlightActiveLine: true }}
              placeholder="可编辑；修改后按 Enter 就地重跑"
            />
          </div>
          <div className="result-sqlbar-actions">
            {canExpand && (
              <button
                type="button"
                className={'result-sqltoggle' + (expanded ? ' expanded' : '')}
                title={expanded ? '合并（只显示两行）' : '展开（显示完整 SQL）'}
                aria-label={expanded ? '合并 SQL' : '展开 SQL'}
                onClick={() => setExpanded((v) => !v)}
              >
                <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
                  {expanded
                    ? <path d="M3 7.5 6 4.5l3 3" />
                    : <path d="M3 4.5 6 7.5l3-3" />}
                </svg>
              </button>
            )}
          </div>
        </div>
      )}
      <ResultGrid loading={!!activeTab?.running} error={activeTab?.resultError ?? null} />
    </div>
  )
}
