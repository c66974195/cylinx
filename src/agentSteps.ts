/**
 * AI 助手展示流的纯逻辑：任务标识、步骤合并、执行过程分组。
 *
 * 抽成独立模块（不依赖 React / DOM）是为了让「多个任务的执行过程互不串台」
 * 能被 electron/logicTest.ts 直接覆盖。
 */
import type { AgentStep } from './types'

/** 生成一次任务的唯一标识。渲染层生成后透传给主进程，保证 user 步骤与后续状态步骤同属一任务。 */
export function newRunId(): string {
  try {
    const c = (globalThis as any).crypto
    if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  } catch {
    /* 非安全上下文下 randomUUID 可能不可用，走降级 */
  }
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 合并一个增量步骤到展示流。
 *
 * 带 id 的步骤表示「同一条状态就地推进」（如 llm-0 从 waiting 到 done），但主进程的 id
 * 只在本轮推理内唯一（每次任务都从 llm-0 / tool-0-0 重新开始）。因此跨任务必须靠 runId
 * 隔离：否则第二个任务的步骤会命中第一个任务的同 id 步骤并覆盖它，表现为「所有任务的
 * 执行过程都堆在第一个任务的详情里」。
 *
 * 兼容旧持久化数据：老步骤没有 runId，新步骤有 runId，两者永不互相命中。
 */
export function mergeStep(steps: AgentStep[], step: AgentStep): AgentStep[] {
  if (!step.id) return [...steps, step]
  const idx = steps.findIndex(
    (x) => x.id === step.id && (x.runId ?? undefined) === (step.runId ?? undefined)
  )
  if (idx < 0) return [...steps, step]
  const next = steps.slice()
  next[idx] = step
  return next
}

export type StepGroup =
  | { kind: 'step'; step: AgentStep; key: string }
  | { kind: 'group'; steps: AgentStep[]; key: string; label?: string }

/**
 * 把展示流切成「普通步骤」与「执行过程组」，每个任务拥有独立的一组执行过程。
 *
 * 规则：
 * - `user` 步骤是任务起点，开启新任务并强制断开当前执行过程组；
 * - runId 变化也强制断开（覆盖 approveWrite 续写、直接执行 SQL 等没有 user 气泡的场景）；
 * - `sql` 步骤不在聊天框展示（结果在右侧结果区），但不能打断连续状态步骤；
 * - 同一任务内连续的状态步骤合并成一行「执行过程（N 步）」。
 *
 * key 取步骤在原始数组中的下标：aiSteps 只追加、就地更新不改长度，因此下标是稳定标识，
 * 不会因新增任务而让 React 复用错组件（旧实现用 map 的 index 会在组类型切换时错位）。
 */
export function groupSteps(steps: AgentStep[]): StepGroup[] {
  const out: StepGroup[] = []
  let currentRunId: string | undefined
  let label: string | undefined

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.type === 'user') {
      currentRunId = s.runId
      label = s.text
      out.push({ kind: 'step', step: s, key: `s-${i}` })
      continue
    }
    // SQL 步骤单独跳过：既不展示，也不断开连续状态步骤
    if (s.type === 'sql') continue

    const runChanged =
      s.runId !== undefined && currentRunId !== undefined && s.runId !== currentRunId

    if (s.type === 'status') {
      const last = out[out.length - 1]
      if (last && last.kind === 'group' && !runChanged) last.steps.push(s)
      else out.push({ kind: 'group', steps: [s], key: `g-${i}`, label })
    } else {
      out.push({ kind: 'step', step: s, key: `s-${i}` })
    }
    if (s.runId !== undefined) currentRunId = s.runId
  }
  return out
}

/** 取最近一个步骤所属的任务标识（「立即执行建议 SQL」等后续动作需沿用上一任务） */
export function lastRunId(steps: AgentStep[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].runId) return steps[i].runId
  }
  return undefined
}

/** 执行过程标题用的任务摘要（避免长 SQL / 长问题把一行撑爆） */
export function shortLabel(text: string | undefined, max = 24): string {
  if (!text) return ''
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max) + '…' : flat
}

/**
 * 任务成功但模型没有返回文字时的展示文案。
 * 历史实现用「（未返回内容）」占位，用户看到的是一句无意义的提示，
 * 实际上任务已经跑完，因此统一改为「任务完成」。
 */
export const TASK_DONE_TEXT = '任务完成'
export const TASK_DONE_TEXT_EN = 'Task complete'

/** 界面语言（与 electron/aiAgent.ts 的 Locale 保持一致；此处内联以避免反向依赖） */
export type UiLocale = 'zh-CN' | 'en'

/** 取当前语言的「任务完成」哨兵文案 */
export function taskDoneText(locale: UiLocale = 'zh-CN'): string {
  return locale === 'en' ? TASK_DONE_TEXT_EN : TASK_DONE_TEXT
}

/** 归一化最终回答：有实质内容原样保留，空白内容回退为「任务完成」 */
export function normalizeFinalAnswer(
  content: string | null | undefined,
  locale: UiLocale = 'zh-CN'
): string {
  return content && content.trim() ? content : taskDoneText(locale)
}

/** 判断回答是否为「任务完成」占位（渲染层据此不套用 AI 回答气泡、不提供复制） */
export function isDoneOnly(text: string | null | undefined, locale: UiLocale = 'zh-CN'): boolean {
  return (text ?? '').trim() === taskDoneText(locale)
}

/**
 * 缓存命中率（%）：命中轮数 / 总模型调用轮数。
 * 无调用或未命中时返回 0；结果上限 100。
 */
export function cacheHitPct(cacheHits: number, totalCalls: number): number {
  if (totalCalls <= 0 || cacheHits <= 0) return 0
  return Math.min(100, Math.round((cacheHits / totalCalls) * 100))
}
