import { useEffect, useEffectEvent, useRef, type MouseEvent, type ReactNode, type TouchEvent } from 'react';
import { X } from 'lucide-react';
import { closeOnBack, onScrimPress } from '@ziyixi/ui-kit/plain';
import { isPhone } from '../phone';

/** How far a sheet's header must be pulled down before a release closes it. */
export const SHEET_DISMISS = 110;
/** How long after opening a press that continues a double click still belongs to the click that opened it. */
const DOUBLE_CLICK_MS = 600;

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
  const openedAt = useRef(0);
  /**
   * A double click whose first click opened the dialog (a Plan or Focus title) lands its second press and click on
   * the dialog: on the backdrop it would close it, on a control it would write. Those are swallowed.
   */
  const swallowSecondClick = (event: MouseEvent) => {
    if (event.detail > 1 && performance.now() - openedAt.current < DOUBLE_CLICK_MS) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const dismiss = useEffectEvent(() => onClose());
  useEffect(() => {
    // Closing returns focus to whatever opened the dialog, so the keyboard keeps its place.
    const opener = document.activeElement;
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    openedAt.current = performance.now();
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const stop = onScrimPress(dialog, () => dismiss());
    const release = closeOnBack(() => dismiss());
    return () => {
      stop();
      release();
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`dialog ${className}`}
      aria-label={title}
      onCancel={(event) => {
        // React passes a nested dialog's cancel (a confirm card's Escape) up the tree: only this dialog's own closes it.
        // Its host closes it, which may first save what it holds.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        // A second Escape in a row closes the element without asking: it shows again until its host closes it.
        const dialog = event.currentTarget;
        if (event.target !== dialog || dialog.open || !dialog.isConnected) return;
        dialog.showModal();
        onClose();
      }}
      onClickCapture={swallowSecondClick}
      onMouseDownCapture={swallowSecondClick}
      onKeyDownCapture={(event) => {
        // Escape dismisses the popup first, without cancelling its native parent dialog.
        if (
          event.key === 'Escape' &&
          !event.nativeEvent.isComposing &&
          event.keyCode !== 229 &&
          event.currentTarget.querySelector('[data-popup-open]')
        )
          event.preventDefault();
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
