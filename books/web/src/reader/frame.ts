/**
 * The reading view's own parts: the page in the middle with a quiet row over and under its text, which is always there,
 * and a bar above and one below that come and go together.
 */
import { el, kitButton, kitIconButton } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import { sign, type Sign } from '../icons.ts';

export type PanelName = 'contents' | 'search' | 'notes' | 'setting';

/** The whole book as a line to press and drag, and what it says under the pointer. */
export interface Seeker {
  readonly root: HTMLElement;
  readonly strip: SVGSVGElement;
  readonly tip: HTMLElement;
}

export interface Frame {
  readonly root: HTMLElement;
  readonly stage: HTMLElement;
  readonly leaves: HTMLElement;
  readonly back: HTMLButtonElement;
  readonly tools: Readonly<Record<PanelName | 'original', HTMLButtonElement>>;
  readonly title: HTMLElement;
  readonly chapter: HTMLElement;
  readonly runningTitle: HTMLElement;
  readonly progress: HTMLElement;
  /** The buttons of the quiet rows: `jump` says the page and opens the way to another. */
  readonly quick: Readonly<Record<'back' | 'contents' | 'menu' | 'jump' | 'original', HTMLButtonElement>>;
  /** The way back after a jump. */
  readonly way: HTMLButtonElement;
  /** The line under the text, and the one with the marks in the bar. */
  readonly seekers: Readonly<Record<'row' | 'bar', Seeker>>;
  readonly chapterCount: HTMLElement;
  readonly bookCount: HTMLElement;
  readonly side: HTMLElement;
}

const nothing = (): void => undefined;

function tool(name: Sign, label: string): HTMLButtonElement {
  const inside = el('span', { class: 'tool' }, sign(name), el('span', {}, label));
  return kitButton(inside, nothing, { kind: 'quiet', class: 'tool-button' });
}

function seeker(): Seeker {
  const root = el('div', { class: 'seek' });
  const strip = draw(root, 'svg', { class: 'strip', role: 'img', 'aria-label': '全书进度，按一处或者拖到那里' });
  const tip = el('div', { class: 'strip-tip', hidden: true });
  root.append(tip);
  return { root, strip, tip };
}

const quiet = (label: string | Node): HTMLButtonElement =>
  kitButton(label, nothing, { kind: 'quiet', class: 'row-button' });

export function frame(): Frame {
  const title = el('b');
  const chapter = el('span');
  const back = kitButton(sign('back'), nothing, { kind: 'quiet', class: 'tool-button', 'aria-label': '回到书架' });
  const tools = {
    contents: tool('contents', '目录'),
    search: tool('search', '搜索'),
    notes: tool('notes', '笔记'),
    setting: tool('setting', '排版'),
    original: tool('page', '原页'),
  };
  const quick = {
    back: kitIconButton(sign('back'), '回到书架', nothing, { class: 'row-button' }),
    contents: quiet(el('span', { class: 'row-tool' }, sign('contents'), '目录')),
    menu: kitIconButton(sign('more'), '搜索、笔记和排版', nothing, { class: 'row-button' }),
    jump: quiet(''),
    original: quiet('看原页'),
  };
  const seekers = { row: seeker(), bar: seeker() };
  const runningTitle = el('span', { class: 'run-title' });
  const progress = el('span', { class: 'run-part' });
  const way = kitButton('', nothing, { kind: 'primary', size: 's', class: 'way', hidden: true });
  const leaves = el('div', { class: 'leaves' });
  const stage = el(
    'div',
    { class: 'stage', tabindex: '0', role: 'region', 'aria-label': '正文，点左右两边翻页，点中间出菜单' },
    leaves,
    el(
      'div',
      { class: 'run', 'data-at': 'top' },
      quick.back,
      quick.contents,
      el('div', { class: 'run-middle' }, way, runningTitle),
      quick.menu,
    ),
    el('div', { class: 'run', 'data-at': 'low' }, quick.jump, seekers.row.root, progress, quick.original),
  );
  const chapterCount = el('span');
  const bookCount = el('span');
  const side = el('div', { class: 'side' });
  const root = el(
    'main',
    { class: 'reader' },
    el(
      'header',
      { class: 'bar', 'data-at': 'top' },
      back,
      el('h1', { class: 'reader-title' }, title, chapter),
      el('nav', { class: 'tools', 'aria-label': '这本书' }, ...Object.values(tools)),
    ),
    stage,
    side,
    el(
      'footer',
      { class: 'bar', 'data-at': 'low' },
      seekers.bar.root,
      el('p', { class: 'where' }, chapterCount, bookCount),
    ),
  );
  return {
    root,
    stage,
    leaves,
    back,
    tools,
    title,
    chapter,
    runningTitle,
    progress,
    quick,
    way,
    seekers,
    chapterCount,
    bookCount,
    side,
  };
}
