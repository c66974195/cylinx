import { isReasoningModel } from './modelDefaults'

/** OpenAI 兼容的多模态内容片段：纯文本或图片（base64 data URL / 远程 URL） */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  /** 纯文本消息仍用 string（兼容历史持久化）；带图片附件时用多模态片段数组 */
  content: string | ContentPart[]
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
}

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, any>
  }
}

export interface LLMOptions {
  apiKey: string
  baseURL: string
  model: string
  /** 单次最大输出 token 数；对应 max_tokens / max_completion_tokens */
  maxOutput?: number
  /** 是否为推理模型（用 max_completion_tokens 且不带 temperature） */
  reasoning?: boolean
}

export interface TokenUsage {
  prompt: number
  completion: number
  total: number
}

export interface ChatCompletionResult {
  content: string | null
  tool_calls: ToolCall[]
  /** 模型的推理过程（DeepSeek-R1 / QwQ 等推理模型返回的 reasoning_content） */
  reasoning?: string | null
  /** token 用量（OpenAI 兼容响应的 usage；部分服务不返回） */
  usage?: TokenUsage | null
  raw?: any
}

/** 从任意层级里提取 usage（兼容顶层 / choices[0] / 嵌套等返回形态） */
function extractUsage(obj: any): TokenUsage | null {
  const u = obj?.usage
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0)
  const total = Number(u.total_tokens ?? (prompt + completion))
  if (!Number.isFinite(prompt) && !Number.isFinite(completion) && !Number.isFinite(total)) return null
  return {
    prompt: Number.isFinite(prompt) ? prompt : 0,
    completion: Number.isFinite(completion) ? completion : 0,
    total: Number.isFinite(total) ? total : 0
  }
}

/** 流式增量回调：每收到一段内容/推理即触发 */
export interface StreamDelta {
  content?: string
  reasoning?: string
  /** 收到工具调用增量（模型正在决定调用哪个工具） */
  tool?: boolean
}

export interface ChatCallOptions {
  /** 提供该回调时启用流式请求，逐段返回模型输出 */
  onDelta?: (delta: StreamDelta) => void
  /** 中断信号：abort 时底层 fetch 一起取消 */
  signal?: AbortSignal
}

/** 兼容旧调用：不传 callOpts 时退回非流式请求 */
export async function chatWithTools(
  opts: LLMOptions,
  messages: ChatMessage[],
  tools: ToolSpec[],
  callOpts: ChatCallOptions = {}
): Promise<ChatCompletionResult> {
  const { onDelta, signal } = callOpts
  const base = opts.baseURL.replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const body: Record<string, any> = {
    model: opts.model,
    messages,
    tools,
    tool_choice: 'auto'
  }
  // 推理模型（o 系列 / GPT-5+ / R1 等）用 max_completion_tokens 且不支持 temperature；
  // 普通模型用 max_tokens + temperature。未显式指定时按模型名自动判定。
  const reasoning = opts.reasoning ?? isReasoningModel(opts.model)
  if (reasoning) {
    if (opts.maxOutput && opts.maxOutput > 0) body.max_completion_tokens = opts.maxOutput
  } else {
    body.temperature = 0.1
    if (opts.maxOutput && opts.maxOutput > 0) body.max_tokens = opts.maxOutput
  }
  // 需要逐段展示进度时改用 SSE 流式
  if (onDelta) body.stream = true

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.apiKey}`
    },
    body: JSON.stringify(body),
    signal
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`LLM 接口返回错误 ${res.status}: ${text.slice(0, 500)}`)
  }

  if (!onDelta) {
    const data = await res.json()
    const choice = data.choices?.[0]
    if (!choice) throw new Error('LLM 返回内容为空：' + JSON.stringify(data).slice(0, 300))
    const msg = choice.message || {}
    return {
      content: msg.content ?? null,
      tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
      reasoning: msg.reasoning_content ?? msg.reasoning ?? null,
      usage: extractUsage(data) ?? extractUsage(choice),
      raw: data
    }
  }

  return await readSseStream(res, onDelta)
}

/**
 * 解析 OpenAI 兼容的 SSE 流：
 * 逐行读取 `data: {...}`，累计 content / reasoning_content 与 tool_calls 增量。
 */
async function readSseStream(
  res: Response,
  onDelta: (delta: StreamDelta) => void
): Promise<ChatCompletionResult> {
  if (!res.body) throw new Error('LLM 流式响应为空')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  let reasoning = ''
  const toolCalls: ToolCall[] = []
  // 用量：流式响应通常只在最后一帧带 usage（此前各帧为空），逐帧覆盖即可
  let usage: TokenUsage | null = null

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    // 以换行切分；最后一段可能不完整，留到下一次
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || line.startsWith(':')) continue // 心跳/注释行
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue

      let json: any
      try {
        json = JSON.parse(payload)
      } catch {
        continue // 忽略无法解析的片段
      }

      // 用量：部分服务仅在最后一帧下发（choices 为空），逐帧覆盖即可
      const u = extractUsage(json) ?? extractUsage(json.choices?.[0])
      if (u) usage = u

      const delta = json.choices?.[0]?.delta
      if (!delta) continue

      const piece = delta.content
      if (typeof piece === 'string' && piece) {
        content += piece
        onDelta({ content: piece })
      }
      // 推理模型：DeepSeek 用 reasoning_content，部分服务用 reasoning
      const thought = delta.reasoning_content ?? delta.reasoning
      if (typeof thought === 'string' && thought) {
        reasoning += thought
        onDelta({ reasoning: thought })
      }
      // tool_calls 以 index 分片下发，需要按索引拼接
      if (Array.isArray(delta.tool_calls)) {
        let touched = false
        for (const tc of delta.tool_calls) {
          const idx = Number.isFinite(tc?.index) ? tc.index : 0
          if (!toolCalls[idx]) {
            toolCalls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } }
          }
          if (tc?.id) {
            toolCalls[idx].id = tc.id
            touched = true
          }
          if (tc?.function?.name) {
            toolCalls[idx].function.name += tc.function.name
            touched = true
          }
          if (tc?.function?.arguments) {
            toolCalls[idx].function.arguments += tc.function.arguments
            touched = true
          }
        }
        if (touched) onDelta({ tool: true })
      }
    }
  }

  return {
    content,
    tool_calls: toolCalls.filter((t) => t && (t.id || t.function.name)),
    reasoning: reasoning || null,
    usage
  }
}
