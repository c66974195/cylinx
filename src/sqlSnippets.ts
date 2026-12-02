/**
 * SQL 片段库：轻量持久化在渲染层 localStorage（不随连接/工作区变化，全局共享）。
 * 用于保存常用查询（如「查近 7 天订单」「按状态统计」），一键插入到输入框。
 */

export interface SqlSnippet {
  id: string
  name: string
  sql: string
}

const KEY = 'cylinx:sql-snippets'

function safeParse(raw: string | null): SqlSnippet[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr
      .filter((x: any) => x && typeof x.name === 'string' && typeof x.sql === 'string')
      .map((x: any) => ({ id: String(x.id ?? ''), name: String(x.name), sql: String(x.sql) }))
      .filter((x: SqlSnippet) => x.name && x.sql)
  } catch {
    return []
  }
}

export function loadSqlSnippets(): SqlSnippet[] {
  try {
    return safeParse(localStorage.getItem(KEY))
  } catch {
    return []
  }
}

export function saveSqlSnippets(list: SqlSnippet[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list))
  } catch {
    /* 存储不可用（隐私模式等）忽略 */
  }
}

export function newSnippetId(): string {
  return `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
