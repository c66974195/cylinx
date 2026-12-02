/**
 * 连接类型相关的纯逻辑。
 * 从 store.ts 抽出，便于单元测试覆盖「SQL 直执 / 交给 AI Agent」的分流规则。
 */
import { DB_TYPE_INFO, type ConnectionProfile, type DbType } from './types'
import { looksLikeSql } from './util'

/** 旧数据可能缺省 type，归一化为合法的数据库类型 */
export function normalizeDbType(t?: string): DbType {
  return t && t in DB_TYPE_INFO ? (t as DbType) : 'mysql'
}

/** 是否为 SQL 类数据库（MySQL / PostgreSQL / SQL Server / Oracle） */
export function isSqlConn(conn: ConnectionProfile | null): boolean {
  return conn ? DB_TYPE_INFO[normalizeDbType(conn.type)].sql !== false : true
}

/**
 * MongoDB 只读操作（小写，与 db.ts 的 READONLY_MONGO_OPS 保持一致）。
 * 命令型数据库下只有这些操作允许直接执行，其余一律交给 AI Agent。
 */
const MONGO_READONLY_OPS = new Set(['find', 'findone', 'aggregate', 'count', 'distinct'])

/**
 * 判断输入是否应「直接执行」而非交给 AI Agent。
 * - SQL 类数据库：沿用 SQL 关键字判断；
 * - Redis / MongoDB 等命令型数据库：只有显式的纯 JSON 只读 Mongo 查询直接执行，
 *   其余（Redis 命令、自然语言、写操作）一律交给 AI Agent，
 *   避免把 Redis 命令（如 GET xxx）误判成 SQL 直接执行。
 */
export function looksLikeDirectCommand(conn: ConnectionProfile | null, input: string): boolean {
  if (isSqlConn(conn)) return looksLikeSql(input)
  const trimmed = input.trim()
  if (!trimmed) return false
  if (/^[\{\[]/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && typeof parsed.collection === 'string') {
        return MONGO_READONLY_OPS.has(String(parsed.operation || 'find').toLowerCase())
      }
    } catch {
      /* 非法 JSON 交由 AI 处理 */
    }
  }
  return false
}
