import {
  chatWithTools,
  type ChatMessage,
  type ChatCompletionResult,
  type ContentPart,
  type ToolSpec,
  type LLMOptions,
  type ToolCall,
  type ChatCallOptions,
  type StreamDelta,
  type TokenUsage
} from './llm'
import {
  computeCacheKey,
  createCacheEntry,
  sharedLlmCache,
  type CacheableCompletion
} from './llmCache'
import { isReadonlyCommand, isSqlType, systemPromptFor, type DbType } from './dialect'
import { trimMessages } from './contextBudget'
import {
  extractReferencedTables,
  diagnoseSql,
  normalizeIdentifier,
  type TableSchema
} from './sqlDiagnose'
import { normalizeFinalAnswer } from '../src/agentSteps'
import { randomUUID } from 'node:crypto'

/** 生成一次任务的展示流标识（渲染层未指定时兜底，保证直接调用 runAgent 也不会串台） */
function makeRunId(): string {
  try {
    return randomUUID()
  } catch {
    return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

/** 按数据库类型给出「被执行的语句」的叫法，避免 Redis / MongoDB 界面上出现 SQL 字样 */
function commandNoun(type: DbType, locale: Locale = 'zh-CN'): string {
  const en = type === 'redis' ? 'Redis command' : type === 'mongodb' ? 'MongoDB operation' : 'SQL statement'
  if (locale === 'en') return en
  return type === 'redis' ? 'Redis 命令' : type === 'mongodb' ? 'MongoDB 操作' : 'SQL 语句'
}

/**
 * 从只读 SQL 中提取主表名（FROM 后第一个标识符），用于在查询报错时自动回查真实结构。
 *
 * 复用 sqlDiagnose 的容错提取：先把拼错的关键字归一化（如 feom → FROM），
 * 因此即便 FROM 写错也能定位主表、拿到真实字段结构，不再因关键字笔误而放弃自愈。
 * 兼容反引号 / 双引号 / 方括号包裹与 schema.table 前缀。
 */
/** 按分号拆分 SQL 语句，忽略字符串字面量中的分号，过滤空片段 */
function splitSqlStatements(sql: string): string[] {
  const out: string[] = []
  let buf = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) inDouble = !inDouble
    if (ch === ';' && !inSingle && !inDouble) {
      if (buf.trim()) out.push(buf.trim())
      buf = ''
    } else {
      buf += ch
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}

export function extractPrimaryTable(sql: string): string | undefined {
  return extractReferencedTables(sql)[0]
}

export type LLMClient = typeof chatWithTools

/** 界面语言：决定发给模型的系统提示词、工具定义、工具结果回填与错误分析文案 */
export type Locale = 'zh-CN' | 'en'

/**
 * 提示词附件（与渲染层 src/types.ts 的 Attachment 结构一致）。
 * - image：图片走多模态 image_url，content 为 base64 data URL
 * - text：其它文件按 UTF-8 读取，注入到本轮用户文本
 */
export interface Attachment {
  name: string
  mime: string
  size: number
  kind: 'image' | 'text'
  content: string
}

/** 文本附件限长，避免 10MB 文本文件直接撑爆模型上下文 */
function capAttachmentText(text: string, locale: Locale = 'zh-CN'): string {
  if (text.length <= MAX_ATTACHMENT_TEXT_CHARS) return text
  return locale === 'en'
    ? `${text.slice(0, MAX_ATTACHMENT_TEXT_CHARS)}\n… (attachment too long, truncated; original ${text.length} characters)`
    : `${text.slice(0, MAX_ATTACHMENT_TEXT_CHARS)}\n…（附件过长已截断，原 ${text.length} 字符）`
}

/**
 * 把用户请求 + 附件构造成消息 content：
 * - 无图片时仍返回纯文本字符串（兼容历史持久化与所有模型）；
 * - 有图片时返回 OpenAI 兼容的多模态片段数组：文本片段（含请求 + 文本附件）
 *   在前，每个图片各一个 image_url 片段。
 */
export function buildUserContent(
  request: string,
  attachments: Attachment[] = [],
  locale: Locale = 'zh-CN'
): string | ContentPart[] {
  const images = attachments.filter((a) => a.kind === 'image' && a.content)
  const texts = attachments.filter((a) => a.kind === 'text' && a.content)
  const renderText = (a: Attachment) =>
    locale === 'en'
      ? `[Attachment: ${a.name}]\n${capAttachmentText(a.content, locale)}\n[/Attachment]`
      : `【附件：${a.name}】\n${capAttachmentText(a.content, locale)}\n【/附件】`
  if (images.length === 0) {
    if (texts.length === 0) return request
    return `${request}\n\n${texts.map(renderText).join('\n\n')}`
  }
  const parts: ContentPart[] = []
  let textPart = request
  if (texts.length > 0) {
    textPart += '\n\n' + texts.map(renderText).join('\n\n')
  }
  parts.push({ type: 'text', text: textPart })
  for (const img of images) {
    parts.push({ type: 'image_url', image_url: { url: img.content, detail: 'auto' } })
  }
  return parts
}

/** 供 Agent 使用的数据库适配接口（便于测试时注入 mock） */
export interface DbAdapter {
  listTables(): Promise<string[]>
  describeTable(table: string): Promise<{ table: string; comment: string; columns: any[] }>
  sampleRows(table: string, limit?: number): Promise<{ columns: string[]; rows: any[] }>
  runReadonlySql(sql: string): Promise<{ columns: string[]; rows: any[]; durationMs: number }>
}

export type AgentStepType =
  | 'info'
  | 'tool'
  | 'warn'
  | 'result'
  | 'sql'
  | 'user'
  | 'sql-analysis'
  | 'status'

/** 执行阶段（type=status 的步骤使用） */
export type StepPhase =
  | 'waiting' // 等待模型响应
  | 'thinking' // 思考中
  | 'deep' // 深度思考中（收到推理内容）
  | 'responding' // 模型响应中
  | 'tool' // 工具执行中（如 SQL 执行中）
  | 'done'
  | 'error'

export interface AgentStep {
  type: AgentStepType
  text: string
  data?: any
  /** 步骤唯一标识：用于就地更新同一条步骤（状态推进），仅在同一次任务内唯一 */
  id?: string
  /** 所属任务标识：隔离跨任务的同名 id（如每次任务都会重新出现的 llm-0） */
  runId?: string
  /** 当前执行阶段 */
  phase?: StepPhase
  /** 运行状态：running 显示动画，done/error 收尾 */
  status?: 'running' | 'done' | 'error'
  /** 时间戳（毫秒），用于计算耗时 */
  time?: number
}

export interface PendingAction {
  sql: string
  explanation: string
  toolCallId: string
  /** 同一轮里并行提交的多条写操作（逐条单独确认时用）；单条时为空 */
  actions?: Array<{ sql: string; explanation: string; toolCallId: string }>
  /** 多表批量操作清单：用户勾选表后由主进程生成 SQL */
  tableAction?: { operation: 'truncate' | 'delete' | 'drop'; tables: string[]; explanation: string }
}

export interface AgentResult {
  answer: string
  steps: AgentStep[]
  pendingAction?: PendingAction
  /** 最近一次只读查询的结果，便于直接展示 */
  data?: { columns: string[]; rows: any[] }
  /** 等待工具结果续跑时携带的 tool_call id */
  pendingToolCallId?: string
  /** token 用量（逐轮累计；模型不返回 usage 时为 null） */
  usage?: TokenUsage | null
  /** 任务完成时间戳（毫秒） */
  finishedAt?: number
  /** 本次任务命中缓存的模型调用轮数（命中即未调用大模型） */
  cacheHits: number
  /** 本次任务的模型调用总轮数（命中 + 真实调用），用于计算缓存命中率 */
  totalCalls?: number
}

/** 把单轮模型响应的 usage 累加到汇总对象上 */
function accumulateUsage(total: TokenUsage | null, usage: TokenUsage | null | undefined): TokenUsage | null {
  if (!usage) return total
  const base: TokenUsage = total ?? { prompt: 0, completion: 0, total: 0 }
  return {
    prompt: base.prompt + (usage.prompt || 0),
    completion: base.completion + (usage.completion || 0),
    total: base.total + (usage.total || 0)
  }
}

const MAX_STEPS = 12
/** 缓存键保留的最近消息条数：足以区分上下文（如「重新生成」在不同对话中的含义），又不至于因历史增长频繁失效 */
const CACHE_CONTEXT_MESSAGES = 8
/** 工具结果写入历史前的限长：行数 / 列数 / 单元格字符数 / 总字符数 */
const MAX_ROWS_IN_CONTEXT = 30
const MAX_COLUMNS_IN_CONTEXT = 20
const MAX_CELL_CHARS = 160
const MAX_RESULT_CHARS = 8000
/** 表列表 / 键列表在历史中的最大展示条数 */
const MAX_LIST_ITEMS_IN_CONTEXT = 100
/** describe_table 在历史中的最大字段数 */
const MAX_DESCRIBE_COLUMNS = 160
/** 文本附件注入提示词前的最大字符数 */
const MAX_ATTACHMENT_TEXT_CHARS = 50000

const TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_tables',
      description: '列出当前数据库中所有表的名称。',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'describe_table',
      description: '查看某个表的字段结构、类型、注释以及表注释。',
      parameters: {
        type: 'object',
        properties: { table: { type: 'string', description: '表名' } },
        required: ['table']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'sample_rows',
      description: '抽样查看某个表的前 N 行数据，用于了解数据内容。',
      parameters: {
        type: 'object',
        properties: {
          table: { type: 'string', description: '表名' },
          limit: { type: 'number', description: '抽样行数，默认 20' }
        },
        required: ['table']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'execute_readonly_sql',
      description: '执行当前数据库的只读查询并返回结果。SQL 类传只读 SQL（SELECT/SHOW/EXPLAIN/WITH）；Redis 传只读命令（GET/HGETALL/ZRANGE/SCAN 等，参数用空格分隔）；MongoDB 传只读查询 JSON。不能用于写操作。',
      parameters: {
        type: 'object',
        properties: { sql: { type: 'string', description: '只读 SQL 语句 / Redis 命令 / MongoDB 查询 JSON' } },
        required: ['sql']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_write',
      description: '提交一个写操作方案，包含完整语句与中文说明，等待用户确认后才会执行。SQL 类传 SQL，Redis 传命令，MongoDB 传操作 JSON。',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: '完整的写操作 SQL / Redis 命令 / MongoDB 操作 JSON' },
          explanation: { type: 'string', description: '用中文说明这个写操作的目的与影响' }
        },
        required: ['sql', 'explanation']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_table_action',
        description: '当任务涉及【多个表】的同类批量操作（清空数据/删除数据/删除表）时，用这个工具提交表名清单，而不是逐表调用 propose_write。用户会在界面勾选要操作的表，系统按数据库方言确定性生成 SQL（每条语句一行），用户再次确认后一次性执行。',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['truncate', 'delete', 'drop'],
              description: '操作类型：truncate=清空数据保留结构；delete=删除全部数据；drop=连同表结构一起删除'
            },
            tables: {
              type: 'array',
              items: { type: 'string' },
              description: '涉及的表名清单（只放表名，不要带 SQL 关键字）'
            },
            explanation: { type: 'string', description: '用中文说明这个批量操作的目的与影响' }
          },
          required: ['operation', 'tables', 'explanation']
        }
      }
    }
]

