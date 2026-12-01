import { readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { ChatMessage } from './llm'
import type { AgentStep } from './aiAgent'

const MAX_HISTORY_MSGS = 60
const MAX_DATA_ROWS = 200

/** 随会话持久化的查询结果快照（重连时原样恢复，不重查数据库） */
export interface QuerySnapshot {
  result: {
    columns: string[]
    rows: any[]
    affectedRows?: number
    hasResult: boolean
    durationMs: number
    message?: string
  } | null
  resultSql: string | null
  page: number
  pageSize: number
  total: number
  totalPages: number
  paged: boolean
}

/** 每个连接的对话持久化结构：agent 历史（用于多轮续写）+ 展示用对话流 */
export interface PersistedConversation {
  history: ChatMessage[]
  steps: AgentStep[]
  answer: string
  lastSql: string | null
  data: { columns: string[]; rows: any[] } | null
  /** token 用量（可能缺失，兼容旧数据） */
  usage?: { prompt: number; completion: number; total: number } | null
  /** 任务完成时间戳（毫秒） */
  finishedAt?: number | null
  /** 触发本次结果的用户请求（供「重新执行」使用） */
  request?: string | null
  /** 本次任务命中缓存的模型调用轮数（命中即未调用大模型） */
  cacheHits?: number
  /** 本次任务的模型调用总轮数（命中 + 真实调用） */
  totalCalls?: number
  /** 最近一次任务是否成功结束（用于展示「任务完成」） */
  success?: boolean
  /** 查询结果表格快照（兼容旧数据：可缺失） */
  query?: QuerySnapshot | null
}

function convDir(): string {
  const base = app?.getPath?.('userData') ?? path.join(process.cwd(), '.data')
  return path.join(base, 'conversations')
}
function convFile(connId: string): string {
  return path.join(convDir(), `${connId}.json`)
}

/** 同步读取（在 IPC 事件处理中直接返回，避免回调嵌套） */
export function loadConversation(connId: string): PersistedConversation | null {
  try {
    const raw = readFileSync(convFile(connId), 'utf-8')
    return JSON.parse(raw) as PersistedConversation
  } catch {
    return null
  }
}

/** 落盘（异步、尽力而为，不阻塞主流程） */
export function saveConversation(connId: string, conv: PersistedConversation): void {
  void fsp
    .mkdir(convDir(), { recursive: true })
    .then(() => {
      // 控制文件体积：历史只保留 system + 最近若干轮；结果集只保留前 N 行
      const history =
        conv.history.length > MAX_HISTORY_MSGS
          ? [conv.history[0], ...conv.history.slice(-(MAX_HISTORY_MSGS - 1))]
          : conv.history
      const data =
        conv.data && conv.data.rows.length > MAX_DATA_ROWS
          ? { columns: conv.data.columns, rows: conv.data.rows.slice(0, MAX_DATA_ROWS) }
          : conv.data
      // 查询结果快照同样控制体积；仅截断展示行，分页元信息保持原样
      const query = conv.query
        ? {
            ...conv.query,
            result:
              conv.query.result && conv.query.result.rows.length > MAX_DATA_ROWS
                ? { ...conv.query.result, rows: conv.query.result.rows.slice(0, MAX_DATA_ROWS) }
                : conv.query.result
          }
        : conv.query
      const out: PersistedConversation = { ...conv, history, data, query }
      return fsp.writeFile(convFile(connId), JSON.stringify(out), 'utf-8')
    })
    .catch(() => {})
}

export function deleteConversation(connId: string): void {
  void fsp.unlink(convFile(connId)).catch(() => {})
}
