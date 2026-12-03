import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import type { ColumnSchema, ForeignKeySchema, IndexSchema, TableSchema } from '../types'
import { DB_TYPE_INFO, type DbType } from '../types'
import { alterTableSql } from '../../electron/tableSchema'
import { t } from '../i18n'

/** 可用的列类型清单（按方言归一的小写名，输入框允许自由输入） */
const COMMON_TYPES = [
  'int',
  'bigint',
  'smallint',
  'tinyint',
  'varchar',
  'char',
  'text',
  'longtext',
  'mediumtext',
  'decimal',
  'numeric',
  'float',
  'double',
  'date',
  'datetime',
  'timestamp',
  'time',
  'year',
  'json',
  'blob',
  'longblob',
  'bit'
]

const EMPTY_META = { comment: '', engine: '', tablespace: '', charset: '', collation: '' }

function emptyColumn(): ColumnSchema {
  return {
    name: '',
    type: 'varchar',
    length: '255',
    nullable: true,
    defaultValue: null,
    comment: '',
    primaryKey: false
  }
}

function emptyIndex(): IndexSchema {
  return { name: '', unique: false, columns: [] }
}

function emptyFk(): ForeignKeySchema {
  return { name: '', columns: [], refTable: '', refColumns: [] }
}

interface Props {
  open: boolean
  table: string | null
  dbType: DbType
  schema: TableSchema | null
  loading: boolean
  error: string | null
  onClose: () => void
  onSubmit: (before: TableSchema, after: TableSchema) => Promise<void>
  onRevert: () => void
}

type EditorTab = 'columns' | 'indexes' | 'foreignKeys' | 'options' | 'comment' | 'sql-preview'

