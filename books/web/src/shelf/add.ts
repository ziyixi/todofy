/** The ways a book comes to the shelf: files of this device, or a web address the shelf fetches the file from. */
import { button, el, markInvalid, openPopover, textField, toast, type Popover } from '@ziyixi/ui-dom';
import { openDetail } from '@ziyixi/ui-charts';
import { create } from '@ziyixi/proto/protobuf';
import { BookSchema } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api, ApiError } from '../api.ts';
import type { Library } from './library.ts';

/** Puts a book on the shelf whose file the shelf fetches; the same address is the same book. */
async function bring(library: Library, address: string): Promise<void> {
  const book = await api.createBook({ book: create(BookSchema, { sourceUri: address }) });
  if (library.shelved.some(({ name }) => name === book.name))
    toast(`《${book.title}》已经在书架上了`, { tone: 'info' });
  await library.load();
}

/** The window that asks for the address. */
function asking(library: Library): void {
  const field = el('input', { type: 'text', inputmode: 'url', autocomplete: 'off', maxlength: '2000', required: true });
  const why = el('span', { class: 'pc-error', role: 'alert', hidden: true });
  const form = el(
    'form',
    { class: 'naming' },
    textField(field, { label: '网址', hint: '能直接打开 PDF 的网址。arXiv 的论文页和 GitHub 的文件页也行。' }),
    why,
    el(
      'div',
      { class: 'naming-foot' },
      el('button', { type: 'submit', class: 'pc-btn', 'data-kind': 'primary' }, '加到书架'),
    ),
  );
  const view = openDetail('用网址加一本书', form);
  /** Says under the field why there is no book; empty once it changed. */
  const refuse = (words: string): void => {
    markInvalid(field, words !== '');
    why.textContent = words;
    why.hidden = words === '';
  };
  field.addEventListener('input', () => refuse(''));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const address = field.value.trim();
    if (!/^[^\s.]+\.\S+$/.test(address)) {
      refuse('这不像一个网址');
      return;
    }
    bring(library, address).then(
      () => view.close(),
      (error: unknown) => refuse(error instanceof ApiError ? error.message : '没有连上书架，再试一次'),
    );
  });
  field.focus();
}

/** Opens the choice beside the button that adds a book; `pick` opens the device's own window for files. */
export function addMenu(library: Library, anchor: HTMLElement, pick: () => void): void {
  let open: Popover | null = null;
  const row = (label: string, run: () => void): HTMLElement =>
    button(
      el('span', { class: 'pc-menu-label' }, label),
      () => {
        open?.close('pick');
        run();
      },
      { class: 'pc-menu-row', role: 'menuitem' },
    );
  const menu = el(
    'div',
    { class: 'pc-menu', role: 'menu', 'aria-label': '添加书' },
    row('选这台设备上的 PDF', pick),
    row('用网址加', () => asking(library)),
  );
  open = openPopover(anchor, menu, { align: 'end', label: '添加书', onClose: () => anchor.focus() });
}
