import { useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { PasskeyPurpose } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { failureText, proveWithPasskey } from '../api/passkey-proof';
import { Modal } from './Modal';
import { Button } from './ui';

/** How an action ended, in one sentence. */
export interface Outcome {
  readonly ok: boolean;
  readonly text: string;
}

/** An action's own outcome line. */
export function ActionMessage({ message }: { message: Outcome | null }) {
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
  /** What the owner still has to fill in there: said instead of asking for the passkey. */
  readonly missing?: string | null;
  /** Takes the outcome (null: a new try) where this button goes away with what it changed; else it stands beside it. */
  readonly tell?: (outcome: Outcome | null) => void;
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
  missing = null,
  tell,
}: ConfirmProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<Outcome | null>(null);
  const say = tell ?? setMessage;
  const client = useQueryClient();

  async function confirm() {
    if (missing !== null) {
      setError(missing);
      return;
    }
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
    if (refused === null) setOpen(false);
    else setError(refused);
    // A refusal stays in the open dialog; `tell` has it too, as the newest may no longer offer this action.
    if (refused === null || tell !== undefined) say({ ok: refused === null, text: refused ?? done });
    // Every view shows what the action changed, or what had changed before it and got it refused.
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
          say(null);
        }}
      >
        {purpose !== undefined ? <KeyRound size={15} aria-hidden="true" /> : null}
        {label}
      </Button>
      {tell === undefined ? <ActionMessage message={message} /> : null}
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
