import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useStore } from '../store'
import { api } from '../api'
import type { AgentStep, TokenUsage, Attachment } from '../types'
import { TABLE_BATCH_LABEL } from '../../electron/tableBatchSql'
import { resolveModelIconCandidates, DB_TYPE_INFO, FREE_MODEL_BASE_URL, FREE_MODEL_GROUP, WORKBUDDY_GROUP, isWorkbuddyBaseUrl } from '../types'
import { PromptInput } from './SqlEditor'
import { ContextUsageRing } from './ContextUsageRing'
import { TaskQueue } from './TaskQueue'
import { Splitter } from './Splitter'
import { Markdown } from './Markdown'
import { groupSteps, shortLabel, isDoneOnly, cacheHitPct } from '../agentSteps'
import { t } from '../i18n'

/** 把 token 数格式化为易读形式：1.3M tok / 45.2K tok / 820 tok */
function formatUsage(usage: TokenUsage | null): string {
  if (!usage) return ''
  const n = usage.total || usage.prompt + usage.completion
  if (!n) return ''
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tok`
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}K tok`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K tok`
  return `${n} tok`
}

/** 完成时间格式化：始终显示 年/月/日 时分秒 */
function formatFinishedAt(ts: number | null): string {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * 执行结果工具条：复制回答、重新执行任务，以及用量与完成时间。
 * 仅在任务已完成（有回答、不在运行中、无待确认写操作）时展示。
 */
function ResultToolbar({
  text,
  onRerun
}: {
  text: string
  onRerun: () => void
}) {
  const usage = useStore((s) => s.aiUsage)
  const finishedAt = useStore((s) => s.aiFinishedAt)
  const cacheHits = useStore((s) => s.aiCacheHits)
  const totalCalls = useStore((s) => s.aiTotalCalls)
  const [copied, setCopied] = useState(false)

  const copyAnswer = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch {
      // 剪贴板不可用时静默失败（不阻塞界面）
    }
  }

  const meta: string[] = []
  const usageText = formatUsage(usage)
  if (usageText) meta.push(t('用量 {n}', { n: usageText }))
  if (cacheHits > 0) meta.push(t('缓存命中 {n}%', { n: cacheHitPct(cacheHits, totalCalls) }))
  const timeText = formatFinishedAt(finishedAt)
  if (timeText) meta.push(timeText)

  return (
    <div className="ai-toolbar">
      <div className="ai-toolbar-actions">
        {/* 无回答内容（如任务失败）时不展示复制按钮 */}
        {text && (
          <button
            className={'ai-tool-btn' + (copied ? ' copied' : '')}
            onClick={copyAnswer}
            title={copied ? t('已复制到剪贴板') : t('复制回答内容')}
            aria-label={t('复制回答内容')}
          >
            {copied ? '✓' : '⧉'}
          </button>
        )}
        <button
          className="ai-tool-btn"
          onClick={onRerun}
          title={t('重新执行当前任务')}
          aria-label={t('重新执行当前任务')}
        >
          ↻
        </button>
      </div>
      {meta.length > 0 && <div className="ai-toolbar-meta">{meta.join(' · ')}</div>}
    </div>
  )
}

// 保存中文原文作 key，渲染时即时 t() 翻译（模块级常量在加载时固化 locale，切换后不会重算）
const EXAMPLES_SQL = [
  '帮我查下 users 表里重复的数据',
  '帮我清理 orders 表 2024-01-01 之前添加的数据',
  '帮我补充缺失注释的字段和表',
  '统计每个用户下的订单数量'
]
const EXAMPLES_REDIS = [
  '列出所有 user 开头的键',
  '查看某个键的值和类型',
  '统计当前库一共有多少个键',
  '帮我找出设置了过期时间的键'
]
const EXAMPLES_MONGO = [
  '统计 users 集合的文档数',
  '查看 users 集合前 20 条数据',
  '按城市统计用户数量',
  '帮我找出没有邮箱的用户'
]

/**
 * 移除 AI 回答中的「查询结果展示」小节（如「## 前 50 条数据」+ 表格）。
 * 完整数据已在右侧结果区展示，聊天框只保留结论性文字。
 */
function stripDataSection(text: string): string {
  if (!text) return text
  const KEYWORDS = [
    t('条数据'),
    t('查询结果'),
    t('数据预览'),
    t('结果预览'),
    t('结果展示'),
    t('数据展示'),
    t('数据列表'),
    t('明细数据'),
    t('原始数据'),
    t('查询返回'),
    t('返回数据'),
    t('数据如下'),
    t('结果如下'),
    t('查询数据'),
    t('数据汇总')
  ]
  const lines = text.split('\n')
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    const isHeading = /^#{1,6}\s+/.test(line)
    if (isHeading) {
      // 命中数据展示类标题：开始跳过，直到下一个标题
      skipping = KEYWORDS.some((k) => line.includes(k))
      if (skipping) continue
    }
    if (skipping) continue
    out.push(line)
  }
  const cleaned = out.join('\n').trim()
  // 若过滤后几乎为空，保留原文，避免误删全部内容
  return cleaned.length >= 4 ? cleaned : text
}

/**
 * 执行过程状态步骤：展示「等待模型响应 / 思考中 / 深度思考中 / 模型响应中 / SQL 执行中」等阶段。
 * 运行中自动展开并实时刷新耗时与已生成字数；点击可展开/收起详情（思考过程、SQL、结果）。
 */
function StatusStep({ step }: { step: AgentStep }) {
  // 用户确认执行的写操作默认展开，让实际执行的 SQL 直接可见
  const [open, setOpen] = useState(step.status === 'running' || step.data?.confirmed === true)
  // Redis / MongoDB 的执行详情不该标成「SQL」
  const activeType = useStore((s) => s.activeConn?.type)
  const commandLabel =
    activeType === 'redis' ? t('🔧 Redis 命令') : activeType === 'mongodb' ? t('🔧 MongoDB 操作') : '🔧 SQL'
  const status = step.status ?? 'done'
  const data = step.data || {}

  // 状态切换时：运行中自动展开，结束自动收起（用户手动展开后不再被覆盖）
  useEffect(() => {
    if (status === 'running') setOpen(true)
    else if ((step.status === 'done' || step.status === 'error') && step.data?.confirmed !== true) setOpen(false)
  }, [status, step.status])

  // 运行中每 500ms 刷新一次耗时显示
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (status !== 'running') return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [status])
  const elapsed = status === 'running' && step.time ? now - step.time : 0

  const hasDetail = Boolean(data.reasoning || data.content || data.sql || data.args || data.result)

  return (
    <div className={'ai-status phase-' + (step.phase || 'done') + ' st-' + status}>
      {hasDetail ? (
        <button className="ai-status-head" onClick={() => setOpen((v) => !v)}>
          <span className="ai-status-dot" />
          <span className="ai-status-text">{step.text}</span>
          {status === 'running' && (
            <span className="ai-status-hint">
              {data.reasoning
                ? t('已思考 {n} 字', { n: data.reasoning.length })
                : data.content
                  ? t('已响应 {n} 字', { n: data.content.length })
                  : `${(elapsed / 1000).toFixed(1)}s`}
            </span>
          )}
          <span className="ai-status-chevron">{open ? '▾' : '▸'}</span>
        </button>
      ) : (
        <div className="ai-status-head">
          <span className="ai-status-dot" />
          <span className="ai-status-text">{step.text}</span>
          {status === 'running' && (
            <span className="ai-status-hint">
              {data.reasoning
                ? t('已思考 {n} 字', { n: data.reasoning.length })
                : data.content
                  ? t('已响应 {n} 字', { n: data.content.length })
                  : `${(elapsed / 1000).toFixed(1)}s`}
            </span>
          )}
        </div>
      )}
      {open && hasDetail && (
        <div className="ai-status-detail">
          {data.reasoning ? (
            <div className="ai-status-section">
              <div className="ai-status-label">{t('💭 思考过程')}</div>
              <div className="ai-status-reasoning">{data.reasoning}</div>
            </div>
          ) : null}
          {data.content ? (
            <div className="ai-status-section">
              <div className="ai-status-label">{t('💬 响应内容')}</div>
              <div className="ai-status-content">{data.content}</div>
            </div>
          ) : null}
          {data.sql ? (
            <div className="ai-status-section">
              <div className="ai-status-label">{commandLabel}</div>
              <pre className="ai-status-sql">{data.sql}</pre>
            </div>
          ) : null}
          {data.args ? (
            <div className="ai-status-section">
              <div className="ai-status-label">{t('📥 参数')}</div>
              <div className="ai-status-args">{data.args}</div>
            </div>
          ) : null}
          {data.result ? (
            <div className="ai-status-section">
              <div className="ai-status-label">{t('✅ 结果')}</div>
              <div className="ai-status-result">{data.result}</div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

/**
 * 已完成过程的合并条目（默认收起，点击展开完整时间线）。
 * 每个任务拥有独立的一组：label 显示该任务的请求摘要，便于区分多轮对话。
 * 分组逻辑见 src/agentSteps.ts 的 groupSteps（按 user 步骤 / runId 切分）。
 */
function ProcessGroup({ steps, label }: { steps: AgentStep[]; label?: string }) {
  const [open, setOpen] = useState(false)
  const times = steps.map((s) => s.time).filter((t): t is number => typeof t === 'number')
  const durationMs = times.length >= 2 ? Math.max(...times) - Math.min(...times) : 0
  const title = shortLabel(label)
  return (
    <div className={'ai-process' + (open ? ' open' : '')}>
      <button
        className="ai-process-head"
        onClick={() => setOpen((v) => !v)}
        title={label || undefined}
      >
        <span className="ai-process-dot" />
        <span className="ai-process-text">
          {t('执行过程')}{title ? ` · ${title}` : ''}
          {t('（{n} 步{extra}）', {
            n: steps.length,
            extra: durationMs > 0 ? ` · ${(durationMs / 1000).toFixed(1)}s` : ''
          })}
        </span>
        <span className="ai-process-chevron">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="ai-process-body">
          {steps.map((s, i) => (
            <StepLine key={s.id ?? i} step={s} />
          ))}
        </div>
      )}
    </div>
  )
}

function StepLine({ step, onRunSql }: { step: AgentStep; onRunSql?: (sql: string) => void }) {
  // SQL 步骤不在聊天框展示：查询结果在右侧结果区查看，避免聊天框冗余
  if (step.type === 'sql') {
    return null
  }
  // 执行过程状态步骤（等待响应/思考/响应/SQL 执行等）
  if (step.type === 'status') {
    return <StatusStep step={step} />
  }
  // AI 错误分析步骤：文本 + 建议 SQL + “立即执行”
  if (step.type === 'sql-analysis') {
    const suggested = step.data?.sql as string || ''
    return (
      <div className="ai-step analysis">
        <span className="ai-step-tag analysis">{t('🤖 分析')}</span>
        <div className="analysis-text">
          <Markdown text={step.text} />
        </div>
        {/* 建议 SQL 已作为代码块渲染在上方分析文本中，这里只保留执行按钮 */}
        {suggested && onRunSql && (
          <button className="btn primary tiny run-sql-btn" onClick={() => onRunSql(suggested)}>
            {t('立即执行')}
          </button>
        )}
      </div>
    )
  }
  if (step.type === 'user') {
    return (
      <div className="ai-step user">
        <span className="ai-step-tag user">{t('你')}</span>
        <span>{step.text}</span>
      </div>
    )
  }
  const cls =
    step.type === 'warn' ? 'warn' : step.type === 'result' ? 'result' : step.type === 'tool' ? 'tool' : 'info'
  return (
    <div className={'ai-step ' + cls}>
      <span className="ai-step-dot" />
      <span>{step.text}</span>
    </div>
  )
}

/** 每个工作区标签的输入草稿：切换标签时保留已填写的提示词与附件 */
interface PromptDraft {
  text: string
  attachments: Attachment[]
}
const promptDrafts = new Map<string, PromptDraft>()

/** 每个连接的提示词输入历史（上一个/下一个任务）；会话内保留，不持久化 */
const promptHistory = new Map<string, string[]>()
const MAX_PROMPT_HISTORY = 100

export function AiPanel({ inputRef }: { inputRef: RefObject<HTMLTextAreaElement> }) {
  const activeTabId = useStore((s) => s.activeWorkspaceTabId)
  const [text, setText] = useState(() => promptDrafts.get(activeTabId)?.text ?? '')
  const [attachments, setAttachments] = useState<Attachment[]>(
    () => promptDrafts.get(activeTabId)?.attachments ?? []
  )
  useEffect(() => {
    promptDrafts.set(activeTabId, { text, attachments })
  }, [activeTabId, text, attachments])
  const addAttachments = (list: Attachment[]) => setAttachments((prev) => [...prev, ...list])
  const removeAttachment = (index: number) => setAttachments((prev) => prev.filter((_, i) => i !== index))
  const submitCommand = useStore((s) => s.submitCommand)
  const running = useStore((s) => s.aiRunning)
  const analyzingError = useStore((s) => s.aiAnalyzingError)
  const taskQueue = useStore((s) => s.aiTaskQueue)
  const enqueueAiTask = useStore((s) => s.enqueueAiTask)
  const cancelQueuedAiTask = useStore((s) => s.cancelQueuedAiTask)
  const editQueuedAiTask = useStore((s) => s.editQueuedAiTask)
  const insertQueuedAiTask = useStore((s) => s.insertQueuedAiTask)
  const steps = useStore((s) => s.aiSteps)
  const answer = useStore((s) => s.aiAnswer)
  const locale = useStore((s) => s.locale)
  const aiConfirmedSqls = useStore((s) => s.aiConfirmedSqls)
  const aiSuccess = useStore((s) => s.aiSuccess)
  const pending = useStore((s) => s.aiPending)
  const rerunTabId = useStore((s) => s.aiRerunTabId)
  const error = useStore((s) => s.aiError)
  const aiRequest = useStore((s) => s.aiRequest)
  const historyVersion = useStore((s) => s.historyVersion)
  const approveAi = useStore((s) => s.approveAi)
  const approveAiSelected = useStore((s) => s.approveAiSelected)
  const cancelAi = useStore((s) => s.cancelAi)
  const stopExecution = useStore((s) => s.stopExecution)
  const resetAi = useStore((s) => s.resetAi)
  const executeAnalyzedSql = useStore((s) => s.executeAnalyzedSql)
  const active = useStore((s) => s.activeConn)

  // 多模型相关
  const models = useStore((s) => s.models)
  const activeModelId = useStore((s) => s.activeModelId)
  const setActiveModel = useStore((s) => s.setActiveModel)
  const setShowModelModal = useStore((s) => s.setShowModelModal)
  const refreshFreeModels = useStore((s) => s.refreshFreeModels)
/** 默认模型图标（上游未提供官方图标时统一使用） */
const DEFAULT_MODEL_ICON = (() => {
  // 白底深灰 M：中性、在亮色与暗色背景下都清晰（暗色主题无需再靠托底）
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="116" fill="#ffffff"/>
  <text x="256" y="372" font-size="322" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="#475569" text-anchor="middle">M</text>
</svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
})()

/** 模型图标：优先上游自带 → LobeHub 官方 SVG → 官方 PNG → 默认，逐级自动回退 */
function ModelIcon({ model, name, iconUrl }: { model: string; name: string; iconUrl?: string }) {
  const candidates = useMemo(() => resolveModelIconCandidates(model, name, iconUrl), [model, name, iconUrl])
  const [idx, setIdx] = useState(0)
  useEffect(() => { setIdx(0) }, [model, name, iconUrl])
  const src = candidates[idx] || DEFAULT_MODEL_ICON
  return (
    <img
      className="dd-icon"
      src={src}
      alt=""
      loading="lazy"
      onError={() => { if (idx < candidates.length) setIdx((i) => i + 1) }}
    />
  )
}

/** 积分显示：千分位，保留 1 位小数（去掉无意义的 .0） */
  const formatNumber = (n: number) => {
    const v = Number(n)
    if (!Number.isFinite(v)) return '—'
    const text = v % 1 === 0 ? String(v) : v.toFixed(1)
    return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  }

  const refreshWorkbuddyAccount = useStore((s) => s.refreshWorkbuddyAccount)
  const credits = useStore((s) => s.credits)
  const loadCredits = useStore((s) => s.loadCredits)
  const knownGroups = useStore((s) => s.knownGroups)
  const customGroups = useStore((s) => s.modelGroups)
  const addModelGroup = useStore((s) => s.addModelGroup)
  const renameModelGroup = useStore((s) => s.renameModelGroup)
  const deleteModelGroup = useStore((s) => s.deleteModelGroup)
  const setModelGroupColor = useStore((s) => s.setModelGroupColor)
  const reorderModelGroup = useStore((s) => s.reorderModelGroup)
  const moveModelToGroup = useStore((s) => s.moveModelToGroup)
  const reorderModelsInGroup = useStore((s) => s.reorderModelsInGroup)
  const openModelModalForEdit = useStore((s) => s.openModelModalForEdit)
  const openModelModalForGroup = useStore((s) => s.openModelModalForGroup)
  const activeModel = models.find((m) => m.id === activeModelId)

  // 目录刷新状态：按「渠道:账号」记录正在刷新的目录，避免重复点击
  const [refreshing, setRefreshing] = useState('')
  /** 多条写操作逐条确认：toolCallId → 是否执行（undefined 未决定） */
  const [writeDecisions, setWriteDecisions] = useState<Record<string, boolean>>({})
  /** 多表批量操作：勾选的表 + 生成的 SQL */
  const [tableChecked, setTableChecked] = useState<Record<string, boolean>>({})
  const [generatedSqls, setGeneratedSqls] = useState<string[]>([])
  const [genSqlErr, setGenSqlErr] = useState('')
  const approveTableBatch = useStore((s) => s.approveTableBatch)
  /** 新 pending 出现时重置批量勾选状态 */
  useEffect(() => {
    setTableChecked({})
    setGeneratedSqls([])
    setGenSqlErr('')
  }, [pending?.toolCallId])
  const [refreshErr, setRefreshErr] = useState('')
  // 模型拖放：dragging 的模型 id + 当前拖拽悬停的组（null=未分组）+ 组内插入位置（目标模型 id / 末尾哨兵 __end__）
  const [dragModelId, setDragModelId] = useState<string | null>(null)
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<{ groupId: string | null; modelId: string | null } | null>(null)
  // 模型组拖动排序：dragging 的组 id + 当前拖拽悬停的目标组 id（null=末尾）
  const [dragGroupId, setDragGroupId] = useState<string | null>(null)
  const [groupDropTarget, setGroupDropTarget] = useState<string | null>(null)
  // 组内联重命名：正在编辑的组 id
  const [renameGroupId, setRenameGroupId] = useState<string | null>(null)
  const [renameGroupValue, setRenameGroupValue] = useState('')
  // 新建组输入框
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [delGroupId, setDelGroupId] = useState<string | null>(null)
  const [colorGroupId, setColorGroupId] = useState<string | null>(null)
  const GROUP_COLORS = ['#3b82f6', '#22c1a5', '#f59e0b', '#a855f7', '#ec4899', '#ef4444']

  // —— 模型下拉分组：自定义组（groupId）优先，内置渠道组只读；展开状态持久化 ——
  const GROUPS_KEY = 'cylinx:model-groups-expanded'
  const groupIdOf = (m: any): string | null => {
    if (m.groupId) return m.groupId
    // 兼容旧 group 字符串（自定义组首屏未迁移时）
    if (m.group && m.group !== FREE_MODEL_GROUP && !m.group.startsWith(WORKBUDDY_GROUP)) {
      const g = customGroups.find((x) => x.name === m.group)
      return g ? g.id : null
    }
    return null
  }
  const sourceGroupOf = (id: string): string | null => {
    const m = models.find((x) => x.id === id)
    return m ? groupIdOf(m) : null
  }
  const isBuiltinModel = (m: any) =>
    !!(m.channelKey && (m.channelKey === 'free' || m.channelKey.startsWith('wb:')))
  const groupNameOf = (m: any) =>
    m.group ||
    (m.baseURL === FREE_MODEL_BASE_URL
      ? FREE_MODEL_GROUP
      : isWorkbuddyBaseUrl(m.baseURL)
        ? WORKBUDDY_GROUP
        : '')
  const modelGroups = useMemo(() => {
    const groups: Array<{ name: string; items: any[]; refresh?: 'free' | 'workbuddy'; accountId?: string }> = []
    const custom: any[] = []
    for (const m of models) {
      if (isBuiltinModel(m)) {
        const name = m.group || groupNameOf(m)
        let bucket = groups.find((x) => x.name === name)
        if (!bucket) {
          bucket = {
            name,
            items: [],
            refresh: name === FREE_MODEL_GROUP ? 'free' : /^WorkBuddy/.test(name) ? 'workbuddy' : undefined
          }
          groups.push(bucket)
        }
        bucket.items.push(m)
        continue
      }
      const gid = groupIdOf(m)
      if (gid) {
        const g = customGroups.find((x) => x.id === gid)
        if (g) {
          let bucket = groups.find((x) => x.name === g.name)
          if (!bucket) { bucket = { name: g.name, items: [] }; groups.push(bucket) }
          bucket.items.push(m)
          continue
        }
      }
      // 自定义模型但不在任何组 → 未分组
      custom.push(m)
    }
    return { groups, custom }
  }, [models, customGroups])

  // 目录 = 有模型的分组 ∪ 已知渠道目录（保证空目录也显示，且可单独刷新）
  const visibleGroups = useMemo(() => {
    const buckets = modelGroups.groups.map((g) => ({ ...g }))
    for (const kg of knownGroups) {
      const hit = buckets.find((b) => b.name === kg.name)
      if (hit) {
        hit.refresh = kg.kind
        if (kg.accountId) hit.accountId = kg.accountId
      } else {
        buckets.push({ name: kg.name, items: [], refresh: kg.kind, accountId: kg.accountId })
      }
    }
    // WorkBuddy 目录只在「账号凭据仍有效」时出现：过期账号的模型不显示在列表里
    return buckets.filter((b) => {
      if (!b.name.startsWith('WorkBuddy')) return true
      return knownGroups.some((kg) => kg.kind === 'workbuddy' && kg.name === b.name)
    })
  }, [modelGroups.groups, knownGroups])

  const [expandedGroups, setExpandedGroups] = useState<string[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]')
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
    } catch {
      return []
    }
  })
  const firstGroupName = t('自定义模型')
  useEffect(() => {
    if (!firstGroupName) return
    setExpandedGroups((prev) => {
      const known = prev.filter((n) => n === '自定义模型' || customGroups.some((g) => g.id === n) || visibleGroups.some((g) => g.name === n))
      if (!known.includes(firstGroupName)) known.unshift(firstGroupName)
      return known
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstGroupName])
  const toggleGroup = (name: string) => {
    setExpandedGroups((prev) => {
      const next = prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
      try { localStorage.setItem(GROUPS_KEY, JSON.stringify(next)) } catch { /* 存储不可用时仅本次生效 */ }
      return next
    })
  }

  // 只刷新指定目录：免费目录 or 某个 WorkBuddy 账号目录，不影响其它目录
  const refreshChannel = async (kind: 'free' | 'workbuddy', accountId?: string) => {
    if (refreshing) return
    setRefreshErr('')
    setRefreshing(kind + ':' + (accountId || '-'))
    try {
      if (kind === 'free') await refreshFreeModels()
      else if (accountId) await refreshWorkbuddyAccount(accountId)
    } catch (e: any) {
      setRefreshErr(e?.message || String(e))
      setTimeout(() => setRefreshErr(''), 4000)
    } finally {
      setRefreshing('')
    }
  }

  const renderModelItem = (m: any, opts: { edit?: boolean; draggable?: boolean; groupId?: string | null; reorderable?: boolean } = {}) => (
    <div
      key={m.id}
      className={
        'dd-item' +
        (m.id === activeModelId ? ' active' : '') +
        (dragModelId === m.id ? ' dragging' : '') +
        (dropTarget?.groupId === (opts.groupId ?? null) && dropTarget?.modelId === m.id ? ' drop-before' : '')
      }
      draggable={!!opts.draggable}
      onDragStart={(e) => {
        if (!opts.draggable) return
        setDragModelId(m.id)
        e.dataTransfer.setData('text/plain', m.id)
        e.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={(e) => {
        if (!dragModelId || !opts.reorderable || dragModelId === m.id) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        setDragOverGroup(opts.groupId ?? null)
        setDropTarget({ groupId: opts.groupId ?? null, modelId: m.id })
      }}
      onDrop={(e) => {
        if (!opts.reorderable) return
        e.preventDefault()
        e.stopPropagation()
        const id = e.dataTransfer.getData('text/plain') || dragModelId
        const groupId = opts.groupId ?? null
        setDragOverGroup(null)
        setDropTarget(null)
        setDragModelId(null)
        if (!id || id === m.id) return
        // 同组内调整顺序；跨组则走移入组的逻辑
        if (sourceGroupOf(id) === groupId) reorderModelsInGroup(id, m.id, groupId)
        else moveModelToGroup(id, groupId)
      }}
      onDragEnd={() => { setDragModelId(null); setDropTarget(null) }}
      onClick={() => {
        setActiveModel(m.id)
        setModelOpen(false)
      }}
    >
      <span className="dd-label">
        <ModelIcon model={m.model} name={m.name} iconUrl={m.iconUrl} />
        <span className="dd-name">{m.name}</span>
        {Array.isArray(m.badges) && m.badges.map((b: any, i: number) => (
          <span
            key={i}
            className="model-badge"
            data-tip={b.hint || b.label}
            style={b.color ? { color: b.color, background: b.color + '1f', borderColor: b.color + '66' } : undefined}
          >
            {b.label}
          </span>
        ))}
        {m.id === activeModelId && <span className="dd-active-dot"> ●</span>}
      </span>
      {opts.edit && (
        <button
          className="dd-edit"
          title={t('编辑该模型')}
          onClick={(e) => {
            e.stopPropagation()
            openModelModalForEdit(m.id)
            setModelOpen(false)
          }}
        >
          ✎
        </button>
      )}
    </div>
  )
  // 输入框高度：可拖动分隔条调整，持久化到 localStorage
  const INPUT_KEY = 'cylinx:ai-input-height'
  // 默认约 5 行文字：CodeMirror 行高 20px × 5 + 上下内边距 18px ≈ 118px，
  // 再加底部按钮行（约 30px + 间距 8px），输入区默认 156px
  const DEFAULT_INPUT_H = 156
  // 最小高度需容得下：编辑器(~46) + 工具行(~30) + 底部栏(~34) + 间距/内边距(~32)
  // 抬高到 140 后，历史持久化的过小值会自动回退默认，避免底部「运行/模型」栏被挤出裁切
  const MIN_INPUT_H = 140
  const MAX_INPUT_H = 420
  const [inputH, setInputH] = useState(() => {
    try {
      const v = Number(localStorage.getItem(INPUT_KEY))
      return v >= MIN_INPUT_H && v <= MAX_INPUT_H ? v : DEFAULT_INPUT_H
    } catch {
      return DEFAULT_INPUT_H
    }
  })
  const commitInputH = (h: number) => {
    setInputH(h)
    try {
      localStorage.setItem(INPUT_KEY, String(h))
    } catch {
      /* 忽略写入失败 */
    }
  }

  const [modelOpen, setModelOpen] = useState(false)
  const modelWrapRef = useRef<HTMLDivElement>(null)
  // 点击下拉外部时收起
  useEffect(() => {
    if (!modelOpen) return
    const onDown = (e: MouseEvent) => {
      if (modelWrapRef.current && !modelWrapRef.current.contains(e.target as Node)) {
        setModelOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [modelOpen])

  // 下拉展开时自动拉取各 WorkBuddy 账号的积分余量（无需悬停；失败可点击重试）
  useEffect(() => {
    if (!modelOpen) return
    for (const g of visibleGroups) {
      if (g.refresh === 'workbuddy' && g.accountId) void loadCredits(g.accountId)
    }
  }, [modelOpen, visibleGroups, loadCredits])

  const chatScrollLocked = useStore((s) => s.chatScrollLocked)
  /** 查询前的滚动快照：结束后精确恢复（贴底则保持贴底） */
  const savedScrollRef = useRef<{ top: number; stickBottom: boolean } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    // 仅在用户已停留在底部附近时自动跟随，避免展开历史步骤时被强行拉到底部
    if (chatScrollLocked) return // 查询期间不滚动，结束后由快照恢复
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
    if (nearBottom) el.scrollTo({ top: el.scrollHeight })
  }, [steps, answer, pending, chatScrollLocked])

  // 查询开始：记录当前滚动位置（是否贴底）
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !chatScrollLocked) return
    savedScrollRef.current = {
      top: el.scrollTop,
      stickBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 120
    }
  }, [chatScrollLocked])

  // 查询结束：恢复到查询前的位置（贴底的保持贴底，其余精确回到原 scrollTop）
  useEffect(() => {
    if (chatScrollLocked) return
    const el = scrollRef.current
    const saved = savedScrollRef.current
    if (!el || !saved) return
    savedScrollRef.current = null
    const raf = requestAnimationFrame(() => {
      if (saved.stickBottom) el.scrollTo({ top: el.scrollHeight })
      else {
        const max = Math.max(0, el.scrollHeight - el.clientHeight)
        el.scrollTo({ top: Math.min(saved.top, max) })
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [chatScrollLocked])


  // 重连恢复历史时一次性灌入全部对话，上面的「底部跟随」守卫不会触发；
  // 这里监听历史版本，强制滚动到最新一条（等 DOM 渲染完成后再滚）。
  useEffect(() => {
    if (!historyVersion) return
    const el = scrollRef.current
    if (!el) return
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => el.scrollTo({ top: el.scrollHeight }))
    })
    return () => cancelAnimationFrame(raf)
  }, [historyVersion])

  const submit = () => {
    const t = text.trim()
    if (!t && attachments.length === 0) return
    // 任务执行中/错误分析中：新输入进入待执行队列，当前任务结束后自动依次执行
    if (running || analyzingError) {
      enqueueAiTask(t, attachments)
      setText('')
      setAttachments([])
      return
    }
    pushPromptHistory(t)
    submitCommand(t, attachments)
    setText('')
    setAttachments([])
  }

  // —— 提示词输入历史：↑ 上一个任务，↓ 下一个任务 ——
  const historyIndexRef = useRef(-1)
  const historyDraftRef = useRef('')
  /** 每次历史导航 +1：通知输入框把光标移到文字末尾 */
  const [historyEpoch, setHistoryEpoch] = useState(0)

  useEffect(() => {
    historyIndexRef.current = -1
    historyDraftRef.current = ''
  }, [active?.id])

  const pushPromptHistory = (value: string) => {
    const key = active?.id ?? ''
    if (!key) return
    const t = value.trim()
    if (!t) return
    const list = promptHistory.get(key) ?? []
    if (list[list.length - 1] !== t) {
      list.push(t)
      if (list.length > MAX_PROMPT_HISTORY) list.shift()
      promptHistory.set(key, list)
    }
    historyIndexRef.current = -1
    historyDraftRef.current = ''
  }

  const showPromptHistory = (dir: 1 | -1) => {
    const key = active?.id ?? ''
    const list = promptHistory.get(key) ?? []
    if (!list.length) return
    if (dir === 1) {
      // ↑：先保存当前草稿，再回到最近一条；继续按继续向前
      if (historyIndexRef.current === -1) {
        historyDraftRef.current = text
        historyIndexRef.current = list.length - 1
      } else {
        historyIndexRef.current = Math.max(0, historyIndexRef.current - 1)
      }
      setText(list[historyIndexRef.current])
      setHistoryEpoch((n) => n + 1)
    } else {
      // ↓：向更新的记录移动；越过最新一条则恢复进入历史前的草稿
      if (historyIndexRef.current === -1) return
      historyIndexRef.current += 1
      if (historyIndexRef.current >= list.length) {
        historyIndexRef.current = -1
        setText(historyDraftRef.current)
        historyDraftRef.current = ''
      } else {
        setText(list[historyIndexRef.current])
      }
      setHistoryEpoch((n) => n + 1)
    }
  }

  const runSql = (sql: string) => {
    if (running || !sql.trim()) return
    submitCommand(sql)
  }

  /** 当前连接是否为 SQL 类数据库（用于区分「SQL 执行」与命令型数据库的任务提示） */
  const sqlMode = active ? DB_TYPE_INFO[active.type || 'mysql'].sql : true

  /** 重新执行：优先复用触发当前结果的原始请求；没有可复用请求时不执行 */
  const rerun = () => {
    if (running || !aiRequest?.trim()) return
    submitCommand(aiRequest)
  }

  // 模型未返回文字时 answer 是「任务完成」哨兵，不套用 AI 回答气泡，也不提供复制
  const displayAnswer = isDoneOnly(answer, locale) ? '' : stripDataSection(answer)


  return (
    <div className="aipanel">
      <div className="aipanel-head">
        <span className="aipanel-title">{t('✨ AI 助手')}</span>
        <div className="aipanel-head-right">
          <span className="muted small">{active ? active.database || active.host : t('未连接')}</span>
          {active && !running && steps.length > 0 ? (
            <button
              className="btn ghost tiny"
              onClick={resetAi}
              title={t('清空当前连接的多轮对话上下文')}
            >
              {t('清空对话')}
            </button>
          ) : null}
        </div>
      </div>

      <div className="aipanel-body" ref={scrollRef}>
        {steps.length === 0 && !answer && !error && (
          <div className="ai-intro">
            {sqlMode
              ? t('在下方编辑器写 SQL 直接执行；或在此描述数据库任务，由 AI 帮你完成。SQL 报错时会给出 AI 分析与一键执行。')
              : active?.type === 'redis'
                ? t('在下方编辑器输入 Redis 命令或自然语言，由 AI 帮你执行与分析；也可以让 AI 帮你梳理键空间与数据分布。')
                : t('在下方编辑器输入查询 JSON 或自然语言，由 AI 帮你执行与分析；也可以让 AI 帮你梳理集合结构与数据分布。')}
            <div className="ai-examples">
              {(sqlMode
                ? EXAMPLES_SQL
                : active?.type === 'redis' ? EXAMPLES_REDIS : EXAMPLES_MONGO).map((raw) => {
                const label = t(raw)
                return (
                  <button key={raw} className="chip" onClick={() => setText(label)}>
                    {label}
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {groupSteps(steps).map((g, i, all) => {
          if (g.kind === 'step') return <StepLine key={g.key} step={g.step} onRunSql={runSql} />
          // 只有最后一组且仍在运行才逐步展示实时进度；每个已完成的任务各自收成一行
          const active =
            running && i === all.length - 1 && g.steps[g.steps.length - 1]?.status === 'running'
          if (active) {
            return g.steps.map((s, j) => <StepLine key={`${g.key}-${j}`} step={s} />)
          }
          return <ProcessGroup key={g.key} steps={g.steps} label={g.label} />
        })}

        {pending && (
          <div className="ai-pending">
            <div className="ai-pending-title">
              ⚠ {pending.tableAction
                ? t('AI 提议批量操作，请勾选要操作的表')
                : rerunTabId
                  ? t('AI 已给出修正 SQL，确认后写回当前结果标签')
                  : t('AI 提议执行写操作，请逐条确认')}
            </div>
            <div className="ai-pending-desc">{pending.explanation}</div>
            {pending.tableAction ? (() => {
              const { operation, tables } = pending.tableAction
              const checked = tables.filter((t) => tableChecked[t])
              const toggle = (t: string) => {
                setGeneratedSqls([]) // 勾选变化后需重新生成
                setTableChecked((c) => ({ ...c, [t]: !c[t] }))
              }
              const generate = async () => {
                if (checked.length === 0) return
                setGenSqlErr('')
                try {
                  const r = await api.ai.generateTableSql(operation, checked, active?.type)
                  if (!r.ok) throw new Error(r.error || t('生成失败'))
                  setGeneratedSqls(r.data?.sqls ?? [])
                } catch (e: any) {
                  setGenSqlErr(e?.message ?? String(e))
                }
              }
              return (
                <>
                  <div className="ai-batch-head">
                    <span>{t('操作类型：')}<b>{TABLE_BATCH_LABEL[operation]}</b> · 共 {tables.length} 张表，已选 {checked.length} 张</span>
                    <span className="ai-batch-select-actions">
                      {!running && checked.length < tables.length ? (
                        <button
                          className="btn ghost tiny"
                          onClick={() => {
                            setGeneratedSqls([])
                            setTableChecked(Object.fromEntries(tables.map((t) => [t, true])))
                          }}
                        >{t('全选')}</button>
                      ) : null}
                      {!running && checked.length > 0 ? (
                        <button
                          className="btn ghost tiny"
                          onClick={() => {
                            setGeneratedSqls([])
                            setTableChecked({})
                          }}
                        >{t('全不选')}</button>
                      ) : null}
                    </span>
                  </div>
                  <div className="ai-batch-tables">
                    {tables.map((t) => (
                      <label key={t} className={'ai-batch-table' + (tableChecked[t] ? ' checked' : '')}>
                        <input
                          type="checkbox"
                          checked={!!tableChecked[t]}
                          onChange={() => toggle(t)}
                        />
                        <span>{t}</span>
                      </label>
                    ))}
                  </div>
                  <div className="ai-pending-actions">
                    {!running && checked.length > 0 ? (
                      <button className="btn ghost small" onClick={() => void generate()}>
                        {t('生成 SQL（{n}）', { n: checked.length })}
                      </button>
                    ) : null}
                    <button className="btn ghost" onClick={() => { setTableChecked({}); setGeneratedSqls([]); cancelAi() }}>{t('全部取消')}</button>
                  </div>
                  {genSqlErr && <div className="ai-batch-error">⚠ {genSqlErr}</div>}
                  {generatedSqls.length > 0 && (
                    <div className="ai-batch-sql">
                      <div className="ai-batch-sql-title">{t('即将执行以下 SQL（每条一行，共 {n} 条）：', { n: generatedSqls.length })}</div>
                      <pre className="ai-pending-sql">{generatedSqls.join('\n')}</pre>
                      <div className="ai-pending-actions">
                        <button
                          className="btn danger"
                          onClick={() => void approveTableBatch(operation, checked)}
                        >{t('确认执行全部 {n} 条', { n: generatedSqls.length })}</button>
                        <button className="btn ghost" onClick={() => setGeneratedSqls([])}>{t('重新选择')}</button>
                      </div>
                    </div>
                  )}
                </>
              )
            })() : (() => {
              // 倒序展示：最新执行的 SQL 排在最前（sql1 = 最新）
              const items = pending.actions && pending.actions.length
                ? [...pending.actions].reverse()
                : [{ sql: pending.sql, explanation: pending.explanation, toolCallId: pending.toolCallId }]
              if (items.length === 1) {
                return (
                  <>
                    <pre className="ai-pending-sql">{items[0].sql}</pre>
                    <div className="ai-pending-actions">
                      <button className="btn danger" onClick={approveAi}>{t('确认执行')}</button>
                      <button className="btn ghost" onClick={cancelAi}>{t('取消')}</button>
                    </div>
                  </>
                )
              }
              const decided = items.filter((a) => a.toolCallId in writeDecisions).length
              const runIds = items.filter((a) => writeDecisions[a.toolCallId]).map((a) => a.toolCallId)
              return (
                <>
                  <div className="ai-pending-hint">{t('共 {total} 条，已选择执行 {selected} 条；未做选择的视为跳过', { total: items.length, selected: runIds.length })}</div>
                  {items.map((a, i) => (
                    <div key={a.toolCallId} className="ai-pending-item">
                      <div className="ai-pending-item-head">sql{i + 1}</div>
                      <pre className="ai-pending-sql">{a.sql}</pre>
                      <div className="ai-pending-actions">
                        <button
                          className={'btn ' + (writeDecisions[a.toolCallId] === true ? 'danger' : 'ghost')}
                          onClick={() => setWriteDecisions((d) => ({ ...d, [a.toolCallId]: true }))}
                        >{writeDecisions[a.toolCallId] === true ? t('✓ 已选执行') : t('确认执行')}</button>
                        <button
                          className={'btn ' + (writeDecisions[a.toolCallId] === false ? 'ghost' : 'ghost')}
                          onClick={() => setWriteDecisions((d) => ({ ...d, [a.toolCallId]: false }))}
                        >{writeDecisions[a.toolCallId] === false ? t('✕ 已取消') : t('取消')}</button>
                      </div>
                    </div>
                  ))}
                  <div className="ai-pending-actions">
                    {!running && runIds.length > 0 ? (
                      <button
                        className="btn danger"
                        title={t('执行所有已勾选的语句，未勾选的自动跳过')}
                        onClick={() => void approveAiSelected(runIds)}
                      >{t('执行已确认的 {n} 条', { n: runIds.length })}</button>
                    ) : null}
                    <button className="btn ghost" onClick={() => { setWriteDecisions({}); cancelAi() }}>{t('全部取消')}</button>
                  </div>
                </>
              )
            })()}
          </div>
        )}

        {/* 任务结束（成功 / 失败）后展示结果与工具条：复制、重新执行、用量与时间 */}
        {(answer || error || aiSuccess) && !pending && !running && (
          <div className="ai-result">
            {displayAnswer && (
              <div className="ai-answer">
                <span className="ai-answer-icon">💡</span>
                <Markdown text={displayAnswer} />
              </div>
            )}
            {error && <div className="ai-step warn">⚠ {error}</div>}
            {/* 任务成功统一给出明确状态，避免模型空回复时出现「（未返回内容）」之类的占位 */}
            {aiSuccess && <div className="ai-done">{t('✓ 任务完成')}</div>}
            {aiConfirmedSqls.length > 0 && (
              <div className="ai-confirmed-sqls">
                <div className="ai-confirmed-sqls-title">{t('用户确认执行的 SQL（{n}）', { n: aiConfirmedSqls.length })}</div>
                {aiConfirmedSqls.map((sql, i) => (
                  <pre key={i} className="ai-confirmed-sqls-item">{sql}</pre>
                ))}
              </div>
            )}
            <ResultToolbar text={displayAnswer} onRerun={rerun} />
          </div>
        )}
      </div>

      {/* 待执行任务队列：任务执行期间新提交的输入在此等待，可取消/编辑/插入对话 */}
      <TaskQueue
        tasks={taskQueue}
        onCancel={cancelQueuedAiTask}
        onEdit={editQueuedAiTask}
        onInsert={insertQueuedAiTask}
      />

      {/* 上下边界：向上拖动扩大输入区，向下拖动缩小 */}
      <Splitter
        axis="y"
        size={inputH}
        min={MIN_INPUT_H}
        max={MAX_INPUT_H}
        onResize={setInputH}
        onCommit={commitInputH}
        thickness={6}
        growOn="backward"
      />

      <div className="aipanel-input" style={{ height: inputH, flexShrink: 0 }}>
        <div className="aipanel-cmd">
            {/* 统一提示词输入框：可输入 SQL 或自然语言，带关键字/表名/字段名补全 */}
            <PromptInput
              value={text}
              onChange={setText}
              disabled={!active || running}
              placeholder={
                active
                  ? sqlMode
                    ? t('输入 SQL 或拖入文件，Enter 发送 / Shift+Enter 换行 / ↑↓ 历史 / 📎 上传附件')
                    : t('输入命令或拖入文件，Enter 发送 / Shift+Enter 换行 / ↑↓ 历史 / 📎 上传附件')
                  : t('请先连接数据库')
              }
              onSubmit={submit}
              onHistoryPrev={() => showPromptHistory(1)}
              onHistoryNext={() => showPromptHistory(-1)}
              historyEpoch={historyEpoch}
              attachments={attachments}
              onAddAttachments={addAttachments}
              onRemoveAttachment={removeAttachment}
            />
        </div>
        <div className="aipanel-input-foot">
          <div className="aipanel-foot-left">
          <div className="model-select-wrap" ref={modelWrapRef}>              <button
                className="model-select model-trigger"
                title={t('选择执行任务使用的大模型')}
                onClick={() => setModelOpen((v) => !v)}
              >
                {activeModel ? activeModel.name : t('选择模型')}
                <span className="caret">▾</span>
              </button>
              {modelOpen && (
                <div className="model-dropdown">
                  {models.length === 0 && <div className="muted small dd-empty">{t('未配置模型')}</div>}
                  {refreshErr && <div className="dd-refresh-err">{refreshErr}</div>}

                  {/* 未分组的自定义模型（可接收拖入） */}
                  <div
                    className={'group-dropzone' + (dragOverGroup === '__ungrouped__' ? ' drag-over' : '')}
                    onDragOver={(e) => {
                      if (!dragModelId) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = 'move'
                      setDragOverGroup('__ungrouped__')
                    }}
                    onDragLeave={() => setDragOverGroup((v) => (v === '__ungrouped__' ? null : v))}
                    onDrop={(e) => {
                      e.preventDefault()
                      setDragOverGroup(null)
                      setDropTarget(null)
                      const id = e.dataTransfer.getData('text/plain') || dragModelId
                      if (id) moveModelToGroup(id, null)
                      setDragModelId(null)
                    }}
                  >
                    <div
                      className={'dd-group-title' + (expandedGroups.includes(t('自定义模型')) ? '' : ' collapsed')}
                      role="button" tabIndex={0} title={t('展开 / 收起')}
                      onClick={() => toggleGroup(t('自定义模型'))}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(t('自定义模型')) } }}
                    >
                      <span className="dd-caret">{expandedGroups.includes(t('自定义模型')) ? '▾' : '▸'}</span>
                      <span>{t('自定义模型（未分组）')}</span>
                    </div>
                    {expandedGroups.includes(t('自定义模型')) && (
                      <>
                        {modelGroups.custom.length === 0 && (
                          <div className="dd-empty-group">{t('暂无模型')}</div>
                        )}
                        {modelGroups.custom.map((m) => renderModelItem(m, { edit: true, draggable: true, groupId: null, reorderable: true }))}
                        <div
                          className={'dd-drop-end' + (dropTarget?.groupId === null && dropTarget?.modelId === '__end__' ? ' drop-before' : '')}
                          onDragOver={(e) => {
                            if (!dragModelId) return
                            e.preventDefault()
                            e.stopPropagation()
                            e.dataTransfer.dropEffect = 'move'
                            setDragOverGroup('__ungrouped__')
                            setDropTarget({ groupId: null, modelId: '__end__' })
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            const id = e.dataTransfer.getData('text/plain') || dragModelId
                            setDragOverGroup(null)
                            setDropTarget(null)
                            setDragModelId(null)
                            if (!id) return
                            if (sourceGroupOf(id) === null) reorderModelsInGroup(id, null, null)
                            else moveModelToGroup(id, null)
                          }}
                          title={t('拖到此处排到末尾')}
                        />
                        <div className="dd-foot-actions">
                          <div
                            className="dd-item dd-config"
                            onClick={() => {
                              setShowModelModal(true)
                              setModelOpen(false)
                            }}
                          >
                            {t('配置模型')}
                          </div>
                          {newGroupOpen ? (
                            <div className="dd-item dd-config dd-newgrp-form">
                              <input
                                autoFocus
                                placeholder={t('输入组名，回车确定')}
                                value={newGroupName}
                                onChange={(e) => setNewGroupName(e.target.value)}
                                onKeyDown={(e) => {
                                  e.stopPropagation()
                                  if (e.key === 'Enter') {
                                    addModelGroup(newGroupName)
                                    setNewGroupName('')
                                    setNewGroupOpen(false)
                                  } else if (e.key === 'Escape') {
                                    setNewGroupOpen(false)
                                    setNewGroupName('')
                                  }
                                }}
                                onBlur={() => { setNewGroupOpen(false); setNewGroupName('') }}
                              />
                            </div>
                          ) : (
                            <div className="dd-item dd-config" onClick={() => setNewGroupOpen(true)}>
                              {t('新建组')}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  {/* 自定义组：增删改名、排序、改色、拖入模型 */}
                  {[...customGroups].sort((a, b) => a.order - b.order).map((g) => {
                    const bucket = modelGroups.groups.find((x) => x.name === g.name)
                    const items = bucket?.items || []
                    const open = expandedGroups.includes(g.id)
                    return (
                      <div key={g.id} className={'group-dropzone' +
                          (dragOverGroup === g.id ? ' drag-over' : '') +
                          (dragGroupId === g.id ? ' group-dragging' : '') +
                          (groupDropTarget === g.id ? ' group-drop-before' : '')}
                        onDragOver={(e) => {
                          if (!dragGroupId || dragGroupId === g.id) return
                          e.preventDefault()
                          e.stopPropagation()
                          e.dataTransfer.dropEffect = 'move'
                          setGroupDropTarget(g.id)
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node)) setGroupDropTarget((v) => (v === g.id ? null : v))
                        }}
                        onDrop={(e) => {
                          if (!dragGroupId || dragGroupId === g.id) return
                          e.preventDefault()
                          e.stopPropagation()
                          const id = e.dataTransfer.getData('text/plain') || dragGroupId
                          setGroupDropTarget(null)
                          setDragGroupId(null)
                          if (id) reorderModelGroup(id, g.id)
                        }}
                      >
                        <div className="dd-separator" />
                        <div
                          className={'dd-group-title' + (open ? '' : ' collapsed')}
                          role="button" tabIndex={0} title={t('展开 / 收起，拖动可排序')}
                          draggable={!renameGroupId || renameGroupId !== g.id}
                          onDragStart={(e) => {
                            setDragGroupId(g.id)
                            e.dataTransfer.setData('text/plain', g.id)
                            e.dataTransfer.effectAllowed = 'move'
                          }}
                          onDragEnd={() => { setDragGroupId(null); setGroupDropTarget(null) }}
                          onClick={() => toggleGroup(g.id)}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(g.id) } }}
                        >
                          <span className="dd-caret">{open ? '▾' : '▸'}</span>
                          {g.color ? <span className="grp-color-dot" style={{ background: g.color }} /> : null}
                          {renameGroupId === g.id ? (
                            <input
                              className="dd-group-rename"
                              autoFocus
                              value={renameGroupValue}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setRenameGroupValue(e.target.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation()
                                if (e.key === 'Enter') { renameModelGroup(g.id, renameGroupValue); setRenameGroupId(null) }
                                else if (e.key === 'Escape') setRenameGroupId(null)
                              }}
                              onBlur={() => setRenameGroupId(null)}
                            />
                          ) : (
                            <span className="grp-name">{g.name}</span>
                          )}
                          {delGroupId === g.id ? (
                            <span className="grp-confirm" onClick={(e) => e.stopPropagation()}>
                              {t('删除？')}
                              <button className="yes" onClick={(e) => { e.stopPropagation(); deleteModelGroup(g.id); setDelGroupId(null) }}>{t('删除')}</button>
                              <button onClick={(e) => { e.stopPropagation(); setDelGroupId(null) }}>{t('取消')}</button>
                            </span>
                          ) : (
                            <span className="grp-ops" onClick={(e) => e.stopPropagation()}>
                              <button title={t('在此组添加模型')} onClick={(e) => { e.stopPropagation(); openModelModalForGroup(g.id); setModelOpen(false) }}>＋</button>
                              <button title={t('重命名')} onClick={(e) => { e.stopPropagation(); setRenameGroupId(g.id); setRenameGroupValue(g.name) }}>✎</button>
                              <button title={t('标识色')} onClick={(e) => { e.stopPropagation(); setColorGroupId(colorGroupId === g.id ? null : g.id) }}>●</button>
                              <button className="danger" title={t('删除组')} onClick={(e) => { e.stopPropagation(); setDelGroupId(g.id) }}>🗑</button>
                            </span>
                          )}
                          {colorGroupId === g.id && (
                            <span className="grp-color-pop" onClick={(e) => e.stopPropagation()}>
                              {GROUP_COLORS.map((c) => (
                                <button key={c} style={{ background: c }} title={c} onClick={() => { setModelGroupColor(g.id, c); setColorGroupId(null) }} />
                              ))}
                              <button className="none" title={t('无色')} onClick={() => { setModelGroupColor(g.id, undefined); setColorGroupId(null) }}>×</button>
                            </span>
                          )}
                        </div>
                        <div
                          onDragOver={(e) => {
                            if (!dragModelId) return
                            e.preventDefault()
                            e.stopPropagation()
                            e.dataTransfer.dropEffect = 'move'
                            setDragOverGroup(g.id)
                          }}
                          onDragLeave={() => setDragOverGroup((v) => (v === g.id ? null : v))}
                          onDrop={(e) => {
                            e.preventDefault()
                            e.stopPropagation()
                            setDragOverGroup(null)
                            setDropTarget(null)
                            const id = e.dataTransfer.getData('text/plain') || dragModelId
                            if (id) moveModelToGroup(id, g.id)
                            setDragModelId(null)
                          }}
                        >
                          {open && items.length === 0 && (
                            <div className="dd-empty-group">{t('暂无模型（可拖入）')}</div>
                          )}
                          {open && items.map((m) => renderModelItem(m, { edit: true, draggable: true, groupId: g.id, reorderable: true }))}
                          {open && (
                            <div
                              className={'dd-drop-end' + (dropTarget?.groupId === g.id && dropTarget?.modelId === '__end__' ? ' drop-before' : '') + (groupDropTarget === '__end__' ? ' group-drop-before' : '')}
                              onDragOver={(e) => {
                                if (dragGroupId) {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  e.dataTransfer.dropEffect = 'move'
                                  setGroupDropTarget('__end__')
                                  return
                                }
                                if (!dragModelId) return
                                e.preventDefault()
                                e.stopPropagation()
                                e.dataTransfer.dropEffect = 'move'
                                setDragOverGroup(g.id)
                                setDropTarget({ groupId: g.id, modelId: '__end__' })
                              }}
                              onDrop={(e) => {
                                if (dragGroupId) {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  const id = e.dataTransfer.getData('text/plain') || dragGroupId
                                  setGroupDropTarget(null)
                                  setDragGroupId(null)
                                  if (id) reorderModelGroup(id, null)
                                  return
                                }
                                e.preventDefault()
                                e.stopPropagation()
                                const id = e.dataTransfer.getData('text/plain') || dragModelId
                                setDragOverGroup(null)
                                setDropTarget(null)
                                setDragModelId(null)
                                if (!id) return
                                if (sourceGroupOf(id) === g.id) reorderModelsInGroup(id, null, g.id)
                                else moveModelToGroup(id, g.id)
                              }}
                              title={t('拖到此处排到末尾')}
                            />
                          )}
                        </div>
                      </div>
                    )
                  })}

                  {/* 内置渠道组：只读，不可拖入 */}
                  {visibleGroups
                    .filter((b) => b.refresh || b.name === FREE_MODEL_GROUP || b.name.startsWith(WORKBUDDY_GROUP))
                    .map((bucket) => {
                      const open = expandedGroups.includes(bucket.name)
                      return (
                        <div key={bucket.name}>
                          <div className="dd-separator" />
                          <div
                            className={'dd-group-title' + (open ? '' : ' collapsed')}
                            role="button" tabIndex={0} title={t('展开 / 收起')}
                            onClick={() => toggleGroup(bucket.name)}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(bucket.name) } }}
                          >
                            <span className="dd-caret">{open ? '▾' : '▸'}</span>
                            <span>{bucket.name}</span>
                            <span className="grp-builtin-tag">{t('只读')}</span>
                            {bucket.refresh === 'workbuddy' && bucket.accountId && (() => {
                              const accountId = bucket.accountId!
                              const c = credits[accountId]
                              const loading = !c || c.loading
                              return (
                                <span
                                  className="dd-credits-trigger"
                                  title={
                                    c && !c.error && !loading
                                      ? `${t('账号积分余量')}：${formatNumber(c.total)}${c.expiringSoon > 0 ? t('（含 {n} 即将到期）', { n: formatNumber(c.expiringSoon) }) : ''}；${t('点击重新拉取')}`
                                      : `${t('账号积分余量')}：${t('点击重新拉取')}`
                                  }
                                  onMouseEnter={() => { void loadCredits(accountId) }}
                                  onMouseMove={() => { void loadCredits(accountId) }}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void loadCredits(accountId)
                                  }}
                                >
                                  <span className={'dd-credits' + (c?.error ? ' dd-credits-err' : '')}>
                                    {loading
                                      ? t('余量 …')
                                      : c?.error
                                        ? t('余量 ?')
                                        : t('余量 {n}', { n: formatNumber(c.total) })}
                                    {c && !c.error && !loading && c.expiringSoon > 0
                                      ? t(' · {n} 即将到期', { n: formatNumber(c.expiringSoon) })
                                      : ''}
                                  </span>
                                </span>
                              )
                            })()}
                            {bucket.refresh && refreshing !== bucket.refresh + ':' + (bucket.accountId || '-') && (
                              <button
                                className="dd-refresh"
                                title={bucket.refresh === 'free' ? t('刷新免费模型') : t('刷新 WorkBuddy 模型')}
                                aria-label={bucket.refresh === 'free' ? t('刷新免费模型') : t('刷新 WorkBuddy 模型')}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void refreshChannel(bucket.refresh!, bucket.accountId)
                                }}
                              >
                                ⟳
                              </button>
                            )}
                          </div>
                          {open && bucket.items.length === 0 && (
                            <div className="dd-empty-group">{t('暂无模型')}</div>
                          )}
                          {open && bucket.items.map((m) => renderModelItem(m))}
                        </div>
                      )
                    })}

                </div>
              )}
            </div>
            <ContextUsageRing />
          </div>
            {/* 执行按钮始终可见：
                - 空闲：蓝色「执行」；
                - AI 任务运行/错误分析：灰色「运行中/执行中」，有输入时可点击入队（不打断当前任务）；
                - 纯运行中暂无队列语义：保持禁用（停止按钮单独提供）。 */}
            <button
              className={'btn primary' + (analyzingError ? ' is-queuable' : '') + (running ? ' is-running' : '')}
              onClick={submit}
              disabled={
                !active ||
                (running && !analyzingError) ||
                (!text.trim() && attachments.length === 0)
              }
              title={
                analyzingError
                  ? t('AI 正在分析错误原因；输入内容后点击可加入待执行队列')
                  : running
                    ? t('任务正在执行中')
                    : active
                      ? t('执行当前输入')
                      : t('请先连接数据库')
              }
            >
              {analyzingError ? t('执行中') : running ? t('运行中') : t('执行')}
            </button>
            {running && (
              <button className="btn danger" onClick={stopExecution} title={t('停止当前正在执行的任务')}>
                {t('停止')}
              </button>
            )}
          </div>
      </div>
    </div>
  )
}
