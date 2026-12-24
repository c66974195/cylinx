/**
 * SQL 脚本拆分：按分号切出多条语句，忽略字符串 / 标识符 / 注释内的分号。
 *
 * 背景：mysql2 默认未开启 multipleStatements，整段脚本会被服务端当成一条 SQL，
 * 报「You have an error in your SQL syntax ... near 'DROP TABLE ...' at line 2」。
 * 逐条执行既能跑批量脚本，又不用开启 multipleStatements 扩大注入面，还能：
 *  - 把失败定位到具体第几条语句；
 *  - 对每条语句单独做只读校验，防止 `SELECT 1; DROP TABLE x` 借首条 SELECT 绕过守卫。
 *
 * 注意：这是客户端拆分，不处理 `DELIMITER` / 存储过程体的自定义分隔符
 * （mysql2 服务端协议本身也不支持 DELIMITER），这类脚本需单独改写。
 */

type ScanState = 'code' | 'single' | 'double' | 'backtick' | 'lineComment' | 'blockComment'

export interface SplitOptions {
  /** `#` 是否作为行注释（MySQL / MariaDB 是，PostgreSQL / Oracle / SQL Server 不是） */
  hashComments?: boolean
}

export function splitSqlStatements(input: string, opts: SplitOptions = {}): string[] {
  const text = String(input ?? '')
  const hashComments = opts.hashComments !== false
  const out: string[] = []
  let state: ScanState = 'code'
  let start = 0
  let hasCode = false
  let i = 0

  /** 收尾一段：纯注释 / 空段直接丢弃 */
  const flush = (end: number) => {
    if (hasCode) {
      const seg = text.slice(start, end).trim()
      if (seg) out.push(seg)
    }
    hasCode = false
  }

  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]

    if (state === 'lineComment') {
      if (c === '\n') state = 'code'
      i++
      continue
    }
    if (state === 'blockComment') {
      if (c === '*' && n === '/') {
        state = 'code'
        i += 2
      } else i++
      continue
    }
    if (state === 'single' || state === 'double' || state === 'backtick') {
      // MySQL 字符串支持反斜杠转义；反引号标识符用 `` 而非反斜杠
      if (c === '\\' && state !== 'backtick' && i + 1 < text.length) {
        i += 2
        continue
      }
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (c === quote) {
        // '' / "" / `` 是转义的引号字符，不是字符串结束
        if (n === quote) {
          i += 2
          continue
        }
        state = 'code'
      }
      i++
      continue
    }

    // ---- state === 'code' ----
    if (c === "'" || c === '"' || c === '`') {
      hasCode = true
      state = c === "'" ? 'single' : c === '"' ? 'double' : 'backtick'
      i++
      continue
    }
    if (hashComments && c === '#') {
      state = 'lineComment'
      i++
      continue
    }
    // MySQL 要求 `--` 后跟空白才算注释，否则是减法运算符
    if (c === '-' && n === '-' && (i + 2 >= text.length || /\s/.test(text[i + 2]))) {
      state = 'lineComment'
      i += 2
      continue
    }
    // /*! ... */ 是 MySQL 可执行版本注释（mysqldump 常见），保留为代码不跳过
    if (c === '/' && n === '*' && text[i + 2] !== '!') {
      state = 'blockComment'
      i += 2
      continue
    }
    if (c === ';') {
      flush(i)
      start = i + 1
      i++
      continue
    }
    if (!/\s/.test(c)) hasCode = true
    i++
  }
  flush(text.length)
  return out
}

/**
 * 跳过语句开头的空白与注释（-- / # / /* *\/），返回首个真实代码位置。
 * splitSqlStatements 保留前导注释以便报错行号对齐原文，因此所有「首关键字」
 * 判定都必须先经过本函数，否则带说明头的脚本会被误判为「缺少开头关键字」。
 */
export function stripLeadingComments(text: string, hashComments = true): string {
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]
    if (/\s/.test(c)) { i++; continue }
    if (hashComments && c === '#') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    // MySQL 要求 `--` 后跟空白或行尾才算注释，否则是减法运算符
    if (c === '-' && n === '-' && (i + 2 >= text.length || /\s/.test(text[i + 2]))) {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) break // 未闭合块注释交给后续语法检查处理
      i = end + 2
      continue
    }
    break
  }
  return text.slice(i)
}

/**
 * 把「一条多表 TRUNCATE」拆成多条单表 TRUNCATE。
 * MySQL 的 TRUNCATE 一次只能清理一张表（TRUNCATE TABLE t1, t2 语法报错），
 * 而模型常生成逗号分隔的多表语句。这里在【执行前】兜底拆分，让每条都能真正执行。
 * 非多表 TRUNCATE 返回 [原 sql]（不做任何改动）。
 *
 * 仅处理形如：TRUNCATE [TABLE] `t1`, `t2` [;] 的纯 TRUNCATE 语句；
 * 表名支持反引号 / 双引号 / 普通标识符与 schema.table，保留原有引号。
 */
export function splitMultiTableTruncate(sql: string): string[] {
  const trimmed = String(sql ?? '').trim()
  const m = /^(\s*TRUNCATE\s+(?:TABLE\s+)?)([\s\S]+?)(\s*;?\s*)$/i.exec(trimmed)
  if (!m) return [sql]
  const prefix = m[1]
  const body = m[2].trim()
  // 用 token 正则切出逗号分隔的表名（保留引号包裹）
  const tokenRe = /(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?)/g
  const parts: string[] = []
  let last = 0
  let m2: RegExpExecArray | null
  while ((m2 = tokenRe.exec(body)) !== null) {
    if (m2.index > last) {
      const gap = body.slice(last, m2.index)
      // 除逗号和空白外的内容说明不是纯表名列表，放弃拆分
      if (/[^\s,]/.test(gap)) return [sql]
    }
    parts.push(m2[1])
    last = m2.index + m2[0].length
  }
  if (last < body.length && /[^\s,]/.test(body.slice(last))) return [sql]
  if (parts.length <= 1) return [sql]
  return parts.map((t) => `${prefix.trimEnd()} ${t};`)
}
