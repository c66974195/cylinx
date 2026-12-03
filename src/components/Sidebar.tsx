import { useState, type MouseEvent, type ReactNode } from 'react'
import { useStore } from '../store'
import { DB_TYPE_INFO, type ConnectionProfile, type DbType, type TableSchema } from '../types'
import { TableContextMenu } from './TableContextMenu'
import { FieldContextMenu } from './FieldContextMenu'
import { TableEditorModal } from './TableEditorModal'
import { RenameModal } from './RenameModal'
import { SqlPreviewModal } from './SqlPreviewModal'
import { copyToClipboard } from '../util'
import { t, t as tr } from '../i18n'

/** 旧数据可能缺省 type，展示时兜底为 MySQL */
function typeLabel(c: ConnectionProfile): string {
  return DB_TYPE_INFO[(c.type as DbType) || 'mysql']?.label || 'MySQL'
}

/** 侧栏数据库类型徽标：短标识 + 配色 tone（样式见 .tone-*） */
const DB_BADGE: Record<DbType, { short: string; tone: string }> = {
  mysql: { short: 'My', tone: 'mysql' },
  postgresql: { short: 'Pg', tone: 'pg' },
  sqlserver: { short: 'Ms', tone: 'mssql' },
  oracle: { short: 'Or', tone: 'oracle' },
  redis: { short: 'Rd', tone: 'redis' },
  mongodb: { short: 'Mg', tone: 'mongo' }
}
function badgeFor(c: ConnectionProfile) {
  return DB_BADGE[(c.type as DbType) || 'mysql'] ?? DB_BADGE.mysql
}

