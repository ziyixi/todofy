import { useEffect, useEffectEvent, useId, useRef, type ReactNode } from 'react';
import { closeOnBack } from './back.ts';
import { IconButton } from './Button.tsx';
import { KitIcon } from './icons.tsx';
import { onScrimPress } from './scrim.ts';
import { useKitWords } from './words.ts';

export interface DialogProps {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** The actions row (Cancel / Save), right-aligned. */
  footer?: ReactNode;
  /** l: a wide editor (820 px); m (default): 560 px. */
  size?: 'm' | 'l';
  /** Hide the ✕ (a confirmation answers with its buttons). */
  hideClose?: boolean;
  /** Only the buttons of `footer` close it: no ✕, and Escape, a back gesture and the scrim do nothing. */
  buttonsOnly?: boolean;
  /** A small glass card for a yes/no question. */
  variant?: 'confirm';
  /** Element role: alertdialog for a question that needs an answer. */
  role?: 'dialog' | 'alertdialog';
}

/**
 * A modal dialog on the browser's own <dialog> (focus stays inside, the page behind is inert). Escape, the ✕, a press on
 * the scrim and the browser's Back close it, unless `buttonsOnly`; closing returns focus to whatever opened it. The first
 * element marked `data-autofocus` takes focus.
 */
export function Dialog(props: DialogProps) {
  const { open, title, onClose, children, footer, size, hideClose, buttonsOnly = false, variant, role } = props;
  const words = useKitWords();
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const askedToClose = () => {
    if (!buttonsOnly) onClose();
  };
  const dismiss = useEffectEvent(askedToClose);
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const opener = document.activeElement;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const stop = onScrimPress(dialog, () => dismiss());
    const closed = closeOnBack(() => dismiss());
    return () => {
      stop();
      closed();
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <dialog
      ref={ref}
      className="pc-dialog"
      role={role}
      data-size={size === 'l' ? 'l' : undefined}
      data-variant={variant}
      aria-labelledby={`${id}-title`}
      // The browser closes a dialog by itself at the second Escape, whatever onCancel says, but not one that says this.
      closedby={buttonsOnly ? 'none' : undefined}
      onCancel={(event) => {
        event.preventDefault();
        askedToClose();
      }}
    >
      <header className="pc-dialog-head">
        <h2 className="pc-dialog-title" id={`${id}-title`}>
          {title}
        </h2>
        {hideClose || buttonsOnly ? null : (
          <IconButton label={words.close} icon={<KitIcon name="close" />} size="s" onClick={onClose} />
        )}
      </header>
      <div className="pc-dialog-body">{children}</div>
      {footer === undefined ? null : <footer className="pc-dialog-foot">{footer}</footer>}
    </dialog>
  );
}
