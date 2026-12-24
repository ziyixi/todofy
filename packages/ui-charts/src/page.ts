/**
 * The frame an overview puts around its charts, for the framework-free pages: the facts line, the strip of steps, the
 * board of panels, a legend and the detail window. `@ziyixi/ui-charts/react` writes the same markup.
 */
import { el, type Child } from '@ziyixi/ui-dom';
import { closeOnBack, KIT_ICON_PATHS, KIT_WORDS, onScrimPress } from '@ziyixi/ui-kit/plain';
import { mountChart, type ChartView, type Drawing } from './chart.ts';
import { returnFocus } from './marks.ts';
import { draw, ink, type Colour } from './svg.ts';
import { STATE_WORDS, stepNumber, type State } from './words.ts';

export interface Fact {
  readonly name: string;
  readonly value: string;
}

/** The line of plain facts under a page's title. */
export function facts(items: readonly Fact[]): HTMLElement {
  return el(
    'p',
    { class: 'pc-facts' },
    ...items.map(({ name, value }) => el('span', {}, `${name} `, el('b', {}, value))),
  );
}

export interface Step {
  readonly name: string;
  readonly text: string;
  readonly state?: State;
  /** The one whose particulars the page shows now. */
  readonly current?: boolean;
  readonly href?: string;
  readonly pick?: () => void;
}

/** The shape that says how something stands; its word is for screen readers. */
export function stateMark(state: State = 'ok'): HTMLElement {
  return el('i', { class: 'pc-state', 'data-state': state, role: 'img', 'aria-label': STATE_WORDS[state] });
}

/** What a thing passes from left to right, each step with how it stands now. */
export function steps(label: string, items: readonly Step[]): HTMLElement {
  const list = el('ol', { class: 'pc-steps', 'aria-label': label });
  items.forEach((item, index) => {
    const parts = [el('b', {}, `${stepNumber(index)} ${item.name}`), el('span', {}, stateMark(item.state), item.text)];
    const attributes = {
      class: 'pc-step',
      'data-state': item.state ?? 'ok',
      'aria-current': item.current === true ? 'step' : false,
    };
    let step: HTMLElement;
    if (item.href !== undefined) step = el('a', { ...attributes, href: item.href }, ...parts);
    else if (item.pick !== undefined) {
      step = el('button', { ...attributes, type: 'button' }, ...parts);
      step.addEventListener('click', item.pick);
    } else step = el('div', attributes, ...parts);
    list.append(el('li', {}, step));
  });
  return list;
}

/** A row of panels on the twelve-column board. */
export function board(...panels: Child[]): HTMLElement {
  return el('div', { class: 'pc-board' }, ...panels);
}

export interface PanelOptions {
  readonly title: string;
  readonly note?: string;
  /** Columns of twelve it takes on a wide page. */
  readonly span?: number;
  /** What stands at the right of the title: a legend, a segmented choice, a link. */
  readonly aside?: Child;
}

function panelBox(options: PanelOptions, kind?: 'figure'): HTMLElement {
  const { title, note, span = 12, aside = null } = options;
  const words = el('div', {}, el('h2', { class: 'pc-panel-title' }, title));
  if (note !== undefined) words.append(el('p', { class: 'pc-panel-note' }, note));
  const box = el(
    'section',
    { class: 'pc-card pc-panel', 'data-kind': kind ?? false, 'aria-label': title },
    el('header', { class: 'pc-panel-head' }, words, aside),
  );
  box.style.setProperty('--pc-panel-span', String(span));
  return box;
}

export function panel(options: PanelOptions, ...body: Child[]): HTMLElement {
  const box = panelBox(options);
  box.append(el('div', { class: 'pc-panel-body' }, ...body));
  return box;
}

export interface FigureOptions extends PanelOptions {
  readonly number: string;
  /** Quieter words right after the number (/ $100). */
  readonly unit?: string;
  readonly sub?: string;
}

/** A small panel with one number and, at its foot, a small chart. */
export function figure(options: FigureOptions, ...body: Child[]): HTMLElement {
  const box = panelBox(options, 'figure');
  const unit = options.unit === undefined ? null : el('small', {}, ` ${options.unit}`);
  box.append(el('p', { class: 'pc-panel-number' }, options.number, unit));
  if (options.sub !== undefined) box.append(el('p', { class: 'pc-panel-sub' }, options.sub));
  box.append(el('div', { class: 'pc-panel-body' }, ...body));
  return box;
}

export interface LegendItem {
  readonly name: string;
  readonly colour: Colour;
}

