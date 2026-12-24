/**
 * The app switcher: the current app's chip and name as a button in the app's own bar, or its suite's (suite.ts); it
 * opens the list of the suites and the apps outside them: the public list and the private apps' rows the page was given
 * (rows.ts), by group and order. What the owner opens every day stands as rows; under a line, as plain words side by
 * side, 更多: the apps opened now and then and the public site, so the list stays short and nothing is a step further.
 * Framework-free so the React apps and the plain-TS apps share one implementation: an app gives it an empty element
 * and calls the returned function to remove it. Keyboard: Enter/Space/ArrowDown open and focus the current app,
 * arrows and Home/End move, Escape or Tab out closes and returns focus to the button.
 */
import type { ShellApp } from './apps.ts';
import { icon } from './icons.ts';
import { pageApps } from './page.ts';
import { shellApps } from './rows.ts';
import { switcherCurrent, switcherRows, type SwitcherRow } from './suite.ts';

export interface SwitcherOptions {
  /** The current app's id (an APPS id, one of the page's rows, or one of `extra`). */
  readonly current: string;
  /**
   * Apps outside the public list that the page's rows (page.ts) may lack: a private app's own generated rows. Each id
   * is listed once; the public list and the page's rows come first.
   */
  readonly extra?: readonly ShellApp[];
}

let instances = 0;

function chip(app: Pick<SwitcherRow, 'hue' | 'icon'>): HTMLSpanElement {
  const element = document.createElement('span');
  element.className = `pc-chip pc-hue-${app.hue}`;
  element.append(icon(app.icon));
  return element;
}

/** One list of the menu: `rows`, the one of the page shown (`current`) marked. */
function list(rows: readonly SwitcherRow[], current: string): HTMLUListElement {
  const element = document.createElement('ul');
  for (const row of rows) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = row.href;
    link.className = 'pc-switcher-link';
    const label = document.createElement('span');
    label.textContent = row.name;
    if (!row.more) link.append(chip(row));
    link.append(label);
    if (row.site) {
      link.target = '_blank';
      link.rel = 'noopener';
      link.setAttribute('aria-label', `${row.name}（新标签页）`);
      link.append(icon('arrow-up-right'));
    }
    if (row.id === current) {
      link.setAttribute('aria-current', 'page');
      if (!row.more) link.append(icon('check', 'pc-icon pc-switcher-here'));
    }
    item.append(link);
    element.append(item);
  }
  return element;
}

/** Renders the switcher into `slot` (replacing its children) and returns a function that removes it. */
export function mountAppSwitcher(slot: HTMLElement, options: SwitcherOptions): () => void {
  const apps = shellApps(pageApps(), options.extra ?? []);
  const current = switcherCurrent(apps, options.current);
  const rows = switcherRows(apps, location);
  const menuId = `pc-switcher-menu-${++instances}`;

  const root = document.createElement('div');
  root.className = 'pc-switcher';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pc-switcher-button';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', menuId);
  button.setAttribute('aria-label', `${current.name}，切换应用`);
  const name = document.createElement('span');
  name.className = 'pc-switcher-name';
  name.textContent = current.name;
  button.append(chip(current), name, icon('chevron-down', 'pc-icon pc-switcher-caret'));

  const menu = document.createElement('nav');
  menu.id = menuId;
  menu.className = 'pc-switcher-menu';
  menu.setAttribute('aria-label', '个人云应用');
  menu.hidden = true;
  menu.append(
    list(
      rows.filter((row) => !row.more),
      current.id,
    ),
  );
  const more = list(
    rows.filter((row) => row.more),
    current.id,
  );
  more.className = 'pc-switcher-more';
  more.setAttribute('aria-label', '更多');
  menu.append(more);
  root.append(button, menu);

  const links = () => [...menu.querySelectorAll<HTMLAnchorElement>('a')];
  const isOpen = () => !menu.hidden;

  function open(focus: 'current' | 'first' | 'last' = 'current') {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const all = links();
    const target =
      focus === 'last'
        ? all.at(-1)
        : focus === 'first'
          ? all[0]
          : (all.find((link) => link.hasAttribute('aria-current')) ?? all[0]);
    target?.focus();
  }

  function close(returnFocus: boolean) {
    if (!isOpen()) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (returnFocus) button.focus();
  }

  button.addEventListener('click', () => (isOpen() ? close(false) : open()));
  button.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      open(event.key === 'ArrowUp' ? 'last' : 'current');
    }
  });
  menu.addEventListener('keydown', (event) => {
    const all = links();
    const index = all.indexOf(document.activeElement as HTMLAnchorElement);
    const move = (next: number) => {
      event.preventDefault();
      all[(next + all.length) % all.length]?.focus();
    };
    if (event.key === 'ArrowDown') move(index + 1);
    else if (event.key === 'ArrowUp') move(index - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(all.length - 1);
    else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    }
  });
  // The page stays when the link opens a new tab or leads to a page of this very app.
  menu.addEventListener('click', (event) => {
    if ((event.target as Element).closest('a') !== null) close(false);
  });
  root.addEventListener('focusout', (event) => {
    const next = event.relatedTarget as Node | null;
    if (isOpen() && next !== null && !root.contains(next)) close(false);
  });
  const outside = (event: PointerEvent) => {
    if (isOpen() && !root.contains(event.target as Node)) close(false);
  };
  document.addEventListener('pointerdown', outside);

  slot.replaceChildren(root);
  return () => {
    document.removeEventListener('pointerdown', outside);
    root.remove();
  };
}
