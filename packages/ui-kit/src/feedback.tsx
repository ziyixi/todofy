import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { standAbove } from './above.ts';
import { Button, LinkButton } from './Button.tsx';
import { Dialog } from './Dialog.tsx';
import { KitIcon } from './icons.tsx';
import { TOAST_ACTION_MS, TOAST_MS } from './toast.ts';
import { KIT_WORDS, KitLanguageContext, type KitLanguage } from './words.ts';

export interface ToastOptions {
  message: string;
  /** One action (撤销, 重试); the toast closes when it runs. */
  action?: { label: string; onAction: () => void };
  tone?: 'ok' | 'info' | 'danger';
  /** Milliseconds; 0 keeps it until dismissed by its action. */
  duration?: number;
}

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** The confirming button is red (deleting, discarding). */
  danger?: boolean;
}

interface Kit {
  toast: (options: ToastOptions) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

const KitContext = createContext<Kit | null>(null);

interface ShownToast extends ToastOptions {
  id: number;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (answer: boolean) => void;
}

function ToastView({ toast, onDone }: { toast: ShownToast; onDone: (id: number) => void }) {
  const expire = useEffectEvent(() => onDone(toast.id));
  useEffect(() => {
    const duration = toast.duration ?? (toast.action ? TOAST_ACTION_MS : TOAST_MS);
    if (duration === 0) return;
    const timer = window.setTimeout(expire, duration);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const icon = toast.tone === 'danger' ? 'alert' : toast.tone === 'info' ? 'info' : 'done';
  return (
    <div className="pc-toast" data-tone={toast.tone}>
      <KitIcon name={icon} />
      <span>{toast.message}</span>
      {toast.action ? (
        <LinkButton
          onClick={() => {
            onDone(toast.id);
            toast.action?.onAction();
          }}
        >
          {toast.action.label}
        </LinkButton>
      ) : null}
    </div>
  );
}

/** The toasts in one live region at the end of the page, or in the dialog that is open over it (above.ts). */
function Toasts({ toasts, onDone }: { toasts: readonly ShownToast[]; onDone: (id: number) => void }) {
  const [region] = useState(() => {
    const live = document.createElement('div');
    live.className = 'pc-toast-region';
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    return live;
  });
  useLayoutEffect(() => {
    document.body.append(region);
    return () => region.remove();
  }, [region]);
  const newest = toasts.at(-1)?.id;
  useLayoutEffect(() => {
    if (newest !== undefined) standAbove(region);
  }, [region, newest]);
  return createPortal(
    toasts.map((toast) => <ToastView key={toast.id} toast={toast} onDone={onDone} />),
    region,
  );
}

/**
 * The kit's own words in `language` for the controls inside: for a shared package that follows its host's `language`
 * prop. KitProvider sets the language for a whole app.
 */
export function KitLanguageScope({ language, children }: { language: KitLanguage; children: ReactNode }) {
  return <KitLanguageContext.Provider value={language}>{children}</KitLanguageContext.Provider>;
}

/**
 * Wrap an app once: it holds the page's toasts (a polite live region at the bottom) and its one confirmation dialog.
 * Components below call `useKit()` for `toast(...)` and `await confirm(...)`.
 */
export function KitProvider({ children, language = 'zh' }: { children: ReactNode; language?: KitLanguage }) {
  const words = KIT_WORDS[language];
  const [toasts, setToasts] = useState<ShownToast[]>([]);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const next = useRef(0);
  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((toast) => toast.id !== id)), []);
  const kit = useMemo<Kit>(
    () => ({
      toast: (options) => {
        next.current += 1;
        const id = next.current;
        // At most three at once; the oldest goes first.
        setToasts((all) => [...all.slice(-2), { ...options, id }]);
      },
      confirm: (options) => new Promise<boolean>((resolve) => setPending({ ...options, resolve })),
    }),
    [],
  );
  const answer = (value: boolean) => {
    pending?.resolve(value);
    setPending(null);
  };
  return (
    <KitLanguageContext.Provider value={language}>
      <KitContext.Provider value={kit}>
        {children}
        <Toasts toasts={toasts} onDone={dismiss} />
        <Dialog
          open={pending !== null}
          title={pending?.title ?? ''}
          onClose={() => answer(false)}
          variant="confirm"
          role="alertdialog"
          hideClose
          footer={
            <>
              <Button kind="quiet" onClick={() => answer(false)}>
                {pending?.cancelLabel ?? words.cancel}
              </Button>
              <Button kind={pending?.danger ? 'danger' : 'primary'} data-autofocus onClick={() => answer(true)}>
                {pending?.confirmLabel ?? words.confirm}
              </Button>
            </>
          }
        >
          {pending?.body}
        </Dialog>
      </KitContext.Provider>
    </KitLanguageContext.Provider>
  );
}

/** The page's toast and confirm, from the nearest KitProvider. */
export function useKit(): Kit {
  const kit = useContext(KitContext);
  if (kit === null) throw new Error('useKit() needs a <KitProvider> above it');
  return kit;
}
