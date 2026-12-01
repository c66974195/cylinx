/**
 * SQL 格式化：纯前端字符串处理，不依赖第三方库。
 *
 * 目标不是做到 sqlformatter 级别的完美排版，而是解决实际痛点：
 * 模型返回 / 用户粘贴的 SQL 常常挤成一行，子句边界看不清。
 * 这里做「子句换行 + 关键字大写 + 逗号换行 + 缩进」，并保证：
 *  - 字符串 / 标识符 / 注释内部的关键字、逗号、括号不会被误判；
 *  - 多条语句按分号保留，各自独立排版；
 *  - 原注释尽量保留。
 *
 * 已知边界：不处理 DELIMITER / 存储过程体，复杂嵌套子查询的缩进可能不完美，
 * 但不会改变语句语义（只调整空白与关键字大小写）。
 */

export interface FormatSqlOptions {
  /** `#` 是否作为行注释（MySQL / MariaDB 是，PostgreSQL / Oracle / SQL Server 不是） */
  hashComments?: boolean
  /** 关键字是否大写，默认 true */
  uppercase?: boolean
}

type TokenType = 'ws' | 'word' | 'string' | 'quoted' | 'comment' | 'punct'

interface Token {
  type: TokenType
  text: string
}

const KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION', 'EXCEPT', 'INTERSECT', 'VALUES', 'SET', 'INSERT', 'UPDATE', 'DELETE',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
  'OUTER', 'FULL', 'CROSS', 'NATURAL', 'ON', 'USING', 'AS', 'WITH', 'INTO',
  'AND', 'OR', 'BY', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  'NOT', 'NULL', 'IS', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'ASC', 'DESC',
  'TABLE', 'INDEX', 'VIEW', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES',
  'ADD', 'COLUMN', 'CONSTRAINT', 'IF', 'REPLACE', 'IGNORE', 'OVERWRITE',
  'DUPLICATE', 'RETURNING', 'FETCH', 'NEXT', 'ROWS', 'ONLY'
])

/** 需要另起一行（顶格）的关键字 */
const NEWLINE_TOP = new Set([
  'SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION', 'EXCEPT', 'INTERSECT', 'VALUES', 'SET', 'UPDATE', 'DELETE',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE'
])
/** 需要另起一行（缩进 2）的关键字 */
const NEWLINE_INDENT = new Set([
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'NATURAL',
  'AND', 'OR', 'ON', 'USING', 'WHEN', 'ELSE'
])
/** 与前一个关键字合并成组（如 GROUP BY / ORDER BY / LEFT JOIN / IS NOT NULL） */
const GROUP_WITH_PREV = new Set([
  'BY', 'JOIN', 'NOT', 'NULL', 'INDEX', 'KEY', 'INTO', 'TABLE', 'COLUMN',
  'CONSTRAINT', 'REFERENCES', 'VALUES', 'SET', 'ADD', 'DUPLICATE', 'ONLY'
])

function tokenize(input: string, hashComments: boolean): Token[] {
  const tokens: Token[] = []
  let i = 0
  let state: 'code' | 'single' | 'double' | 'backtick' | 'bracket' | 'line' | 'block' = 'code'
  let buf = ''

  const push = (type: TokenType, text: string) => { if (text) tokens.push({ type, text }) }

  while (i < input.length) {
    const c = input[i]
    const n = input[i + 1]

    if (state === 'line') {
      if (c === '\n') { state = 'code'; buf += c; push('comment', buf); buf = ''; i++ } else { buf += c; i++ }
      continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { buf += '*/'; state = 'code'; push('comment', buf); buf = ''; i += 2 } else { buf += c; i++ }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'backtick' || state === 'bracket') {
      buf += c
      if (c === '\\' && state !== 'backtick' && state !== 'bracket' && i + 1 < input.length) {
        buf += input[i + 1]
        i += 2
        continue
      }
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : state === 'backtick' ? '`' : ']'
      if (c === quote) {
        if (n === quote) { buf += n; i += 2; continue }
        push(state === 'single' || state === 'double' ? 'string' : 'quoted', buf)
        buf = ''
        state = 'code'
      }
      i++
      continue
    }

    // ---- code ----
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      if (buf) { push('word', buf); buf = '' }
      state = c === "'" ? 'single' : c === '"' ? 'double' : c === '`' ? 'backtick' : 'bracket'
      buf = c
      i++
      continue
    }
    if (hashComments && c === '#') {
      if (buf) { push('word', buf); buf = '' }
      state = 'line'
      buf = c
      i++
      continue
    }
    if (c === '-' && n === '-' && (i + 2 >= input.length || /\s/.test(input[i + 2]))) {
      if (buf) { push('word', buf); buf = '' }
      state = 'line'
      buf = c + n
      i += 2
      continue
    }
    if (c === '/' && n === '*' && input[i + 2] !== '!') {
      if (buf) { push('word', buf); buf = '' }
      state = 'block'
      buf = c + n
      i += 2
      continue
    }
    if (/\s/.test(c)) {
      if (buf) { push('word', buf); buf = '' }
      push('ws', c)
      i++
      continue
    }
    if (/[\w$]/.test(c)) {
      buf += c
      i++
      continue
    }
    // 标点（含分号）
    if (buf) { push('word', buf); buf = '' }
    push('punct', c)
    i++
  }
  if (buf) push(state === 'code' ? 'word' : state === 'line' || state === 'block' ? 'comment' : 'string', buf)
  return tokens
}

