/**
 * 查询结果分页改写（主进程内部使用，纯逻辑，无原生驱动依赖，两端共用）。
 *
 * 目标：用户在编辑器里写的原始 SELECT 保持不变（编辑器不回写、界面不展示改写后的
 * SQL）。翻页时主进程按当前连接的数据库方言，把这条 SELECT 即时改造成两条语句：
 *   1) COUNT 语句 —— 统计满足条件的总行数（用于总页数 / 跳页）；
 *   2) 分页语句 —— 只取当前页的 pageSize 行（真正的数据库层分页，避免把整张表
 *      一次性拉到渲染进程导致大结果集把 App 拖垮）。
 *
 * 改写后的语句只在 db.ts 内部执行，绝不回传前端展示。
 *
 * 方言：
 *   - MySQL / PostgreSQL : SELECT ... LIMIT <size> OFFSET <offset>
 *   - SQL Server(2012+)  : SELECT ... ORDER BY ... OFFSET <offset> ROWS FETCH NEXT <size> ROWS ONLY
 *   - Oracle(12c+)       : SELECT ... OFFSET <offset> ROWS FETCH NEXT <size> ROWS ONLY
 */

import type { DbType } from './dialect'
import { quoteIdent } from './dialect'
import { splitSqlStatements, stripLeadingComments } from './sqlSplit'
import type { FilterRule } from '../src/types'

/** 表头排序状态：升序 / 降序。null 表示无排序，按 SQL 默认顺序 */
export interface SortState {
  column: string
  dir: 'asc' | 'desc'
}

type ScanState = 'code' | 'single' | 'double' | 'backtick' | 'bracket' | 'lineComment' | 'blockComment'

/**
 * 把 SQL 里的字符串字面量、带引号标识符、注释内容替换成等长空格（换行保留），
 * 使其上可以安全地用正则定位关键字，而不误伤字符串里的 'order by' / 'limit' 等文本。
 */
export function maskLiterals(sql: string, opts: { hashComments?: boolean } = {}): string {
  const out = sql.split('')
  const hashComments = opts.hashComments !== false
  let state: ScanState = 'code'
  const blank = (i: number) => { if (i >= 0 && i < out.length && out[i] !== '\n') out[i] = ' ' }
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    const n = sql[i + 1]
    if (state === 'lineComment') {
      blank(i)
      if (c === '\n') state = 'code'
      continue
    }
    if (state === 'blockComment') {
      blank(i)
      if (c === '*' && n === '/') { blank(i + 1); state = 'code'; i++ }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'backtick' || state === 'bracket') {
      blank(i)
      // MySQL 单/双引号字符串支持反斜杠转义
      if (state === 'single' || state === 'double') {
        if (c === '\\' && i + 1 < sql.length) { blank(i + 1); i++; continue }
      }
      const close = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : ']'
      if (c === close) {
        // '' / "" / `` 是转义的引号字符，不结束字符串
        if (n === close) { blank(i + 1); i++; continue }
        state = 'code'
      }
      continue
    }
    // ---- code ----
    if (c === "'") { state = 'single'; blank(i); continue }
    if (c === '"') { state = 'double'; blank(i); continue }
    if (c === '`') { state = 'backtick'; blank(i); continue }
    if (c === '[') { state = 'bracket'; blank(i); continue }
    if (hashComments && c === '#') { state = 'lineComment'; blank(i); continue }
    if (c === '-' && n === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2]))) {
      state = 'lineComment'; blank(i); blank(i + 1); i++; continue
    }
    // /*! ... */ 是可执行版本注释，视为代码保留
    if (c === '/' && n === '*' && sql[i + 2] !== '!') {
      state = 'blockComment'; blank(i); blank(i + 1); i++; continue
    }
  }
  return out.join('')
}

function hashOpts(type: DbType) {
  return { hashComments: type === 'mysql' }
}

/**
 * 在 maskLiterals 的基础上，把括号内部（子查询 / 窗口函数 OVER(...) / IN (...) 等）
 * 的字符也一并空白化，只保留最顶层的代码。
 *
 * 用途：LIMIT / OFFSET / ORDER BY 这类分页关键字只能作用于最外层查询。若用普通
 * maskLiterals 的结果直接做正则定位，窗口函数 `ROW_NUMBER() OVER (ORDER BY x)` 和
 * 子查询 `(SELECT ... ORDER BY y)` 里的 ORDER BY 会被误当成最外层，导致 COUNT 语句
 * 被从中间截断（如 `... OVER ()`），COUNT 执行失败 → total=-1 → 界面显示「共 ? 条」。
 * 括号字符本身保留，维持与原始 SQL 的索引对齐。
 */
