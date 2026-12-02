import { readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { inferModelDefaults } from './modelDefaults'
import { FREE_MODEL_GROUP, WORKBUDDY_GROUP } from '../src/types'

/** 旧配置里自定义 group 字符串自动升级为自定义组（渠道组保持不变） */
export function migrateLegacyGroups(models: ModelConfig[], groups: ModelGroup[]): { models: ModelConfig[]; groups: ModelGroup[] } {
  const isChannel = (name: string) => name === FREE_MODEL_GROUP || name.startsWith(WORKBUDDY_GROUP)
  let changed = false
  const nextGroups = groups.map((g) => ({ ...g }))
  const nextModels = models.map((m) => {
    if (m.groupId || !m.group || isChannel(m.group)) return m
    const name = m.group
    let g = nextGroups.find((x) => x.name === name)
    if (!g) {
      g = { id: 'g_' + Math.random().toString(36).slice(2, 10), name, order: nextGroups.length }
      nextGroups.push(g)
      changed = true
    }
    changed = true
    const { group: _old, ...rest } = m
    return { ...rest, groupId: g.id }
  })
  return changed ? { models: nextModels, groups: nextGroups } : { models, groups }
}

/** 单个大模型配置 */
export interface ModelConfig {
  id: string
  name: string
  apiKey: string
  baseURL: string
  model: string
  /** 上下文窗口容量（token），缺省按模型推断，再退回 128000 */
  contextWindow?: number
  /** 单次最大输出 token 数，缺省按模型推断 */
  maxOutput?: number
  /** 所属目录（模型下拉分组标题），缺省按 baseURL 推断 */
  group?: string
  /** 所属自定义模型组 id（对应 ModelGroup.id） */
  groupId?: string
  /** 渠道稳定标识，刷新时按此归组 */
  channelKey?: string
  /** 模型状态标签（限时免费 / 夜间折扣 / 订阅优先 …） */
  badges?: Array<{ label: string; color?: string; hint?: string; kind: 'promotion' | 'tier' }>
  /** 上游对模型的中文描述 */
  description?: string
  /** 官方模型图标地址 */
  iconUrl?: string
}

/** 默认上下文窗口容量（token） */
export const DEFAULT_CONTEXT_WINDOW = 128000

/** 自定义模型组 */
export interface ModelGroup {
  id: string
  name: string
  order: number
  color?: string
}

/** 模型列表 + 当前选中模型 + 自定义模型组 */
export interface ModelList {
  models: ModelConfig[]
  activeId: string
  groups?: ModelGroup[]
}

export type AiPersistedConfig = ModelList

function configFile(): string {
  const base = app?.getPath?.('userData') ?? path.join(process.cwd(), '.data')
  return path.join(base, 'aiConfig.json')
}

function envModel(): ModelConfig | null {
  if (!process.env.OPENAI_API_KEY) return null
  return {
    id: 'env',
    name: '环境变量默认',
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    ...inferModelDefaults(
      process.env.OPENAI_MODEL || 'gpt-4o-mini',
      process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
    )
  }
}

/** 兼容旧配置：groups 缺失或非法时返回空数组，过滤掉缺字段的坏项 */
function normalizeGroups(raw: unknown): ModelGroup[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((g: any) => g && typeof g.id === 'string' && typeof g.name === 'string')
    .map((g: any, i: number) => ({
      id: g.id,
      name: g.name,
      order: typeof g.order === 'number' ? g.order : i,
      ...(typeof g.color === 'string' ? { color: g.color } : {})
    }))
}

/** 读取模型列表；无持久化时，若有环境变量则以其为初始项，否则返回空 */
export function loadAiConfig(): ModelList {
  try {
    const raw = readFileSync(configFile(), 'utf-8')
    const data = JSON.parse(raw) as ModelList
    if (Array.isArray(data?.models)) {
      // 确保 activeId 有效；并为旧配置按模型类型补齐窗口 / 最大输出默认值
      const models = data.models.map((m) => {
        const inferred = inferModelDefaults(m.model, m.baseURL)
        return {
          ...m,
          contextWindow:
            typeof m.contextWindow === 'number' && m.contextWindow > 0
              ? m.contextWindow
              : inferred.contextWindow,
          maxOutput:
            typeof m.maxOutput === 'number' && m.maxOutput > 0
              ? m.maxOutput
              : inferred.maxOutput
        }
      })
      const valid = models.some((m) => m.id === data.activeId)
      const migrated = migrateLegacyGroups(models, normalizeGroups(data.groups))
      return {
        models: migrated.models,
        activeId: valid ? data.activeId : models[0]?.id || '',
        groups: migrated.groups
      }
    }
  } catch {
    // 主文件损坏（并发写/磁盘异常）：尝试用最近一次成功备份恢复
    try {
      const raw = readFileSync(`${configFile()}.bak`, 'utf-8')
      const data = JSON.parse(raw) as ModelList
      if (Array.isArray(data?.models)) {
        const models = data.models.map((m) => ({
          ...m,
          contextWindow:
            typeof m.contextWindow === 'number' && m.contextWindow > 0
              ? m.contextWindow
              : inferModelDefaults(m.model, m.baseURL).contextWindow,
          maxOutput:
            typeof m.maxOutput === 'number' && m.maxOutput > 0
              ? m.maxOutput
              : inferModelDefaults(m.model, m.baseURL).maxOutput
        }))
        const valid = models.some((m) => m.id === data.activeId)
        return { models, activeId: valid ? data.activeId : models[0]?.id || '', groups: normalizeGroups(data.groups) }
      }
    } catch {
      // 备份也不可用：交给调用方按空处理
    }
  }
  const env = envModel()
  if (env) return { models: [env], activeId: env.id }
  return { models: [], activeId: '' }
}

/**
 * 保存模型列表（返回 Promise，确保落盘完成后再继续）。
 *
 * 采用**原子写**：先写同目录临时文件、再 rename 覆盖，避免启动自动导入与手动刷新
 * 并发时把配置文件写成半截——一旦解析失败，读取端会拿到空列表，界面表现即
 * 「所有目录都显示暂无模型」。同时保留一份 .bak，读取解析失败时可回退。
 */
export async function saveAiConfig(cfg: ModelList): Promise<void> {
  const file = configFile()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  // 唯一临时名：并发写入互不覆盖，rename 在同一文件系统内是原子替换
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2), 'utf-8')
  // 备份上一份成功内容（存在才备份），随后用临时文件原子替换正式文件
  try {
    await fsp.copyFile(file, `${file}.bak`)
  } catch {
    // 首次写入时还没有旧文件，忽略
  }
  await fsp.rename(tmp, file)
}
