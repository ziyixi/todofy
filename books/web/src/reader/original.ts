/** The page as it was printed, beside the text on a wide screen and over it on a phone. */
import { el, kitButton, kitIconButton, toast } from '@ziyixi/ui-dom';
import { sign } from '../icons.ts';
import { clamp, pagePicture, printed } from '../text.ts';
import type { Reader } from './reader.ts';

/** On a window this wide it stands beside the text. */
export const WIDE = '(min-width: 900px)';

export class Original {
  private readonly reader: Reader;
  private readonly root: HTMLElement;
  private readonly number = el('b');
  private readonly image = el('img', { alt: '' });
  private readonly sheet: HTMLElement;
  private readonly earlier: HTMLButtonElement;
  private readonly later: HTMLButtonElement;
  private page = 0;

  constructor(reader: Reader) {
    this.reader = reader;
    this.earlier = kitIconButton(sign('back'), '前一页', () => this.open(this.page - 1));
    this.later = kitIconButton(sign('next'), '后一页', () => this.open(this.page + 1));
    this.sheet = el(
      'div',
      { class: 'original-page', tabindex: '0', role: 'region', 'aria-label': '原书这一页' },
      this.image,
    );
    this.root = el(
      'aside',
      { class: 'original', 'aria-label': '原书', hidden: true },
      el(
        'header',
        {},
        this.earlier,
        this.number,
        this.later,
        kitButton('从这页读', () => this.readHere(), { size: 's' }),
        kitIconButton(sign('close'), '关上原页', () => this.close()),
      ),
      this.sheet,
    );
    reader.frame.root.append(this.root);
    reader.frame.tools.original.addEventListener('click', () => this.toggle());
    reader.frame.quick.original.addEventListener('click', () => this.toggle());
    this.image.addEventListener('load', () => this.image.classList.remove('waiting'));
    this.image.addEventListener('error', () => {
      if (!this.root.hidden) toast('这一页的照片没有打开，检查一下网络', { tone: 'danger' });
    });
    this.sheet.addEventListener('click', (event) => this.zoom(event));
    // Beside the text the picture follows the reading.
    reader.watch(() => {
      const page = this.reader.spot?.page ?? 0;
      if (!this.root.hidden && matchMedia(WIDE).matches && page > 0 && page !== this.page) this.open(page);
    });
  }

  private toggle(): void {
    if (this.root.hidden) this.open(this.reader.spot?.page ?? 1);
    else this.close();
  }

  private open(page: number): void {
    const { text, frame } = this.reader;
    this.page = clamp(page, 1, text.pages);
    const number = printed(text, this.page);
    this.number.textContent = number === null ? `第 ${String(this.page)} 张` : `原书第 ${String(number)} 页`;
    this.earlier.disabled = this.page <= 1;
    this.later.disabled = this.page >= text.pages;
    this.root.hidden = false;
    frame.root.dataset['original'] = 'open';
    frame.tools.original.setAttribute('aria-pressed', 'true');
    this.image.classList.add('waiting');
    this.image.alt = this.number.textContent;
    this.image.src = pagePicture(text, this.page);
    this.sheet.scrollTo(0, 0);
    if (this.page < text.pages) new Image().src = pagePicture(text, this.page + 1);
  }

  close(): void {
    this.root.hidden = true;
    delete this.reader.frame.root.dataset['original'];
    delete this.root.dataset['large'];
    this.reader.frame.tools.original.setAttribute('aria-pressed', 'false');
  }

  /** Larger around the point pressed, and small again. */
  private zoom(event: MouseEvent): void {
    const { sheet } = this;
    const box = sheet.getBoundingClientRect();
    const x = (event.clientX - box.left + sheet.scrollLeft) / sheet.scrollWidth;
    const y = (event.clientY - box.top + sheet.scrollTop) / sheet.scrollHeight;
    this.root.toggleAttribute('data-large');
    sheet.scrollTo(x * sheet.scrollWidth - box.width / 2, y * sheet.scrollHeight - box.height / 2);
  }

  private readHere(): void {
    const { page } = this;
    if (!matchMedia(WIDE).matches) this.close();
    void this.reader.goPage(page);
  }
}
