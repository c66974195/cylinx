/** 判断一段输入是否像 SQL（而非自然语言）。用于 AI 输入框的路径分流。 */
const SQL_KEYWORDS = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'USE',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
  'WITH',
  'REPLACE',
  'RENAME',
  'SET',
  'CALL',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'GRANT',
  'REVOKE',
  'LOCK',
  'UNLOCK',
  'LOAD',
  'OPTIMIZE',
  'ANALYZE',
  'REPAIR',
  'CHECK',
  'FLUSH',
  'START',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'MERGE'
])

/**
 * 词法扫描生成 SQL 骨架：注释整体丢弃、字符串/引号标识符的内容整体替换为空引号占位。
 * 相比正则先删注释再删字符串，这样字符串里的 `--` / `#` / `/*` 不会被误当注释，
 * 避免引号配对被破坏后中文残留导致带备注的建表脚本被误判为自然语言。
 */
function sqlSkeleton(input: string): string {
  let out = ''
  let state: 'code' | 'single' | 'double' | 'backtick' | 'lineComment' | 'blockComment' = 'code'
  let i = 0
  while (i < input.length) {
    const c = input[i]
    const n = input[i + 1]
    if (state === 'lineComment') {
      if (c === '\n') { state = 'code'; out += '\n' }
      i++
      continue
    }
    if (state === 'blockComment') {
      if (c === '*' && n === '/') { state = 'code'; out += ' '; i += 2 }
      else i++
      continue
    }
    if (state !== 'code') {
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (c === '\\' && state !== 'backtick' && i + 1 < input.length) { i += 2; continue }
      if (c === quote) {
        if (n === quote) { i += 2; continue }
        state = 'code'
      }
      i++
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      state = c === "'" ? 'single' : c === '"' ? 'double' : 'backtick'
      out += c + c // 仅保留一对空引号占位，字面量内容（含中文与伪注释符）全部丢弃
      i++
      continue
    }
    if (isDashDashComment(c, n, i, input)) { state = 'lineComment'; out += ' '; i += 2; continue }
    if (c === '#') { state = 'lineComment'; out += ' '; i++; continue }
    if (c === '/' && n === '*' && input[i + 2] !== '!') { state = 'blockComment'; out += ' '; i += 2; continue }
    out += c
    i++
  }
  return out
}

/** MySQL 要求 `--` 后跟空白或行尾才算注释，否则是减法运算符 */
function isDashDashComment(c: string, n: string, i: number, input: string): boolean {
  return c === '-' && n === '-' && (i + 2 >= input.length || /\s/.test(input[i + 2]))
}

