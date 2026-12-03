/** 支持的数据库类型 */
export type DbType =
  | 'mysql'
  | 'postgresql'
  | 'sqlserver'
  | 'oracle'
  | 'redis'
  | 'mongodb'

/** 各数据库类型的展示信息（默认端口用于新建连接时自动填充） */
export const DB_TYPE_INFO: Record<DbType, { label: string; defaultPort: number; sql: boolean }> = {
  mysql: { label: 'MySQL', defaultPort: 3306, sql: true },
  postgresql: { label: 'PostgreSQL', defaultPort: 5432, sql: true },
  sqlserver: { label: 'SQL Server', defaultPort: 1433, sql: true },
  oracle: { label: 'Oracle', defaultPort: 1521, sql: true },
  redis: { label: 'Redis', defaultPort: 6379, sql: false },
  mongodb: { label: 'MongoDB', defaultPort: 27017, sql: false }
}

export const DB_TYPES = Object.keys(DB_TYPE_INFO) as DbType[]

export interface ConnectionProfile {
  id: string
  name: string
  /** 数据库类型（旧数据缺省时按 mysql 处理） */
  type: DbType
  host: string
  port: number
  user: string
  password?: string
  /** 加密后的密码（持久化到磁盘，仅本机可解密） */
  passwordEnc?: string
  database?: string
}

export interface QueryResult {
  columns: string[]
  rows: any[]
  affectedRows?: number
  hasResult: boolean
  durationMs: number
  message?: string
  /** true 表示表头筛选已在数据库层生效（与 total 一致）；false/缺省表示未生效 */
  filterApplied?: boolean
}

/** 表头排序：对全部数据排序（由主进程注入 ORDER BY） */
export interface SortSpec {
  column: string
  dir: 'asc' | 'desc'
}

/** 筛选操作符（对齐 Navicat 表头筛选的运算符集合） */
export type FilterOp =
  | '=' | '!=' | '<' | '<=' | '>' | '>='
  | 'contains' | 'not_contains'
  | 'starts_with' | 'not_starts_with'
  | 'ends_with' | 'not_ends_with'
  | 'is_null' | 'not_null'
  | 'is_empty' | 'not_empty'
  | 'between' | 'not_between'
  | 'in_list' | 'not_in_list'

/**
 * 一条筛选条件：column + op + 值（between/in_list 用 value2 / 逗号分隔列表）。
 * join 表示该条件与前一条的组合方式（and/or），首条忽略；enabled=false 表示勾选框未选中、不参与筛选。
 */
export interface FilterRule {
  id: string
  column: string
  op: FilterOp
  value?: string
  value2?: string
  join: 'and' | 'or'
  enabled: boolean
}

/** 随连接会话持久化的查询结果快照，重连时原样恢复到结果表格（不重查数据库） */
export interface QuerySnapshot {
  result: QueryResult | null
  resultSql: string | null
  page: number
  pageSize: number
  total: number
  totalPages: number
  paged: boolean
  /** 表头排序状态；null 表示默认顺序 */
  sort?: SortSpec | null
  /** 表头筛选条件（由主进程注入 WHERE） */
  filters?: FilterRule[]
}

/** 分页查询结果（数据库层分页，仅当前页数据到达渲染进程） */
export interface PagedQueryResult extends QueryResult {
  /** 总行数；-1 表示 COUNT 统计失败（仍可翻页，只是不显示总页数） */
  total: number
  page: number
  pageSize: number
  /** 总页数；-1 表示总行数未知 */
  totalPages: number
  /** false 表示原 SQL 不适合分页、已降级为全量查询（前端隐藏分页控件） */
  paged: boolean
}

export interface ColumnInfo {
  name: string
  type: string
  nullable: boolean
  key: string
  defaultValue: any
  comment: string
  extra: string
}

export interface TableInfo {
  table: string
  comment: string
  columns: ColumnInfo[]
  /** 完整表结构（编辑表/转存 SQL 使用），由 db:getTableSchema 返回 */
  schema?: TableSchema
}

/** 表基本信息 */
export interface TableMeta {
  comment: string
  engine: string
  tablespace: string
  charset: string
  collation: string
}

/** 单列信息（编辑表可操作的最小单元） */
export interface ColumnSchema {
  name: string
  type: string
  length: string
  nullable: boolean
  defaultValue: string | null
  comment: string
  primaryKey: boolean
}

/** 索引信息 */
export interface IndexSchema {
  name: string
  unique: boolean
  columns: string[]
}

/** 外键信息 */
export interface ForeignKeySchema {
  name: string
  columns: string[]
  refTable: string
  refColumns: string[]
}

/** 统一的表结构模型 */
export interface TableSchema {
  table: string
  meta: TableMeta
  columns: ColumnSchema[]
  indexes: IndexSchema[]
  foreignKeys: ForeignKeySchema[]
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
  /** 步骤唯一标识：主进程就地更新同一条步骤（状态推进），仅在同一次任务内唯一 */
  id?: string
  /** 所属任务标识：隔离跨任务的同名 id，并用于把执行过程按任务分组 */
  runId?: string
  /** 当前执行阶段 */
  phase?: StepPhase
  /** 运行状态：running 显示动画，done/error 收尾 */
  status?: 'running' | 'done' | 'error'
  /** 时间戳（毫秒），用于计算耗时 */
  time?: number
}

