import {
  autocompletion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource
} from '@codemirror/autocomplete'
import { sql, MySQL, PostgreSQL, MSSQL, PLSQL, type SQLDialect } from '@codemirror/lang-sql'
import { COMPLETION_KEYWORDS, wordPatternFor, validForPatternFor, MAX_KEY_SUGGESTIONS } from './completionKeywords'
import { normalizeDbType } from './connType'

/** 各数据库类型对应的 SQL 方言（Redis / MongoDB 不是 SQL，返回 null 不加 SQL 语法） */
export const DIALECT_OF: Record<string, SQLDialect | null> = {
  mysql: MySQL,
  postgresql: PostgreSQL,
  sqlserver: MSSQL,
  oracle: PLSQL,
  redis: null,
  mongodb: null
}

/** 匹配「表名/别名 . 字段前缀」片段（支持反引号/引号标识符与点前后空白） */
export const QUALIFIED_PATTERN = /[\w$`"]+\s*\.\s*[\w$`]*/

/** SQL 保留字：解析别名时排除，避免把 WHERE/ON 等误当别名 */
const SQL_RESERVED = new Set([
  'WHERE', 'ON', 'SET', 'VALUES', 'SELECT', 'GROUP', 'ORDER', 'HAVING', 'LIMIT',
  'OFFSET', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'NATURAL',
  'USING', 'AND', 'OR', 'UNION', 'EXCEPT', 'INTERSECT', 'WHEN', 'THEN', 'ELSE',
  'END', 'AS', 'FOR', 'WITH'
])

type Category = 'keyword' | 'table' | 'column' | 'other'

/**
 * 排序补全结果：
 * 1) 匹配程度优先：前缀匹配（label 以输入开头）> 中间包含（label 含输入）；
 * 2) 匹配程度相同时，按类型顺序：关键字 > 表名 > 字段名 > 其它类型；
 * 3) 再按字母序排后。
 */
export function rankOptions(
  input: string,
  opts: { label: string; type: string }[]
) {
  const lower = input.toLowerCase()
  const items = opts.map((o) => {
    const lowerLabel = o.label.toLowerCase()
    const cat: Category =
      o.type === 'keyword' ? 'keyword' : o.type === 'class' ? 'table' : o.type === 'property' ? 'column' : 'other'
    const matchLevel = lowerLabel.startsWith(lower) ? 0 : lowerLabel.includes(lower) ? 1 : 2
    const catWeight = cat === 'keyword' ? 0 : cat === 'table' ? 1 : cat === 'column' ? 2 : 3
    return { ...o, matchLevel, catWeight, labelLower: lowerLabel }
  })
  items.sort((a, b) => {
    if (a.matchLevel !== b.matchLevel) return a.matchLevel - b.matchLevel
    if (a.catWeight !== b.catWeight) return a.catWeight - b.catWeight
    return a.labelLower.localeCompare(b.labelLower)
  })
  return items
}

/**
 * 从 SQL 文本提取「表名 / 别名 → 真实表名」映射，供 `.` 后字段补全定位表。
 * 覆盖 FROM / JOIN / UPDATE / INTO / TABLE 后的表引用及其别名。
 */