export function TableEditorModal({
  open,
  table,
  dbType,
  schema,
  loading,
  error,
  onClose,
  onSubmit,
  onRevert
}: Props) {
  const [draft, setDraft] = useState<TableSchema | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [tab, setTab] = useState<EditorTab>('columns')
  const [savedOk, setSavedOk] = useState(false)
  // 字段多选：行高亮即选中；Shift 点击可连续选多个
  const [selectedCols, setSelectedCols] = useState<number[]>([])
  const lastSelectedRef = useRef<number | null>(null)

  const beforeRef = useRef<TableSchema | null>(null)
  const meta = draft?.meta ?? EMPTY_META
  const sqlLabel = DB_TYPE_INFO[dbType]?.sql === false ? t('命令') : 'SQL'

  // SQL 预览：基于「原始结构 → 当前草稿」实时生成即将执行的变更语句，
  // 与保存时主进程执行的 alterTableSql 是同一个纯函数，所见即所执行。
  const previewSql = useMemo(() => {
    if (!draft || !beforeRef.current) return []
    return alterTableSql(dbType, beforeRef.current, draft)
  }, [draft, dbType])

  useEffect(() => {
    if (schema && open) {
      const copy: TableSchema = JSON.parse(JSON.stringify(schema))
      setDraft(copy)
      beforeRef.current = copy
      setTab('columns')
      setSelectedCols([])
      lastSelectedRef.current = null
      setSaveErr(null)
      setSavedOk(false)
    }
  }, [schema, open])

  if (!open || !table) return null

  const patchDraft = (fn: (d: TableSchema) => Partial<TableSchema>) => {
    setSavedOk(false) // 再次编辑后清除上一次的「已应用变更」提示
    setDraft((d) => (d ? { ...d, ...fn(d) } : d))
  }

  const patchCol = (i: number, fn: (c: ColumnSchema) => Partial<ColumnSchema>) =>
    patchDraft((d) => ({
      columns: d.columns.map((c, idx) => (idx === i ? { ...c, ...fn(c) } : c))
    }))

  /** 添加字段：追加到末尾 */
  const addColumn = () => {
    if (!draft) return
    const at = draft.columns.length
    patchDraft((d) => ({ columns: [...d.columns, emptyColumn()] }))
    setSelectedCols([at])
    lastSelectedRef.current = at
  }

  /** 插入字段：在所有选中字段中最靠前的那一个之前插入 */
  const insertColumn = () => {
    if (!draft || selectedCols.length === 0) return
    const at = Math.min(...selectedCols)
    const cols = [...draft.columns]
    cols.splice(at, 0, emptyColumn())
    patchDraft(() => ({ columns: cols }))
    setSelectedCols([at])
    lastSelectedRef.current = at
  }

  /** 删除字段：删除所有高亮选中的字段 */
  const deleteColumns = () => {
    if (!draft || selectedCols.length === 0) return
    const removing = new Set(selectedCols)
    patchDraft((d) => ({ columns: d.columns.filter((_, idx) => !removing.has(idx)) }))
    setSelectedCols([])
    lastSelectedRef.current = null
  }

  const toggleSelect = (i: number, e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.closest('input,button,label,select,textarea')) return
    if (e.shiftKey && lastSelectedRef.current !== null) {
      const from = Math.min(lastSelectedRef.current, i)
      const to = Math.max(lastSelectedRef.current, i)
      const range = Array.from({ length: to - from + 1 }, (_, k) => from + k)
      setSelectedCols((prev) => Array.from(new Set([...prev, ...range])))
    } else if (e.metaKey || e.ctrlKey) {
      setSelectedCols((prev) => (prev.includes(i) ? prev.filter((x) => x !== i) : [...prev, i]))
    } else {
      setSelectedCols([i])
    }
    lastSelectedRef.current = i
  }

  const moveColumn = (i: number, dir: -1 | 1) =>
    patchDraft((d) => {
      const cols = [...d.columns]
      const j = i + dir
      if (j < 0 || j >= cols.length) return {}
      ;[cols[i], cols[j]] = [cols[j], cols[i]]
      setSelectedCols((prev) => prev.map((x) => (x === i ? j : x === j ? i : x)))
      return { columns: cols }
    })

  const patchIndex = (i: number, fn: (x: IndexSchema) => Partial<IndexSchema>) =>
    patchDraft((d) => ({
      indexes: d.indexes.map((x, idx) => (idx === i ? { ...x, ...fn(x) } : x))
    }))

  const patchFk = (i: number, fn: (x: ForeignKeySchema) => Partial<ForeignKeySchema>) =>
    patchDraft((d) => ({
      foreignKeys: d.foreignKeys.map((x, idx) => (idx === i ? { ...x, ...fn(x) } : x))
    }))

  const submit = async () => {
    if (!draft || !beforeRef.current) return
    const names = draft.columns.map((c) => c.name.trim())
    if (names.some((n) => !n)) {
      setSaveErr(t('存在未命名的字段，请填写名称'))
      return
    }
    if (new Set(names).size !== names.length) {
      setSaveErr(t('字段名重复，请检查'))
      return
    }
    if (!draft.table.trim()) {
      setSaveErr(t('表名不能为空'))
      return
    }
    setSaving(true)
    setSaveErr(null)
    try {
      await onSubmit(beforeRef.current, draft)
      // 保存成功后保持弹窗打开，便于继续编辑；把本次结果作为新的比对基准，
      // 避免再次保存时仍以旧结构计算 diff（会重复生成 ADD/DROP）。
      const saved = JSON.parse(JSON.stringify(draft)) as TableSchema
      beforeRef.current = saved
      setDraft(saved)
      setSelectedCols([])
      lastSelectedRef.current = null
      setSavedOk(true)
    } catch (e: any) {
      setSaveErr(e?.message ?? String(e))
    } finally {
      setSaving(false)
    }
  }

  const inputStyle: CSSProperties = {
    background: 'var(--bg3)',
    border: '1px solid var(--border)',
    borderRadius: 6,
    padding: '5px 8px',
    color: 'var(--text)',
    fontSize: 12,
    outline: 'none',
    width: '100%',
    boxSizing: 'border-box'
  }

  const tabs: Array<[EditorTab, string]> = [
    ['columns', t('字段 {n}', { n: draft?.columns.length ?? 0 })],
    ['indexes', t('索引 {n}', { n: draft?.indexes.length ?? 0 })],
    ['foreignKeys', t('外键 {n}', { n: draft?.foreignKeys.length ?? 0 })],
    ['options', t('选项')],
    ['comment', t('注释')],
    ['sql-preview', `${t('SQL 预览')} ${previewSql.length ? `(${previewSql.length})` : ''}`]
  ]

  return (
    <div className="modal-mask" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal modal-editor">
        <div className="editor-head">
          <div className="editor-title-wrap">
            <span className="editor-title">{t('编辑表')}</span>
            <span className="editor-table-name" title={table}>{table}</span>
            <span className="editor-db-badge">{DB_TYPE_INFO[dbType]?.label ?? dbType}</span>
          </div>
          <button className="icon-btn editor-close" onClick={onClose} title={t('关闭')}>
            ✕
          </button>
        </div>

        {loading || !draft ? (
          <div className="editor-loading">{t('正在读取表结构…')}</div>
        ) : (
          <>
            {/* 左上角功能按钮：保存 / 添加字段 / 插入字段 / 删除字段 */}
            <div className="editor-toolbar">
              {!saving ? (
                <button className="btn primary small" onClick={submit} title={t('保存所有修改')}>
                  保存
                </button>
              ) : null}
              <span className="toolbar-sep" />
              {tab === 'columns' ? (
                <>
                  <button
                    className="btn ghost small"
                    onClick={addColumn}
                    title={t('在字段列表末尾添加字段')}
                  >
                    添加字段
                  </button>
                  {selectedCols.length > 0 ? (
                    <>
                      <button
                        className="btn ghost small"
                        onClick={insertColumn}
                        title={t('在选中字段之前插入字段')}
                      >
                        插入字段
                      </button>
                      <button
                        className="btn ghost small danger-text"
                        onClick={deleteColumns}
                        title={t('删除所有高亮选中的字段')}
                      >
                        删除字段
                      </button>
                    </>
                  ) : null}
                </>
              ) : null}
              <span className="toolbar-hint">
                {tab === 'columns'
                  ? selectedCols.length > 0
                    ? t('已选 {n} 个字段', { n: selectedCols.length })
                    : t('点击选中字段，Ctrl/⌘ 多选，Shift 连续多选')
                  : ''}
              </span>
            </div>

            <div className="editor-tabs">
              {tabs.map(([key, label]) => (
                <button
                  key={key}
                  className={'editor-tab' + (tab === key ? ' active' : '')}
                  onClick={() => setTab(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="editor-body">
              {tab === 'columns' && (
                <div className="editor-col-table">
                  <div className="editor-col-head editor-col-grid">
                    <span>{t('名称')}</span>
                    <span>{t('类型')}</span>
                    <span>{t('长度')}</span>
                    <span>{t('默认值')}</span>
                    <span>{t('不是 Null')}</span>
                    <span>{t('主键')}</span>
                    <span>{t('注释')}</span>
                    <span>{t('顺序')}</span>
                  </div>
                  <div className="editor-col-list">
                    {draft.columns.map((c, i) => (
                      <div
                        className={
                          'editor-col-row editor-col-grid' +
                          (selectedCols.includes(i) ? ' selected' : '') +
                          (c.primaryKey ? ' pk' : '')
                        }
                        key={i}
                        onClick={(e) => toggleSelect(i, e)}
                        title={t('点击选中该字段；Ctrl/⌘ 点击多选，Shift 点击连续多选')}
                      >
                        <input
                          style={inputStyle}
                          value={c.name}
                          placeholder={t('字段名')}
                          onChange={(e) => patchCol(i, () => ({ name: e.target.value }))}
                        />
                        <input
                          style={inputStyle}
                          list="cylinx-types"
                          value={c.type}
                          placeholder={t('类型')}
                          onChange={(e) => patchCol(i, () => ({ type: e.target.value }))}
                        />
                        <input
                          style={inputStyle}
                          value={c.length}
                          placeholder={t('长度')}
                          onChange={(e) => patchCol(i, () => ({ length: e.target.value }))}
                        />
                        <input
                          style={inputStyle}
                          value={c.defaultValue ?? ''}
                          placeholder={t('默认值')}
                          onChange={(e) =>
                            patchCol(i, () => ({
                              defaultValue: e.target.value === '' ? null : e.target.value
                            }))
                          }
                        />
                        <label className="flag flag-center" title={t('不是 Null（勾选即为 NOT NULL）')}>
                          <input
                            type="checkbox"
                            checked={!c.nullable}
                            onChange={(e) => patchCol(i, () => ({ nullable: !e.target.checked }))}
                          />
                        </label>
                        <label className="flag flag-center pk-flag" title={t('主键')}>
                          <input
                            type="checkbox"
                            checked={c.primaryKey}
                            onChange={(e) => patchCol(i, () => ({ primaryKey: e.target.checked }))}
                          />
                        </label>
                        <input
                          style={inputStyle}
                          value={c.comment}
                          placeholder={t('注释')}
                          onChange={(e) => patchCol(i, () => ({ comment: e.target.value }))}
                        />
                        <div className="col-ops">
                          <button className="btn ghost tiny" title={t('上移')} onClick={() => moveColumn(i, -1)}>
                            ↑
                          </button>
                          <button className="btn ghost tiny" title={t('下移')} onClick={() => moveColumn(i, 1)}>
                            ↓
                          </button>
                        </div>
                      </div>
                    ))}
                    {draft.columns.length === 0 && (
                      <div className="editor-empty-hint">{t('暂无字段，点击左上角「添加字段」开始')}</div>
                    )}
                  </div>
                </div>
              )}

              {tab === 'indexes' && (
                <div className="editor-sub-list">
                  {draft.indexes.map((idx, i) => (
                    <div className="editor-sub-row" key={i}>
                      <input
                        style={inputStyle}
                        value={idx.name}
                        placeholder={t('索引名')}
                        onChange={(e) => patchIndex(i, () => ({ name: e.target.value }))}
                      />
                      <label className="flag" title={t('唯一索引')}>
                        <input
                          type="checkbox"
                          checked={idx.unique}
                          onChange={(e) => patchIndex(i, () => ({ unique: e.target.checked }))}
                        />
                        唯一
                      </label>
                      <div className="sub-cols">
                        {draft.columns.length > 0 &&
                          draft.columns.map((c) => (
                            <label
                              key={c.name}
                              className={'chip' + (idx.columns.includes(c.name) ? ' on' : '')}
                              title={c.name}
                            >
                              <input
                                type="checkbox"
                                checked={idx.columns.includes(c.name)}
                                onChange={(e) =>
                                  patchIndex(i, () => ({
                                    columns: e.target.checked
                                      ? [...idx.columns, c.name]
                                      : idx.columns.filter((x) => x !== c.name)
                                  }))
                                }
                              />
                              {c.name}
                            </label>
                          ))}
                      </div>
                      <button
                        className="btn ghost tiny danger-text"
                        onClick={() =>
                          patchDraft((d) => ({ indexes: d.indexes.filter((_, idx2) => idx2 !== i) }))
                        }
                      >
                        删除
                      </button>
                    </div>
                  ))}
                  <button
                    className="btn ghost small"
                    onClick={() =>
                      patchDraft((d) => ({ indexes: [...d.indexes, emptyIndex()] }))
                    }
                  >
                    ＋ 添加索引
                  </button>
                  {draft.indexes.length === 0 && (
                    <div className="editor-empty-hint">{t('暂无索引，点击下方按钮添加')}</div>
                  )}
                </div>
              )}

              {tab === 'foreignKeys' && (
                <div className="editor-sub-list">
                  {draft.foreignKeys.map((fk, i) => (
                    <div className="editor-sub-row" key={i}>
                      <input
                        style={inputStyle}
                        value={fk.name}
                        placeholder={t('约束名')}
                        onChange={(e) => patchFk(i, () => ({ name: e.target.value }))}
                      />
                      <input
                        style={inputStyle}
                        value={fk.refTable}
                        placeholder={t('引用表')}
                        onChange={(e) => patchFk(i, () => ({ refTable: e.target.value }))}
                      />
                      <div className="sub-cols">
                        <span className="sub-label">{t('本表列')}</span>
                        {draft.columns.map((c) => (
                          <label
                            key={c.name}
                            className={'chip' + (fk.columns.includes(c.name) ? ' on' : '')}
                          >
                            <input
                              type="checkbox"
                              checked={fk.columns.includes(c.name)}
                              onChange={(e) =>
                                patchFk(i, () => ({
                                  columns: e.target.checked
                                    ? [...fk.columns, c.name]
                                    : fk.columns.filter((x) => x !== c.name)
                                }))
                              }
                            />
                            {c.name}
                          </label>
                        ))}
                        <span className="sub-label">{t('引用列')}</span>
                        {draft.columns.map((c) => (
                          <label
                            key={'r-' + c.name}
                            className={'chip' + (fk.refColumns.includes(c.name) ? ' on' : '')}
                          >
                            <input
                              type="checkbox"
                              checked={fk.refColumns.includes(c.name)}
                              onChange={(e) =>
                                patchFk(i, () => ({
                                  refColumns: e.target.checked
                                    ? [...fk.refColumns, c.name]
                                    : fk.refColumns.filter((x) => x !== c.name)
                                }))
                              }
                            />
                            {c.name}
                          </label>
                        ))}
                      </div>
                      <button
                        className="btn ghost tiny danger-text"
                        onClick={() =>
                          patchDraft((d) => ({
                            foreignKeys: d.foreignKeys.filter((_, idx2) => idx2 !== i)
                          }))
                        }
                      >
                        删除
                      </button>
                    </div>
                  ))}
                  <button
                    className="btn ghost small"
                    onClick={() => patchDraft((d) => ({ foreignKeys: [...d.foreignKeys, emptyFk()] }))}
                  >
                    ＋ 添加外键
                  </button>
                  {draft.foreignKeys.length === 0 && (
                    <div className="editor-empty-hint">{t('暂无外键，点击下方按钮添加')}</div>
                  )}
                </div>
              )}

              {tab === 'options' && (
                <div className="editor-meta">
                  <div className="form-grid">
                    {dbType === 'mysql' && (
                      <>
                        <label>{t('存储引擎')}</label>
                        <input
                          style={inputStyle}
                          value={meta.engine}
                          placeholder={t('如 InnoDB / MyISAM')}
                          onChange={(e) =>
                            patchDraft((d) => ({ meta: { ...d.meta, engine: e.target.value } }))
                          }
                        />
                        <label>{t('字符集')}</label>
                        <input
                          style={inputStyle}
                          value={meta.charset}
                          placeholder={t('如 utf8mb4')}
                          onChange={(e) =>
                            patchDraft((d) => ({ meta: { ...d.meta, charset: e.target.value } }))
                          }
                        />
                        <label>{t('排序规则')}</label>
                        <input
                          style={inputStyle}
                          value={meta.collation}
                          placeholder={t('如 utf8mb4_general_ci')}
                          onChange={(e) =>
                            patchDraft((d) => ({ meta: { ...d.meta, collation: e.target.value } }))
                          }
                        />
                      </>
                    )}
                    <label>{t('表空间')}</label>
                    <input
                      style={inputStyle}
                      value={meta.tablespace}
                      placeholder={dbType === 'oracle' ? t('Oracle 表空间') : t('可选')}
                      onChange={(e) =>
                        patchDraft((d) => ({ meta: { ...d.meta, tablespace: e.target.value } }))
                      }
                    />
                  </div>
                  <div className="editor-meta-note">
                    {dbType === 'mysql'
                      ? t('MySQL 可直接修改引擎、字符集与排序规则；其它数据库的表空间修改会在保存时转为对应 DDL。')
                      : dbType === 'postgresql'
                        ? t('PostgreSQL 的表空间变更仅对新建表生效。')
                        : dbType === 'sqlserver'
                          ? t('当前版本的引擎/字符集选项不适用于 SQL Server。')
                          : t('Oracle 的表空间变更仅对新建表生效。')}
                  </div>
                </div>
              )}

              {tab === 'comment' && (
                <div className="editor-meta">
                  <div className="form-grid">
                    <label>{t('表注释')}</label>
                    <textarea
                      style={{ ...inputStyle, minHeight: 120, resize: 'vertical' }}
                      value={meta.comment}
                      placeholder={t('表级注释')}
                      onChange={(e) => patchDraft((d) => ({ meta: { ...d.meta, comment: e.target.value } }))}
                    />
                  </div>
                  <div className="editor-meta-note">
                    MySQL 以内联注释保存；PostgreSQL / Oracle 通过 COMMENT ON，SQL Server 通过扩展属性写入。
                  </div>
                </div>
              )}

              {tab === 'sql-preview' && (
                <div className="editor-sql-preview">
                  <div className="editor-sql-preview-note">
                    以下为保存时即将执行的 {sqlLabel}（按 {DB_TYPE_INFO[dbType]?.label ?? dbType} 方言生成），与点击「保存」实际执行的内容一致。
                  </div>
                  {previewSql.length === 0 ? (
                    <div className="editor-empty-hint">当前没有改动，无需执行 {sqlLabel}</div>
                  ) : (
                    <pre className="editor-sql-preview-code">
                      {previewSql.map((s, i) => `${i + 1}. ${s}`).join('\n\n')}
                    </pre>
                  )}
                </div>
              )}
            </div>

            <div className={'form-err' + (saveErr || error ? '' : ' ok')}>
              {saveErr || error || (savedOk ? t('已应用{label}变更', { label: sqlLabel }) : '')}
            </div>
            <div className="modal-actions">
            {!saving ? (
              <>
                <button className="btn ghost small" onClick={onRevert}>
                  还原修改
                </button>
                <button className="btn ghost small" onClick={onClose}>
                  取消
                </button>
              </>
            ) : null}
            </div>
          </>
        )}

        <datalist id="cylinx-types">
          {COMMON_TYPES.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        {/* 供父级识别当前是编辑哪张表 */}
        <span data-editor-table={table} hidden />
      </div>
    </div>
  )
}