export function maskTopLevel(sql: string, opts: { hashComments?: boolean } = {}): string {
  const out = maskLiterals(sql, opts).split('')
  let depth = 0
  for (let i = 0; i < out.length; i++) {
    const c = out[i]
    if (c === '(') { depth++; continue }
    if (c === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth > 0 && c !== '\n') out[i] = ' '
  }
  return out.join('')
}

function trimTerminator(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '').trim()
}

/**
 * 去掉 SQL 末尾的行注释（`-- ...` / `# ...`，含其前的空白与可能的换行）。
 * 派生表 COUNT 会把 `)` 拼在 SQL 之后，若原 SQL 以行尾注释结尾，`)` 会被注释吞掉，
 * 造成语法错误。这里在改写前先剥掉尾注释；字符串字面量里的 `--` 不受影响
 * （maskLiterals 已把字符串内容空白化，用它判断注释位置）。
 */
export function stripTrailingLineComment(sql: string, type: DbType): string {
  let state: ScanState = 'code'
  let cut = -1
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    const n = sql[i + 1]
    if (state === 'single' || state === 'double' || state === 'backtick' || state === 'bracket') {
      if (state === 'single' || state === 'double') {
        if (c === '\\' && i + 1 < sql.length) { i++; continue }
      }
      const close = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : ']'
      if (c === close) {
        if (n === close) { i++; continue }
        state = 'code'
      }
      continue
    }
    if (state === 'lineComment' || state === 'blockComment') {
      if (state === 'lineComment' && c === '\n') state = 'code'
      if (state === 'blockComment' && c === '*' && n === '/') { state = 'code'; i++ }
      continue
    }
    if (c === "'") { state = 'single'; continue }
    if (c === '"') { state = 'double'; continue }
    if (c === '`') { state = 'backtick'; continue }
    if (c === '[') { state = 'bracket'; continue }
    if (type === 'mysql' && c === '#') {
      // 尾注释判定：从 '#' 到结尾再无「换行后的实质 SQL」
      const tail = sql.slice(i + 1)
      const nl = tail.indexOf('\n')
      if (nl < 0 || /^\s*$/.test(tail.slice(nl))) { cut = i; break }
      state = 'lineComment'; continue
    }
    if (c === '-' && n === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2]))) {
      const tail = sql.slice(i + 2)
      const nl = tail.indexOf('\n')
      if (nl < 0 || /^\s*$/.test(tail.slice(nl))) { cut = i; break }
      state = 'lineComment'; i++; continue
    }
    if (c === '/' && n === '*') { state = 'blockComment'; i++; continue }
  }
  if (cut < 0) return sql
  return sql.slice(0, cut).replace(/\s+$/, '')
}

/** 去掉用户 SQL 里已有的分页子句（LIMIT / OFFSET / FETCH），保留 ORDER BY */
export function stripPagination(sql: string, type: DbType): string {
  const masked = maskTopLevel(sql, hashOpts(type))
  const re = /\b(limit|offset|fetch)\b/gi
  let cut = -1
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) {
    cut = cut < 0 ? m.index : Math.min(cut, m.index)
  }
  if (cut < 0) return trimTerminator(sql)
  return trimTerminator(sql.slice(0, cut))
}

/** 在去掉分页子句的基础上再去掉最外层 ORDER BY（用于 COUNT 查询） */
export function stripOrderBy(sql: string, type: DbType): string {
  const base = stripPagination(sql, type)
  const masked = maskTopLevel(base, hashOpts(type))
  const re = /\border\s+by\b/gi
  let cut = -1
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) cut = m.index // 取最后一个（最外层）
  if (cut < 0) return base
  return trimTerminator(base.slice(0, cut))
}

/**
 * 给 SQL 注入表头排序：去掉最外层已有 ORDER BY，再追加 ORDER BY <引号列> ASC|DESC。
 * 列名来自结果集列名（可能是别名），用方言引号包裹避免关键字/特殊字符引发语法错误。
 * sort 为空时返回原 SQL（仅去掉结尾分号）。
 */
