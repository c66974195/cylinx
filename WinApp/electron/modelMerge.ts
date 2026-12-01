/**
 * 渠道模型合并进 Cylinx 模型配置的纯逻辑（主进程使用）。
 *
 * 规则：
 * - 同一 model id 视为同一模型，不重复添加；
 * - 旧配置里同 baseURL / 同 channelKey 但没有 group 的条目会被补上该渠道目录名（兼容升级前导入的模型）；
 * - 不修改用户已存在的条目的名称/窗口/输出（自动导入只新增缺失项，避免覆盖手工调整）；
 * - **刷新（整组重建）时若远程清单为空，保留原有条目不清空**——上游抖动/限流导致解析为 0 条时，
 *   把已有模型全删掉是灾难性的（曾导致“点刷新后模型列表被清空”）。
 */

import type { ModelConfig, ModelBadge } from '../src/types'

export interface ChannelEntry {
  id: string
  name: string
  contextWindow: number
  maxOutput: number
  /** 模型状态标签（可选） */
  badges?: ModelBadge[]
  /** 上游对模型的中文描述（可选） */
  description?: string
  /** 官方模型图标（可选） */
  iconUrl?: string
}

export interface MergeOptions {
  baseURL: string
  apiKey: string
  group: string
  /** 渠道稳定标识；留空时退化为按 group/baseURL 匹配 */
  channelKey?: string
}

function newModelId(): string {
  return 'm_' + Math.random().toString(36).slice(2, 9) + Math.random().toString(36).slice(2, 6)
}

/** 判断某条已有模型是否属于该渠道（用于升级前旧数据的归类） */
function belongsTo(m: ModelConfig, opts: MergeOptions): boolean {
  if (opts.channelKey && m.channelKey === opts.channelKey) return true
  // 历史遗留：同上游 baseURL 但还没有 channelKey 归属（早期导入的 WorkBuddy / 免费模型），
  // 刷新当前渠道时一并归位，避免新旧两个目录并存。
  if (!m.channelKey && m.baseURL === opts.baseURL) return true
  if (!m.group && m.baseURL === opts.baseURL) return true
  // 兜底：旧数据没有 channelKey，只能靠组名匹配
  if (m.group && m.group === opts.group) return true
  return false
}

export interface MergeResult {
  models: ModelConfig[]
  added: number
  /** 被补上 group 的旧条目数 */
  grouped: number
}

/**
 * 把某渠道的远程模型合并进现有模型列表（自动导入语义：只新增，不删不改）。
 * 返回新的完整列表（不原地修改入参）。
 */
export function mergeChannelModels(
  existing: ModelConfig[],
  entries: ChannelEntry[],
  opts: MergeOptions
): MergeResult {
  const models = existing.map((m) => ({ ...m }))
  const byModel = new Map<string, ModelConfig>()
  for (const m of models) byModel.set(m.model, m)

  let grouped = 0
  for (const m of models) {
    if (!belongsTo(m, opts)) continue
    // 旧条目可能还停留在早期命名（如单账号时期的「WorkBuddy」），按当前渠道纠正组名与归属
    let changed = false
    if (m.group !== opts.group) {
      m.group = opts.group
      changed = true
    }
    if (opts.channelKey && m.channelKey !== opts.channelKey) {
      m.channelKey = opts.channelKey
      changed = true
    } else if (!opts.channelKey && m.channelKey === undefined && m.baseURL === opts.baseURL) {
      changed = true
    }
    if (changed) grouped += 1
  }

  // 已存在的渠道模型：同步状态标签（不改名、不改窗口），让徽章随上游更新
  for (const m of models) {
    if (!belongsTo(m, opts)) continue
    const remote = entries.find((e) => e.id === m.model)
    if (remote?.badges && remote.badges.length) m.badges = remote.badges
    if (remote?.description) m.description = remote.description
    if (remote?.iconUrl) m.iconUrl = remote.iconUrl
  }

  let added = 0
  for (const e of entries) {
    if (!e.id) continue
    if (byModel.has(e.id)) continue
    const created: ModelConfig = {
      id: newModelId(),
      name: e.name || e.id,
      apiKey: opts.apiKey,
      baseURL: opts.baseURL,
      model: e.id,
      contextWindow: e.contextWindow,
      maxOutput: e.maxOutput,
      group: opts.group,
      ...(e.badges && e.badges.length ? { badges: e.badges } : {})
    }
    if (opts.channelKey) created.channelKey = opts.channelKey
    byModel.set(e.id, created)
    models.push(created)
    added += 1
  }

  return { models, added, grouped }
}

/**
 * 以远程清单为准重建某个渠道目录（刷新语义）：移除该渠道旧条目后写入最新条目。
 * - 远程清单为空时**不清空**：原样返回，避免上游抖动导致模型全部消失；
 * - 激活项被替换后按同名 model 恢复 activeId。
 */
export function rebuildGroupModels(
  existing: ModelConfig[],
  entries: ChannelEntry[],
  opts: MergeOptions & { activeModelId?: string }
): { models: ModelConfig[]; activeId: string; added: number } {
  // 保护：没有任何可用模型时不做删除（疑似上游临时不可用/限流）
  if (!entries || entries.length === 0) {
    return { models: existing, activeId: opts.activeModelId || '', added: 0 }
  }

  const kept = existing.filter((m) => !belongsTo(m, opts))
  const removedActive =
    !!opts.activeModelId && !kept.some((m) => m.id === opts.activeModelId)

  const fresh: ModelConfig[] = []
  const seen = new Set(kept.map((m) => m.model))
  for (const e of entries) {
    if (!e.id || seen.has(e.id)) continue
    seen.add(e.id)
    const created: ModelConfig = {
      id: newModelId(),
      name: e.name || e.id,
      apiKey: opts.apiKey,
      baseURL: opts.baseURL,
      model: e.id,
      contextWindow: e.contextWindow,
      maxOutput: e.maxOutput,
      group: opts.group,
      ...(e.badges && e.badges.length ? { badges: e.badges } : {}),
      ...(e.description ? { description: e.description } : {}),
      ...(e.iconUrl ? { iconUrl: e.iconUrl } : {})
    }
    if (opts.channelKey) created.channelKey = opts.channelKey
    fresh.push(created)
  }

  let activeId = opts.activeModelId || ''
  if (removedActive) {
    const oldActive = existing.find((m) => m.id === opts.activeModelId)
    const replacement = oldActive ? fresh.find((m) => m.model === oldActive.model) : undefined
    activeId = replacement?.id || activeId
  }
  if (!activeId && kept.length > 0) activeId = kept[0].id
  return { models: [...kept, ...fresh], activeId, added: fresh.length }
}
