/**
 * 多表批量操作的 SQL 生成（纯逻辑，无外部依赖）。
 *
 * 模型只给出「操作类型 + 表名清单」，由这里按当前数据库方言【确定性】生成 SQL：
 * - 每条语句一行、每条只操作一张表（避免 `TRUNCATE TABLE a, b` 这种 MySQL 不支持的语法）；
 * - 表名用方言引号包裹，避免关键字/特殊字符导致语法错误；
 * - 只做字符白名单清理，杜绝注入。
 */
import type { DbType } from './dialect'
import { quoteIdent } from './dialect'

export type TableBatchOperation = 'truncate' | 'delete' | 'drop'

/** 只保留合法标识符字符（表名），防止注入；保留 schema.table 的点 */
function sanitizeTable(raw: string): string {
  let s = String(raw ?? '').trim()
  // 去掉用户可能带上的引号（仅允许包裹在两端）
  s = s.replace(/^[`"\[]+|[`"\]]+$/g, '').trim()
  // 分号、空白、注释符等出现即判定非法（可能含注入），直接跳过
  if (/[;\s\-/*'"\[\]]/.test(s)) return ''
  const parts = s.split('.').map((p) => p.replace(/[^A-Za-z0-9_$]/g, ''))
  if (parts.some((p) => !p)) return ''
  return parts.join('.')
}

/**
 * 生成多条单行 SQL。非法/空表名会被跳过。
 * @param operation 操作类型
 * @param type 数据库方言
 * @param tables 用户勾选后的表名清单
 */
export function buildTableBatchSql(
  operation: TableBatchOperation,
  type: DbType,
  tables: string[]
): string[] {
  const out: string[] = []
  for (const raw of tables) {
    const name = sanitizeTable(raw)
    if (!name) continue
    // schema.table 需要分段加引号
    const quoted = name.includes('.')
      ? name.split('.').map((p) => quoteIdent(type, p)).join('.')
      : quoteIdent(type, name)
    if (operation === 'truncate') {
      if (type === 'oracle') out.push(`TRUNCATE TABLE ${quoted}`)
      else out.push(`TRUNCATE TABLE ${quoted}`)
    } else if (operation === 'delete') {
      out.push(`DELETE FROM ${quoted}`)
    } else if (operation === 'drop') {
      out.push(`DROP TABLE ${quoted}`)
    }
  }
  return out
}

/** 操作类型的中文标签（用于界面展示） */
export const TABLE_BATCH_LABEL: Record<TableBatchOperation, string> = {
  truncate: '清空数据（保留表结构）',
  delete: '删除全部数据',
  drop: '删除表（含表结构）'
}
