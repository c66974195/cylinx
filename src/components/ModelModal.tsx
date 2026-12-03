import { useEffect, useState } from 'react'
import { useStore } from '../store'
import type { ModelConfig } from '../types'
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT } from '../types'
import { inferModelDefaults } from '../../electron/modelDefaults'
import { t } from '../i18n'

function genId(): string {
  return 'm_' + Math.random().toString(36).slice(2, 9)
}

/**
 * 配置模型弹窗：用于「添加新模型」或「编辑某个已有模型」。
 * 弹窗内只展示当前这一个模型的信息表单，不罗列已添加的历史列表。
 */
export function ModelModal() {
  const show = useStore((s) => s.showModelModal)
  const setShow = useStore((s) => s.setShowModelModal)
  const models = useStore((s) => s.models)
  const activeModelId = useStore((s) => s.activeModelId)
  const editingModelId = useStore((s) => s.editingModelId)
  const modelGroups = useStore((s) => s.modelGroups)
  const locale = useStore((s) => s.locale)
  const saveModels = useStore((s) => s.saveModels)

  const [name, setName] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [baseURL, setBaseURL] = useState('https://api.openai.com/v1')
  const [model, setModel] = useState('gpt-4o-mini')
  const [contextWindow, setContextWindow] = useState(String(DEFAULT_CONTEXT_WINDOW))
  const [maxOutput, setMaxOutput] = useState(String(DEFAULT_MAX_OUTPUT))
  const [groupId, setGroupId] = useState('')
  const [autoFilled, setAutoFilled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [confirmDel, setConfirmDel] = useState(false)
  const [formErr, setFormErr] = useState('')

  // 打开弹窗时，按 editingModelId 决定是「编辑已有模型」还是「新增模型」
  useEffect(() => {
    if (!show) return
    const target = editingModelId
    const src = target ? models.find((m) => m.id === target) : null
    if (src) {
      setName(src.name)
      setApiKey(src.apiKey)
      setBaseURL(src.baseURL)
      setModel(src.model)
      const defaults = inferModelDefaults(src.model, src.baseURL)
      setContextWindow(String(src.contextWindow || defaults.contextWindow))
      setMaxOutput(String(src.maxOutput || defaults.maxOutput))
      setGroupId(src.groupId || '')
    } else {
      setName('')
      setApiKey('')
      setBaseURL('https://api.openai.com/v1')
      setModel('gpt-4o-mini')
      const defaults = inferModelDefaults('gpt-4o-mini', 'https://api.openai.com/v1')
      setContextWindow(String(defaults.contextWindow))
      setMaxOutput(String(defaults.maxOutput))
      // 由 AiPanel「在此组添加模型」预选组：store 里记录 pendingModelGroupId
      setGroupId(useStore.getState().pendingModelGroupId || '')
    }
    setAutoFilled(false)
    setTestMsg(null)
    setConfirmDel(false)
    setFormErr('')
  }, [show, editingModelId, models])

  if (!show) return null

  const isEdit = !!editingModelId

  const reset = () => {
    setShow(false)
  }

  // 修改模型名 / Base URL 时，按模型类型自动填入推荐的窗口与最大输出值。
  // 用户一旦手动改过其中某项（autoFilled=true 反转为 false），后续不再覆盖其输入。
  const autoFillDefaults = (nextModel: string, nextBaseURL: string) => {
    const defaults = inferModelDefaults(nextModel, nextBaseURL)
    setContextWindow(String(defaults.contextWindow))
    setMaxOutput(String(defaults.maxOutput))
    setAutoFilled(true)
  }

  // 删除当前编辑的模型（仅编辑态可用）：先要求二次确认
  const remove = async () => {
    if (!editingModelId) return
    if (!confirmDel) {
      setConfirmDel(true)
      return
    }
    const others = models.filter((m) => m.id !== editingModelId)
    const nextActive =
      activeModelId === editingModelId ? others[0]?.id || '' : activeModelId
    await saveModels({ models: others, activeId: nextActive })
    useStore.getState().setPendingModelGroupId(null)
    setShow(false)
  }

  const test = async () => {
    setTestMsg(null)
    setBusy(true)
    const res = await window.api.ai.testModel({ apiKey, baseURL, model }, locale)
    setBusy(false)
    setTestMsg(
      res.ok
        ? { ok: true, text: res.data?.message || t('连接成功') }
        : { ok: false, text: res.error || t('连接失败') }
    )
  }

  const save = async () => {
    // 除 API Key 外，其余字段必填
    if (!name.trim()) {
      setFormErr(t('请填写名称'))
      return
    }
    if (!baseURL.trim()) {
      setFormErr(t('请填写 Base URL'))
      return
    }
    if (!model.trim()) {
      setFormErr(t('请填写模型名'))
      return
    }
    const windowNum = Number(contextWindow)
    if (!Number.isFinite(windowNum) || windowNum <= 0) {
      setFormErr(t('上下文窗口需为正整数（token 数）'))
      return
    }
    const outputNum = Number(maxOutput)
    if (!Number.isFinite(outputNum) || outputNum <= 0) {
      setFormErr(t('最大输出需为正整数（token 数）'))
      return
    }
    setFormErr('')
    const finalName = name.trim()
    const edited: ModelConfig = {
      id: editingModelId || genId(),
      name: finalName,
      apiKey: apiKey.trim(),
      baseURL: baseURL.trim(),
      model: model.trim(),
      contextWindow: Math.floor(windowNum),
      maxOutput: Math.floor(outputNum),
      groupId: groupId || undefined,
      group: undefined
    }
    // 将当前模型合并回列表（编辑则替换同 id，新增则追加）后整体保存
    const others = models.filter((m) => m.id !== edited.id)
    await saveModels({ models: [...others, edited], activeId: activeModelId })
    useStore.getState().setPendingModelGroupId(null)
    setShow(false)
  }

  return (
    <div className="modal-mask" onClick={reset}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{isEdit ? t('编辑模型') : t('添加模型')}（OpenAI 兼容接口）</div>

        <div className="model-form">
          <label>{t('名称')}</label>
          <input value={name} placeholder={t('如 GPT / DeepSeek')} onChange={(e) => setName(e.target.value)} />

          <label>API Key</label>
          <input
            type="password"
            value={apiKey}
            placeholder="sk-..."
            onChange={(e) => setApiKey(e.target.value)}
          />

          <label>Base URL</label>
          <input
            value={baseURL}
            onChange={(e) => {
              const next = e.target.value
              setBaseURL(next)
              autoFillDefaults(model, next)
            }}
          />

          <label>{t('模型名')}</label>
          <input
            value={model}
            onChange={(e) => {
              const next = e.target.value
              setModel(next)
              autoFillDefaults(next, baseURL)
            }}
          />

          <label>
            上下文窗口（token）
            {autoFilled && <span className="model-auto-tag">{t('自动')}</span>}
          </label>
          <input
            type="number"
            min={1000}
            step={1000}
            value={contextWindow}
            placeholder="128000"
            onChange={(e) => {
              setContextWindow(e.target.value)
              setAutoFilled(false)
            }}
          />

          <label>{t('最大输出 token 数')}</label>
          <input
            type="number"
            min={1}
            step={1024}
            value={maxOutput}
            placeholder="16384"
            onChange={(e) => setMaxOutput(e.target.value)}
          />
          <label>{t('所属组')}</label>
          <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">{t('未分组')}</option>
            {[...modelGroups].sort((a, b) => a.order - b.order).map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
          <div className="model-field-hint">{t('修改模型名或 Base URL 会自动填入推荐值，可手动覆盖')}</div>

          {testMsg && (
            <div className={'model-test ' + (testMsg.ok ? 'ok' : 'err')}>{testMsg.text}</div>
          )}
          {formErr && <div className="form-err">{formErr}</div>}
        </div>

        <div className="muted small" style={{ margin: '8px 0' }}>
          兼容 GPT / DeepSeek / 通义千问 / 本地 Ollama 等。也可通过环境变量 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL
          预置一个默认模型。
        </div>

        <div className="modal-actions">
          {isEdit && !busy ? (
            <button
              className={'btn ghost ' + (confirmDel ? 'danger' : '') + (confirmDel ? ' primary' : '')}
              onClick={remove}
            >
              {confirmDel ? t('确认删除') : t('删除')}
            </button>
          ) : null}
          {!busy ? (
            <button className="btn ghost" onClick={test}>
              测试连接
            </button>
          ) : null}
          <div style={{ flex: 1 }} />
          <button className="btn ghost" onClick={reset}>
            取消
          </button>
          {!busy ? (
            <button className="btn primary" onClick={save}>
              保存
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
