import { useEffect, useRef, useState } from 'react'
import type { QueuedAiTask } from '../store'
import { t } from '../i18n'

interface Props {
  tasks: QueuedAiTask[]
  onCancel: (id: string) => void
  onEdit: (id: string, text: string) => void
  onInsert: (id: string) => void
}

/** 任务执行期间新提交的待执行任务列表：可取消、编辑、插入对话（DSH inbox 风格） */
export function TaskQueue({ tasks, onCancel, onEdit, onInsert }: Props) {
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  if (tasks.length === 0) return null

  const startEdit = (task: QueuedAiTask) => {
    setEditing(task.id)
    setDraft(task.text)
  }
  const commitEdit = (id: string) => {
    if (draft.trim()) onEdit(id, draft.trim())
    setEditing(null)
  }

  return (
    <div className="ai-task-queue">
      <div className="ai-task-queue-title">待执行任务（{tasks.length}）· 当前任务结束后自动依次执行</div>
      <div className="ai-task-queue-list">
        {tasks.map((task, index) => (
          <div className="ai-task-queue-item" key={task.id}>
            <span className="ai-task-queue-index">{index + 1}</span>
            {editing === task.id ? (
              <input
                ref={inputRef}
                className="ai-task-queue-edit"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitEdit(task.id)
                  if (e.key === 'Escape') setEditing(null)
                }}
                onBlur={() => commitEdit(task.id)}
              />
            ) : (
              <span
                className="ai-task-queue-text"
                title={task.text}
                onDoubleClick={() => startEdit(task)}
              >
                {task.text || t('📎 {n} 个附件', { n: task.attachments.length })}
              </span>
            )}
            <button className="ai-task-queue-btn" title={t('编辑任务（双击文本也可编辑）')} onClick={() => startEdit(task)}>✎</button>
            <button className="ai-task-queue-btn" title={t('插入对话（可继续编辑后手动执行）')} onClick={() => onInsert(task.id)}>↳</button>
            <button className="ai-task-queue-btn danger" title={t('取消任务')} onClick={() => onCancel(task.id)}>×</button>
          </div>
        ))}
      </div>
    </div>
  )
}