/**
 * 提示词附件：由输入框（按钮/拖拽/粘贴）选择的文件在渲染层读取后生成。
 * - image：图片走多模态 image_url，content 为 base64 data URL
 * - text：其它文件按 UTF-8 读取，content 为文本，注入提示词
 */
export interface Attachment {
  name: string
  mime: string
  size: number
  kind: 'image' | 'text'
  content: string
}

/** 多表批量操作：模型给出操作类型与表名清单，用户勾选后由主进程确定性生成 SQL */
export interface TableAction {
  operation: 'truncate' | 'delete' | 'drop'
  tables: string[]
  explanation: string
}

export interface PendingAction {
  sql: string
  explanation: string
  /** propose_write 工具调用的 id，用于在用户确认后回填工具结果并继续对话 */
  toolCallId: string
  /** 同一轮并行提交的多条写操作：逐条单独确认（单条时为空） */
  actions?: Array<{ sql: string; explanation: string; toolCallId: string }>
  /** 多表批量操作清单（用户勾选表后生成 SQL，再一次执行） */
  tableAction?: TableAction
}

/** 界面主题：dark 为默认暗色，light 为亮色；选择持久化到 localStorage */
export type ThemeMode = 'dark' | 'light'

/** 本次任务消耗的 token 用量（来自大模型响应的 usage 字段，逐轮累计） */
export interface TokenUsage {
  prompt: number
  completion: number
  total: number
}

export interface AgentResult {
  answer: string
  steps: AgentStep[]
  pendingAction?: PendingAction
  /** 当前挂起的 propose_write 对应的工具调用 id（对话仍保持打开状态，等待确认） */
  pendingToolCallId?: string
  data?: { columns: string[]; rows: any[] }
  /** token 用量（部分模型/接口可能不返回，缺失时为 null） */
  usage?: TokenUsage | null
  /** 任务完成时间戳（毫秒） */
  finishedAt?: number
  /** 本次任务命中缓存的模型调用轮数（命中即未调用大模型） */
  cacheHits?: number
  /** 本次任务的模型调用总轮数（命中 + 真实调用），用于计算缓存命中率 */
  totalCalls?: number
}

export interface AiConfig {
  apiKey: string
  baseURL: string
  model: string
  /** 单次最大输出 token 数（发送给模型的 max_tokens / max_completion_tokens） */
  maxOutput?: number
}

/** 单个大模型配置 */
export interface ModelConfig {
  id: string
  name: string
  apiKey: string
  baseURL: string
  model: string
  /** 模型上下文窗口容量（token）。新增/编辑时按模型类型自动填默认值，可手动覆盖。 */
  contextWindow?: number
  /** 单次最大输出 token 数。新增/编辑时按模型类型自动填默认值，可手动覆盖。 */
  maxOutput?: number
  /** 所属目录（模型下拉分组标题）。留空时按 baseURL 推断，兼容旧配置。 */
  group?: string
  /** 所属自定义模型组 id（对应 ModelGroup.id）；优先于旧 group 字符串 */
  groupId?: string
  /** 渠道稳定标识（如 free / wb:<accountId>），刷新时按此归组，避免组名随账号数漂移 */
  channelKey?: string
  /** 模型状态标签（限时免费 / 夜间折扣 / 订阅优先 …），来自上游促销与会员档位 */
  badges?: ModelBadge[]
  /** 上游对该模型的中文描述 */
  description?: string
  /** 官方模型图标地址（缺省用界面默认图标） */
  iconUrl?: string
}

/** 模型状态标签 */
export interface ModelBadge {
  label: string
  /** 上游给定的标签色（十六进制），缺省走主题色 */
  color?: string
  /** 悬停说明 */
  hint?: string
  /** 来源：促销 / 会员档位 */
  kind: 'promotion' | 'tier'
}

/** 模型上下文窗口默认容量（token），未配置时使用 */
export const DEFAULT_CONTEXT_WINDOW = 128000

/** 单次最大输出 token 默认容量，未配置时使用 */
export const DEFAULT_MAX_OUTPUT = 16384

/** 免费模型（Kilo 免密公共网关）Base URL，导入的模型配置使用此地址 */
export const FREE_MODEL_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1'

/** 免费模型目录名 */
export const FREE_MODEL_GROUP = 'Our Free Model'

/** WorkBuddy 单账号目录名 */
export const WORKBUDDY_GROUP = 'WorkBuddy'

/**
 * 模型厂商图标（优先 LobeHub 官方图标）。
 * 两级来源：① unpkg 官方 SVG 包；② 官方 PNG 包（npmmirror 源，页面同款 light 主题）。
 * 两者都来自 LobeHub lobe-icons；再缺失时由界面回退到统一默认图标。
 */
