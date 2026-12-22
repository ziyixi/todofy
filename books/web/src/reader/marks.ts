/** Highlights and notes: drawn under the text, made from a selection, changed on a card of their own. */
import { button, el, kitButton, textField, toast } from '@ziyixi/ui-dom';
import { keep, lastColour, type MarkColour } from '../device.ts';
import { hidePop, popAt, type Box } from '../pop.ts';
import { MARK_COLOURS, NOTE_MAX, QUOTE_MAX, type Mark } from '../reading.ts';
import { share } from '../text.ts';
import { firstRect, pageOf } from './geometry.ts';
import { blockIn, blocksOf, letterAt, lettersBefore, type Leaf } from './position.ts';
import type { Reader } from './reader.ts';

export const COLOUR_NAMES: Readonly<Record<MarkColour, string>> = {
  amber: '黄色',
  green: '绿色',
  blue: '蓝色',
  rose: '红色',
};
const FLASH_MS = 2600;
const OFFER_MS = 220;

const squash = (words: string): string => words.replace(/\s+/g, ' ').trim();
const quoteOf = (range: Range): string => squash(range.toString()).slice(0, QUOTE_MAX);

/** Finds a passage in a chapter by its words. */
function findQuote(text: HTMLElement, quote: string): Range | null {
  const all = text.textContent;
  let packed = '';
  const from: number[] = [];
  for (let k = 0; k < all.length; k++) {
    const letter = all[k] ?? '';
    const blank = /\s/.test(letter);
    if (blank && (packed === '' || packed.endsWith(' '))) continue;
    packed += blank ? ' ' : letter;
    from.push(k);
  }
  const at = quote === '' ? -1 : packed.indexOf(quote);
  const start = from[at];
  const end = from[at + quote.length - 1];
  if (start === undefined || end === undefined) return null;
  const range = document.createRange();
  range.setStart(...letterAt(text, start));
  range.setEnd(...letterAt(text, end + 1));
  return range;
}

/** A mark's passage: where it was made, or, in a book converted again since, where its words are now. */
function rangeOf(leaf: Leaf, mark: Mark): Range | null {
  const first = blockIn(leaf.text, mark.startBlock);
  const last = blockIn(leaf.text, mark.endBlock);
  if (first !== null && last !== null) {
    const range = document.createRange();
    range.setStart(...letterAt(first, mark.startOffset));
    range.setEnd(...letterAt(last, mark.endOffset));
    if (quoteOf(range) === mark.quote) return range;
  }
  return findQuote(leaf.text, mark.quote);
}

/** The block of the book a point lies in. */
const blockOf = (node: Node): Element | null =>
  (node instanceof Element ? node : node.parentElement)?.closest('.text [id]') ?? null;

function swatches(pick: (colour: MarkColour) => void, current: MarkColour): HTMLElement {
  return el(
    'div',
    { class: 'swatches' },
    ...MARK_COLOURS.map((colour) =>
      button('', () => pick(colour), {
        class: 'swatch',
        'data-colour': colour,
        'aria-label': COLOUR_NAMES[colour],
        'aria-pressed': String(colour === current),
      }),
    ),
  );
}

export async function copyWords(words: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(words.trim());
    toast('已复制');
  } catch {
    toast('这个浏览器不让网页复制', { tone: 'danger' });
  }
  hidePop();
}

interface Drawn {
  readonly mark: Mark;
  readonly lines: readonly Box[];
}

export class Marks {
  private readonly reader: Reader;
  private drawn: Drawn[] = [];
  private offerTimer: ReturnType<typeof setTimeout> | undefined;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  /** While a finger or the mouse is down, the selection is still being made. */
  held = false;

  constructor(reader: Reader) {
    this.reader = reader;
    reader.watch(() => this.paint());
    document.addEventListener('selectionchange', () => this.offerSoon(), { signal: reader.closed });
  }

  // ---- drawing ----------------------------------------------------------------------------------------------------

  /** The rectangles of a passage, one for each line, from the sheet's corner. */
  private lines(leaf: Leaf, range: Range): Box[] {
    const origin = leaf.sheet.getBoundingClientRect();
    const { upright, textH } = this.reader.geo;
    const lines: { left: number; top: number; width: number; height: number }[] = [];
    for (const rect of range.getClientRects()) {
      if (rect.width < 1 || rect.height < 1 || (!upright && rect.height > textH / 2)) continue;
      const next = {
        left: rect.left - origin.left,
        top: rect.top - origin.top,
        width: rect.width,
        height: rect.height,
      };
      const last = lines.at(-1);
      const middle = (box: Box): number => box.top + box.height / 2;
      const sameLine =
        last !== undefined &&
        !upright &&
        Math.abs(middle(last) - middle(next)) < Math.min(last.height, next.height) * 0.6 &&
        next.left <= last.left + last.width + 6 &&
        next.left + next.width >= last.left - 2;
      if (!sameLine) {
        lines.push(next);
        continue;
      }
      const right = Math.max(last.left + last.width, next.left + next.width);
      const bottom = Math.max(last.top + last.height, next.top + next.height);
      last.left = Math.min(last.left, next.left);
      last.top = Math.min(last.top, next.top);
      last.width = right - last.left;
      last.height = bottom - last.top;
    }
    return lines;
  }

