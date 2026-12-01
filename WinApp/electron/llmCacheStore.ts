/**
 * 大模型调用缓存的落盘实现（仅 main 进程使用）。
 * 缓存文件位于 userData/llmCache.json，包含缓存条目与执行历史。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { LlmCache, setSharedLlmCache } from './llmCache'

export function llmCacheFile(): string {
  const base = app?.getPath?.('userData') ?? path.join(process.cwd(), '.data')
  return path.join(base, 'llmCache.json')
}

/** 从磁盘读取缓存；文件不存在 / 损坏 / 版本过旧时返回空缓存 */
export function loadLlmCache(): LlmCache {
  try {
    const raw = readFileSync(llmCacheFile(), 'utf-8')
    const cache = LlmCache.deserialize(raw)
    if (cache) return cache
  } catch {
    // 首次启动无文件：忽略
  }
  return new LlmCache()
}

export async function persistLlmCache(cache: LlmCache): Promise<void> {
  const file = llmCacheFile()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, cache.serialize(), 'utf-8')
}

/** 同步落盘：供 before-quit / 防抖保存使用，保证退出前不丢缓存 */
export function persistLlmCacheSync(cache: LlmCache): void {
  try {
    const file = llmCacheFile()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, cache.serialize(), 'utf-8')
  } catch {
    // 落盘失败不应阻断主流程 / 退出
  }
}

/**
 * 在 main 进程初始化：加载磁盘缓存并注册自动落盘。
 * 返回缓存实例（同时注入共享单例，供 aiAgent 使用）。
 */
export function initLlmCache(): LlmCache {
  const cache = loadLlmCache()
  cache.setPersister(() => persistLlmCacheSync(cache))
  // 注入共享单例，保证 aiAgent 的 completeWithCache 使用同一个实例
  setSharedLlmCache(cache)
  return cache
}
