/**
 * SQL 静态诊断（纯逻辑、无外部依赖、可单测）
 * ---------------------------------------------------------------------------
 * 背景：用户手写 SQL 报错后交给大模型分析，旧实现只把真实表名/字段「附上」
 * 让模型自行判断，且仅在错误信息命中「表不存在」正则时才查结构。于是：
 *   - `SELECT id feom `e_early_warning`` 里的 FROM 拼错 → 主表提取失败 → 拿不到字段；
 *   - 语法类错误（near 'xxx'）不触发结构查询；
 *   - 模型往往只修最显眼的一处（feom→FROM），点「立即执行」又撞上
 *     `id` 字段不存在，反复返工。
 *
 * 本模块在调用模型【之前】，用确定性方式完成三件事：
 *   1) 容错提取 SQL 引用的所有表名（关键字拼错也能定位，如 feom/form）；
 *   2) 容错提取 SQL 引用的所有列名（排除关键字、函数、别名、字符串、数字）；
 *   3) 检测 SQL 关键字拼写错误，并与真实库结构比对，产出结构化「事实清单」。
 * 清单作为硬约束注入 prompt，要求模型一次性修完全部问题，且修正 SQL 只能
 * 使用真实存在的表与字段。
 */

export interface ColumnMeta {
  name: string
  type?: string
  comment?: string
}

export interface TableSchema {
  table: string
  columns: ColumnMeta[]
}

export interface DiagnosedTable {
  name: string
  exists: boolean
  /** 不存在时，数据库里最相似的真实表名 */
  similar: string[]
  columns: ColumnMeta[]
}

export interface DiagnosedColumn {
  name: string
  exists: boolean
  /** 不存在时，最相似的真实字段名 */
  similar: string[]
  /** 归属表（用于展示） */
  table: string
}

export interface SqlDiagnosis {
  keywordTypos: { wrong: string; correct: string }[]
  referencedTables: string[]
  referencedColumns: string[]
  tables: DiagnosedTable[]
  columns: DiagnosedColumn[]
  /** 是否至少拿到一张真实表的字段结构 */
  hasStructure: boolean
  /** 是否检出确定性问题（关键字/表/字段） */
  hasIssues: boolean
  /** 注入 prompt 的中文事实清单 */
  facts: string
}

interface Token {
  clean: string
  quoted: boolean
  start: number
  end: number
}

// ---------------------------------------------------------------------------
// 关键字集合
// ---------------------------------------------------------------------------

const STRUCTURE_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'DISTINCT',
  'UNION', 'ALL', 'ANY', 'SOME', 'EXISTS', 'INSERT', 'INTO', 'VALUES',
  'UPDATE', 'DELETE', 'SET', 'BY', 'ASC', 'DESC', 'CASE', 'WHEN', 'THEN',
  'ELSE', 'END', 'WITH', 'RECURSIVE', 'TOP', 'CREATE', 'ALTER', 'DROP',
  'TABLE', 'VIEW', 'INDEX', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES',
  'DEFAULT', 'CONSTRAINT', 'UNIQUE', 'CHECK', 'USING', 'OVER', 'PARTITION',
  'ROWS', 'RANGE', 'CURRENT', 'ROW', 'FOLLOWING', 'PRECEDING', 'UNBOUNDED',
  'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'TRUNCATE', 'REPLACE', 'IF',
  'TRUE', 'FALSE', 'DUAL', 'LATERAL', 'NATURAL', 'INTERSECT', 'EXCEPT',
  'RETURNING', 'CONFLICT', 'CASCADE', 'NULLS', 'FIRST', 'LAST', 'ONLY',
  'FOR', 'SHARE', 'MODE', 'LOCK', 'PROCEDURE', 'FUNCTION', 'TRIGGER',
  // 常见聚合 / 函数（避免被误当作列名）
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'CAST', 'CONVERT',
  'IFNULL', 'ISNULL', 'NULLIF', 'NOW', 'CURDATE', 'CURRENT_DATE',
  'DATE', 'DATE_FORMAT', 'STR_TO_DATE', 'YEAR', 'MONTH', 'DAY',
  'UPPER', 'LOWER', 'LENGTH', 'SUBSTRING', 'SUBSTR', 'CONCAT', 'TRIM',
  'LTRIM', 'RTRIM', 'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'ABS', 'MOD',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'NVL', 'DECODE',
  'TO_CHAR', 'TO_DATE', 'SYSDATE', 'GETDATE', 'LEN', 'ISNULL',
  'JSON_EXTRACT', 'GROUP_CONCAT', 'STRING_AGG', 'ARRAY_AGG'
]