const LOBE_SVG_BASE = 'https://unpkg.com/@lobehub/icons-static-svg@latest/icons'
const LOBE_PNG_BASE = 'https://registry.npmmirror.com/@lobehub/icons-static-png/latest/files/light'

const VENDOR_ICON_MAP: Array<{ keys: string[]; svg: string; png: string }> = [
  { keys: ['deepseek'], svg: 'deepseek.svg', png: 'deepseek-color.png' },
  { keys: ['qwen', 'tongyi', '通义'], svg: 'qwen.svg', png: 'qwen-color.png' },
  { keys: ['doubao', '豆包', 'volc'], svg: 'doubao.svg', png: 'doubao-color.png' },
  { keys: ['kimi', 'moonshot', '月之暗面'], svg: 'kimi.svg', png: 'kimi-color.png' },
  { keys: ['glm', 'zhipu', '智谱'], svg: 'zhipu-color.svg', png: 'zhipu-color.png' },
  { keys: ['longcat'], svg: 'longcat.svg', png: 'longcat-color.png' },
  { keys: ['minimax', 'abab'], svg: 'minimax.svg', png: 'minimax-color.png' },
  { keys: ['hunyuan', 'hy4', 'hy3', '混元'], svg: 'hunyuan.svg', png: 'hunyuan-color.png' },
  { keys: ['openai', 'gpt'], svg: 'openai.svg', png: 'openai.png' },
  { keys: ['claude', 'anthropic'], svg: 'claude.svg', png: 'claude-color.png' },
  { keys: ['gemini', 'google'], svg: 'gemini.svg', png: 'gemini-color.png' },
  { keys: ['mistral'], svg: 'mistral.svg', png: 'mistral-color.png' },
  { keys: ['stepfun', 'step-'], svg: 'stepfun.svg', png: 'stepfun-color.png' },
  { keys: ['bytedance'], svg: 'bytedance.svg', png: 'bytedance-color.png' }
]

/**
 * 返回模型的图标候选（按优先级）：上游自带 → LobeHub 官方 SVG → LobeHub 官方 PNG。
 * 调用方按顺序尝试，全部失败再用默认图标。
 */
export function resolveModelIconCandidates(modelId: string, name: string, iconUrl?: string): string[] {
  const out: string[] = []
  if (iconUrl) out.push(iconUrl)
  const hay = `${modelId || ''} ${name || ''}`.toLowerCase()
  for (const entry of VENDOR_ICON_MAP) {
    if (!entry.keys.some((k) => hay.includes(k.toLowerCase()))) continue
    out.push(`${LOBE_SVG_BASE}/${entry.svg}`)
    out.push(`${LOBE_PNG_BASE}/${entry.png}`)
    break
  }
  return out
}

/** 账号脱敏：中间部分统一用 *** 代替（已是打码形式则规范星号数量） */
export function maskAccount(account: string): string {
  const raw = String(account || '').trim()
  if (!raw) return '未知'
  if (raw.includes('*')) return raw.replace(/\*+/g, '***')
  const digits = raw.replace(/[^\d]/g, '')
  if (digits.length >= 8) return `${digits.slice(0, 3)}***${digits.slice(-4)}`
  return raw
}

/**
 * 生成 WorkBuddy 目录名：只有一个可用账号时叫「WorkBuddy」，
 * 多账号时为「WorkBuddy（脱敏账号）」，避免同名目录无法区分。
 */
export function workbuddyGroupName(nickname: string, multi: boolean): string {
  if (!multi) return WORKBUDDY_GROUP
  const label = maskAccount(nickname)
  return `${WORKBUDDY_GROUP}（${label}）`
}

/** WorkBuddy 上游 Base URL（CN / Global），导入的模型配置使用此地址 */
export const WORKBUDDY_CN_BASE_URL = 'https://www.workbuddy.cn/v2'
export const WORKBUDDY_GLOBAL_BASE_URL = 'https://www.workbuddy.ai/v2'

/** 判断某 baseURL 是否属于 WorkBuddy 上游（用于模型列表分组） */
export function isWorkbuddyBaseUrl(baseURL: string): boolean {
  const b = (baseURL || '').replace(/\/+$/, '').toLowerCase()
  return (
    b === WORKBUDDY_CN_BASE_URL ||
    b === WORKBUDDY_GLOBAL_BASE_URL ||
    b === 'https://copilot.tencent.com/v2'
  )
}

/** 自定义模型组（下拉菜单里可增删改名/排序/改色，模型可拖入切换） */
export interface ModelGroup {
  id: string
  name: string
  /** 升序显示 */
  order: number
  /** 组标识色（十六进制） */
  color?: string
}

/** 模型列表、当前选中模型与自定义模型组（用于执行窗口下拉选择） */
export interface ModelList {
  models: ModelConfig[]
  activeId: string
  /** 缺省为 []，兼容旧 aiConfig.json */
  groups?: ModelGroup[]
}
