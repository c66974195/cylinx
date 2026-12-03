import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { t } from '../i18n'

interface Props {
  /** 结果集字段（按结果顺序） */
  columns: string[]
  /** 选中行的数据（每行为列名 → 值） */
  rows: Array<Record<string, any>>
  /** 目标库类型（用于选择引用符） */
  dbType: string
  /** 从查询 SQL 解析出的默认表名（可修改） */
  defaultTable: string
  /** 当前连接 id（用于读取目标表结构，按列类型格式化日期） */
  connId?: string
  onClose: () => void
}

/** 按数据库类型给标识符加引用符 */
function quoteIdent(dbType: string, name: string): string {
  if (dbType === 'sqlserver') return `[${name}]`
  if (dbType === 'mysql') return `\`${name}\``
  return `"${name}"`
}

/** 把 JS Date 按数据库日期/时间类型格式化为 'YYYY-MM-DD HH:mm:ss' */
function formatDateValue(d: Date, type: string): string {
  const p = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  const t = type.toLowerCase()
  if (t.includes('date') && !t.includes('time') && !t.includes('timestamp') && !t.includes('datetime')) return date
  if (t.includes('time') && !t.includes('date') && !t.includes('timestamp') && !t.includes('datetime')) return time
  return `${date} ${time}`
}

/** 把单元格值转成 SQL 字面量；日期类型按列类型格式化 */
function sqlLiteral(v: any, colType = ''): string {
  if (v === null || v === undefined) return 'NULL'
  if (v instanceof Date) return `'${formatDateValue(v, colType)}'`
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  if (typeof v === 'boolean') return v ? '1' : '0'
  // 前端常见的 Date 字符串（如 'Fri Nov 20 2026 13:56:10 GMT+0800 (中国标准时间)'）
  // 只有在列类型明确是日期/时间时才尝试转换，避免误伤普通字符串
  if (colType && /^(date|time|datetime|timestamp)/i.test(colType) && typeof v === 'string') {
    const parsed = Date.parse(v)
    if (Number.isFinite(parsed)) return `'${formatDateValue(new Date(parsed), colType)}'`
  }
  return `'${String(v).replace(/'/g, "''")}'`
}

/** 从查询 SQL 里猜一个默认目标表名（失败则空） */
export function guessTableFromSql(sql: string): string {
  const m = /\bfrom\s+([`"[]?)([\w.$-]+)\1/i.exec(sql || '')
  if (!m) return ''
  const name = m[2]
  // 过滤掉子查询别名之类的常见噪音
  if (!name || /^(select|dual)$/i.test(name)) return ''
  return name
}

/**
 * 转存 SQL（INSERT）弹窗：
 * - 字段可勾选，默认全选；
 * - 目标表名默认取查询的表，可修改；
 * - 实时生成 INSERT 预览，可复制或保存为 .sql 文件。
 */
export function ExportInsertModal({ columns, rows, dbType, defaultTable, connId, onClose }: Props) {
  const [picked, setPicked] = useState<string[]>(columns)
  const [table, setTable] = useState(defaultTable)
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 目标表的列类型（小写），用于把日期值按列类型格式化 */
  const [colTypes, setColTypes] = useState<Record<string, string>>({})

  // 读取目标表结构：按真实列类型生成日期/时间字面量
  useEffect(() => {
    const t = table.trim()
    if (!connId || !t) { setColTypes({}); return }
    let alive = true
    api.db.getTableSchema(connId, t).then((r) => {
      if (!alive || !r.ok || !r.data) return
      const types: Record<string, string> = {}
      for (const c of r.data.columns) types[c.name.toLowerCase()] = c.type || ''
      setColTypes(types)
    }).catch(() => {})
    return () => { alive = false }
  }, [connId, table])

  const allPicked = picked.length === columns.length

  const sql = useMemo(() => {
    const t = table.trim()
    if (!t || picked.length === 0 || rows.length === 0) return ''
    const cols = picked.map((c) => quoteIdent(dbType, c)).join(', ')
    const values = rows
      .map((r) => `(${picked.map((c) => sqlLiteral(r[c], colTypes[c.toLowerCase()] || '')).join(', ')})`)
      .join(',\n')
    return `INSERT INTO ${quoteIdent(dbType, t)}\n(${cols}) VALUES\n${values};`
  }, [table, picked, rows, dbType, colTypes])

  const toggle = (c: string) =>
    setPicked((p) => (p.includes(c) ? p.filter((x) => x !== c) : [...p, c]))

  const toggleAll = () => setPicked(allPicked ? [] : columns)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sql)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setErr(t('复制失败，请手动全选预览区内容'))
    }
  }

  const save = async () => {
    setSaving(true)
    setErr(null)
    try {
      const r = await api.app.saveTextFile(sql, `insert-${table.trim() || 'data'}.sql`)
      if (!r.ok) setErr(r.error ?? t('保存失败'))
    } catch (e: any) {
      setErr(e?.message ?? String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal modal-editor export-insert" onClick={(e) => e.stopPropagation()}>
        <div className="editor-head">
          <div className="editor-title-wrap">
            <span className="editor-title">{t('转存 SQL（INSERT）')}</span>
            <span className="editor-table-name">{rows.length} 行 · {columns.length} 列</span>
          </div>
          <button className="icon-btn editor-close" onClick={onClose} title={t('关闭')}>✕</button>
        </div>

        <div className="editor-toolbar">
          <label className="export-field">
            <span>{t('目标表')}</span>
            <input
              type="text"
              value={table}
              placeholder={t('必填，例如 new_table')}
              onChange={(e) => setTable(e.target.value)}
            />
          </label>
          <span className="toolbar-sep" />
          <button className="btn ghost small" onClick={toggleAll} title={t('全选 / 全不选')}>
            {allPicked ? t('全不选') : t('全选')}
          </button>
          <span className="muted small">导出字段（{picked.length}/{columns.length}，默认全选）</span>
        </div>

        <div className="export-fields">
          {columns.map((c) => (
            <label key={c} className="export-field-chip">
              <input
                type="checkbox"
                checked={picked.includes(c)}
                onChange={() => toggle(c)}
              />
              <span title={c}>{c}</span>
            </label>
          ))}
        </div>

        <textarea className="export-sql" readOnly value={sql} placeholder={t('填写目标表名后生成 INSERT 语句')} />

        {err && <div className="form-err">{err}</div>}

        <div className="modal-actions">
          {sql ? (
            <button className="btn ghost" onClick={() => void copy()}>{t('复制')}</button>
          ) : null}
          {sql && !saving ? (
            <button className="btn primary" onClick={() => void save()}>
              保存为 .sql
            </button>
          ) : null}
          <button className="btn ghost" onClick={onClose}>{t('关闭')}</button>
          {copied && <span className="muted small">{t('已复制到剪贴板')}</span>}
        </div>
      </div>
    </div>
  )
}