/** 侧栏统一线性图标，避免 emoji 在不同系统下风格不一致 */
function Icon({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}
const IconPlus = ({ size = 13 }: { size?: number }) => (
  <Icon size={size}><path d="M8 3v10M3 8h10" /></Icon>
)
const IconRefresh = ({ size = 12 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M13 8a5 5 0 1 1-1.6-3.7" />
    <path d="M13 2.6V5h-2.4" />
  </Icon>
)
const IconTable = ({ size = 13 }: { size?: number }) => (
  <Icon size={size}>
    <rect x="2.2" y="2.6" width="11.6" height="10.8" rx="1.6" />
    <path d="M2.2 6.2h11.6M6.4 6.2v7.2" />
  </Icon>
)
const IconDatabase = ({ size = 13 }: { size?: number }) => (
  <Icon size={size}>
    <ellipse cx="8" cy="3.6" rx="5.3" ry="2" />
    <path d="M2.7 3.6v8.8c0 1.1 2.4 2 5.3 2s5.3-.9 5.3-2V3.6" />
    <path d="M2.7 8c0 1.1 2.4 2 5.3 2s5.3-.9 5.3-2" />
  </Icon>
)
const IconChevron = ({ size = 11 }: { size?: number }) => (
  <Icon size={size}><path d="m6.2 3.5 4.3 4.5-4.3 4.5" /></Icon>
)
const IconKey = ({ size = 11 }: { size?: number }) => (
  <Icon size={size}>
    <circle cx="5.3" cy="10.5" r="2.5" />
    <path d="m7.2 8.7 5.6-5.5M10.7 5.3l1.6 1.6M9.1 6.9l1.6 1.6" />
  </Icon>
)
const IconEdit = ({ size = 13 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M11.3 2.9 13.1 4.7 5.8 12H4v-1.8z" />
    <path d="m10 4.2 1.8 1.8" />
  </Icon>
)
const IconTrash = ({ size = 13 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M3.4 4.6h9.2M6.3 4.6V3h3.4v1.6" />
    <path d="m5 4.6.6 8.1c0 .5.4.8.9.8h3c.5 0 .9-.3.9-.8l.6-8.1" />
    <path d="M7 7.1v3.8M9 7.1v3.8" />
  </Icon>
)
const IconPower = ({ size = 12 }: { size?: number }) => (
  <Icon size={size}>
    <path d="M8 2.4v5" />
    <path d="M4.6 4.9a5 5 0 1 0 6.8 0" />
  </Icon>
)
function IconGrip({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <circle cx="4" cy="2.6" r="1" /><circle cx="8" cy="2.6" r="1" />
      <circle cx="4" cy="6" r="1" /><circle cx="8" cy="6" r="1" />
      <circle cx="4" cy="9.4" r="1" /><circle cx="8" cy="9.4" r="1" />
    </svg>
  )
}

export function Sidebar() {
  const active = useStore((s) => s.activeConn)
  const tables = useStore((s) => s.tables)
  const selected = useStore((s) => s.selectedTable)
  const tableInfo = useStore((s) => s.tableInfo)
  const selectTable = useStore((s) => s.selectTable)
  const queryTableAll = useStore((s) => s.queryTableAll)
  const disconnect = useStore((s) => s.disconnect)
  const openConnectModal = useStore((s) => s.openConnectModal)
  const connections = useStore((s) => s.connections)
  const loadConnections = useStore((s) => s.loadConnections)
  const deleteConnection = useStore((s) => s.deleteConnection)
  const connectSaved = useStore((s) => s.connectSaved)
  const dbPickerOpen = useStore((s) => s.dbPickerOpen)
  const databases = useStore((s) => s.databases)
  const selectDatabase = useStore((s) => s.selectDatabase)

  // 表操作状态：编辑表 / 重命名 / 转存 SQL
  const getTableSchema = useStore((s) => s.getTableSchema)
  const renameTable = useStore((s) => s.renameTable)
  const applyTableSchema = useStore((s) => s.applyTableSchema)
  const exportTableSql = useStore((s) => s.exportTableSql)
  const previewTableExport = useStore((s) => s.previewTableExport)
  const saveTableSqlFile = useStore((s) => s.saveTableSqlFile)

  const [editorOpen, setEditorOpen] = useState(false)
  /** 正在编辑的表名（独立状态，避免菜单关闭时被清空导致弹窗不渲染） */
  const [editorTable, setEditorTable] = useState<string | null>(null)
  const [editorLoading, setEditorLoading] = useState(false)
  const [editorSchema, setEditorSchema] = useState<TableSchema | null>(null)
  const [editorError, setEditorError] = useState<string | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<string | null>(null)
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameErr, setRenameErr] = useState<string | null>(null)
  const [sqlOpen, setSqlOpen] = useState(false)
  const [sqlBusy, setSqlBusy] = useState(false)
  const [sqlText, setSqlText] = useState<string | null>(null)
  const [sqlRows, setSqlRows] = useState(0)
  const [sqlErr, setSqlErr] = useState<string | null>(null)
  const [sqlTitle, setSqlTitle] = useState('')
  /** 预览只包含部分数据：是否有更多、表总行数 */
  const [sqlHasMore, setSqlHasMore] = useState(false)
  const [sqlTotalRows, setSqlTotalRows] = useState(-1)
  /** 当前转存模式（保存完整脚本时用） */
  const [sqlMode, setSqlMode] = useState<'structure' | 'structure-data' | 'data'>('structure')
  /** 当前转存的表名 */
  const [sqlTable, setSqlTable] = useState('')

  /** 表右键菜单：记录目标表与位置（仅 SQL 类数据库可用） */
  const [ctxTable, setCtxTable] = useState<{ table: string; x: number; y: number } | null>(null)

  /** 字段右键菜单：记录目标字段与位置 */
  const [ctxField, setCtxField] = useState<{ field: string; x: number; y: number } | null>(null)

  const openTableMenu = (e: MouseEvent<HTMLDivElement>, t: string) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxTable({ table: t, x: e.clientX, y: e.clientY })
  }
  const closeTableMenu = () => setCtxTable(null)

  const openFieldMenu = (e: MouseEvent<HTMLDivElement>, field: string) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxField({ field, x: e.clientX, y: e.clientY })
  }
  const closeFieldMenu = () => setCtxField(null)

  const isSqlDb = active ? DB_TYPE_INFO[(active.type as DbType) || 'mysql']?.sql === true : false

  /** 打开编辑表并加载完整结构 */
  const openEditor = async (table: string) => {
    setEditorTable(table)
    setEditorOpen(true)
    setEditorLoading(true)
    setEditorSchema(null)
    setEditorError(null)
    try {
      const schema = await getTableSchema(table)
      if (!schema) {
        setEditorError(t('无法读取该表的结构信息'))
        return
      }
      setEditorSchema(schema)
    } catch (e: any) {
      setEditorError(e?.message ?? String(e))
    } finally {
      setEditorLoading(false)
    }
  }

  const submitEditor = async (before: TableSchema, after: TableSchema) => {
    const table = editorTable
    if (!table) throw new Error(t('未找到要编辑的表'))
    const r = await applyTableSchema(table, before, after)
    if (!r.ok) throw new Error(r.error ?? t('应用变更失败'))
    // 保存成功后弹窗保持打开，不能依赖 onClose 刷新侧栏，这里主动刷新表结构
    useStore.getState().refreshTables()
  }

  /** 转存 SQL：structure=仅结构；structure-data=结构+数据；data=仅数据 */
  const doExport = async (table: string, mode: 'structure' | 'structure-data' | 'data') => {
    if (!table) return
    const suffix =
      mode === 'data' ? t('（仅数据）') : mode === 'structure-data' ? t('（结构和数据）') : t('（仅结构）')
    setSqlOpen(true)
    setSqlBusy(true)
    setSqlText(null)
    setSqlRows(0)
    setSqlErr(null)
    setSqlHasMore(false)
    setSqlTotalRows(-1)
    setSqlMode(mode)
    setSqlTable(table)
    setSqlTitle(t('转存 SQL · {table}{suffix}', { table, suffix }))
    try {
      // 只生成预览（前 N 条），完整脚本在用户点「保存 SQL 文件」时才分批写盘
      const r = await previewTableExport(table, mode)
      if (!r.ok) {
        setSqlErr(r.error ?? t('生成失败'))
        return
      }
      setSqlText(r.sql ?? '')
      setSqlRows(r.rowCount ?? 0)
      setSqlTotalRows(r.totalRows ?? -1)
      setSqlHasMore(r.hasMore ?? false)
    } catch (e: any) {
      setSqlErr(e?.message ?? String(e))
    } finally {
      setSqlBusy(false)
    }
  }

  /** 重命名 */
  const submitRename = async (table: string, newName: string) => {
    if (!table) throw new Error(t('未找到要重命名的表'))
    setRenameBusy(true)
    setRenameErr(null)
    try {
      const r = await renameTable(table, newName)
      if (!r.ok) {
        setRenameErr(r.error ?? t('重命名失败'))
        throw new Error(r.error ?? t('重命名失败'))
      }
    } finally {
      setRenameBusy(false)
    }
  }

  // 拖拽源高亮：拖动时对应项变淡，提示已抓起
  const [dragKey, setDragKey] = useState('')

  // 连接右键菜单：记录选中连接与菜单位置
  const [ctxConn, setCtxConn] = useState<ConnectionProfile | null>(null)
  const [ctxPos, setCtxPos] = useState({ x: 0, y: 0 })

  const openCtxMenu = (e: MouseEvent, c: ConnectionProfile) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxConn(c)
    setCtxPos({ x: e.clientX, y: e.clientY })
  }
  const closeCtxMenu = () => setCtxConn(null)

  /** 分组标题：图标 + 名称 + 计数，右侧可选刷新 */
  const sectionHead = (label: string, count: number, icon: ReactNode, onRefresh?: () => void) => (
    <div className="schema-head">
      <span className="schema-title">
        {icon}
        {label}
        <span className="schema-count">{count}</span>
      </span>
      {onRefresh && (
        <button className="btn ghost tiny sb-refresh" onClick={onRefresh} title={t('刷新{label}列表', { label })}>
          <IconRefresh size={11} />
          刷新
        </button>
      )}
    </div>
  )

  return (
    <div className="sidebar">
      <div className="sidebar-head">
        <div className="conn-label">
          <IconDatabase size={12} />
          {t('连接')}
          <span className="sb-count">{connections.length}</span>
        </div>
        <div className="sidebar-head-actions">
          <button className="icon-btn" title={t('新建连接')} onClick={() => openConnectModal(null)}>
            <IconPlus size={14} />
          </button>
        </div>
      </div>

      <div className="conn-list">
        {connections.length === 0 && (
          <div className="sb-empty">
            <span className="sb-empty-icon"><IconDatabase size={19} /></span>
            <span className="sb-empty-text">{t('还没有保存的连接')}</span>
            <span className="sb-empty-hint">{t('点击右上角 ＋ 新建连接')}</span>
          </div>
        )}
        {connections.map((c) => {
          const isActive = active?.id === c.id
          const badge = badgeFor(c)
          return (
            <div
              key={c.id}
              className={'conn-item' + (isActive ? ' active' : '')}
              onClick={() => {
                if (!isActive) connectSaved(c)
              }}
              onContextMenu={(e) => openCtxMenu(e, c)}
              title={t('{name} · {type} {host}:{port}（右键编辑）', { name: c.name, type: typeLabel(c), host: c.host, port: c.port })}
            >
              <span className={'conn-badge tone-' + badge.tone}>
                {badge.short}
                <i className={'conn-dot' + (isActive ? ' online' : '')} />
              </span>
              <span className="conn-main">
                <span className="conn-name">{c.name}</span>
                <span className="conn-sub">{c.host}:{c.port}</span>
              </span>
              <span className={'conn-type' + (isActive ? ' live' : '')}>
                {isActive ? t('当前') : typeLabel(c)}
              </span>
              <button
                type="button"
                className="conn-del"
                title={t('删除连接配置')}
                onClick={async (e) => {
                  e.stopPropagation()
                  await deleteConnection(c.id)
                  await loadConnections()
                }}
              >
                <IconTrash size={12} />
              </button>
            </div>
          )
        })}
      </div>

      {active && (
        <div className="conn-status">
          <span className="conn-status-pulse" />
          <div className="conn-status-row">
            <span className="conn-status-label">已连接 · {typeLabel(active)}</span>
            <span className="conn-db" title={dbPickerOpen ? t('请选择数据库') : active.database || active.host}>
              {dbPickerOpen ? t('请选择数据库') : active.database || active.host}
            </span>
          </div>
          <button className="btn ghost tiny conn-disconnect" onClick={disconnect} title={t('断开当前连接')}>
            <IconPower size={11} />
            断开
          </button>
        </div>
      )}

      {/* 未指定默认数据库：先展示可打开的数据库列表，选择后再加载表 */}
      {active && dbPickerOpen && (
        <>
          {sectionHead(t('数据库'), databases.length, <IconDatabase size={12} />, () => useStore.getState().loadDatabases())}
          <div className="table-list">
            {databases.length === 0 && (
              <div className="sb-empty sb-empty-inline">
                <span className="sb-empty-icon"><IconDatabase size={18} /></span>
                <span className="sb-empty-text">{t('正在读取数据库列表…')}</span>
              </div>
            )}
            {databases.map((d) => (
              <div
                key={d}
                className="table-item db-item"
                onClick={() => selectDatabase(d)}
                title={t('打开数据库 {name}', { name: d })}
              >
                <span className="db-icon"><IconDatabase size={13} /></span>
                <span className="table-name">{d}</span>
                <span className="table-arrow"><IconChevron size={11} /></span>
              </div>
            ))}
          </div>
        </>
      )}

      {/* 已选定数据库：展示表列表 */}
      {active && !dbPickerOpen && (
        <>
          {sectionHead(t('表'), tables.length, <IconTable size={12} />, () => useStore.getState().refreshTables())}
          <div className="table-list">
            {tables.length === 0 && (
              <div className="sb-empty sb-empty-inline">
                <span className="sb-empty-icon"><IconTable size={18} /></span>
                <span className="sb-empty-text">{t('当前数据库暂无表')}</span>
              </div>
            )}
            {tables.map((t) => (
              <div
                key={t}
                className={'table-item' + (selected === t ? ' active' : '') + (dragKey === 't:' + t ? ' dragging' : '') + (ctxTable?.table === t ? ' context-active' : '')}
                onClick={() => selectTable(t)}
                onDoubleClick={() => { if (isSqlDb) void queryTableAll(t) }}
                onContextMenu={isSqlDb ? (e) => openTableMenu(e, t) : undefined}
                title={`${t}${isSqlDb ? tr('（双击：查询全部数据；右键：编辑表 / 转存 SQL / 重命名）') : tr('（可拖动到提示词输入框）')}`}
                draggable
                onDragStart={(e) => {
                  setDragKey('t:' + t)
                  // 表名拖入提示词：用反引号包裹，兼容关键字与特殊字符
                  e.dataTransfer.setData('text/cylinx-token', `\`${t}\``)
                  e.dataTransfer.effectAllowed = 'copy'
                }}
                onDragEnd={() => setDragKey('')}
              >
                <span className="table-icon"><IconTable size={12} /></span>
                <span className="table-name">{t}</span>
                <span className="table-grip"><IconGrip size={11} /></span>
              </div>
            ))}
          </div>
        </>
      )}

      {!active && (
        <>
          {sectionHead(t('表'), 0, <IconTable size={12} />)}
          <div className="table-list">
            <div className="sb-empty sb-empty-inline">
              <span className="sb-empty-icon"><IconPower size={18} /></span>
              <span className="sb-empty-text">{t('连接后显示表结构')}</span>
              <span className="sb-empty-hint">{t('点击上方连接即可展开')}</span>
            </div>
          </div>
        </>
      )}

      {tableInfo && (
        <div className="table-detail">
          <div className="table-detail-head">
            <span className="table-detail-icon"><IconTable size={13} /></span>
            <span className="table-detail-name" title={tableInfo.table}>{tableInfo.table}</span>
            <span className="table-detail-comment" title={tableInfo.comment || t('无表注释')}>
              {tableInfo.comment || t('无表注释')}
            </span>
          </div>
          <div className="detail-subhead">
            字段
            <span className="schema-count">{tableInfo.columns.length}</span>
            <span className="detail-drag-hint">{t('拖入提示词')}</span>
          </div>
          <div className="col-list">
            {tableInfo.columns.map((c) => (
              <div
                className={'col-row' + (ctxField?.field === c.name ? ' context-active' : '')}
                key={c.name}
                onContextMenu={(e) => openFieldMenu(e, c.name)}
                title={t('{name}（右键：复制字段名）', { name: c.name })}
              >
                <div className="col-line">
                  <span
                    className={'col-name' + (dragKey === 'c:' + c.name ? ' dragging' : '')}
                    draggable
                    title={t('{name}（可拖动到提示词输入框）', { name: c.name })}
                    onDragStart={(e) => {
                      setDragKey('c:' + c.name)
                      // 字段名拖入提示词：用反引号包裹
                      e.dataTransfer.setData('text/cylinx-token', `\`${c.name}\``)
                      e.dataTransfer.effectAllowed = 'copy'
                    }}
                    onDragEnd={() => setDragKey('')}
                  >
                    <span className={'col-marker' + (c.key ? ' key' : '')}>
                      {c.key ? <IconKey size={11} /> : <span className="col-marker-dot" />}
                    </span>
                    <span className="col-label">{c.name}</span>
                  </span>
                  <span className="col-meta">
                    {c.key && (
                      <span className="col-key" title={t('索引类型：{key}', { key: c.key })}>
                        {c.key === 'PRI' ? 'PK' : c.key}
                      </span>
                    )}
                    <span className="col-type" title={c.type}>{c.type}</span>
                  </span>
                </div>
                {c.comment && <div className="col-comment" title={c.comment}>{c.comment}</div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 连接右键菜单 */}
      {ctxConn && (
        <>
          <div className="ctx-overlay" onClick={closeCtxMenu} onContextMenu={(e) => { e.preventDefault(); closeCtxMenu() }} />
          <div className="ctx-menu" style={{ left: ctxPos.x, top: ctxPos.y }} onClick={(e) => e.stopPropagation()}>
            <div className="ctx-title" title={ctxConn.name}>{ctxConn.name}</div>
            <div
              className="ctx-item"
              onClick={() => {
                const c = ctxConn
                closeCtxMenu()
                openConnectModal(c)
              }}
            >
              <IconEdit size={13} />
              编辑连接
            </div>
            <div className="ctx-sep" />
            <div
              className="ctx-item danger"
              onClick={async () => {
                const c = ctxConn
                closeCtxMenu()
                await deleteConnection(c.id)
                await loadConnections()
              }}
            >
              <IconTrash size={13} />
              删除连接
            </div>
          </div>
        </>
      )}
    {/* 表右键菜单 */}
      {ctxTable && (
        <TableContextMenu
          table={ctxTable.table}
          x={ctxTable.x}
          y={ctxTable.y}
          onClose={closeTableMenu}
          action={{
            onEdit: (t) => openEditor(t),
            onExport: (t, withData) => doExport(t, withData),
            onCopy: (t) => {
              void copyToClipboard(t)
            },
            onRename: (t) => {
              setRenameTarget(t)
              setRenameOpen(true)
              setRenameErr(null)
            }
          }}
        />
      )}

      {/* 字段右键菜单 */}
      {ctxField && (
        <FieldContextMenu
          field={ctxField.field}
          x={ctxField.x}
          y={ctxField.y}
          onClose={closeFieldMenu}
        />
      )}

      {/* 编辑表 */}
      {editorOpen && editorTable && (
        <TableEditorModal
          open={editorOpen}
          table={editorTable}
          dbType={(active?.type as DbType) || 'mysql'}
          schema={editorSchema}
          loading={editorLoading}
          error={editorError}
          onClose={() => {
            setEditorOpen(false)
            setEditorTable(null)
            setEditorSchema(null)
            setEditorError(null)
            // 关闭后刷新侧栏表结构展示
            useStore.getState().refreshTables()
          }}
          onSubmit={submitEditor}
          onRevert={() => editorSchema && setEditorSchema(JSON.parse(JSON.stringify(editorSchema)))}
        />
      )}

      {/* 重命名 */}
      <RenameModal
        open={renameOpen}
        table={renameTarget}
        busy={renameBusy}
        error={renameErr}
        onClose={() => {
          setRenameOpen(false)
          setRenameTarget(null)
          setRenameErr(null)
        }}
        onSubmit={(newName) => submitRename(renameTarget ?? '', newName)}
      />

      {/* 转存 SQL 预览 */}
      <SqlPreviewModal
        open={sqlOpen}
        title={sqlTitle}
        sql={sqlText}
        rowCount={sqlRows}
        busy={sqlBusy}
        error={sqlErr}
        hasMore={sqlHasMore}
        totalRows={sqlTotalRows}
        table={sqlTable}
        mode={sqlMode}
        onClose={() => setSqlOpen(false)}
      />
    </div>
  )
}
