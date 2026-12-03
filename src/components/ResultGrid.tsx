import { useEffect, useRef, useState } from 'react'
import { useStore, type EditableRow } from '../store'
import { api } from '../api'
import { ExportInsertModal, guessTableFromSql } from './ExportInsertModal'
import { isSqlConn, normalizeDbType } from '../connType'
import { formatDateTimeValue } from '../util'
import { t } from '../i18n'
import type { FilterRule, FilterOp } from '../types'

function cellText(v: any): string {
  if (v === null || v === undefined) return 'NULL'
  const dt = formatDateTimeValue(v)
  if (dt !== null) return dt
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

const PAGE_SIZE_OPTIONS = [50, 100, 200, 500, 1000]

/** 筛选操作符（顺序与文案对齐 Navicat 表头筛选菜单） */
const FILTER_OPS: FilterOp[] = [
  '=', '!=', '<', '<=', '>', '>=',
  'contains', 'not_contains', 'starts_with', 'not_starts_with', 'ends_with', 'not_ends_with',
  'is_null', 'not_null', 'is_empty', 'not_empty',
  'between', 'not_between', 'in_list', 'not_in_list'
]
/** 无需填写值的操作符 */
const FILTER_NO_VALUE_OPS = new Set<FilterOp>(['is_null', 'not_null', 'is_empty', 'not_empty'])
/** 需要两个值的操作符 */
const FILTER_TWO_VALUE_OPS = new Set<FilterOp>(['between', 'not_between'])
/** 值按逗号/换行分隔成列表的操作符 */
const FILTER_LIST_OPS = new Set<FilterOp>(['in_list', 'not_in_list'])

function filterOpLabel(op: FilterOp): string {
  switch (op) {
    case '=': return '='
    case '!=': return '!='
    case '<': return '<'
    case '<=': return '<='
    case '>': return '>'
    case '>=': return '>='
    case 'contains': return t('包含')
    case 'not_contains': return t('不包含')
    case 'starts_with': return t('开头是')
    case 'not_starts_with': return t('开头不是')
    case 'ends_with': return t('结尾是')
    case 'not_ends_with': return t('结尾不是')
    case 'is_null': return t('是 null')
    case 'not_null': return t('不是 null')
    case 'is_empty': return t('是空的')
    case 'not_empty': return t('是非空的')
    case 'between': return t('介于')
    case 'not_between': return t('不介于')
    case 'in_list': return t('在列表')
    case 'not_in_list': return t('不在列表')
    default: return op
  }
}

let filterSeq = 0
function newFilterRule(column: string, join: 'and' | 'or' = 'and'): FilterRule {
  filterSeq += 1
  return { id: `flt-${Date.now()}-${filterSeq}`, column, op: '=', value: '', join, enabled: true }
}

/**
 * 编辑态单元格：输入时只更新本地草稿（dirty），不保存；
 * 由所属 <tr> 的 blur 捕获判断焦点是否真正离开整行，离开才提交。
 */
function EditableCell({
  rid, column, row, editable, onActive, onDraft, onCancel, inputRef
}: {
  rid: string
  column: string
  row: EditableRow
  editable: boolean
  onActive: (rid: string) => void
  onDraft: (rid: string, column: string, value: string) => void
  onCancel: (rid: string, column: string) => void
  inputRef: React.MutableRefObject<HTMLInputElement | null>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const focus = useStore((s) => s.editable?.focus)
  const err = useStore((s) => s.editable?.errors[rid])
  const bad = err?.column === column
  const cellRef = useRef<HTMLSpanElement | null>(null)

  const begin = () => {
    if (!editable) return
    onActive(rid)
    const text = cellText(row.values[column])
    setDraft(text === 'NULL' ? '' : text)
    setEditing(true)
  }

  // 新增行：store 指定 edit 时自动进入编辑态；保存失败只定位高亮，不进入编辑态，
  // 避免输入框重新挂载后再次失焦触发重复保存。
  useEffect(() => {
    if (!focus || focus.rid !== rid || focus.column !== column) return
    if (focus.kind === 'edit') {
      setDraft(row.values[column] == null || row.values[column] === '' ? '' : String(row.values[column]))
      setEditing(true)
    } else {
      setEditing(false)
      cellRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [focus, rid, column])

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing, inputRef])

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="grid-cell-input"
        value={draft}
        autoFocus
        onChange={(e) => {
          setDraft(e.target.value)
          onDraft(rid, column, e.target.value)
        }}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur() }
          else if (e.key === 'Escape') {
            e.preventDefault()
            setEditing(false)
            onCancel(rid, column)
          }
        }}
      />
    )
  }
  return (
    <span
      ref={cellRef}
      tabIndex={editable ? 0 : undefined}
      className={`grid-cell${bad ? ' cell-error' : ''}${editable ? ' editable' : ''}`}
      title={bad ? err?.message : (editable ? t('点击编辑；切换到同行其它单元格不保存，离开本行时才保存') : undefined)}
      onClick={begin}
    >
      {cellText(row.values[column])}
    </span>
  )
}

