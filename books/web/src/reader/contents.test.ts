import { expect, it, vi } from 'vitest';
import { lakeText } from '../test/library.ts';
import { contentsPanel } from './contents.ts';
import type { Marks } from './marks.ts';
import { Panels, type PanelContext } from './panels.ts';

it('the contents open where the reader is', () => {
  const root = document.createElement('div');
  const tools = Object.fromEntries(
    ['contents', 'search', 'notes', 'setting'].map((name) => [name, document.createElement('button')]),
  );
  const reading = { marks: [], spans: [] };
  const reader = { text: lakeText, spot: { block: 'b2', letter: 60 }, reading, frame: { root, tools } };
  const panels = new Panels({ ...reader, closed: new AbortController().signal } as never, {} as Marks, () => undefined);
  // jsdom has no layout to scroll in.
  Element.prototype.scrollIntoView = function (this: Element): void {
    expect(this.textContent).toContain('Two');
    const body = this.closest('.panel-body') ?? expect.unreachable();
    body.scrollTop = 500;
  };
  tools['contents']?.click();
  expect(panels.open).toBe('contents');
  expect(root.querySelector('.panel-body')?.scrollTop).toBe(500);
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