  private bar(line: Box, colour: MarkColour | 'flash', noted = false): HTMLElement {
    const bar = el('i', { class: 'hl', 'data-colour': colour, 'data-noted': noted });
    bar.style.left = `${String(line.left - 1)}px`;
    bar.style.top = `${String(line.top)}px`;
    bar.style.width = `${String(line.width + 2)}px`;
    bar.style.height = `${String(line.height)}px`;
    return bar;
  }

  /** The marks of the open chapter; those of a book converted again since are looked for where their letters are. */
  private near(leaf: Leaf): Mark[] {
    const chapter = this.reader.text.chapters[leaf.chapter];
    if (chapter === undefined) return [];
    const inside = (letter: number): boolean => letter >= chapter.s && letter < chapter.s + chapter.n;
    return this.reader.reading.marks.filter((mark) => mark.chapter === leaf.chapter || inside(mark.letter));
  }

  paint(flash: readonly Box[] = []): void {
    const { leaf } = this.reader;
    if (leaf === null) return;
    this.drawn = this.near(leaf).flatMap((mark): Drawn[] => {
      const range = rangeOf(leaf, mark);
      return range === null ? [] : [{ mark, lines: this.lines(leaf, range) }];
    });
    const bars = this.drawn.flatMap(({ mark, lines }) =>
      lines.map((line, k) => this.bar(line, mark.colour, mark.note !== '' && k === lines.length - 1)),
    );
    leaf.marks.replaceChildren(...bars, ...flash.map((line) => this.bar(line, 'flash')));
  }