const ALL_KEYWORDS = new Set(STRUCTURE_KEYWORDS)

/** 用于「编辑距离」模糊纠错的长结构关键字（拼写错误最常见的一类） */
const FUZZY_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'JOIN', 'DISTINCT', 'UNION', 'INSERT', 'UPDATE', 'DELETE', 'VALUES',
  'BETWEEN', 'DESCRIBE', 'TRUNCATE', 'REPLACE'
]

/** 显式拼写错误映射（覆盖编辑距离 >1 的高频错误，如 form） */
const TYPO_MAP: Record<string, string> = {
  feom: 'FROM', form: 'FROM', fom: 'FROM', frm: 'FROM', fromm: 'FROM',
  fro: 'FROM', froom: 'FROM', femo: 'FROM',
  slect: 'SELECT', selct: 'SELECT', selet: 'SELECT', sleect: 'SELECT',
  selcet: 'SELECT', slelct: 'SELECT', seelct: 'SELECT',
  wher: 'WHERE', wehre: 'WHERE', wheer: 'WHERE', whree: 'WHERE',
  whare: 'WHERE', weher: 'WHERE', wbere: 'WHERE',
  ordr: 'ORDER', oder: 'ORDER', orde: 'ORDER', orer: 'ORDER',
  gropu: 'GROUP', gorup: 'GROUP', groub: 'GROUP', gruop: 'GROUP',
  gourp: 'GROUP', grp: 'GROUP',
  havng: 'HAVING', havig: 'HAVING', hving: 'HAVING',
  limt: 'LIMIT', lmit: 'LIMIT', limti: 'LIMIT',
  joim: 'JOIN', jion: 'JOIN', joni: 'JOIN', jon: 'JOIN',
  lefe: 'LEFT', lfet: 'LEFT', rigth: 'RIGHT', rihgt: 'RIGHT',
  innner: 'INNER', iner: 'INNER', otuer: 'OUTER',
  distnct: 'DISTINCT', distict: 'DISTINCT', disticnt: 'DISTINCT',
  vaules: 'VALUES', valuse: 'VALUES', vlauses: 'VALUES',
  udpate: 'UPDATE', upate: 'UPDATE', updte: 'UPDATE',
  dlete: 'DELETE', delte: 'DELETE', deleet: 'DELETE',
  inset: 'INSERT', isert: 'INSERT',
  whith: 'WITH', wtih: 'WITH',
  betwen: 'BETWEEN', betweeen: 'BETWEEN',
  coulmn: 'COLUMN', clumn: 'COLUMN'
}

/**
 * 表引入关键字（其后第一个标识符视为表名）。
 * 注意刻意不含 DESC / DESCRIBE：ORDER BY x DESC 里的 DESC 是排序方向，
 * 若当作表引入词会把后面的 LIMIT / 列名误判成表名。
 */
const TABLE_INTROS = new Set([
  'FROM', 'JOIN', 'UPDATE', 'INTO', 'TABLE', 'TRUNCATE'
])

/** 子句起始关键字：用于避免把 WHERE / ORDER 等误判成表别名 */
const CLAUSE_STARTS = new Set([
  'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'JOIN', 'LEFT',
  'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'UNION', 'SET',
  'VALUES', 'AS', 'AND', 'OR', 'WITH', 'RETURNING', 'USING', 'WHEN',
  'SELECT', 'FROM', 'INTO', 'TABLE', 'PARTITION', 'OVER', 'BY'
])

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

