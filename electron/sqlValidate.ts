/**
 * SQL 执行前静态校验（不涉及数据库，纯文本检查）。
 *
 * 目的：在创建结果标签、发起查询之前先拦下明显错误的 SQL，
 * 避免「先建标签再报错」以及把无意义的语句发到数据库。
 *
 * 只做轻量检查，宁可漏报也不误伤合法语句：
 *  - 能拆出有效语句（splitSqlStatements）；
 *  - 引号闭合（' " `）；
 *  - 圆括号配平（忽略字符串 / 标识符 / 注释内的括号）；
 *  - 首关键字在白名单内；
 *  - SELECT 后不能直接跟 FROM（漏写列）。
 */
import { splitSqlStatements, stripLeadingComments, type SplitOptions } from './sqlSplit'

/** 允许作为语句开头的关键字（大小写不敏感） */
const LEAD_KEYWORDS = new Set([
  'SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME',
  'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'ANALYZE', 'OPTIMIZE',
  'SET', 'USE', 'CALL', 'EXEC', 'EXECUTE', 'VALUES', 'TABLE',
  'BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE',
  'GRANT', 'REVOKE', 'LOCK', 'UNLOCK', 'FLUSH', 'KILL', 'HELP', 'DO'
])

export interface SqlValidation {
  ok: boolean
  /** 校验失败原因；通过时为空字符串 */
  error: string
  /** 拆分后的有效语句（便于调用方逐条执行） */
  statements: string[]
}

/** 校验整段 SQL 脚本；返回是否可执行、失败原因与拆分结果 */
export function validateSqlScript(sql: string, opts: SplitOptions = {}): SqlValidation {
  const statements = splitSqlStatements(sql, opts)
  if (statements.length === 0) {
    return { ok: false, error: 'SQL 内容为空（或只有注释）', statements }
  }
  const hashComments = opts.hashComments !== false
  for (let i = 0; i < statements.length; i++) {
    const err = validateStatement(statements[i], hashComments)
    if (err) {
      return { ok: false, error: `第 ${i + 1} 条语句：${err}`, statements }
    }
  }
  return { ok: true, error: '', statements }
}

/** 校验单条语句，返回错误文本；通过返回 null */
export function validateStatement(stmt: string, hashComments = true): string | null {
  const text = stmt.trim()
  if (!text) return '语句为空'

  const scan = scanSyntax(text)
  if (scan.unclosedQuote) return `引号未闭合（${scan.unclosedQuote}）`
  if (scan.parenDelta !== 0) {
    return scan.parenDelta > 0 ? '括号未闭合（缺少右括号）' : '括号不匹配（缺少左括号）'
  }

  const code = stripLeadingComments(text, hashComments)
  const m = code.match(/^([A-Za-z_][A-Za-z0-9_]*)/)
  const first = (m?.[1] ?? '').toUpperCase()
  if (!first) return '语句缺少开头关键字'
  if (!LEAD_KEYWORDS.has(first)) return `无法识别的语句开头「${first}」`
  // SELECT 与 FROM 之间必须有内容（列或 *）
  if (/^SELECT\s+(?:ALL\s+|DISTINCT\s+)?FROM\b/i.test(code)) {
    return 'SELECT 缺少列，应写成 SELECT 列名/* FROM …'
  }
  return null
}

interface ScanResult {
  /** 未闭合的引号字符（' " `），无则 null */
  unclosedQuote: string | null
  /** 圆括号净数量：>0 缺右括号，<0 缺左括号 */
  parenDelta: number
}

/**
 * 扫描引号与括号：字符串 / 引号标识符 / 注释内的括号不计入配平。
 * 支持 MySQL 反斜杠转义与 '' / "" / `` 转义引号。
 */
function scanSyntax(text: string): ScanResult {
  let state: 'code' | 'single' | 'double' | 'backtick' | 'lineComment' | 'blockComment' = 'code'
  let parenDelta = 0
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]
    if (state === 'lineComment') {
      if (c === '\n') state = 'code'
      i++
      continue
    }
    if (state === 'blockComment') {
      if (c === '*' && n === '/') { state = 'code'; i += 2 } else i++
      continue
    }
    if (state === 'single' || state === 'double' || state === 'backtick') {
      if (c === '\\' && state !== 'backtick' && i + 1 < text.length) { i += 2; continue }
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (c === quote) {
        if (n === quote) { i += 2; continue }
        state = 'code'
      }
      i++
      continue
    }
    // code
    if (c === "'" || c === '"' || c === '`') {
      state = c === "'" ? 'single' : c === '"' ? 'double' : 'backtick'
      i++
      continue
    }
    if (c === '#' ) { state = 'lineComment'; i++; continue }
    if (c === '-' && n === '-' && (i + 2 >= text.length || /\s/.test(text[i + 2]))) {
      state = 'lineComment'; i += 2; continue
    }
    if (c === '/' && n === '*') { state = 'blockComment'; i += 2; continue }
    if (c === '(') parenDelta++
    else if (c === ')') parenDelta--
    i++
  }
  const unclosedQuote = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : null
  return { unclosedQuote, parenDelta }
}
