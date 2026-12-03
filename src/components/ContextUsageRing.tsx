import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import type { TokenUsage } from '../types'
import { DEFAULT_CONTEXT_WINDOW } from '../types'
import { cacheHitPct } from '../agentSteps'
import { t } from '../i18n'

/** 环形图半径与周长（SVG viewBox 36x36，圆心 18,18，半径 15） */
const R = 15
const CIRC = 2 * Math.PI * R

/** 详情浮层宽度（用于视口内定位钳制） */
const POP_WIDTH = 224

/** 把 token 数格式化为紧凑形式，如 12.3K / 1.2M */
function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(0)}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

/**
 * 上下文使用环状图：展示「当前任务累计 token / 模型上下文窗口」占比。
 * - 圆环中央不显示数字（保持简洁）；颜色随占用率变化（<50% 蓝绿，50-80% 琥珀，>80% 红）。
 * - 点击圆环展开详情浮层（已用 / 窗口 / 占比 / Prompt 与补全 / 缓存命中 / 模型名），
 *   点击浮层外部或按 Esc 关闭；空间不足时自动改为向下展开。
 * - 未配置模型、无 token 用量时渲染为灰色空环，提示前置条件。
 */
export function ContextUsageRing() {
  const usage: TokenUsage | null = useStore((s) => s.aiUsage)
  const cacheHits = useStore((s) => s.aiCacheHits)
  const totalCalls = useStore((s) => s.aiTotalCalls)
  const models = useStore((s) => s.models)
  const activeModelId = useStore((s) => s.activeModelId)
  const activeModel = models.find((m) => m.id === activeModelId)

  const windowTokens =
    activeModel && typeof activeModel.contextWindow === 'number' && activeModel.contextWindow > 0
      ? activeModel.contextWindow
      : DEFAULT_CONTEXT_WINDOW

  const used = usage?.total ?? 0
  const ratio = windowTokens > 0 ? Math.min(used / windowTokens, 1) : 0
  const pct = Math.round(ratio * 100)
  const hasData = used > 0
  const cachePct = cacheHitPct(cacheHits, totalCalls)

  // 颜色：低占用用主色（蓝绿），中占用琥珀，高占用红
  const color = !hasData
    ? 'var(--text-dim)'
    : ratio >= 0.8
      ? '#ef4444'
      : ratio >= 0.5
        ? '#f59e0b'
        : 'var(--accent2)'

  const dashOffset = CIRC * (1 - ratio)

  // —— 点击详情浮层 ——
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean }>({
    left: 0,
    top: 0,
    below: false
  })
  const rootRef = useRef<HTMLDivElement>(null)

  const toggle = () => {
    if (!open) {
      const el = rootRef.current
      if (el) {
        const r = el.getBoundingClientRect()
        const vw = typeof window !== 'undefined' ? window.innerWidth : 0
        // 视口够高时放在圆环上方，否则向下展开；左右做钳制避免超出屏幕
        const left = Math.max(8, Math.min(r.left, vw - POP_WIDTH - 8))
        const below = r.top < 190
        setPos({ left, top: below ? r.bottom + 8 : r.top - 8, below })
      }
    }
    setOpen((v) => !v)
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      // 圆环自身与浮层内部的点击不关闭（浮层渲染在根节点内）
      if (rootRef.current?.contains(e.target as Node)) return
      setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const title = !hasData
    ? cacheHits > 0
      ? t('上下文使用：本次任务 {n} 次调用全部命中缓存，未请求大模型', { n: cacheHits })
      : t('上下文使用：暂无用量（执行一次任务后显示）')
    : `${t('上下文使用：{used} / {window} tok（{pct}%）', { used: fmt(used), window: fmt(windowTokens), pct })}\n${t('缓存命中率：{pct}%（{hits}/{calls} 次）', { pct: cachePct, hits: cacheHits, calls: totalCalls })}\n${t('模型：{name}', { name: activeModel?.name || t('当前模型') })}\n${t('提示：占比较高时可点模型下拉框「配置模型」调大上下文窗口')}`

  return (
    <div
      ref={rootRef}
      className={'ctx-ring' + (hasData ? '' : ' empty')}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={t('上下文使用情况，点击查看详情')}
      title={open ? undefined : title}
      onClick={toggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          toggle()
        }
      }}
    >
      <svg viewBox="0 0 36 36" width="26" height="26" aria-hidden="true">
        <circle className="ctx-ring-track" cx="18" cy="18" r={R} />
        <circle
          className="ctx-ring-value"
          cx="18"
          cy="18"
          r={R}
          stroke={color}
          strokeDasharray={CIRC}
          strokeDashoffset={dashOffset}
        />
      </svg>

      {open && (
        <div
          className={'ctx-ring-pop' + (pos.below ? '' : ' above')}
          style={{ left: pos.left, top: pos.top }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="ctx-ring-pop-title">{t('上下文使用')}</div>
          <div className="ctx-ring-pop-row">
            <span>{t('已用 token')}</span>
            <b>{fmt(used)} tok</b>
          </div>
          <div className="ctx-ring-pop-row">
            <span>{t('上下文窗口')}</span>
            <b>{fmt(windowTokens)} tok</b>
          </div>
          <div className="ctx-ring-pop-row">
            <span>{t('占比')}</span>
            <b style={{ color: hasData ? color : 'var(--text-dim)' }}>{pct}%</b>
          </div>
          <div className="ctx-ring-pop-row">
            <span>{t('Prompt / 补全')}</span>
            <b>{fmt(usage?.prompt ?? 0)} / {fmt(usage?.completion ?? 0)}</b>
          </div>
          <div
            className="ctx-ring-pop-row"
            title={t('命中 {hits} / {calls} 次模型调用', { hits: cacheHits, calls: totalCalls })}
          >
            <span>{t('缓存命中率')}</span>
            <b style={cacheHits > 0 ? { color: 'var(--accent2)' } : undefined}>
              {cacheHits > 0 ? `${cachePct}%` : t('未命中')}
            </b>
          </div>
          <div className="ctx-ring-pop-model" title={activeModel?.name || t('未配置模型')}>
            模型：{activeModel?.name || t('未配置模型')}
          </div>
          <div className="ctx-ring-pop-hint">
            {hasData
              ? t('占比较高时可点模型下拉框「配置模型」调大上下文窗口')
              : cacheHits > 0 && totalCalls > 0 && cacheHits >= totalCalls
                ? t('本次任务 {n} 次调用全部命中缓存，未请求大模型', { n: totalCalls })
                : cacheHits > 0
                  ? t('缓存命中率 {pct}%（{hits}/{calls} 次）', { pct: cachePct, hits: cacheHits, calls: totalCalls })
                  : t('未命中缓存，调用会真实请求大模型')}
          </div>
        </div>
      )}
    </div>
  )
}

export default ContextUsageRing
