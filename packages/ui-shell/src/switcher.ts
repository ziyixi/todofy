/**
 * The app switcher: the current app's chip and name as a button in the app's own bar, or its suite's (suite.ts); it
 * opens the list of the suites and the apps outside them by group: the public list and the private apps' rows the page
 * was given (rows.ts), by group and order.
 * Framework-free so the React apps and the plain-TS apps share one implementation: an app gives it an empty element
 * and calls the returned function to remove it. Keyboard: Enter/Space/ArrowDown open and focus the current app,
 * arrows and Home/End move, Escape or Tab out closes and returns focus to the button.
 */
import { GROUPS, type ShellApp } from './apps.ts';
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
  for (const group of GROUPS) {
    const members = rows.filter((row) => row.group === group.id);
    if (members.length === 0) continue;
    const section = document.createElement('section');
    const heading = document.createElement('h2');
    heading.className = 'pc-switcher-group';
    heading.textContent = group.name;
    const list = document.createElement('ul');
    for (const app of members) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = app.href;
      link.className = 'pc-switcher-link';
      const label = document.createElement('span');
      label.textContent = app.name;
      link.append(chip(app), label);
      if (app.id === current.id) {
        link.setAttribute('aria-current', 'page');
        link.append(icon('check', 'pc-icon pc-switcher-here'));
      }
      item.append(link);
      list.append(item);
    }
    section.append(heading, list);
    menu.append(section);
  }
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