export function collectTableAliases(sqlText: string): Map<string, string> {
  const map = new Map<string, string>()
  const clauseRe = /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+([\s\S]*?)(?=\b(?:WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|UNION|INTERSECT|EXCEPT|ON|USING|LEFT|RIGHT|INNER|OUTER|CROSS|FULL|NATURAL|JOIN|SET|VALUES|RETURNING)\b|$)/gi
  const itemRe = /^([`"\[]?[\w$]+[`"\]]?(?:\.[`"\[]?[\w$]+[`"\]]?)?)(?:\s+(?:AS\s+)?([`"\[]?[\w$]+[`"\]]?))?/
  let cm: RegExpExecArray | null
  while ((cm = clauseRe.exec(sqlText))) {
    for (const rawPart of cm[1].split(',')) {
      const part = rawPart.trim()
      if (!part) continue
      if (part.startsWith('(') || part.endsWith(')')) continue
      const m = part.match(itemRe)
      if (!m) continue
      const tableRaw = m[1].replace(/[`"\[\]]/g, '')
      const table = tableRaw.split('.').pop() ?? tableRaw
      map.set(table.toLowerCase(), table)
      const aliasRaw = m[2] ? m[2].replace(/[`"\[\]]/g, '') : ''
      if (aliasRaw && !SQL_RESERVED.has(aliasRaw.toUpperCase())) {
        map.set(aliasRaw.toLowerCase(), table)
      }
    }
  }
  return map
}

/** 表结构条目（与 store.schemaDetail 结构一致） */
export interface SchemaEntry {
  table: string
  columns: { name: string; comment?: string }[]
}

/**
 * 「表名/别名 . 」字段补全源：输入 `u.` 或 `users u.` 后列出该表字段，
 * 并按 `.` 后的字符串做前缀筛选；别名从当前 SQL 文本解析。
 */
export function createQualifiedSource(schemaDetail: SchemaEntry[]): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const m = context.matchBefore(QUALIFIED_PATTERN)
    if (!m) return null
    const text = m.text
    const dot = text.lastIndexOf('.')
    if (dot < 0) return null
    const qual = text.slice(0, dot).trim().replace(/[`"\[\]]/g, '')
    const tail = text.slice(dot + 1)
    const lead = (tail.match(/^\s*/) ?? [''])[0].length
    const fieldPrefix = tail.slice(lead).replace(/[`"\[\]]/g, '')
    if (!qual) return null
    const before = context.state.doc.sliceString(0, context.pos)
    const aliases = collectTableAliases(before)
    const tableName = aliases.get(qual.toLowerCase()) ?? qual
    const entry = schemaDetail.find((t) => t.table.toLowerCase() === tableName.toLowerCase())
    if (!entry) return null
    const lower = fieldPrefix.toLowerCase()
    const options = entry.columns
      .filter((c) => !lower || c.name.toLowerCase().startsWith(lower))
      .map((c) => ({ label: c.name, type: 'property' as const, apply: c.name }))
    if (options.length === 0) return null
    return {
      from: m.from + dot + 1 + lead,
      to: m.to,
      options,
      validFor: /^[\w$]*$/
    }
  }
}

/**
 * 自定义补全源：聚合关键字 / 表名（Redis 为键、Mongo 为集合）/ 字段名并按规则排序。
 */
export function createCustomSource(args: {
  tables: string[]
  schemaDetail: SchemaEntry[]
  dbType: string
  sqlMode: boolean
}): CompletionSource {
  const { tables, schemaDetail, dbType, sqlMode } = args
  const norm = normalizeDbType(dbType)
  const keywords = COMPLETION_KEYWORDS[norm] ?? []
  const wordPattern = wordPatternFor(norm)
  const validFor = validForPatternFor(norm)
  return (context: CompletionContext): CompletionResult | null => {
    // 光标前是「表名/别名.」时交给字段补全源，避免混入表名/关键字候选
    if (context.matchBefore(QUALIFIED_PATTERN)) return null
    const word = context.matchBefore(wordPattern)
    if (!word || (word.from === word.to && !context.explicit)) return null

    const input = word.text.replace(/[`"]/g, '')
    const opts: { label: string; type: string }[] = []

    for (const kw of keywords) {
      const k = kw.toLowerCase()
      if (k.startsWith(input.toLowerCase()) || k.includes(input.toLowerCase())) {
        opts.push({ label: kw, type: 'keyword' })
      }
    }
    for (const t of tables.slice(0, MAX_KEY_SUGGESTIONS)) {
      opts.push({ label: t, type: 'class' })
    }
    if (sqlMode || norm === 'mongodb') {
      for (const t of schemaDetail) {
        for (const c of t.columns) {
          opts.push({ label: c.name, type: 'property' })
        }
      }
    }

    const seen = new Map<string, { label: string; type: string }>()
    for (const o of opts) if (!seen.has(o.label)) seen.set(o.label, o)

    const ranked = rankOptions(input, Array.from(seen.values()))
    if (ranked.length === 0) return null

    return {
      from: word.from,
      to: word.to,
      options: ranked.map((o) => ({
        label: o.label,
        type: o.type,
        apply: o.label
      })),
      validFor
    }
  }
}

/** SQL 语法高亮扩展（非 SQL 连接返回空数组） */
export function sqlLangExtensions(dbType: string) {
  const dialect = DIALECT_OF[normalizeDbType(dbType)] ?? null
  return dialect ? [sql({ dialect, upperCaseKeywords: true })] : []
}

/** 补全扩展：与输入框一致（默认不选中候选，回车不误选第一个） */
export function sqlAutocompletionExtensions(args: {
  dbType: string
  tables: string[]
  schemaDetail: SchemaEntry[]
  sqlMode: boolean
}) {
  const { dbType, tables, schemaDetail, sqlMode } = args
  const qualifiedSource = createQualifiedSource(schemaDetail)
  const customSource = createCustomSource({ tables, schemaDetail, dbType, sqlMode })
  return [
    ...sqlLangExtensions(dbType),
    autocompletion({ override: [qualifiedSource, customSource], selectOnOpen: false })
  ]
}