export function applySort(sql: string, sort: SortState | null | undefined, type: DbType): string {
  if (!sort || !sort.column) return sql.trim().replace(/;+\s*$/, '').trim()
  const base = stripOrderBy(sql, type)
  const col = quoteIdent(type, sort.column)
  const dir = sort.dir === 'desc' ? 'DESC' : 'ASC'
  return `${base} ORDER BY ${col} ${dir}`
}

/** SQL Server: 去掉 SELECT TOP n（与 OFFSET/FETCH 不能共存） */
function stripTop(sql: string, type: DbType): string {
  if (type !== 'sqlserver') return sql
  return trimTerminator(
    sql.replace(/^(\s*select\s+(?:distinct\s+)?)\s*top\s+\(?\s*\d+\s*\)?\s*(?:percent\s*)?(?:with\s+ties\s*)?/i, '$1')
  )
}

export interface PaginatedSql {
  dataSql: string
  countSql: string
  /**
   * 备选 COUNT：当派生表 COUNT 因「重复列名 / 别名作用域」失败时重试。
   * 直接对 FROM 之后的部分计数，不做 SELECT 投影，从而绕开派生表列名约束。
   * 与 countSql 相同则无需重试。
   */
  countSqlFallback: string
  /** 筛选条件是否真正注入（集合运算等场景会跳过） */
  filterApplied?: boolean
}

/**
 * 构造「不套派生表」的 COUNT：从最外层 FROM 起截取，去掉 SELECT 投影列。
 * 典型用途：`SELECT * FROM t1, t2` 的派生表会报 Duplicate column name，
 * 而 `SELECT COUNT(*) FROM t1, t2` 正常。
 */
export function buildFallbackCountSql(sql: string, type: DbType): string {
  const base = stripTop(stripOrderBy(stripTrailingLineComment(sql, type), type), type)
  const masked = maskTopLevel(base, hashOpts(type))
  const m = /\bfrom\b/i.exec(masked)
  if (!m) return ''
  const tail = base.slice(m.index)
  return `SELECT COUNT(*) AS __cylinx_total ${tail}`
}

/** 需要填写值的筛选操作符（其余为空值/列表类，无需输入） */
const VALUELESS_OPS = new Set(['is_null', 'not_null', 'is_empty', 'not_empty'])

/** 生成单条筛选条件的 SQL 表达式（列名按方言加引号，值按字面量转义） */
function ruleExpr(rule: FilterRule, type: DbType): string | null {
  const col = quoteIdent(type, rule.column)
  const v = (rule.value ?? '').trim()
  switch (rule.op) {
    case '=':
      return `${col} = ${literal(v)}`
    case '!=':
      return `${col} <> ${literal(v)}`
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `${col} ${rule.op} ${literal(v)}`
    case 'contains':
      return likeContains(col, v, type)
    case 'not_contains':
      return `NOT (${likeContains(col, v, type)})`
    case 'starts_with':
      return likeStarts(col, v, type)
    case 'not_starts_with':
      return `NOT (${likeStarts(col, v, type)})`
    case 'ends_with':
      return likeEnds(col, v, type)
    case 'not_ends_with':
      return `NOT (${likeEnds(col, v, type)})`
    case 'is_null':
      return `${col} IS NULL`
    case 'not_null':
      return `${col} IS NOT NULL`
    case 'is_empty':
      return `(${col} IS NULL OR ${col} = '')`
    case 'not_empty':
      return `(${col} IS NOT NULL AND ${col} <> '')`
    case 'between': {
      const v2 = (rule.value2 ?? '').trim()
      if (!v || !v2) return null
      return `${col} BETWEEN ${literal(v)} AND ${literal(v2)}`
    }
    case 'not_between': {
      const v2 = (rule.value2 ?? '').trim()
      if (!v || !v2) return null
      return `NOT (${col} BETWEEN ${literal(v)} AND ${literal(v2)})`
    }
    case 'in_list':
    case 'not_in_list': {
      const list = splitList(v)
      if (!list.length) return null
      const inExpr = `${col} IN (${list.map((x) => literal(x)).join(', ')})`
      return rule.op === 'not_in_list' ? `NOT (${inExpr})` : inExpr
    }
    default:
      return null
  }
}

/** 字面量：纯数字按数字处理，其余按字符串转义（单引号翻倍，跨方言安全） */
function literal(v: string): string {
  if (/^[+-]?\d+(\.\d+)?$/.test(v)) return v
  return `'${String(v).replace(/'/g, "''")}'`
}