/** 英文界面的工具定义：description 直接影响模型输出语言（尤其 explanation 要求用中文说明会污染英文界面输出） */
const TOOLS_EN: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_tables',
      description: 'List the names of all tables in the current database.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'describe_table',
      description: "Inspect a table's column structure, types, comments, and table comment.",
      parameters: {
        type: 'object',
        properties: { table: { type: 'string', description: 'Table name' } },
        required: ['table']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'sample_rows',
      description: 'Sample the first N rows of a table to understand its data.',
      parameters: {
        type: 'object',
        properties: {
          table: { type: 'string', description: 'Table name' },
          limit: { type: 'number', description: 'Number of rows to sample, default 20' }
        },
        required: ['table']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'execute_readonly_sql',
      description: 'Run a read-only query against the current database and return results. For SQL databases pass read-only SQL (SELECT/SHOW/EXPLAIN/WITH); for Redis pass read-only commands (GET/HGETALL/ZRANGE/SCAN, etc., arguments separated by spaces); for MongoDB pass a read-only query JSON. Never use for write operations.',
      parameters: {
        type: 'object',
        properties: { sql: { type: 'string', description: 'Read-only SQL / Redis command / MongoDB query JSON' } },
        required: ['sql']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_write',
      description: 'Submit a write-operation proposal containing the full statement and an explanation; it executes only after the user confirms. For SQL pass SQL, for Redis pass a command, for MongoDB pass an operation JSON.',
      parameters: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'Full write SQL / Redis command / MongoDB operation JSON' },
          explanation: { type: 'string', description: 'Explain the purpose and impact of this write operation in English' }
        },
        required: ['sql', 'explanation']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_table_action',
      description: 'When a task involves bulk operations of the same kind on MULTIPLE tables (truncate/delete/drop), use this tool to submit the table list instead of calling propose_write per table. The user will check the tables in the UI, the system generates SQL deterministically per dialect (one statement per line), and after a second confirmation all statements execute at once.',
      parameters: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: ['truncate', 'delete', 'drop'],
            description: 'Operation type: truncate=clear data keeping structure; delete=delete all rows; drop=remove the table including its structure'
          },
          tables: {
            type: 'array',
            items: { type: 'string' },
            description: 'List of table names (names only, no SQL keywords)'
          },
          explanation: { type: 'string', description: 'Explain the purpose and impact of this bulk operation in English' }
        },
        required: ['operation', 'tables', 'explanation']
      }
    }
  }
]

