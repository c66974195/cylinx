/**
 * SQL 执行错误中「不需要调用大模型分析」的类型。
 *
 * 这些错误的共同点：问题出在数据库对象的当前状态，而不是 SQL 的写法。
 * 大模型无法在保持用户意图的前提下给出修正 SQL：
 *   - 表 / 列 / 索引 / 约束「已存在」：对象已经建过，AI 只能建议先 DROP，
 *     而这是破坏性操作，不该由自动分析给出；
 *   - CREATE INDEX 时目标表（或列）不存在：即使推荐相似对象，AI 也不能擅自
 *     把索引建到另一张表 / 另一个字段上，换目标等于改变用户意图。
 *
 * 这类错误直接把数据库返回的原始报错展示给用户即可，跳过 AI 分析，
 * 既省一次模型调用，也避免给出误导性的「相似表」建议。
 */

/** 对象已存在：跨 MySQL / PostgreSQL / SQL Server / Oracle / SQLite 以及中文报错 */
const ALREADY_EXISTS_RE =
  /\balready\s+exists\b|\bDuplicate\s+(?:column|key|name|entry)\b|\bname\s+is\s+already\s+used\b|\bThere\s+is\s+already\s+an\s+object\s+named\b|表.{0,12}已存在|列.{0,12}已存在|字段.{0,12}已存在|索引.{0,12}已存在|对象.{0,12}已存在|约束.{0,12}已存在/i

/** 对象不存在 */
const NOT_EXISTS_RE =
  /\bdoesn'?t\s+exist\b|\bdoes\s+not\s+exist\b|\bno\s+such\s+table\b|\bInvalid\s+object\s+name\b|\bORA-00942\b|表.{0,12}不存在|列.{0,12}不存在|字段.{0,12}不存在/i

/** CREATE INDEX 语句起始（避开字符串字面量里的同名字样） */
const CREATE_INDEX_RE = /(?:^|;)\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i

/**
 * 该错误是否应跳过 AI 分析。
 * @param sql   刚刚执行的 SQL（用于识别 CREATE INDEX）
 * @param error 数据库返回的原始错误信息
 */
export function shouldSkipAiAnalysis(sql: string, error: string): boolean {
  const msg = String(error ?? '')
  if (ALREADY_EXISTS_RE.test(msg)) return true
  if (CREATE_INDEX_RE.test(String(sql ?? '')) && NOT_EXISTS_RE.test(msg)) return true
  return false
}
