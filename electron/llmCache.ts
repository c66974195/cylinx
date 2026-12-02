/**
 * 大模型调用缓存（纯逻辑，不依赖 Electron / React，便于 logicTest 直接覆盖）。
 *
 * 目标：把每一次模型请求的「输入指纹 → 响应」记录下来，下次遇到相同输入时直接回放，
 * 不再调用大模型，从而减少模型调用次数。
 *
 * 关键设计：
 * - 缓存键由「命名空间 + 数据库类型 + 模型 + baseURL + 消息窗口 + 工具定义」稳定哈希而成，
 *   不包含 apiKey（既避免泄密，也因为密钥不影响输出）。
 * - 消息窗口由调用方决定：Agent 的每一轮只取「本次任务的用户消息及其之后的对话」，
 *   因此同一请求在「重新执行 / 新标签页 / 重连恢复」时都能命中缓存;系统提示词变化由
 *   CACHE_PROMPT_VERSION 兜底（升级提示词时递增版本号即可让旧缓存整体失效）。
 * - 命中缓存时只回放模型响应，工具（SQL / Redis / Mongo）仍会真实执行，
 *   所以数据始终是当前的，只有「模型思考 / 决策」被复用。
 * - 条目带 TTL + LRU + 总量上限，历史记录（命中/未命中）单独保存，便于观察缓存效果。
 */
import { createHash } from 'node:crypto'
import type { ChatMessage, ToolCall, ToolSpec, TokenUsage } from './llm'

/** 可缓存的模型响应（与 llm.ts 的 ChatCompletionResult 对齐，去掉 raw） */
export interface CacheableCompletion {
  content: string | null
  tool_calls: ToolCall[]
  reasoning?: string | null
  usage?: TokenUsage | null
}

/** 一条缓存条目 */
export interface CacheEntry {
  key: string
  namespace: string
  dbType: string
  model: string
  baseURL: string
  messageCount: number
  completion: CacheableCompletion
  createdAt: number
  lastHitAt: number
  hits: number
  /** 序列化后的近似字节数，用于总量控制 */
  bytes: number
}

/** 执行历史记录：一次模型调用（命中或真实请求） */
export interface CacheHistoryItem {
  key: string
  namespace: string
  model: string
  dbType: string
  messageCount: number
  hit: boolean
  at: number
}

/** 提示词版本号：系统提示词 / 工具定义发生变化时递增，使旧缓存整体失效 */
export const CACHE_PROMPT_VERSION = 3
/** 条目默认存活时间：7 天 */
export const CACHE_TTL_MS = 7 * 24 * 3600 * 1000
/** 最多保留的缓存条目数 */
export const CACHE_MAX_ENTRIES = 200
/** 单条缓存最大字节数（超过不缓存，避免大响应拖慢落盘） */
export const CACHE_MAX_ENTRY_BYTES = 128 * 1024
/** 缓存总量上限（约 15MB） */
export const CACHE_MAX_TOTAL_BYTES = 15 * 1024 * 1024
/** 执行历史最多保留条数 */
export const CACHE_MAX_HISTORY = 500

export interface CacheKeyParams {
  /** 命名空间：按连接隔离，避免不同数据库之间的计划互相污染 */
  namespace: string
  dbType: string
  llm: { baseURL: string; model: string }
  /** 消息窗口（Agent 只传本次任务相关的消息） */
  messages: ChatMessage[]
  tools: ToolSpec[]
}

/** 稳定序列化：对象 key 排序，数组保持顺序，保证相同逻辑内容得到相同字符串 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => stableStringify(v)).join(',') + ']'
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}'
}

export function hashString(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 计算缓存键 */
export function computeCacheKey(params: CacheKeyParams): string {
  return hashString(
    stableStringify({
      v: CACHE_PROMPT_VERSION,
      ns: params.namespace,
      db: params.dbType,
      model: params.llm.model,
      base: params.llm.baseURL,
      messages: params.messages,
      tools: params.tools
    })
  )
}