/** 归一化标识符：去引号、取 schema.table 的最后一段 */
export function normalizeIdentifier(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/[`"\[\]]/g, '')
    .split('.')
    .pop()!
    .trim()
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}

/** 在候选名称里找出与目标最相似的若干个（表/字段通用） */
export function similarNames(target: string, candidates: string[], max = 3): string[] {
  const t = normalizeIdentifier(target).toLowerCase()
  if (!t) return []
  const uniq = Array.from(new Set(candidates.map((c) => normalizeIdentifier(c)).filter(Boolean)))
  const scored = uniq
    .filter((c) => c.toLowerCase() !== t)
    .map((c) => {
      const s = c.toLowerCase()
      let score = 0
      if (s.includes(t) || t.includes(s)) score += 60
      if (s.startsWith(t) || t.startsWith(s)) score += 20
      // 词根级匹配：user_id ↔ user / user_name
      const tRoots = t.split('_').filter(Boolean)
      const sRoots = s.split('_').filter(Boolean)
      for (const tr of tRoots) {
        for (const sr of sRoots) {
          if (tr === sr || tr.startsWith(sr) || sr.startsWith(tr)) score += 10
        }
      }
      const d = levenshtein(t, s)
      if (d <= Math.max(2, Math.floor(Math.max(t.length, s.length) * 0.4))) {
        score += Math.max(0, 10 - d * 2)
      }
      return { name: c, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
  return scored.slice(0, max).map((x) => x.name)
}

// ---------------------------------------------------------------------------
// 轻量 SQL tokenizer
// ---------------------------------------------------------------------------

/**
 * 提取标识符 / 关键字 token。注释与字符串字面量会被整体消耗掉，
 * 因此其中的单词不会泄漏成「列名」。数字字面量同样不产出 token。
 */
export function tokenizeSql(sql: string): Token[] {
  const out: Token[] = []
  const re =
    /`([^`]+)`|\[([^\]]+)\]|"([^"]+)"|'((?:[^'\\]|\\.)*)'|--[^\n]*|\/\*[\s\S]*?\*\/|\b([A-Za-z_][A-Za-z0-9_$]*)\b|\b(\d+(?:\.\d+)?)\b/g
  const text = String(sql ?? '')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    // 捕获组：1=反引号 2=方括号 3=双引号 4=单引号字符串 5=裸标识符 6=数字
    const quoted = m[1] !== undefined || m[2] !== undefined || m[3] !== undefined
    if (!quoted && m[5] === undefined) continue // 字符串 / 注释 / 数字
    const clean = quoted ? (m[1] ?? m[2] ?? m[3]) : m[5]
    if (!clean || !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(clean)) continue
    out.push({ clean, quoted, start: m.index, end: m.index + m[0].length })
  }
  return out
}

const isKeyword = (w: string): boolean => ALL_KEYWORDS.has(w.toUpperCase())

/** 检测 SQL 关键字拼写错误；knownNames 中的真实表/字段名不参与检测，避免误伤 */
export function detectKeywordTypos(sql: string, knownNames: Set<string> = new Set()): { wrong: string; correct: string }[] {
  const typos: { wrong: string; correct: string }[] = []
  const tokens = tokenizeSql(sql)
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.quoted) continue // 引号包裹的是标识符，不是关键字
    const w = t.clean
    if (w.length < 3) continue
    if (isKeyword(w)) continue
    if (knownNames.has(w.toLowerCase())) continue
    // 表位（FROM/JOIN/UPDATE/INTO/TABLE/TRUNCATE 之后的裸标识符）一定是表名：
    // 否则 `orders` 会被模糊纠错成 `ORDER`、`users` 拼成 `USER`，导致表名丢失。
    const prev = tokens[i - 1]
    if (prev && !prev.quoted && TABLE_INTROS.has(prev.clean.toUpperCase())) continue
    const explicit = TYPO_MAP[w.toLowerCase()]
    if (explicit) {
      typos.push({ wrong: w, correct: explicit })
      continue
    }
    // 通用兜底：与长结构关键字编辑距离 <=1 且长度接近
    if (w.length < 4) continue
    let best: string | undefined
    let bestDist = Infinity
    for (const kw of FUZZY_KEYWORDS) {
      if (Math.abs(kw.length - w.length) > 1) continue
      const d = levenshtein(w.toLowerCase(), kw.toLowerCase())
      if (d < bestDist) { bestDist = d; best = kw }
    }
    if (best && bestDist <= 1) typos.push({ wrong: w, correct: best })
  }
  // 去重（同一错拼出现多次只报一次）
  return Array.from(new Map(typos.map((t) => [t.wrong.toLowerCase(), t])).values())
}

