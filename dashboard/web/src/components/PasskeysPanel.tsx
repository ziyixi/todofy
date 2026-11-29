import { KeyRound } from 'lucide-react'
import { useState } from 'react'
import type { Passkey } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire'
import { api, toApiError } from '../api/client'
import { failureText, registerPasskey } from '../api/passkey-proof'
import { usePasskeyStatus, useOpsWrite } from '../api/queries'
import { passkeyLabel, PASSKEY_LABELS } from '../lib/ops-labels'
import { ActionMessage, attempt, ConfirmAction } from './OpsActions'
import { Button, Notice, Time } from './ui'

/**
 * The owner's passkeys (docs/design.md "Passkeys"): the registered ones, each removable (with a passkey's proof for that
 * removal, or none while the registration window is open), and this device's registration while the deployment's
 * window is open; when it is closed, how the owner opens it. Labels and times only: no authenticator model is shown.
 */
export function PasskeysPanel({ now }: { now: Date }) {
  const status = usePasskeyStatus(true)
  const [label, setLabel] = useState('phone')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const register = useOpsWrite((chosen: string) => registerPasskey(chosen))
  const data = status.data
  const open = data?.registration_open_until ?? null
  const full = data !== undefined && data.passkeys.length >= data.max_passkeys
  return (
    <section className="card ops-passkeys" aria-labelledby="passkeys-title">
      <h2 id="passkeys-title">
        <KeyRound size={18} aria-hidden="true" /> 通行密钥
      </h2>
      <p className="small muted">批准方案、调高开关、清除事件这些只能在 Home 上做的事，都要用这里登记的通行密钥验证；Access 登录不算。</p>
      {status.isError ? <Notice tone="danger">无法读取通行密钥：{toApiError(status.error).message}</Notice> : null}
      {data ? (
        <>
          {data.passkeys.length === 0 ? <p className="empty">还没有登记通行密钥：Home 上只能 Home 做的事现在都做不了。</p> : null}
          <ul className="ops-cards ops-passkey-list">
            {data.passkeys.map((passkey) => <PasskeyCard key={passkey.name} passkey={passkey} windowOpen={open !== null} now={now} />)}
          </ul>
          {open !== null ? (
            <div className="ops-register">
              <p className="small">
                登记窗口开着，到 <Time iso={open} now={now} /> 关闭。{full ? `已登记 ${String(data.max_passkeys)} 个，先移除一个再登记。` : ''}
              </p>
              <div className="row-wrap">
                <label className="ops-field">
                  设备
                  <select value={label} onChange={(event) => setLabel(event.target.value)}>
                    {PASSKEY_LABELS.map((entry) => (
                      <option key={entry.label} value={entry.label}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  variant="primary"
                  disabled={full || register.isPending}
                  onClick={() => {
                    setMessage(null)
                    register.mutate(label, {
                      onSuccess: (refused) => setMessage(refused === null ? { ok: true, text: '已登记这台设备的通行密钥。' } : { ok: false, text: refused }),
                      onError: (error) => setMessage({ ok: false, text: failureText(error) }),
                    })
                  }}
                >
                  {register.isPending ? '正在登记…' : '登记这台设备'}
                </Button>
              </div>
              <ActionMessage message={message} />
            </div>
          ) : (
            <p className="small muted">
              登记窗口没开。要登记：把部署变量 <code>DASHBOARD_PASSKEY_REGISTRATION_UNTIL</code> 设为一小时后的时刻（RFC 3339 UTC，最多 24 小时）并发布 Home，回到这里登记，再把它改回{' '}
              <code>closed</code> 并发布。
            </p>
          )}
        </>
      ) : null}
    </section>
  )
}

function PasskeyCard({ passkey, windowOpen, now }: { passkey: Passkey; windowOpen: boolean; now: Date }) {
  const name = passkey.name ?? ''
  return (
    <li className="ops-card ops-passkey">
      <div className="ops-card-head">
        <span className="ops-card-title">{passkeyLabel(passkey.label)}</span>
      </div>
      <p className="small muted">
        登记于 <Time iso={passkey.created_at} now={now} relative={false} />
        {passkey.last_used_at !== null ? <> · 上次使用 <Time iso={passkey.last_used_at} now={now} /></> : ' · 还没用过'}
      </p>
      <div className="ops-card-foot">
        <ConfirmAction
          label="移除"
          title={`移除通行密钥：${passkeyLabel(passkey.label)}`}
          {...(windowOpen ? {} : { purpose: { kind: 'remove_passkey' as const, passkey: name } })}
          run={(proof) => attempt(() => api.removePasskey(name, proof ?? ''))}
          done="已移除。"
        >
          <p>移除后这个通行密钥不能再验证任何操作。{windowOpen ? '登记窗口开着，不用验证。' : '任一已登记的通行密钥都可以验证这次移除。'}</p>
        </ConfirmAction>
      </div>
    </li>
  )
}
