/**
 * The bar of an app in a suite (suite.ts): the switcher, the suite's tabs, room for the page's own actions, and under
 * it the current tab's pages. On a phone shell.css puts the tabs at the bottom of the screen. The tabs are drawn once
 * and only marked afterwards, so a tab chosen by keyboard keeps the focus. Framework-free; a React app uses SuiteBar
 * (react.tsx), which draws the same markup.
 */
import { icon } from './icons.ts';
import { suiteNav, type SuiteLink, type SuiteNav } from './suite.ts';
import { mountAppSwitcher } from './switcher.ts';

export interface SuiteBarOptions {
  /** The app drawing it (an APPS id). */
  readonly app: string;
  /** The page shown now: the path, or hashRoute(location) for an app that routes by the hash. */
  readonly route: () => string;
  /** Opens a page of this app without loading it again; an app that routes by the hash needs none. */
  readonly go?: (path: string) => void;
}

export interface SuiteBar {
  /** The bar and the pages row; a grid or flex parent sees them as its own children (`display: contents`). */
  readonly element: HTMLElement;
  /** The bar's right end, for the page's status and actions. */
  readonly end: HTMLElement;
  /** Marks the page shown now, draws its tab's pages and names the browser tab. Call it on every navigation. */
  readonly paint: () => void;
  readonly unmount: () => void;
}

/** True for a click the app may follow itself; a new tab or window stays the browser's. */
export function plainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function div(className: string, ...children: Node[]): HTMLDivElement {
  const element = document.createElement('div');
  element.className = className;
  element.append(...children);
  return element;
}

function anchor(link: SuiteLink, className: string, go: SuiteBarOptions['go']): HTMLAnchorElement {
  const element = document.createElement('a');
  element.href = link.href;
  element.className = className;
  element.textContent = link.label;
  if (link.sameApp && go !== undefined) {
    element.addEventListener('click', (event) => {
      if (!plainClick(event)) return;
      event.preventDefault();
      go(link.path);
    });
  }
  return element;
}

function mark(elements: readonly Element[], links: readonly SuiteLink[]): void {
  links.forEach((link, index) => {
    if (link.current) elements[index]?.setAttribute('aria-current', 'page');
    else elements[index]?.removeAttribute('aria-current');
  });
}

/** Scrolls a row of pages wider than a phone so that the page shown stands in it, not cut off at its edge. */
export function showCurrent(row: Element): void {
  const current = row.querySelector('[aria-current]')?.getBoundingClientRect();
  if (current === undefined) return;
  const { left, width } = row.getBoundingClientRect();
  row.scrollLeft += current.left - left - (width - current.width) / 2;
}

export function mountSuiteBar(options: SuiteBarOptions): SuiteBar {
  const read = (): SuiteNav => suiteNav(options.app, options.route(), window.location);
  const first = read();
  const brand = document.createElement('div');
  const end = div('pc-appbar-end');
  const tabs = document.createElement('nav');
  tabs.className = 'pc-tabs';
  tabs.setAttribute('aria-label', first.suite.name);
  const tabLinks = first.tabs.map((link) => {
    const element = anchor(link, 'pc-tab', options.go);
    element.prepend(icon(link.icon));
    return element;
  });
  tabs.append(...tabLinks);
  const header = document.createElement('header');
  header.className = 'pc-appbar';
  header.append(div('pc-appbar-inner', brand, tabs, end));
  const pages = document.createElement('nav');
  pages.className = 'pc-subtabs';
  const pageLinks = div('pc-subtabs-inner');
  pages.append(pageLinks);
  const element = div('pc-suite', header, pages);
  const unmount = mountAppSwitcher(brand, { current: options.app });

  let drawn: string | null | undefined;
  const paint = () => {
    const nav = read();
    mark(tabLinks, nav.tabs);
    if (nav.tab !== drawn) {
      drawn = nav.tab;
      pageLinks.replaceChildren(...nav.pages.map((link) => anchor(link, 'pc-subtab', options.go)));
      pages.hidden = nav.pages.length === 0;
      pages.setAttribute('aria-label', `${nav.tab ?? ''}的页面`);
    }
    mark([...pageLinks.children], nav.pages);
    document.title = nav.title;
    // The first painting comes before the page holds the bar.
    requestAnimationFrame(() => showCurrent(pageLinks));
  };
  paint();
  return {
    element,
    end,
    paint,
    unmount: () => {
      unmount();
      element.remove();
    },
  };
}
