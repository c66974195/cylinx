import { useEffect, useState } from 'react'
import { useStore } from '../store'
import { t } from '../i18n'

interface Props {
  open: boolean
  title: string
  sql: string | null
  rowCount: number
  busy: boolean
  error: string | null
  /** 预览只包含部分数据（还有更多行未生成） */
  hasMore?: boolean
  /** 表总行数；-1 表示未知 */
  totalRows?: number
  /** 当前转存的表名（保存完整脚本时用） */
  table: string
  /** 转存模式 */
  mode: 'structure' | 'structure-data' | 'data'
  onClose: () => void
}

/** 由标题推导默认文件名，如「转存 SQL · users（结构和数据）」→ users_struct_data.sql */
function defaultFileName(title: string): string {
  const m = /·\s*(.+?)（/.exec(title)
  const table = (m?.[1] || 'export').replace(/[\\/:*?"<>|]/g, '_')
  const kind = title.includes(t('结构和数据')) ? 'struct_data' : title.includes(t('仅数据')) ? 'data' : 'struct'
  return `${table}_${kind}.sql`
}

/**
 * 转存 SQL 预览弹窗。
 * 打开时只拿「结构 + 前 N 条 INSERT」的预览（大表也能立刻展示）；
 * 点「保存 SQL 文件」才由主进程弹另存为并分批查询、流式写入完整脚本。
 */
export function SqlPreviewModal({
  open,
  title,
  sql,
  rowCount,
  busy,
  error,
  hasMore = false,
  totalRows = -1,
  table,
  mode,
  onClose
}: Props) {
  const saveTableSqlFile = useStore((s) => s.saveTableSqlFile)
  const [copied, setCopied] = useState(false)
  const [saved, setSaved] = useState<string | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [openBusy, setOpenBusy] = useState(false)
  const [openErr, setOpenErr] = useState<string | null>(null)
  /** 保存进度：已写入行数 / 总行数（-1 表示未知） */
  const [progress, setProgress] = useState<{ written: number; total: number } | null>(null)

  useEffect(() => {
    if (open) {
      setCopied(false)
      setSaved(null)
      setSaveErr(null)
      setOpenErr(null)
      setProgress(null)
    }
  }, [open])

  if (!open) return null

  const copy = async () => {
    if (!sql) return
    try {
      await navigator.clipboard.writeText(sql)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch {
      // 剪贴板不可用时选中文本兜底
      const el = document.getElementById('sql-preview-text')
      if (el) {
        const range = document.createRange()
        range.selectNodeContents(el)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      }
    }
  }

  const saveFile = async () => {
    if (!table) return
    setSaveBusy(true)
    setSaveErr(null)
    setSaved(null)
    setProgress(null)
    // 订阅写盘进度（只接收本表的进度事件）
    const unsub = window.api.db.onExportProgress((p) => {
      if (p.table === table) setProgress({ written: p.written, total: p.total })
    })
    try {
      const r = await saveTableSqlFile(table, mode, defaultFileName(title))
      if (!r.ok) {
        setSaveErr(r.error ?? t('保存失败'))
        return
      }
      if (r.saved) setSaved(r.path ?? t('已保存'))
    } catch (e: any) {
      setSaveErr(e?.message ?? String(e))
    } finally {
      unsub()
      setSaveBusy(false)
    }
  }

  const openSaved = async () => {
    if (!saved) return
    setOpenBusy(true)
    setOpenErr(null)
    try {
      const r = await window.api.app.openPath(saved)
      if (!r.ok) setOpenErr(r.error ?? t('打开失败'))
    } catch (e: any) {
      setOpenErr(e?.message ?? String(e))
    } finally {
      setOpenBusy(false)
    }
  }

  const previewHint = hasMore
    ? totalRows >= 0
      ? t('当前为预览：仅生成前 {rowCount} 条 INSERT（共约 {total} 行）。点「保存 SQL 文件」才会全量分批生成。', { rowCount, total: totalRows.toLocaleString() })
      : t('当前为预览：仅生成前 {rowCount} 条 INSERT。点「保存 SQL 文件」才会全量分批生成。', { rowCount })
    : ''

  return (
    <div className="modal-mask" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal modal-sql">
        <div className="editor-head">
          <div className="editor-title-wrap">
            <span className="editor-title">{title}</span>
            {rowCount > 0 && <span className="editor-db-badge">{rowCount} 行数据</span>}
            {hasMore && (
              <span className="editor-db-badge warn" title={t('预览只包含部分数据')}>
                预览 {rowCount} 条
              </span>
            )}
          </div>
          <button className="icon-btn editor-close" onClick={onClose} title={t('关闭')}>
            ✕
          </button>
        </div>

        {busy ? (
          <div className="editor-loading">{t('正在生成预览…')}</div>
        ) : error ? (
          <div className="form-err">{error}</div>
        ) : !sql ? (
          <div className="editor-empty-hint">{t('没有生成内容')}</div>
        ) : (
          <>
            <pre id="sql-preview-text" className="sql-preview">{sql}</pre>
            {saveBusy && progress && (
              <div className="sql-progress">
                <div className="sql-progress-text">
                  已完成 {progress.written.toLocaleString()}
                  {' / '}
                  {progress.total >= 0 ? progress.total.toLocaleString() : '…'} 行
                </div>
                <div className="sql-progress-track">
                  <div
                    className={'sql-progress-fill' + (progress.total < 0 ? ' indeterminate' : '')}
                    style={progress.total >= 0 ? {
                      width: `${Math.min(100, (progress.written / progress.total) * 100)}%`
                    } : undefined}
                  />
                </div>
              </div>
            )}
            {(saved || saveErr || previewHint || openErr) && (
              <div className={'sql-save-hint' + (saveErr || openErr ? ' err' : '')}>
                {saveErr
                  ? saveErr
                  : openErr
                    ? openErr
                    : saved
                      ? (
                        <>
                          <span>已保存到：{saved}</span>
                          {!openBusy ? (
                            <button className="btn ghost tiny sql-open-btn" onClick={openSaved}>
                              打开
                            </button>
                          ) : null}
                        </>
                      )
                      : previewHint}
              </div>
            )}
            <div className="modal-actions">
              <button className="btn ghost small" onClick={copy}>
                {copied ? t('已复制 ✓') : t('复制预览')}
              </button>
              {!saveBusy ? (
                <button className="btn ghost small" onClick={saveFile}>
                  保存 SQL 文件
                </button>
              ) : null}
              <button className="btn primary small" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
