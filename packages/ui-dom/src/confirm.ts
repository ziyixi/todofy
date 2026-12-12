/**
 * The kit's confirmation for plain DOM (never the browser's confirm window): the React kit's small glass dialog on
 * the browser's own modal <dialog>, focus on the confirming button. Escape, 取消 and a press on the scrim answer no.
 */
import { KIT_WORDS, type KitLanguage } from '@ziyixi/ui-kit/plain';
import { kitId } from './select.ts';

export interface ConfirmOptions {
  /** The question (删除“水壶价格”？). */
  readonly title: string;
  /** What follows from yes, under the question. */
  readonly body?: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** The confirming button is red (deleting, discarding). */
  readonly danger?: boolean;
  readonly language?: KitLanguage;
}

function kitButton(text: string, kind: 'quiet' | 'primary' | 'danger'): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pc-btn';
  button.dataset['kind'] = kind;
  button.textContent = text;
  return button;
}

/** Asks `options.title`; true once the owner confirms, false for any other way out. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  const words = KIT_WORDS[options.language ?? 'zh'];
  const id = kitId();
  const dialog = document.createElement('dialog');
  dialog.className = 'pc-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.dataset['variant'] = 'confirm';
  dialog.setAttribute('aria-labelledby', `${id}-title`);
  const head = document.createElement('header');
  head.className = 'pc-dialog-head';
  const title = document.createElement('h2');
  title.className = 'pc-dialog-title';
  title.id = `${id}-title`;
  title.textContent = options.title;
  head.append(title);
  const body = document.createElement('div');
  body.className = 'pc-dialog-body';
  if (options.body !== undefined) body.textContent = options.body;
  const cancel = kitButton(options.cancelLabel ?? words.cancel, 'quiet');
  const confirm = kitButton(options.confirmLabel ?? words.confirm, options.danger === true ? 'danger' : 'primary');
  const foot = document.createElement('footer');
  foot.className = 'pc-dialog-foot';
  foot.append(cancel, confirm);
  dialog.append(head, body, foot);
  const opener = document.activeElement;
  return new Promise<boolean>((resolve) => {
    const answer = (yes: boolean) => {
      dialog.close();
      dialog.remove();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
      resolve(yes);
    };
    confirm.addEventListener('click', () => answer(true));
    cancel.addEventListener('click', () => answer(false));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      answer(false);
    });
    // A press on the scrim lands on the <dialog> itself (its content fills the box).
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) answer(false);
    });
    document.body.append(dialog);
    dialog.showModal();
    confirm.focus();
  });
}

/**
 * Asks a message that is a question and what follows from yes in one ("断开 Dropbox？之后的新记录不再上传。"): up to its
 * first question mark is the dialog's title, the rest its body.
 */
export function confirmMessage(
  message: string,
  options: Omit<ConfirmOptions, 'title' | 'body'> = {},
): Promise<boolean> {
  const match = /^[^？?]*[？?]/u.exec(message);
  const title = match?.[0] ?? message;
  const body = message.slice(title.length).trim();
  return confirmDialog({ ...options, title, ...(body === '' ? {} : { body }) });
}
