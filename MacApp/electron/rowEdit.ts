/**
 * 查询结果行编辑的纯逻辑（渲染层与主进程共用，两端工程保持一致）。
 *
 * 只开放「单表查询」：SELECT ... FROM 单表 [WHERE/ORDER/LIMIT]，不含 JOIN、
 * 子查询、UNION、聚合等；主表名取自 FROM 后第一个标识符。写操作 SQL 全部由
 * 这里生成，渲染层不拼接任何用户可控的标识符，避免 SQL 注入与误写。
 */
import type { DbType } from './dialect'
import { quoteIdent } from './dialect'
import type { TableSchema, ColumnSchema } from './tableSchema'
import { splitSqlStatements } from './sqlSplit'

// ---------------------------------------------------------------------------
// 单表查询判定
// ---------------------------------------------------------------------------

/**
 * 生成与原文「等长」的结构掩码：字符串内容、注释、带引号标识符内部全部替换成
 * 占位符 x，但保留每个字符的位置。这样既能用正则识别 SQL 结构关键字，又能
 * 用同样的下标从原文切出真实标识符（含 schema.table 与反引号表名）。
 */
export function maskSql(sql: string): string {
  const out = sql.split('')
  let i = 0
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = 'x'
  }
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch
      const start = i
      i++
      while (i < sql.length) {
        if (close === ']' && sql[i] === ']' && sql[i + 1] === ']') { i += 2; continue }
        if (ch === "'" && sql[i] === '\\' && i + 1 < sql.length) { i += 2; continue }
        if (sql[i] === close) { i++; break }
        i++
      }
      blank(start, i)
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const start = i
      while (i < sql.length && sql[i] !== '\n') i++
      blank(start, i)
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const start = i
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      if (i < sql.length) i += 2
      blank(start, i)
      continue
    }
    i++
  }
  return out.join('')
}

