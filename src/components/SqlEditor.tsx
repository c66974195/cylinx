import { useMemo, useState, useRef, useEffect, type DragEvent, type ChangeEvent, type ClipboardEvent } from 'react'
import type { Attachment } from '../types'
import ReactCodeMirror from '@uiw/react-codemirror'
import { EditorView, keymap } from '@codemirror/view'
import { Prec } from '@codemirror/state'
import {
  autocompletion,
  acceptCompletion,
  closeCompletion,
  currentCompletions,
  moveCompletionSelection,
  selectedCompletionIndex,
  type CompletionSource,
} from '@codemirror/autocomplete'
import { useStore } from '../store'
import { normalizeDbType, isSqlConn } from '../connType'
import { formatSql } from '../../electron/sqlFormat'
import { loadSqlSnippets, saveSqlSnippets, newSnippetId, type SqlSnippet } from '../sqlSnippets'
import { createQualifiedSource, createCustomSource, sqlLangExtensions } from '../sqlCompletions'
import { t } from '../i18n'

/** 单个文件最大字节数：超过则拒绝，避免大文件把模型上下文撑爆（默认 10MB） */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

/**
 * 把 File 读取为附件：
 * - 图片（image/*）：FileReader 读成 base64 data URL，交给模型做多模态理解；
 * - 其它文件：一律按 UTF-8 尝试读取为文本（二进制会乱码，这是用户选择的"所有文件都尝试读"策略）。
 */
function readAttachment(file: File): Promise<Attachment> {
  const mime = file.type || 'application/octet-stream'
  const isImage = mime.startsWith('image/')
  return new Promise((resolve, reject) => {
    if (isImage) {
      const reader = new FileReader()
      reader.onload = () => resolve({ name: file.name, mime, size: file.size, kind: 'image', content: String(reader.result || '') })
      reader.onerror = () => reject(reader.error || new Error(t('读取图片失败')))
      reader.readAsDataURL(file)
    } else {
      file
        .text()
        .then((content) => resolve({ name: file.name, mime, size: file.size, kind: 'text', content }))
        .catch(reject)
    }
  })
}

/** 人类可读的文件大小 */
function formatFileSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 统一提示词输入框：可输入 SQL 或自然语言，输入英文即时提示关键字 / 表名 / 字段名。
 * - 补全关键字按当前连接的数据库类型切换（Redis 命令 / MongoDB 操作名 / 各 SQL 方言）；
 * - 排序：前缀匹配 > 中间包含；同匹配度按 关键字→表名→字段名→其它类型；
 * - 补全弹层默认不选中任何项：回车直接提交，Tab / 上下键才选中候选。
 * - 附件：📎 按钮 / 拖拽 / 粘贴三种入口选文件，图片走多模态、其它按文本注入。
 */
