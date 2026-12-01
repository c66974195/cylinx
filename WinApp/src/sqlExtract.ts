/**
 * 从 AI 错误分析文本中提取「修正后的 SQL」，供「立即执行」按钮使用。
 *
 * 背景：AI 的分析文本通常包含多段 SQL，例如
 *   ```sql
 *   SHOW COLUMNS FROM `user_operation_log`;   ← 辅助诊断（不该立即执行）
 *   ```
 *   ```sql
 *   SELECT * FROM `user_operation_log`;       ← 用户真正想要的修正结果
 *   ```
 * 旧实现只取第一个代码块，会误取到 SHOW COLUMNS。
 *
 * 策略（优先级从高到低）：
 * 1. 「修正后的 SQL / 建议 SQL / 正确 SQL」等小节标题之后的第一个代码块；
 * 2. 过滤掉辅助诊断型语句（SHOW COLUMNS/SHOW CREATE/DESC/DESCRIBE/EXPLAIN）后，
 *    与原 SQL 语义最接近的候选（同为 SELECT、包含 FROM、共享表名/标识符）；
 * 3. 最后一个可执行 SQL 代码块。
 */

/** 抽取所有 ``` 代码块内容（去语言标记、去首尾空白） */
function extractBlocks(text: string): string[] {
  const blocks: string[] = []
  const re = /```[ \t]*([a-zA-Z]*)\s*\n?([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const lang = (m[1] || '').toLowerCase()
    // 跳过明显非 SQL 的代码块（json/mermaid/bash 等）
    if (lang && !['sql', 'mysql', 'sh', 'bash', 'console', 'text'].includes(lang)) continue
    const body = m[2]
      .split('\n')
      .filter((line) => line.trim() && !line.trim().startsWith('--'))
      .join('\n')
      .trim()
    if (body) blocks.push(body)
  }
  return blocks
}

/** 辅助诊断型语句：不该作为「立即执行」的目标 */
function isAuxStatement(sql: string): boolean {
  return /^\s*(show\s+(columns|create|index|tables)|desc\b|describe\b|explain\b|help\b)/i.test(sql)
}

/** 提取 SQL 中的标识符（表名 / 字段名），用于相似度比对 */
function identifiersOf(sql: string): Set<string> {
  const ids = new Set<string>()
  const re = /`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*)/g
  let m: RegExpExecArray | null
  const kw = new Set([
    'select', 'from', 'where', 'and', 'or', 'as', 'on', 'join', 'left', 'right', 'inner',
    'outer', 'group', 'order', 'by', 'limit', 'offset', 'having', 'insert', 'update',
    'delete', 'values', 'set', 'into', 'count', 'sum', 'avg', 'max', 'min', 'distinct',
  ])
  while ((m = re.exec(sql))) {
    const raw = (m[1] || m[2] || '').trim()
    if (!raw) continue
    const low = raw.toLowerCase()
    if (kw.has(low)) continue
    ids.add(low)
  }
  return ids
}

/**
 * 提取修正后的 SQL。
 * @param text   AI 分析全文
 * @param originalSql 用户最初执行的 SQL（用于语义匹配，可为空）
 */
export function extractSuggestedSql(text: string, originalSql = ''): string {
  if (!text) return ''
  const blocks = extractBlocks(text)
  if (blocks.length === 0) return ''

  // 1) 「修正后的 SQL / 建议 SQL / 正确 SQL」标题后的第一个代码块
  const sectionRe =
    /(修正后的?\s*(SQL|sql)[^`\n]*|建议\s*(SQL|sql)[^`\n]*|正确\s*(SQL|sql)[^`\n]*|可直接执行[^`\n]*)[\s\S]{0,80}?```[ \t]*[a-zA-Z]*\s*\n?([\s\S]*?)```/i
  const sm = sectionRe.exec(text)
  if (sm && sm[5]) {
    const sql = sm[5]
      .split('\n')
      .filter((line) => line.trim() && !line.trim().startsWith('--'))
      .join('\n')
      .trim()
    if (sql && !isAuxStatement(sql)) return sql
  }

  // 2) 过滤辅助语句后做语义匹配
  const candidates = blocks.filter((b) => !isAuxStatement(b))
  const pool = candidates.length > 0 ? candidates : blocks

  const origIds = identifiersOf(originalSql)
  const origIsSelect = /^\s*select\b/i.test(originalSql)

  let best = ''
  let bestScore = -Infinity
  for (const c of pool) {
    let score = 0
    const isSelect = /^\s*select\b/i.test(c)
    if (origIsSelect && isSelect) score += 6
    if (/\bfrom\b/i.test(c)) score += 2
    const ids = identifiersOf(c)
    for (const id of ids) if (origIds.has(id)) score += 4
    // 同等条件下倾向更长（信息更完整）的语句
    if (score === bestScore && c.length > best.length) {
      best = c
      continue
    }
    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }
  if (best) return best

  // 3) 兜底：最后一个代码块
  return pool[pool.length - 1] || ''
}
