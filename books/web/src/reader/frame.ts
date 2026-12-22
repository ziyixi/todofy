/** The reading view's own parts: the page in the middle, a bar above and one below that come and go together. */
import { button, el, kitButton } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import { sign, type Sign } from '../icons.ts';

export type PanelName = 'contents' | 'search' | 'notes' | 'setting';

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
  /** The printed page, which opens the original beside the text. */
  readonly pageButton: HTMLButtonElement;
  /** The way back after a jump. */
  readonly way: HTMLButtonElement;
  readonly strip: SVGSVGElement;
  readonly stripTip: HTMLElement;
  readonly chapterCount: HTMLElement;
  readonly bookCount: HTMLElement;
  readonly side: HTMLElement;
}

const nothing = (): void => undefined;

function tool(name: Sign, label: string): HTMLButtonElement {
  const inside = el('span', { class: 'tool' }, sign(name), el('span', {}, label));
  return kitButton(inside, nothing, { kind: 'quiet', class: 'tool-button' });
}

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
  const runningTitle = el('div', { class: 'run' });
  const progress = el('span');
  const pageButton = button('', nothing);
  const way = kitButton('', nothing, { kind: 'primary', class: 'way', hidden: true });
  const leaves = el('div', { class: 'leaves' });
  const stage = el(
    'div',
    { class: 'stage', tabindex: '0', role: 'region', 'aria-label': '正文，点左右两边翻页，点中间出菜单' },
    runningTitle,
    leaves,
    el('div', { class: 'run', 'data-at': 'low' }, progress, pageButton),
    way,
  );
  const seek = el('div', { class: 'seek' });
  const strip = draw(seek, 'svg', { class: 'strip', role: 'img', 'aria-label': '全书进度，点一处就跳到那里' });
  const stripTip = el('div', { class: 'strip-tip', hidden: true });
  seek.append(stripTip);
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
    el('footer', { class: 'bar', 'data-at': 'low' }, seek, el('p', { class: 'where' }, chapterCount, bookCount)),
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
    pageButton,
    way,
    strip,
    stripTip,
    chapterCount,
    bookCount,
    side,
  };
}
