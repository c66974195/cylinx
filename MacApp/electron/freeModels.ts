/**
 * 免费模型清单（Kilo 免密公共网关）— 纯逻辑，主进程使用。
 *
 * 数据来自 Kilo AI 公共网关（https://kilo.ai）的免费池，免账号、免 Key。
 * 清单与请求形状的适配思路参考 dsh-our-free-model（MIT, Copyright © 2026 Ebony-Vinyl），
 * 在此保留其版权与许可证归属。本项目仅实现「拉取清单 + 生成模型配置」，
 * 实际的模型调用走 Cylinx 自身的 OpenAI 兼容调用链。
 *
 * 注意：免费渠道上游可能记录 prompt 用于改进服务，请勿用于敏感数据。
 */

import { FREE_MODEL_BASE_URL } from '../src/types'

export const KILO_BASE = (process.env.CYLINX_KILO_BASE ?? FREE_MODEL_BASE_URL).replace(/\/+$/, '')

/** Kilo 官方客户端的归属请求头（标注来源，不伪装成其它编辑器） */
export const KILO_HEADERS: Record<string, string> = {
  'http-referer': 'https://kilo.ai/',
  'x-title': 'Cylinx',
  'user-agent': 'cylinx-free-models'
}

/** 网关清单里的单个模型（只用得到的字段） */
export interface FreeModelRow {
  id: string
  name?: string
  description?: string
  context_length?: number
  contextWindow?: number
  top_provider?: { max_completion_tokens?: number; is_moderated?: boolean }
  architecture?: { modality?: string; input_modalities?: string[] }
  pricing?: Record<string, string | number>
  isFree?: boolean
  [key: string]: any
}

export interface FreeModelInfo {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
  description: string
  vision: boolean
}

const DEFAULT_CTX = 128000
const DEFAULT_OUTPUT = 32768
const MAX_OUTPUT_CAP = 384000

/** 从 context_length / contextWindow 字段解析上下文窗口，非法值回退默认 */
function parseContext(row: FreeModelRow): number {
  for (const v of [row.context_length, row.contextWindow]) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v)
  }
  return DEFAULT_CTX
}

/** 从 top_provider.max_completion_tokens 解析最大输出，做上限钳制 */
function parseMaxOutput(row: FreeModelRow): number {
  const v = row.top_provider?.max_completion_tokens
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return Math.min(Math.floor(v), Math.min(parseContext(row), MAX_OUTPUT_CAP))
  }
  return Math.min(DEFAULT_OUTPUT, parseContext(row))
}

/** 模型名：优先 name，否则由 id 去掉渠道前缀与 :free 后缀 */
export function displayName(row: FreeModelRow): string {
  if (typeof row.name === 'string' && row.name.trim()) return row.name.trim()
  return row.id.replace(/:free$/, '').split('/').pop() || row.id
}

/** 是否支持图片输入（architecture.input_modalities 含 image） */
function hasVision(row: FreeModelRow): boolean {
  const mods = row.architecture?.input_modalities
  return Array.isArray(mods) && mods.some((m) => /image/i.test(m))
}

/**
 * 解析网关清单响应：只保留 isFree===true 的免密模型，并归一为 FreeModelInfo。
 * 对异常结构做容错，返回空数组而非抛错（调用方据此给出「没有免费模型」提示）。
 */
export function parseFreeModelListing(payload: unknown): FreeModelInfo[] {
  if (!payload || typeof payload !== 'object') return []
  const data = (payload as any).data
  if (!Array.isArray(data)) return []
  const out: FreeModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of data) {
    if (!raw || typeof raw.id !== 'string' || !raw.id) continue
    if (raw.isFree !== true) continue
    const id = raw.id
    if (seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      name: displayName(raw),
      contextWindow: parseContext(raw),
      maxOutput: parseMaxOutput(raw),
      description: typeof raw.description === 'string' ? raw.description : '',
      vision: hasVision(raw)
    })
  }
  return out
}

/** 拉取免密模型清单（带超时与中断），返回归一后的免费模型列表 */
export async function fetchFreeModels(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<FreeModelInfo[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000)
  timer.unref?.()
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(`${KILO_BASE}/models`, {
      headers: { accept: 'application/json', ...KILO_HEADERS },
      signal: controller.signal,
      redirect: 'error'
    })
    if (!res.ok) throw new Error(`免费模型清单返回 HTTP ${res.status}`)
    const payload = await res.json()
    return parseFreeModelListing(payload)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener?.('abort', onAbort)
  }
}