export function looksLikeSql(input: string): boolean {
  const cleaned = sqlSkeleton(input).trim()
  if (!cleaned) return false
  const firstToken = cleaned.split(/\s+/)[0].replace(/[;`]/g, '').toUpperCase()
  if (!SQL_KEYWORDS.has(firstToken)) return false
  // 首个 token 是 SQL 关键字还不够：SQL 后面若跟了自然语言（如
  // "...; 清理通过这个sql插入的数据"），应整段交给 AI 而不是直接执行。
  // 做法：去掉注释、字符串字面量与分号后，看剩余内容是否仍是 SQL 语法能解释的。
  // 简单而稳妥的判据：最后一个分号之后若还有非空文本，几乎必然是额外指令。
  let lastSemicolon = -1
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === ';') lastSemicolon = i
  }
  if (lastSemicolon >= 0) {
    const tail = cleaned.slice(lastSemicolon + 1).trim()
    // 分号后还有内容 → 视为 SQL + 指令混合，交给 AI
    if (tail) return false
  }
  // 没有分号但语句中间含有明显的自然语言连接词（中文"请/帮我/这个/清理"等），也交给 AI
  // 注释、字符串与标识符内容已在 sqlSkeleton 中剔除，此处仅剩真实 SQL 骨架
  if (/[\u4e00-\u9fa5]/.test(cleaned)) return false
  return true
}

import { FREE_MODEL_BASE_URL } from './types'
import type { AiConfig, ModelConfig } from './types'

/** 
 * 判断当前配置是否有可用的大模型密钥。
 * - 用户自定义模型需要有非空且不以'（'开头的 apiKey；
 * - 免费模型（baseURL 为 Kilo 网关）不需要 apiKey。
 * @param config 当前选中模型的 AiConfig（含 apiKey, baseURL, model）
 * @param models 所有模型列表（用于识别免费模型）
 */
export function hasAiKey(
  config: AiConfig,
  models?: ModelConfig[]
): boolean {
  // 先检查当前选中模型是否为免费模型（通过 model 字段匹配）
  if (models && models.length > 0) {
    const activeModel = models.find((m) => m.model === config.model)
    if (activeModel && activeModel.baseURL === FREE_MODEL_BASE_URL) {
      return true
    }
  }
  // 否则要求有正常 apiKey
  return Boolean(config.apiKey) && !config.apiKey.startsWith('（')
}

/** 复制文本到剪贴板；不可用时静默失败（不阻塞右键菜单） */
export async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    /* 剪贴板不可用（权限/非安全上下文）时忽略 */
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 按本地时区格式化为 YYYY-MM-DD HH:mm:ss（丢弃毫秒） */
function formatLocalDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/**
 * 判断并格式化时间值：
 * - Date / 时间戳数字 → 本地时区 YYYY-MM-DD HH:mm:ss
 * - 带时区标记的 ISO 字符串（...Z / ±hh:mm）→ 转换到本地时区
 * - 无时区的日期时间字符串 → 视为本地墙钟时间，去掉毫秒
 * - 非时间值返回 null（调用方按普通文本展示）
 */
export function formatDateTimeValue(v: unknown): string | null {
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : formatLocalDateTime(v)
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
      const d = new Date(s)
      return Number.isNaN(d.getTime()) ? null : formatLocalDateTime(d)
    }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) {
      return s.replace(/\.\d+$/, '')
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) {
      return s.replace('T', ' ').replace(/\.\d+$/, '')
    }
  }
  return null
}

/**
 * 判断用户输入是否是「继续执行上次未完成任务」这类续接指令。
 * 这类指令本身不含任务内容（如「继续执行任务」「继续」），模型无法据此工作，
 * 需要把上次中断的真实请求还原出来再交给模型。
 */
export function isContinueCommand(input: string): boolean {
  const s = String(input ?? '').trim()
  if (!s) return false
  // 必须整体就是一句续接指令，不能是「继续执行删除任务」这种自带任务的句子
  const patterns = [
    /^(请)?继续(执行)?(任务|吧|吧。|。|！|!)?$/,
    /^(请)?继续(刚才|上次|之前)(的)?(任务|工作|操作)?$/,
    /^继续执行(刚才|上次|之前)(的)?(任务|工作|操作)?$/,
    /^接着(做|执行|继续)(吧|。)?$/,
    /^continue(\s+(task|please))?$/i
  ]
  return patterns.some((re) => re.test(s))
}

/**
 * 构造续接请求：把上次中断的真实请求还原出来，并明确告诉模型这是续接，
 * 避免模型把「继续执行任务」误解为要去数据库里查「任务表」。
 * @param continueText 用户本次输入的续接指令（仅用于展示语义）
 * @param lastRequest 上次中断任务的真实请求（store.aiRequest）
 */
export function buildContinuePrompt(continueText: string, lastRequest: string, locale: 'zh-CN' | 'en' = 'zh-CN'): string {
  const base = lastRequest.trim()
  if (!base) return continueText
  if (locale === 'en') {
    return (
      `${base}\n\n` +
      `[Continuation] The previous task was left unfinished because the model call failed or was interrupted. The user has switched to an available model and asked to continue.` +
      `Continue the unfinished part of the above task "${base}" and complete the original data task directly.` +
      `Do NOT query or inspect any "task table / log table / record table" in the database to look for a so-called "unfinished task" —` +
      `the request to resume is this very message. If part of the write operations was already completed, continue from where it stopped using the completed steps and SQL in the conversation history,` +
      `and avoid re-executing write operations that have already been done.`
    )
  }
  return (
    `${base}\n\n` +
    `【续接说明】上次的这个任务因模型调用失败或中断而未完成，现在用户已切换到可用模型并要求继续执行。` +
    `请继续执行上面「${base}」这个任务的未完成部分，直接完成原本的数据任务。` +
    `不要去查询或检查数据库里的「任务表 / 日志表 / 记录表」来找所谓「未完成的任务」——` +
    `待续接的就是上面这条请求本身。若上次已经执行了部分写操作，结合对话历史里已完成的步骤与 SQL，` +
    `从中断处继续，避免重复执行已完成的写操作。`
  )
}