export function legend(items: readonly LegendItem[]): HTMLElement {
  return el(
    'ul',
    { class: 'pc-legend' },
    ...items.map(({ name, colour }) => {
      const dot = el('i', { class: 'pc-chart-dot' });
      dot.style.setProperty('--pc-chart-ink', ink(colour));
      return el('li', {}, dot, name);
    }),
  );
}

/** A box holding `drawing`; it paints once the box is on the page and has a width. */
export function chartBox(drawing: Drawing): HTMLElement & { readonly chart: ChartView } {
  const host = el('div');
  return Object.assign(host, { chart: mountChart(host, drawing) });
}

/** A one-time value can require an explicit action inside the window. */
type DetailTitle = string | { readonly title: string; readonly buttonsOnly: boolean };

/** A router that already gives the open detail a history entry can own its dismissal. */
type OpeningTitle =
  DetailTitle | { readonly title: string; readonly buttonsOnly: false; readonly closeRoute: () => void };

export interface DetailWindow {
  /** Shows other content in the same window (another day was picked inside it). */
  readonly show: (title: DetailTitle, ...body: Child[]) => void;
  /** Shows the same thing read again (a setting in it was changed): the window stays where it was scrolled to. */
  readonly update: (title: DetailTitle, ...body: Child[]) => void;
  readonly close: () => void;
}

const holding = new WeakMap<HTMLElement, number>();

/**
 * Call it before the content of `box` is drawn anew: new charts have no height until they are painted, a frame later,
 * and what is scrolled down would jump up in between.
 */
export function holdHeight(box: HTMLElement): void {
  box.style.minHeight = `${box.offsetHeight}px`;
  const later = (next: () => void): void => void holding.set(box, requestAnimationFrame(next));
  // Drawn again soon after, it waits for the newest charts.
  cancelAnimationFrame(holding.get(box) ?? 0);
  later(() => later(() => box.style.removeProperty('min-height')));
}

/**
 * The detail of what was picked in a chart: a modal window in the middle of the page (a sheet from the bottom on a
 * phone), its chart first. Escape, the ✕, a press outside and the browser's Back close it and give the focus back.
 * Picking inside it changes its content; windows never stack.
 */
export function openDetail(title: OpeningTitle, ...body: Child[]): DetailWindow {
  const opener = document.activeElement;
  const name = el('h2', { class: 'pc-dialog-title', id: 'pc-detail-title' });
  const close = el('button', {
    type: 'button',
    class: 'pc-icon-btn',
    'data-size': 's',
    'aria-label': KIT_WORDS.zh.close,
  });
  const cross = draw(close, 'svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 });
  draw(cross, 'path', { d: KIT_ICON_PATHS.close });
  const content = el('div', { class: 'pc-detail' });
  const header = el('header', { class: 'pc-dialog-head' }, name, close);
  const dialog = el(
    'dialog',
    { class: 'pc-dialog', 'data-size': 'l', 'aria-labelledby': name.id },
    header,
    el('div', { class: 'pc-dialog-body' }, content),
  );
  let buttonsOnly = false;
  const fill = (next: DetailTitle, parts: readonly Child[]) => {
    name.textContent = typeof next === 'string' ? next : next.title;
    buttonsOnly = typeof next !== 'string' && next.buttonsOnly;
    if (buttonsOnly) {
      dialog.setAttribute('closedby', 'none');
      close.remove();
    } else {
      dialog.removeAttribute('closedby');
      if (!header.contains(close)) header.append(close);
    }
    content.replaceChildren(...parts.filter((part): part is Node | string => part !== null && part !== false));
  };
  const show = (next: DetailTitle, ...parts: Child[]) => {
    fill(next, parts);
    dialog.scrollTop = 0;
  };
  const update = (next: DetailTitle, ...parts: Child[]) => {
    const { scrollTop } = dialog;
    holdHeight(content);
    fill(next, parts);
    dialog.scrollTop = scrollTop;
  };
  const shut = () => dialog.close();
  const dismiss = () => {
    if (!buttonsOnly) shut();
  };
  close.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    if (buttonsOnly) event.preventDefault();
  });
  onScrimPress(dialog, dismiss);
  const closed = typeof title === 'object' && 'closeRoute' in title ? title.closeRoute : closeOnBack(dismiss);
  dialog.addEventListener('close', () => {
    closed();
    dialog.remove();
    returnFocus(opener);
  });
  document.body.append(dialog);
  show(title, ...body);
  dialog.showModal();
  return { show, update, close: shut };
}