/** 常见函数名：函数括号前不加空格（COUNT(x)），表名 / 子查询括号前加空格 */
const FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'IFNULL', 'NULLIF', 'IF',
  'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'ABS', 'LENGTH', 'LEN', 'LOWER',
  'UPPER', 'TRIM', 'LTRIM', 'RTRIM', 'SUBSTR', 'SUBSTRING', 'CONCAT',
  'CONCAT_WS', 'REPLACE', 'LEFT', 'RIGHT', 'NOW', 'CURDATE', 'CURTIME',
  'DATE', 'YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND', 'CAST',
  'CONVERT', 'DATE_FORMAT', 'STR_TO_DATE', 'GREATEST', 'LEAST', 'MOD',
  'POWER', 'POW', 'SQRT', 'RAND', 'UUID', 'GROUP_CONCAT', 'JSON_EXTRACT',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'LAG', 'LEAD', 'FIRST_VALUE',
  'LAST_VALUE', 'NTILE', 'LISTAGG', 'STRING_AGG'
])

/** 单条语句排版（不含末尾分号） */
function formatStatement(tokens: Token[], uppercase: boolean): string {
  const out: string[] = []
  let line = ''
  let indent = 0
  let depth = 0
  /** 上一个有意义 token 的类别，用于决定空格与换行 */
  let prevKind: 'word' | 'kw' | 'str' | 'dot' | 'op' | 'lp' | 'rp' | 'comma' | null = null
  let prevWord = ''

  const flush = () => {
    const t = line.trim()
    if (t) out.push('  '.repeat(indent) + t)
    line = ''
  }
  const kw = (w: string) => (uppercase ? w.toUpperCase() : w.toLowerCase())
  const trimEnd = () => { line = line.replace(/\s+$/, '') }
  const ensureSpace = () => {
    if (line.trim() && !line.endsWith(' ') && !line.endsWith('(')) line += ' '
  }

  for (const t of tokens) {
    if (t.type === 'ws') continue
    if (t.type === 'comment') {
      flush()
      out.push('  '.repeat(Math.min(indent, 1)) + t.text.trim())
      prevKind = null
      continue
    }
    if (t.type === 'string' || t.type === 'quoted') {
      if (prevKind !== 'dot') ensureSpace()
      line += t.text + ' '
      prevKind = 'str'
      continue
    }
    if (t.type === 'punct') {
      const p = t.text
      if (p === '(') {
        // 函数调用不加空格；其余（子查询 / 表名 / IN 列表）加空格
        if (line.trim() && !line.endsWith('(')) {
          // 函数名（含 COUNT/SUM 等同时是保留字的）括号前不加空格
          const fn = FUNCTIONS.has(prevWord)
          if (fn) trimEnd()
          else ensureSpace()
        }
        line += '('
        depth++
        prevKind = 'lp'
        continue
      }
      if (p === ')') {
        trimEnd()
        line += ') '
        depth = Math.max(0, depth - 1)
        prevKind = 'rp'
        continue
      }
      if (p === ',') {
        trimEnd()
        line += ','
        if (depth === 0) {
          flush()
          indent = 1
        } else {
          line += ' '
        }
        prevKind = 'comma'
        continue
      }
      if (p === '.' || p === '::') {
        trimEnd()
        line += p
        prevKind = 'dot'
        continue
      }
      if (p === ';') continue
      // 其余按运算符处理：两侧留空格
      if (line.trim() && !line.endsWith('(') && !line.endsWith(' ')) line += ' '
      line += p + ' '
      prevKind = 'op'
      continue
    }
    // word
    const upper = t.text.toUpperCase()
    const isKeyword = KEYWORDS.has(upper)
    const word = isKeyword ? kw(t.text) : t.text

    if (isKeyword && NEWLINE_TOP.has(upper) && line.trim()) {
      flush()
      indent = 0
      line = word + ' '
      prevKind = 'kw'
      prevWord = upper
      continue
    }
    if (isKeyword && NEWLINE_INDENT.has(upper) && line.trim()) {
      flush()
      indent = 1
      line = word + ' '
      prevKind = 'kw'
      prevWord = upper
      continue
    }
    if (isKeyword && GROUP_WITH_PREV.has(upper) && line.trim()) {
      trimEnd()
      line += ' ' + word + ' '
      prevKind = 'kw'
      prevWord = upper
      continue
    }
    if (prevKind === 'dot') {
      line += word
    } else {
      ensureSpace()
      line += word
    }
    line += ' '
    prevKind = isKeyword ? 'kw' : 'word'
    prevWord = upper
  }
  flush()
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function formatSql(input: string, opts: FormatSqlOptions = {}): string {
  const text = String(input ?? '')
  if (!text.trim()) return ''
  const hashComments = opts.hashComments !== false
  const uppercase = opts.uppercase !== false
  const tokens = tokenize(text, hashComments)

  // 按顶层分号分组（字符串 / 标识符 / 注释内的分号不会被 tokenize 成 punct，天然安全）
  const groups: Token[][] = [[]]
  for (const t of tokens) {
    if (t.type === 'punct' && t.text === ';') {
      if (groups[groups.length - 1].length) groups.push([])
      continue
    }
    groups[groups.length - 1].push(t)
  }

  const stmts: string[] = []
  let pendingComment: Token[] = []
  for (const g of groups) {
    const hasCode = g.some((t) => t.type !== 'ws' && t.type !== 'comment')
    if (!hasCode) { pendingComment.push(...g); continue }
    const stmt = formatStatement(g, uppercase)
    if (!stmt) continue
    if (pendingComment.length && stmts.length) {
      stmts[stmts.length - 1] += '\n' + pendingComment.map((t) => t.text.trim()).join('\n')
    }
    pendingComment = []
    stmts.push(stmt + ';')
  }
  if (pendingComment.length) stmts.push(pendingComment.map((t) => t.text.trim()).join('\n'))
  return stmts.join('\n\n').trim()
}