/** 把检测到的错拼替换回正确关键字，供后续表/列位置识别使用 */
function applyTypos(sql: string, typos: { wrong: string; correct: string }[]): string {
  let out = sql
  for (const t of typos) {
    const esc = t.wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`\\b${esc}\\b`, 'gi'), t.correct)
  }
  return out
}

function afterToken(sql: string, t: Token): string {
  return sql.slice(t.end)
}
const followedBy = (sql: string, t: Token, ch: string): boolean =>
  new RegExp(`^\\s*\\${ch}`).test(afterToken(sql, t))

export interface SqlRefs {
  typos: { wrong: string; correct: string }[]
  tables: string[]
  columns: string[]
  normalizedSql: string
}

/**
 * 容错提取 SQL 引用的表名与列名。
 * 关键：先把拼错的关键字归一化（feom → FROM），再按位置识别表，
 * 因此即便 FROM 写错也能正确定位主表、进而查到真实字段。
 */
export function collectSqlRefs(sql: string, knownNames: Set<string> = new Set()): SqlRefs {
  const typos = detectKeywordTypos(sql, knownNames)
  const normalizedSql = applyTypos(sql, typos)
  const tokens = tokenizeSql(normalizedSql)
  const tableIdx = new Set<number>()
  const skipIdx = new Set<number>()
  /** 表别名 token 下标 → 它所属的那张表的下标 */
  const aliasOwner = new Map<number, number>()
  const tables: string[] = []

  // 标记表别名（AS x 或紧跟的非关键字裸标识符），避免别名被当成列引用
  const markAlias = (tableTokIdx: number) => {
    const a = tokens[tableTokIdx + 1]
    if (!a) return
    if (a.clean.toUpperCase() === 'AS' && tokens[tableTokIdx + 2]) {
      skipIdx.add(tableTokIdx + 1); skipIdx.add(tableTokIdx + 2)
      aliasOwner.set(tableTokIdx + 2, tableTokIdx)
    } else if (!a.quoted && !isKeyword(a.clean) && !CLAUSE_STARTS.has(a.clean.toUpperCase())) {
      skipIdx.add(tableTokIdx + 1)
      aliasOwner.set(tableTokIdx + 1, tableTokIdx)
    }
  }

  // 1) 识别表名（含 schema.table、别名）
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    // 逗号连接表：FROM a, b, c。分词会丢掉逗号，因此用原文偏移判断。
    // 先看上一个 token 是不是某张表的别名，是则归位到那张表；
    // 两者之间只能是逗号和别名，一旦出现括号就说明是列清单 / 函数参数
    // （如 INSERT INTO t (a, b)），不是另一张表。
    let k = i - 1
    if (k >= 0 && aliasOwner.has(k)) k = aliasOwner.get(k)!
    const commaPrev = k >= 0 ? tokens[k] : null
    const gap = commaPrev ? normalizedSql.slice(commaPrev.end, t.start) : ''
    if (commaPrev && tableIdx.has(k) && /,\s*/.test(gap) && !/[()]/.test(gap)) {
      // 该 token 可能先被上一张表当别名登记过，现在确认它是表，撤销别名关系
      aliasOwner.delete(i)
      if (followedBy(normalizedSql, t, '.')) {
        // schema.table：前一段是库/schema，后一段才是表名
        skipIdx.add(i)
        const t2 = tokens[i + 1]
        if (t2) {
          tables.push(normalizeIdentifier(t2.clean))
          tableIdx.add(i + 1)
          aliasOwner.delete(i + 1)
          markAlias(i + 1)
        }
      } else {
        tables.push(normalizeIdentifier(t.clean))
        tableIdx.add(i)
        markAlias(i)
      }
      continue
    }
    if (t.quoted || !TABLE_INTROS.has(t.clean.toUpperCase())) continue
    const nxt = tokens[i + 1]
    if (!nxt) continue
    // 子查询 FROM (SELECT ...)、以及任何紧跟关键字的情形都不当表名
    if (isKeyword(nxt.clean)) continue
    if (followedBy(normalizedSql, nxt, '.')) {
      // schema.table：前一段是库/schema，后一段才是表名
      skipIdx.add(i + 1)
      const t2 = tokens[i + 2]
      if (t2) {
        tables.push(normalizeIdentifier(t2.clean))
        tableIdx.add(i + 2)
        markAlias(i + 2)
      }
    } else {
      tables.push(normalizeIdentifier(nxt.clean))
      tableIdx.add(i + 1)
      // 表别名：AS x 或紧跟的非关键字裸标识符
      markAlias(i + 1)
    }
  }

  // 2) 其余标识符作为列引用（排除关键字/函数/别名/表前缀等）
  const columns: string[] = []
  const tableSet = new Set(tables.map((t) => t.toLowerCase()))
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (tableIdx.has(i) || skipIdx.has(i)) continue
    if (isKeyword(t.clean)) continue
    if (!t.quoted && followedBy(normalizedSql, t, '(')) continue // 函数调用
    if (followedBy(normalizedSql, t, '.')) continue // 表别名前缀 t.col 里的 t
    if (tableSet.has(t.clean.toLowerCase())) continue
    const prev = tokens[i - 1]
    if (prev && prev.clean.toUpperCase() === 'AS') continue // 别名
    columns.push(normalizeIdentifier(t.clean))
  }

  return {
    typos,
    tables: Array.from(new Set(tables.filter(Boolean))),
    columns: Array.from(new Set(columns.filter(Boolean))),
    normalizedSql
  }
}

