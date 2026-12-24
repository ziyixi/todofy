import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hidePop } from '../pop.ts';
import { lakeText } from '../test/library.ts';
import type { Text } from '../text.ts';
import { frame } from './frame.ts';
import { headingAt, jumpCard, pageForm } from './jump.ts';
import type { Reader } from './reader.ts';

const input = (root: ParentNode): HTMLInputElement => root.querySelector('input') ?? expect.unreachable();
const type = (root: ParentNode, value: string): void => {
  input(root).value = value;
  input(root).dispatchEvent(new Event('input'));
};
const submit = (root: ParentNode): boolean | undefined =>
  root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(hidePop);

it.each([
  // The first two pages of the file have no number; pages past the last one lead to the last.
  ['a book with pages before the text', lakeText, '1 到 10', { '1': 3, '10': 12, '99': 12 }],
  ['a piece of a journal', { ...lakeText, offset: -138 }, '139 到 150', { '139': 1, '145': 7, '7': 1 }],
  ['a book without numbers', { ...lakeText, offset: 40 }, '1 到 12', { '7': 7 }],
])('the field takes the numbers printed in %s', (_, text, holds, wanted) => {
  const go = vi.fn();
  const root = document.createElement('div');
  root.append(pageForm(text, go));
  expect(input(root).placeholder).toBe(holds);
  for (const [number, page] of Object.entries(wanted)) {
    type(root, number);
    submit(root);
    expect(go).toHaveBeenLastCalledWith(page);
  }
  go.mockClear();
  for (const nothing of ['', '0', '-3']) {
    type(root, nothing);
    submit(root);
  }
  expect(go).not.toHaveBeenCalled();
});

it('the card says what a page is about, goes there and closes', () => {
  const goPage = vi.fn(() => Promise.resolve());
  jumpCard({ text: lakeText, frame: frame(), spot: { page: 1 }, goPage } as unknown as Reader);
  const card = document.querySelector<HTMLElement>('.jump') ?? expect.unreachable();
  const about = (): string | undefined => card.querySelector('.jump-where')?.textContent;
  expect(document.activeElement).toBe(input(card));
  expect(about()).toBe('One');
  type(card, '6');
  expect(about()).toBe('Two');
  submit(card);
  expect(goPage).toHaveBeenCalledExactlyOnceWith(8);
  expect(document.querySelector('.jump')).toBeNull();
});

it('the card gives the focus back to the button that opened it', () => {
  const parts = frame();
  document.body.append(parts.root);
  jumpCard({ text: lakeText, frame: parts, spot: null } as unknown as Reader);
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(document.querySelector('.jump')).toBeNull();
  expect(document.activeElement).toBe(parts.quick.jump);
});

it('a page is about its first heading, or the one before it', () => {
  const toc = ([5, 7, 7] as const).map((page, k) => [1, `H${String(k)}`, 0, `b${String(k)}`, page, k * 10]);
  const text = { ...lakeText, toc } as unknown as Text;
  expect([1, 5, 6, 7, 9].map((page) => headingAt(text, page))).toEqual(['', 'H0', 'H0', 'H1', 'H2']);
});
