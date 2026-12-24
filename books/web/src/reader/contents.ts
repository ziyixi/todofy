/** The contents: a list that opens where the reader is, or the book as a map; and a way to a printed page. */
import { button, el, kitIconButton, segmented } from '@ziyixi/ui-dom';
import { bookMap, sections, type Section } from '../charts/map.ts';
import { sign } from '../icons.ts';
import { blockNumber, covered, printed } from '../text.ts';
import { pageForm } from './jump.ts';
import type { PanelContext } from './panels.ts';
import { blockIn } from './position.ts';
import type { Reader } from './reader.ts';

/** A longer list opens one branch at a time. */
const LONG = 70;

let view: 'list' | 'map' = 'list';

/** The block of the text the reader is at: on the pages of a chapter's footnotes its last one, not where they are from. */
function blockHere({ spot, leaf }: Reader): string {
  const block = spot?.block ?? '';
  const last = leaf && blockIn(leaf.text, block)?.closest('.notes')?.previousElementSibling;
  return last?.id || ([...(last?.querySelectorAll('[id]') ?? [])].at(-1)?.id ?? block);
}

/** The section a block stands in, with those above it. */
function pathTo(root: Section, block: string): ReadonlySet<Section> {
  const path = new Set<Section>();
  for (let at: Section | undefined = root; at !== undefined;) {
    path.add(at);
    at = at.children.findLast((child) => blockNumber(child.block) <= blockNumber(block));
  }
  return path;
}

function tree(context: PanelContext): HTMLElement {
  const { reader, leave } = context;
  const { text } = reader;
  const root = sections(text);
  const path = pathTo(root, blockHere(reader));
  const here = [...path].at(-1);
  const folds = text.toc.length > LONG;

  const line = (section: Section): HTMLElement => {
    const page = printed(text, section.page);
    const ring = el('i', { class: 'ring', 'aria-hidden': 'true' });
    // A plain number: the style makes the percentage.
    ring.style.setProperty('--read', String(Math.round(covered(reader.reading.spans, section.from, section.to) * 100)));
    const go = button(el('span', {}, section.title), () => leave(() => reader.goBlock(section.block)), {
      class: 'toc-go',
      'aria-current': section === here && 'location',
    });
    go.append(ring, el('small', {}, page === null ? '' : String(page)));
    const item = el('li', {}, go);
    if (section.children.length === 0) return item;
    const under = el('ol', { hidden: folds && !path.has(section) });
    const grow = (): void => {
      if (under.childElementCount === 0) under.append(...section.children.map(line));
    };
    if (!under.hidden) grow();
    if (folds) {
      const fold = kitIconButton(
        sign('next'),
        `${section.title} 的小节`,
        () => {
          under.hidden = !under.hidden;
          fold.setAttribute('aria-expanded', String(!under.hidden));
          grow();
        },
        { size: 's', class: 'toc-fold', 'aria-expanded': String(!under.hidden) },
      );
      item.prepend(fold);
    }
    item.append(under);
    return item;
  };
  return el('ol', { class: 'toc', 'data-folds': folds }, ...root.children.map(line));
}

export function contentsPanel(body: HTMLElement, context: PanelContext): void {
  const { reader, leave, again } = context;
  const form = pageForm(reader.text, (page) => leave(() => reader.goPage(page)));
  if (reader.text.toc.length === 0) {
    const none = '这本书里没有认出标题。可以按页码去，或者拖页面下面的进度条。';
    body.replaceChildren(form, el('p', { class: 'quiet' }, none));
    return;
  }
  const choice = segmented<'list' | 'map'>(
    '看法',
    [
      ['list', '目录'],
      ['map', '地图'],
    ],
    view,
    (next) => {
      view = next;
      again();
    },
  );
  if (view === 'map') {
    const host = el('div');
    body.replaceChildren(
      choice,
      el('p', { class: 'quiet' }, '方块越高，那一节越长。蓝色是读过的，彩色细线是划线。'),
      host,
    );
    const { marks, spans } = reader.reading;
    const state = { marks, spans, letter: reader.spot?.letter ?? 0 };
    bookMap(host, reader.text, state, (block) => leave(() => reader.goBlock(block)));
    return;
  }
  const list = tree(context);
  body.replaceChildren(choice, form, list);
  list.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
}