/** 便于外部（AI 自愈路径）复用的容错表名提取 */
export function extractReferencedTables(sql: string, knownNames: Set<string> = new Set()): string[] {
  return collectSqlRefs(sql, knownNames).tables
}

// ---------------------------------------------------------------------------
// 错误信息线索补充
// ---------------------------------------------------------------------------

/** 从错误信息里抽取明确点名的列名 / 表名，弥补静态解析的遗漏 */
function refsFromError(error: string, realTables: string[]): { tables: string[]; columns: string[] } {
  const tables: string[] = []
  const columns: string[] = []
  const e = String(error ?? '')
  const tableKeys = new Set(realTables.map((t) => normalizeIdentifier(t).toLowerCase()))
  // Unknown column 'x' in 'field list' / 列 'x' 不存在
  let m: RegExpExecArray | null
  const colRe = /(?:unknown\s+column|invalid\s+column\s+name|列名?|字段)\s*['"`\[]?([A-Za-z_][\w$]*)['"`\]]?/gi
  while ((m = colRe.exec(e))) columns.push(m[1])
  // Table 'db.t' doesn't exist / relation "t" does not exist / Invalid object name 't'
  const tabRe =
    /(?:table|relation|object\s+name|表)\s*['"`\[]?([\w.]+)['"`\]]?\s*(?:doesn'?t\s+exist|does\s+not\s+exist|不存在)/gi
  while ((m = tabRe.exec(e))) tables.push(normalizeIdentifier(m[1]))
  // 语法错误常见形态：near '`e_early_warning`' at line 1
  // 单引号里往往还嵌着反引号标识符。只有确实命中真实表名才采纳，
  // 其余一律忽略（静态解析已覆盖列引用），避免凭错误信息虚构表名或误报字段。
  const quotedRe = /[`"]([A-Za-z_][\w$]*)[`"]|\[([A-Za-z_][\w$]*)\]/g
  while ((m = quotedRe.exec(e))) {
    const id = m[1] || m[2]
    if (id && tableKeys.has(normalizeIdentifier(id).toLowerCase())) tables.push(id)
  }
  return { tables: Array.from(new Set(tables.filter(Boolean))), columns: Array.from(new Set(columns)) }
}

// ---------------------------------------------------------------------------
// 主入口：生成结构化诊断
// ---------------------------------------------------------------------------

export interface DiagnoseOptions {
  sql: string
  error: string
  realTables: string[]
  schemas: TableSchema[]
  /** 界面语言：决定注入 prompt 的事实清单语言 */
  locale?: 'zh-CN' | 'en'
}

export function diagnoseSql(opts: DiagnoseOptions): SqlDiagnosis {
  const { sql, error, realTables, schemas } = opts
  const locale = opts.locale ?? 'zh-CN'
  const en = locale === 'en'
  const known = new Set<string>()
  for (const t of realTables) known.add(normalizeIdentifier(t).toLowerCase())
  for (const s of schemas) for (const c of s.columns) known.add(c.name.toLowerCase())

  const refs = collectSqlRefs(sql, known)
  const errRefs = refsFromError(error, realTables)
  const referencedTables = Array.from(new Set([...refs.tables, ...errRefs.tables])).filter(Boolean)
  const referencedColumns = Array.from(new Set([...refs.columns, ...errRefs.columns])).filter(Boolean)

  const tableSet = new Set(realTables.map((t) => normalizeIdentifier(t).toLowerCase()))
  const schemaMap = new Map<string, TableSchema>()
  for (const s of schemas) schemaMap.set(normalizeIdentifier(s.table).toLowerCase(), s)

  const availableSet = new Set<string>()
  for (const s of schemas) for (const c of s.columns) availableSet.add(c.name.toLowerCase())
  const availableList = Array.from(availableSet)
  const hasStructure = schemas.some((s) => s.columns.length > 0)

  const tables: DiagnosedTable[] = referencedTables.map((name) => {
    const key = normalizeIdentifier(name).toLowerCase()
    const exists = tableSet.has(key)
    return {
      name,
      exists,
      similar: exists ? [] : similarNames(name, realTables),
      columns: schemaMap.get(key)?.columns ?? []
    }
  })

  const columns: DiagnosedColumn[] = referencedColumns.map((name) => {
    // 没拿到任何表结构时不做「字段不存在」断言，避免凭空误报
    if (!hasStructure) return { name, exists: true, similar: [], table: '' }
    const exists = availableSet.has(name.toLowerCase())
    return {
      name,
      exists,
      similar: exists ? [] : similarNames(name, availableList),
      table: tables[0]?.name ?? ''
    }
  })

  const keywordTypos = refs.typos
  const hasIssues =
    keywordTypos.length > 0 ||
    tables.some((t) => !t.exists) ||
    (hasStructure && columns.some((c) => !c.exists))

  const facts = buildFacts({
    keywordTypos, tables, columns, hasStructure, realTables, hasIssues, en
  })

  return {
    keywordTypos,
    referencedTables,
    referencedColumns,
    tables,
    columns,
    hasStructure,
    hasIssues,
    facts
  }
}

interface FactsInput {
  keywordTypos: { wrong: string; correct: string }[]
  tables: DiagnosedTable[]
  columns: DiagnosedColumn[]
  hasStructure: boolean
  realTables: string[]
  hasIssues: boolean
  /** true = 英文界面（与 aiAgent 的 Locale 类型结构等价，避免反向依赖） */
  en: boolean
}

function buildFacts(i: FactsInput): string {
  const lines: string[] = []
  lines.push(i.en ? '【Verified against the real database schema — the following are facts, not guesses】' : '【已由程序核对真实数据库结构，以下均为确定事实，不是推测】')

  // 1) 关键字
  lines.push('')
  lines.push(
    i.en
      ? `1. Keyword spelling: ${i.keywordTypos.length ? `${i.keywordTypos.length} error(s) found` : 'no spelling errors found'}`
      : `1. 关键字拼写核对：${i.keywordTypos.length ? `发现 ${i.keywordTypos.length} 处错误` : '未发现拼写错误'}`
  )
  for (const t of i.keywordTypos)
    lines.push(i.en ? `   - \`${t.wrong}\` is misspelled; the correct keyword is \`${t.correct}\`` : `   - \`${t.wrong}\` 写错了，正确应为 \`${t.correct}\``)

  // 2) 表名
  lines.push('')
  lines.push(i.en ? `2. Table names: ${i.tables.length} table(s) referenced in the SQL` : `2. 表名核对：SQL 中共引用 ${i.tables.length} 个表`)
  if (!i.tables.length) lines.push(i.en ? '   - (could not parse any table name from the SQL)' : '   - （未能从 SQL 中解析出表名）')
  for (const t of i.tables) {
    if (t.exists) {
      lines.push(i.en ? `   - \`${t.name}\`: ✅ exists in the database` : `   - \`${t.name}\`：✅ 数据库中存在`)
    } else {
      const s = i.en
        ? t.similar.length ? `; most similar real table(s): ${t.similar.map((x) => `\`${x}\``).join(', ')}` : ''
        : t.similar.length ? `；最相似的真实表：${t.similar.map((x) => `\`${x}\``).join('、')}` : ''
      lines.push(i.en ? `   - \`${t.name}\`: ❌ does not exist${s}` : `   - \`${t.name}\`：❌ 数据库中不存在${s}`)
    }
  }

  // 3) 字段名
  lines.push('')
  if (i.hasStructure) {
    lines.push(i.en ? `3. Column names: ${i.columns.length} column(s) referenced in the SQL` : `3. 字段名核对：SQL 中共引用 ${i.columns.length} 个字段`)
    if (!i.columns.length) lines.push(i.en ? '   - (no specific columns referenced, e.g. SELECT *)' : '   - （未引用具体字段，如 SELECT *）')
    for (const c of i.columns) {
      if (c.exists) {
        lines.push(i.en ? `   - \`${c.name}\`: ✅ exists` : `   - \`${c.name}\`：✅ 真实存在`)
      } else {
        const s = i.en
          ? c.similar.length ? `; most similar real column(s): ${c.similar.map((x) => `\`${x}\``).join(', ')}` : ''
          : c.similar.length ? `；最相似的真实字段：${c.similar.map((x) => `\`${x}\``).join('、')}` : ''
        lines.push(i.en ? `   - \`${c.name}\`: ❌ does not exist${s}` : `   - \`${c.name}\`：❌ 不存在${s}`)
      }
    }
  } else {
    lines.push(
      i.en
        ? '3. Column names: no table structure was available, so column existence cannot be determined (do not invent columns; prefer SELECT *)'
        : '3. 字段名核对：未取到表结构，无法判定字段是否存在（请勿臆造字段，优先用 SELECT *）'
    )
  }

  // 4) 真实结构清单
  lines.push('')
  lines.push(
    i.en
      ? '4. Real schema available for the corrected SQL (never use table or column names outside this list)'
      : '4. 可用于编写修正 SQL 的真实结构（严禁使用此清单之外的表名与字段名）'
  )
  const structured = i.tables.filter((t) => t.columns.length > 0)
  if (!structured.length) {
    lines.push(
      i.en
        ? `   - Real tables in the database (${i.realTables.length} total): ${i.realTables.slice(0, 80).join(', ') || '(none available)'}`
        : `   - 数据库中真实存在的表（共 ${i.realTables.length} 个）：${i.realTables.slice(0, 80).join(', ') || '（未取到）'}`
    )
  } else {
    for (const t of structured) {
      lines.push(i.en ? `   - Real columns of table \`${t.name}\` (${t.columns.length} total):` : `   - 表 \`${t.name}\` 的真实字段（共 ${t.columns.length} 个）：`)
      for (const c of t.columns) {
        lines.push(`       · ${c.name}${c.type ? ` ${c.type}` : ''}${c.comment ? `  // ${c.comment}` : ''}`)
      }
    }
  }

  lines.push('')
  lines.push(i.en ? '【Hard requirements】' : '【硬性要求】')
  lines.push(
    i.en
      ? '- Every ❌ item / misspelling listed above must be fixed in the SAME corrected statement — do not fix only one of them;'
      : '- 上面列出的每一个 ❌ / 拼写错误都必须在同一条修正 SQL 里【一次性全部修好】，不允许只改一处；'
  )
  lines.push(
    i.en
      ? '- The corrected SQL may only use the real table names and real column names listed above; never invent any identifier;'
      : '- 修正 SQL 只能使用上面列出的真实表名与真实字段名，严禁臆造任何标识符；'
  )
  lines.push(
    i.en
      ? '- If it is unclear which column the user intended, use SELECT * or pick the closest real column, and explain the trade-off in the suggestion;'
      : '- 若无法确定用户原本想查哪个字段，改用 SELECT * 或挑选最贴近的真实字段，并在建议中说明取舍；'
  )
  lines.push(
    i.en
      ? '- The corrected SQL must execute successfully: no unknown column / unknown table / syntax error may remain;'
      : '- 修正后的 SQL 必须能直接执行成功，不能再出现未知列 / 未知表 / 语法错误；'
  )
  lines.push(
    i.en
      ? '- In "error cause", state the conclusion for keywords, table names and column names item by item (write that an item was checked even when it is fine).'
      : '- 在「错误原因」里逐项说明：关键字、表名、字段名各自的核对结论（即便某项没问题也要写明已核对）。'
  )
  return lines.join('\n')
}
