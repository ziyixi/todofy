import { useEffect, useRef, type ReactNode, type TouchEvent } from 'react';
import { X } from 'lucide-react';
import { isPhone } from '../phone';

/** How far a sheet's header must be pulled down before a release closes it. */
export const SHEET_DISMISS = 110;

// feature: phone.details-sheet
/**
 * On a phone (phone.css) a dialog is a bottom sheet: a finger on its header pulls it down, and a release past
 * SHEET_DISMISS closes it as the close button would; a shorter pull springs back. Wider windows ignore the gesture.
 */
function useSheetDrag(onClose: () => void) {
  const sheet = useRef<{ dialog: HTMLDialogElement; start: number; offset: number } | null>(null);
  const place = (value: number) => {
    const drag = sheet.current;
    if (!drag) return;
    drag.offset = value;
    drag.dialog.style.transform = value ? `translateY(${value}px)` : '';
    drag.dialog.classList.toggle('is-dragging', value > 0);
  };
  const onTouchEnd = () => {
    const drag = sheet.current;
    if (!drag) return;
    const close = drag.offset >= SHEET_DISMISS;
    place(0);
    sheet.current = null;
    if (close) onClose();
  };
  return {
    onTouchStart: (event: TouchEvent<HTMLElement>) => {
      const touch = event.touches[0];
      const dialog = event.currentTarget.closest('dialog');
      if (!isPhone() || !dialog || event.touches.length !== 1 || !touch) return;
      if ((event.target as Element).closest('button')) return;
      sheet.current = { dialog, start: touch.clientY, offset: 0 };
    },
    onTouchMove: (event: TouchEvent<HTMLElement>) => {
      const touch = event.touches[0];
      if (sheet.current && touch) place(Math.max(0, touch.clientY - sheet.current.start));
    },
    onTouchEnd,
    onTouchCancel: onTouchEnd,
  };
}

export function Dialog({
  title,
  onClose,
  children,
  className = '',
  heading,
  actions,
}: {
  /** The dialog's name; its header shows it unless `heading` takes its place. */
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** What the header shows instead of the title (task details: where the task sits). */
  heading?: ReactNode;
  /** Buttons before Close (task details: More actions). */
  actions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const drag = useSheetDrag(onClose);
  useEffect(() => {
    // Closing returns focus to whatever opened the dialog, so the keyboard keeps its place.
    const opener = document.activeElement;
    ref.current?.showModal();
    const dialog = ref.current;
    dialog?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- A click on the backdrop closes the modal dialog; Escape closes it through the native cancel event.
    <dialog
      ref={ref}
      className={`dialog ${className}`}
      aria-label={title}
      onCancel={onClose}
      onKeyDownCapture={(event) => {
        // Escape dismisses the popup first, without cancelling its native parent dialog.
        if (
          event.key === 'Escape' &&
          !event.nativeEvent.isComposing &&
          event.currentTarget.querySelector('[data-popup-open]')
        )
          event.preventDefault();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div className="dialog-content">
        <header className="dialog-header" {...drag}>
          <span className="sheet-grabber" aria-hidden="true" />
          {heading ?? <h2>{title}</h2>}
          {actions}
          <button className="icon-button" aria-label="Close dialog" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
