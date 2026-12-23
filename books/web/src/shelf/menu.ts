/** What can be done with a book besides reading it. */
import { button, confirmDialog, el, markInvalid, openPopover, textField, toast, type Popover } from '@ziyixi/ui-dom';
import { openDetail } from '@ziyixi/ui-charts';
import { create } from '@ziyixi/proto/protobuf';
import { BookSchema, type Book } from '@ziyixi/proto/books/ui/v1/library_pb';
import { api } from '../api.ts';
import { possible } from '../kept.ts';
import { FOLDER, folderOf, fold, isFolder, moveInto } from './arrange.ts';
import { idOf, readable, type Library } from './library.ts';
import { sizeWords } from './words.ts';

const KEPT_DAYS = 30;

export const newFolder = (): { readonly id: string; readonly title: string } => ({
  id: `${FOLDER}${crypto.randomUUID().slice(0, 18)}`,
  title: '新文件夹',
});

async function remove(library: Library, book: Book): Promise<void> {
  const sure = await confirmDialog({
    title: `删掉《${book.title}》？`,
    body: `它会离开书架，${String(KEPT_DAYS)} 天内可以在设置里找回来，划线和笔记也在。`,
    confirmLabel: '删掉',
    danger: true,
  });
  if (!sure || !(await library.change(() => api.deleteBook({ name: book.name })))) return;
  const undo = (): void => void library.change(() => api.undeleteBook({ name: book.name }));
  toast('已从书架拿掉', { action: { label: '撤销', run: undo } });
}

/** The window that changes a book's title and author. */
export function naming(library: Library, book: Book): void {
  const title = el('input', { type: 'text', maxlength: '300', 'aria-required': 'true' });
  const author = el('input', { type: 'text', maxlength: '300' });
  title.value = book.title;
  author.value = book.author;
  const wrong = el('p', { class: 'naming-wrong', role: 'alert' });
  const save = el('button', { type: 'submit', class: 'pc-btn', 'data-kind': 'primary' }, '保存');
  const form = el(
    'form',
    { class: 'naming' },
    textField(title, { label: '书名' }),
    wrong,
    textField(author, { label: '作者' }),
    el('div', { class: 'naming-foot' }, save),
  );
  const view = openDetail('改书名和作者', form);
  const check = (): boolean => {
    const empty = title.value.trim() === '';
    markInvalid(title, empty);
    wrong.textContent = empty ? '书名不能是空的' : '';
    return !empty;
  };
  title.addEventListener('input', check);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (save.disabled) return;
    if (!check()) {
      title.focus();
      return;
    }
    const named = create(BookSchema, { name: book.name, title: title.value.trim(), author: author.value.trim() });
    save.disabled = true;
    save.textContent = '正在保存';
    const send = () => api.updateBook({ book: named, updateMask: { paths: ['title', 'author'] } });
    void library.change(send).then((done) => {
      if (done) view.close();
      save.disabled = false;
      save.textContent = '保存';
    });
  });
  title.focus();
}

/** Keeps a book on this device before it was ever opened here. */
async function store(library: Library, book: Book): Promise<void> {
  toast('正在存到这台设备', { tone: 'info' });
  const done = await library.kept.keep(book);
  toast(done ? `《${book.title}》没有网络也能读了` : '没有存下来，连上网再试一次', { tone: done ? 'info' : 'danger' });
}

/** Opens the menu of a book beside its ⋯; `inFolder` shows a folder that was just made. */
export function bookMenu(library: Library, book: Book, anchor: HTMLElement, inFolder: (id: string) => void): void {
  const id = idOf(book);
  const inside = folderOf(library.items, id);
  const here = library.kept.find(id);
  let open: Popover | null = null;
  const row = (label: string, run: () => void, danger = false): HTMLElement =>
    button(
      el('span', { class: 'pc-menu-label' }, label),
      () => {
        open?.close('pick');
        run();
      },
      { class: 'pc-menu-row', role: 'menuitem', 'data-danger': danger },
    );
  const others = library.items.filter(isFolder).filter((folder) => folder.id !== inside?.id);
  const make = (): void => {
    const folder = newFolder();
    void library.arrange(fold(library.items, id, id, folder));
    inFolder(folder.id);
  };
  /** A book whose address led to no file has none to give. */
  const hasFile = book.sizeBytes > 0;
  const again = (): void => {
    void library
      .change(() => api.convertBook({ name: book.name }))
      .then((done) => {
        if (done) toast(hasFile ? '已排队重新转，现在的文字照样能读' : '正在再下载一次');
      });
  };
  const menu = el(
    'div',
    { class: 'pc-menu', role: 'menu', 'aria-label': book.title },
    row('改书名和作者', () => naming(library, book)),
    ...others.map((folder) =>
      row(`移到“${folder.title}”`, () => void library.arrange(moveInto(library.items, id, folder.id))),
    ),
    inside === null ? null : row('移出文件夹', () => void library.arrange(moveInto(library.items, id, null))),
    row('放进新文件夹', make),
    el('hr', { class: 'pc-menu-sep' }),
    here === undefined
      ? possible() && readable(book) && row('存到这台设备', () => void store(library, book))
      : row(`从这台设备拿掉（${sizeWords(here.bytes)}）`, () => void library.kept.drop(id)),
    readable(book) || book.failure !== 0 ? row(hasFile ? '重新转一次' : '再下载一次', again) : null,
    hasFile && row('下载原来的 PDF', () => location.assign(`/originals/${id}`)),
    row('删掉', () => void remove(library, book), true),
  );
  open = openPopover(anchor, menu, { align: 'end', label: book.title, onClose: () => anchor.focus() });
}