/** 按界面语言选择发给大模型的工具定义 */
function toolsForLocale(locale: 'zh-CN' | 'en'): ToolSpec[] {
  return locale === 'en' ? TOOLS_EN : TOOLS
}

/** 单元格序列化并限长，避免超长字符串 / 大对象把上下文撑爆 */
function cellText(v: any): string {
  let s: string
  try {
    const json = JSON.stringify(v)
    s = json === undefined ? String(v) : json
  } catch {
    s = String(v)
  }
  return s.length > MAX_CELL_CHARS ? s.slice(0, MAX_CELL_CHARS) + '…' : s
}

/** 超长文本块统一截断并注明原长度 */
function capTextBlock(text: string, max = MAX_RESULT_CHARS, locale: Locale = 'zh-CN'): string {
  return text.length > max
    ? locale === 'en'
      ? `${text.slice(0, max)}\n… (truncated: original ${text.length} characters)`
      : `${text.slice(0, max)}\n…（内容过长已截断，原 ${text.length} 字符）`
    : text
}

function formatRows(columns: string[], rows: any[], locale: Locale = 'zh-CN'): string {
  const en = locale === 'en'
  const cols = columns.slice(0, MAX_COLUMNS_IN_CONTEXT)
  const omittedCols = columns.length - cols.length
  const shown = rows.slice(0, MAX_ROWS_IN_CONTEXT)
  const head = cols.join(' | ')
  const lines = shown.map((r) => cols.map((c) => cellText(r[c])).join(' | '))
  let more = ''
  if (rows.length > shown.length)
    more += en ? `\n… ${rows.length - shown.length} more row(s) not shown` : `\n… 还有 ${rows.length - shown.length} 行未展示`
  if (omittedCols > 0)
    more += en ? `\n… ${omittedCols} more column(s) not shown` : `\n… 还有 ${omittedCols} 列未展示`
  return capTextBlock(
    en ? `Columns: ${head}\n${lines.join('\n') || '(no data)'}${more}` : `列：${head}\n${lines.join('\n') || '(无数据)'}${more}`,
    MAX_RESULT_CHARS,
    locale
  )
}

/** 表名 / 键名 / 集合名列表：只展示前 N 个并注明总数 */
function formatNameList(items: string[], locale: Locale = 'zh-CN'): string {
  const shown = items.slice(0, MAX_LIST_ITEMS_IN_CONTEXT).join(', ')
  if (items.length <= MAX_LIST_ITEMS_IN_CONTEXT) return shown
  return locale === 'en'
    ? `${shown}, … (${items.length} total, showing first ${MAX_LIST_ITEMS_IN_CONTEXT})`
    : `${shown}，…（共 ${items.length} 个，仅展示前 ${MAX_LIST_ITEMS_IN_CONTEXT} 个）`
}

/** 各阶段在界面上的文案（中文） */
export const LLM_PHASE_LABEL: Record<StepPhase, string> = {
  waiting: '等待模型响应',
  thinking: '思考中',
  deep: '深度思考中',
  responding: '模型响应中',
  tool: '执行中',
  done: '完成',
  error: '失败'
}

/** 英文界面的阶段文案：英文界面下执行过程不能出现中文 */
export const LLM_PHASE_LABEL_EN: Record<StepPhase, string> = {
  waiting: 'Waiting for the model',
  thinking: 'Thinking',
  deep: 'Reasoning',
  responding: 'Responding',
  tool: 'Running',
  done: 'Done',
  error: 'Failed'
}

export function phaseLabel(phase: StepPhase, locale: Locale = 'zh-CN'): string {
  return (locale === 'en' ? LLM_PHASE_LABEL_EN : LLM_PHASE_LABEL)[phase] || phase
}

/** 根据流式增量判断当前阶段 */
function phaseOfDelta(delta: StreamDelta): StepPhase {
  if (delta.reasoning) return 'deep'
  if (delta.content) return 'responding'
  return 'thinking'
}

/**
 * 模型调用进度追踪器：把增量输出映射为状态步骤。
 * - 阶段变化（等待→思考→深度思考→响应）立即推送，保证用户看得到状态流转；
 * - 同一阶段内按 120ms 节流，避免高频 IPC 拖慢界面。
 */
export function createLlmProgress(
  stepId: string,
  emit: (s: AgentStep) => void,
  locale: Locale = 'zh-CN'
) {
  let reasoning = ''
  let text = ''
  let lastPush = 0
  let curPhase: StepPhase = 'waiting'

  const pushPhase = (phase: StepPhase) => {
    curPhase = phase
    emit({
      id: stepId,
      type: 'status',
      phase,
      text: phaseLabel(phase, locale),
      status: 'running',
      data: { reasoning, content: text },
      time: Date.now()
    })
  }

  return {
    /** 追加一段模型输出并按需推送 */
    pushDelta: (delta: StreamDelta) => {
      if (delta.reasoning) reasoning += delta.reasoning
      if (delta.content) text += delta.content
      const next = phaseOfDelta(delta)
      const now = Date.now()
      if (next !== curPhase || now - lastPush >= 120) {
        lastPush = now
        pushPhase(next)
      }
    },
    /** 收敛为完成态（保留完整思考过程与响应内容供展开查看） */
    finish: () => {
      emit({
        id: stepId,
        type: 'status',
        phase: 'done',
        text: phaseLabel('done', locale),
        status: 'done',
        data: { reasoning, content: text },
        time: Date.now()
      })
    },
    pushPhase
  }
}

/**
 * 创建一段新的对话历史（仅含 system 提示）。
 * 对话历史由调用方持有并按连接维度持久化，从而支持多轮上下文。
 */
export function initHistory(dbType: DbType = 'mysql', locale: 'zh-CN' | 'en' = 'zh-CN'): ChatMessage[] {
  return [{ role: 'system', content: systemPromptFor(dbType, locale) }]
}

/**
 * 判断对话历史的 system 提示词是否仍与当前界面语言一致。
 *
 * 为什么需要它：切换语言只替换 system 一条是不够的——历史里累积的 user / assistant /
 * tool 回灌仍是旧语言，模型会跟随上下文继续用旧语言回答；同时缓存键窗口不含 system，
 * 旧语言响应可能被回放。因此一旦 system 漂移，调用方必须重置该连接历史并清空其缓存。
 */