  /** Shows for a moment where the words searched for are, on the page that has them. */
  flash(block: string, words: string): void {
    const { leaf } = this.reader;
    const node = leaf === null ? null : blockIn(leaf.text, block);
    if (leaf === null || node === null) return;
    const at = node.textContent.toLowerCase().indexOf(words.trim().toLowerCase());
    if (at < 0) return;
    const range = document.createRange();
    range.setStart(...letterAt(node, at));
    range.setEnd(...letterAt(node, at + words.trim().length));
    const page = pageOf(range.getClientRects()[0] ?? firstRect(node), leaf.text, this.reader.geo);
    if (page !== this.reader.page) this.reader.show(page, false);
    this.paint(this.lines(leaf, range));
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.paint(), FLASH_MS);
  }

  /** The mark under a point of the window. */
  at(x: number, y: number): Mark | null {
    const { leaf } = this.reader;
    if (leaf === null) return null;
    const origin = leaf.sheet.getBoundingClientRect();
    const [left, top] = [x - origin.left, y - origin.top];
    const under = (box: Box): boolean =>
      left >= box.left - 2 && left <= box.left + box.width + 2 && top >= box.top - 2 && top <= box.top + box.height + 2;
    return this.drawn.find(({ lines }) => lines.some(under))?.mark ?? null;
  }

  // ---- a selection ------------------------------------------------------------------------------------------------

  /** The passage selected in the text. */
  selected(): Range | null {
    const selection = getSelection();
    const { leaf } = this.reader;
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0 || leaf === null) return null;
    const range = selection.getRangeAt(0);
    const inside = leaf.text.contains(range.commonAncestorContainer) && range.toString().trim() !== '';
    return inside ? range.cloneRange() : null;
  }

  offerSoon(): void {
    clearTimeout(this.offerTimer);
    this.offerTimer = setTimeout(() => this.offer(), OFFER_MS);
  }

  private offer(): void {
    const range = this.selected();
    if (range === null || this.held) return;
    const rects = [...range.getClientRects()].filter(
      ({ width, right, left }) => width > 1 && right > 0 && left < innerWidth,
    );
    if (rects.length === 0) return;
    const left = Math.min(...rects.map((rect) => rect.left));
    const top = Math.min(...rects.map((rect) => rect.top));
    const width = Math.max(...rects.map((rect) => rect.right)) - left;
    const height = Math.max(...rects.map((rect) => rect.bottom)) - top;
    const card = el(
      'div',
      { class: 'pick' },
      swatches((colour) => this.add(range, colour), lastColour()),
      kitButton('写笔记', () => this.add(range, lastColour(), true), { kind: 'quiet' }),
      kitButton('复制', () => void copyWords(range.toString()), { kind: 'quiet' }),
    );
    popAt({ left, top, width, height }, card, '划线');
  }

  private markOf(leaf: Leaf, range: Range, colour: MarkColour): Mark | null {
    let first = blockOf(range.startContainer);
    let last = blockOf(range.endContainer);
    if (first === null || last === null) {
      // The end of a triple click falls on the next block's edge.
      const inside = [...leaf.text.querySelectorAll('[id]')].filter(
        (node) => range.intersectsNode(node) && node.textContent.trim() !== '',
      );
      first ??= inside[0] ?? null;
      last ??= inside.at(-1) ?? null;
    }
    if (first === null || last === null) return null;
    const startOffset = first.contains(range.startContainer)
      ? lettersBefore(first, range.startContainer, range.startOffset)
      : 0;
    let endOffset = last.contains(range.endContainer)
      ? lettersBefore(last, range.endContainer, range.endOffset)
      : last.textContent.length;
    if (endOffset === 0 && first !== last) {
      last = first;
      endOffset = first.textContent.length;
    }
    const chapter = this.reader.text.chapters[leaf.chapter];
    const blocks = blocksOf(leaf.text);
    const outer = blocks.findIndex((block) => block.contains(first));
    const gone = blocks.slice(0, outer).reduce((sum, block) => sum + block.textContent.length, 0);
    const all = blocks.reduce((sum, block) => sum + block.textContent.length, 0);
    const letter = (chapter?.s ?? 0) + Math.round(share(gone + startOffset, all) * (chapter?.n ?? 0));
    const whole = document.createRange();
    whole.setStart(...letterAt(first, startOffset));
    whole.setEnd(...letterAt(last, endOffset));
    const page = Number(first.getAttribute('data-p') ?? this.reader.spot?.page ?? 0);
    return {
      id: `m-${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`,
      startBlock: first.id,
      startOffset,
      endBlock: last.id,
      endOffset,
      chapter: leaf.chapter,
      page,
      letter,
      quote: quoteOf(whole),
      note: '',
      colour,
    };
  }

  private add(range: Range, colour: MarkColour, write = false): void {
    const { leaf, reading } = this.reader;
    const mark = leaf === null ? null : this.markOf(leaf, range, colour);
    hidePop();
    if (mark === null) return;
    reading.putMark(mark);
    keep('colour', colour);
    getSelection()?.removeAllRanges();
    this.paint();
    if (write) this.edit(mark.id, true);
  }

  // ---- the card of one mark ---------------------------------------------------------------------------------------

  /** Where a mark's lines are in the window; the middle of it when its page is not open. */
  private boxOf(id: string): Box {
    const origin = this.reader.leaf?.sheet.getBoundingClientRect();
    const lines = (this.drawn.find(({ mark }) => mark.id === id)?.lines ?? [])
      .map((line) => ({ ...line, left: line.left + (origin?.left ?? 0), top: line.top + (origin?.top ?? 0) }))
      .filter(({ left, width }) => left < innerWidth && left + width > 0);
    const first = lines[0];
    const last = lines.at(-1);
    if (first === undefined || last === undefined)
      return { left: innerWidth / 2, top: innerHeight / 3, width: 0, height: 0 };
    return { left: first.left, top: first.top, width: first.width, height: last.top + last.height - first.top };
  }

  /** The card of one mark: its colour, its note, which saves itself as it is written, and a way to drop it. */
  edit(id: string, write = false): void {
    const { reading } = this.reader;
    const change = (values: Partial<Mark>): void => {
      const now = reading.mark(id);
      if (now === undefined) return;
      reading.putMark({ ...now, ...values });
      this.paint();
    };
    const mark = reading.mark(id);
    if (mark === undefined) return;
    const note = el('textarea', { rows: '3', placeholder: '写点什么', maxlength: String(NOTE_MAX) });
    note.value = mark.note;
    note.addEventListener('input', () => change({ note: note.value }));
    const drop = (): void => {
      const gone = reading.mark(id);
      hidePop();
      if (gone === undefined) return;
      reading.dropMark(gone);
      this.paint();
      const undo = (): void => {
        reading.putMark(gone);
        this.paint();
      };
      toast('划线已删掉', { action: { label: '撤销', run: undo } });
    };
    const recolour = (colour: MarkColour): void => {
      change({ colour });
      keep('colour', colour);
      hidePop();
    };
    const card = el(
      'div',
      { class: 'mark-card' },
      swatches(recolour, mark.colour),
      textField(note, { label: '笔记' }),
      el(
        'div',
        { class: 'mark-acts' },
        kitButton('复制', () => void copyWords(mark.quote), { kind: 'quiet' }),
        kitButton('删掉', drop, { kind: 'danger-quiet' }),
        kitButton('好', hidePop, { kind: 'primary' }),
      ),
    );
    popAt(this.boxOf(id), card, '这处划线');
    if (write) note.focus();
  }
}
