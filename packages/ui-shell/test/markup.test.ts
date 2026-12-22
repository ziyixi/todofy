// @vitest-environment jsdom
/* eslint-disable no-restricted-syntax -- these tests mount the HTML a server writes from switcherHtml */
import { afterEach, describe, expect, it } from 'vitest';
import { mountAppSwitcher, mountSuiteBar, switcherHtml, type ShellApp } from '../src/index.ts';
import { suiteBarHtml } from '../src/markup.ts';

afterEach(() => document.body.replaceChildren());

/** What a switcher shows: its button's label and name, then each group heading and link (text, href, current). */
function shape(root: Element) {
  const button = root.querySelector('.pc-switcher-button');
  return {
    label: button?.getAttribute('aria-label'),
    name: button?.querySelector('.pc-switcher-name')?.textContent,
    chip: button?.querySelector('.pc-chip')?.className,
    groups: [...root.querySelectorAll('.pc-switcher-group')].map((heading) => heading.textContent),
    links: [...root.querySelectorAll('a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
      link.getAttribute('aria-current'),
    ]),
    menu: root.querySelector('.pc-switcher-menu')?.getAttribute('aria-label'),
  };
}

describe('server-written switcher', () => {
  it('lists the same apps, names and links as the mounted switcher, in the page zone', () => {
    const written = document.createElement('div');
    written.innerHTML = switcherHtml({ current: 'storage', here: { hostname: 'storage.example.org' } });
    const mounted = document.createElement('div');
    mountAppSwitcher(mounted, { current: 'storage' });
    expect(shape(written)).toEqual({
      ...shape(mounted),
      links: shape(mounted).links.map(([text, href, current]) => [
        text,
        href?.replace('localhost', 'example.org'),
        current,
      ]),
    });
    expect(written.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe('https://home.example.org/#/');
  });

  it('is a closed <details> that opens without a script', () => {
    const root = document.createElement('div');
    root.innerHTML = switcherHtml({ current: 'storage', here: { hostname: 'storage.example.org' } });
    const details = root.querySelector('details.pc-switcher');
    expect(details?.hasAttribute('open')).toBe(false);
    expect(details?.firstElementChild?.tagName).toBe('SUMMARY');
    expect(details?.querySelectorAll('svg[aria-hidden="true"]').length).toBeGreaterThan(5);
  });

  it('escapes names and adds extra apps in their group', () => {
    const extra: ShellApp = {
      id: 'lab',
      name: 'Lab <&> "x"',
      group: 'research',
      icon: 'globe',
      hue: 'rose',
      host: 'lab',
      path: '/',
    };
    const root = document.createElement('div');
    root.innerHTML = switcherHtml({ current: 'lab', here: { hostname: 'storage.example.org' }, extra: [extra] });
    expect(root.querySelector('.pc-switcher-name')?.textContent).toBe('Lab <&> "x"');
    expect([...root.querySelectorAll('.pc-switcher-group')].map((heading) => heading.textContent)).toContain('研究');
    expect(() => switcherHtml({ current: 'nope', here: { hostname: 'x.example.org' } })).toThrow('unknown app nope');
  });
});

describe('server-written bar', () => {
  const links = (root: ParentNode) =>
    [...root.querySelectorAll('.pc-tab, .pc-subtab')].map((link) => [
      link.className,
      link.textContent,
      link.getAttribute('href')?.replace('localhost', 'example.org'),
      link.getAttribute('aria-current'),
      link.querySelector('svg') !== null,
    ]);

  it('has the tabs, the pages and the end the mounted bar has', () => {
    const written = document.createElement('div');
    written.innerHTML = suiteBarHtml({
      current: 'storage',
      route: '/#keys',
      here: { hostname: 'storage.example.org' },
      end: '<button type="button">刷新</button>',
    });
    const mounted = mountSuiteBar({ app: 'storage', route: () => '/#keys' });
    expect(links(written)).toEqual(links(mounted.element));
    expect(links(written).filter((link) => link[3] === 'page')).toEqual([
      ['pc-tab', '存储', '/#overview', 'page', true],
      ['pc-subtab', '密钥', '/#keys', 'page', false],
    ]);
    expect(written.querySelector('.pc-appbar-end button')?.textContent).toBe('刷新');
    expect(written.querySelector<HTMLElement>('.pc-subtabs')?.hidden).toBe(false);
  });

  it('hides the pages row of a one-page tab', () => {
    const written = document.createElement('div');
    written.innerHTML = suiteBarHtml({
      current: 'home',
      route: '/#/usage',
      here: { hostname: 'home.example.org' },
      end: '',
    });
    expect(written.querySelector<HTMLElement>('.pc-subtabs')?.hidden).toBe(true);
  });
});