export function systemLanguageChanged(
  history: ChatMessage[],
  dbType: DbType,
  locale: 'zh-CN' | 'en'
): boolean {
  const expected = initHistory(dbType, locale)[0]
  const current = history[0]
  return !current || current.role !== 'system' || current.content !== expected.content
}

/** completeWithCache 的入参：描述一次模型调用的全部缓存要素 */
export interface CompleteWithCacheParams {
  /** 命名空间：按连接隔离，避免不同数据库的计划互相命中 */
  namespace: string
  dbType: DbType
  llm: LLMOptions
  /** 实际发给模型的消息（完整多轮历史，模型必须能看到上下文） */
  messages: ChatMessage[]
  /**
   * 用于计算缓存键的消息窗口。不传则等于 messages。
   * 与 messages 分离的原因：缓存键只需要能区分「当前任务 + 最近上下文」，
   * 而发给模型必须是完整历史，否则模型会忘记前面几轮对话。
   */
  cacheMessages?: ChatMessage[]
  /** 模型上下文窗口（token），用于发送前按预算裁剪消息 */
  contextWindow?: number
  tools: ToolSpec[]
  signal?: AbortSignal
  onDelta?: (delta: StreamDelta) => void
  llmClient?: LLMClient
  now?: number
}

/**
 * 先查缓存，再决定是否调用大模型：
 * - 命中：直接回放缓存的响应（不调用模型），并记录一条命中历史；
 * - 未命中：调用模型，把响应写入缓存，并记录一条未命中历史。
 *
 * 工具（SQL 等）不在这里执行，调用方拿到响应后照常执行，因此数据始终是实时的。
 */
export async function completeWithCache(
  params: CompleteWithCacheParams
): Promise<{ completion: ChatCompletionResult; fromCache: boolean }> {
  const now = params.now ?? Date.now()
  const cache = sharedLlmCache()
  // 实际发给模型：完整多轮历史（按上下文预算裁剪，只影响副本不改调用方 history）
  const messages = trimMessages(params.messages, params.contextWindow)
  // 缓存键窗口：默认等于 messages；调用方可只传「当前任务 + 最近上下文」以提高命中率
  const cacheSource = params.cacheMessages ?? params.messages
  const keyMessages = trimMessages(cacheSource, params.contextWindow)
  const key = computeCacheKey({
    namespace: params.namespace,
    dbType: params.dbType,
    llm: { baseURL: params.llm.baseURL, model: params.llm.model },
    messages: keyMessages,
    tools: params.tools
  })
  const cached = cache.getEntry(key, now)
  if (cached) {
    cache.recordHistory({
      key,
      namespace: params.namespace,
      model: params.llm.model,
      dbType: params.dbType,
      messageCount: messages.length,
      hit: true,
      at: now
    })
    return {
      fromCache: true,
      completion: {
        content: cached.completion.content,
        tool_calls: cached.completion.tool_calls,
        reasoning: cached.completion.reasoning ?? null,
        // 命中不重复计入 token 用量（这次并没有真实消耗）
        usage: null
      }
    }
  }

  const llmClient = params.llmClient ?? chatWithTools
  const completion = await llmClient(params.llm, messages, params.tools, {
    signal: params.signal,
    onDelta: params.onDelta
  })
  const entry = createCacheEntry(
    key,
    {
      namespace: params.namespace,
      dbType: params.dbType,
      llm: { baseURL: params.llm.baseURL, model: params.llm.model },
      messages
    },
    completion as CacheableCompletion,
    now
  )
  if (entry) cache.putEntry(entry)
  cache.recordHistory({
    key,
    namespace: params.namespace,
    model: params.llm.model,
    dbType: params.dbType,
    messageCount: messages.length,
    hit: false,
    at: now
  })
  return { completion, fromCache: false }
}

