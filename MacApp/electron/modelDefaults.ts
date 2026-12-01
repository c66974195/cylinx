/**
 * 模型默认参数知识库（纯逻辑，渲染层与主进程共用）。
 *
 * 根据「模型名」+「Base URL 厂商」推断该模型推荐的：
 *   - contextWindow：上下文窗口容量（token）
 *   - maxOutput：单次最大输出 token 数
 *
 * 数据来源：各家官方文档 + models.dev 模型库（2026-11 现状）。
 * 仅为「推荐默认值」，用户仍可在「配置模型」弹窗里手动覆盖。
 */

export interface ModelDefaults {
  contextWindow: number
  maxOutput: number
}

/** 兜底默认值：与 src/types.ts / configStore.ts 的 DEFAULT_CONTEXT_WINDOW 保持一致 */
export const DEFAULT_CONTEXT_WINDOW = 128000
/** 兜底最大输出（主流模型的常见默认值） */
export const DEFAULT_MAX_OUTPUT = 16384

const lower = (s: string) => (s || '').trim().toLowerCase()

/** 从 Base URL 推断厂商标识（用于模型名无法识别时的兜底） */
export function vendorOf(baseURL: string): string {
  const b = lower(baseURL)
  if (!b) return ''
  if (/openai\.com/.test(b)) return 'openai'
  if (/anthropic\.com|claude\.com/.test(b)) return 'anthropic'
  if (/deepseek\.com/.test(b)) return 'deepseek'
  if (/googleapis\.com|generativelanguage|gemini/.test(b)) return 'google'
  if (/dashscope|aliyuncs|qwen/.test(b)) return 'qwen'
  if (/moonshot/.test(b)) return 'moonshot'
  if (/bigmodel\.cn|zhipuai/.test(b)) return 'zhipu'
  if (/mistral/.test(b)) return 'mistral'
  if (/ollama|localhost|127\.0\.0\.1/.test(b)) return 'local'
  return ''
}

interface Rule {
  test: (name: string, base: string) => boolean
  defaults: ModelDefaults
}

/** 规则按「先具体后宽泛」排序，首条命中的规则生效。 */
const RULES: Rule[] = [
  // ——— DeepSeek ———
  // 现役 API：deepseek-flash（V4.1 Flash）/ deepseek-v4-pro，窗口 1M、最大输出 384K
  { test: (n) => /deepseek.*(v4|flash)/.test(n), defaults: { contextWindow: 1000000, maxOutput: 384000 } },
  // 推理模型（旧 deepseek-reasoner / R1）
  { test: (n) => /deepseek.*(reasoner|r1)/.test(n), defaults: { contextWindow: 128000, maxOutput: 65536 } },
  // 旧别名 deepseek-chat / deepseek-coder / V3.x：窗口 128K
  { test: (n) => /deepseek/.test(n), defaults: { contextWindow: 128000, maxOutput: 65536 } },

  // ——— OpenAI ———
  // GPT-6 / GPT-5.4+ / 5.5 / 5.6 长窗口版
  { test: (n) => /gpt-(6|5\.[456])/.test(n), defaults: { contextWindow: 1050000, maxOutput: 128000 } },
  { test: (n) => /^gpt-5-pro/.test(n), defaults: { contextWindow: 400000, maxOutput: 272000 } },
  // GPT-4.1 系列窗口约 1M
  { test: (n) => /gpt-4\.1/.test(n), defaults: { contextWindow: 1047576, maxOutput: 32768 } },
  // GPT-5 / 5.1 / 5.2 / mini / nano
  { test: (n) => /gpt-5/.test(n), defaults: { contextWindow: 400000, maxOutput: 128000 } },
  // o 系列推理模型
  { test: (n) => /^(o1|o3|o4)([-_]|$)/.test(n), defaults: { contextWindow: 200000, maxOutput: 100000 } },
  // GPT-4o / GPT-4 Turbo
  { test: (n) => /gpt-4o|gpt-4-turbo/.test(n), defaults: { contextWindow: 128000, maxOutput: 16384 } },
  { test: (n) => /gpt-oss/.test(n), defaults: { contextWindow: 128000, maxOutput: 16384 } },
  { test: (n) => /^gpt-4([-_]|$)/.test(n), defaults: { contextWindow: 8192, maxOutput: 8192 } },
  { test: (n) => /gpt-3\.5/.test(n), defaults: { contextWindow: 16385, maxOutput: 4096 } },

  // ——— Anthropic Claude ———
  // 4.6+ 及 5.x 全系窗口 1M（版本分隔符 . / - / _ 通用）
  {
    test: (n) =>
      /claude-(opus|sonnet|fable|haiku)-5([.\-_]|$)/.test(n) ||
      /claude-(opus|sonnet|fable|haiku)-4[.\-_]([6-9]|[1-9]\d)/.test(n),
    defaults: { contextWindow: 1000000, maxOutput: 128000 }
  },
  // 4.5 / 3.7 / 3.5 窗口 200K
  {
    test: (n) =>
      /claude-(opus|sonnet|haiku)-4[.\-_]5/.test(n) ||
      /claude-(opus|sonnet|haiku)-3[.\-_][57]/.test(n),
    defaults: { contextWindow: 200000, maxOutput: 64000 }
  },
  { test: (n) => /claude-3/.test(n), defaults: { contextWindow: 200000, maxOutput: 8192 } },
  { test: (n) => /claude/.test(n), defaults: { contextWindow: 200000, maxOutput: 8192 } },

  // ——— Google Gemini / Gemma ———
  { test: (n) => /gemini/.test(n), defaults: { contextWindow: 1048576, maxOutput: 65536 } },
  { test: (n) => /gemma/.test(n), defaults: { contextWindow: 262144, maxOutput: 32768 } },

  // ——— 阿里 Qwen ———
  { test: (n) => /qwen3\.[78]/.test(n), defaults: { contextWindow: 1000000, maxOutput: 131072 } },
  { test: (n) => /qwen3\.[567]|qwen-(plus|flash|turbo|max|long)/.test(n), defaults: { contextWindow: 1000000, maxOutput: 65536 } },
  { test: (n) => /qwen3|qwq/.test(n), defaults: { contextWindow: 131072, maxOutput: 16384 } },
  { test: (n) => /qwen2\.5/.test(n), defaults: { contextWindow: 32768, maxOutput: 8192 } },
  { test: (n) => /qwen/.test(n), defaults: { contextWindow: 131072, maxOutput: 8192 } },

  // ——— 月之暗面 Kimi / Moonshot ———
  { test: (n) => /kimi-k3/.test(n), defaults: { contextWindow: 1048576, maxOutput: 131072 } },
  { test: (n) => /kimi-k2/.test(n), defaults: { contextWindow: 262144, maxOutput: 262144 } },
  {
    // 旧 moonshot-v1-8k/32k/128k：模型名里即带窗口大小
    test: (n) => /moonshot-v1-(\d+)k/.test(n),
    defaults: { contextWindow: 128000, maxOutput: 32768 }
  },
  { test: (n) => /kimi|moonshot/.test(n), defaults: { contextWindow: 131072, maxOutput: 32768 } },

  // ——— 智谱 GLM ———
  { test: (n) => /glm-(5\.[23]|4\.7-flashx)/.test(n), defaults: { contextWindow: 1000000, maxOutput: 131072 } },
  { test: (n) => /glm-4\.[567]|glm-5/.test(n), defaults: { contextWindow: 204800, maxOutput: 131072 } },
  { test: (n) => /glm/.test(n), defaults: { contextWindow: 128000, maxOutput: 32768 } },

  // ——— 其它常见开源模型 ———
  { test: (n) => /llama-3\.3/.test(n), defaults: { contextWindow: 128000, maxOutput: 4096 } },
  { test: (n) => /mistral/.test(n), defaults: { contextWindow: 128000, maxOutput: 8192 } }
]

