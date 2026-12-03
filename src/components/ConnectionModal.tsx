import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { DB_TYPE_INFO, DB_TYPES, type ConnectionProfile, type DbType } from '../types'
import { t } from '../i18n'

const EMPTY: ConnectionProfile = {
  id: '',
  name: '',
  type: 'mysql',
  host: '127.0.0.1',
  port: 3306,
  user: 'root',
  password: '',
  database: ''
}

export function ConnectionModal() {
  const show = useStore((s) => s.showConnModal)
  const setShow = useStore((s) => s.setShowConnModal)
  const connect = useStore((s) => s.connect)
  const connecting = useStore((s) => s.connecting)
  const editingConn = useStore((s) => s.editingConn)
  const connErr = useStore((s) => s.connErr)

  const [form, setForm] = useState<ConnectionProfile>(EMPTY)
  const [err, setErr] = useState('')
  const [remember, setRemember] = useState(true)
  const [testState, setTestState] = useState<{ busy: boolean; msg: string; ok: boolean }>()
  /** 用户是否手动改过密码框：避免异步回填覆盖刚输入的新密码 */
  const passwordDirtyRef = useRef(false)

  // 打开弹窗时，根据编辑对象预填；编辑已保存连接时按需取回已记住的密码，
  // 让用户直接点「连接」即可，不必每次重新输入。
  useEffect(() => {
    if (!show) return
    const base: ConnectionProfile = editingConn
      ? { ...EMPTY, ...editingConn, password: editingConn.password ?? '' }
      : EMPTY
    setForm(base)
    setErr(connErr)
    setRemember(true)
    setTestState(undefined)
    passwordDirtyRef.current = false

    const target = editingConn
    if (!target?.id) return
    let cancelled = false
    const fillPassword = async () => {
      // 内存对象（如当前活动连接）可能已带明文，优先复用；
      // 侧栏列表只有 passwordEnc，则按 id 向主进程按需解密，不让明文常驻列表
      const cached = typeof target.password === 'string' ? target.password : ''
      const plain = cached || (target.passwordEnc
        ? (await window.api.db.revealPassword(target.id)).data ?? ''
        : '')
      if (!cancelled && plain && !passwordDirtyRef.current) {
        setForm((f) => ({ ...f, password: plain }))
      }
    }
    void fillPassword().catch(() => {
      // 读取失败时保持空框，用户仍可手动输入，不阻塞弹窗
    })
    return () => { cancelled = true }
  }, [show, editingConn, connErr])

  if (!show) return null

  const isReconnect = Boolean(editingConn)
  const update = (k: keyof ConnectionProfile, v: string | number) =>
    setForm((f) => ({ ...f, [k]: v }))

  // 是否为 SQL 类数据库：SQL 类必须指定数据库；Redis / MongoDB 可不填（Redis 默认 0）
  const needsDatabase = DB_TYPE_INFO[form.type].sql

  // 切换数据库类型：若端口仍是旧类型的默认端口，则联动为新类型的默认端口；
  // Redis 的数据库留空时补默认值 0
  const changeType = (type: DbType) => {
    setForm((f) => ({
      ...f,
      type,
      port: f.port === DB_TYPE_INFO[f.type].defaultPort ? DB_TYPE_INFO[type].defaultPort : f.port,
      database: type === 'redis' && !String(f.database ?? '').trim() ? '0' : f.database
    }))
  }

  /** 提交 / 测试连接时统一做必填校验（非 SQL 类不校验数据库）；界面上不再显示必填标记和提示 */
  const validate = () => {
    const missingDatabase = needsDatabase && !String(form.database ?? '').trim()
    if (!form.host.trim() || !form.user.trim() || missingDatabase) {
      setErr(
        needsDatabase
          ? t('主机、用户名和数据库为必填')
          : t('主机和用户名为必填')
      )
      return false
    }
    return true
  }

  const submit = async () => {
    setErr('')
    if (!validate()) return
    try {
      await connect(
        {
          ...form,
          name: form.name || `${form.user}@${form.host}`,
          database: form.type === 'redis' ? form.database || '0' : form.database
        },
        remember
      )
    } catch (e: any) {
      setErr(e?.message ?? String(e))
    }
  }

  const testConn = async () => {
    if (!validate()) return
    setErr('')
    setTestState({ busy: true, msg: t('测试中…'), ok: false })
    const res = await window.api.db.testConnection({
      ...form,
      database: form.type === 'redis' ? form.database || '0' : form.database
    })
    if (res.ok && res.data) {
      setTestState({ busy: false, msg: res.data.message, ok: true })
    } else {
      setTestState({ busy: false, msg: res.error || t('连接失败'), ok: false })
    }
  }

  return (
    <div className="modal-mask" onClick={() => setShow(false)}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">
          {isReconnect
            ? t('连接数据库（{name}）', { name: editingConn?.name ?? '' })
            : t('新建数据库连接（{name}）', { name: DB_TYPE_INFO[form.type].label })}
        </div>
        <div className="form-grid">
          <label>{t('数据库类型')}</label>
          <select value={form.type} onChange={(e) => changeType(e.target.value as DbType)}>
            {DB_TYPES.map((t) => (
              <option key={t} value={t}>
                {DB_TYPE_INFO[t].label}
              </option>
            ))}
          </select>
          <label>{t('连接名')}</label>
          <input
            placeholder={t('可选，默认 user@host')}
            value={form.name}
            onChange={(e) => update('name', e.target.value)}
          />
          <label>{t('主机')}</label>
          <input value={form.host} onChange={(e) => update('host', e.target.value)} />
          <label>{t('端口')}</label>
          <input
            type="number"
            value={form.port}
            onChange={(e) => update('port', Number(e.target.value))}
          />
          <label>{t('用户名')}</label>
          <input value={form.user} onChange={(e) => update('user', e.target.value)} />
          <label>{t('密码')}</label>
          <input
            type="password"
            placeholder={isReconnect ? t('请填写密码以连接') : t('可选')}
            value={form.password}
            onChange={(e) => {
              passwordDirtyRef.current = true
              update('password', e.target.value)
            }}
          />
          <label>{t('数据库')}</label>
          <input
            value={form.database ?? ''}
            onChange={(e) => update('database', e.target.value)}
          />
        </div>
        <label className="remember-row">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          记住密码（加密保存在本机，下次免输入）
        </label>
        {testState && !testState.busy && (
          <div className={'form-hint ' + (testState.ok ? 'ok' : 'err')}>{testState.msg}</div>
        )}
        {err && <div className="form-err">{err}</div>}
        <div className="modal-actions">
          {!testState?.busy ? (
            <button className="btn ghost" onClick={testConn}>
              测试连接
            </button>
          ) : null}
          <button className="btn ghost" onClick={() => setShow(false)}>
            取消
          </button>
          {!connecting ? (
            <button className="btn primary" onClick={submit}>
              {isReconnect ? t('连接') : t('保存并连接')}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