export async function runAgent(params: {
  db: DbAdapter
  llm: LLMOptions
  request: string
  /** 调用方持有的对话历史（含 system 及之前所有轮次），会被原地追加本轮内容 */
  history: ChatMessage[]
  onStep?: (step: AgentStep) => void
  /** 可注入的 LLM 客户端，默认使用 OpenAI 兼容实现（便于测试） */
  llmClient?: LLMClient
  /** 可选的中断回调：每次推理轮次前调用，被中断时抛出错误以终止任务 */
  shouldAbort?: () => void
  /** 中断信号：透传给底层 fetch，真正取消进行中的模型请求 */
  signal?: AbortSignal
  /** 当前连接的数据库类型，用于切换 SQL 方言与只读判断 */
  dbType?: DbType
  /** 提示词附件：图片走多模态、文本注入提示词 */
  attachments?: Attachment[]
  /** 展示流任务标识：由渲染层生成，保证跨任务的同名步骤 id 不会互相覆盖 */
  runId?: string
  /** 缓存命名空间：按连接隔离，保证不同数据库的模型计划不会互相命中 */
  cacheNamespace?: string
  /** 模型上下文窗口（token），发送前按预算裁剪消息 */
  contextWindow?: number
  /** 界面语言：决定发给模型的工具定义语言（英文界面下 explanation 要求用英文说明） */
  locale?: 'zh-CN' | 'en'
}): Promise<AgentResult> {
  const { db, llm, request, history, onStep, llmClient = chatWithTools, shouldAbort, signal } = params
  const dbType = params.dbType ?? 'mysql'
  const cacheNamespace = params.cacheNamespace ?? ''
  const contextWindow = params.contextWindow
  const locale: Locale = params.locale ?? 'zh-CN'
  const tools = toolsForLocale(locale)
  const taskRunId = params.runId ?? makeRunId()
  const steps: AgentStep[] = []
  // 带 id 的步骤就地更新（状态推进），否则追加；每条步骤都打上本次任务的 runId
  const emit = (s: AgentStep) => {
    const tagged: AgentStep = { ...s, runId: s.runId ?? taskRunId }
    const idx = tagged.id ? steps.findIndex((x) => x.id === tagged.id) : -1
    if (idx >= 0) steps[idx] = tagged
    else steps.push(tagged)
    onStep?.(tagged)
  }

  // 在已有历史（含多轮上下文）基础上追加本轮用户请求（含附件）
  history.push({ role: 'user', content: buildUserContent(request, params.attachments, locale) })
  // 缓存窗口起点：只取「本次任务的用户消息及其之后」的对话作为缓存键，
  // 这样同一请求在重新执行 / 新标签页 / 重连恢复时都能命中（见 llmCache.ts）。
  const taskStartIndex = history.length - 1

  let pendingAction: PendingAction | undefined
  const pendingActions: Array<{ sql: string; explanation: string; toolCallId: string }> = []
  let pendingToolCallId: string | undefined
  let lastData: { columns: string[]; rows: any[] } | undefined
  // 逐轮累计 token 用量（模型不返回 usage 时保持 null）
  let usageTotal: TokenUsage | null = null
  // 命中缓存的轮数（命中即未调用大模型）
  let cacheHits = 0
  // 模型调用总轮数（每次循环一轮，含命中与真实调用）
  let totalCalls = 0

  for (let i = 0; i < MAX_STEPS; i++) {
    shouldAbort?.() // 每轮推理前检查是否已被手动停止
    totalCalls += 1

    // —— 模型调用状态步骤：等待模型响应 → 思考中 / 深度思考中 → 模型响应中 ——
    const llmStepId = `llm-${i}`
    const progress = createLlmProgress(llmStepId, emit, locale)
    progress.pushPhase('waiting')

    // 先查缓存：命中则回放响应，不再调用大模型
    const { completion, fromCache } = await completeWithCache({
      namespace: cacheNamespace,
      dbType,
      llm,
      // 发给模型：完整多轮历史，模型必须能看到前面几轮（否则答非所问）
      messages: history,
      // 缓存键：当前任务窗口 + 最近上下文，既能区分上下文又保持较高命中率
      cacheMessages: history.slice(Math.max(taskStartIndex - CACHE_CONTEXT_MESSAGES, 0)),
      contextWindow,
      tools,
      signal,
      onDelta: (delta) => progress.pushDelta(delta),
      llmClient
    })

    if (fromCache) {
      cacheHits += 1
      emit({
        id: llmStepId,
        type: 'status',
        phase: 'done',
        text: locale === 'en' ? 'Cache hit, model call skipped' : '缓存命中，跳过模型调用',
        status: 'done',
        // 保留缓存的思考 / 响应内容，便于展开查看（命中未真实消耗 token）
        data: { cacheHit: true, reasoning: completion.reasoning ?? '', content: completion.content ?? '' },
        time: Date.now()
      })
    } else {
      usageTotal = accumulateUsage(usageTotal, completion.usage)
      // 收敛模型调用步骤：完成后仍可展开查看思考过程与响应内容
      progress.finish()
    }

    const toolCalls = completion.tool_calls

    if (!toolCalls || toolCalls.length === 0) {
      // 正常收尾：记录 assistant 的最终回复
      history.push({ role: 'assistant', content: completion.content || '' })
      return {
        answer: normalizeFinalAnswer(completion.content, locale),
        steps,
        pendingAction,
        pendingToolCallId,
        data: lastData,
        usage: usageTotal,
        finishedAt: Date.now(),
        cacheHits,
        totalCalls
      }
    }

    // 记录 assistant 的工具调用
    history.push({
      role: 'assistant',
      content: completion.content || '',
      tool_calls: toolCalls
    })

    for (let ti = 0; ti < toolCalls.length; ti++) {
      const call = toolCalls[ti]
      const toolStepId = `tool-${i}-${ti}`
      const running = toolRunningInfo(call, dbType, locale)
      emit({
        id: toolStepId,
        type: 'status',
        phase: 'tool',
        text: running.label,
        status: 'running',
        data: running.data,
        time: Date.now()
      })
      const result = await dispatchTool(call, db, emit, toolStepId, dbType, locale)
      if (result.pending) {
        // 写操作方案：保留 function call 处于“打开”状态，不回填工具结果，
        // 待用户在界面逐条确认（ai:approveWrite）后再继续对话。
        const act = { sql: result.pending.sql, explanation: result.pending.explanation, toolCallId: call.id }
        const actions = pendingActions
        actions.push(act)
        pendingAction = { ...act, actions }
        pendingToolCallId = call.id
        continue
      }
      if (result.tablePending) {
        // 多表批量操作：界面列出表名清单让用户勾选，确认后由主进程生成 SQL 一次执行
        const tp = result.tablePending
        pendingAction = {
          sql: '',
          explanation: tp.explanation,
          toolCallId: call.id,
          tableAction: { operation: tp.operation, tables: tp.tables, explanation: tp.explanation }
        }
        pendingToolCallId = call.id
        continue
      }
      if (result.data) {
        lastData = result.data
      }
      history.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: result.content
      })
    }
    // 本轮工具调用处理完：若有写操作方案等待确认，直接收敛，不再发起下一轮推理
    if (pendingAction) {
      return {
        answer:
          locale === 'en'
            ? 'A write proposal was created and is waiting for your confirmation in the UI.'
            : '已生成写操作方案，等待你在界面上确认执行。',
        steps,
        pendingAction,
        pendingToolCallId,
        data: lastData,
        usage: usageTotal,
        finishedAt: Date.now(),
        cacheHits
      }
    }
  }

  if (pendingAction) {
    return {
      answer:
        locale === 'en'
          ? 'A write proposal was created and is waiting for your confirmation in the UI.'
          : '已生成写操作方案，等待你在界面上确认执行。',
      steps,
      pendingAction,
      pendingToolCallId,
      data: lastData,
      usage: usageTotal,
      finishedAt: Date.now(),
      cacheHits
    }
  }
  emit({
    type: 'warn',
    text:
      locale === 'en'
        ? 'Maximum reasoning steps reached without a conclusion. Try a more specific request.'
        : '已达到最大推理步数，仍未得出结论，请尝试更明确的需求描述。'
  })
  return {
    answer:
      locale === 'en'
        ? 'Maximum reasoning steps reached. Simplify the request or split it into steps.'
        : '已达到最大推理步数，请简化需求或分步执行。',
    steps,
    pendingAction,
    pendingToolCallId,
    data: lastData,
    usage: usageTotal,
    finishedAt: Date.now(),
    cacheHits
  }
}

/**
 * 在写操作被用户确认执行后，把执行结果回填为工具结果并让模型给出最终总结，
 * 从而让多轮对话在“用户确认写操作”这一环也能连贯继续。
 */
export interface ContinueResult {
  answer: string
  usage?: TokenUsage | null
  finishedAt?: number
  /** 续写过程命中缓存的轮数 */
  cacheHits: number
  /** 续写过程的模型调用总轮数 */
  totalCalls: number
  /** 续写过程中模型又提议的写操作（需再次由用户确认） */
  pendingAction?: PendingAction
  /** 挂起的 function call id */
  pendingToolCallId?: string
  /** 最近一次只读查询的数据 */
  data?: { columns: string[]; rows: any[] }
}