/** Base URL 厂商兜底表（模型名完全无法识别时按接口厂商给值） */
const VENDOR_DEFAULTS: Record<string, ModelDefaults> = {
  openai: { contextWindow: 128000, maxOutput: 16384 },
  anthropic: { contextWindow: 200000, maxOutput: 8192 },
  deepseek: { contextWindow: 1000000, maxOutput: 384000 },
  google: { contextWindow: 1048576, maxOutput: 65536 },
  qwen: { contextWindow: 1000000, maxOutput: 65536 },
  moonshot: { contextWindow: 131072, maxOutput: 32768 },
  zhipu: { contextWindow: 204800, maxOutput: 131072 },
  mistral: { contextWindow: 128000, maxOutput: 8192 },
  local: { contextWindow: 128000, maxOutput: 8192 }
}

/**
 * 根据模型名与 Base URL 推断默认参数。
 * 优先按模型名匹配规则（跨中转也有效），其次按 Base URL 厂商兜底，最后用全局默认值。
 */
export function inferModelDefaults(model: string, baseURL = ''): ModelDefaults {
  const name = lower(model)
  const base = lower(baseURL)
  for (const rule of RULES) {
    if (rule.test(name, base)) return { ...rule.defaults }
  }
  const vendor = vendorOf(base)
  if (vendor && VENDOR_DEFAULTS[vendor]) return { ...VENDOR_DEFAULTS[vendor] }
  return { contextWindow: DEFAULT_CONTEXT_WINDOW, maxOutput: DEFAULT_MAX_OUTPUT }
}

/**
 * 是否为「推理 / o 系列」模型：这类接口的参数名是 max_completion_tokens，
 * 且不支持 temperature，需要走不同的请求体字段。
 */
export function isReasoningModel(model: string): boolean {
  const n = lower(model)
  return /^(o1|o3|o4)([-_]|$)/.test(n) ||
    /gpt-(5|6)/.test(n) ||
    /deepseek-(reasoner|r1)|-r1/.test(n) ||
    /qwq|kimi-k1\.5/.test(n)
}
