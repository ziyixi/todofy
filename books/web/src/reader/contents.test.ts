import { el } from '@ziyixi/ui-dom';
import { expect, it, vi } from 'vitest';
import { lakeText } from '../test/library.ts';
import { contentsPanel } from './contents.ts';
import { frame } from './frame.ts';
import type { Marks } from './marks.ts';
import { Panels, type PanelContext } from './panels.ts';

it('the contents open where the reader is', () => {
  const root = document.createElement('div');
  const tools = Object.fromEntries(
    ['contents', 'search', 'notes', 'setting'].map((name) => [name, document.createElement('button')]),
  );
  const reading = { marks: [], spans: [] };
  const quick = { contents: document.createElement('button') };
  // Its letter is counted on the sheet and may lie before the heading's own: the block says where the reader is.
  const reader = { text: lakeText, spot: { block: 'b2', letter: 39 }, reading, frame: { root, tools, quick } };
  const panels = new Panels({ ...reader, closed: new AbortController().signal } as never, {} as Marks, () => undefined);
  // jsdom has no layout to scroll in.
  Element.prototype.scrollIntoView = function (this: Element): void {
    expect(this.textContent).toContain('Two');
    const body = this.closest('.panel-body') ?? expect.unreachable();
    body.scrollTop = 500;
  };
  quick.contents.click();
  expect(panels.open).toBe('contents');
  expect(root.querySelector('.panel-body')?.scrollTop).toBe(500);
});

it('the contents show the end of the chapter on the pages of its footnotes', () => {
  // jsdom has no layout to scroll in.
  Element.prototype.scrollIntoView = vi.fn();
  const text = document.createElement('div');
  // The note is from the first paragraph; the text goes on to a list.
  text.append(el('ul', {}, el('li', { id: 'b2' })), el('section', { class: 'notes' }, el('p', { id: 'b1' })));
  const body = document.createElement('div');
  const reader = { text: lakeText, leaf: { text }, spot: { block: 'b1' }, reading: { marks: [], spans: [] } };
  contentsPanel(body, { reader } as unknown as PanelContext);
  expect(body.querySelector('[aria-current]')?.textContent).toContain('Two');
});

it('Escape closes the panel, then the bars, and the focus goes back to the button that opened them', () => {
  const parts = frame();
  document.body.append(parts.root);
  const closing = new AbortController();
  const bars = vi.fn();
  const reader = { text: lakeText, frame: parts, closed: closing.signal, spot: null, leaf: null };
  const panels = new Panels({ ...reader, reading: { marks: [], spans: [] } } as never, {} as Marks, bars);
  const escape = (): void => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };
  parts.root.toggleAttribute('data-bars', true);
  parts.quick.contents.click();
  escape();
  expect(panels.open).toBeNull();
  expect(bars).not.toHaveBeenCalled();
  escape();
  closing.abort();
  expect(bars).toHaveBeenCalledExactlyOnceWith(false);
  expect(document.activeElement).toBe(parts.quick.menu);
});

it('the contents of a book without headings are the way to a page', () => {
  const body = document.createElement('div');
  contentsPanel(body, { reader: { text: { ...lakeText, toc: [] } } } as unknown as PanelContext);
  expect(body.querySelector('input')?.placeholder).toBe('1 到 10');
  expect(body.textContent).toContain('没有认出标题');
});

it('the contents fill the ring of each section with as much of it as was read', () => {
  // jsdom has no layout to scroll in.
  Element.prototype.scrollIntoView = vi.fn();
  const body = document.createElement('div');
  const reader = {
    text: lakeText,
    spot: null,
    reading: {
      marks: [],
      spans: [
        [0, 40],
        [40, 55],
      ],
    },
  };
  contentsPanel(body, { reader } as unknown as PanelContext);
  const rings = [...body.querySelectorAll<HTMLElement>('.ring')].map((ring) => ring.style.getPropertyValue('--read'));
  // The style makes percentages of plain numbers (reader.css).
  expect(rings).toEqual(['100', '25']);
});