/** 从 FROM 后提取主表名（支持 schema.table、反引号/双引号/方括号） */
export function extractSingleTable(sql: string): string | null {
  const stmts = splitSqlStatements(sql)
  if (stmts.length !== 1) return null
  const masked = maskSql(stmts[0])
  if (!/^\s*(?:WITH\b[\s\S]*?\bSELECT\b|SELECT\b)/i.test(masked)) return null
  // 明确禁止的复杂结构：JOIN / 子查询 / UNION / 聚合 / 窗口函数
  if (/\b(JOIN|UNION|INTERSECT|EXCEPT|GROUP\s+BY|HAVING|WITH\s+ROLLUP|OVER\s*\()\b/i.test(masked)) return null
  if (/\bFROM\s*\(/.test(masked) || /\(\s*SELECT\b/i.test(masked)) return null
  if (/\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i.test(masked)) return null
  const m = /\bFROM\s+((?:(?:[A-Za-z0-9_$]+|`[^`]+`|"[^"]+"|\[[^\]]+\])\s*\.\s*)?(?:[A-Za-z0-9_$]+|`[^`]+`|"[^"]+"|\[[^\]]+\]))\b/i.exec(masked)
  if (!m) return null
  const raw = stmts[0].slice(m.index + m[0].indexOf(m[1]), m.index + m[0].indexOf(m[1]) + m[1].length)
  return raw.split('.').pop()!.replace(/[`"\[\]]/g, '').trim() || null
}

/** 是否为可编辑的单表查询（先按主表提取，再排除多表 FROM 逗号分隔） */
export function isSingleTableQuery(sql: string): boolean {
  const stmts = splitSqlStatements(sql)
  if (stmts.length !== 1) return false
  const masked = maskSql(stmts[0])
  const table = extractSingleTable(sql)
  if (!table) return false
  const fm = /\bFROM\s+([\s\S]+?)(?:\bWHERE\b|\bORDER\s+BY\b|\bLIMIT\b|\bOFFSET\b|\bFETCH\b|$)/i.exec(masked)
  if (fm && /,\s*[A-Za-z0-9_$`"\[\]]/.test(fm[1])) return false
  return true
}

// ---------------------------------------------------------------------------
// 列与表结构匹配
// ---------------------------------------------------------------------------

export interface MatchedColumn {
  /** 查询结果中的列名 */
  name: string
  /** 表结构中的真实列名（严格匹配与大小写不敏感匹配用） */
  dbName: string | null
  /** 该列是否可写（计算列/表里不存在的列不可写） */
  editable: boolean
}

/**
 * 按列名把查询结果映射到表结构。
 * 严格匹配优先，其次大小写不敏感；别名列（如 COUNT(*) AS c）匹配不到 → 不可写。
 */
export function matchColumns(resultColumns: string[], schema: TableSchema | null): MatchedColumn[] {
  const cols = schema?.columns ?? []
  const exact = new Set(cols.map((c) => c.name))
  const lower = new Map(cols.map((c) => [c.name.toLowerCase(), c.name]))
  return resultColumns.map((name) => {
    const dbName = exact.has(name) ? name : lower.get(name.toLowerCase()) ?? null
    return { name, dbName, editable: !!dbName }
  })
}

/** 定位主键列 / 唯一键列（按结果里实际存在的列取） */
export function identityColumns(matched: MatchedColumn[], schema: TableSchema | null): string[] {
  const present = (dbName: string) => matched.some((m) => m.dbName === dbName)
  const pks = (schema?.columns ?? []).filter((c) => c.primaryKey && present(c.name)).map((c) => c.name)
  if (pks.length) return pks
  for (const idx of schema?.indexes ?? []) {
    if (!idx.unique) continue
    if (idx.columns.every(present)) return idx.columns
  }
  return []
}

/** 有主键或唯一键；没有时只能靠全列匹配做保守 UPDATE */
export function canIdentifyRows(matched: MatchedColumn[], schema: TableSchema | null): boolean {
  return identityColumns(matched, schema).length > 0
}

// ---------------------------------------------------------------------------
// 值序列化与 DML 生成
// ---------------------------------------------------------------------------

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0')
}

/** Date 按本地墙上时间格式化，与 mysql2 读 DATETIME 的口径一致 */
function formatDate(d: Date): string {
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const ms = d.getMilliseconds()
  return ms ? `${base}.${pad(ms, 3)}` : base
}

/** 字符串输入尝试回填为 Date（避免 Date.toString() 形态写回数据库报错） */
function parseDateLike(v: string): Date | null {
  if (/^[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT/.test(v)) {
    const d = new Date(v)
    return isNaN(d.getTime()) ? null : d
  }
  if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?Z?$/.test(v)) {
    const d = new Date(v)
    return isNaN(d.getTime()) ? null : d
  }
  return null
}

const NUMERIC_TYPES = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|money|bit)$/i
const DATE_TYPES = /^(date|datetime|timestamp|time|year)$/i
const BOOL_TYPES = /^(bool|boolean)$/i

/** 按表结构类型把编辑框里的字符串转成合适的 SQL 值 */
export function coerceValue(raw: string | null, column: ColumnSchema | null): any {
  if (raw === null) return null
  const v = String(raw)
  if (v === '') return null
  const type = (column?.type ?? '').toLowerCase()
  if (DATE_TYPES.test(type)) {
    const d = parseDateLike(v)
    return d ? formatDate(d) : v
  }
  if (NUMERIC_TYPES.test(type)) {
    const n = Number(v)
    return isNaN(n) ? v : n
  }
  if (BOOL_TYPES.test(type)) {
    if (/^(true|1|yes|y)$/i.test(v)) return 1
    if (/^(false|0|no|n)$/i.test(v)) return 0
  }
  return v
}

/** 把任意 JS 值序列化为 SQL 字面量（含 NULL / Date / 布尔 / 字符串转义） */
export function sqlLiteral(v: any): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL'
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (v instanceof Date) return isNaN(v.getTime()) ? 'NULL' : `'${formatDate(v)}'`
  return `'${String(v).replace(/'/g, "''")}'`
}

/** 供 WHERE 使用的原始行值序列化（NULL 用 IS NULL，避免 NULL = NULL 恒假） */
function whereLiteral(v: any): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return String(v)
  if (v instanceof Date) return `'${formatDate(v)}'`
  return `'${String(v).replace(/'/g, "''")}'`
}

function eqClause(type: DbType, col: string, v: any): string {
  const q = quoteIdent(type, col)
  return v === null || v === undefined ? `${q} IS NULL` : `${q} = ${whereLiteral(v)}`
}

export interface UpdatePlan {
  /** 主键/唯一键列名（按结果里的列名） */
  keyNames: string[]
  /** 表结构里的真实列名 */
  keyDbNames: string[]
  /** 要写入的列（结果列名 → 表结构真实列名） */
  setPairs: { name: string; dbName: string; value: any }[]
  /** WHERE 使用的原始值（按结果列名索引） */
  whereValues: Record<string, any>
}

/**
 * 构造 UPDATE 计划。无主键/唯一键时退化为「所有可写列原值做 WHERE」，
 * 只有原值全部非空（IS NULL 也可）且至少有一列时才允许执行。
 */
export function buildUpdatePlan(
  type: DbType,
  table: string,
  schema: TableSchema | null,
  matched: MatchedColumn[],
  originalRow: Record<string, any>,
  changed: Record<string, any>,
  overrides?: Record<string, any>
): string | null {
  const setPairs: { name: string; dbName: string; value: any }[] = []
  for (const [name, value] of Object.entries(changed)) {
    const m = matched.find((x) => x.name === name)
    if (!m?.editable || !m.dbName) continue
    setPairs.push({ name, dbName: m.dbName, value })
  }
  if (!setPairs.length) return null
  const keys = identityColumns(matched, schema)
  const whereSource = { ...originalRow, ...(overrides ?? {}) }
  const wherePairs = keys.length
    ? keys.map((dbName) => {
        const m = matched.find((x) => x.dbName === dbName)!
        return { name: m.name, dbName, value: whereSource[m.name] }
      })
    : matched.filter((m) => m.editable && m.dbName).map((m) => ({ name: m.name, dbName: m.dbName!, value: whereSource[m.name] }))
  if (!wherePairs.length || wherePairs.some((p) => p.value === undefined)) return null
  const q = (n: string) => quoteIdent(type, n)
  const setSql = setPairs.map((p) => `${q(p.dbName)} = ${sqlLiteral(p.value)}`).join(', ')
  const whereSql = wherePairs.map((p) => eqClause(type, p.dbName, p.value)).join(' AND ')
  return `UPDATE ${q(table)} SET ${setSql} WHERE ${whereSql}`
}

/** 生成 INSERT：只写入有值的可写列；表结构里 NOT NULL 且无默认值的列必须给值 */
export function buildInsertSql(
  type: DbType,
  table: string,
  schema: TableSchema | null,
  matched: MatchedColumn[],
  values: Record<string, any>
): { sql: string | null; missing: string[] } {
  const pairs: { dbName: string; value: any }[] = []
  for (const m of matched) {
    if (!m.editable || !m.dbName) continue
    const v = values[m.name]
    if (v === undefined || v === null || v === '') continue
    pairs.push({ dbName: m.dbName, value: v })
  }
  const present = new Set(pairs.map((p) => p.dbName.toLowerCase()))
  const missing: string[] = []
  for (const c of schema?.columns ?? []) {
    if (c.primaryKey) continue // 主键多由自增/序列生成，不强制要求填值
    if (c.nullable || c.defaultValue !== null) continue
    if (!present.has(c.name.toLowerCase())) missing.push(c.name)
  }
  if (!pairs.length) return { sql: null, missing }
  const q = (n: string) => quoteIdent(type, n)
  const sql = `INSERT INTO ${q(table)} (${pairs.map((p) => q(p.dbName)).join(', ')}) VALUES (${pairs.map((p) => sqlLiteral(p.value)).join(', ')})`
  return { sql, missing }
}

/** 生成 DELETE：优先主键/唯一键，否则全列匹配 */
export function buildDeleteSql(
  type: DbType,
  table: string,
  schema: TableSchema | null,
  matched: MatchedColumn[],
  row: Record<string, any>
): string | null {
  const keys = identityColumns(matched, schema)
  const pairs = (keys.length
    ? keys.map((dbName) => matched.find((m) => m.dbName === dbName)!)
    : matched.filter((m) => m.editable && m.dbName)).filter(Boolean)
  if (!pairs.length || pairs.some((m) => row[m.name] === undefined)) return null
  const whereSql = pairs.map((m) => eqClause(type, m.dbName!, row[m.name])).join(' AND ')
  return `DELETE FROM ${quoteIdent(type, table)} WHERE ${whereSql}`
}

// ---------------------------------------------------------------------------
// 错误单元格定位与结果列派生
// ---------------------------------------------------------------------------

/**
 * 从数据库错误信息里推断出错列名，返回查询结果里的列名（大小写不敏感）。
 * 支持 MySQL `Unknown column 'x' in 'field list'`、PG `column "x" ...`、
 * SQL Server `Invalid column name 'x'`、Oracle `ORA-00904: "X": invalid identifier`、
 * 以及中文「字段 x / 列 x」。
 */
export function errorColumn(error: string, columns: string[]): string | null {
  const msg = String(error ?? '')
  const patterns = [
    /unknown\s+column\s+['"`\[]?([A-Za-z_][\w$]*)['"`\]]?/i,
    /invalid\s+column\s+name\s+['"`\[]?([A-Za-z_][\w$]*)['"`\]]?/i,
    /column\s+['"`\[]?([A-Za-z_][\w$]*)['"`\]]?\s+(?:does not exist|is of wrong type|not found)/i,
    /ORA-\d+:\s*['"`\[]?([A-Za-z_][\w$]*)['"`\]]?:\s*invalid identifier/i,
    /(?:字段|列)\s*['"`\[]?([A-Za-z_][\w$]*)['"`\]]?\s*(?:不存|错误|无效|不能|超出|太长)/i
  ]
  const found: string[] = []
  for (const re of patterns) {
    let m: RegExpExecArray | null
    const rx = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    while ((m = rx.exec(msg))) found.push(m[1])
  }
  for (const name of found) {
    const hit = columns.find((c) => c.toLowerCase() === name.toLowerCase())
    if (hit) return hit
  }
  return null
}

/** 查询 SELECT 列表的列名（简单投影），用于新增行临时补齐未查询的列 */
export function selectColumnNames(sql: string): string[] {
  const stmts = splitSqlStatements(sql)
  const masked = maskSql(stmts[0] ?? '')
  const m = /^\s*SELECT\s+([\s\S]*?)\s+FROM\b/i.exec(masked)
  if (!m) return []
  const raw = (stmts[0] ?? '').slice(m.index + m[0].indexOf(m[1]), m.index + m[0].lastIndexOf('FROM')).trim()
  if (raw === '*') return []
  const out: string[] = []
  for (const part of raw.split(',')) {
    const seg = part.trim()
    if (!seg || seg === '*') return []
    const as = /\s+AS\s+([A-Za-z_][\w$]*)\s*$/i.exec(seg) ?? /\s+([A-Za-z_][\w$]*)\s*$/i.exec(seg)
    if (as) out.push(as[1])
    else {
      const simple = /^(?:[A-Za-z_][\w$]*|`[^`]+`|"[^"]+"|\[[^\]]+\])(?:\s*\.\s*(?:[A-Za-z_][\w$]*|`[^`]+`|"[^"]+"|\[[^\]]+\]))?$/.test(seg)
      if (!simple) return []
      out.push(seg.split('.').pop()!.replace(/[`"\[\]]/g, ''))
    }
  }
  return out
}

/** 新增行时补齐查询未选中的列，使全列 WHERE / NOT NULL 校验可用 */
export function deriveDraftColumns(
  resultColumns: string[],
  selectColumns: string[],
  schema: TableSchema | null
): string[] {
  if (!schema) return resultColumns.slice()
  if (selectColumns.length && selectColumns.some((c) => !resultColumns.includes(c))) return resultColumns.slice()
  const cols = resultColumns.slice()
  for (const c of schema.columns) {
    if (!cols.includes(c.name)) cols.push(c.name)
  }
  return cols
}