/** 表头注释：只取括号前的内容，最多显示 max 个字符（默认 8，按列宽放大） */
function formatColumnComment(comment: string, max = 8): string {
  const beforeParen = String(comment || '').split(/[（(]/)[0].trim()
  if (!beforeParen) return ''
  const chars = Array.from(beforeParen)
  const limit = Math.max(1, Math.floor(max))
  return chars.length <= limit ? beforeParen : `${chars.slice(0, limit).join('')}…`
}

/** 根据列宽估算可显示的注释字符数：基础 8，每多约 14px 多显示 1 字 */
function commentLimitForWidth(width?: number): number {
  if (!width || !Number.isFinite(width)) return 8
  return Math.max(8, Math.floor((width - 90) / 14) + 8)
}

export function ResultGrid({ loading = false, error: tabError = null }: {
  /** 该结果标签是否正在查询（并发查询时各标签独立，来自标签自身状态） */
  loading?: boolean
  /** 该结果标签自身的错误（并发时非活动标签的错误不会进全局 resultError） */
  error?: string | null
} = {}) {
  const result = useStore((s) => s.result)
  const error = useStore((s) => s.resultError)
  const resultBannerError = useStore((s) => s.resultBannerError)
  const resultStale = useStore((s) => s.resultStale)
  const running = useStore((s) => s.runningSql) || loading
  const schemaDetail = useStore((s) => s.schemaDetail)
  const page = useStore((s) => s.page)
  const pageSize = useStore((s) => s.pageSize)
  const total = useStore((s) => s.total)
  const totalPages = useStore((s) => s.totalPages)
  const paged = useStore((s) => s.paged)
  const goToPage = useStore((s) => s.goToPage)
  const setPageSize = useStore((s) => s.setPageSize)
  const editable = useStore((s) => s.editable)
  const setEditableActiveRow = useStore((s) => s.setEditableActiveRow)
  const updateCellDraft = useStore((s) => s.updateCellDraft)
  const commitRow = useStore((s) => s.commitRow)
  const cancelCellEdit = useStore((s) => s.cancelCellEdit)
  const addEditableRow = useStore((s) => s.addEditableRow)
  const toggleRowSelected = useStore((s) => s.toggleRowSelected)
  const toggleAllSelected = useStore((s) => s.toggleAllSelected)
  const deleteSelectedRows = useStore((s) => s.deleteSelectedRows)
  const discardEdits = useStore((s) => s.discardEdits)
  const sort = useStore((s) => s.sort)
  const filters = useStore((s) => s.filters)
  const applyFilters = useStore((s) => s.applyFilters)
  const resultSql = useStore((s) => s.resultSql)
  const refreshResult = useStore((s) => s.refreshResult)
  const activeConn = useStore((s) => s.activeConn)
  const setSort = useStore((s) => s.setSort)
  const columnWidths = useStore((s) => s.columnWidths)
  const setColumnWidth = useStore((s) => s.setColumnWidth)
  const resultTabs = useStore((s) => s.resultTabs)
  const activeResultTabId = useStore((s) => s.activeResultTabId)
  const patchResultTab = useStore((s) => s.patchResultTab)
  const cellInputRef = useRef<HTMLInputElement | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  const [exporting, setExporting] = useState(false)
  const [insertOpen, setInsertOpen] = useState(false)
  const [exportErr, setExportErr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // 表头排序菜单：menuCol 为当前打开菜单的列，menuPos 为菜单锚点（fixed 定位避免被表格裁切）
  const [menuCol, setMenuCol] = useState<string | null>(null)
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 })
  const [toast, setToast] = useState<string | null>(null)
  // 表头筛选面板：filterOpen 时编辑草稿（draft），关闭时展示已生效条件（filters）
  const [filterOpen, setFilterOpen] = useState(false)
  const [draft, setDraft] = useState<FilterRule[]>([])

  // 点击菜单外部关闭；Esc 关闭
  useEffect(() => {
    if (!menuCol) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement
      if (!t.closest('.col-sort-menu') && !t.closest('.col-sort-btn')) setMenuCol(null)
      if (filterOpen && !t.closest('.filter-bar') && !t.closest('.col-sort-btn')) setFilterOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setMenuCol(null); setFilterOpen(false) } }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuCol, filterOpen])

  // 短暂的「即将实现」提示
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), 2200)
    return () => clearTimeout(id)
  }, [toast])

  // 组件卸载（切换标签/断开连接）时兜底清理拖拽监听，避免残留全局事件
  useEffect(() => () => resizeCleanupRef.current?.(), [])

  /** 手动调整过的列同时限定 width/min/max，未调整的列保持内容自适应 */
  const colStyle = (col: string): React.CSSProperties | undefined => {
    const w = columnWidths[col]
    return w ? { width: w, minWidth: w, maxWidth: w } : undefined
  }

  /** 从表头右边缘拖动改列宽；双击表头分隔线恢复自动宽度 */
  const startResize = (e: React.MouseEvent<HTMLSpanElement>, col: string) => {
    e.preventDefault()
    e.stopPropagation()
    // mousedown 里 preventDefault 会抑制 dblclick，所以直接用 detail 判定双击：恢复自动宽度
    if (e.detail >= 2) {
      setColumnWidth(col, null)
      return
    }
    const th = e.currentTarget.parentElement as HTMLTableCellElement | null
    const startWidth = columnWidths[col] ?? th?.getBoundingClientRect().width ?? 160
    const startX = e.clientX
    document.body.classList.add('resizing-column')
    const onMove = (ev: MouseEvent) => {
      setColumnWidth(col, startWidth + ev.clientX - startX)
    }
    const stop = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', stop)
      document.body.classList.remove('resizing-column')
      resizeCleanupRef.current = null
    }
    resizeCleanupRef.current?.()
    resizeCleanupRef.current = stop
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', stop)
  }

  const openSortMenu = (col: string, e: React.MouseEvent) => {
    e.stopPropagation()
    if (menuCol === col) { setMenuCol(null); return }
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setMenuPos({ x: r.left, y: r.bottom + 4 })
    setMenuCol(col)
  }

  const doSort = (dir: 'asc' | 'desc') => {
    if (!menuCol) return
    const col = menuCol
    setMenuCol(null)
    void setSort({ column: col, dir })
  }

  const doRemoveSort = () => {
    setMenuCol(null)
    void setSort(null)
  }

  /** 冻结当前列及其前面所有列（左侧） */
  const doFreezeLeft = () => {
    if (!menuCol || !activeResultTabId) return
    const idx = columns.indexOf(menuCol)
    if (idx < 0) return
    patchResultTab(activeResultTabId, { frozenLeft: columns.slice(0, idx + 1), frozenRight: [] })
    setMenuCol(null)
  }

  /** 冻结当前列及其后面所有列（右侧） */
  const doFreezeRight = () => {
    if (!menuCol || !activeResultTabId) return
    const idx = columns.indexOf(menuCol)
    if (idx < 0) return
    patchResultTab(activeResultTabId, { frozenLeft: [], frozenRight: columns.slice(idx) })
    setMenuCol(null)
  }

  /** 打开表头筛选面板：以当前列新增一条条件（同列条件已存在则直接编辑） */
  const openFilter = (col?: string) => {
    setMenuCol(null)
    const base = filters.length ? filters.map((r) => ({ ...r })) : []
    if (col && !base.some((r) => r.column === col)) base.push(newFilterRule(col))
    setDraft(base)
    setFilterOpen(true)
  }

  const patchDraftRule = (id: string, patch: Partial<FilterRule>) =>
    setDraft((d) => d.map((r) => (r.id === id ? { ...r, ...patch } : r)))

  const removeDraftRule = (id: string) => setDraft((d) => d.filter((r) => r.id !== id))

  const moveDraftRule = (id: string, dir: -1 | 1) =>
    setDraft((d) => {
      const i = d.findIndex((r) => r.id === id)
      const j = i + dir
      if (i < 0 || j < 0 || j >= d.length) return d
      const next = [...d]
      const [item] = next.splice(i, 1)
      next.splice(j, 0, item)
      return next
    })

  const addDraftRule = () => setDraft((d) => [...d, newFilterRule(columns[0] ?? '')])

  /** 移除一条已生效条件：直接重新查询（保留其余条件） */
  const removeAppliedRule = (id: string) => {
    void applyFilters(filters.filter((f) => f.id !== id))
  }

  const doApplyFilter = () => {
    void applyFilters(draft)
    setFilterOpen(false)
  }

  const doClearFilter = () => {
    setDraft([])
    void applyFilters([])
    setFilterOpen(false)
  }

  const doUnfreeze = () => {
    if (!activeResultTabId) return
    patchResultTab(activeResultTabId, { frozenLeft: [], frozenRight: [] })
    setMenuCol(null)
  }

  /** 表头菜单：取消冻结 */

  // 表头注释只依据连接级 schemaDetail（连接时一次性预取的所有表字段注释），
  // 不再受左侧选中表 tableInfo 影响：点击左侧表只改变编辑器内容与结构面板，
  // 结果区表头注释保持稳定，不会因选中表切换而闪变或被覆盖。
  const commentMap = new Map<string, string>()
  for (const t of schemaDetail) {
    for (const c of t.columns) {
      if (c.comment && !commentMap.has(c.name)) commentMap.set(c.name, c.comment)
    }
  }

  const bannerErr = tabError ?? error ?? resultBannerError
  if (!result) {
    return (
      <div className="result-wrap">
        {bannerErr ? (
          <div className="result-error-banner">⚠ 错误：{bannerErr}{resultStale ? t('（已保留上一结果）') : ''}</div>
        ) : null}
        <div className="result-empty">{running ? t('数据查询中…') : bannerErr ? t('执行失败，未产生新结果') : t('等待执行命令')}</div>
      </div>
    )
  }
  if (bannerErr) {
    // 有错误但有旧结果：保留表格，仅在顶部叠加红色错误摘要
  }
  if (!result.hasResult) {
    // 非结果集类结果（UPDATE/DELETE/TRUNCATE 等）的执行状态已在 AI 聊天区展示，
    // 结果区不再重复显示，仅保留「等待执行」占位
    return (
      <div className="result-wrap">
        <div className="result-empty">{running ? t('数据查询中…') : t('等待执行命令')}</div>
      </div>
    )
  }

  // 列名兜底：结果集 columns 为空但行数据非空时，从行对象推导列名，
  // 避免出现「有行无列」的空表（如重复列名被驱动合并、元数据缺失等场景）
  const rawColumns = result.columns
  const columns = rawColumns.length > 0
    ? rawColumns
    : result.rows.length > 0
      ? Object.keys(result.rows[0]).filter((k) => typeof k === 'string')
      : []

  // 冻结列：按结果标签保存，左 / 右互斥（选一侧会清空另一侧）。
  // 冻结列必须使用确定宽度，才能算出 sticky 偏移。
  const gridEditable = !!editable && !editable.unsupported && !running
  // 多选框与行号列永久冻结在表格最左（多选框可勾选，必须始终可见）
  const CHECKBOX_W = 36
  const ROWNUM_W = 48
  const FIXED_LEFT_W = (gridEditable ? CHECKBOX_W : 0) + ROWNUM_W
  const activeTab = resultTabs.find((t) => t.id === activeResultTabId) ?? null
  const frozenLeft = activeTab?.frozenLeft ?? []
  const frozenRight = activeTab?.frozenRight ?? []
  const frozenWidth = (c: string) => columnWidths[c] ?? 160
  const fixedBg = (header: boolean, alt: boolean) => header ? 'var(--bg3)' : alt ? 'var(--row-alt)' : 'var(--bg2)'
  const leftOffsets = new Map<string, number>()
  let leftAcc = FIXED_LEFT_W
  for (const c of columns) {
    if (frozenLeft.includes(c)) { leftOffsets.set(c, leftAcc); leftAcc += frozenWidth(c) }
  }
  const rightOffsets = new Map<string, number>()
  let rightAcc = 0
  for (const c of [...columns].reverse()) {
    if (frozenRight.includes(c)) { rightOffsets.set(c, rightAcc); rightAcc += frozenWidth(c) }
  }
  const frozenStyle = (c: string, header: boolean, alt = false): React.CSSProperties => {
    const w = frozenWidth(c)
    const base: React.CSSProperties = { width: w, minWidth: w, maxWidth: w }
    const l = leftOffsets.get(c)
    if (l != null) {
      // 冻结列用更深的实色背景 + 方向性阴影，明显区分于滚动列
      return { ...base, position: 'sticky', left: l, zIndex: header ? 3 : 2, background: 'var(--frozen-bg)' }
    }
    const r = rightOffsets.get(c)
    if (r != null) {
      return { ...base, position: 'sticky', right: r, zIndex: header ? 3 : 2, background: 'var(--frozen-bg)' }
    }
    return base
  }
  // 多选框 / 行号列：永久 sticky，层级高于冻结数据列
  const pinnedStyle = (left: number, header: boolean, alt = false): React.CSSProperties => ({
    position: 'sticky', left, zIndex: header ? 5 : 4, background: fixedBg(header, alt),
  })

  const rows: EditableRow[] = editable?.rows ?? result.rows.map((r: any, i: number) => ({
    rid: `view-${i}`, isNew: false, values: r, original: r, dirty: {}
  }))

  const rowBase = paged ? (page - 1) * pageSize : 0
  const canPrev = !running && page > 1
  const canNext = !running && (totalPages < 0 ? rows.length >= pageSize : page < totalPages)
  const totalText = total >= 0 ? t('共 {n} 条', { n: total.toLocaleString() }) : t('共 ? 条')

  const selected = editable?.selected ?? []
  const allSelected = rows.length > 0 && selected.length === rows.length
  const errorRows = editable ? Object.entries(editable.errors).filter(([, v]) => v) : []
  // 仅「数据有改动」（新增行/单元格修改）才算放弃更改可用；勾选待删除不算
  const hasRowChanges = !!editable && editable.rows.some((r) => r.isNew || Object.keys(r.dirty).length > 0)
  // 工具栏按钮不抢焦点：避免点击工具栏时被误判为「行焦点丢失」而提前保存。
  const keepFocus = (e: React.MouseEvent) => e.preventDefault()

  const doDelete = () => {
    if (!selected.length) return
    if (window.confirm(t('确定删除选中的 {n} 行吗？此操作不可撤销。', { n: selected.length }))) {
      void deleteSelectedRows()
    }
  }

  // 导出当前页数据为 Excel：列名取结果集 columns，行取当前显示值（含未保存的编辑）
  const doExportExcel = async () => {
    if (!result || !result.hasResult || !rows.length || exporting) return
    setExporting(true)
    setExportErr(null)
    try {
      const data = rows.map((r) => r.values)
      const r = await api.app.exportExcel(columns, data)
      if (!r.ok) {
        setExportErr(r.error ?? t('导出失败'))
        return
      }
    } catch (e: any) {
      setExportErr(e?.message ?? String(e))
    } finally {
      setExporting(false)
    }
  }

  // 转存 SQL：把勾选的行导出为 INSERT（字段可在弹窗内选择，默认全选）
  const openInsertExport = () => {
    if (!result?.hasResult || !selected.length) return
    setInsertOpen(true)
  }
  const selectedRows = rows.filter((r) => selected.includes(r.rid)).map((r) => r.values)

  /** 一键复制当前结果集（含表头，TSV 格式，可直接粘贴到 Excel） */
  const copyResult = async () => {
    if (!result?.hasResult || rows.length === 0) return
    const lines = [columns.join('\t')]
    for (const r of rows) {
      lines.push(columns.map((c) => String(cellText(r.values[c])).replace(/[\t\r\n]+/g, ' ')).join('\t'))
    }
    const text = lines.join('\n')
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try { document.execCommand('copy') } catch { /* 忽略 */ }
      document.body.removeChild(ta)
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="result-wrap">
      {bannerErr ? (
        <div className="result-error-banner">⚠ 错误：{bannerErr}{resultStale ? t('（已保留上一结果）') : ''}</div>
      ) : null}
      <div className="result-meta">
        {running ? (
          <span className="result-refresh loading">{t('刷新中…')}</span>
        ) : resultSql ? (
          <button
            className="btn ghost tiny result-refresh"
            title={t('重新执行当前查询，刷新表格数据（删除数据后可点击同步）')}
            onMouseDown={keepFocus}
            onClick={() => void refreshResult()}
          >{t('↻ 刷新')}</button>
        ) : null}
        <span className="muted small">
          {totalText}
        </span>
        {resultStale ? <span className="result-stale-tag" title={t('当前展示的是失败前保留的上一结果')}>{t('已失效')}</span> : null}
        {gridEditable || sort || frozenLeft.length || frozenRight.length || (result.hasResult && rows.length > 0) ? (
          <span className="grid-edit-bar">
            {result.hasResult && rows.length > 0 ? (
              <button className="pager-btn" onMouseDown={keepFocus} onClick={() => void copyResult()} title={paged && totalPages > 1 ? t('复制当前页数据（含表头，可直接粘贴到 Excel）') : t('复制当前结果集（含表头，可直接粘贴到 Excel）')}>
                {copied ? t('✓ 已复制') : paged && totalPages > 1 ? t('⧉ 复制当前页') : t('⧉ 复制')}
              </button>
            ) : null}
            {gridEditable && !editable?.saving ? (
              <button className="pager-btn" onMouseDown={keepFocus} onClick={addEditableRow} title={t('在最后一行下方新增数据行')}>{t('＋ 新增行')}</button>
            ) : null}
            {sort ? (
              <button className="sort-clear-btn" onMouseDown={keepFocus} onClick={() => void setSort(null)} title={t('取消当前列排序')}>{t('⇅ 取消排序')}</button>
            ) : null}
            {frozenLeft.length || frozenRight.length ? (
              <button className="sort-clear-btn" onMouseDown={keepFocus} onClick={doUnfreeze} title={t('取消所有冻结列')}>{t('⊘ 取消冻结')}</button>
            ) : null}
            {gridEditable && !editable?.saving && selected.length > 0 ? (
              <button className="pager-btn" onMouseDown={keepFocus} onClick={doDelete} title={t('删除勾选的行')}>✕ 删除（{selected.length}）</button>
            ) : null}
            {gridEditable && !editable?.saving && hasRowChanges ? (
              <button className="pager-btn" onMouseDown={keepFocus} onClick={() => void discardEdits()} title={t('放弃所有新增、修改并重新查询当前页')}>{t('↺ 放弃更改')}</button>
            ) : null}
          </span>
        ) : null}
      </div>
      {/* 表头筛选条（Navicat 风格）：展示/编辑筛选条件，条件由主进程注入 WHERE */}
      {isSqlConn(activeConn) && (filterOpen || filters.length) ? (
        <div className="filter-bar">
          <div className="filter-bar-head">
            <span className="filter-bar-title">{t('筛选')}</span>
            <span className="muted small">
              {filterOpen
                ? t('条件之间用「并且 / 或者」组合，顺序影响组合结果；点击「应用筛选」后对全部数据生效')
                : t('当前结果已按以下条件筛选')}
            </span>
            <span className="filter-bar-actions">
              {filterOpen ? (
                <>
                  <button className="pager-btn tiny" onClick={addDraftRule}>＋ {t('添加条件')}</button>
                  <button className="pager-btn tiny primary" onClick={doApplyFilter}>{t('应用筛选')}</button>
                  <button className="pager-btn tiny" onClick={doClearFilter}>{t('清除筛选')}</button>
                </>
              ) : (
                <button className="pager-btn tiny" onClick={() => openFilter()}>{t('编辑筛选')}</button>
              )}
            </span>
          </div>
          {filters.length && result?.filterApplied === false ? (
            <div className="filter-warn">{t('⚠ 该查询无法注入筛选条件，筛选未生效（可尝试用 SELECT 别名或单表查询）')}</div>
          ) : null}
          <div className="filter-rows">
            {(filterOpen ? draft : filters).map((r, i) => (
              filterOpen ? (
                <div className="filter-row" key={r.id}>
                  <input
                    type="checkbox"
                    checked={r.enabled}
                    onChange={(e) => patchDraftRule(r.id, { enabled: e.target.checked })}
                    title={t('启用该条件')}
                  />
                  {i > 0 ? (
                    <select
                      className="filter-join"
                      value={r.join}
                      onChange={(e) => patchDraftRule(r.id, { join: e.target.value as 'and' | 'or' })}
                      title={t('与前一条条件的组合方式')}
                    >
                      <option value="and">{t('并且')}</option>
                      <option value="or">{t('或者')}</option>
                    </select>
                  ) : null}
                  <select
                    className="filter-col"
                    value={r.column}
                    onChange={(e) => patchDraftRule(r.id, { column: e.target.value })}
                  >
                    {columns.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <select
                    className="filter-op"
                    value={r.op}
                    onChange={(e) => patchDraftRule(r.id, { op: e.target.value as FilterOp })}
                  >
                    {FILTER_OPS.map((op) => <option key={op} value={op}>{filterOpLabel(op)}</option>)}
                  </select>
                  {FILTER_NO_VALUE_OPS.has(r.op) ? (
                    <span className="filter-noval">{t('无需填写')}</span>
                  ) : FILTER_TWO_VALUE_OPS.has(r.op) ? (
                    <>
                      <input
                        className="filter-val"
                        value={r.value ?? ''}
                        placeholder={t('最小值')}
                        onChange={(e) => patchDraftRule(r.id, { value: e.target.value })}
                      />
                      <input
                        className="filter-val"
                        value={r.value2 ?? ''}
                        placeholder={t('最大值')}
                        onChange={(e) => patchDraftRule(r.id, { value2: e.target.value })}
                      />
                    </>
                  ) : (
                    <input
                      className="filter-val"
                      value={r.value ?? ''}
                      placeholder={FILTER_LIST_OPS.has(r.op) ? t('多个值用逗号分隔') : t('值')}
                      onChange={(e) => patchDraftRule(r.id, { value: e.target.value })}
                    />
                  )}
                  <button
                    className="filter-icon-btn"
                    disabled={i === 0}
                    onClick={() => moveDraftRule(r.id, -1)}
                    title={i === 0 ? t('已经是第一条') : t('上移')}
                  >↑</button>
                  <button
                    className="filter-icon-btn"
                    disabled={i === draft.length - 1}
                    onClick={() => moveDraftRule(r.id, 1)}
                    title={i === draft.length - 1 ? t('已经是最后一条') : t('下移')}
                  >↓</button>
                  <button className="filter-icon-btn danger" onClick={() => removeDraftRule(r.id)} title={t('移除条件')}>✕</button>
                </div>
              ) : (
                <div className="filter-row ro" key={r.id}>
                  <input type="checkbox" checked={r.enabled} disabled title={t('启用该条件')} />
                  <span className="filter-static-join">{i > 0 ? (r.join === 'or' ? t('或者') : t('并且')) : ''}</span>
                  <span className="filter-static-col" title={r.column}>{r.column}</span>
                  <span className="filter-static-op">{filterOpLabel(r.op)}</span>
                  <span className="filter-static-val">
                    {FILTER_NO_VALUE_OPS.has(r.op)
                      ? ''
                      : r.value2
                        ? `${r.value ?? ''} ~ ${r.value2}`
                        : (r.value ?? '')}
                  </span>
                  <button className="filter-icon-btn danger" onClick={() => removeAppliedRule(r.id)} title={t('移除条件')}>✕</button>
                </div>
              )
            ))}
          </div>
        </div>
      ) : null}

      <div className="grid-scroll">
        <table className="grid">
          <thead>
            <tr>
              {gridEditable ? (
                <th className="row-check" style={{ ...pinnedStyle(0, true), width: CHECKBOX_W, minWidth: CHECKBOX_W, maxWidth: CHECKBOX_W }}>
                  <input type="checkbox" checked={allSelected} onChange={() => toggleAllSelected()} title={t('选中本页所有行')} />
                </th>
              ) : null}
              <th className="row-num" style={{ ...pinnedStyle(gridEditable ? CHECKBOX_W : 0, true), width: ROWNUM_W, minWidth: ROWNUM_W, maxWidth: ROWNUM_W }}>#</th>
              {columns.map((c) => {
                const comment = commentMap.get(c)
                const sorted = sort?.column === c ? sort.dir : null
                const frozen = leftOffsets.has(c) || rightOffsets.has(c)
                const frozenDir = leftOffsets.has(c) ? 'frozen-left' : 'frozen-right'
                return (
                  <th key={c} className={(sorted ? 'sorted ' : '') + (frozen ? 'frozen-col ' + frozenDir + ' ' : '')} style={{ ...colStyle(c), ...frozenStyle(c, true) }}>
                    <span className="col-head">
                      <span className="col-name">{c}</span>
                      {sorted ? <span className="col-sort-indicator" title={sorted === 'asc' ? t('升序') : t('降序')}>{sorted === 'asc' ? '↑' : '↓'}</span> : null}
                      {comment ? (
                        <span className="col-comment" title={comment}>
                          {formatColumnComment(comment, commentLimitForWidth(columnWidths[c]))}
                        </span>
                      ) : null}
                      {!running ? (
                        <button
                          className={'col-sort-btn' + (menuCol === c ? ' open' : '')}
                          title={t('排序与筛选')}
                          aria-label={t('对列 {c} 排序', { c })}
                          onClick={(e) => openSortMenu(c, e)}
                        >⋯</button>
                      ) : null}
                    </span>
                    <span
                      className="col-resizer"
                      title={t('拖动调整列宽；双击恢复自动宽度')}
                      aria-label={t('调整列 {c} 的宽度', { c })}
                      onMouseDown={(e) => startResize(e, c)}
                    />
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const orig = rows.indexOf(r)
              const rowErr = editable?.errors[r.rid]
              return (
                <tr
                  key={r.rid}
                  className={`${r.isNew ? 'new-row' : ''}${rowErr ? ' error-row' : ''}`}
                  onBlurCapture={(e) => {
                    // 焦点在本行内部切换不保存；真正离开本行（relatedTarget 不在 tr 内）才提交
                    if (!gridEditable || editable?.saving) return
                    const next = e.relatedTarget as Node | null
                    if (next && e.currentTarget.contains(next)) return
                    void commitRow(r.rid)
                  }}
                >
                  {gridEditable ? (
                    <td className="row-check" style={{ ...pinnedStyle(0, false, orig % 2 === 1), width: CHECKBOX_W, minWidth: CHECKBOX_W, maxWidth: CHECKBOX_W }}>
                      <input
                        type="checkbox"
                        checked={selected.includes(r.rid)}
                        onChange={() => toggleRowSelected(r.rid)}
                        title={t('勾选以批量删除')}
                      />
                    </td>
                  ) : null}
                  <td className="row-num" style={{ ...pinnedStyle(gridEditable ? CHECKBOX_W : 0, false, orig % 2 === 1), width: ROWNUM_W, minWidth: ROWNUM_W, maxWidth: ROWNUM_W }}>{r.isNew ? '新' : rowBase + orig + 1}</td>
                  {columns.map((c) => {
                    const frozen = leftOffsets.has(c) || rightOffsets.has(c)
                    const frozenDir = leftOffsets.has(c) ? 'frozen-left' : 'frozen-right'
                    return (
                      <td
                        key={c}
                        className={(r.values[c] === null ? 'null ' : '') + (frozen ? 'frozen-col ' + frozenDir + ' ' : '')}
                        style={{ ...colStyle(c), ...frozenStyle(c, false, orig % 2 === 1) }}
                      >
                      {gridEditable ? (
                        <EditableCell
                          rid={r.rid}
                          column={c}
                          row={r}
                          editable
                          onActive={setEditableActiveRow}
                          onDraft={updateCellDraft}
                          onCancel={cancelCellEdit}
                          inputRef={cellInputRef}
                        />
                      ) : cellText(r.values[c])}
                    </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {errorRows.length ? (
        <div className="grid-edit-errors">
          {errorRows.map(([rid, err]) => (
            <div key={rid} className="result-err">⚠ {err.message}</div>
          ))}
        </div>
      ) : null}

      {result && result.hasResult ? (
        <div className="pager">
          {paged ? (
            <>
                      {canPrev ? (
                        <button className="pager-btn" title={t('上一页')} onClick={() => goToPage(page - 1)}>‹</button>
                      ) : null}
                      <span className="pager-info">第 {page} / {totalPages >= 0 ? totalPages : '?'} 页</span>
                      {canNext ? (
                        <button className="pager-btn" title={t('下一页')} onClick={() => goToPage(page + 1)}>›</button>
                      ) : null}
              <span className="pager-sep" />
              <label className="pager-jump">
                第
                <input
                  key={page}
                  className="pager-input"
                  type="number"
                  min={1}
                  max={totalPages >= 0 ? totalPages : undefined}
                  defaultValue={page}
                  title={t('输入页码后按回车或移开焦点跳转')}
                  disabled={running}
                  onBlur={(e) => {
                    const n = Number(e.target.value)
                    if (Number.isFinite(n) && n >= 1 && n !== page) goToPage(n)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      const n = Number((e.target as HTMLInputElement).value)
                      if (Number.isFinite(n) && n >= 1 && n !== page) goToPage(n)
                      else (e.target as HTMLInputElement).blur()
                    }
                  }}
                />
                页
              </label>
              <span className="pager-sep" />
              <label className="pager-jump">
                <select className="pager-select" value={pageSize} disabled={running} onChange={(e) => setPageSize(Number(e.target.value))}>
                  {PAGE_SIZE_OPTIONS.map((n) => (<option key={n} value={n}>{n} 条</option>))}
                </select>
              </label>
            </>
          ) : null}
          {running ? <span className="pager-loading">{t('加载中…')}</span> : null}
          <span className="pager-export-area">
            {isSqlConn(activeConn) && result?.hasResult && selected.length > 0 ? (
              <button
                className="pager-btn pager-export-btn"
                title={t('把勾选的行导出为 INSERT 语句（可选择字段，默认全选）')}
                onMouseDown={keepFocus}
                onClick={openInsertExport}
              >⇄ 转存 SQL（{selected.length}）</button>
            ) : null}
            {!exporting && rows.length ? (
              <button
                className="pager-btn pager-export-btn"
                title={paged ? t('导出当前页数据为 Excel（.xlsx）') : t('导出当前结果数据为 Excel（.xlsx）')}
                onClick={() => void doExportExcel()}
              >{t('⬇ 导出 Excel')}</button>
            ) : null}
            {exportErr ? <span className="pager-export-err" title={exportErr}>{exportErr}</span> : null}
          </span>
        </div>
      ) : null}

      {/* 表头排序菜单（fixed 定位，避免被表格 overflow 裁切） */}
      {menuCol ? (
        <div
          className="col-sort-menu"
          style={{
            left: Math.min(menuPos.x, typeof window !== 'undefined' ? window.innerWidth - 210 : menuPos.x),
            top: Math.min(menuPos.y, typeof window !== 'undefined' ? window.innerHeight - 340 : menuPos.y)
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button className="col-sort-item" onClick={() => doSort('asc')}>
            <span className="sort-ico asc">≡<span className="sort-arrow">↑</span></span>
            <span>{t('升序排序')}</span>
          </button>
          <button className="col-sort-item" onClick={() => doSort('desc')}>
            <span className="sort-ico desc">≡<span className="sort-arrow">↓</span></span>
            <span>{t('降序排序')}</span>
          </button>
          {isSqlConn(activeConn) ? (
            <button className="col-sort-item" onClick={() => openFilter(menuCol ?? undefined)}>
              <span className="sort-ico filter">⌲</span>
              <span>{t('筛选')}</span>
            </button>
          ) : null}
          <div className="col-sort-sep" />
          <button className="col-sort-item" onClick={doFreezeLeft}>
            <span className="sort-ico freeze">⇤</span>
            <span>{t('冻结当前列（含前面所有列）')}</span>
          </button>
          <button className="col-sort-item" onClick={doFreezeRight}>
            <span className="sort-ico freeze">⇥</span>
            <span>{t('冻结当前列（含后面所有列）')}</span>
          </button>
        </div>
      ) : null}

      {/* 轻量提示：即将实现，敬请等待 */}
      {toast ? <div className="grid-toast">{toast}</div> : null}

      {insertOpen && (
        <ExportInsertModal
          columns={columns}
          rows={selectedRows}
          dbType={normalizeDbType(activeConn?.type || '')}
          defaultTable={guessTableFromSql(resultSql || '')}
          connId={activeConn?.id}
          onClose={() => setInsertOpen(false)}
        />
      )}
    </div>
  )
}
