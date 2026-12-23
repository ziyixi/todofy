/**
 * The kit's toast for plain DOM, the React kit's own (`useKit().toast`): a frosted `.pc-toast` in the page's
 * `.pc-toast-region` (a polite live region at the bottom), with an icon by its tone (done, alert, info), the message,
 * and at most one action (撤销, 重试) drawn as the kit's text button. One toast at a time: a new one replaces it. While a
 * dialog is open the region stands in it, so that what became of a press in the dialog can be read.
 */
import { standAbove, TOAST_ACTION_MS, TOAST_MS } from '@ziyixi/ui-kit/plain';
import { el, kitLink } from './dom.ts';
import { kitIcon } from './popover.ts';

export { TOAST_ACTION_MS, TOAST_MS };

/** What a toast says: ok (done, the default), info (a hint, what to do first) or danger (a failure). */
export type ToastTone = 'ok' | 'info' | 'danger';

export interface ToastOptions {
  /** One action (撤销, 重试); the toast closes when it runs. */
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly tone?: ToastTone;
}

const ICONS = { ok: 'done', info: 'info', danger: 'alert' } as const;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let made: HTMLElement | null = null;

/** The page's toast region (#toast), placed once at the end of the page; `toast()` shows its toasts there. */
export function toastRegion(): HTMLDivElement {
  const region = el('div', { id: 'toast', class: 'pc-toast-region', role: 'status', 'aria-live': 'polite' });
  made = region;
  return region;
}

/** Shows `message` in the page's toast region (#toast) until it times out or its action runs. */
export function toast(message: string, options: ToastOptions = {}): void {
  // Between a dialog's removal and its close event the region is out of the page with it.
  const region = document.getElementById('toast') ?? made;
  if (region === null) return;
  standAbove(region);
  clearTimeout(toastTimer);
  const { action, tone = 'ok' } = options;
  const close = () => {
    clearTimeout(toastTimer);
    region.replaceChildren();
  };
  region.replaceChildren(
    el(
      'div',
      { class: 'pc-toast', 'data-tone': tone === 'ok' ? false : tone },
      kitIcon(ICONS[tone]),
      el('span', {}, message),
      action === undefined
        ? null
        : kitLink(action.label, () => {
            close();
            action.run();
          }),
    ),
  );
  toastTimer = setTimeout(close, action === undefined ? TOAST_MS : TOAST_ACTION_MS);
}
