import { useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { PasskeyPurpose } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { failureText, proveWithPasskey } from '../api/passkey-proof';
import { Modal } from './Modal';
import { Button } from './ui';

/** An action's own outcome line. */
export function ActionMessage({ message }: { message: { ok: boolean; text: string } | null }) {
  return (
    <p className={`small message${message?.ok === false ? ' message-error' : ''}`} role="status" aria-live="polite">
      {message?.text ?? null}
    </p>
  );
}

/** Runs a write and answers null, or the refusal as text (its closed code when it has one). */
export async function attempt(write: () => Promise<unknown>): Promise<string | null> {
  try {
    await write();
    return null;
  } catch (error) {
    return failureText(error);
  }
}

interface ConfirmProps {
  /** The button's text. */
  readonly label: string;
  /** The dialog's title and what it says the action does, before anything is sent. */
  readonly title: string;
  readonly children: ReactNode;
  /** The action: with the proof of the owner's passkey when `purpose` is given. */
  readonly run: (proof: string | null) => Promise<string | null>;
  /** The passkey's purpose: the ceremony runs for exactly it, after the owner confirmed. */
  readonly purpose?: PasskeyPurpose;
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  readonly disabled?: boolean;
  readonly done: string;
  /** Extra controls inside the dialog (a date, a reason), before its buttons. */
  readonly fields?: ReactNode;
}

/**
 * A button that confirms its action in a dialog, which says what will be done before anything is sent. With a
 * passkey purpose the dialog's confirm runs the ceremony for exactly that purpose (the authenticator's own prompt
 * does not show it), then the action with the proof.
 */
export function ConfirmAction({
  label,
  title,
  children,
  run,
  purpose,
  variant = 'secondary',
  disabled = false,
  done,
  fields,
}: ConfirmProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const client = useQueryClient();

  async function confirm() {
    setBusy(true);
    setError(null);
    let proof: string | null = null;
    if (purpose !== undefined) {
      const proved = await proveWithPasskey(purpose);
      if (!proved.ok) {
        setBusy(false);
        setError(proved.message);
        return;
      }
      proof = proved.proof;
    }
    const refused = await run(proof);
    setBusy(false);
    if (refused !== null) {
      setError(refused);
      return;
    }
    setOpen(false);
    setMessage({ ok: true, text: done });
    // Every view shows what the action changed.
    void client.invalidateQueries({
      predicate: (query) => query.queryKey[0] === 'v2' && query.queryKey[1] !== 'registry',
    });
  }

  return (
    <>
      <Button
        variant={variant}
        disabled={disabled}
        onClick={() => {
          setOpen(true);
          setError(null);
          setMessage(null);
        }}
      >
        {purpose !== undefined ? <KeyRound size={15} aria-hidden="true" /> : null}
        {label}
      </Button>
      <ActionMessage message={message} />
      {open ? (
        <Modal
          title={title}
          onClose={() => setOpen(false)}
          busy={busy}
          footer={
            <>
              <Button onClick={() => setOpen(false)} disabled={busy}>
                取消
              </Button>
              <Button
                variant={variant === 'danger' ? 'danger' : 'primary'}
                onClick={() => void confirm()}
                disabled={busy}
                data-autofocus
              >
                {purpose !== undefined ? <KeyRound size={15} aria-hidden="true" /> : null}
                {busy ? '正在处理…' : purpose !== undefined ? '用通行密钥确认' : '确认'}
              </Button>
            </>
          }
        >
          <div className="stack">
            {children}
            {fields}
            {purpose !== undefined ? (
              <p className="small muted">接下来设备会要求验证通行密钥；验证只对上面这一个操作有效，2 分钟内用一次。</p>
            ) : null}
            {error !== null ? (
              <p className="small message message-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
