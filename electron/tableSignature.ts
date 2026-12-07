/**
 * 表组合指纹：给「这条 SQL 涉及哪些表」算一个可比对的标识。
 *
 * 用途：数据展示区的标签复用——执行查询时若本次 SQL 涉及的表与当前活动标签
 * 完全一致（单表、多表 JOIN、带子查询都算），就直接把结果刷新进那个标签，
 * 不再新建标签，避免同一批表反复查询堆出一排重复标签。
 *
 * 返回规范：表名去空白、转小写、去重、排序后用 \0 连接；
 * 解析不出表（SELECT 1、Redis/Mongo 命令等）返回 null —— 调用方此时一律不复用。
 */
import { extractReferencedTables } from './sqlDiagnose'

export function tableSignature(sql: string | null | undefined): string | null {
  const text = (sql ?? '').trim()
  if (!text) return null
  const names = extractReferencedTables(text)
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean)
  if (!names.length) return null
  return Array.from(new Set(names)).sort().join('\u0000')
}

/** 两条 SQL 是否涉及完全相同的表（表集合相同即视为同一批表，与书写顺序/别名无关） */
export function sameTables(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = tableSignature(a)
  return !!x && x === tableSignature(b)
}
