import { useEffect, useState } from 'react'
import { t } from '../i18n'

interface Props {
  open: boolean
  table: string | null
  busy: boolean
  error: string | null
  onClose: () => void
  onSubmit: (newName: string) => Promise<void>
}

/** 表重命名弹窗 */
export function RenameModal({ open, table, busy, error, onClose, onSubmit }: Props) {
  const [value, setValue] = useState('')
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (open && table) {
      setValue(table)
      setErr(null)
    }
  }, [open, table])

  if (!open || !table) return null

  const submit = async () => {
    const name = value.trim()
    if (!name) {
      setErr(t('表名不能为空'))
      return
    }
    if (name === table) {
      setErr(t('新表名与当前相同，无需修改'))
      return
    }
    setErr(null)
    try {
      await onSubmit(name)
      onClose()
    } catch (e: any) {
      setErr(e?.message ?? String(e))
    }
  }

  return (
    <div className="modal-mask" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal modal-narrow">
        <div className="editor-head">
          <div className="editor-title-wrap">
            <span className="editor-title">{t('重命名表')}</span>
            <span className="editor-table-name" title={table}>{table}</span>
          </div>
          {!busy ? (
            <button className="icon-btn editor-close" onClick={onClose} title={t('关闭')}>
              ✕
            </button>
          ) : null}
        </div>

        <div className="form-grid">
          <label>{t('新表名')}</label>
          <input
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) submit()
            }}
            style={{
              background: 'var(--bg3)',
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: '8px 11px',
              color: 'var(--text)',
              outline: 'none'
            }}
          />
        </div>

        {(err || error) && <div className="form-err">{err || error}</div>}

        <div className="modal-actions">
          {!busy ? (
            <>
              <button className="btn ghost small" onClick={onClose}>
                取消
              </button>
              <button className="btn primary small" onClick={submit}>
                确认重命名
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  )
}