function splitList(v: string): string[] {
  return String(v ?? '')
    .split(/[,，;\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)
}

/** LIKE 通配符转义（仅 MySQL / PostgreSQL 走 LIKE 分支） */
function likeEscape(v: string): string {
  return v.replace(/[\\%_]/g, (c) => '\\' + c)
}

function likeContains(col: string, v: string, type: DbType): string {
  if (type === 'sqlserver') return `CHARINDEX(${literal(v)}, ${col}) > 0`
  if (type === 'oracle') return `INSTR(${col}, ${literal(v)}) > 0`
  return `${col} LIKE ${literal('%' + likeEscape(v) + '%')}`
}

function likeStarts(col: string, v: string, type: DbType): string {
  if (type === 'sqlserver') return `LEFT(${col}, ${String(v).length}) = ${literal(v)}`
  if (type === 'oracle') return `SUBSTR(${col}, 1, ${String(v).length}) = ${literal(v)}`
  return `${col} LIKE ${literal(likeEscape(v) + '%')}`
}

function likeEnds(col: string, v: string, type: DbType): string {
  if (type === 'sqlserver') return `RIGHT(${col}, ${String(v).length}) = ${literal(v)}`
  if (type === 'oracle') return `SUBSTR(${col}, -${String(v).length}) = ${literal(v)}`
  return `${col} LIKE ${literal('%' + likeEscape(v))}`
}

/** 组合多条筛选条件为 WHERE 表达式（首条 join 忽略；未启用或值为空且需要值的条件跳过） */
export function buildFilterWhere(filters: FilterRule[] | null | undefined, type: DbType): string {
  const rules = (filters ?? []).filter((f) => f && f.column && f.enabled !== false)
  if (!rules.length) return ''
  const parts: Array<{ expr: string; join: 'and' | 'or' }> = []
  for (const r of rules) {
    if (!VALUELESS_OPS.has(r.op) && !(r.value ?? '').trim() && !(r.value2 ?? '').trim()) continue
    const expr = ruleExpr(r, type)
    if (expr) parts.push({ expr: `(${expr})`, join: r.join })
  }
  if (!parts.length) return ''
  let out = parts[0].expr
  for (let i = 1; i < parts.length; i++) {
    out += ` ${parts[i].join === 'or' ? 'OR' : 'AND'} ${parts[i].expr}`
  }
  return out
}

/**
 * 把筛选条件以顶层 WHERE 形式注入用户 SQL（不改写集合运算查询）。
 * 注入点取「首个顶层子句关键字」之前；已有 WHERE 时用 AND 追加。
 */
export function applyFilters(
  sql: string,
  filters: FilterRule[] | null | undefined,
  type: DbType
): { sql: string; applied: boolean } {
  const where = buildFilterWhere(filters, type)
  if (!where) return { sql, applied: false }
  const cleaned = stripTrailingLineComment(sql, type)
  const masked = maskTopLevel(cleaned, hashOpts(type))
  const re = /\b(where|group\s+by|having|order\s+by|limit|offset|fetch|for\s+update|union|intersect|except)\b/gi
  const hits: Array<{ i: number; word: string }> = []
  let m: RegExpExecArray | null
  while ((m = re.exec(masked)) !== null) hits.push({ i: m.index, word: m[0].toLowerCase().replace(/\s+/g, ' ') })
  if (!hits.length) return { sql: `${cleaned} WHERE (${where})`, applied: true }
  const first = hits[0]
  // 集合运算（UNION / INTERSECT / EXCEPT）不改写：过滤条件作用域无法确定，交由调用方提示未生效
  if (/^(union|intersect|except)/.test(first.word)) return { sql: cleaned, applied: false }
  if (first.word.startsWith('where')) {
    const after = hits.find((h) => h.i > first.i)
    const cut = after ? after.i : cleaned.length
    // 整组条件加括号，避免 OR 条件改变原有 WHERE 的优先级
    return { sql: `${cleaned.slice(0, cut)} AND (${where}) ${cleaned.slice(cut)}`, applied: true }
  }
  return { sql: `${cleaned.slice(0, first.i)} WHERE (${where}) ${cleaned.slice(first.i)}`, applied: true }
}

/** 派生表包装：把筛选作用在查询输出上（可用 SELECT 别名），失败时回退注入式 */
function applyFilterWrapper(sql: string, filters: FilterRule[], type: DbType): string {
  const where = buildFilterWhere(filters, type)
  if (!where) return sql
  const cleaned = stripTrailingLineComment(sql, type)
  return `SELECT * FROM (${cleaned}) __cylinx_flt WHERE ${where}`
}

/**
 * 生成筛选改写候选 SQL（按优先级）：
 * 1) 顶层 WHERE 注入（贴近 Navicat 语义，不产生派生表）；
 * 2) 派生表包装（支持 SELECT 别名过滤）。
 * 执行方依次尝试，全部失败才报错。
 */
export function buildFilterVariants(
  sql: string,
  filters: FilterRule[] | null | undefined,
  type: DbType
): string[] {
  if (!filters || !filters.length) return []
  const out: string[] = []
  const injected = applyFilters(sql, filters, type)
  if (injected.applied) out.push(injected.sql)
  const wrapped = applyFilterWrapper(sql, filters, type)
  if (wrapped !== sql && !out.includes(wrapped)) out.push(wrapped)
  return out
}

/**
 * 把一条只读 SELECT 改造成分页取数 SQL + 计数 SQL。
 * @param sql 单条 SELECT（不含分号也可；筛选改写由 buildFilterVariants 先行处理）
 * @param type 数据库类型
 * @param offset 起始行（0 基）
 * @param limit 每页条数
 * @param sort 可选表头排序；注入后对全部数据排序（替换 SQL 已有 ORDER BY）
 */
export function buildPaginatedSql(
  sql: string,
  type: DbType,
  offset: number,
  limit: number,
  sort?: SortState | null
): PaginatedSql {
  const size = Math.max(1, Math.floor(limit) || 100)
  const start = Math.max(0, Math.floor(offset) || 0)
  // 尾行注释会吞掉拼接的 LIMIT/OFFSET 与 `)`，改写前先剥掉。
  const cleaned = stripTrailingLineComment(sql, type)
  // 先注入表头排序（覆盖原 ORDER BY），再做分页改写；COUNT 不需要排序。
  const orderedSql = sort ? applySort(cleaned, sort, type) : cleaned
  const base = stripPagination(orderedSql, type)
  const countBase = stripTop(stripOrderBy(cleaned, type), type)

  let dataSql: string
  switch (type) {
    case 'mysql':
    case 'postgresql':
      dataSql = `${base} LIMIT ${size} OFFSET ${start}`
      break
    case 'sqlserver': {
      const noTop = stripTop(base, type)
      const masked = maskTopLevel(noTop, hashOpts(type))
      // SQL Server 的 OFFSET/FETCH 必须有 ORDER BY；缺失时补一个稳定占位排序。
      // DISTINCT 查询不能对不在选择列表里的表达式排序，改用 ORDER BY 1（首列）。
      const hasOrder = /\border\s+by\b/i.test(masked)
      const isDistinct = /^\s*select\s+distinct\b/i.test(stripLeadingComments(masked, hashOpts(type).hashComments))
      const ordered = hasOrder
        ? noTop
        : `${noTop} ORDER BY ${isDistinct ? '1' : '(SELECT 0)'}`
      dataSql = `${ordered} OFFSET ${start} ROWS FETCH NEXT ${size} ROWS ONLY`
      break
    }
    case 'oracle':
      dataSql = `${base} OFFSET ${start} ROWS FETCH NEXT ${size} ROWS ONLY`
      break
    default:
      // 非 SQL 类型不应走到这里（调用方先判定），保守回退到 LIMIT/OFFSET
      dataSql = `${base} LIMIT ${size} OFFSET ${start}`
  }

  const countSql = `SELECT COUNT(*) AS __cylinx_total FROM (${countBase}) __cylinx_src`
  const countSqlFallback = buildFallbackCountSql(cleaned, type)
  return { dataSql, countSql, countSqlFallback }
}

/**
 * 判断一条查询是否可走数据库层分页：
 * - 仅 SQL 类数据库；
 * - 必须是单条语句（多语句脚本结果语义复杂，不分页）；
 * - 首关键字为 SELECT / WITH（只读查询）。
 */
export function isPageableQuery(sql: string, type: DbType, statements?: string[]): boolean {
  if (type === 'redis' || type === 'mongodb') return false
  const stmts = statements ?? splitSqlStatements(sql, hashOpts(type))
  if (stmts.length !== 1) return false
  const opts = hashOpts(type)
  return /^\s*(select|with)\b/i.test(stripLeadingComments(maskLiterals(stmts[0], opts), opts.hashComments))
}
