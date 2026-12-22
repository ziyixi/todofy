/** A book as a map: each chapter a tile as high as it is long, its sections, what was read and the marks along its foot. */
import { max } from 'd3-array';
import { scaleLinear, scaleSqrt } from 'd3-scale';
import { select } from 'd3-selection';
import { draw } from '@ziyixi/ui-charts';
import { button, el, kitButton } from '@ziyixi/ui-dom';
import type { Mark } from '../reading.ts';
import { covered, printed, type Span, type Text } from '../text.ts';

/** A heading with what stands under it. */
export interface Section {
  readonly title: string;
  readonly level: number;
  readonly block: string;
  readonly page: number;
  readonly from: number;
  to: number;
  readonly parent: Section | null;
  readonly children: Section[];
}

/** Words before the first section that belong to the chapter itself, when there are this many. */
const LEAD = 200;
const PIECES = 60;
/** A contents list longer than this opens where the reader is. */
const LONG = 60;

/** The contents as a tree, each heading reaching to the next one of its rank. */
export function sections(text: Text): Section {
  const root: Section = {
    title: '全书',
    level: 0,
    block: '',
    page: 0,
    from: 0,
    to: text.n,
    parent: null,
    children: [],
  };
  let open = root;
  for (const [level, title, , block, page, from] of text.toc) {
    while (open.parent !== null && open.level >= level) open = open.parent;
    const section: Section = { title, level, block, page, from, to: text.n, parent: open, children: [] };
    open.children.push(section);
    open = section;
  }
  const close = (section: Section): void => {
    section.children.forEach((child, k) => {
      child.to = section.children[k + 1]?.from ?? section.to;
      close(child);
    });
  };
  close(root);
  return root;
}

/** The section's parts, with the words before the first one as a part of their own. */
function partsOf(section: Section): readonly Section[] {
  const first = section.children[0];
  if (first === undefined || first.from - section.from <= LEAD) return section.children;
  const { block, page, from, level } = section;
  const lead: Section = {
    title: '开头',
    level: level + 1,
    block: block || first.block,
    page,
    from,
    to: first.from,
    parent: section,
    children: [],
  };
  return [lead, ...section.children];
}

export interface MapState {
  readonly spans: readonly Span[];
  readonly marks: readonly Mark[];
  readonly letter: number;
}

const holds = (section: Section, letter: number): boolean => letter >= section.from && letter < section.to;

/** The foot of a tile: its parts, darker the more of them was read, with the marks on them. */
function foot(tile: HTMLElement, section: Section, state: MapState): void {
  const svg = draw(tile, 'svg', {
    class: 'map-foot',
    viewBox: '0 0 100 10',
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });
  const x = scaleLinear([section.from, Math.max(section.to, section.from + 1)], [0, 100]);
  const parts = section.children.length > 0 ? partsOf(section).slice(0, PIECES) : [section];
  const root = select(svg);
  const bar = (name: string, from: number, width: number) =>
    root.append('rect').attr('class', name).attr('x', from).attr('width', width).attr('height', 10);
  for (const part of parts) {
    const width = Math.max(0.3, x(part.to) - x(part.from) - 0.4);
    bar('part', x(part.from), width);
    bar('part-read', x(part.from), width).attr('opacity', covered(state.spans, part.from, part.to));
  }
  for (const mark of state.marks.filter(({ letter }) => holds(section, letter)))
    bar('part-mark', x(mark.letter), 0.8).attr('data-colour', mark.colour);
  if (holds(section, state.letter)) bar('part-here', x(state.letter), 0.7);
}

/** The map in `host`: a press opens a chapter's sections, a press on a section without any goes there. */
export function bookMap(host: HTMLElement, text: Text, state: MapState, go: (block: string) => void): void {
  const trail = el('nav', { class: 'map-trail', 'aria-label': '地图的位置' });
  const list = el('div', { class: 'map' });
  host.replaceChildren(trail, list);

  const open = (section: Section): void => {
    const path: Section[] = [];
    for (let at: Section | null = section; at !== null; at = at.parent) path.unshift(at);
    trail.replaceChildren(
      ...path.map((each) =>
        kitButton(each.title, () => open(each), {
          kind: 'quiet',
          size: 's',
          'aria-current': each === section && 'true',
        }),
      ),
    );
    const parts = partsOf(section);
    const high = scaleSqrt([0, max(parts, ({ from, to }) => to - from) ?? 1], [34, 116]);
    list.replaceChildren(
      ...parts.map((part) => {
        const marks = state.marks.filter(({ letter }) => holds(part, letter)).length;
        const page = printed(text, part.page);
        const facts = [
          page === null ? '' : `第 ${String(page)} 页`,
          part.children.length > 0 ? `${String(part.children.length)} 节` : '',
          marks > 0 ? `${String(marks)} 处划线` : '',
        ];
        const words = el('span', { class: 'map-words' }, el('b', {}, part.title));
        words.append(el('small', {}, facts.filter(Boolean).join(' · ')));
        const deeper = part.children.length > 0;
        const tile = button(words, () => (deeper ? open(part) : go(part.block)), {
          class: 'map-tile',
          'data-here': holds(part, state.letter),
        });
        tile.style.minHeight = `${high(part.to - part.from).toFixed(0)}px`;
        foot(tile, part, state);
        const row = el('div', { class: 'map-row' }, tile);
        if (deeper)
          row.append(kitButton('读', () => go(part.block), { kind: 'tint', 'aria-label': `读 ${part.title}` }));
        return row;
      }),
    );
    list.scrollTop = 0;
  };
  let start = sections(text);
  const only = start.children.length === 1 ? start.children[0] : undefined;
  if (only !== undefined && only.children.length > 0) start = only;
  const here = start.children.find((each) => holds(each, state.letter));
  open(text.toc.length > LONG && here !== undefined && here.children.length > 0 ? here : start);
}
