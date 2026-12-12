import { useState } from 'react';
import type { Passkey } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { api, toApiError } from '../api/client';
import { failureText, registerPasskey } from '../api/passkey-proof';
import { usePasskeyStatus, useOpsWrite } from '../api/queries';
import { passkeyLabel, PASSKEY_LABELS } from '../lib/ops-labels';
import { ActionMessage, attempt, ConfirmAction } from './OpsActions';
import { Button, Empty, Notice, Row, Rows, Section, Time } from './ui';

/**
 * The owner's passkeys (docs/design.md "Passkeys"), on Home's own page: the registered ones, each removable with a
 * passkey's proof for that removal but the last one, and this device's registration while the deployment's window is
 * open, proved by a registered passkey once there is one (unless the deployment's recovery is on, which the panel
 * warns of); when it is closed, one sentence on how to open it (the variable is in docs/setup.md). Labels and times
 * only: no authenticator model is shown.
 */
export function PasskeysPanel({ now }: { now: Date }) {
  const status = usePasskeyStatus(true);
  const [label, setLabel] = useState('phone');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const data = status.data;
  const proved = data !== undefined && data.passkeys.length > 0 && data.recovery !== true;
  const register = useOpsWrite((chosen: string) => registerPasskey(chosen, proved));
  const open = data?.registration_open_until ?? null;
  const full = data !== undefined && data.passkeys.length >= data.max_passkeys;
  const only = data?.passkeys.length === 1;
  return (
    <Section
      id="passkeys"
      title="通行密钥"
      note="批准方案、调高开关、清除事件、解除降载这些只能在 Home 上做的放宽，都要用这里登记的通行密钥验证；Access 登录不算。"
    >
      {status.isError ? <Notice tone="danger">无法读取通行密钥：{toApiError(status.error).message}</Notice> : null}
      {data ? (
        <>
          {data.passkeys.length === 0 ? (
            <Empty>还没有登记通行密钥：只能在 Home 上做的事现在都做不了。</Empty>
          ) : (
            <Rows label="已登记的通行密钥">
              {data.passkeys.map((passkey) => (
                <PasskeyRow key={passkey.name} passkey={passkey} only={only} now={now} />
              ))}
            </Rows>
          )}
          {only ? (
            <p className="small muted">
              只登记了一个通行密钥：再登记一个（比如硬件安全密钥），丢了一台设备也不会被挡在外面。
            </p>
          ) : null}
          {data.recovery === true ? (
            <Notice tone="warn">
              恢复模式开着：登记窗口开着时，登记新设备不用已登记的通行密钥验证。登记完请在部署里关掉它。
            </Notice>
          ) : null}
          {open !== null ? (
            <div className="stack">
              <p className="small">
                登记窗口开着，到 <Time iso={open} now={now} /> 关闭。
                {full ? `已登记 ${String(data.max_passkeys)} 个，先移除一个再登记。` : ''}
                {proved && !full ? '登记前先用一个已登记的通行密钥验证。' : ''}
              </p>
              <div className="cluster">
                <label className="field">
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
                    setMessage(null);
                    register.mutate(label, {
                      onSuccess: (refused) =>
                        setMessage(
                          refused === null
                            ? { ok: true, text: '已登记这台设备的通行密钥。' }
                            : { ok: false, text: refused },
                        ),
                      onError: (error) => setMessage({ ok: false, text: failureText(error) }),
                    });
                  }}
                >
                  {register.isPending ? '正在登记…' : '登记这台设备'}
                </Button>
              </div>
              <ActionMessage message={message} />
            </div>
          ) : (
            <p className="small muted">要登记新设备，先在部署里打开登记窗口（最长 2 小时），再回到这里。</p>
          )}
        </>
      ) : null}
    </Section>
  );
}

function PasskeyRow({ passkey, only, now }: { passkey: Passkey; only: boolean; now: Date }) {
  const name = passkey.name ?? '';
  return (
    <Row
      title={passkeyLabel(passkey.label)}
      aside={
        only ? (
          <span className="small muted">唯一的一个，不能移除</span>
        ) : (
          <ConfirmAction
            label="移除"
            title={`移除通行密钥：${passkeyLabel(passkey.label)}`}
            purpose={{ kind: 'remove_passkey', passkey: name }}
            run={(proof) => attempt(() => api.removePasskey(name, proof ?? ''))}
            done="已移除。"
          >
            <p>移除后这个通行密钥不能再验证任何操作。任一已登记的通行密钥都可以验证这次移除。</p>
          </ConfirmAction>
        )
      }
    >
      <span className="small muted">
        登记于 <Time iso={passkey.created_at} now={now} relative={false} />
        {passkey.last_used_at !== null ? (
          <>
            {' '}
            · 上次使用 <Time iso={passkey.last_used_at} now={now} />
          </>
        ) : (
          ' · 还没用过'
        )}
      </span>
    </Row>
  );
}