export async function continueConversation(params: {
  llm: LLMOptions
  history: ChatMessage[]
  /** 续写阶段的工具适配（只读工具）；不传则模型无法继续执行数据库工具 */
  db?: DbAdapter
  onStep?: (step: AgentStep) => void
  llmClient?: LLMClient
  /** 可选的中断回调：调用模型前检查是否已被手动停止 */
  shouldAbort?: () => void
  /** 中断信号：透传给底层 fetch */
  signal?: AbortSignal
  /** 当前连接的数据库类型，用于沿用同一方言提示词 */
  dbType?: DbType
  /** 展示流任务标识：续写过程独立成组，不覆盖前一次任务的同名步骤 */
  runId?: string
  /** 缓存命名空间：与 runAgent 一致，按连接隔离 */
  cacheNamespace?: string
  /** 模型上下文窗口（token），发送前按预算裁剪消息 */
  contextWindow?: number
  /** 界面语言：决定发给模型的工具定义语言（英文界面下 explanation 要求用英文说明） */
  locale?: 'zh-CN' | 'en'
}): Promise<ContinueResult> {
  const { llm, history, onStep, llmClient = chatWithTools, shouldAbort, signal } = params
  const dbType = params.dbType ?? 'mysql'
  const cacheNamespace = params.cacheNamespace ?? ''
  const contextWindow = params.contextWindow
  const locale: Locale = params.locale ?? 'zh-CN'
  const tools = toolsForLocale(locale)
  const taskRunId = params.runId ?? makeRunId()
  const steps: AgentStep[] = []
  const emit = (s: AgentStep) => {
    const tagged: AgentStep = { ...s, runId: s.runId ?? taskRunId }
    const idx = tagged.id ? steps.findIndex((x) => x.id === tagged.id) : -1
    if (idx >= 0) steps[idx] = tagged
    else steps.push(tagged)
    onStep?.(tagged)
  }

  let usageTotal: TokenUsage | null = null
  let cacheHits = 0
  let totalCalls = 0
  let lastData: { columns: string[]; rows: any[] } | undefined
  let pendingAction: PendingAction | undefined
  let pendingToolCallId: string | undefined

  // 与 runAgent 一致的工具循环：确认写操作后模型可能继续提交新的写操作或调用只读工具，
  // 这些 tool_calls 必须继续分派执行，否则「继续清理其它表」会丢失。
  for (let round = 0; round < MAX_STEPS; round++) {
    shouldAbort?.() // 每轮推理前检查是否已被手动停止
    totalCalls += 1

    const progress = createLlmProgress(`continue-llm-${round}`, emit, locale)
    progress.pushPhase('waiting')

    const { completion, fromCache } = await completeWithCache({
      namespace: cacheNamespace,
      dbType,
      llm,
      messages: history,
      contextWindow,
      tools,
      signal,
      onDelta: (delta) => progress.pushDelta(delta),
      llmClient
    })

    if (fromCache) {
      cacheHits += 1
      emit({
        id: `continue-llm-${round}`,
        type: 'status',
        phase: 'done',
        text: locale === 'en' ? 'Cache hit, model call skipped' : '缓存命中，跳过模型调用',
        status: 'done',
        data: { cacheHit: true, reasoning: completion.reasoning ?? '', content: completion.content ?? '' },
        time: Date.now()
      })
    } else {
      usageTotal = accumulateUsage(usageTotal, completion.usage)
      progress.finish()
    }

    const toolCalls = completion.tool_calls

    if (!toolCalls || toolCalls.length === 0) {
      // 正常收尾：记录 assistant 的最终回复
      const content = completion.content ?? ''
      history.push({ role: 'assistant', content })
      if (content.trim()) emit({ type: 'result', text: content })
      return {
        answer: normalizeFinalAnswer(content, locale),
        usage: usageTotal,
        finishedAt: Date.now(),
        cacheHits,
        totalCalls,
        data: lastData
      }
    }

    // 记录 assistant 的工具调用
    history.push({
      role: 'assistant',
      content: completion.content ?? '',
      tool_calls: toolCalls
    })

    const actions: Array<{ sql: string; explanation: string; toolCallId: string }> = []
    for (let ti = 0; ti < toolCalls.length; ti++) {
      const call = toolCalls[ti]
      const toolStepId = `continue-tool-${round}-${ti}`
      const running = toolRunningInfo(call, dbType, locale)
      emit({
        id: toolStepId,
        type: 'status',
        phase: 'tool',
        text: running.label,
        status: 'running',
        data: running.data,
        time: Date.now()
      })
      // 未传 db 时无法执行工具：给模型回灌明确错误，让它改用文字说明
      const result = params.db
        ? await dispatchTool(call, params.db, emit, toolStepId, dbType, locale)
        : {
            content:
              locale === 'en'
                ? `Error: no database tool is attached during continuation, so ${call.function.name} cannot run. Describe the remaining steps in text instead.`
                : `错误：续写阶段未连接数据库工具，无法执行 ${call.function.name}。请用文字说明后续操作。`
          }
      if (result.pending) {
        const act = {
          sql: result.pending.sql,
          explanation: result.pending.explanation,
          toolCallId: call.id
        }
        actions.push(act)
        pendingAction = { ...act, actions }
        pendingToolCallId = call.id
        continue
      }
      if (result.tablePending) {
        const tp = result.tablePending
        pendingAction = {
          sql: '',
          explanation: tp.explanation,
          toolCallId: call.id,
          tableAction: { operation: tp.operation, tables: tp.tables, explanation: tp.explanation }
        }
        pendingToolCallId = call.id
        continue
      }
      if (result.data) lastData = result.data
      history.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: result.content
      })
    }

    // 本轮产生了新的写操作方案：挂起等待用户再次确认
    if (pendingAction) {
      return {
        answer:
          locale === 'en'
            ? 'A follow-up write proposal was created and is waiting for your confirmation in the UI.'
            : '已生成后续写操作方案，等待你在界面上确认执行。',
        usage: usageTotal,
        finishedAt: Date.now(),
        cacheHits,
        totalCalls,
        pendingAction,
        pendingToolCallId,
        data: lastData
      }
    }
  }

  return {
    answer:
      locale === 'en'
        ? 'Maximum reasoning steps reached. Simplify the request or split it into steps.'
        : '已达到最大推理步数，请简化需求或分步执行。',
    usage: usageTotal,
    finishedAt: Date.now(),
    cacheHits,
    totalCalls,
    data: lastData
  }
}

/** 解析工具参数（容错：解析失败返回空对象） */
function parseToolArgs(call: ToolCall): Record<string, any> {
  try {
    return call.function.arguments ? JSON.parse(call.function.arguments) : {}
  } catch {
    return {}
  }
}