export function PromptInput({
  value,
  onChange,
  onSubmit,
  disabled,
  placeholder,
  attachments,
  onAddAttachments,
  onRemoveAttachment,
  onHistoryPrev,
  onHistoryNext,
  historyEpoch,
}: {
  value: string
  onChange: (v: string) => void
  onSubmit?: () => void
  disabled?: boolean
  placeholder?: string
  attachments: Attachment[]
  /** 文件已在本组件读取为附件（校验大小/图片转 base64）后上抛给宿主 */
  onAddAttachments: (attachments: Attachment[]) => void
  onRemoveAttachment: (index: number) => void
  /** 输入历史：↑ 上一个任务 / ↓ 下一个任务 */
  onHistoryPrev?: () => void
  onHistoryNext?: () => void
  /** 历史导航计数：变化时把光标移到文字末尾 */
  historyEpoch?: number
}) {
  const tables = useStore((s) => s.tables)
  const schemaDetail = useStore((s) => s.schemaDetail)
  const activeConn = useStore((s) => s.activeConn)
  const theme = useStore((s) => s.theme)

  // 任务完成后把焦点还给输入框：监听 aiRunning 由 true→false 的下降沿，
  // 用 rAF 等到 React 把 editable 从 false 恢复后再 focus，避免抢焦点失败。
  const aiRunning = useStore((s) => s.aiRunning)
  const editorViewRef = useRef<EditorView | null>(null)
  const wasRunningRef = useRef(aiRunning)
  useEffect(() => {
    const justFinished = wasRunningRef.current && !aiRunning
    wasRunningRef.current = aiRunning
    if (!justFinished || disabled) return
    const raf = requestAnimationFrame(() => editorViewRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [aiRunning, disabled])

  // 历史导航后把光标移到文字末尾（等 value 更新到 CodeMirror 文档后再移动）
  useEffect(() => {
    if (!historyEpoch) return
    const raf = requestAnimationFrame(() => {
      const view = editorViewRef.current
      if (!view) return
      view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true })
      view.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [historyEpoch])

  // 补全内容按当前连接的数据库类型切换：Redis 给命令、MongoDB 给操作名、SQL 类给方言关键字
  const dbType = normalizeDbType(activeConn?.type)
  const sqlMode = isSqlConn(activeConn)

  // SQL 片段库（localStorage，全局共享）与格式化
  const [snippets, setSnippets] = useState<SqlSnippet[]>(() => loadSqlSnippets())
  const [snipOpen, setSnipOpen] = useState(false)
  const [snipErr, setSnipErr] = useState<string | null>(null)

  const doFormat = () => {
    const formatted = formatSql(value, { hashComments: dbType === 'mysql' })
    if (formatted && formatted !== value) onChange(formatted)
  }
  const insertSnippet = (s: SqlSnippet) => {
    const sep = value.trim() ? (value.endsWith('\n') ? '' : '\n\n') : ''
    onChange(value + sep + s.sql)
    setSnipOpen(false)
  }
  const saveCurrentSnippet = () => {
    const sql = value.trim()
    if (!sql) { setSnipErr(t('先输入要保存的 SQL')); return }
    const first = sql.split('\n')[0].slice(0, 30)
    const name = window.prompt(t('片段名称'), first)
    if (name == null) return
    const next = [{ id: newSnippetId(), name: name.trim() || first || t('未命名'), sql }, ...snippets]
    setSnippets(next)
    saveSqlSnippets(next)
    setSnipErr(null)
  }
  const removeSnippet = (id: string) => {
    const next = snippets.filter((s) => s.id !== id)
    setSnippets(next)
    saveSqlSnippets(next)
  }

  // 「表名/别名 . 」字段补全源：输入 `u.` 或 `users u.` 后列出该表字段，
  // 并按 `.` 后的字符串做前缀筛选；别名从当前 SQL 文本解析。
  const qualifiedSource = useMemo<CompletionSource>(
    () => createQualifiedSource(schemaDetail),
    [schemaDetail]
  )

  // 自定义补全源：聚合关键字 / 表名（Redis 为键、Mongo 为集合）/ 字段名并按规则排序
  const customSource = useMemo<CompletionSource>(
    () => createCustomSource({ tables, schemaDetail, dbType, sqlMode }),
    [tables, schemaDetail, dbType, sqlMode]
  )

  const extensions = useMemo(
    () => [
      ...sqlLangExtensions(dbType),
      // selectOnOpen: false —— 弹出补全时默认不选中任何项，
      // 避免按 Enter 提交时误选第一个候选
      autocompletion({ override: [qualifiedSource, customSource], selectOnOpen: false }),
      // Tab / Enter 行为：
      // - Tab：直接补全第一个候选；若已用上下键选中过，则补全当前选中项（一次 Tab 即插入）
      // - Enter：已选中候选时接受；未选中（含无候选）时提交执行
      // 上下键沿用 CodeMirror 默认补全键位（moveCompletionSelection），只切换不插入
      Prec.highest(
        keymap.of([
          {
            key: 'Tab',
            run: (view) => {
              if (currentCompletions(view.state).length === 0) {
                // 无候选时不插入制表符
                return true
              }
              if (selectedCompletionIndex(view.state) == null) {
                // 默认不选中任何项：先选中第一个（同步 dispatch），随后立即应用，
                // 保证「一次 Tab 直接补全第一个」而不是要点两次
                moveCompletionSelection(true)(view)
              }
              return acceptCompletion(view)
            },
          },
          {
            key: 'Enter',
            run: (view) => {
              if (selectedCompletionIndex(view.state) != null && acceptCompletion(view)) {
                return true
              }
              // 没有选中候选：关闭补全弹层并提交执行
              closeCompletion(view)
              onSubmit?.()
              return true
            },
          },
          {
            // Shift+Enter 插入换行（占位提示里承诺了「Shift+Enter 换行」）
            // 插入后必须同时把光标移到换行之后，否则光标仍停在换行符前面
            key: 'Shift-Enter',
            run: (view) => {
              closeCompletion(view)
              const { head } = view.state.selection.main
              view.dispatch({
                changes: { from: head, insert: '\n' },
                selection: { anchor: head + 1 },
                scrollIntoView: true
              })
              return true
            },
          },
          {
            // ↑ 输入历史：仅当补全弹层关闭且光标在首行时触发
            key: 'ArrowUp',
            run: (view) => {
              if (currentCompletions(view.state).length > 0) return false
              const { head } = view.state.selection.main
              if (view.state.doc.lineAt(head).number !== 1) return false
              onHistoryPrev?.()
              return true
            }
          },
          {
            // ↓ 输入历史：仅当补全弹层关闭且光标在末行时触发
            key: 'ArrowDown',
            run: (view) => {
              if (currentCompletions(view.state).length > 0) return false
              const { head } = view.state.selection.main
              if (view.state.doc.lineAt(head).number !== view.state.doc.lines) return false
              onHistoryNext?.()
              return true
            }
          },
        ])
      ),
      EditorView.lineWrapping,
    ],
    [customSource, qualifiedSource, onSubmit, dbType, onHistoryPrev, onHistoryNext]
  )

  // 拖拽放下：把侧栏拖入的表名/字段名追加到输入内容末尾
  // 侧栏拖拽源以 text/cylinx-token 携带已用反引号包裹的标识符
  const [dropActive, setDropActive] = useState(false)
  const [attachError, setAttachError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  /** 统一处理三种入口的文件：校验大小 → 读取为附件 → 上抛给宿主 */
  const collectFiles = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0 || disabled) return
    const picked = Array.from(files)
    const oversized = picked.filter((f) => f.size > MAX_ATTACHMENT_BYTES)
    const accepted = picked.filter((f) => f.size <= MAX_ATTACHMENT_BYTES)
    if (oversized.length > 0) {
      setAttachError(t('{n} 个文件超过 10MB 已跳过', { n: oversized.length }))
    } else {
      setAttachError('')
    }
    if (accepted.length === 0) return
    try {
      const loaded = await Promise.all(accepted.map(readAttachment))
      onAddAttachments(loaded)
    } catch (e: any) {
      setAttachError(t('文件读取失败：') + (e?.message ?? String(e)))
    }
  }

  const onDrop = (e: DragEvent) => {
    // 优先处理拖入的文件
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault()
      collectFiles(e.dataTransfer.files)
      setDropActive(false)
      return
    }
    const token = e.dataTransfer.getData('text/cylinx-token')
    if (token) {
      e.preventDefault()
      const sep = value && !value.endsWith(' ') && !value.endsWith('\n') ? ' ' : ''
      onChange(value + sep + token)
    }
    setDropActive(false)
  }
  const onDragOver = (e: DragEvent) => {
    // 文件 或 侧栏 token 都能放下：允许并显示复制光标 + 高亮输入框
    const hasFiles = e.dataTransfer.types.includes('Files')
    if (hasFiles || e.dataTransfer.types.includes('text/cylinx-token')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!dropActive) setDropActive(true)
    }
  }
  const onDragLeave = () => setDropActive(false)

  /** 粘贴文件（截图/复制的文件）；纯文本粘贴仍交给 CodeMirror 正常处理 */
  const onPaste = (e: ClipboardEvent) => {
    const files = e.clipboardData?.files
    if (files && files.length > 0) {
      e.preventDefault()
      collectFiles(files)
    }
  }

  const onFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    collectFiles(e.target.files)
    // 清空 value，保证连续选同一个文件也能触发 change
    e.target.value = ''
  }

  return (
    <div
      className={'prompt-input' + (dropActive ? ' drop-active' : '')}
      onDrop={onDrop}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onPaste={onPaste}
    >
      {/* 隐藏的文件选择框：由 📎 按钮触发 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="prompt-file-input"
        onChange={onFileInputChange}
        disabled={disabled}
      />
      {attachments.length > 0 && (
        <div className="prompt-attachments">
          {attachments.map((a, i) => (
            <span key={`${a.name}-${i}`} className={'prompt-attach-chip' + (a.kind === 'image' ? ' image' : '')}>
              <span className="attach-icon">{a.kind === 'image' ? '🖼' : '📄'}</span>
              <span className="attach-name" title={a.name}>{a.name}</span>
              <span className="attach-size">{formatFileSize(a.size)}</span>
              {!disabled && (
                <button
                  className="attach-remove"
                  title={t('移除该附件')}
                  onClick={() => onRemoveAttachment(i)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {attachError && <div className="prompt-attach-error">{attachError}</div>}
      <ReactCodeMirror
        theme={theme === 'light' ? 'light' : 'dark'}
        extensions={extensions}
        value={value}
        placeholder={placeholder || t('输入 SQL 或自然语言…')}
        onChange={onChange}
        basicSetup={{ autocompletion: true, highlightActiveLine: true }}
        editable={!disabled}
        onCreateEditor={(view) => { editorViewRef.current = view }}
      />
      {snipOpen && sqlMode ? (
        <>
          <div className="snippet-overlay" onClick={() => setSnipOpen(false)} onContextMenu={(e) => { e.preventDefault(); setSnipOpen(false) }} />
          <div className="snippet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="snippet-head">
              <span className="snippet-title">{t('SQL 片段库')}</span>
              <button className="snippet-save" onClick={saveCurrentSnippet} title={t('把当前输入框内容保存为新片段')}>{t('保存当前输入')}</button>
              <button className="snippet-close" onClick={() => setSnipOpen(false)} aria-label={t('关闭片段库')}>×</button>
            </div>
            {snipErr ? <div className="snippet-err">{snipErr}</div> : null}
            {snippets.length === 0 ? (
              <div className="snippet-empty">{t('暂无片段；输入 SQL 后点「保存当前输入」')}</div>
            ) : (
              <div className="snippet-list">
                {snippets.map((s) => (
                  <div key={s.id} className="snippet-item">
                    <button className="snippet-insert" title={t('插入到输入框')} onClick={() => insertSnippet(s)}>
                      <span className="snippet-name">{s.name}</span>
                      <span className="snippet-sql">{s.sql}</span>
                    </button>
                    <button className="snippet-del" title={t('删除片段')} onClick={() => removeSnippet(s.id)}>×</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : null}
      <div className="prompt-input-tools">
        {sqlMode ? (
          <>
            {!disabled && value.trim() ? (
              <button
                className="prompt-tool-btn"
                title={t('格式化 SQL：子句换行、关键字大写、逗号换行')}
                onClick={doFormat}
              >{t('格式化')}</button>
            ) : null}
            {!disabled ? (
              <button
                className={'prompt-tool-btn' + (snipOpen ? ' active' : '')}
                title={t('SQL 片段库：保存 / 插入常用查询')}
                onClick={() => setSnipOpen((v) => !v)}
              >{t('片段')}</button>
            ) : null}
          </>
        ) : null}
        {!disabled ? (
          <button
            className="prompt-attach-btn"
            title={t('上传附件：图片或文件（也可拖拽/粘贴到输入框，单文件 ≤ 10MB）')}
            onClick={() => fileInputRef.current?.click()}
          >
            📎
          </button>
        ) : null}
      </div>
    </div>
  )
}
