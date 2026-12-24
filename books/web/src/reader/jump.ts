/** To a page by its number: a field of the contents, and the card that the page's number under the text opens. */
import { el, textField } from '@ziyixi/ui-dom';
import { hidePop, popAt } from '../pop.ts';
import { clamp, printedPages, type Text } from '../text.ts';
import type { Reader } from './reader.ts';

/** How wide the card is (reader.css). */
const CARD = 300;

/** What a page of the file is about: the first heading on it, or else the last one before; empty when there is none. */
export function headingAt({ toc }: Text, page: number): string {
  const heading = toc.find((each) => each[4] === page) ?? toc.findLast((each) => each[4] < page);
  return heading?.[1] ?? '';
}

/** A field for the number of a page; `go` gets the page of the file. `said` hears of every number typed, or of none. */
export function pageForm(
  text: Text,
  go: (page: number) => void,
  said?: (page: number | null) => void,
): HTMLFormElement {
  // Where nobody knows the printed numbers, the pages of the file are counted.
  const [first, last] = printedPages(text) ?? [1, text.pages];
  const offset = printedPages(text) === null ? 0 : text.offset;
  const input = el('input', {
    type: 'number',
    inputmode: 'numeric',
    min: String(first),
    max: String(last),
    placeholder: `${String(first)} 到 ${String(last)}`,
  });
  const page = (): number | null => {
    const number = Math.round(Number(input.value));
    return input.value === '' || number < 1 ? null : clamp(number, first, last) + offset;
  };
  const form = el(
    'form',
    { class: 'page-form', novalidate: true },
    textField(input, { label: '去原书的哪一页' }),
    el('button', { type: 'submit', class: 'pc-btn' }, '去'),
  );
  input.addEventListener('input', () => said?.(page()));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const wanted = page();
    if (wanted !== null) go(wanted);
  });
  return form;
}

/** The card: a number, and what that page is about. */
export function jumpCard(reader: Reader): void {
  const { text, frame } = reader;
  const where = el('p', { class: 'jump-where', 'aria-live': 'polite' });
  const say = (page: number | null): void => {
    where.textContent = headingAt(text, page ?? reader.spot?.page ?? 0);
  };
  const form = pageForm(
    text,
    (page) => {
      hidePop();
      void reader.goPage(page);
    },
    say,
  );
  say(null);
  const box = frame.quick.jump.getBoundingClientRect();
  // The keys a phone puts on the screen cover its lower half.
  const keys = matchMedia('(pointer: coarse)').matches;
  const at = keys ? { left: (innerWidth - CARD) / 2, top: innerHeight * 0.16, width: 0, height: 0 } : box;
  popAt(at, el('div', { class: 'jump' }, form, where), '去第几页', (reason) => {
    if (reason !== 'outside' && document.activeElement === document.body)
      frame.quick.jump.focus({ preventScroll: true });
  });
  form.querySelector('input')?.focus();
}
