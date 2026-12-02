/**
 * 上下文预算治理（纯逻辑，无 Electron / React 依赖，便于 logicTest 覆盖）。
 *
 * 背景：工具结果（表列表 / 表结构 / SQL 结果 / 附件）会不断写入对话历史，
 * 多轮任务后可能超过模型上下文窗口，导致服务端返回 400（context length exceeded）。
 * 本模块在【每次调用模型前】做两层处理：
 *   1) 先把较早的工具结果替换为占位说明（保留 tool_call_id / name，避免孤儿工具调用）；
 *   2) 仍超限则从最旧的消息组开始整组丢弃，保留 system、最后一条 user 及其之后的对话。
 *
 * 注意：只裁剪「发给模型的消息副本」，不修改调用方持有的 history，
 * 因此界面步骤详情与历史仍保留完整信息。
 */
import type { ChatMessage } from './llm'

/** 缺省上下文窗口（与 configStore / types 保持一致） */
export const DEFAULT_CONTEXT_WINDOW = 128000
/** 只使用窗口的 80%，给模型输出与协议开销留余量 */
export const CONTEXT_BUDGET_RATIO = 0.8
/** 极小窗口下的最小预算，避免把上下文截到不可用 */
export const MIN_CONTEXT_BUDGET = 4096
/** 裁剪时保留最近 N 条工具结果的原文，更早的替换为占位说明 */
export const KEEP_RECENT_TOOL_RESULTS = 3
/** 估算精度：约每 3 个字符 1 token（中文偏保守、英文略高估） */
const CHARS_PER_TOKEN = 3
/** 每条消息的固定结构开销（role / name / tool_call_id 等） */
const MESSAGE_OVERHEAD_CHARS = 12

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v ?? '') ?? ''
  } catch {
    return String(v)
  }
}

/** 估算消息列表的 token 数（不依赖分词器，够用于预算裁剪） */
export function estimateTokens(messages: ChatMessage[]): number {
  let chars = 0
  for (const m of messages) {
    const c = m.content
    chars += typeof c === 'string' ? c.length : safeJson(c).length
    if (m.tool_calls) chars += safeJson(m.tool_calls).length
    chars += MESSAGE_OVERHEAD_CHARS
  }
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/** 由模型上下文窗口计算实际发送预算 */
export function contextBudget(contextWindow?: number): number {
  const win =
    typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0
      ? Math.floor(contextWindow)
      : DEFAULT_CONTEXT_WINDOW
  return Math.max(MIN_CONTEXT_BUDGET, Math.floor(win * CONTEXT_BUDGET_RATIO))
}

function findLastIndex(messages: ChatMessage[], role: ChatMessage['role']): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === role) return i
  }
  return -1
}

interface Unit {
  start: number
  end: number
}

/**
 * 把 [1, limit) 区间划分成可整组删除的单元：
 * - assistant(带 tool_calls) + 其后的 tool 消息 = 一组（必须同删，保持配对）；
 * - 其余消息各自一组。
 * 索引 0 视为 system，永不参与裁剪。
 */
function buildUnits(messages: ChatMessage[], limit: number): Unit[] {
  const units: Unit[] = []
  let i = 1
  while (i < limit) {
    const m = messages[i]
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = new Set(m.tool_calls.map((t) => t.id))
      let j = i + 1
      while (j < limit && messages[j].role === 'tool') {
        // 只吞并属于该 assistant 的 tool 响应；遇到其它角色的消息立即停止
        const tid = messages[j].tool_call_id
        if (tid && !ids.has(tid)) break
        j++
      }
      units.push({ start: i, end: j })
      i = j
    } else {
      units.push({ start: i, end: i + 1 })
      i++
    }
  }
  return units
}

/**
 * 按预算裁剪消息。
 * - 预算内：原样返回（同一引用，调用方可用 === 快速判断）；
 * - 超预算：先压缩较早的工具结果；仍超则从最旧组开始丢弃。
 * 始终保留 system 与最后一条 user 消息及其之后的对话。
 */
export function trimMessages(messages: ChatMessage[], contextWindow?: number): ChatMessage[] {
  if (messages.length === 0) return messages
  const budget = contextBudget(contextWindow)
  if (estimateTokens(messages) <= budget) return messages

  // 浅拷贝，避免修改调用方历史
  const out = messages.slice()

  // 1) 较早的工具结果替换为占位说明（保留 tool_call_id / name）
  const toolIdx = out.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0)
  const keepFrom =
    toolIdx.length > KEEP_RECENT_TOOL_RESULTS
      ? toolIdx[toolIdx.length - KEEP_RECENT_TOOL_RESULTS]
      : -1
  for (const i of toolIdx) {
    if (keepFrom >= 0 && i >= keepFrom) continue
    const m = out[i]
    const len = typeof m.content === 'string' ? m.content.length : safeJson(m.content).length
    out[i] = {
      ...m,
      content: `【历史工具结果已省略：原内容 ${len} 字符；如需可重新调用工具获取】`
    }
  }
  if (estimateTokens(out) <= budget) return out

  // 2) 仍超限：从最旧的消息组开始整组丢弃，直到落入预算
  while (estimateTokens(out) > budget) {
    const lastUserIdx = findLastIndex(out, 'user')
    // 没有 user 时至少保留最后 6 条；有 user 时保留该 user 及其之后的所有消息
    const protectFrom = Math.max(1, lastUserIdx >= 0 ? lastUserIdx : out.length - 6)
    const unit = buildUnits(out, protectFrom).find((u) => u.end <= protectFrom)
    if (!unit) break
    out.splice(unit.start, unit.end - unit.start)
  }

  return out
}