/** 估算响应序列化后的字节数 */
export function completionSize(completion: CacheableCompletion): number {
  try {
    return Buffer.byteLength(
      JSON.stringify({
        content: completion.content ?? null,
        tool_calls: completion.tool_calls ?? [],
        reasoning: completion.reasoning ?? null,
        usage: completion.usage ?? null
      }),
      'utf8'
    )
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

/** 是否值得缓存：既没有文字也没有工具调用的空响应不缓存 */
export function isCacheableCompletion(completion: CacheableCompletion): boolean {
  if (!completion) return false
  if (completion.content && completion.content.trim()) return true
  return Array.isArray(completion.tool_calls) && completion.tool_calls.length > 0
}

/** 把一次模型响应整理成可存储、可回放的缓存条目；不适合缓存时返回 null */
export function createCacheEntry(
  key: string,
  params: { namespace: string; dbType: string; llm: { baseURL: string; model: string }; messages: ChatMessage[] },
  completion: CacheableCompletion,
  now: number
): CacheEntry | null {
  if (!isCacheableCompletion(completion)) return null
  const normalized: CacheableCompletion = {
    content: completion.content ?? null,
    tool_calls: Array.isArray(completion.tool_calls) ? completion.tool_calls : [],
    reasoning: completion.reasoning ?? null,
    usage: completion.usage ?? null
  }
  const bytes = completionSize(normalized)
  if (bytes > CACHE_MAX_ENTRY_BYTES) return null
  return {
    key,
    namespace: params.namespace,
    dbType: params.dbType,
    model: params.llm.model,
    baseURL: params.llm.baseURL,
    messageCount: params.messages.length,
    completion: normalized,
    createdAt: now,
    lastHitAt: now,
    hits: 0,
    bytes
  }
}

/** 把历史记录裁剪到上限内（保留最近 N 条） */
export function trimHistory(history: CacheHistoryItem[], max = CACHE_MAX_HISTORY): CacheHistoryItem[] {
  if (history.length <= max) return history
  return history.slice(history.length - max)
}

/**
 * 内存缓存容器：条目 + 执行历史 + 落盘回调。
 * 落盘由 llmCacheStore.ts 注册（main 进程），本模块保持纯净可测。
 */
export class LlmCache {
  private map = new Map<string, CacheEntry>()
  private historyArr: CacheHistoryItem[] = []
  private persister: (() => void) | null = null
  private saveTimer: ReturnType<typeof setTimeout> | null = null

  /** 命中读取：更新命中计数与最近命中时间 */
  getEntry(key: string, now: number = Date.now()): CacheEntry | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    entry.hits += 1
    entry.lastHitAt = now
    return entry
  }

  putEntry(entry: CacheEntry): void {
    this.map.set(entry.key, entry)
    this.prune(entry.createdAt)
    this.notifyChanged()
  }

  recordHistory(item: CacheHistoryItem): void {
    this.historyArr = trimHistory([...this.historyArr, item])
    this.notifyChanged()
  }

  /**
   * 清空指定命名空间（通常等于连接 id）的缓存条目与执行历史。
   * 用于「清空对话」：会话已重置后，同一请求应重新调用大模型，而不是回放旧响应。
   */
  clearNamespace(namespace: string): void {
    if (!namespace) return
    for (const [key, entry] of this.map) {
      if (entry.namespace === namespace) this.map.delete(key)
    }
    const before = this.historyArr.length
    this.historyArr = this.historyArr.filter((h) => h.namespace !== namespace)
    if (this.historyArr.length !== before) this.prune(Date.now())
    this.notifyChanged()
  }

  get history(): CacheHistoryItem[] {
    return this.historyArr
  }

  get size(): number {
    return this.map.size
  }

  get bytes(): number {
    let total = 0
    for (const e of this.map.values()) total += e.bytes
    return total
  }

  get hits(): number {
    let total = 0
    for (const e of this.map.values()) total += e.hits
    return total
  }

  setPersister(fn: (() => void) | null): void {
    this.persister = fn
    if (!fn && this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
  }

  /** 变更后防抖落盘，避免每次调用都写磁盘 */
  notifyChanged(): void {
    if (!this.persister) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.persister?.()
    }, 500)
  }

  /** 立即触发一次落盘（退出前调用） */
  flushSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.persister?.()
  }

  stats(): { entries: number; history: number; hits: number; bytes: number } {
    return { entries: this.map.size, history: this.historyArr.length, hits: this.hits, bytes: this.bytes }
  }

  serialize(): string {
    return JSON.stringify({
      version: CACHE_PROMPT_VERSION,
      entries: [...this.map.values()],
      history: this.historyArr
    })
  }

  static deserialize(json: string): LlmCache | null {
    try {
      const data = JSON.parse(json)
      if (!data || typeof data !== 'object') return null
      // 版本不一致（提示词 / 工具定义变化）时整体丢弃，避免回放旧策略
      if (data.version !== CACHE_PROMPT_VERSION) return null
      const cache = new LlmCache()
      if (Array.isArray(data.entries)) {
        for (const raw of data.entries) {
          if (raw && typeof raw.key === 'string' && raw.completion) {
            cache.map.set(raw.key, raw as CacheEntry)
          }
        }
      }
      if (Array.isArray(data.history)) {
        cache.historyArr = trimHistory(data.history as CacheHistoryItem[])
      }
      cache.prune(Date.now())
      return cache
    } catch {
      return null
    }
  }

  /** 过期清理 + LRU/总量淘汰 */
  private prune(now: number): void {
    for (const [key, entry] of this.map) {
      if (now - entry.createdAt > CACHE_TTL_MS) this.map.delete(key)
    }
    let total = 0
    for (const e of this.map.values()) total += e.bytes
    const victims = [...this.map.values()].sort((a, b) => a.lastHitAt - b.lastHitAt)
    while (this.map.size > 0 && (this.map.size > CACHE_MAX_ENTRIES || total > CACHE_MAX_TOTAL_BYTES)) {
      const victim = victims.shift()
      if (!victim) break
      if (this.map.delete(victim.key)) total -= victim.bytes
    }
  }
}

/** 进程内共享缓存（main 进程初始化时注入持久化实现） */
let shared: LlmCache | null = null

export function sharedLlmCache(): LlmCache {
  if (!shared) shared = new LlmCache()
  return shared
}

export function setSharedLlmCache(cache: LlmCache): void {
  shared = cache
}

export function resetSharedLlmCache(): void {
  shared = new LlmCache()
}
