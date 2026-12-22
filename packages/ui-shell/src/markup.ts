/**
 * The switcher and the suite's bar as HTML, for a page a server writes without a framework (a Worker's own console). It carries the
 * classes mountAppSwitcher's elements carry inside a <details> element, so shell.css draws it the same and it opens
 * and closes without a script; a page with a script adds Escape and an outside press to close it. DOM-free, so a
 * Worker imports it as `@ziyixi/ui-shell/markup`.
 */
import { GROUPS, type ShellApp } from './apps.ts';
import { ICONS, type IconName } from './icon-paths.ts';
import { shellApps } from './rows.ts';
import { suiteNav, switcherCurrent, switcherRows, type SuiteLink, type SwitcherRow } from './suite.ts';

export interface SwitcherHtmlOptions {
  /** The current app's id (an APPS id, or one of `extra`). */
  readonly current: string;
  /** The page's own host, as the request URL gives it: each app's link is built in its zone. */
  readonly here: { readonly hostname: string };
  /** Apps outside the public list: the private rows from Home (inject.ts privateShellApps), by group and order. */
  readonly extra?: readonly ShellApp[];
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text: string) => text.replace(/[&<>"']/g, (character) => ENTITIES[character] ?? character);

/** A decorative icon, as icons.ts draws it. */
function iconHtml(name: IconName, className = 'pc-icon'): string {
  return (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    `stroke-linejoin="round" aria-hidden="true" focusable="false" class="${className}">${ICONS[name]}</svg>`
  );
}

const chipHtml = (app: Pick<SwitcherRow, 'hue' | 'icon'>) =>
  `<span class="pc-chip pc-hue-${app.hue}">${iconHtml(app.icon)}</span>`;

/** The switcher's markup: the current app's chip and name on a <summary>, then every app by group. */
export function switcherHtml(options: SwitcherHtmlOptions): string {
  const apps = shellApps(options.extra ?? []);
  const current = switcherCurrent(apps, options.current);
  const rows = switcherRows(apps, options.here);
  const sections = GROUPS.map((group) => {
    const members = rows.filter((row) => row.group === group.id);
    if (members.length === 0) return '';
    const items = members.map((app) => {
      const here = app.id === current.id;
      const mark = here ? iconHtml('check', 'pc-icon pc-switcher-here') : '';
      return (
        `<li><a class="pc-switcher-link" href="${escape(app.href)}"${here ? ' aria-current="page"' : ''}>` +
        `${chipHtml(app)}<span>${escape(app.name)}</span>${mark}</a></li>`
      );
    });
    return `<section><h2 class="pc-switcher-group">${escape(group.name)}</h2><ul>${items.join('')}</ul></section>`;
  });
  return (
    `<details class="pc-switcher"><summary class="pc-switcher-button" aria-label="${escape(current.name)}，切换应用">` +
    `${chipHtml(current)}<span class="pc-switcher-name">${escape(current.name)}</span>` +
    `${iconHtml('chevron-down', 'pc-icon pc-switcher-caret')}</summary>` +
    `<nav class="pc-switcher-menu" aria-label="个人云应用">${sections.join('')}</nav></details>`
  );
}

export interface SuiteBarHtmlOptions extends SwitcherHtmlOptions {
  /** The page shown, as suiteNav takes it. */
  readonly route: string;
  /** Markup for the bar's right end (the page's status and actions), written by the page itself. */
  readonly end: string;
}

const linkHtml = (link: SuiteLink, className: string, mark = '') =>
  `<a class="${className}" href="${escape(link.href)}"${link.current ? ' aria-current="page"' : ''}>${mark}${escape(link.label)}</a>`;

/** The bar suite-bar.ts mounts, as markup: the switcher, the suite's tabs, `end`, and the current tab's pages. */
export function suiteBarHtml(options: SuiteBarHtmlOptions): string {
  const nav = suiteNav(options.current, options.route, options.here);
  const tabs = nav.tabs.map((link) => linkHtml(link, 'pc-tab', iconHtml(link.icon))).join('');
  const pages = nav.pages.map((link) => linkHtml(link, 'pc-subtab')).join('');
  return (
    `<div class="pc-suite"><header class="pc-appbar"><div class="pc-appbar-inner">${switcherHtml(options)}` +
    `<nav class="pc-tabs" aria-label="${escape(nav.suite.name)}">${tabs}</nav>` +
    `<div class="pc-appbar-end">${options.end}</div></div></header>` +
    `<nav class="pc-subtabs" aria-label="${escape(nav.tab ?? '')}的页面"${pages === '' ? ' hidden' : ''}>` +
    `<div class="pc-subtabs-inner">${pages}</div></nav></div>`
  );
}