/** 工具开始执行时的展示信息（label + 详情数据） */
function toolRunningInfo(
  call: ToolCall,
  dbType: DbType = 'mysql',
  locale: Locale = 'zh-CN'
): { label: string; data: any } {
  const args = parseToolArgs(call)
  const en = locale === 'en'
  const table = String(args.table || '')
  switch (call.function.name) {
    case 'list_tables':
      return {
        label: en ? 'Reading table list' : '读取表列表中',
        data: { tool: 'list_tables', args: en ? 'Reading tables from the database…' : '正在读取数据库中的表…' }
      }
    case 'describe_table':
      return {
        label: en ? `Inspecting table structure: ${table}` : `查看表结构中：${table}`,
        data: { tool: 'describe_table', args: en ? `Table: ${table}` : `表：${table}` }
      }
    case 'sample_rows':
      return {
        label: en ? `Sampling rows: ${table}` : `抽样数据中：${table}`,
        data: {
          tool: 'sample_rows',
          args: en
            ? `Table: ${table}, sampling ${Number(args.limit) || 20} rows`
            : `表：${table}，抽样 ${Number(args.limit) || 20} 行`
        }
      }
    case 'execute_readonly_sql':
      return {
        label: en
          ? dbType === 'redis'
            ? 'Running Redis command'
            : dbType === 'mongodb' ? 'Running MongoDB query' : 'Running SQL'
          : dbType === 'redis'
            ? 'Redis 命令执行中'
            : dbType === 'mongodb' ? 'MongoDB 查询执行中' : 'SQL 执行中',
        data: { tool: 'execute_readonly_sql', sql: String(args.sql || '') }
      }
    case 'propose_write':
      return {
        label: en ? 'Creating write proposal' : '生成写操作方案中',
        data: { tool: 'propose_write', sql: String(args.sql || '') }
      }
    default:
      return {
        label: en ? `Running tool: ${call.function.name}` : `执行工具：${call.function.name}`,
        data: { tool: call.function.name, args: call.function.arguments }
      }
  }
}

async function dispatchTool(
  call: ToolCall,
  db: DbAdapter,
  emit: (s: AgentStep) => void,
  stepId: string,
  dbType: DbType,
  locale: Locale = 'zh-CN'
): Promise<{
  content: string
  pending?: { sql: string; explanation: string }
  tablePending?: { operation: 'truncate' | 'delete' | 'drop'; tables: string[]; explanation: string }
  data?: { columns: string[]; rows: any[] }
}> {
  const name = call.function.name
  const args = parseToolArgs(call)
  // 就地更新该工具步骤为结束状态
  const settle = (phase: StepPhase, text: string, data: any) =>
    emit({ id: stepId, type: 'status', phase, text, status: phase === 'error' ? 'error' : 'done', data, time: Date.now() })

  const en = locale === 'en'
  switch (name) {
    case 'list_tables': {
      const tables = await db.listTables()
      settle('tool', en ? `Read table list (${tables.length})` : `读取表列表（${tables.length} 个）`, {
        tool: 'list_tables',
        result: tables.join(', ') || (en ? '(none)' : '无')
      })
      return {
        content: en
          ? `Table list (${tables.length} total): ${formatNameList(tables, locale)}`
          : `表列表（共 ${tables.length} 个）：${formatNameList(tables, locale)}`
      }
    }
    case 'describe_table': {
      const info = await db.describeTable(String(args.table || ''))
      settle(
        'tool',
        en
          ? `Inspect table structure: ${info.table} (${info.columns.length} columns)`
          : `查看表结构：${info.table}（${info.columns.length} 个字段）`,
        {
          tool: 'describe_table',
          args: en ? `Table: ${info.table}` : `表：${info.table}`,
          result: info.columns.map((c) => `${c.name} ${c.type}`).join('\n')
        }
      )
      return {
        content: (() => {
          const cols = info.columns
            .slice(0, MAX_DESCRIBE_COLUMNS)
            .map((c) => `${c.name} ${c.type}${c.comment ? `  // ${c.comment}` : ''}`)
          const hidden = info.columns.length - MAX_DESCRIBE_COLUMNS
          const more = hidden > 0 ? (en ? `\n… ${hidden} more column(s) not shown` : `\n… 还有 ${hidden} 个字段未展示`) : ''
          return capTextBlock(
            en
              ? `Table ${info.table} comment: ${info.comment || '(none)'}\nColumns (${info.columns.length} total):\n${cols.join('\n') || '(none)'}${more}`
              : `表 ${info.table} 注释：${info.comment || '（无）'}\n字段（共 ${info.columns.length} 个）：\n${cols.join('\n') || '(无)'}${more}`,
            MAX_RESULT_CHARS,
            locale
          )
        })()
      }
    }
    case 'sample_rows': {
      const limit = Number(args.limit) || 20
      const res = await db.sampleRows(String(args.table || ''), limit)
      settle(
        'tool',
        en ? `Sample first ${res.rows.length} row(s) of ${args.table}` : `抽样 ${args.table} 前 ${res.rows.length} 行`,
        {
          tool: 'sample_rows',
          args: en ? `Table: ${args.table}, sample ${limit} rows` : `表：${args.table}，抽样 ${limit} 行`,
          result: en ? `${res.rows.length} row(s)` : `返回 ${res.rows.length} 行`,
          rows: res.rows.length
        }
      )
      return { content: formatRows(res.columns, res.rows, locale), data: res }
    }
    case 'execute_readonly_sql': {
      const sql = String(args.sql || '').trim()
      // 守卫必须按数据库类型判定：Redis 命令 / MongoDB JSON 不是 SQL
      if (!isReadonlyCommand(sql, dbType)) {
        const noun = commandNoun(dbType, locale)
        settle('error', en ? `${noun} rejected (not read-only)` : `${noun}被拒绝（非只读）`, {
          tool: 'execute_readonly_sql',
          sql,
          result: en
            ? `This ${noun} is not read-only; the Agent was told to use propose_write instead.`
            : `该${noun}不是只读操作，已提示 Agent 改用 propose_write。`
        })
        return {
          content: en
            ? `Error: this ${noun} is not read-only (${sql.slice(0, 100)}). Use the propose_write tool to submit write operations.`
            : `错误：该${noun}不是只读操作（${sql.slice(0, 100)}）。写操作请使用 propose_write 工具提交方案。`
        }
      }
      try {
        const res = await db.runReadonlySql(sql)
        // SQL 步骤仍单独推送：结果区与「最近 SQL」依赖它
        emit({ type: 'sql', text: sql, data: res })
        settle(
          'tool',
          en
            ? `${commandNoun(dbType, locale)} executed (${res.rows.length} row(s), ${res.durationMs}ms)`
            : `${commandNoun(dbType, locale)}执行完成（返回 ${res.rows.length} 行，耗时 ${res.durationMs}ms）`,
          {
            tool: 'execute_readonly_sql',
            sql,
            result: en ? `${res.rows.length} row(s), ${res.durationMs}ms` : `返回 ${res.rows.length} 行，耗时 ${res.durationMs}ms`,
            rows: res.rows.length,
            durationMs: res.durationMs
          }
        )
        return { content: formatRows(res.columns, res.rows, locale), data: res }
      } catch (e) {
        // —— 自愈：只读查询执行失败时，把错误回灌给模型而非直接崩溃，
        // 引导其先查看真实表结构、修正字段名后重新执行。
        const msg = e instanceof Error ? e.message : String(e)
        const noun = commandNoun(dbType, locale)
        let content = en
          ? `【${noun} failed】${msg}\n` +
            `The ${noun} failed. Call describe_table first to inspect the real column structure of the related table(s), ` +
            `confirm that the column names are spelled correctly and exist, then fix and re-run this ${noun}. Never guess column names from memory.`
          : `【${noun}执行失败】${msg}\n` +
            `该${noun}执行出错。请先调用 describe_table 查看相关表的真实字段结构，确认字段名拼写与是否存在后，再修正并重新执行这条${noun}。不要凭记忆臆测字段名。`
        // SQL 类数据库：自动附上「确定性诊断结论」（关键字 / 表名 / 字段名
        // 一次性核对 + 真实字段清单），最大化二次修正成功率。
        // 容错表提取保证 FROM 拼成 feom 时依然能定位主表、拿到真实结构。
        if (isSqlType(dbType)) {
          try {
            const realTables = await db.listTables()
            const knownNames = new Set(realTables.map((t) => normalizeIdentifier(t).toLowerCase()))
            const tables = extractReferencedTables(sql, knownNames)
            const schemas: TableSchema[] = []
            for (const t of tables) {
              try {
                const info = await db.describeTable(t)
                if (info?.columns?.length) {
                  schemas.push({
                    table: info.table,
                    columns: info.columns.map((c) => ({
                      name: c.name,
                      type: c.type,
                      comment: c.comment
                    }))
                  })
                }
              } catch {
                // 表不存在或描述失败：跳过，诊断会给出「表不存在」结论
              }
            }
            const diagnosis = diagnoseSql({ sql, error: msg, realTables, schemas, locale })
            content += '\n\n' + diagnosis.facts
            content += en
              ? '\nFix every issue listed above at once and re-run; the corrected SQL may only use the real columns listed above, and must not reference non-existent columns or misspelled keywords again.'
              : '\n请据此一次性修好全部问题后重新执行；修正 SQL 只能使用上述真实字段，' +
                '不要再次引用不存在的字段或拼错关键字。'
          } catch {
            // 诊断整体失败时退回原兜底：至少附上主表真实字段
            const table = extractPrimaryTable(sql)
            if (table) {
              try {
                const info = await db.describeTable(table)
                content += en
                  ? `\n\nReal columns of table ${info.table} (${info.columns.length} total):\n` +
                    info.columns
                      .map((c) => `- ${c.name} ${c.type}${c.comment ? `  // ${c.comment}` : ''}`)
                      .join('\n')
                  : `\n\n表 ${info.table} 的真实字段（共 ${info.columns.length} 个）：\n` +
                    info.columns
                      .map((c) => `- ${c.name} ${c.type}${c.comment ? `  // ${c.comment}` : ''}`)
                      .join('\n')
              } catch {
                // 表名解析不准或表不存在：不附加结构，交由模型自行 describe_table
              }
            }
          }
        }
        settle('error', en ? `${noun} failed: ${msg.slice(0, 120)}` : `${noun}执行失败：${msg.slice(0, 120)}`, {
          tool: 'execute_readonly_sql',
          sql,
          result: msg
        })
        return { content }
      }
    }
    case 'propose_write': {
      const sql = String(args.sql || '')
      const explanation = String(args.explanation || '')
      // 一条 propose_write 只允许一条语句：多条 DELETE 必须分多次提交，
      // 这样每一条都会在界面单独列出、单独确认，不会一次确认执行掉全部。
      const statements = splitSqlStatements(sql)
      if (statements.length > 1) {
        const msg = en
          ? `Only one write operation may be submitted per call, but you submitted ${statements.length}. Call propose_write several times instead: one statement per call, confirmed by the user one by one.`
          : `一次只能提交一条写操作，但你提交了 ${statements.length} 条。请分多次调用 propose_write，逐条提交、逐条由用户确认。`
        settle('error', en ? 'Write proposal rejected (multiple statements)' : '写操作方案已拒绝（含多条语句）', { tool: 'propose_write', sql, result: msg })
        return { content: en ? `Error: ${msg}` : `错误：${msg}` }
      }
      emit({ type: 'sql', text: sql })
      settle('tool', en ? 'Write proposal created, waiting for confirmation' : '已生成写操作方案，等待确认', {
        tool: 'propose_write',
        sql,
        result: explanation
      })
      // 不回填工具结果：保留 function call 打开状态，等用户确认后由 ai:approveWrite 继续
      return { content: '', pending: { sql, explanation } }
    }
    case 'propose_table_action': {
      const operation = String(args.operation || '') as 'truncate' | 'delete' | 'drop'
      const tables = Array.isArray(args.tables)
        ? args.tables.filter((x: any) => typeof x === 'string' && x.trim()).map((x: string) => x.trim())
        : []
      const explanation = String(args.explanation || '')
      if (!['truncate', 'delete', 'drop'].includes(operation)) {
        const msg = en
          ? `Invalid batch operation type: ${operation}. Only truncate / delete / drop are supported.`
          : `无效的批量操作类型：${operation}，只支持 truncate / delete / drop。`
        settle('error', en ? 'Batch operation rejected' : '批量操作方案已拒绝', { tool: 'propose_table_action', result: msg })
        return { content: en ? `Error: ${msg}` : `错误：${msg}` }
      }
      if (tables.length === 0) {
        const msg = en
          ? 'The table list is empty. Call list_tables first to confirm which tables to operate on.'
          : '表名清单为空，请先调用 list_tables 确认要操作的表。'
        settle('error', en ? 'Batch operation rejected' : '批量操作方案已拒绝', { tool: 'propose_table_action', result: msg })
        return { content: en ? `Error: ${msg}` : `错误：${msg}` }
      }
      settle(
        'tool',
        en
          ? `Batch operation list created (${tables.length} table(s)), waiting for selection and confirmation`
          : `已生成多表操作清单（${tables.length} 张表），等待勾选确认`,
        {
          tool: 'propose_table_action',
          operation,
          tables,
          result: explanation
        }
      )
      // 不回填工具结果：保留 function call 打开状态，等待用户在界面勾选表并确认
      return { content: '', tablePending: { operation, tables, explanation } }
    }
    default:
      settle('error', en ? `Unknown tool: ${name}` : `未知工具：${name}`, { tool: name, args: call.function.arguments })
      return { content: en ? `Unknown tool: ${name}` : `未知工具：${name}` }
  }
}
